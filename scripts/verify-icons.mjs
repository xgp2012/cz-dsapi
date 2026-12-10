/**
 * 验证子集字体里的图标是否真的能渲染成图标（而不是逐字母排开的文本）。
 *
 * 判定方式：把每个图标名渲染到 canvas，统计非透明像素的分布。
 *   - 连字成功 → 合成一个字形，形状集中在一块方框内；
 *   - 连字失败 → 一排字母，墨迹横向铺满整行长条。
 * 用「墨迹包围盒的宽高比」来区分：图标接近 1:1，字母串明显扁长（宽高比 > 2）。
 *
 * 图标清单从源码派生（和 build-icons.mjs 同一套扫描逻辑），
 * 而不是手写 —— 两处各维护一份必然漂移，漂移的症状是"字体里有的图标
 * 这里没测、这里测的图标字体里没有"，两边都静默通过。
 *
 * 用法：node scripts/verify-icons.mjs
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

import { collectIconNames, readSources } from './lib/frontend-scan.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FULL = path.join(ROOT, 'web', 'src', 'assets', 'material-icons.ttf');
const SUBSET = path.join(ROOT, 'web', 'src', 'assets', 'icons-subset.ttf');

if (!fs.existsSync(SUBSET)) {
  console.error(`找不到子集字体 ${path.relative(ROOT, SUBSET)}，先跑 npm run icons:build`);
  process.exit(1);
}

const icons = [...collectIconNames(readSources(ROOT))].sort();
const hasFull = fs.existsSync(FULL);
console.log(`从源码扫到 ${icons.length} 个图标名，逐个渲染验证：\n`);

const b64 = (p) => fs.readFileSync(p).toString('base64');
const html = `<!doctype html>
<style>
  @font-face { font-family: 'SubIcons';  src: url('data:font/ttf;base64,${b64(SUBSET)}') format('truetype'); }
  ${hasFull ? `@font-face { font-family: 'FullIcons'; src: url('data:font/ttf;base64,${b64(FULL)}') format('truetype'); }` : ''}
</style>
<canvas id="c" width="220" height="150"></canvas>`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(html);

/** 量墨迹包围盒：返回 { w, h, aspect } 或 null（无墨迹） */
const measure = (family, text) =>
  page.evaluate(
    ([fam, txt]) => {
      const canvas = document.getElementById('c');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = `32px '${fam}'`;
      ctx.textBaseline = 'top';
      ctx.fillStyle = '#000';
      ctx.fillText(txt, 12, 12);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let minX = 1e9;
      let maxX = -1;
      let minY = 1e9;
      let maxY = -1;
      let ink = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          if (img[(y * canvas.width + x) * 4 + 3] > 40) {
            ink++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (ink === 0) return null;
      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      return { w, h, aspect: w / h };
    },
    [family, text],
  );

await page.evaluate(() => document.fonts.ready);
// 两种字体都必须显式 load 一次，再开始测量。
//
// 不 load 会得到一个很隐蔽的假失败：canvas 的 fillText 在字体尚未就绪时
// **静默回落到后备字体**，于是完整字体那一栏量到的是"一排普通字母"
// （例如 207x34），看起来像"子集字体坏了"，其实只是没加载。
// 实测：显式 load 之后两种字体对同一图标名的墨迹尺寸逐像素相同。
await page.evaluate(async (withFull) => {
  await document.fonts.load("32px 'SubIcons'");
  if (withFull) await document.fonts.load("32px 'FullIcons'");
  await document.fonts.ready;
}, hasFull);

const bad = [];
const rows = [];

for (const name of icons) {
  const sub = await measure('SubIcons', name);
  if (!sub) {
    bad.push(`${name}: 没有墨迹（字体里没有这个字形）`);
    rows.push(`BAD  ${name.padEnd(18)} sub=无墨迹`);
    continue;
  }
  // 图标近似方形；连字失败会变成一长排字母（宽高比显著 > 2）
  if (sub.aspect > 2.5) {
    bad.push(`${name}: ${sub.w}x${sub.h} aspect=${sub.aspect.toFixed(2)}（连字未触发，显示成文字了）`);
    rows.push(`BAD  ${name.padEnd(18)} sub=${sub.w}x${sub.h} (a=${sub.aspect.toFixed(2)})`);
    continue;
  }
  if (hasFull) {
    const full = await measure('FullIcons', name);
    if (!full) {
      bad.push(`${name}: 完整字体里也没有（图标名拼错了？）`);
      rows.push(`BAD  ${name.padEnd(18)} 完整字体里也没有`);
      continue;
    }
    // 与完整字体的形状应当一致 —— 这是"子集没破坏图标"的最直接证据
    const diff = Math.abs(full.aspect - sub.aspect) / full.aspect;
    const ok = diff < 0.1;
    if (!ok) {
      bad.push(
        `${name}: 与完整字体形状不一致（aspect ${sub.aspect.toFixed(2)} vs ${full.aspect.toFixed(2)}）`,
      );
    }
    rows.push(
      `${ok ? 'OK ' : 'BAD'}  ${name.padEnd(18)} sub=${sub.w}x${sub.h} full=${full.w}x${full.h}`,
    );
  } else {
    rows.push(`OK   ${name.padEnd(18)} sub=${sub.w}x${sub.h}（跳过完整字体比对）`);
  }
}

// 反向对照：一个不存在的图标名，必须量不到方形墨迹。
// 否则说明"方形"这个判据恒真，整个验证没有判别力。
const control = await measure('SubIcons', '__missing_control__');
if (control && control.aspect <= 2.5) {
  bad.push(`对照组 __missing_control__ 被判定为图标形状（a=${control.aspect.toFixed(2)}），判据失效`);
}
rows.push(
  control
    ? `OK   对照组 __missing_control__  → ${control.w}x${control.h} (a=${control.aspect.toFixed(2)}) 非图标 ✅`
    : `OK   对照组 __missing_control__  → 无墨迹 ✅`,
);

await browser.close();
console.log(rows.join('\n'));
console.log(
  bad.length
    ? `\n失败 ${bad.length} 项：\n  - ${bad.join('\n  - ')}`
    : `\n全部 ${icons.length} 个图标在子集字体里都渲染成图标形状`,
);
process.exit(bad.length ? 1 : 0);
