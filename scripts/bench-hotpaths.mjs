#!/usr/bin/env node
/**
 * 热路径基准：先量清楚 Node 侧到底哪一段在烧 CPU，再决定要不要迁到 Go。
 *
 * 背景：项目里有一条已经成立的反面结论（docs/DEVELOPMENT.md §6.5）——
 * `worker_threads` 在这个仓库是**净负收益**：真正的热路径（流式过滤器 0.06–5ms、
 * planOverflow 1–3ms、base64 0.22ms/MB）都低于 worker 往返成本（0.2–0.5ms + 序列化）。
 * 同一个经济学对「Go 子进程」也成立，而且 IPC 还要多一次 100KB 级的字符串拷贝。
 *
 * 所以迁移前必须回答两个问题：
 *   1. 这段代码单次到底花多少毫秒？（本脚本回答）
 *   2. 迁到 Go 之后省下的时间，能不能付得起每请求 / 每 chunk 的 IPC？（见 scripts/bench-go-ipc.mjs）
 *
 * 用法：
 *   node scripts/bench-hotpaths.mjs            # 默认规模
 *   node scripts/bench-hotpaths.mjs --big      # 加大到 4 倍（看增长是不是线性的）
 */
import { performance } from 'node:perf_hooks';

import { buildPrompt } from '../src/prompt/build.mjs';
import { planOverflow } from '../src/prompt/overflow.mjs';
import { escapeSectionMarkers } from '../src/prompt/sandbox.mjs';
import { SPECIAL_TOKENS_HEADER } from '../src/prompt/special.mjs';
import { estimateTokens } from '../src/util.mjs';
import { ToolMarkupStreamFilter, reconcileStreamedText } from '../src/openai/tool-text.mjs';
import { applyPatch, collectText, createSseParser, createStreamState, createTextTracker } from '../src/direct/stream.mjs';
import { parseToolCalls } from '../src/prompt/tools.mjs';

const BIG = process.argv.includes('--big');
const scale = BIG ? 4 : 1;

/** 跑 n 次取中位数（去掉 GC / 调度噪声） */
function bench(name, fn, { runs = 7, note = '' } = {}) {
  fn(); // 预热
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  const min = samples[0];
  const max = samples[samples.length - 1];
  return { name, median, min, max, note };
}

const rows = [];
const add = (r) => rows.push(r);

/* ------------------------------------------------------------------ *
 * 1. prompt 组装（每请求一次，输入规模 = 上下文长度）
 * ------------------------------------------------------------------ */
function makeMessages(chars) {
  const messages = [];
  let used = 0;
  let i = 0;
  while (used < chars) {
    const piece = `第${i}轮：${'上下文内容 '.repeat(60)}`;
    messages.push({ role: i % 2 ? 'assistant' : 'user', content: piece });
    used += piece.length;
    i += 1;
  }
  return messages;
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'exec_shell',
      description: 'Exec shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
];

const prompt10k = buildPrompt({ messages: makeMessages(10_000 * scale), tools }).prompt;
const prompt100k = buildPrompt({ messages: makeMessages(100_000 * scale), tools }).prompt;
const messages100k = makeMessages(100_000 * scale);

add(bench(`buildPrompt  100k 字符（${prompt100k.length} 字符）`, () =>
  buildPrompt({ messages: messages100k, tools }),
{ note: '每请求一次' }));

add(bench(`buildPrompt  10k 字符（${prompt10k.length} 字符）`, () =>
  buildPrompt({ messages: makeMessages(10_000 * scale), tools }),
{ note: '典型 agent 请求' }));

add(bench(`escapeSectionMarkers  100k 字符`, () =>
  escapeSectionMarkers('x'.repeat(100_000 * scale)),
{ note: '5 个注入点各跑一次' }));

add(bench(`planOverflow  超长 prompt（${Math.round(prompt100k.length * 1.4)} 字符输入）`, () => {
  const big = prompt100k + prompt100k.slice(0, Math.round(prompt100k.length * 0.4));
  try {
    planOverflow(big, { maxChars: 100_000 });
  } catch {
    /* 413 也算跑完了整条拆分逻辑 */
  }
}, { note: '仅超长上下文请求' }));

/* ------------------------------------------------------------------ *
 * 2. token 估算（每请求 2 次：input + output）
 * ------------------------------------------------------------------ */
const text100k = '中文混合 English text 123 '.repeat(Math.ceil((100_000 * scale) / 24)).slice(0, 100_000 * scale);
add(bench(`estimateTokens  100k 字符`, () => estimateTokens(text100k), { note: '每请求 2 次' }));

/* ------------------------------------------------------------------ *
 * 3. 流式协议过滤（每 chunk 一次，60–200Hz）—— 这是 Node 侧最大的单项
 * ------------------------------------------------------------------ */
