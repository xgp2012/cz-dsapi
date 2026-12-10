#!/usr/bin/env node
/**
 * 按需引入的两道静态守卫。
 *
 * 背景：为了让产物从 592KB 降下来，mdui 从 `import 'mdui'`（注册全部 34 个组件）
 * 改成了在 `web/src/mdui-setup.js` 里逐个引子路径。代价是**漏引不再报错**：
 *
 *   1. JSX 里写了 <mdui-slider> 但没注册
 *      → 浏览器把它当未知元素，display 按 inline 处理，界面直接错乱，
 *        控制台一句错都不报。这种问题只有人肉点页面才发现。
 *   2. 用了子集字体里没有的图标名
 *      → 图标位置显示成 "content_copy" 这样的原始文字。
 *
 * 所以这个脚本把「JSX 用到的」和「实际注册/包含的」对一遍。
 * 扫描逻辑与 build-icons.mjs 同源（scripts/lib/frontend-scan.mjs），
 * 不会出现"改了这里忘了那里"。
 *
 * 用法：node scripts/check-frontend.mjs
 * 退出码非 0 表示有问题，可以直接进 CI。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  ENTRY_ALIAS,
  RUNTIME_ONLY,
  collectIconNames,
  collectRegistered,
  collectUsedTags,
  readSources,
} from './lib/frontend-scan.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FONT = path.join(ROOT, 'web', 'src', 'assets', 'icons-subset.ttf');

const problems = [];
const hints = [];

const sources = readSources(ROOT);
const registered = collectRegistered(sources);
const usedTags = collectUsedTags(sources);
const iconNames = collectIconNames(sources);

/* ---------------- 组件 ---------------- */

const missingComponents = [...usedTags].filter((tag) => !registered.has(ENTRY_ALIAS[tag] ?? tag));
if (missingComponents.length) {
  problems.push(
    `JSX 用到但没注册：${missingComponents.join(', ')}\n` +
      `    （mdui-setup.js 和组件自身文件都没引；会静默渲染成未知元素，界面错乱且不报错）`,
  );
}

const unusedComponents = [...registered].filter(
  (c) => !RUNTIME_ONLY.has(c) && ![...usedTags].some((t) => (ENTRY_ALIAS[t] ?? t) === c),
);
if (unusedComponents.length) {
  hints.push(`注册了但没用到，可从 mdui-setup.js 删掉：${unusedComponents.join(', ')}`);
}

/* ---------------- 图标 ---------------- */

if (!fs.existsSync(FONT)) {
  problems.push(
    `找不到子集字体 ${path.relative(ROOT, FONT).replace(/\\/g, '/')}，请先跑 npm run icons:build`,
  );
} else {
  // 用 fontTools 列出子集字体里的连字名（Material Icons 靠 rlig 把名字变成字形）
  let available = null;
  try {
    const script = [
      'from fontTools.ttLib import TTFont',
      `f = TTFont(r"${FONT}")`,
      'names = set()',
      'for lookup in f["GSUB"].table.LookupList.Lookup:',
      '    if lookup.LookupType != 4: continue',
      '    for st in lookup.SubTable:',
      '        for first, lst in (getattr(st, "ligatures", None) or {}).items():',
      '            for l in lst:',
      '                names.add("".join([first, *l.Component]).replace("underscore", "_"))',
      'print("\\n".join(sorted(names)))',
    ].join('\n');
    const out = execFileSync('python', ['-c', script], { encoding: 'utf8' });
    available = new Set(out.split(/\r?\n/).filter(Boolean));
  } catch (err) {
    hints.push(`没有可用的 Python/fontTools，跳过图标名校验（${String(err.message).split('\n')[0]}）`);
  }

  if (available) {
    const missingIcons = [...iconNames].filter((n) => !available.has(n));
    if (missingIcons.length) {
      problems.push(
        `图标名不在子集字体里（页面上会显示成原始文字）：${missingIcons.join(', ')}\n` +
          `    跑 npm run icons:build 重新生成字体即可`,
      );
    }
    const unusedIcons = [...available].filter((n) => !iconNames.has(n));
    if (unusedIcons.length) {
      hints.push(`字体里有但代码没用到的图标，跑 npm run icons:build 可去掉：${unusedIcons.join(', ')}`);
    }
  }
}

/* ---------------- 输出 ---------------- */

console.log(`扫描 ${sources.length} 个源文件`);
console.log(`组件：已注册 ${registered.size} 个，JSX 用到 ${usedTags.size} 个`);
console.log(`图标：代码引用 ${iconNames.size} 个`);
if (fs.existsSync(FONT)) {
  console.log(`子集字体 ${(fs.statSync(FONT).size / 1024).toFixed(1)} KB`);
}
for (const h of hints) console.log(`提示：${h}`);

if (problems.length) {
  console.error('\n发现问题：');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log('\n按需引入一致性检查通过');
