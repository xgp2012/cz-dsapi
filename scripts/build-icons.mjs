#!/usr/bin/env node
/**
 * 生成图标子集字体。
 *
 * 为什么需要：完整的 Material Icons 字体是 348 KB，而本项目只用到三十来个图标。
 * 裁出来的子集只有 5~6 KB —— 这是整个前端优化里省得最多的一笔。
 *
 * **图标清单不在这里手写**：直接从 web/src 的源码里扫出来（用和
 * check-frontend.mjs 同一套扫描逻辑），避免"加了图标忘了更新清单"。
 * 扫不出来或和字体对不上时脚本会失败，不会静默生成一个缺图标的字体。
 *
 * 用法：node scripts/build-icons.mjs
 * 依赖：python + fontTools（pip install fonttools）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { collectIconNames, readSources } from './lib/frontend-scan.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FULL = path.join(ROOT, 'web', 'src', 'assets', 'material-icons.ttf');
const SUBSET = path.join(ROOT, 'web', 'src', 'assets', 'icons-subset.ttf');
const PY = path.join(ROOT, 'scripts', 'subset-icons.py');

if (!fs.existsSync(FULL)) {
  console.error(`找不到完整字体：${path.relative(ROOT, FULL)}`);
  console.error('它是素材文件，需要从仓库里取回（或用 npm 包 @material-design-icons/font 里的版本）。');
  process.exit(1);
}

const icons = [...collectIconNames(readSources(ROOT))].sort();
if (!icons.length) {
  console.error('没有从源码里扫到任何图标名 —— 扫描逻辑可能坏了，拒绝生成空字体');
  process.exit(1);
}

console.log(`从源码扫到 ${icons.length} 个图标名：`);
console.log(`  ${icons.join(', ')}\n`);

try {
  const out = execFileSync(
    'python',
    [PY, FULL, SUBSET, ...icons],
    { encoding: 'utf8' },
  );
  if (out.trim()) console.log(out.trim());
} catch (err) {
  console.error('生成失败：');
  console.error(String(err.stdout || '') + String(err.stderr || err.message));
  process.exit(1);
}

const before = fs.statSync(FULL).size;
const after = fs.statSync(SUBSET).size;
console.log(
  `\n${path.relative(ROOT, FULL)} ${(before / 1024).toFixed(1)} KB` +
    `  ->  ${path.relative(ROOT, SUBSET)} ${(after / 1024).toFixed(1)} KB` +
    `  (${(100 * after / before).toFixed(1)}%)`,
);