const clean200k = 'The quick brown fox jumps over the lazy dog. '.repeat(
  Math.ceil((200_000 * scale) / 45),
).slice(0, 200_000 * scale);
const chunks = [];
for (let i = 0; i < clean200k.length; i += 256) chunks.push(clean200k.slice(i, i + 256));

add(bench(`ToolMarkupStreamFilter  干净英文 ${Math.round(clean200k.length / 1024)}KB / ${chunks.length} chunk`, () => {
  const filter = new ToolMarkupStreamFilter();
  for (const c of chunks) filter.push(c);
  filter.flushRest();
}, { note: '每 chunk 一次，最大的单项' }));

const toolStream = `${clean200k.slice(0, 2000)}\n<｜DSML｜calls>\n  <｜DSML｜invoke name="exec_shell">\n    <｜DSML｜parameter name="command" string="true">uname -a</｜DSML｜parameter>\n  </｜DSML｜invoke>\n</｜DSML｜calls>`;
add(bench(`ToolMarkupStreamFilter  带工具调用块（${toolStream.length} 字符）`, () => {
  const filter = new ToolMarkupStreamFilter();
  for (let i = 0; i < toolStream.length; i += 256) filter.push(toolStream.slice(i, i + 256));
  filter.flushRest();
}, { note: '含 DSML 识别 + 截断' }));

/* ------------------------------------------------------------------ *
 * 4. 流式补尾（每请求收尾一次）
 * ------------------------------------------------------------------ */
const sent = clean200k.slice(0, Math.round(clean200k.length * 0.9));
add(bench(`reconcileStreamedText  sent ${Math.round(sent.length / 1024)}KB → target ${Math.round(clean200k.length / 1024)}KB`, () =>
  reconcileStreamedText(sent, clean200k),
{ note: '每请求一次（流式收尾）' }));

/* ------------------------------------------------------------------ *
 * 5. direct 引擎的 patch 解析（每帧一次）—— SSE 解析 + 片段追加
 * ------------------------------------------------------------------ */
const frames = [];
for (let i = 0; i < 5000 * scale; i += 1) {
  frames.push(`data: {"p":"response/fragments/-1/content","v":"${'字'.repeat(40)}"}\n\n`);
}
const sseBody = frames.join('');

add(bench(`createSseParser  解析 ${Math.round(sseBody.length / 1024)}KB / ${frames.length} 帧`, () => {
  let n = 0;
  const parser = createSseParser(
    (data) => {
      if (data) n += 1;
    },
    () => {},
  );
  for (let i = 0; i < sseBody.length; i += 4096) parser.push(sseBody.slice(i, i + 4096));
  return n;
}, { note: '每 4KB 网络包一次' }));

add(bench(`applyPatch + tracker  ${frames.length} 帧追加`, () => {
  const state = createStreamState();
  applyPatch(state, {
    v: { response: { message_id: 'm1', fragments: [{ type: 'RESPONSE', content: '' }] } },
  });
  const tracker = createTextTracker();
  for (let i = 0; i < frames.length; i += 1) {
    applyPatch(state, { p: 'response/fragments/-1/content', v: '字'.repeat(40) });
    tracker(state.fragments, 'RESPONSE');
  }
  return collectText(state, 'RESPONSE').length;
}, { note: '每帧一次' }));

/* ------------------------------------------------------------------ *
 * 6. 工具调用解析（每请求一次，只看正文）
 * ------------------------------------------------------------------ */
add(bench(`parseToolCalls  ${Math.round(toolStream.length / 1024)}KB 含 1 个调用`, () =>
  parseToolCalls(toolStream, { knownTools: new Set(['exec_shell']) }),
{ note: '每请求一次' }));

/* ------------------------------------------------------------------ *
 * 输出
 * ------------------------------------------------------------------ */
const pad = (s, n) => String(s).padEnd(n);
console.log(`\n热路径基准（Node ${process.version}，${BIG ? '4x 规模' : '默认规模'}，单位 ms，取 ${7} 次中位数）\n`);
console.log(`${pad('环节', 62)} ${pad('中位数', 10)} ${pad('最小', 8)} ${pad('最大', 8)} 说明`);
console.log('-'.repeat(120));
for (const r of rows) {
  console.log(
    `${pad(r.name, 62)} ${pad(r.median.toFixed(3), 10)} ${pad(r.min.toFixed(3), 8)} ${pad(r.max.toFixed(3), 8)} ${r.note}`,
  );
}

const total = rows.reduce((sum, r) => sum + r.median, 0);
console.log('-'.repeat(120));
console.log(`合计（全部环节各跑一次）：${total.toFixed(2)} ms`);
console.log('\n注意：这些环节**不会**在一次请求里全部出现，也不都跑在同一个规模上；');
console.log('      要看的是「单次耗时」与「跨进程 IPC 成本（约 0.3–0.6ms + 每 100KB 约 0.2ms 拷贝）」的比值。');
