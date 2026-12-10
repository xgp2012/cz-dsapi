import test from 'node:test';
import assert from 'node:assert/strict';

import { AccountPool, maskToken } from '../src/direct/account-pool.mjs';

const logger = { info() {}, warn() {}, debug() {} };

const pool = (n) =>
  new AccountPool({
    tokens: Array.from({ length: n }, (_, i) => `token-${i}-0123456789abcdef`),
    dataDir: 'test/.artifacts/data',
    logger,
  });

test('轮询：依次使用每个账号', () => {
  const p = pool(3);
  assert.deepEqual([p.pick().index, p.pick().index, p.pick().index], [0, 1, 2]);
  assert.equal(p.pick().index, 0);
});

test('限流账号会被跳过，换下一个', () => {
  const p = pool(2);
  const first = p.pick();
  p.markLimited(first, 60_000);
  const next = p.pick();
  assert.equal(next.index, 1);
  assert.equal(first.cooldownUntil > Date.now(), true);
});

test('全部限流时 pick 返回 null，并能给出恢复时间', () => {
  const p = pool(2);
  p.markLimited(p.pick(), 1_000);
  p.markLimited(p.pick(), 5_000);
  assert.equal(p.pick(), null);
  const wait = p.nextAvailableAt() - Date.now();
  assert.ok(wait > 0 && wait <= 5_100, `wait=${wait}`);
});

test('冷却结束后重新可用', () => {
  const p = pool(1);
  const account = p.pick();
  p.markLimited(account, 30);
  assert.equal(p.pick(), null);
  account.cooldownUntil = Date.now() - 1;
  assert.equal(p.pick(), account);
});

test('status 只暴露打码后的 token', () => {
  const p = pool(1);
  p.pick();
  const [info] = p.status();
  assert.equal(info.index, 1);
  assert.equal(info.requests, 1);
  assert.ok(!info.token.includes('0123456789abcdef'));
  assert.match(info.token, /…/);
});

test('账号级失败会停用该账号，后续 pick 直接跳过（不需要客户端重发）', () => {
  const p = pool(2);
  const bad = p.pick();
  p.markUnavailable(bad, 60_000, '登录态失效', { authFailed: true });

  // 同一个进程里下一次 pick 就应该直接选另一个号
  assert.equal(p.hasAvailable(), true);
  assert.equal(p.pick().index, 1);
  assert.equal(bad.authFailed, true);
  assert.equal(bad.lastError, '登录态失效');
  assert.equal(bad.errorCount, 1);
});

test('全部登录态失效：pick 返回 null，allAuthFailed 为真，status 带原因', () => {
  const p = pool(2);
  for (let i = 0; i < 2; i += 1) {
    p.markUnavailable(p.pick(), 60_000, '登录态失效', { authFailed: true });
  }
  assert.equal(p.pick(), null);
  assert.equal(p.allAuthFailed(), true);
  const [first] = p.status();
  assert.equal(first.available, false);
  assert.equal(first.authFailed, true);
  assert.match(first.lastError, /登录态失效/);
});

test('markHealthy 清掉停用状态', () => {
  const p = pool(1);
  const account = p.pick();
  p.markUnavailable(account, 60_000, '上游报错');
  p.markHealthy(account);
  assert.equal(account.cooldownUntil, 0);
  assert.equal(account.authFailed, false);
  assert.equal(account.lastError, null);
  assert.equal(p.pick(), account);
});

test('maskToken', () => {
  assert.equal(maskToken(''), '(空)');
  assert.equal(maskToken('short'), 'sho***');
  assert.match(maskToken('abcdefghijklmnopqrstuvwxyz'), /^abcd…wxyz$/);
});

/* ------------------------------------------------------------------ *
 * 并发：在途上限与名额归还
 *
 * 历史问题：pick() 是纯轮询，没有任何在途限制 —— 所有并发请求会被压到
 * 同一个"看起来有空"的账号上，其它号闲着；该号的 PoW 预解 / 会话预建被抢空，
 * 风控也集中在同一个号上。
 * ------------------------------------------------------------------ */

test('并发：maxInflightPerAccount 限制单账号，请求自动摊到别的号', () => {
  const p = new AccountPool({
    tokens: ['a-0123456789', 'b-0123456789'],
    dataDir: 'test/.artifacts/data',
    logger,
    maxInflightPerAccount: 1,
  });

  const first = p.pick();
  assert.equal(first.inflight, 1);

  const second = p.pick();
  assert.ok(second, '第二个账号应该可用');
  assert.notEqual(second.index, first.index, '有在途上限时必须换号，而不是继续压同一个');

  assert.equal(p.pick(), null, '所有号都达到在途上限时应该返回 null');
  assert.equal(p.hasAvailable(), false, '达到在途上限的号不算"可用"');
});

