#!/usr/bin/env node
/**
 * 「Node → Go 子进程」的 IPC 成本探针。
 *
 * 为什么需要这个脚本：迁移热路径到 Go 的收益是「JS 计算时间 - Go 计算时间」，
 * 但成本是**每次调用一次跨进程往返 + 一次字符串拷贝**。只有当
 *   JS 单次耗时 > IPC 往返 + Go 单次耗时
 * 时，迁移才是正收益。这个脚本把不等式两边都量出来。
 *
 * 用法：
 *   node scripts/bench-go-ipc.mjs          # 自动 go build 到 bin/ipc-probe.exe
 *   node scripts/bench-go-ipc.mjs --keep   # 保留探测程序（默认也保留，bin/ 已 gitignore）
 *
 * 结论会随机器变化，但数量级很稳定：管道往返的下限在 0.1–0.5ms，
 * 而本项目按帧/按 chunk 的 JS 热路径单次只有 1.6–87µs。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { estimateTokens } from '../src/util.mjs';

const root = path.resolve(import.meta.dirname, '..');
const isWin = process.platform === 'win32';
const binPath = path.join(root, 'bin', isWin ? 'ipc-probe.exe' : 'ipc-probe');

/* ------------------------------------------------------------------ *
 * 1. 编译探针（Go 侧实现「数 token」和「echo」，用同一套行 JSON 协议）
 * ------------------------------------------------------------------ */
fs.mkdirSync(path.dirname(binPath), { recursive: true });
try {
  execFileSync('go', ['build', '-o', binPath, './cmd/ipc-probe'], { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('编译 ipc-probe 失败（需要 Go 1.21+）：');
  console.error(String(err.stderr || err.message).slice(0, 400));
  process.exit(1);
}

/* ------------------------------------------------------------------ *
 * 2. 起子进程，实现「一次调用 = 写一行 JSON + 读一行 JSON」
 * ------------------------------------------------------------------ */
const child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let nextId = 1;
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    try {
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch {
      /* 忽略坏行 */
    }
  }
});

function call(op, text = '') {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, op, text })}\n`);
  });
}

/* ------------------------------------------------------------------ *
 * 3. 量三件事：纯 IPC 往返 / Go 计算（含 IPC）/ 等价的 JS 计算
 * ------------------------------------------------------------------ */
function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  return { median: s[Math.floor(s.length / 2)], min: s[0], max: s[s.length - 1] };
}

async function timeIt(fn, runs = 30) {
  await fn(); // 预热
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  return stats(samples);
}

const sizes = [0, 1024, 10 * 1024, 100 * 1024, 200 * 1024];
const rows = [];

for (const bytes of sizes) {
  const text = 'x'.repeat(bytes);
  const cjkText = '中'.repeat(bytes / 3);

  const ipc = await timeIt(() => call('echo', text));
  const goTokens = await timeIt(() => call('tokens', cjkText));

  // 等价的 JS 实现（真实函数，不是模拟）
  const jsSamples = [];
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    estimateTokens(cjkText);
    jsSamples.push(performance.now() - t0);
  }
  const js = stats(jsSamples);

  rows.push({ bytes, ipc, goTokens, js });
}

/* ------------------------------------------------------------------ *
 * 4. 报告
 * ------------------------------------------------------------------ */
const kb = (n) => `${(n / 1024).toFixed(0)}KB`;
const ms = (n) => `${n.toFixed(3)} ms`;
const pad = (s, n) => String(s).padEnd(n);

console.log(`\nNode ↔ Go 子进程 IPC 成本（${process.platform}，${process.version}，30 次中位数）\n`);
console.log(
  `${pad('payload', 10)} ${pad('纯 IPC 往返', 14)} ${pad('Go 数 token(含IPC)', 20)} ${pad('JS 数 token', 14)} 迁移判定`,
);
console.log('-'.repeat(96));
for (const r of rows) {
  const verdict =
    r.bytes >= 100 * 1024
      ? r.goTokens.median < r.js.median
        ? `Go 省 ${ms(r.js.median - r.goTokens.median)}`
        : `Go 更慢 ${ms(r.goTokens.median - r.js.median)}`
      : '不值得（JS 本身 < 0.2ms）';
  console.log(
    `${pad(r.bytes ? kb(r.bytes) : '空', 10)} ${pad(ms(r.ipc.median), 14)} ${pad(ms(r.goTokens.median), 20)} ${pad(ms(r.js.median), 14)} ${verdict}`,
  );
}

const ipcFloor = rows[0].ipc.median;
console.log(`\nIPC 往返下限（空 payload）：${ms(ipcFloor)}`);
console.log('\n怎么读这张表：');
console.log('  - 「纯 IPC 往返」是迁移的**固定成本**，每调用一次就要付一次；');
console.log('  - 只有「JS 数 token」明显大于「Go 含 IPC」时才值得迁；');
console.log('  - 按帧 / 按 chunk 的路径单次只有 1.6–87µs（见 scripts/bench-hotpaths.mjs），');
console.log(`    连 IPC 下限的 1/${Math.round((ipcFloor * 1000) / 87)}–1/${Math.round((ipcFloor * 1000) / 1.6)} 都不到 —— 迁过去必然更慢。`);

child.kill();
process.exit(0);
