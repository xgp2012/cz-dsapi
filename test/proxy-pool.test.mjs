import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ProxyPool, parseProxyList } from '../src/direct/proxy-pool.mjs';
import { parseProxy } from '../src/direct/proxy.mjs';

/*
 * 代理池（§6.7）。
 *
 * 这一层的风险不是"拉不到代理"，而是**分配错**：出口和账号对不上、或者每次刷新
 * 都换一个出口。后者看起来没问题，实际把"出口 IP 长期稳定"这条伪装前提打掉了
 * （和 §16.11 里设备画像必须长期自洽是同一个理由）。
 */

const quietLogger = () => {
  const lines = [];
  const push = (level) => (...args) => lines.push(`${level} ${args.join(' ')}`);
  return { lines, log: { info: push('info'), warn: push('warn'), debug: push('debug') } };
};

test('订阅：Clash 配置作为来源，自动转成代理进池子', async () => {
  const { log } = quietLogger();
  const clash = `proxies:
  - name: ss-node
    type: ss
    server: 1.1.1.1
    port: 443
    password: x
  - name: http-node
    type: http
    server: 10.0.0.7
    port: 8080
    username: u
    password: p
proxy-groups:
  - name: PROXY
    type: select
`;
  let fetchedHeaders = null;
  const pool = new ProxyPool({
    sources: ['https://sub.example/clash.yaml'],
    headers: { Authorization: 'Bearer t' },
    logger: log,
    fetchImpl: async (url, init) => {
      fetchedHeaders = init?.headers;
      return { ok: true, status: 200, text: async () => clash };
    },
    probe: async () => ({ ok: true, ms: 1 }),
  });

  await pool.refresh();
  assert.deepEqual(fetchedHeaders, { Authorization: 'Bearer t' }, '拉取订阅要带上配置的请求头');
  assert.deepEqual(pool.healthy.map((p) => p.host), ['10.0.0.7']);
  const status = pool.status();
  assert.equal(status.kind, 'clash');
  assert.deepEqual(status.skipped, { ss: 1 }, 'ss 用不了，要能看见被跳过了');
});

test('订阅：proxy-providers 会再拉一层', async () => {
  const { log } = quietLogger();
  const main = `proxies: []
proxy-providers:
  p1:
    type: http
    url: https://sub.example/nodes.yaml
`;
  const nodes = `proxies:
  - name: n1
    type: socks5
    server: 10.0.0.8
    port: 1080
`;
  const urls = [];
  const pool = new ProxyPool({
    sources: ['https://sub.example/main.yaml'],
    logger: log,
    fetchImpl: async (url) => {
      urls.push(url);
      return { ok: true, status: 200, text: async () => (url.includes('nodes') ? nodes : main) };
    },
    probe: async () => ({ ok: true, ms: 1 }),
  });

  await pool.refresh();
  assert.deepEqual(urls, ['https://sub.example/main.yaml', 'https://sub.example/nodes.yaml']);
  assert.deepEqual(pool.healthy.map((p) => p.host), ['10.0.0.8']);
  assert.equal(pool.status().providers, 1);
});

test('订阅：拿到的不是配置（比如错误页）时，候选为 0 且不抛', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['https://sub.example/x'],
    logger: log,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>403</html>' }),
    probe: async () => ({ ok: true, ms: 1 }),
  });
  await pool.refresh();
  assert.equal(pool.healthy.length, 0);
  assert.equal(pool.candidates, 0);
});

test('inline：直接粘贴的列表也能用（容器里不需要挂文件）', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    inline: ['socks5://10.0.0.1:1080', 'http://10.0.0.2:8080'],
    logger: log,
    probe: async () => ({ ok: true, ms: 1 }),
  });

  assert.equal(pool.enabled, true, '只有 inline 也算启用');
  await pool.refresh();
  assert.equal(pool.healthy.length, 2);
  assert.equal(pool.status().inline, 2);

  // 挑哪个由「负载最低 + label 排序」决定（确定性），这里只验：能挑到、且粘住
  const first = pool.assign(0);
  assert.ok(['10.0.0.1', '10.0.0.2'].includes(first.host), String(first.host));
  assert.equal(pool.assign(0).host, first.host, '第二次分配必须还是它');
});