test('并发：release 之后名额重新可用', () => {
  const p = new AccountPool({
    tokens: ['a-0123456789'],
    dataDir: 'test/.artifacts/data',
    logger,
    maxInflightPerAccount: 1,
  });

  const account = p.pick();
  assert.equal(p.pick(), null);
  p.release(account);
  assert.equal(account.inflight, 0);
  assert.equal(p.pick(), account, '释放后应该能再次取到');
});

test('并发：重复 release 不会把 inflight 减成负数', () => {
  const p = new AccountPool({
    tokens: ['a-0123456789'],
    dataDir: 'test/.artifacts/data',
    logger,
    maxInflightPerAccount: 2,
  });

  const account = p.pick();
  p.release(account);
  p.release(account);
  p.release(account);
  assert.equal(account.inflight, 0, 'inflight 为负会让上限判断失效');
});

test('并发：release(null) 不炸', () => {
  const p = pool(1);
  p.release(null);
  p.release(undefined);
});

/*
 * 钉号路径（附件必须回到上传它的那个账号）用的是 acquire() 而不是 pick()。
 *
 * 以前那里直接拿 accounts[i] 用，requests / lastUsedAt / inflight 全漏掉：
 * 控制台的「请求数 / 最近使用」对这类请求是错的，而 finally 里的 release()
 * 靠 Math.max(0, …) 兜底才没把 inflight 减成负数。
 */
test('acquire：记账语义与 pick 一致（requests / lastUsedAt / inflight）', () => {
  const p = pool(3);
  const target = p.accounts[1];
  const now = Date.now();
  const got = p.acquire(target, now);

  assert.equal(got, target);
  assert.equal(target.requests, 1);
  assert.equal(target.lastUsedAt, now);
  assert.equal(target.inflight, 1);
  // 钉号不动游标：轮询公平性不受影响
  assert.equal(p.cursor, 0);
  assert.equal(p.status()[1].requests, 1, 'status 上也要能看到这次请求');
});

test('acquire：成对 release 后 inflight 归零', () => {
  const p = pool(2);
  const target = p.accounts[0];
  p.acquire(target);
  p.release(target);
  assert.equal(target.inflight, 0, '钉号路径漏 release 会把账号永久锁死');
});

test('acquire(null) 返回 null，不炸', () => {
  assert.equal(pool(1).acquire(null), null);
});

test('并发：maxInflightPerAccount=0 表示不限制', () => {
  const p = pool(1);
  for (let i = 0; i < 5; i += 1) assert.ok(p.pick(), `第 ${i + 1} 次应该都能取到`);
  assert.equal(p.accounts[0].inflight, 5);
});

test('并发的 PoW 预解池：是数组且计数进 status', () => {
  const p = pool(1);
  const account = p.accounts[0];
  assert.deepEqual(account.powPool, [], '预解池应该是数组（单个 Promise 在并发下会被抢空）');
  assert.equal(account.powPending, null);

  account.powPool.push({ header: 'h', expireAt: Date.now() + 60_000 });
  const [info] = p.status();
  assert.equal(info.powReady, 1, 'status.powReady 应该是池子大小');
  assert.equal(info.inflight, 0);
});

test('并发：close 清空预解/会话并把 inflight 归零', () => {
  const p = pool(1);
  const account = p.accounts[0];
  account.powPool.push({ header: 'h', expireAt: Date.now() + 60_000 });
  account.sessionPool.push('s1');
  p.pick();

  p.close();

  assert.equal(account.powPool.length, 0);
  assert.equal(account.powPending, null);
  assert.equal(account.sessionPool.length, 0);
  assert.equal(account.inflight, 0);
});

test('设备画像：同一 token 在重建号池后设备 ID 保持不变', () => {
  const tokens = ['stable-0123456789abcdef'];
  const make = () => new AccountPool({ tokens, dataDir: 'test/.artifacts/data', logger });
  const first = make().accounts[0].deviceId;
  const again = make().accounts[0].deviceId;
  assert.ok(first && first.length > 8, 'deviceId 应该是有效值');
  assert.equal(again, first, '设备画像必须长期稳定，否则请求特征会跳变');
});

