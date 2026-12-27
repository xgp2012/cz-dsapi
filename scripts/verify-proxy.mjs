#!/usr/bin/env node
/**
 * 代理出口的**真实**端到端验证。
 *
 * 与 `npm test` 的分工：
 *   - 单测（test/proxy*.test.mjs）验证握手字节、错误映射、分配逻辑，**不联网**；
 *   - 这个脚本验证「隧道 + TLS 真的能走通」和「代理池真的能让不同账号走不同出口」，
 *     需要真实网络与真实代理进程 —— 按 §14.1 的规矩，这类验证放脚本，不进 `npm test`。
 *
 * 用法：
 *   node scripts/verify-proxy.mjs                 # 全部
 *   node scripts/verify-proxy.mjs --only protocols
 *   node scripts/verify-proxy.mjs --target https://example.com/   # 换验证目标
 *
 * 默认验证目标就是本服务的上游（`DEEPSEEK_BASE_URL`，默认 chat.deepseek.com）——
 * 只发一个 GET /，不碰任何 API，也不消耗账号额度。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import { destroyProxyAgents, maskProxy, parseProxy, proxyFetch } from '../src/direct/proxy.mjs';
import {
  startHttpConnect,
  startHttpConnectTunnel,
  startSocks4,
  startSocks5,
} from '../test/helpers/fake-proxy.mjs';

const root = path.resolve(import.meta.dirname, '..');
const only = (() => {
  const i = process.argv.indexOf('--only');
  return i > -1 ? process.argv[i + 1] : null;
})();
const targetUrl = (() => {
  const i = process.argv.indexOf('--target');
  if (i > -1) return process.argv[i + 1];
  return (process.env.DEEPSEEK_BASE_URL || 'https://chat.deepseek.com').replace(/\/+$/, '');
})();

/**
 * `https://` 代理需要「到代理这一段」的证书可信。本地没有可信 CA，
 * 所以这里用**自签 CA** 的方式验证：调用方用 openssl 生成 CA + 证书，
 * 脚本带着 `NODE_EXTRA_CA_CERTS` 重新执行自己（这是 Node 支持的、唯一干净的注入方式）。
 *
 *   node scripts/verify-proxy.mjs --tls-proxy-ca ca.pem --tls-proxy-cert srv.pem --tls-proxy-key srv.key
 */
