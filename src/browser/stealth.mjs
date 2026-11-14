/**
 * 浏览器反自动化检测补丁（由 Playwright `addInitScript` 注入）。
 *
 * 为什么需要它：
 *   Playwright 启动的 Chromium 会留下几处「一行就能判定」的特征，
 *   DeepSeek 网页上挂的第三方风控 SDK（数美 shumei）会读这些值。
 *   其中 `navigator.webdriver === true` 是最致命的一个 —— 它由浏览器内核直接写入，
 *   跟启动参数无关：`--disable-blink-features=AutomationControlled` 只影响
 *   blink 的自动化标志，**不会**改变该属性。
 *
 * 设计约束（很重要）：
 *   1. **只做「还原到普通 Chrome」**，不伪造任何不存在的东西。
 *      目标是「看起来像没用自动化工具」，而不是「看起来像另一台设备」。
 *   2. **不改变页面行为**。这里不动 DOM、不发请求、不改 timing，
 *      所以对现有的 DOM 轮询与流式抓取**零影响**，也不会引入任何延迟。
 *   3. **幂等**。同一个 context 上可能被注入多次，必须能安全重入。
 *   4. 函数会被序列化后丢进浏览器执行，**不能引用模块作用域的变量**。
 *
 * 已知做不到的：Canvas / WebGL / AudioContext 指纹。那些需要真实的 GPU 渲染结果，
 * 硬编码返回值反而会制造一处「所有人共用同一个 canvas hash」的新特征，
 * 比不补更糟。所以这里刻意不碰。
 */
export function installStealth() {
  if (typeof window === 'undefined' || window.__DSW_STEALTH__) return;
  try {
    Object.defineProperty(window, '__DSW_STEALTH__', { value: true, enumerable: false });
  } catch {
    /* 某些页面会冻结 window，忽略 */
  }

  // ---- 1. navigator.webdriver ----
  // 普通 Chrome 上这个属性存在但值是 false；headless 自动化下是 true。
  // 用原型上的 getter 覆盖，保证 `'webdriver' in navigator` 仍是 true
  // （直接 delete 会让这个属性凭空消失，那反而是更新的特征）。
  try {
    const proto = Object.getPrototypeOf(navigator);
    const desc = Object.getOwnPropertyDescriptor(proto, 'webdriver');
    if (desc && desc.get) {
      Object.defineProperty(proto, 'webdriver', {
        ...desc,
        get: () => false,
      });
    } else {
      Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true });
    }
  } catch {
    /* 忽略 */
  }

  // ---- 2. window.chrome ----
  // headless_shell 下 `window.chrome` 缺失；普通 Chrome 一定有这个对象。
  // 只补一个空壳（runtime/loadTimes/csi），不模拟其内部行为。
  try {
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', {
        value: {
          runtime: {},
          loadTimes: function loadTimes() {},
          csi: function csi() {},
          app: { isInstalled: false },
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  } catch {
    /* 忽略 */
  }

  // ---- 3. navigator.plugins / mimeTypes ----
  // headless 下 plugins.length 通常为 0，而桌面 Chrome 恒为 5。
  // 这里只补「长度与条目形状」，不伪造每个插件的细节字段。
  try {
    if (navigator.plugins && navigator.plugins.length === 0) {
      const fake = [
        { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      ];
      Object.defineProperty(navigator, 'plugins', {
        get: () => {
          const list = fake.map((p) => ({ ...p, length: 0 }));
          list.item = (i) => list[i];
          list.namedItem = (n) => list.find((p) => p.name === n);
          return list;
        },
        configurable: true,
      });
    }
  } catch {
    /* 忽略 */
  }

  // ---- 4. navigator.languages ----
  // headless 且未显式设置 locale 时可能是空数组。
  try {
    if (!Array.isArray(navigator.languages) || navigator.languages.length === 0) {
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'], configurable: true });
    }
  } catch {
    /* 忽略 */
  }

  // ---- 5. permissions.query 的 notification 返回值 ----
  // 这是 Playwright/headless 的经典漏点：`Notification.permission` 会是 'denied'，
  // 而真实 Chrome 在未授权时 query() 返回 'default'。只修正 `notifications` 这一项，
  // 其它 permission 一律透传原生实现（避免影响页面自身的权限判断）。
  try {
    const originalQuery = window.navigator.permissions?.query;
    if (typeof originalQuery === 'function') {
      window.navigator.permissions.query = (parameters) =>
        parameters && parameters.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission === 'denied' ? 'prompt' : Notification.permission })
          : originalQuery.call(window.navigator.permissions, parameters);
    }
  } catch {
    /* 忽略 */
  }
}
