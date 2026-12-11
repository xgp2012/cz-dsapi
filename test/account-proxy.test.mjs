import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AccountPool } from '../src/direct/account-pool.mjs';
import { loadProxies, loadTokens, mergeProxyEdits, saveProxies, saveTokens } from '../src/auth.mjs';
import { loadConfig } from '../src/config.mjs';

/*
 * 「每个账号一个出口」的接线测试（传输层见 test/proxy.test.mjs）。
 *
 * 这一层最容易错的是**对齐**：proxies[i] 必须稳定对应 tokens[i]。
 * 一旦错位，A 号的流量就会从 B 号的出口出去 —— 不会报错、不会崩，
 * 只是「每号独立出口」这件事静默失效，而这种问题在日志里几乎看不出来。
 */

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-proxy-'));
const quietLogger = () => {
  const warns = [];
  return {
    warns,
    log: {
      info() {},
      debug() {},
      warn: (...args) => warns.push(args.join(' ')),
    },
  };
};

test('号池：proxies 按下标挂到账号上，没配的为 null（直连）', () => {
  const { log } = quietLogger();
  const pool = new AccountPool({
    tokens: ['token-aaaaaaaaaaaa', 'token-bbbbbbbbbbbb'],
    proxies: ['http://10.0.0.1:8080', null],
    dataDir: tmpDir(),
    logger: log,
  });

  assert.equal(pool.accounts[0].proxy.host, '10.0.0.1');
  assert.equal(pool.accounts[0].proxy.port, 8080);
  assert.equal(pool.accounts[1].proxy, null, '没有代理 = 直连');
});

test('号池：status 暴露打码后的出口，且不含密码', () => {
  const { log } = quietLogger();
  const pool = new AccountPool({
    tokens: ['token-aaaaaaaaaaaa', 'token-bbbbbbbbbbbb'],
    proxies: ['http://user:secret@10.0.0.1:8080', ''],
    dataDir: tmpDir(),
    logger: log,
  });

  const [first, second] = pool.status();
  assert.equal(first.proxy, 'http://***@10.0.0.1:8080');
  assert.ok(!JSON.stringify(first).includes('secret'), '状态里绝不能出现代理密码');
  assert.equal(second.proxy, null);
});

test('号池：坏代理只 warn 并当作直连，不拖垮整个服务', () => {
  const { log, warns } = quietLogger();
  const pool = new AccountPool({
    tokens: ['token-aaaaaaaaaaaa', 'token-bbbbbbbbbbbb'],
    proxies: ['ftp://127.0.0.1:21', 'http://10.0.0.9:8080'],
    dataDir: tmpDir(),
    logger: log,
  });

  assert.equal(pool.accounts[0].proxy, null, '不支持的协议要降级成直连');
  assert.equal(pool.accounts[1].proxy.host, '10.0.0.9', '其它号不受影响');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /账号 #1 的代理配置无效/);
});

test('auth：保存 token 时按 token 保留已有代理（不按下标）', () => {
  const dir = tmpDir();
  const config = { authFile: path.join(dir, 'auth.json') };

  saveTokens(config, ['token-111111111111', 'token-222222222222'], [
    'http://10.0.0.1:8080',
    'http://10.0.0.2:8080',
  ]);
  assert.equal(loadProxies(config).size, 2);

  // 重排 + 不传 proxies：代理必须跟着 token 走
  saveTokens(config, ['token-222222222222', 'token-111111111111']);
  const map = loadProxies(config);
  assert.equal(map.get('token-222222222222'), 'http://10.0.0.2:8080');
  assert.equal(map.get('token-111111111111'), 'http://10.0.0.1:8080');
});

test('auth：saveProxies 与当前号池按下标对齐，空串表示直连', () => {
  const dir = tmpDir();
  const config = { authFile: path.join(dir, 'auth.json') };
  saveTokens(config, ['token-111111111111', 'token-222222222222']);

  const saved = saveProxies(config, ['http://10.0.0.1:8080', '']);
  assert.equal(saved.proxies.length, 2);
  assert.equal(loadProxies(config).get('token-111111111111'), 'http://10.0.0.1:8080');
  assert.equal(loadProxies(config).has('token-222222222222'), false, '空串不进映射');

  // 全部清空后 proxies 字段整体消失（不留一个全空数组）
  saveProxies(config, ['', '']);
  const raw = JSON.parse(fs.readFileSync(config.authFile, 'utf8'));
  assert.equal(raw.proxies, undefined);
});

test('auth：saveProxies 在空号池上拒绝（没有账号就没有出口可配）', () => {
  const config = { authFile: path.join(tmpDir(), 'auth.json') };
  assert.throws(() => saveProxies(config, ['http://10.0.0.1:8080']), /号池是空的/);
});

test('auth：带 BOM 的 auth.json 也能读出 token（否则服务静默变「未配置」）', () => {
  const dir = tmpDir();
  const config = { authFile: path.join(dir, 'auth.json') };
  fs.writeFileSync(
    config.authFile,
    `\uFEFF${JSON.stringify({ tokens: ['token-111111111111'], proxies: ['http://10.0.0.1:8080'] })}`,
    'utf8',
  );

  assert.deepEqual(loadTokens(config), ['token-111111111111']);
  assert.equal(loadProxies(config).get('token-111111111111'), 'http://10.0.0.1:8080');
});

