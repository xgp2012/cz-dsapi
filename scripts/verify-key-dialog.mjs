/**
 * 验证「需要 API Key」弹窗（`web/src/KeyDialog.jsx`）。
 *
 * 为什么单独一个脚本：这个弹窗只在**服务端配了 API_KEY 且本机没存过 key**
 * 时出现，常规的 `admin:verify` 跑在无鉴权服务上，永远碰不到它。
 * 而它恰恰是"进不去控制台"的唯一入口 —— 一旦坏了，用户既看不到页面
 * 也没法配置，属于最难自救的故障。
 *
 * 它还是懒加载的（内含表单控件，gzip 约 15 KB）。懒加载引入的失败模式是
 * "chunk 没加载出来 → 弹窗根本不出现"，页面上不会有任何报错。
 * 所以这里必须真的走一遍：弹窗出现 → 输入 → 保存 → key 落到 localStorage。
 *
 * 用法：node scripts/verify-key-dialog.mjs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEY = 'test-key-for-dialog-verification';
const PORT = 8800 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}/admin/`;

const problems = [];

/* ---------------- 起一个要求 API_KEY 的服务 ---------------- */
const server = spawn(process.execPath, [path.join(ROOT, 'src', 'index.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    API_KEY: KEY,
    ENGINE: 'direct',
    WARMUP: 'false',
    LOG_LEVEL: 'error',
    // 别读到本机真实 token，否则不会进「未配置」引导流程
    DEEPSEEK_USER_TOKEN: '',
    DEEPSEEK_USER_TOKENS: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const stopServer = () => {
  try {
    server.kill();
  } catch {
    /* 已退出 */
  }
};
process.on('exit', stopServer);

/** 等服务真的能响应（最多 20 秒） */
async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

if (!(await waitForServer())) {
  console.error('服务没起来，无法验证。启动日志：\n' + serverLog);
  stopServer();
  process.exit(1);
}

/* ---------------- 浏览器验证 ---------------- */
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

page.on('console', (msg) => {
  if (msg.type() !== 'error') return;
  const text = msg.text();
  /*
   * 401 是**预期**的：这个弹窗本来就是被 401 触发的。
   * 把它算成失败会让这个脚本永远红，最后没人看 —— 等于没写。
   */
  if (/status of 401|401 \(Unauthorized\)/.test(text)) return;
  problems.push(`console.error: ${text}`);
});
page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));

// 确保是"没存过 key"的干净状态
await page.addInitScript(() => localStorage.removeItem('cz-dsapi-admin-api-key'));

await page.goto(BASE, { waitUntil: 'networkidle' });

// 401 触发弹窗；弹窗是懒加载的，给 chunk 一点时间
const dialogHeading = page.locator('h2', { hasText: '需要 API Key' });
let appeared = true;
try {
  await dialogHeading.waitFor({ state: 'visible', timeout: 8000 });
} catch {
  appeared = false;
}

if (!appeared) {
  problems.push('「需要 API Key」弹窗没有出现（懒加载 chunk 没加载出来？）');
} else {
  // 表单控件必须真的注册了，否则输入框是一片空白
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
    problems.push(`弹窗里有未注册的组件：${unregistered.join(', ')}`);
  }

  /*
   * 用真实键盘输入，不要用「设 value + 派发 input」那套。
   *
   * 试过合成事件：React 的状态没跟着变，保存时拿到空串，
   * setApiKey('') 直接 removeItem，最后 localStorage 是 null ——
   * 看起来像"保存按钮坏了"，其实只是模拟得不够真。
   *
   * 选择器**必须限定在 .dialog-card 里**：没配 token 时背后渲染的是
   * 「账号」页，它自己也有一个 mdui-text-field（token 输入框）。
   * 全页 querySelector 会选中背后那个，点击点落在 backdrop 上，
   * 报 "backdrop intercepts pointer events" —— 极易误判成弹窗坏了。
   */
  const field = page.locator('.dialog-card mdui-text-field').first();
  await field.click();
  await page.keyboard.type(KEY, { delay: 10 });

  const typedValue = await page.evaluate(() => {
    const el = document.querySelector('.dialog-card mdui-text-field');
    return el ? el.value : null;
  });
  if (typedValue !== KEY) {
    problems.push(`输入没有进入组件：期望 ${JSON.stringify(KEY)}，实际 ${JSON.stringify(typedValue)}`);
  }

  await page.locator('.dialog-card mdui-button', { hasText: '保存并重试' }).click();
  await page.waitForTimeout(600);

  const stored = await page.evaluate(() => localStorage.getItem('cz-dsapi-admin-api-key'));
  if (stored !== KEY) {
    problems.push(`保存后 localStorage 里的 key 不对：${JSON.stringify(stored)}`);
  }

  const stillOpen = await dialogHeading.count();
  if (stillOpen) problems.push('保存后弹窗没有关闭');

  // 存了 key 之后接口应该通了（401 消失）
  const apiOk = await page.evaluate(async (key) => {
    const res = await fetch('/admin/api/overview', { headers: { 'x-api-key': key } });
    return res.ok;
  }, KEY);
  if (!apiOk) problems.push('带上 key 后 /admin/api/overview 仍然不通');
}

await browser.close();
stopServer();

console.log('=== 「需要 API Key」弹窗 ===');
console.log(`  弹窗出现: ${appeared}`);
console.log(problems.length ? `\n发现问题：\n  - ${problems.join('\n  - ')}` : '\n全部检查通过');
process.exit(problems.length ? 1 : 0);