test('inline：与来源合并，来源全挂时 inline 仍然可用', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://down.example/list.txt'],
    inline: ['socks5://10.0.0.9:1080'],
    logger: log,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
    probe: async () => ({ ok: true, ms: 1 }),
  });

  await pool.refresh();
  assert.deepEqual(pool.healthy.map((p) => p.host), ['10.0.0.9'], '来源挂了不该拖累粘贴进来的那批');
  assert.match(pool.lastError, /ECONNREFUSED/);
});

test('parseProxyList：认识常见列表格式，跳过垃圾行', () => {
  const text = [
    '# 注释行',
    '// 另一种注释',
    '10.0.0.1:8080',
    'http://10.0.0.2:8080',
    'socks5://u:p@10.0.0.3:1080',
    'socks5h://10.0.0.4:1080',
    '  10.0.0.5:3128  ',
    '"10.0.0.6:8080"',
    '10.0.0.7:8080,extra,fields',
    '',
    '<html>not a proxy</html>',
    '10.0.0.1:8080', // 重复
  ].join('\n');

  assert.deepEqual(parseProxyList(text), [
    '10.0.0.1:8080',
    'http://10.0.0.2:8080',
    'socks5://u:p@10.0.0.3:1080',
    'socks5h://10.0.0.4:1080',
    '10.0.0.5:3128',
    '10.0.0.6:8080',
    '10.0.0.7:8080',
  ]);
});

test('refresh：拉列表 → 探活 → 只留通过的，并按耗时排序', async () => {
  const { log, lines } = quietLogger();
  const probed = [];
  const pool = new ProxyPool({
    sources: ['http://list.example/proxies.txt'],
    logger: log,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => '10.0.0.1:8080\n10.0.0.2:8080\n10.0.0.3:8080\nbroken-line\n',
    }),
    probe: async (proxy) => {
      probed.push(proxy.host);
      // 第二个更快，第一个慢一点，第三个失败
      if (proxy.host === '10.0.0.3') return { ok: false, ms: 50, error: 'timeout' };
      return { ok: true, ms: proxy.host === '10.0.0.2' ? 20 : 80 };
    },
  });

  const result = await pool.refresh();
  assert.equal(result.ok, true);
  assert.equal(pool.candidates, 3, 'broken-line 不算候选');
  assert.equal(pool.healthy.length, 2);
  assert.deepEqual(pool.healthy.map((p) => p.host), ['10.0.0.2', '10.0.0.1'], '快的排前面');
  assert.ok(probed.includes('10.0.0.1'));
  assert.ok(lines.some((l) => /代理池刷新完成/.test(l)));
});

test('refresh：来源全部失败时 healthy 清空且记录原因（不抛）', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://down.example/list.txt'],
    logger: log,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
    probe: async () => ({ ok: true, ms: 1 }),
  });

  const result = await pool.refresh();
  assert.equal(result.ok, true, '来源挂了不算刷新失败，只是没有可用代理');
  assert.equal(pool.healthy.length, 0);
  assert.match(pool.lastError, /ECONNREFUSED/);
});

test('refresh：本地文件也能作为来源', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-pool-'));
  const file = path.join(dir, 'list.txt');
  fs.writeFileSync(file, '10.0.0.9:1080\n# 注释\n', 'utf8');
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: [file],
    logger: log,
    probe: async () => ({ ok: true, ms: 5 }),
  });
  await pool.refresh();
  assert.deepEqual(pool.healthy.map((p) => p.host), ['10.0.0.9']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('assign：同一账号在池子不变时永远拿到同一个出口', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '10.0.0.1:1\n10.0.0.2:2\n' }),
    probe: async () => ({ ok: true, ms: 1 }),
  });
  await pool.refresh();

  const first = pool.assign(0);
  assert.equal(pool.assign(0), first, '同一号必须稳定');
  assert.notEqual(pool.assign(1), first, '不同号要分到不同出口');
  assert.equal(pool.assign(2), first, '超出池子大小后按模回绕');
});

