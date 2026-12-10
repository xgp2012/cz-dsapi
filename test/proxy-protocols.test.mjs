import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { destroyProxyAgents, maskProxy, parseProxy, proxyFetch } from '../src/direct/proxy.mjs';
import { startHttpConnect, startSocks4, startSocks5 } from './helpers/fake-proxy.mjs';

/*
 * 多协议代理（§6.7）：http / https / socks4 / socks4a / socks5 / socks5h。
 *
 * 这里验证的是**握手字节与错误映射**，而不是「能不能连上」—— 版本号、方法协商、
 * 认证子协商、地址类型、应答码，任何一处写错都只在真实代理上暴露，
 * 报错还只有一句"代理不可用"。所以用假代理逐字节核对。
 *
 * 已知不覆盖：CONNECT/SOCKS 之后的 **TLS 腿**（本地没有 localhost 的可信证书，
 * 硬测只能关掉证书校验，那会顺手把生产代码的校验也测没）。
 * 明文目标走完整路径，隧道内的 TLS 由 `tls.connect` 标准行为保证。
 */

/** 一个极简 HTTP 上游：用来验证隧道里数据真的通了 */
async function startUpstream() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`upstream:${req.url}`);
  });
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  // 必须把已建立的连接也断掉：keep-alive 连接会让 server.close() 一直等下去，
  // 整个测试文件被挂住（这就是第一版测试超时的第二个原因）。
  return { port, close: () => {
    server.closeAllConnections?.();
    server.close();
  } };
}

test('parseProxy：六种协议都认识，并归一化 kind / remoteDns', () => {
  const cases = [
    ['http://h:8080', 'http', false],
    ['https://h:8443', 'http', false],
    ['socks4://h:1080', 'socks4', false],
    ['socks4a://h:1080', 'socks4', true],
    ['socks5://u:p@h:1080', 'socks5', false],
    ['socks5h://h:1080', 'socks5', true],
  ];
  for (const [raw, kind, remoteDns] of cases) {
    const proxy = parseProxy(raw);
    assert.equal(proxy.kind, kind, `${raw} 的 kind`);
    assert.equal(proxy.remoteDns, remoteDns, `${raw} 的 remoteDns`);
  }

  assert.equal(parseProxy('socks5://h').port, 1080, 'SOCKS 默认端口 1080');
  assert.equal(parseProxy('http://h').port, 8080, 'http 代理默认 8080');
  assert.equal(parseProxy('https://h').port, 443);
  assert.throws(() => parseProxy('ftp://h:21'), /不支持的代理协议/);
});

test('maskProxy：SOCKS 的凭据也要打码', () => {
  assert.equal(maskProxy(parseProxy('socks5://user:pass@10.0.0.1:1080')), 'socks5://***@10.0.0.1:1080');
  assert.equal(maskProxy(parseProxy('socks4://user@10.0.0.1:1080')), 'socks4://***@10.0.0.1:1080');
});

test('SOCKS5（域名交给代理解析）：握手 → 隧道 → 数据能通', async () => {
  const upstream = await startUpstream();
  const proxy = await startSocks5();
  try {
    const res = await proxyFetch(parseProxy(`socks5h://127.0.0.1:${proxy.port}`), `http://127.0.0.1:${upstream.port}/hello`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'upstream:/hello');

    assert.deepEqual(proxy.seen.methods, [0x00], '无凭据时只提供 0x00');
    assert.equal(proxy.seen.target.host, '127.0.0.1', 'socks5h 应把域名原样交给代理');
    assert.equal(proxy.seen.target.port, upstream.port);
  } finally {
    proxy.close();
    upstream.close();
    destroyProxyAgents();
  }
});

test('SOCKS5：本地解析（socks5://）时地址类型是 IPv4', async () => {
  const upstream = await startUpstream();
  const proxy = await startSocks5();
  try {
    await proxyFetch(parseProxy(`socks5://127.0.0.1:${proxy.port}`), `http://localhost:${upstream.port}/x`);
    assert.equal(proxy.seen.target.atyp, 0x01, 'socks5:// 要求本地解析成 IPv4（ATYP=0x01）');
    assert.equal(proxy.seen.target.host, '127.0.0.1');
  } finally {
    proxy.close();
    upstream.close();
    destroyProxyAgents();
  }
});