test('mergeProxyEdits：打码行表示「没改」，必须沿用已有代理（不能把 *** 当密码存下去）', () => {
  const tokens = ['token-111111111111', 'token-222222222222'];
  const existing = new Map([['token-111111111111', 'http://user:realpass@10.0.0.1:8080']]);

  // 页面回显的是打码值；用户只改了第 2 行
  const merged = mergeProxyEdits({
    tokens,
    incoming: ['http://***@10.0.0.1:8080', 'http://10.0.0.2:8080'],
    existing,
  });

  assert.deepEqual(merged, [
    'http://user:realpass@10.0.0.1:8080',
    'http://10.0.0.2:8080',
  ]);
});

test('mergeProxyEdits：空行 = 直连；新填的值原样保留', () => {
  const merged = mergeProxyEdits({
    tokens: ['token-111111111111', 'token-222222222222'],
    incoming: ['', 'http://10.0.0.9:3128'],
    existing: new Map([['token-111111111111', 'http://old:8080']]),
  });
  assert.deepEqual(merged, ['', 'http://10.0.0.9:3128']);
});

test('mergeProxyEdits：行数不足时按直连补齐（不会越界）', () => {
  const merged = mergeProxyEdits({
    tokens: ['token-111111111111', 'token-222222222222'],
    incoming: ['http://10.0.0.1:8080'],
    existing: new Map(),
  });
  assert.deepEqual(merged, ['http://10.0.0.1:8080', '']);
});

test('config：DEEPSEEK_PROXY_POOL_LIST 按行解析（Docker 里靠它，不用挂文件）', () => {
  const dir = tmpDir();
  const config = loadConfig({
    DATA_DIR: dir,
    DEEPSEEK_PROXY_POOL_LIST: 'socks5://a:1080\n\n  http://b:8080  \r\n# 注释不是合法代理，但这里只做切行\n',
  });
  assert.deepEqual(config.direct.proxyPool.inline, [
    'socks5://a:1080',
    'http://b:8080',
    '# 注释不是合法代理，但这里只做切行',
  ]);
});

test('config：settings.json 里的多行列表（网页保存的）能读回来', () => {
  const dir = tmpDir();
  const settingsFile = path.join(dir, 'settings.json');
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ DEEPSEEK_PROXY_POOL_LIST: 'socks5://10.0.0.1:1080\nhttp://10.0.0.2:8080' }),
    'utf8',
  );

  const config = loadConfig({ DATA_DIR: dir });
  assert.deepEqual(config.direct.proxyPool.inline, ['socks5://10.0.0.1:1080', 'http://10.0.0.2:8080']);
  assert.deepEqual(config.direct.proxyPool.sources, []);
});

test('config：代理优先级 = auth.json > DEEPSEEK_PROXIES > DEEPSEEK_PROXY', () => {
  const dir = tmpDir();
  const authFile = path.join(dir, 'auth.json');
  fs.writeFileSync(
    authFile,
    JSON.stringify({
      token: 'token-111111111111',
      tokens: ['token-111111111111', 'token-222222222222'],
      proxies: ['http://file-1:8080', ''],
    }),
  );

  // 1) auth.json 里有：文件值优先，第二项回落到环境变量列表的同下标
  const withFile = loadConfig({
    DATA_DIR: dir,
    DEEPSEEK_PROXIES: 'http://env-1:8080,http://env-2:8080',
  });
  assert.deepEqual(withFile.deepseek.proxies, ['http://file-1:8080', 'http://env-2:8080']);

  // 2) 文件里没有：用 DEEPSEEK_PROXIES
  fs.writeFileSync(authFile, JSON.stringify({ tokens: ['token-111111111111', 'token-222222222222'] }));
  const withEnv = loadConfig({
    DATA_DIR: dir,
    DEEPSEEK_PROXIES: 'http://env-1:8080,http://env-2:8080',
  });
  assert.deepEqual(withEnv.deepseek.proxies, ['http://env-1:8080', 'http://env-2:8080']);

  // 3) 只有单个 DEEPSEEK_PROXY：所有号共用（只适合单号）
  const withSingle = loadConfig({ DATA_DIR: dir, DEEPSEEK_PROXY: 'http://one:3128' });
  assert.deepEqual(withSingle.deepseek.proxies, ['http://one:3128', 'http://one:3128']);

  // 4) 都没有：全是 null（直连）
  const none = loadConfig({ DATA_DIR: dir });
  assert.deepEqual(none.deepseek.proxies, [null, null]);
});

test('config：tokens 与 proxies 长度始终一致（多一个少一个都不行）', () => {
  const dir = tmpDir();
  const authFile = path.join(dir, 'auth.json');
  fs.writeFileSync(
    authFile,
    JSON.stringify({
      tokens: ['token-111111111111', 'token-222222222222', 'token-333333333333'],
      proxies: ['http://only-one:8080'],
    }),
  );

  const config = loadConfig({ DATA_DIR: dir });
  assert.equal(config.deepseek.tokens.length, 3);
  assert.equal(
    config.deepseek.proxies.length,
    config.deepseek.tokens.length,
    'proxies 必须与 tokens 等长，否则 engine 侧会按下标取到 undefined',
  );
  assert.deepEqual(config.deepseek.proxies, ['http://only-one:8080', null, null]);
});
