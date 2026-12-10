import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { setTheme } from 'mdui/functions/setTheme.js';

import { getApiKey, setApiKey, setUnauthorizedHandler } from './api.js';
import { Btn, IconBtn, ListItem, toast } from './ui.jsx';

/**
 * 页面按需加载。
 *
 * 原来 6 个页面都是静态 import，首屏要把「文档」「测试」这些用户可能根本
 * 不会打开的页面一起下载、解析。改成 lazy 后首屏只需要「概览」那一个 chunk，
 * 点其他页面时再取——控制台是本地/内网访问，单个 chunk 几十 KB，切换几乎无感。
 */
const Overview = lazy(() => import('./pages/Overview.jsx'));
const Accounts = lazy(() => import('./pages/Accounts.jsx'));
const Playground = lazy(() => import('./pages/Playground.jsx'));
const Logs = lazy(() => import('./pages/Logs.jsx'));
const Settings = lazy(() => import('./pages/Settings.jsx'));
const Docs = lazy(() => import('./pages/Docs.jsx'));

/**
 * 「需要 API Key」弹窗也是懒加载的。
 *
 * 它内含 TextField，会连带拉进 mdui 的表单组件（gzip 约 15 KB）。
 * 而这个弹窗只在「服务端配了 API_KEY 且本机没存过」时出现，
 * 属于极少触发的分支 —— 不该让所有人替它付首屏代价。
 * 见 ./KeyDialog.jsx 的说明。
 */
const KeyDialog = lazy(() => import('./KeyDialog.jsx'));

const PAGES = [
  { id: 'overview', label: '概览', icon: 'dashboard', hint: '服务状态、账号池、最近日志' },
  { id: 'accounts', label: '账号', icon: 'key', hint: '管理 DeepSeek 登录态（号池）' },
  { id: 'playground', label: '测试', icon: 'chat', hint: '直接发请求，逐字看输出' },
  { id: 'logs', label: '日志', icon: 'receipt_long', hint: '实时查看服务日志' },
  { id: 'settings', label: '设置', icon: 'tune', hint: '运行时配置与重启' },
  { id: 'docs', label: '文档', icon: 'menu_book', hint: '接口速查与调用示例' },
];

const COMPONENTS = {
  overview: Overview,
  accounts: Accounts,
  playground: Playground,
  logs: Logs,
  settings: Settings,
  docs: Docs,
};

const THEME_KEY = 'cz-dsapi-admin-theme';
const THEME_ORDER = ['auto', 'light', 'dark'];
const THEME_ICON = { auto: 'brightness_auto', light: 'light_mode', dark: 'dark_mode' };
const THEME_LABEL = { auto: '主题：跟随系统', light: '主题：浅色', dark: '主题：深色' };

export default function App({ initialTheme = 'auto' }) {
  const [page, setPage] = useState('overview');
  const [refreshKey, setRefreshKey] = useState(0);
  const [theme, setThemeState] = useState(initialTheme);
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  const [keyDraft, setKeyDraft] = useState('');
  // null = 还在探测；true/false = 是否已有登录态
  const [hasToken, setHasToken] = useState(null);

  /**
   * 探测"登录态配好没有"。
   *
   * 服务在没配 token 时也能启动（否则用户根本进不来控制台），
   * 所以这里要主动问一次 /healthz，没配就**直接把用户送到「账号」页**，
   * 而不是让他自己在菜单里找。
   */
  const probeSetup = useCallback(async () => {
    try {
      const res = await fetch('/healthz', { cache: 'no-store' });
      if (!res.ok) return;
      const body = await res.json();
      const ready = Boolean(body.hasToken ?? body.token);
      setHasToken(ready);
      if (!ready) setPage('accounts');
    } catch {
      /* 服务没起来时忽略，页面自身的请求会报错 */
    }
  }, []);

  useEffect(() => {
    probeSetup();
  }, [probeSetup]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setKeyDraft(getApiKey());
      setKeyDialogOpen(true);
    });
  }, []);

  useEffect(() => {
    setTheme(theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* 隐私模式忽略 */
    }
  }, [theme]);

  const current = PAGES.find((item) => item.id === page) ?? PAGES[0];
  const Page = COMPONENTS[current.id];

  const cycleTheme = () => {
    setThemeState((prev) => THEME_ORDER[(THEME_ORDER.indexOf(prev) + 1) % THEME_ORDER.length]);
  };

  // draft 现在由 KeyDialog 自己持有，保存时把值传回来
  const saveKey = (value) => {
    setApiKey(String(value ?? '').trim());
    setKeyDialogOpen(false);
    setRefreshKey((count) => count + 1);
    toast('API Key 已保存');
  };

  const clearKey = () => {
    setApiKey('');
    setKeyDialogOpen(false);
    setRefreshKey((count) => count + 1);
    toast('已清除本机保存的 API Key');
  };

  return (
    <div className="layout">
      <mdui-top-app-bar>
        <mdui-top-app-bar-title>cz-dsapi 控制台</mdui-top-app-bar-title>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 4, alignItems: 'center' }}>
          <Btn variant="text" icon="open_in_new" href="/" target="_blank">
            接口首页
          </Btn>
          <IconBtn icon="refresh" title="刷新当前页" onClick={() => setRefreshKey((value) => value + 1)} />
          <IconBtn icon={THEME_ICON[theme]} title={THEME_LABEL[theme]} onClick={cycleTheme} />
          {getApiKey() ? (
            <IconBtn
              icon="key"
              title="修改 API Key"
              onClick={() => {
                setKeyDraft(getApiKey());
                setKeyDialogOpen(true);
              }}
            />
          ) : null}
        </div>
      </mdui-top-app-bar>

      <div className="shell">
        <aside className="sidebar">
          <div className="sidebar-brand">
            <strong>DeepSeek 网页版</strong>
            <span>→ OpenAI / Anthropic API</span>
          </div>
          <mdui-list>
            {PAGES.map((item) => (
              <ListItem
                key={item.id}
                icon={item.icon}
                active={item.id === page}
                onClick={() => setPage(item.id)}
              >
                {item.label}
              </ListItem>
            ))}
          </mdui-list>
          <div className="sidebar-hint">
            <strong>{current.label}</strong>
            <br />
            {current.hint}
          </div>
        </aside>

        <main className="main">
          {/* 懒加载页面的加载态：保持高度占位，避免切换时布局跳动 */}
          <Suspense fallback={<div className="page"><div className="loading-bar" /></div>}>
            <Page
              key={`${page}-${refreshKey}`}
              navigate={setPage}
              hasToken={hasToken}
              onConfigured={() => {
                setHasToken(true);
                setPage('overview');
              }}
            />
          </Suspense>
          <div className="footer-note">
            cz-dsapi · 控制台跑在同一个 Node 进程里 · 接口文档见「文档」页
          </div>
        </main>
      </div>

      {keyDialogOpen ? (
        <Suspense fallback={null}>
          <KeyDialog
            initialValue={keyDraft}
            onSave={saveKey}
            onClear={clearKey}
            onClose={() => setKeyDialogOpen(false)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