test('assign：出口冷却时顺延到下一个可用，全冷却返回 null', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '10.0.0.1:1\n10.0.0.2:2\n' }),
    probe: async () => ({ ok: true, ms: 1 }),
  });
  await pool.refresh();

  const a = pool.assign(0);
  pool.markFailed(a);
  const b = pool.assign(0);
  assert.notEqual(b, a, '冷却的出口不该再被分出去');

  pool.markFailed(b);
  assert.equal(pool.assign(0), null, '全冷却时返回 null，调用方回落到直连');
});

test('assign：池子为空时返回 null（不回退到"随便找个代理"）', () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({ sources: [], logger: log, probe: async () => ({ ok: true, ms: 1 }) });
  assert.equal(pool.enabled, false);
  assert.equal(pool.assign(0), null);
});

test('assign：刷新后列表顺序变了，已分配的出口不跟着变（粘性）', async () => {
  const { log } = quietLogger();
  // 探活耗时可变：第一轮 A 快，第二轮 B 快 → healthy 的顺序会翻转
  const latency = { A: 10, B: 50 };
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '10.0.0.1:1\n10.0.0.2:2\n' }),
    probe: async (proxy) => ({ ok: true, ms: proxy.host === '10.0.0.1' ? latency.A : latency.B }),
  });

  await pool.refresh();
  const first = pool.assign(0);
  assert.equal(first.host, '10.0.0.1', '第一轮 A 更快，排在前面');

  // 第二轮 B 更快 → healthy 变成 [B, A]
  latency.A = 90;
  latency.B = 5;
  await pool.refresh();
  assert.equal(pool.healthy[0].host, '10.0.0.2', '前提：刷新后顺序真的翻转了');

  assert.equal(
    pool.assign(0).host,
    '10.0.0.1',
    '已经分出去的出口必须保持不变 —— 否则每刷新一次就换一次 IP，比不配代理还糟',
  );
});

test('assign：原来的出口消失了才重新分配', async () => {
  const { log } = quietLogger();
  let list = '10.0.0.1:1\n10.0.0.2:2\n';
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => list }),
    probe: async () => ({ ok: true, ms: 1 }),
  });

  await pool.refresh();
  assert.equal(pool.assign(0).host, '10.0.0.1');

  list = '10.0.0.2:2\n'; // 把 A 从池子里摘掉
  await pool.refresh();
  assert.equal(pool.assign(0).host, '10.0.0.2', '原来的出口没了，才换到剩下的那个');
});

test('assign：多账号尽量摊开（优先分给当前账号最少的出口）', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '10.0.0.1:1\n10.0.0.2:2\n' }),
    probe: async () => ({ ok: true, ms: 1 }),
  });
  await pool.refresh();

  const a0 = pool.assign(0);
  const a1 = pool.assign(1);
  assert.notEqual(a0.host, a1.host, '两个号要分到两个出口');
  // 第三个号：两个出口各 1 个账号，回到「分到最少」的那批里按 label 取第一个
  assert.equal(pool.assign(2).host, a0.host);
});

test('status：只暴露打码后的出口，凭据不出网', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => 'socks5://user:secret@10.0.0.1:1080\n',
    }),
    probe: async () => ({ ok: true, ms: 3 }),
  });
  await pool.refresh();

  const status = pool.status();
  assert.equal(status.healthy, 1);
  assert.equal(status.proxies[0], 'socks5://***@10.0.0.1:1080');
  assert.ok(!JSON.stringify(status).includes('secret'));
});

test('parseProxy 与池子配合：坏地址被跳过，不影响其它候选', async () => {
  const { log } = quietLogger();
  const pool = new ProxyPool({
    sources: ['http://list.example/x'],
    logger: log,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => 'socks5://10.0.0.1:1080\nftp://10.0.0.2:21\n10.0.0.3:8080\n',
    }),
    probe: async () => ({ ok: true, ms: 1 }),
  });
  await pool.refresh();
  assert.deepEqual(pool.healthy.map((p) => p.host).sort(), ['10.0.0.1', '10.0.0.3']);
  assert.match(pool.lastError, /不支持的代理协议/);
  assert.equal(parseProxy('10.0.0.3:8080').kind, 'http');
});