/* ------------------------------------------------------------------ *
 * 风险评估与选号
 *
 * 纯轮询会让所有账号的风险**同步上升**（每个号被打到的概率相等），
 * 所以 pick() 改为「在可用号里挑近期风险分最低的」，同分时保留游标顺序。
 * ------------------------------------------------------------------ */

/** 绕开 markLimited 的冷却，只往事件流里塞一笔历史事件（便于构造过期场景） */
function pushRisk(account, weight, at) {
  account.riskEvents.push({ at, weight });
}

test('风险分：健康账号为 0，登录态失效直接顶到上限', () => {
  const p = pool(2);
  assert.equal(p.riskScore(p.accounts[0]), 0);
  p.markUnavailable(p.accounts[1], 60_000, '登录态失效', { authFailed: true });
  assert.equal(p.riskScore(p.accounts[1]), 100);
});

test('风险分：限流会抬高评分，且按半衰期随时间衰减', () => {
  const p = pool(1);
  const account = p.accounts[0];
  const now = Date.now();
  pushRisk(account, 15, now);
  const fresh = p.riskScore(account, now);
  assert.equal(fresh, 15);

  // 2 小时（一个半衰期）后应减半
  const half = p.riskScore(account, now + 2 * 60 * 60_000);
  assert.ok(half >= 7 && half <= 8, `半衰期后应约 7.5，实际 ${half}`);

  // 很久以后应接近 0（但不会变负）
  assert.equal(p.riskScore(account, now + 72 * 60 * 60_000), 0);
});

test('风险分：markLimited 会真的记事件，不是只看 limitedCount', () => {
  const p = pool(1);
  const account = p.pick();
  p.release(account);
  p.markLimited(account, 1000);
  assert.ok(p.riskScore(account) >= 14, '一次限流的实时评分应接近 RISK_LIMITED=15');
  assert.equal(account.riskEvents.length, 1);
});

test('风险分：markHealthy 不清空事件流（成功一次不代表历史风险消失）', () => {
  const p = pool(1);
  const account = p.pick();
  p.markLimited(account, 1);
  p.markHealthy(account);
  assert.equal(account.riskEvents.length, 1, '事件必须保留，由时间衰减负责消退');
  assert.ok(p.riskScore(account) > 0);
});

test('选号：多号时优先挑风险分低的', () => {
  const p = pool(3);
  // 让 0 号带上一次限流，1、2 号干净
  pushRisk(p.accounts[0], 15, Date.now());

  const picked = [p.pick().index, p.pick().index];
  assert.ok(!picked.includes(0), `高风险号在被挑走前不应被选中，实际选中 ${picked}`);
});

test('选号：风险分相同则保持轮询公平性', () => {
  const p = pool(3);
  // 三个号评分都为 0，游标顺序应该和旧行为完全一致
  assert.deepEqual([p.pick().index, p.pick().index, p.pick().index], [0, 1, 2]);
  assert.equal(p.pick().index, 0);
});

test('选号：单号池永远是它自己（不因风险分而拒绝服务）', () => {
  const p = pool(1);
  const account = p.pick();
  p.release(account);
  p.markLimited(account, 1);
  account.cooldownUntil = 0; // 冷却结束后必须重新可用
  assert.equal(p.pick(), account, '只有一个号时没有选择余地，不能因为评分高就不给用');
});

test('选号：冷却中的号无论评分多低都不会被选中', () => {
  const p = pool(2);
  p.markLimited(p.accounts[0], 60_000);
  assert.equal(p.accounts[0].cooldownUntil > Date.now(), true);
  for (let i = 0; i < 3; i += 1) {
    const picked = p.pick();
    p.release(picked);
    assert.equal(picked.index, 1);
  }
});

test('status 暴露风险分', () => {
  const p = pool(1);
  const [before] = p.status();
  assert.equal(before.risk, 0);
  p.markLimited(p.accounts[0], 1);
  const [after] = p.status();
  assert.ok(after.risk >= 14, `status.risk 应反映当前评分，实际 ${after.risk}`);
});

test('风险事件表有上限，不会随运行时间无限增长', () => {
  const p = pool(1);
  const account = p.accounts[0];
  for (let i = 0; i < 200; i += 1) p.markLimited(account, 1);
  assert.ok(account.riskEvents.length <= 64, `事件表应被裁剪，实际 ${account.riskEvents.length}`);
});

