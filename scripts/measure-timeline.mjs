/**
 * 量首屏渲染时间线，找出真实瓶颈。
 *
 * 只看传输量不够 —— 420KB 的 chunk 即使 gzip 到 118KB，
 * 解析 + 注册 14 个 mdui 组件仍要花时间。这里取浏览器的真实指标：
 *   - FCP（首次内容绘制）：骨架屏出现的时间
 *   - LCP（最大内容绘制）：真实内容出现的时间
 *   - TBT 近似：长任务总时长（主线程被阻塞多久）
 *   - 骨架屏消失时间：React 挂载完成
 *
 * 用法：node scripts/measure-timeline.mjs
 */
import { chromium } from 'playwright';

const BASE = process.env.ADMIN_URL || 'http://127.0.0.1:8787/admin/';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

// 收集长任务（主线程阻塞）
await page.addInitScript(() => {
  window.__longTasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__longTasks.push({ start: e.startTime, dur: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
});

const t0 = Date.now();
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
const domContentLoaded = Date.now() - t0;

// 骨架屏消失的时刻 = React 挂载完成
const bootGone = await page.evaluate(() => {
  return new Promise((resolve) => {
    if (!document.getElementById('boot')) return resolve(performance.now());
    const obs = new MutationObserver(() => {
      if (!document.getElementById('boot')) {
        obs.disconnect();
        resolve(performance.now());
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => { obs.disconnect(); resolve(-1); }, 15000);
  });
});

await page.waitForLoadState('networkidle');

const metrics = await page.evaluate(() => {
  const paint = performance.getEntriesByType('paint');
  const fcp = paint.find((p) => p.name === 'first-contentful-paint');
  const lcpEntries = performance.getEntriesByType('largest-contentful-paint');
  const lcp = lcpEntries[lcpEntries.length - 1];
  const nav = performance.getEntriesByType('navigation')[0];
  return {
    fcp: fcp ? fcp.startTime : null,
    lcp: lcp ? lcp.startTime : null,
    lcpSize: lcp ? lcp.size : null,
    domInteractive: nav ? nav.domInteractive : null,
    domComplete: nav ? nav.domComplete : null,
    longTasks: window.__longTasks || [],
  };
});

await browser.close();

const ms = (n) => (n === null || n < 0 ? '  —  ' : `${n.toFixed(0)} ms`.padStart(8));

const totalLong = metrics.longTasks.reduce((a, t) => a + t.dur, 0);
console.log('首屏时间线（真实 Chromium）：\n');
console.log(`  FCP  首次内容（骨架屏可见）   ${ms(metrics.fcp)}`);
console.log(`  LCP  最大内容（真实数据出现） ${ms(metrics.lcp)}   size=${metrics.lcpSize ?? '—'}`);
console.log(`  DOM 可交互                    ${ms(metrics.domInteractive)}`);
console.log(`  DOM 完成                      ${ms(metrics.domComplete)}`);
console.log(`  骨架屏消失（React 挂载完）    ${ms(bootGone)}`);
console.log(`  DOMContentLoaded（墙钟）      ${ms(domContentLoaded)}`);
console.log(`\n  长任务 ${metrics.longTasks.length} 个，累计阻塞 ${totalLong.toFixed(0)} ms`);
for (const t of metrics.longTasks.sort((a, b) => b.dur - a.dur).slice(0, 6)) {
  console.log(`    ${t.start.toFixed(0).padStart(6)} ms 起，持续 ${t.dur.toFixed(0)} ms`);
}
