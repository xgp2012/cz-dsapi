import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AccountPool } from '../src/direct/account-pool.mjs';
import { isAuthInvalidMessage } from '../src/direct/client.mjs';

/**
 * 登录态失效的识别与对外语义。
 *
 * 背景（上游 fix/dbd0406）：DeepSeek 的失效 token **不走 HTTP 401**，
 * 而是 HTTP 200 + `{"code":40003,"msg":"INVALID_TOKEN"}`。
 * 只判 status 的旧逻辑会产生两种错误语义：
 *
 *   1) 多 token 全失效 → 误报 429「所有账号都在限流冷却中」，
 *      客户端老老实实按 Retry-After 等，但 token 早就废了，等多久都没用；
 *   2) 单 token 失效 → 完全不标记，每次请求都真打一次上游，白付 session + PoW。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} };

// AccountPool 构造时会按 token 读写 data/device-*.json，给个临时目录避免污染真实 data/
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-dsapi-auth-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

/* ---------------- 文案识别 ---------------- */

test('isAuthInvalidMessage 只认精确的登录态失效文案', () => {
  for (const msg of ['INVALID_TOKEN', 'TOKEN_EXPIRED', 'TOKEN_INVALID', 'USER_NOT_FOUND', 'NOT_LOGGED_IN']) {
    assert.equal(isAuthInvalidMessage(msg), true, `${msg} 应判定为登录态失效`);
    // 大小写 / 前后空格都不该影响
    assert.equal(isAuthInvalidMessage(` ${msg.toLowerCase()} `), true, `${msg} 小写也应识别`);
  }
});

test('isAuthInvalidMessage 刻意不认模糊文案（避免把好号锁 24h）', () => {
  // authFailed 一旦置位不会自愈，必须换 token 才恢复。
  // 这些文案分不清"真失效"还是"风控临时拦截"，误判代价太大。
  for (const msg of [
    'Authorization Failed (invalid token)',
    'invalid token',
    'TOKEN',
    'RATE_LIMITED',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isAuthInvalidMessage(msg), false, `${JSON.stringify(msg)} 不应判定为登录态失效`);
  }
});

/* ---------------- 号池的对外语义 ---------------- */

const makePool = (n) =>
  new AccountPool({
    tokens: Array.from({ length: n }, (_, i) => `token-${i}`.padEnd(32, 'x')),
    dataDir: tmpDir,
    logger,
  });

test('全失效时 allAuthUnavailable 为 true（不再误报成限流）', () => {
  const pool = makePool(2);
  const [a, b] = pool.accounts;

  // 真实路径：INVALID_TOKEN 被识别 → AuthExpiredError → 这里带 authFailed 标记
  pool.markUnavailable(a, 1000, '登录态失效', { authFailed: true });
  pool.markUnavailable(b, 1000, '登录态失效', { authFailed: true });

  assert.equal(pool.allAuthUnavailable(), true, '都失效了，应报登录态错误而不是 429');
});

test('allAuthUnavailable 也认 lastFailureKind=auth（authFailed 未置位的情况）', () => {
  const pool = makePool(2);
  const [a, b] = pool.accounts;

  // 只有 kind='auth'、没有 authFailed：
  // 用于"确认是登录态问题、但不想永久锁号"的场合（例如单号短冷却）。
  // 旧逻辑只看 authFailed，会把这种情况误报成限流。
  pool.markUnavailable(a, 1000, '登录态失效', { kind: 'auth' });
  pool.markUnavailable(b, 1000, '登录态失效', { kind: 'auth' });

  assert.equal(pool.allAuthFailed(), false, 'authFailed 标志位确实是 false');
  assert.equal(pool.allAuthUnavailable(), true, '但仍应被识别成"都失效了"');
});

test('只有限流时 allAuthUnavailable 为 false（仍然报限流）', () => {
  const pool = makePool(2);
  for (const account of pool.accounts) pool.markLimited(account, 1000);

  assert.equal(pool.allAuthUnavailable(), false, '限流不能当成登录态失效');
});

test('混合：一个限流一个失效 → 不算全部失效', () => {
  const pool = makePool(2);
  pool.markLimited(pool.accounts[0], 1000);
  pool.markUnavailable(pool.accounts[1], 1000, '登录态失效', { authFailed: true });

  assert.equal(pool.allAuthUnavailable(), false);
});

test('账号恢复后 allAuthUnavailable 回到 false', () => {
  const pool = makePool(1);
  const [a] = pool.accounts;

  pool.markUnavailable(a, 1000, '登录态失效', { authFailed: true });
  assert.equal(pool.allAuthUnavailable(), true);

  // 探活成功 / 请求成功都会走 markHealthy，必须清掉 lastFailureKind，
  // 否则这个号会一直"看起来是登录失效"
  pool.markHealthy(a);
  assert.equal(pool.allAuthUnavailable(), false);
  assert.equal(a.lastFailureKind, null);
});

test('空池不算"全部失效"', () => {
  const pool = makePool(0);
  assert.equal(pool.allAuthUnavailable(), false);
});

test('lastFailureKind 记录失败种类', () => {
  const pool = makePool(1);
  const [a] = pool.accounts;

  pool.markLimited(a, 1000);
  assert.equal(a.lastFailureKind, 'rate_limit');

  pool.markUnavailable(a, 1000, '上游 500');
  assert.equal(a.lastFailureKind, 'error');

  pool.markUnavailable(a, 1000, '登录态失效', { authFailed: true });
  assert.equal(a.lastFailureKind, 'auth');
});