const tlsProxyArgs = (() => {
  const get = (flag) => {
    const i = process.argv.indexOf(flag);
    return i > -1 ? process.argv[i + 1] : null;
  };
  const ca = get('--tls-proxy-ca');
  const cert = get('--tls-proxy-cert');
  const key = get('--tls-proxy-key');
  return ca && cert && key ? { ca, cert, key } : null;
})();

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra });
  console.log(`${ok ? '\x1b[32m✔\x1b[0m' : '\x1b[31m✖\x1b[0m'} ${name}${extra ? `  \x1b[90m${extra}\x1b[0m` : ''}`);
};
const section = (title) => console.log(`\n\x1b[1m--- ${title} ---\x1b[0m`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ *
 * A. 六种协议写法：隧道 + TLS 到真实上游
 * ------------------------------------------------------------------ */

async function verifyProtocols() {
  section(`协议端到端（目标 ${targetUrl}）`);
  const url = `${targetUrl}/`;
  const httpProxy = await startHttpConnectTunnel();
  const socks5Proxy = await startSocks5();
  const socks4Proxy = await startSocks4();

  const cases = [
    ['http', `http://127.0.0.1:${httpProxy.port}`],
    ['socks5', `socks5://127.0.0.1:${socks5Proxy.port}`],
    ['socks5h', `socks5h://127.0.0.1:${socks5Proxy.port}`],
    ['socks4', `socks4://127.0.0.1:${socks4Proxy.port}`],
    ['socks4a', `socks4a://127.0.0.1:${socks4Proxy.port}`],
  ];

  for (const [label, raw] of cases) {
    const started = Date.now();
    try {
      const res = await proxyFetch(parseProxy(raw), url, { method: 'GET' });
      const ms = Date.now() - started;
      // 只要拿到 HTTP 状态就说明：代理握手成功 + 隧道通 + TLS 握手成功 + 收到响应
      check(
        `${label}：隧道 + TLS 到真实上游`,
        typeof res.status === 'number' && res.status < 500,
        `HTTP ${res.status}，${ms}ms`,
      );
      await res.text().catch(() => '');
    } catch (err) {
      check(`${label}：隧道 + TLS 到真实上游`, false, err.message);
    }
  }

  // https 代理：需要「到代理这一段」的证书可信。本地没有可信 CA，所以要么用
  // `--tls-proxy-*` 自签（脚本会带 NODE_EXTRA_CA_CERTS 重新执行自己），
  // 要么用 `--https-proxy` 指向自己的真实 https 代理。
  const httpsProxy = process.argv.indexOf('--https-proxy');
  if (httpsProxy > -1) {
    const raw = process.argv[httpsProxy + 1];
    try {
      const res = await proxyFetch(parseProxy(raw), url, { method: 'GET' });
      check('https 代理（外部指定）：隧道 + TLS 到真实上游', res.status < 500, `HTTP ${res.status}`);
      await res.text().catch(() => '');
    } catch (err) {
      check('https 代理（外部指定）：隧道 + TLS 到真实上游', false, err.message);
    }
  } else if (tlsProxyArgs) {
    const tlsProxy = await startTlsConnectProxy(tlsProxyArgs);
    try {
      const res = await proxyFetch(parseProxy(`https://127.0.0.1:${tlsProxy.port}`), url, { method: 'GET' });
      check('https 代理（自签 CA）：隧道 + TLS 到真实上游', res.status < 500, `HTTP ${res.status}`);
      await res.text().catch(() => '');
      const upstreamUrl = new URL(url);
      const expected = `${upstreamUrl.hostname}:${upstreamUrl.port || 443}`;
      check('https 代理：CONNECT 请求行正确', tlsProxy.seen.url === expected, `${tlsProxy.seen.url} vs ${expected}`);
    } catch (err) {
      check('https 代理（自签 CA）：隧道 + TLS 到真实上游', false, err.message);
    } finally {
      tlsProxy.close();
    }
  } else {
    console.log(
      '  \x1b[33m·\x1b[0m https:// 代理跳过：本地没有可信证书（自签会被正确拒绝）。' +
        '用 --tls-proxy-ca/cert/key 自签验证，或 --https-proxy https://user:pass@host:port 指向真实 https 代理',
    );
  }

  httpProxy.close();
  socks5Proxy.close();
  socks4Proxy.close();
  destroyProxyAgents();
}

/* ------------------------------------------------------------------ *
 * B. 失败场景：错误必须可读
 * ------------------------------------------------------------------ */

async function verifyFailures() {
  section('失败场景');
  const url = `${targetUrl}/`;

  // 1) 代理端口没人监听
  const dead = http.createServer();
  const deadPort = await new Promise((r) => dead.listen(0, '127.0.0.1', () => r(dead.address().port)));
  await new Promise((r) => dead.close(r));
  try {
    await proxyFetch(parseProxy(`http://127.0.0.1:${deadPort}`), url);
    check('代理连不上：报错', false, '竟然成功了');
  } catch (err) {
    check('代理连不上：报错带代理地址', /代理 http:\/\/127\.0\.0\.1:\d+ 不可用/.test(err.message), err.message.slice(0, 80));
  }

  // 2) SOCKS5 认证失败
  const authProxy = await startSocks5({ username: 'u', password: 'right' });
  try {
    await proxyFetch(parseProxy(`socks5h://u:wrong@127.0.0.1:${authProxy.port}`), url);
    check('SOCKS5 认证失败：报错', false, '竟然成功了');
  } catch (err) {
    check('SOCKS5 认证失败：错误可读', /认证失败/.test(err.message), err.message.slice(0, 80));
  }
  authProxy.close();

  // 3) CONNECT 被代理拒绝（407）
  const rejectProxy = await startHttpConnect({ status: 407 });
  try {
    await proxyFetch(parseProxy(`http://127.0.0.1:${rejectProxy.port}`), url);
    check('CONNECT 被拒：报错', false, '竟然成功了');
  } catch (err) {
    check('CONNECT 407：错误里带状态行', /代理拒绝 CONNECT（HTTP\/1\.1 407/.test(err.message), err.message.slice(0, 80));
  }
  rejectProxy.close();
  destroyProxyAgents();
}

/* ------------------------------------------------------------------ *
 * C. 代理池端到端：两个账号真的从两个出口出去
 * ------------------------------------------------------------------ */

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startProcess(args, env) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  return { child, log: () => log };
}

async function waitFor(url, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    if (Date.now() > deadline) return false;
    await sleep(150);
  }
}

