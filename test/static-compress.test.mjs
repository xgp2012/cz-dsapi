import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createAdminHandler } from '../src/admin/routes.mjs';
import { acceptsGzip, isCompressible, planFor, _clearCache, _internals } from '../src/admin/static-compress.mjs';

/**
 * 控制台静态资源的传输压缩。
 *
 * 背景：主 JS 有 400+ KB，之前是**未压缩**发送的，首次打开控制台要把这 400 KB
 * 完整传一遍。加上 gzip 后只有 ~119 KB。这里守住几个容易出错的地方：
 *
 *   1. gzip 响应必须带 Content-Encoding，且 Content-Length 要是**压缩后**的长度
 *      —— 写错会让浏览器截断或卡住等待剩余字节。
 *   2. 必须带 Vary: Accept-Encoding，否则中间代理会把压缩版本发给不支持的客户端。
 *   3. 不接受 gzip 的客户端必须拿到原始字节。
 *   4. q=0 是显式拒绝，不能当接受处理。
 */

/* ---------------- acceptsGzip ---------------- */

test('acceptsGzip 正确解析 Accept-Encoding', () => {
  const req = (v) => ({ headers: v === undefined ? {} : { 'accept-encoding': v } });

  assert.equal(acceptsGzip(req('gzip')), true);
  assert.equal(acceptsGzip(req('gzip, deflate, br')), true);
  assert.equal(acceptsGzip(req('deflate, gzip;q=0.8')), true);
  assert.equal(acceptsGzip(req('*')), true);
  assert.equal(acceptsGzip(req('identity')), false);
  assert.equal(acceptsGzip(req('deflate')), false);
  assert.equal(acceptsGzip(req(undefined)), false);
  assert.equal(acceptsGzip(req('')), false);
});

test('q=0 表示显式拒绝 gzip，不能当成接受', () => {
  // 这是最容易写错的地方：只查子串 'gzip' 会把 q=0 误判为接受，
  // 于是给一个明确声明"不要 gzip"的客户端发了压缩内容。
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip;q=0' } }), false);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip; q=0.0' } }), false);
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip;q=0, deflate' } }), false);
  // 但 q>0 要接受
  assert.equal(acceptsGzip({ headers: { 'accept-encoding': 'gzip;q=0.001' } }), true);
});

/* ---------------- isCompressible ---------------- */

test('只压文本类，且太小的不压', () => {
  assert.equal(isCompressible('.js', 5000), true);
  assert.equal(isCompressible('.css', 5000), true);
  assert.equal(isCompressible('.html', 5000), true);
  assert.equal(isCompressible('.svg', 5000), true);
  // 已压缩格式再套 gzip 没收益
  assert.equal(isCompressible('.png', 5000), false);
  assert.equal(isCompressible('.woff2', 5000), false);
  assert.equal(isCompressible('.zip', 5000), false);
  // 太小：省下的字节不够抵消 gzip 头开销
  assert.equal(isCompressible('.js', _internals.MIN_SIZE - 1), false);
  assert.equal(isCompressible('.js', _internals.MIN_SIZE), true);
});

/* ---------------- planFor ---------------- */

/*
 * 用临时目录里的自造文件，而不是 web/dist 里的真实产物。
 *
 * web/dist 在 .gitignore 里 —— 干净仓库（CI、clone 后没跑过 admin:build）
 * 根本没有这个目录，测试会直接抛 ENOENT 而不是 skip。
 * 自己造 fixture 就没有这个依赖，压缩逻辑本身也不关心文件从哪来。
 */
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-compress-'));
/** 造一个足够大、可压缩的文本文件（大于 MIN_SIZE） */
function fixture(name, content = 'x'.repeat(4096)) {
  const file = path.join(fixtureDir, name);
  fs.writeFileSync(file, content);
  return file;
}
test.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

test('planFor：可压缩文件在客户端接受 gzip 时返回压缩体', () => {
  _clearCache();
  const file = fixture('big.js');
  const stat = fs.statSync(file);

  const plan = planFor(file, '.js', stat.size, stat.mtimeMs, true);
  assert.equal(plan.encoding, 'gzip');
  assert.ok(plan.body, '应返回压缩后的 Buffer');
  assert.equal(plan.length, plan.body.length, 'length 必须是压缩后的长度');

  // 解压回来必须与原文逐字节一致（压缩不能损坏内容）
  const original = fs.readFileSync(file);
  assert.deepEqual(zlib.gunzipSync(plan.body), original);
});

