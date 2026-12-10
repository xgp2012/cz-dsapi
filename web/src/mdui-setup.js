/**
 * mdui 组件的**按需**注册 —— 只放首屏（概览页 + 外壳）需要的组件。
 *
 * 原来是 `import 'mdui'` —— 那把 34 个组件全注册了一遍，产物 592 KB，
 * 而本项目实际只用到 14 个标签。改成逐个引子路径后，
 * 没引到的组件（avatar / badge / navigation-drawer / tabs / slider …）
 * 连同它们的样式都不会进包。
 *
 * 维护约定：
 *   - **首屏要用的**组件写在这里；
 *   - **只有懒加载页面才用的**组件，写到那个页面/组件自己的文件里
 *     （例如表单控件在 ./ui-form.jsx 顶部注册），否则会把体积拖回主 chunk；
 *   - 忘了注册不会报错，那个标签会退化成未知元素、完全不渲染（静默失效）。
 *     `scripts/check-frontend.mjs` 会扫描**全部源码**核对这件事。
 *
 * 注意这只是"组件"，不是"函数"。函数式 API（snackbar / alert / confirm /
 * setTheme / setLocale）走 `mdui/functions/*`，各页面按需单独引。
 */

// 基础容器
import 'mdui/components/icon.js';
import 'mdui/components/card.js';
import 'mdui/components/button.js';
import 'mdui/components/button-icon.js';

// 导航 / 列表
import 'mdui/components/list.js';
import 'mdui/components/list-item.js';
import 'mdui/components/top-app-bar.js';
import 'mdui/components/top-app-bar-title.js';

// dialog / snackbar 不是 JSX 标签，而是 snackbar()/alert()/confirm()
// 在运行时**动态创建**的容器：它们靠 document.createElement 造出
// <mdui-dialog> / <mdui-snackbar>，所以静态扫 JSX 看不到引用。
// 不在这里注册，toast 和确认框会静默不出现 —— 属于"看起来正常但提示没了"的坑。
// 实测它们的体积已由 mdui/functions/* 带进来，在这里注册等于零额外成本。
import 'mdui/components/dialog.js';
import 'mdui/components/snackbar.js';

// 表单类（text-field / select / menu-item / switch）**故意不在这里**：
// 它们占 mdui 全部体积的 43%，而首屏不需要任何表单控件。
// 注册在 ./ui-form.jsx 顶部，随懒加载页面按需下载。
// 想加回来之前先读 ./ui-form.jsx 的说明和 docs/DEVELOPMENT.md §12.2.1。

// 样式：只引组件库的 CSS（设计令牌：主题色 / 断点 / 排版），不含图标字体
import 'mdui/mdui.css';