async function verifyPool() {
  section('代理池端到端（真服务进程 + 两个真 SOCKS5 出口）');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'czdsapi-verify-pool-'));
  const listFile = path.join(dataDir, 'proxies.txt');

  const proxyA = await startSocks5();
  const proxyB = await startSocks5();
  fs.writeFileSync(listFile, `socks5://127.0.0.1:${proxyA.port}\nsocks5://127.0.0.1:${proxyB.port}\n`, 'utf8');
  fs.writeFileSync(
    path.join(dataDir, 'auth.json'),
    JSON.stringify({ tokens: ['verify-token-aaaaaaaa', 'verify-token-bbbbbbbb'] }),
  );

  // 假上游：池子探活会连它的 host:port（http 目标不做 TLS，见 probeProxy）
  const upstream = startProcess([path.join(root, 'test', 'e2e', 'fake-upstream.mjs')], { FAKE_PORT: '0' });
  const upstreamUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('假上游启动超时')), 10_000);
    const onData = (chunk) => {
      const text = String(chunk);
      // 假上游打印的是 {"ready":true,"url":"http://127.0.0.1:PORT"}
      const m = text.match(/"url":"([^"]+)"/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    upstream.child.stdout.on('data', onData);
  });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const service = startProcess([path.join(root, 'src', 'index.mjs')], {
    DATA_DIR: dataDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    LOG_LEVEL: 'info',
    WARMUP: 'false',
    SAVE_ARTIFACTS: 'false',
    RATE_LIMIT_ENABLED: 'false',
    ENGINE: 'direct',
    DEEPSEEK_USER_TOKEN: '',
    API_KEY: '',
    DEEPSEEK_BASE_URL: upstreamUrl,
    POW_BIN: path.join(root, 'bin', 'ds-pow'),
    DEEPSEEK_PROXY_POOL_SOURCES: listFile,
    PROXY_POOL_REFRESH_MS: '60000',
  });

  try {
    if (!(await waitFor(`${base}/healthz`))) {
      check('服务启动', false, service.log().slice(-300));
      return;
    }
    check('服务启动', true);

    // 等池子探活完（两个候选，很快）
    let pool = null;
    for (let i = 0; i < 60; i += 1) {
      const h = await (await fetch(`${base}/healthz`)).json();
      pool = h.proxyPool;
      if (pool?.healthy >= 2) break;
      await sleep(250);
    }
    check('池子探活出 2 个可用出口', pool?.healthy === 2, JSON.stringify({ candidates: pool?.candidates, healthy: pool?.healthy, err: pool?.lastError }));

    const health = await (await fetch(`${base}/healthz`)).json();
    const proxies = (health.accounts ?? []).map((a) => a.proxy);
    check('两个账号分到不同出口', proxies.length === 2 && proxies[0] !== proxies[1], JSON.stringify(proxies));
    check(
      '出口在状态里是打码的（无凭据时即 protocol://host:port）',
      proxies.every((p) => /^socks5:\/\/127\.0\.0\.1:\d+$/.test(p ?? '')),
      JSON.stringify(proxies),
    );

    // 两个请求 → 两个出口都该被用到
    const ask = () =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: '你好' }] }),
      }).then((r) => r.json());

    const r1 = await ask();
    await sleep(200);
    const r2 = await ask();
    check('两个请求都成功', Boolean(r1?.choices?.[0]?.message) && Boolean(r2?.choices?.[0]?.message), '');
    check('出口 A 收到过连接', proxyA.seen.connections >= 1, `connections=${proxyA.seen.connections}`);
    check('出口 B 收到过连接', proxyB.seen.connections >= 1, `connections=${proxyB.seen.connections}`);

    // 出口 A 挂掉：请求仍应成功（冷却 + 换号）
    proxyA.close();
    await sleep(200);
    const r3 = await ask().catch((err) => ({ error: err.message }));
    check('一个出口挂掉后请求仍然成功', Boolean(r3?.choices?.[0]?.message), JSON.stringify(r3).slice(0, 100));

    // 「网页改」的持久化路径：写 settings.json → 重启 → /healthz 反映
    const settingsFile = path.join(dataDir, 'settings.json');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({ DEEPSEEK_PROXY_POOL_SOURCES: '', PROXY_POOL_MAX: '7' }, null, 2),
    );
    service.child.kill();
    await sleep(800);
    const restarted = startProcess([path.join(root, 'src', 'index.mjs')], {
      DATA_DIR: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'info',
      WARMUP: 'false',
      ENGINE: 'direct',
      DEEPSEEK_USER_TOKEN: '',
      API_KEY: '',
      DEEPSEEK_BASE_URL: upstreamUrl,
      POW_BIN: path.join(root, 'bin', 'ds-pow'),
      // 注意：**不传** DEEPSEEK_PROXY_POOL_SOURCES，靠 settings.json
    });
    try {
      if (!(await waitFor(`${base}/healthz`))) {
        check('重启后服务可用', false, restarted.log().slice(-300));
      } else {
        const h2 = await (await fetch(`${base}/healthz`)).json();
        check('settings.json 里的池子配置生效（关闭池子）', h2.proxyPool === null, JSON.stringify(h2.proxyPool));
        check('账号回落直连', (h2.accounts ?? []).every((a) => a.proxy === null), JSON.stringify((h2.accounts ?? []).map((a) => a.proxy)));
      }
    } finally {
      restarted.child.kill();
    }
  } finally {
    service.child.kill();
    upstream.child.kill();
    proxyA.close();
    proxyB.close();
    destroyProxyAgents();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * 订阅：Clash 配置 / base64 / 鉴权头
 * ------------------------------------------------------------------ */

async function verifySubscription() {
  section('代理订阅端到端（Clash 配置 + base64 + 鉴权头）');

  const proxyA = await startSocks5();
  const proxyB = await startSocks5();
  const clash = `port: 7890
mode: rule
proxies:
  - name: "ss-ignored"
    type: ss
    server: 1.1.1.1
    port: 443
    password: x
  - name: "verify-a"
    type: socks5
    server: 127.0.0.1
    port: ${proxyA.port}
  - name: "verify-b"
    type: socks5
    server: 127.0.0.1
    port: ${proxyB.port}
`;

  // 假订阅服务器：/clash.yaml 要 Bearer 头；/sub.b64 返回 base64
  const subServer = http.createServer((req, res) => {
    if (req.url.startsWith('/sub.b64')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(Buffer.from(clash, 'utf8').toString('base64'));
      return;
    }
    const auth = req.headers.authorization ?? '';
    if (auth !== 'Bearer verify-token') {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('unauthorized');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/yaml' });
    res.end(clash);
  });
  const subPort = await new Promise((resolve) => {
    subServer.listen(0, '127.0.0.1', () => resolve(subServer.address().port));
  });
  const subBase = `http://127.0.0.1:${subPort}`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'czdsapi-verify-sub-'));
  fs.writeFileSync(
    path.join(dataDir, 'auth.json'),
    JSON.stringify({ tokens: ['verify-token-aaaaaaaa'] }),
  );
  const upstream = startProcess([path.join(root, 'test', 'e2e', 'fake-upstream.mjs')], { FAKE_PORT: '0' });
  const upstreamUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('假上游启动超时')), 10_000);
    const onData = (chunk) => {
      const m = String(chunk).match(/"url":"([^"]+)"/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    upstream.child.stdout.on('data', onData);
  });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const spawnService = (env) =>
    startProcess([path.join(root, 'src', 'index.mjs')], {
      DATA_DIR: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'info',
      WARMUP: 'false',
      SAVE_ARTIFACTS: 'false',
      RATE_LIMIT_ENABLED: 'false',
      ENGINE: 'direct',
      DEEPSEEK_USER_TOKEN: '',
      API_KEY: '',
      DEEPSEEK_BASE_URL: upstreamUrl,
      POW_BIN: path.join(root, 'bin', 'ds-pow'),
      PROXY_POOL_REFRESH_MS: '60000',
      ...env,
    });

  const waitPool = async (expect) => {
    for (let i = 0; i < 80; i += 1) {
      try {
        const h = await (await fetch(`${base}/healthz`)).json();
        if (expect(h.proxyPool)) return h;
      } catch {
        /* 还没起来 */
      }
      await sleep(250);
    }
    return null;
  };

  let service = spawnService({
    DEEPSEEK_PROXY_POOL_SOURCES: `${subBase}/clash.yaml`,
    DEEPSEEK_PROXY_POOL_HEADERS: 'Authorization: Bearer verify-token',
  });
  try {
    if (!(await waitFor(`${base}/healthz`))) {
      check('服务启动（带鉴权头拉 Clash 订阅）', false, service.log().slice(-300));
      return;
    }
    const h = await waitPool((p) => p?.healthy >= 2);
    check('Clash 订阅被解析成 2 个出口', h?.proxyPool?.healthy === 2, JSON.stringify(h?.proxyPool && { kind: h.proxyPool.kind, healthy: h.proxyPool.healthy, skipped: h.proxyPool.skipped }));
    check('识别出格式是 clash', h?.proxyPool?.kind === 'clash', String(h?.proxyPool?.kind));
    check('ss 节点被跳过并计数', h?.proxyPool?.skipped?.ss === 1, JSON.stringify(h?.proxyPool?.skipped));
  } finally {
    service.child.kill();
  }

  // 鉴权头不对 → 401，错误要能看见，而不是"拉到了 0 个"这种无声失败
  service = spawnService({ DEEPSEEK_PROXY_POOL_SOURCES: `${subBase}/clash.yaml`, DEEPSEEK_PROXY_POOL_HEADERS: '' });
  try {
    if (await waitFor(`${base}/healthz`)) {
      const h = await waitPool((p) => p && p.healthy === 0 && p.lastRefreshAt);
      check('鉴权失败时给出可读错误', /401/.test(h?.proxyPool?.lastError ?? ''), JSON.stringify(h?.proxyPool?.lastError).slice(0, 120));
    } else {
      check('鉴权失败时给出可读错误', false, '服务没起来');
    }
  } finally {
    service.child.kill();
  }

  // base64 订阅
  service = spawnService({ DEEPSEEK_PROXY_POOL_SOURCES: `${subBase}/sub.b64` });
  try {
    if (await waitFor(`${base}/healthz`)) {
      const h = await waitPool((p) => p?.healthy >= 2);
      check('base64 订阅也能解析', h?.proxyPool?.healthy === 2, JSON.stringify(h?.proxyPool && { kind: h.proxyPool.kind, healthy: h.proxyPool.healthy }));
      check('base64 被识别出来', String(h?.proxyPool?.kind).includes('base64'), String(h?.proxyPool?.kind));
    } else {
      check('base64 订阅也能解析', false, '服务没起来');
    }
  } finally {
    service.child.kill();
    upstream.child.kill();
    subServer.close();
    proxyA.close();
    proxyB.close();
    destroyProxyAgents();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * https:// 代理：用自签 CA 起一个真的 TLS CONNECT 代理
 * ------------------------------------------------------------------ */

async function startTlsConnectProxy({ cert, key }) {
  const seen = { connections: 0, method: null, url: null };
  const server = tls.createServer(
    { cert: fs.readFileSync(cert), key: fs.readFileSync(key) },
    (socket) => {
      seen.connections += 1;
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('latin1');
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        socket.off('data', onData);
        const [method, url] = buf.slice(0, end).split('\r\n')[0].split(' ');
        seen.method = method;
        seen.url = url;
        const [host, portText] = url.split(':');
        const upstream = net.connect({ host, port: Number(portText || 443) });
        upstream.once('connect', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        upstream.once('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
      };
      socket.on('data', onData);
    },
  );
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { port, seen, close: () => server.close() };
}

/* ------------------------------------------------------------------ *
 * E. VMess 真机：只有用户自己的节点才能验
 * ------------------------------------------------------------------ */

/**
 * VMess 没法在脚本里凭空造一个「真实节点」：它是端到端加密隧道，
 * 服务端实现（v2ray / xray）不在这个仓库里。所以这一段**必须由用户提供节点**：
 *
 *   node scripts/verify-proxy.mjs --only vmess --node 'vmess://eyJhZGQiOi...'
 *
 * 单测里的规范服务端能证明「帧格式自洽、双向通」，但证明不了「真实服务端认」。
 * 这一段补的就是后者。
 */
async function verifyVmess() {
  section('E. VMess 真机节点');
  const i = process.argv.indexOf('--node');
  const raw = i > -1 ? process.argv[i + 1] : null;
  if (!raw) {
    check('VMess 真机节点', true, '未提供 --node，跳过（单测已覆盖帧格式）');
    return;
  }

  let node;
  try {
    node = parseProxy(raw);
  } catch (err) {
    check('VMess 链接解析', false, err.message);
    return;
  }
  check('VMess 链接解析', node?.kind === 'vmess', `${node?.label} 传输=${node?.network} tls=${node?.tls}`);
  if (node?.kind !== 'vmess') return;

  // uuid 是凭据，绝不能出现在日志里
  check('VMess 展示名不含 uuid', !String(node.label).includes(node.uuid), node.label);

  try {
    const started = Date.now();
    const res = await proxyFetch(node, `${targetUrl}/`, { method: 'GET' });
    const ms = Date.now() - started;
    check(
      'VMess 隧道 + TLS 到真实上游',
      res.status < 500,
      `HTTP ${res.status} ${ms}ms`,
    );
    await res.text().catch(() => '');
  } catch (err) {
    check('VMess 隧道 + TLS 到真实上游', false, err.message);
  }
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

// 自签 CA 的信任只能通过启动参数注入（NODE_EXTRA_CA_CERTS 必须在进程启动时生效），
// 所以这里带 env 重新执行自己一次 —— 比在生产代码里开一个"跳过校验"的开关干净得多。
if (tlsProxyArgs && process.env.NODE_EXTRA_CA_CERTS !== tlsProxyArgs.ca) {
  const { spawnSync } = await import('node:child_process');
  const child = spawnSync(process.execPath, [import.meta.filename, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: tlsProxyArgs.ca },
  });
  process.exit(child.status ?? 1);
}

console.log(`\n代理出口验证（Node ${process.version}，目标 ${targetUrl}）`);

try {
  if (!only || only === 'protocols') await verifyProtocols();
  if (!only || only === 'failures') await verifyFailures();
  if (!only || only === 'pool') await verifyPool();
  if (!only || only === 'subscription') await verifySubscription();
  if (!only || only === 'vmess') await verifyVmess();
} catch (err) {
  check('脚本异常', false, err.message);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${'='.repeat(60)}`);
console.log(`检查项: ${results.length}  通过: ${results.length - failed.length}  失败: ${failed.length}`);
if (failed.length) {
  console.log('\n失败项：');
  for (const f of failed) console.log(`  ✖ ${f.name} ${f.extra}`);
}
process.exit(failed.length ? 1 : 0);