test('planFor：客户端不接受 gzip 时走流式原始文件', () => {
  _clearCache();
  const file = fixture('plain.js');
  const stat = fs.statSync(file);

  const plan = planFor(file, '.js', stat.size, stat.mtimeMs, false);
  assert.equal(plan.encoding, null);
  assert.equal(plan.stream, file, '应返回文件路径交给 createReadStream');
  assert.equal(plan.length, stat.size, 'length 是原始大小');
});

test('planFor：二次调用命中缓存，不重复压缩', () => {
  _clearCache();
  const file = fixture('cached.js');
  const stat = fs.statSync(file);

  const first = planFor(file, '.js', stat.size, stat.mtimeMs, true);
  const second = planFor(file, '.js', stat.size, stat.mtimeMs, true);
  // 命中缓存时返回同一个 Buffer 实例
  assert.equal(first.body, second.body, '第二次应复用缓存里的 Buffer');
});

test('planFor：mtime 或 size 变化会产生新缓存键（重新构建后不会发旧内容）', () => {
  _clearCache();
  const file = fixture('rebuilt.js');
  const stat = fs.statSync(file);

  const a = planFor(file, '.js', stat.size, stat.mtimeMs, true);
  const b = planFor(file, '.js', stat.size, stat.mtimeMs + 1, true);
  assert.notEqual(a.body, b.body, 'mtime 变了必须重新压缩，否则会发出旧内容');
});

test('planFor：文件不存在时退回流式，不抛异常', () => {
  _clearCache();
  const plan = planFor('no/such/file.js', '.js', 9999, 0, true);
  // 压缩失败必须降级，不能让控制台整个打不开
  assert.equal(plan.encoding, null);
  assert.equal(plan.stream, 'no/such/file.js');
});

/* ---------------- 端到端：真实 HTTP ---------------- */

/*
 * 自建一个临时 rootDir，里面放假的 web/dist。
 *
 * 不能用仓库的 web/dist：它在 .gitignore 里，干净仓库（CI、
 * clone 后没跑过 admin:build）没有这个目录，这些用例会直接 ENOENT 失败。
 * admin handler 只通过 config.rootDir 找 distDir，所以给它一个临时根目录
 * 就能完整跑通真实 HTTP 路径，且不依赖任何构建产物。
 */
const assetsDir = path.join(fixtureDir, 'web', 'dist', 'assets');
const DIST_JS = 'index-AbCdEf12.js'; // 名字带 8 位以上 hash，用于验证 immutable 分支
const DIST_HTML = 'index.html';

fs.mkdirSync(assetsDir, { recursive: true });
fs.writeFileSync(path.join(assetsDir, DIST_JS), 'console.log("hello");'.repeat(400));
fs.writeFileSync(
  path.join(fixtureDir, 'web', 'dist', DIST_HTML),
  '<!doctype html><html><body>console fixture</body></html>',
);
fs.mkdirSync(path.join(fixtureDir, 'data'), { recursive: true });

/** 起一个只挂 admin handler 的最小 http 服务，返回 base url */
async function withAdminServer(fn) {
  const config = {
    rootDir: fixtureDir,
    dataDir: path.join(fixtureDir, 'data'),
    authFile: path.join(fixtureDir, 'data', 'auth.json'),
    settingsFile: path.join(fixtureDir, 'data', 'settings.json'),
    admin: {},
    server: {},
  };
  const logger = { child: () => ({ info() {}, warn() {}, error() {}, debug() {} }) };
  const handler = createAdminHandler({
    config,
    logger,
    web: { status: () => ({}) },
    server: {},
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await handler(req, res, url);
    if (!handled) res.writeHead(404).end('nope');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ base });
  } finally {
    server.close();
  }
}

/**
 * 用 node:http 发请求，拿**未经处理**的响应。
 *
 * 不能用 fetch：它会自动解压 gzip，于是拿到的 body 长度是解压后的，
 * 而我们恰恰要核对 Content-Length（压缩后的大小）与实际压缩字节是否一致。
 */
