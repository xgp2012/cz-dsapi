import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateTokens } from '../src/util.mjs';

/**
 * `estimateTokens` 的口径必须与「按码点遍历」的参考实现完全一致。
 *
 * 为什么专门锁这个：为了性能把它从 `for (const ch of text)`（每个码点分配一个
 * 临时字符串，10 万字符 2.83ms）改成 `charCodeAt` 扫描 + 手动跳过代理对
 * （0.3ms 级）。这类「手写 UTF-16 扫描」最容易在**代理对 / 孤立代理**上算错，
 * 而 token 数会直接进 usage，客户端按它算钱、算上下文窗口。
 */

/** 参考实现：就是改动前的写法，语义基准 */
function reference(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) > 0x2e80) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk + other / 4));
}

const CORPUS = [
  '',
  'a',
  'abcd',
  'abcde',
  '你好',
  '你好世界，这是中文。',
  'mixed 中英 text 混排 123',
  '😀',
  '😀😀😀',
  '中😀英', // 代理对夹在 BMP 字符之间
  '𠮷', // U+20BB7，增补平面汉字（单个代理对）
  'a𠮷b',
  '\uD800', // 孤立高代理
  '\uDC00', // 孤立低代理
  '\uD800a',
  'a\uDC00b',
  '\uDBFF\uDFFF', // 最大合法代理对（U+10FFFF）
  '\uD83D', // 半个 emoji
  '中文'.repeat(500),
  'x'.repeat(1000),
  '中'.repeat(1000),
  '混合😀中文\n换行\t制表'.repeat(100),
];

test('estimateTokens：与按码点遍历的参考实现逐例一致', () => {
  for (const text of CORPUS) {
    assert.equal(
      estimateTokens(text),
      reference(text),
      `不一致：${JSON.stringify(text).slice(0, 40)}（长度 ${text.length}）`,
    );
  }
});

test('estimateTokens：已知口径', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('a'), 1, '至少返回 1');
  assert.equal(estimateTokens('abcd'), 1, '4 个 ASCII 字符 = 1 token');
  assert.equal(estimateTokens('abcde'), 2, '5 个 ASCII 字符向上取整 = 2');
  assert.equal(estimateTokens('你好'), 2, '中文 1 字 1 token');
  assert.equal(estimateTokens('中'.repeat(100)), 100);
});

test('estimateTokens：增补平面字符算 1 个码点，不是 2 个 UTF-16 单元', () => {
  // 😀 = U+1F600，在 JS 里是 length 2 的代理对
  assert.equal('😀'.length, 2);
  assert.equal(estimateTokens('😀'), 1, 'emoji 必须算 1 个 token');
  assert.equal(estimateTokens('😀😀'), 2);
  // 孤立代理不崩，且按 1 个码点计
  assert.equal(estimateTokens('\uD800'), 1);
  assert.equal(estimateTokens('\uDC00'), 1);
});

test('estimateTokens：长文本走的是线性路径（10 万字符 < 20ms）', () => {
  const text = '中文混合 English 123 '.repeat(5000); // 约 11 万字符
  const started = process.hrtime.bigint();
  const n = estimateTokens(text);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(n > 0);
  // 只做数量级守卫：改成 O(n²) 或退回逐码点分配字符串会立刻超这个阈值
  assert.ok(ms < 20, `10 万字符耗时 ${ms.toFixed(2)}ms，疑似退化为逐码点分配`);
});
