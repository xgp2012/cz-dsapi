/**
 * 测「控制台首次打开」在网络上真实传了多少字节。
 *
 * 注意：不能用 Playwright 的 response.body() —— 它返回的是**已解压**内容，
 * 会把 119KB 的 gzip 传输记成 421KB，完全测错方向。
 * 真实传输量要从 Resource Timing API 取：
 *   - transferSize：含响应头 + 压缩后 body 的网络字节
 *   - encodedBodySize：压缩后的 body 字节
 * 这两个才是浏览器实际收发的量。
 */
import { chromium } from 'playwright';

const BASE = process.env.ADMIN_URL || 'http://127.0.0.1:8787/admin/';
const ORIGIN = new URL(BASE).origin;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);

const entries = await page.evaluate(() =>
  performance.getEntriesByType('resource').map((e) => ({
    name: e.name,
    type: e.initiatorType,
    transferSize: e.transferSize,
    encodedBodySize: e.encodedBodySize,
    decodedBodySize: e.decodedBodySize,
    duration: e.duration,
  })),
);

// 导航请求（index.html 本身）不在 resource 里，单独取
const nav = await page.evaluate(() => {
  const n = performance.getEntriesByType('navigation')[0];
  return n
    ? { transferSize: n.transferSize, encodedBodySize: n.encodedBodySize, decodedBodySize: n.decodedBodySize, duration: n.duration }
    : null;
});

await browser.close();

const kb = (n) => (n / 1024).toFixed(1).padStart(8) + ' KB';
const rows = entries
  .filter((e) => e.name.startsWith(ORIGIN))
  .map((e) => ({ ...e, short: e.name.replace(ORIGIN + '/admin/', '').replace(ORIGIN, '') }))
  .sort((a, b) => b.transferSize - a.transferSize);

console.log('首次打开 /admin/ 的真实网络传输（Resource Timing）：\n');
let total = 0;
let savedBytes = 0;
for (const r of rows) {
  total += r.transferSize;
  const saved = r.decodedBodySize - r.encodedBodySize;
  if (saved > 0) savedBytes += saved;
  const ratio = r.decodedBodySize ? `${(100 * r.encodedBodySize / r.decodedBodySize).toFixed(0)}%` : '—';
  console.log(
    `  ${kb(r.transferSize)}  ${kb(r.encodedBodySize)}/${kb(r.decodedBodySize)} (${ratio.padStart(4)})  ${r.type.padEnd(10)} ${r.short}`,
  );
}
if (nav) {
  total += nav.transferSize;
  console.log(`\n  ${kb(nav.transferSize)}  ${kb(nav.encodedBodySize)}/${kb(nav.decodedBodySize)}           document   /admin/ (导航)`);
}

console.log(`\n  合计传输 ${(total / 1024).toFixed(1)} KB，${rows.length + (nav ? 1 : 0)} 个请求`);
console.log(`  压缩节省 ${(savedBytes / 1024).toFixed(1)} KB（未压缩将传输 ${((total + savedBytes) / 1024).toFixed(1)} KB）`);