function rawRequest(base, urlPath, headers, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${urlPath}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

test('端到端：带 hash 的产物被 gzip 传输且带 immutable 缓存头', async () => {
  await withAdminServer(async ({ base }) => {
    const original = fs.readFileSync(path.join(assetsDir, DIST_JS));
    const res = await rawRequest(base, `/admin/assets/${DIST_JS}`, {
      'accept-encoding': 'gzip',
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.match(res.headers.vary || '', /accept-encoding/i);
    assert.match(res.headers['cache-control'] || '', /immutable/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');

    // Content-Length 必须等于**实际收到的压缩字节数**，
    // 写错会让浏览器截断或一直等剩余字节。
    assert.equal(Number(res.headers['content-length']), res.body.length);

    // 解压后应与磁盘上的文件逐字节一致
    assert.deepEqual(zlib.gunzipSync(res.body), original);

    // 而且确实变小了（否则这个优化等于没做）
    assert.ok(res.body.length < original.length, '压缩后应小于原始大小');
  });
});

test('端到端：客户端不支持 gzip 时拿到原始字节', async () => {
  await withAdminServer(async ({ base }) => {
    const res = await rawRequest(base, `/admin/assets/${DIST_JS}`, {
      'accept-encoding': 'identity',
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], undefined);

    const original = fs.readFileSync(path.join(assetsDir, DIST_JS));
    assert.deepEqual(res.body, original, '不支持 gzip 时必须原样返回');
  });
});

test('端到端：HEAD 请求返回正确的 Content-Length 但没有 body', async () => {
  await withAdminServer(async ({ base }) => {
    const original = fs.readFileSync(path.join(assetsDir, DIST_JS));

    const get = await rawRequest(base, `/admin/assets/${DIST_JS}`, {
      'accept-encoding': 'gzip',
    });
    const head = await rawRequest(
      base,
      `/admin/assets/${DIST_JS}`,
      { 'accept-encoding': 'gzip' },
      'HEAD',
    );

    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0, 'HEAD 不能有响应体');
    // HEAD 的 Content-Length 必须与 GET 一致，否则客户端会等一个永远不来的 body
    assert.equal(head.headers['content-length'], get.headers['content-length']);
    assert.equal(head.headers['content-encoding'], 'gzip');
    assert.ok(Number(head.headers['content-length']) < original.length);
  });
});

test('端到端：index.html 不带 immutable（否则发版后用户会白屏）', async () => {
  await withAdminServer(async ({ base }) => {
    const res = await rawRequest(base, `/admin/${DIST_HTML}`, {
      'accept-encoding': 'gzip',
    });
    assert.equal(res.status, 200);
    const cc = res.headers['cache-control'] || '';
    assert.match(cc, /no-cache/, 'index.html 必须每次回源校验');
    assert.doesNotMatch(cc, /immutable/, 'index.html 被长缓存会导致发版白屏');
  });
});

test('端到端：不带 hash 的文件名走短缓存，不误判成 immutable', async () => {
  await withAdminServer(async ({ base }) => {
    fs.writeFileSync(path.join(assetsDir, 'plain.css'), '.a{color:red}'.repeat(200));
    const res = await rawRequest(base, '/admin/assets/plain.css', {
      'accept-encoding': 'gzip',
    });
    assert.equal(res.status, 200);
    const cc = res.headers['cache-control'] || '';
    assert.doesNotMatch(cc, /immutable/, '没有内容 hash 的文件不能长缓存');
    assert.match(cc, /max-age=3600/);
  });
});

test('端到端：目录穿越请求拿不到 dist 之外的文件', async () => {
  await withAdminServer(async ({ base }) => {
    // 在 dist 之外放一个"机密"文件，确认读不到
    const secret = path.join(fixtureDir, 'secret.txt');
    fs.writeFileSync(secret, 'TOP_SECRET_MARKER');

    const res = await rawRequest(base, '/admin/../../secret.txt', {});
    const body = res.body.toString();
    assert.doesNotMatch(body, /TOP_SECRET_MARKER/, '不能读到 dist 之外的文件');
  });
});
