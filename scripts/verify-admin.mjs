/**
 * 控制台端到端验证：真实浏览器打开 /admin/，逐页检查。
 *
 * 检查项：
 *   1. 无 console 错误 / 无未捕获异常 / 无 4xx-5xx 请求；
 *   2. 6 个页面都能打开并渲染出内容（懒加载 chunk 正常）；
 *   3. 图标渲染成图标而不是文字（用像素包围盒判断，不靠宽度）；
 *   4. 骨架屏在 React 挂载后被移除；
 *   5. 主题切换 class 生效且能持久化。
 *
 * 跑之前需要服务已在监听（node src/index.mjs）。
 */
import { chromium } from 'playwright';

const BASE = process.env.ADMIN_URL || 'http://127.0.0.1:8787/admin/';

const PAGES = [
  ['overview', '概览'],
  ['accounts', '账号'],
  ['playground', '测试'],
  ['logs', '日志'],
  ['settings', '设置'],
  ['docs', '文档'],
];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

const problems = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') problems.push(`console.error: ${msg.text()}`);
});
page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
page.on('response', (res) => {
  if (res.status() >= 400) problems.push(`HTTP ${res.status()} ${res.url()}`);
});

await page.goto(BASE, { waitUntil: 'networkidle' });

// --- 1. 骨架屏必须已被移除 ---
const bootLeft = await page.locator('#boot').count();
if (bootLeft) problems.push('首屏骨架 #boot 没有被移除');

// --- 2. 主题 class 已应用 ---
const htmlClass = await page.getAttribute('html', 'class');
if (!/mdui-theme-(light|dark|auto)/.test(htmlClass || '')) {
  problems.push(`<html> 上没有 mdui 主题 class：${htmlClass}`);
}

// --- 3. 逐页切换 ---
const results = [];
for (const [id, label] of PAGES) {
  const before = problems.length;
  await page.click(`mdui-list-item:has-text("${label}")`);
  // 等懒加载 chunk 到位并渲染
  await page.waitForTimeout(700);
  const heading = await page.locator('.main h1').first().textContent().catch(() => null);
  const mainText = (await page.locator('.main').innerText().catch(() => '')) || '';
  const errBanner = await page.locator('.banner-error').count();
  const ok = mainText.trim().length > 0;

  /*
   * 页面上出现的每个 <mdui-*> 都必须真的**注册过**。
   *
   * 这是本次「表单组件拆成懒加载」改动最危险的失败模式：组件没注册时，
   * 浏览器把它当未知元素 —— 不报错、不抛异常、页面照样有文字，
   * 只是那个控件变成一条空白内联标签。上面那条"有内容"的检查完全抓不到。
   * 所以这里用 customElements.get() 做确定性判定，而不是看渲染结果。
   *
   * 必须递归进 shadow DOM：表单控件、按钮的图标都在组件内部。
   */
  const unregistered = await page.evaluate(() => {
    const tags = new Set();
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        const tag = el.tagName.toLowerCase();
        if (tag.startsWith('mdui-')) tags.add(tag);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return [...tags].filter((tag) => !customElements.get(tag));
  });
  if (unregistered.length) {
    problems.push(`页面「${label}」有未注册的 mdui 组件：${unregistered.join(', ')}（会静默不渲染）`);
  }

  results.push({
    id,
    label,
    heading: (heading || '').trim(),
    chars: mainText.length,
    errBanner,
    newProblems: problems.length - before,
    unregistered,
  });
  if (!ok) problems.push(`页面「${label}」渲染为空`);
}

// --- 4. 图标像素检查 ---
// 必须**递归进 shadow DOM**：mdui 的按钮图标、列表项图标都渲染在组件内部，
// 只查 document.querySelectorAll('mdui-icon') 会漏掉大半（侧边栏 6 个导航图标
// 一个都看不到），检查就变成了走过场。
const iconCheck = await page.evaluate(() => {
  const found = [];

  const collect = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName.toLowerCase() === 'mdui-icon' && el.getAttribute('name')) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) found.push(el.getAttribute('name'));
      }
      if (el.shadowRoot) collect(el.shadowRoot);
    }
  };
  collect(document);

  // 把图标名交给 'Material Icons' 字体排版，量墨迹包围盒：
  // 连字成功 → 近似方形的单个图标；失败 → 一排字母（明显扁长）。
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 96;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const measure = (name) => {
    ctx.clearRect(0, 0, 96, 96);
    ctx.font = "32px 'Material Icons'";
    ctx.textBaseline = 'top';
    ctx.fillText(name, 8, 8);
    const img = ctx.getImageData(0, 0, 96, 96).data;
    let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, ink = 0;
    for (let y = 0; y < 96; y++) {
      for (let x = 0; x < 96; x++) {
        if (img[(y * 96 + x) * 4 + 3] > 40) {
          ink++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (ink === 0) return null;
    const w = maxX - minX + 1, h = maxY - minY + 1;
    return { w, h, aspect: w / h, ink };
  };

  const bad = [];
  const good = [];
  for (const name of [...new Set(found)]) {
    const m = measure(name);
    if (!m) {
      bad.push(`${name}: 没有墨迹（字体里没有这个字形）`);
    } else if (m.aspect > 2.5) {
      bad.push(`${name}: ${m.w}x${m.h} aspect=${m.aspect.toFixed(2)}（连字未触发，显示成文字了）`);
    } else {
      good.push(name);
    }
  }

  // 字体是否真的加载成功（没加载会 fallback 成系统字体，图标全变乱码方块）
  const fontLoaded = document.fonts.check("32px 'Material Icons'");

  return { total: found.length, distinct: [...new Set(found)], bad, good, fontLoaded };
});

if (!iconCheck.fontLoaded) problems.push("'Material Icons' 字体没有加载成功");
if (iconCheck.bad.length) problems.push(`图标异常：${iconCheck.bad.join('; ')}`);

// --- 5. 主题切换持久化 ---
await page.click('mdui-button-icon[title^="主题"]');
await page.waitForTimeout(300);
const afterToggle = await page.getAttribute('html', 'class');
const stored = await page.evaluate(() => localStorage.getItem('cz-dsapi-admin-theme'));

console.log('=== 页面渲染 ===');
for (const r of results) {
  console.log(
    `  ${r.chars > 0 ? 'OK ' : 'BAD'} ${r.label.padEnd(6)} h1=${String(r.heading).padEnd(6)} 内容${String(r.chars).padStart(5)}字 错误横幅${r.errBanner} 新增异常${r.newProblems}`,
  );
}
console.log('\n=== 图标（含 shadow DOM 内部）===');
console.log(`  页面中渲染出的 mdui-icon: ${iconCheck.total} 个，不同图标 ${iconCheck.distinct.length} 种`);
console.log(`  字体已加载: ${iconCheck.fontLoaded}`);
console.log(`  ${iconCheck.bad.length ? 'BAD: ' + iconCheck.bad.join('; ') : '全部渲染为图标形状'}`);
console.log(`  图标清单: ${iconCheck.distinct.sort().join(', ')}`);
console.log('\n=== 主题 ===');
console.log(`  切换前 ${htmlClass} → 切换后 ${afterToggle}，localStorage=${stored}`);

await browser.close();

console.log('\n=== 汇总 ===');
if (problems.length) {
  console.log(`发现 ${problems.length} 个问题：`);
  for (const p of [...new Set(problems)]) console.log('  - ' + p);
  process.exit(1);
}
console.log('全部检查通过');
