import React from 'react';
import { createRoot } from 'react-dom/client';
// 按需注册组件（替代原来的 `import 'mdui'`），见 mdui-setup.js
import './mdui-setup.js';
import * as zhCnLocale from 'mdui/locales/zh-cn.js';
import { loadLocale } from 'mdui/functions/loadLocale.js';
import { setLocale } from 'mdui/functions/setLocale.js';
import { setTheme } from 'mdui/functions/setTheme.js';

import './styles.css';
import App from './App.jsx';

// 组件内置文案（文本框校验、对话框按钮等）走 mdui 的本地化
loadLocale(async () => zhCnLocale);
setLocale('zh-cn').catch(() => {});

const THEME_KEY = 'cz-dsapi-admin-theme';
const savedTheme = localStorage.getItem(THEME_KEY) || 'auto';
setTheme(savedTheme);

// 首屏骨架（index.html 内联的那段）在 React 挂载后移除。
// 之前想用 CSS 兄弟选择器自动隐藏，但 #root 在首次提交前就可能非空，
// 会闪一下；由 JS 明确移除最稳。
const boot = document.getElementById('boot');
if (boot) boot.remove();

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App initialTheme={savedTheme} />
  </React.StrictMode>,
);