test('SOCKS5：用户名密码走 RFC 1929 子协商', async () => {
  const upstream = await startUpstream();
  const proxy = await startSocks5({ username: 'alice', password: 's3cret' });
  try {
    const res = await proxyFetch(
      parseProxy(`socks5h://alice:s3cret@127.0.0.1:${proxy.port}`),
      `http://127.0.0.1:${upstream.port}/auth`,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(proxy.seen.methods, [0x00, 0x02], '有凭据时要同时提供 0x00 与 0x02');
    assert.deepEqual(proxy.seen.auth, { ver: 1, user: 'alice', pass: 's3cret' });
  } finally {
    proxy.close();
    upstream.close();
    destroyProxyAgents();
  }
});

test('SOCKS5：认证失败 / 应答码失败都要有可读的错误', async () => {
  const upstream = await startUpstream();
  const authProxy = await startSocks5({ username: 'alice', password: 'right' });
  const refuseProxy = await startSocks5({ reply: 0x05 });
  try {
    await assert.rejects(
      proxyFetch(parseProxy(`socks5h://alice:wrong@127.0.0.1:${authProxy.port}`), `http://127.0.0.1:${upstream.port}/x`),
      (err) => {
        assert.match(err.message, /代理 socks5h:\/\/127\.0\.0\.1:\d+ 不可用/);
        assert.match(err.message, /认证失败/);
        return true;
      },
    );

    await assert.rejects(
      proxyFetch(parseProxy(`socks5h://127.0.0.1:${refuseProxy.port}`), `http://127.0.0.1:${upstream.port}/x`),
      (err) => {
        assert.match(err.message, /连接被拒绝/, '应答码 0x05 要翻译成人话');
        return true;
      },
    );
  } finally {
    authProxy.close();
    refuseProxy.close();
    upstream.close();
    destroyProxyAgents();
  }
});

test('SOCKS4a：请求里带 userid 与域名', async () => {
  const upstream = await startUpstream();
  const proxy = await startSocks4();
  try {
    const res = await proxyFetch(
      parseProxy(`socks4a://bob@127.0.0.1:${proxy.port}`),
      `http://127.0.0.1:${upstream.port}/s4a`,
    );
    assert.equal(res.status, 200);
    assert.equal(proxy.seen.version, 0x04);
    assert.equal(proxy.seen.command, 0x01);
    assert.equal(proxy.seen.user, 'bob', 'SOCKS4 的用户名就是 userid');
    assert.equal(proxy.seen.ip, '0.0.0.1', 'SOCKS4a 用 0.0.0.1 表示"域名在后面"');
    assert.equal(proxy.seen.hostname, '127.0.0.1');
    assert.equal(proxy.seen.port, upstream.port);
  } finally {
    proxy.close();
    upstream.close();
    destroyProxyAgents();
  }
});

test('SOCKS4：被拒绝时错误里带应答码', async () => {
  const upstream = await startUpstream();
  const proxy = await startSocks4({ reply: 0x5b });
  try {
    await assert.rejects(
      proxyFetch(parseProxy(`socks4://127.0.0.1:${proxy.port}`), `http://127.0.0.1:${upstream.port}/x`),
      (err) => {
        assert.match(err.message, /SOCKS4 代理拒绝连接（应答码 0x5b）/);
        return true;
      },
    );
  } finally {
    proxy.close();
    upstream.close();
    destroyProxyAgents();
  }
});

test('HTTP CONNECT：请求行与 Proxy-Authorization 正确（回归）', async () => {
  const proxy = await startHttpConnect({ status: 200 });
  try {
    // 目标不可达也没关系：这里只验证 CONNECT 请求本身。
    // 假代理在回完 200 后立刻断开，所以隧道上的 TLS 会很快失败而不是挂住。
    await proxyFetch(parseProxy(`http://u:p@127.0.0.1:${proxy.port}`), 'https://target.example/api').catch(() => {});
    assert.equal(proxy.seen.method, 'CONNECT');
    assert.equal(proxy.seen.url, 'target.example:443');
    assert.equal(proxy.seen.auth, `Basic ${Buffer.from('u:p').toString('base64')}`);
  } finally {
    proxy.close();
    destroyProxyAgents();
  }
});
