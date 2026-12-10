import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

import {
  destroyProxyAgents,
  maskProxy,
  parseProxy,
  proxyFetch,
  serializeBody,
} from '../src/direct/proxy.mjs';

/*
 * 每号独立出口（docs/DEVELOPMENT.md §6.7）。
 *
 * 这一层的测试重点不是「能不能连通」，而是三件容易出错、出错又很难发现的事：
 *   1. 代理地址解析：凭据、默认端口、拒绝 SOCKS；
 *   2. 打码：状态/日志里**绝不能**出现代理密码；
 *   3. 请求确实走代理：明文目标用绝对 URI，https 目标用 CONNECT + Proxy-Authorization。
 *
 * 注意 https 目标的隧道在测试里只验证到「CONNECT 握手 + 认证头 + 错误映射」——
 * 再往后的 TLS 需要给 localhost 签一张受信任证书，本地没有可信 CA，
 * 硬做只能关掉证书校验，那会顺手把生产代码的校验也测没了。
 */

const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

test('parseProxy：http / https / 省略协议 / 带凭据', () => {
  const plain = parseProxy('http://10.0.0.1:8080');
  assert.equal(plain.protocol, 'http:');
  assert.equal(plain.host, '10.0.0.1');
  assert.equal(plain.port, 8080);
  assert.equal(plain.auth, null);

  const noScheme = parseProxy('10.0.0.2:3128');
  assert.equal(noScheme.protocol, 'http:', '省略协议按 http 处理（运维常见写法）');
  assert.equal(noScheme.port, 3128);

  const secure = parseProxy('https://proxy.example.com');
  assert.equal(secure.protocol, 'https:');
  assert.equal(secure.port, 443, 'https 代理默认 443');

  const withAuth = parseProxy('http://user:p%40ss@10.0.0.3:8080');
  assert.equal(
    withAuth.auth,
    `Basic ${Buffer.from('user:p@ss').toString('base64')}`,
    '凭据要 URL 解码后再 base64',
  );

  assert.equal(parseProxy(''), null);
  assert.equal(parseProxy(null), null);
});

test('parseProxy：拒绝不支持的协议与坏端口', () => {
  // SOCKS 已经支持了（见 test/proxy-protocols.test.mjs），这里用真正不支持的协议
  assert.throws(() => parseProxy('ftp://127.0.0.1:21'), /不支持的代理协议/);
  assert.throws(() => parseProxy('socks3://127.0.0.1:1080'), /不支持的代理协议/);
  assert.throws(() => parseProxy('socks://127.0.0.1:1080'), /不支持的代理协议/);
  assert.throws(() => parseProxy('http://host:99999'), /端口/);
  assert.throws(() => parseProxy('http://'), /无法解析|缺少主机名/);
});

test('maskProxy：绝不泄露凭据', () => {
  const masked = maskProxy(parseProxy('http://user:secret@10.0.0.1:8080'));
  assert.ok(!masked.includes('secret'), '打码后不能出现密码');
  assert.ok(!masked.includes('user'), '打码后连用户名也不显示');
  assert.match(masked, /\*\*\*@10\.0\.0\.1:8080/);

  assert.equal(maskProxy(null), null);
  assert.equal(maskProxy(parseProxy('http://10.0.0.1:8080')), 'http://10.0.0.1:8080');
});

test('serializeBody：FormData 序列化成 multipart（附件上传依赖这条）', async () => {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('hello-bytes')], { type: 'text/plain' }), 'a.txt');

  const { body, contentType } = await serializeBody(form);
  assert.match(contentType, /^multipart\/form-data; boundary=----czdsapi/);

  const text = body.toString('utf8');
  assert.ok(text.includes('Content-Disposition: form-data; name="file"; filename="a.txt"'));
  assert.ok(text.includes('Content-Type: text/plain'));
  assert.ok(text.includes('hello-bytes'), '文件内容必须原样进 body');
  assert.ok(text.trimEnd().endsWith(`--${contentType.split('boundary=')[1]}--`), '必须有结束分隔符');
});

test('serializeBody：字符串 / Buffer 原样透传', async () => {
  const asString = await serializeBody('{"a":1}');
  assert.equal(asString.body.toString('utf8'), '{"a":1}');
  assert.equal(asString.contentType, null);

  const asBuffer = await serializeBody(Buffer.from([1, 2, 3]));
  assert.deepEqual([...asBuffer.body], [1, 2, 3]);
});

test('proxyFetch（http 目标）：请求行是绝对 URI，Host 是目标主机', async () => {
  const seen = {};
  const proxy = http.createServer((req, res) => {
    seen.method = req.method;
    seen.url = req.url;
    seen.host = req.headers.host;
    seen.body = '';
    req.on('data', (c) => (seen.body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, saw: seen.url }));
    });
  });
  const port = await listen(proxy);
  try {
    const res = await proxyFetch(parseProxy(`127.0.0.1:${port}`), 'http://target.example/api/x?q=1', {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
      body: JSON.stringify({ hello: 1 }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    assert.equal(res.headers.get('content-type'), 'application/json');
    const json = await res.json();
    assert.equal(json.ok, true);

    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, 'http://target.example/api/x?q=1', '明文目标必须用绝对 URI');
    assert.equal(seen.host, 'target.example', 'Host 头要指向目标，不是代理');
    assert.equal(seen.body, '{"hello":1}');
  } finally {
    proxy.close();
    destroyProxyAgents();
  }
});

test('proxyFetch（http 目标）：响应体可以按流读取（SSE 路径依赖）', async () => {
  const proxy = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: a\n\n');
    setTimeout(() => {
      res.write('data: b\n\n');
      res.end();
    }, 10);
  });
  const port = await listen(proxy);
  try {
    const res = await proxyFetch(parseProxy(`127.0.0.1:${port}`), 'http://target.example/stream');
    const frames = [];
    for await (const chunk of res.body) frames.push(chunk.toString('utf8'));
    assert.deepEqual(frames, ['data: a\n\n', 'data: b\n\n']);
  } finally {
    proxy.close();
    destroyProxyAgents();
  }
});

test('proxyFetch（https 目标）：走 CONNECT，并带上 Proxy-Authorization', async () => {
  const seen = {};
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    seen.method = req.method;
    seen.url = req.url;
    seen.auth = req.headers['proxy-authorization'];
    // 拒绝：不需要真的把隧道建起来，验证完握手与错误映射就够
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
  });
  const port = await listen(proxy);
  try {
    await assert.rejects(
      proxyFetch(parseProxy(`http://user:pass@127.0.0.1:${port}`), 'https://target.example/api'),
      (err) => {
        assert.match(err.message, /代理/);
        assert.match(err.message, /407/, '错误信息要带上代理返回的状态行');
        return true;
      },
    );
    assert.equal(seen.method, 'CONNECT');
    assert.equal(seen.url, 'target.example:443', 'CONNECT 的目标必须是 host:port');
    assert.equal(seen.auth, `Basic ${Buffer.from('user:pass').toString('base64')}`);
  } finally {
    proxy.close();
    destroyProxyAgents();
  }
});

test('proxyFetch：代理连不上时报错里带代理地址，且不挂死', async () => {
  // 先占一个端口再放掉，保证这个端口没人监听（不能只 listen 不 close，会把测试进程挂住）
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  await assert.rejects(
    proxyFetch(parseProxy(`127.0.0.1:${port}`), 'http://target.example/x'),
    (err) => {
      assert.match(err.message, /经代理 http:\/\/127\.0\.0\.1:\d+ 请求失败/);
      return true;
    },
  );
});
