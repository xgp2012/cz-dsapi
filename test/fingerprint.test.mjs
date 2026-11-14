import test from 'node:test';
import assert from 'node:assert/strict';

import {
  backoffDelay,
  logNormalDelay,
  padPowDuration,
  switchAccountDelay,
  typingDelay,
  typingDelayFor,
} from '../src/direct/fingerprint.mjs';

/**
 * 时序伪装参数的首字延迟影响。
 *
 * 这些不是「随便加个延迟」的常量，改它们直接决定首字快慢，
 * 所以把区间和语义都钉死，避免以后被顺手调小/调大。
 *
 * 另外锁两件事：
 *   1. 分布形状是**右偏**的（对数正态），不是均匀分布 —— 均匀分布会留下平坦的直方图；
 *   2. 退避是**带抖动**的，不是规整的定值序列。
 */

const samples = (fn, n = 4000) => Array.from({ length: n }, fn);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

test('typingDelayFor：冷路径落在 120–900ms，且中位数明显低于均值（右偏）', () => {
  const xs = samples(() => typingDelayFor({ warm: false }));
  // logNormalDelay 的截断是闭区间 [min, max]
  for (const delay of xs) assert.ok(delay >= 120 && delay <= 900, `冷路径延迟 ${delay} 越界`);
  const sorted = [...xs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median < mean(xs), `冷路径应右偏：median=${median} 应小于 mean=${mean(xs)}`);
  // 均值保持在旧区间 120–480 的量级，不能因为换分布把首字拖慢
  assert.ok(mean(xs) < 420, `冷路径均值 ${Math.round(mean(xs))}ms 过大，等于牺牲体验`);
});

test('typingDelayFor：热路径显著更短，且下界提到 60ms 以脱离「复会话」窄区间', () => {
  const xs = samples(() => typingDelayFor({ warm: true }));
  for (const delay of xs) assert.ok(delay >= 60 && delay <= 400, `热路径延迟 ${delay} 越界`);
  assert.ok(mean(xs) < 160, `热路径均值 ${Math.round(mean(xs))}ms 偏慢`);
  // 热路径必须显著快于冷路径（这是分档存在的意义）
  assert.ok(mean(xs) < mean(samples(() => typingDelayFor({ warm: false }))));
});

test('typingDelayFor：缺省参数等价于冷路径', () => {
  for (const delay of samples(() => typingDelayFor(), 500)) {
    assert.ok(delay >= 120 && delay <= 900, `缺省延迟 ${delay} 应落在冷路径区间`);
  }
});

test('typingDelay：独立函数仍返回冷路径区间', () => {
  for (const delay of samples(() => typingDelay(), 500)) {
    assert.ok(delay >= 120 && delay <= 900, `typingDelay ${delay} 越界`);
  }
});

test('logNormalDelay：遵守 min/max 截断，且永不返回非整数', () => {
  for (const value of samples(() => logNormalDelay({ mu: Math.log(100), sigma: 1.2, min: 50, max: 300 }), 2000)) {
    assert.ok(Number.isInteger(value), `返回值必须是整数，实际 ${value}`);
    assert.ok(value >= 50 && value <= 300, `截断失效：${value}`);
  }
});

test('padPowDuration：只补不削，已超时就返回 0', () => {
  // 已经花了 10s，远超 120–520ms 的目标窗口 → 不再补
  assert.equal(padPowDuration(Date.now() - 10_000), 0);
  // 刚开始 → 必须补，补完总耗时落在窗口内
  for (let i = 0; i < 500; i += 1) {
    const startedAt = Date.now();
    const pad = padPowDuration(startedAt);
    const total = Date.now() - startedAt + pad;
    assert.ok(pad >= 0, 'pad 不能为负');
    assert.ok(total >= 120 && total <= 520, `补齐后总耗时 ${total} 应落在 120–520ms`);
  }
});

test('padPowDuration：目标耗时是右偏分布，不再平坦', () => {
  // 用「已经消耗 0ms」的虚拟起点采样，直接观察目标值的分布形状。
  // 均匀分布在 [120,520) 上，中位数会落在 320 附近且与均值几乎相等；
  // 对数正态的中位数应明显低于均值。
  const targets = [];
  for (let i = 0; i < 2000; i += 1) {
    const startedAt = Date.now();
    const pad = padPowDuration(startedAt);
    targets.push(Date.now() - startedAt + pad);
  }
  const sorted = [...targets].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median < mean(targets) - 10, `PoW 补时应右偏：median=${median} vs mean=${Math.round(mean(targets))}`);
});

test('padPowDuration：起点用请求入口时刻（含真实网络耗时），不是 PoW 求解时刻', () => {
  // 这条锁定一个曾经被改错的行为：把起点挪到 PoW 求解处，会让
  // 「建会话 + 拉 challenge」的真实 RTT 不再抵扣补齐时长，
  // 网络快的机器每个请求白垫约 100ms。网络耗时抵扣补齐是收益不是 bug。
  const networkMs = 250; // 建会话 + challenge RTT
  const pad = padPowDuration(Date.now() - networkMs);
  // 已经消耗 250ms：要么不补，要么只补到窗口内的差额，不可能再补满一整个窗口
  assert.ok(pad <= 520 - networkMs + 50, `网络耗时应当抵扣补齐时长，实际 pad=${pad}`);
});

test('switchAccountDelay：换号停顿落在 250–900ms，不会把工具轮次拖慢', () => {
  const xs = samples(() => switchAccountDelay());
  for (const delay of xs) assert.ok(delay >= 250 && delay <= 900, `换号停顿 ${delay} 越界`);
  // 单轮工具调用本来就要 1.2–1.9s，这段停顿必须在端到端上不可见
  assert.ok(mean(xs) < 600, `换号停顿均值 ${Math.round(mean(xs))}ms 过长`);
});

test('backoffDelay：指数增长、有上限、且带抖动（不是定值序列）', () => {
  // 期望量级与原来的定值重试一致：500 / 1000 / 2000
  assert.ok(Math.abs(backoffDelay(500, 1) - 500) < 80, '第一次退避应接近 500ms');
  assert.ok(Math.abs(backoffDelay(500, 2) - 1000) < 160, '第二次退避应接近 1000ms');
  assert.ok(Math.abs(backoffDelay(500, 3) - 2000) < 320, '第三次退避应接近 2000ms');

  // 上限必须生效，否则重试链会把请求吊死
  assert.ok(backoffDelay(500, 10, { maxMs: 3000 }) <= 3000, 'maxMs 未生效');

  // 抖动：同一档位的多次调用不能全部相同（定值序列本身就是指纹）
  const sameTier = new Set(samples(() => backoffDelay(700, 1), 50));
  assert.ok(sameTier.size > 5, `退避缺少抖动，只产生了 ${sameTier.size} 种取值`);
});
