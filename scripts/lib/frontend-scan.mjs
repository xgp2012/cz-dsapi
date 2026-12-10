import fs from 'node:fs';
import path from 'node:path';

/**
 * 从源码里收集「用到了哪些 mdui 组件」和「用到了哪些图标名」。
 *
 * 单独抽成模块，是因为有两个消费者必须用**同一套**判断：
 *   - scripts/check-frontend.mjs  校验注册/字体是否齐全
 *   - scripts/build-icons.mjs     按收集到的图标名生成子集字体
 *
 * 之前图标清单是手写在命令参数里的，和检查脚本各维护一份 ——
 * 加图标时漏改任意一处都会出问题（漏改清单 → 图标变文字；
 * 漏改检查 → 没人发现）。现在两边同源，手写清单被彻底去掉。
 */

/**
 * 去掉注释和模板字符串里的内容。
 *
 * 必须做：Docs 页的大段示例代码写在模板字符串里（里面有 exec_shell、
 * command、<mdui-xxx> 之类），那是展示给用户看的文本，不是真实用法。
 * 不剥离就会把它们当成组件/图标名，导致误报。
 *
 * 只剥模板字符串，**保留普通字符串**：图标名正是写在
 * endIcon="arrow_forward"、icon: 'dashboard' 这类普通字面量里。
 */
export function stripCommentsAndTemplates(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``');
}

export function walkSource(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkSource(full);
    return /\.(jsx|js)$/.test(entry.name) ? [full] : [];
  });
}

/** 读入 web/src 下所有源文件，返回 { file, code }（code 已剥离注释/模板串） */
export function readSources(root) {
  const src = path.join(root, 'web', 'src');
  return walkSource(src).map((f) => ({
    file: path.relative(root, f).replace(/\\/g, '/'),
    code: stripCommentsAndTemplates(fs.readFileSync(f, 'utf8')),
  }));
}

/** JSX 里出现的 <mdui-*> 标签名（去掉 'mdui-' 前缀） */
export function collectUsedTags(sources) {
  const tags = new Set();
  for (const { code } of sources) {
    for (const m of code.matchAll(/<(mdui-[a-z-]+)[\s/>]/g)) tags.add(m[1].slice(5));
  }
  return tags;
}

/**
 * 源码里注册了哪些组件（`import 'mdui/components/xxx.js'`）。
 *
 * 扫描**全部** .js/.jsx，而不是只看 mdui-setup.js。
 * 原因：为了让首屏不下载表单组件，text-field / select / menu-item / switch
 * 的注册被挪到了 `ui-form.jsx` 顶部（谁 import 谁负责注册）。
 * 如果这里只认 mdui-setup.js，就会把那些组件误判成"没注册"，
 * 守卫直接失去意义 —— 而且是最糟的那种：天天报假警，最后没人看。
 *
 * 传入的 sources 已经剥离过注释和模板字符串，
 * 所以被注释掉的 import 不会被误算成"已注册"。
 */
export function collectRegistered(sources) {
  const registered = new Set();
  for (const { code } of sources) {
    for (const m of code.matchAll(/import\s+'mdui\/components\/([a-z-]+)\.js'/g)) {
      registered.add(m[1]);
    }
  }
  return registered;
}

/**
 * 代码里引用的图标名。
 *
 * 两种来源都要收，缺一不可：
 *
 *   (a) 显式属性 icon= / endIcon= / name=
 *       —— 覆盖单词名（dashboard、chat、key…），但**漏掉映射表里的值**。
 *   (b) 所有 snake_case 字面量
 *       —— 覆盖 App.jsx 的
 *              const THEME_ICON = { auto: 'brightness_auto', ... };
 *          这里图标名是对象字面量的值，前面既没有 icon= 也没有 name=。
 *
 * 只写 (a) 会漏掉 brightness_auto：它只在"主题=跟随系统"时显示，
 * 切一次主题就再也不出现，静态检查和肉眼都容易放过（真实踩过这个坑）。
 * 只写 (b) 会漏掉所有单词名图标。
 *
 * (b) 不会误报：剥掉模板字符串和注释后，项目里剩下的 snake_case 字面量
 * 全部都是图标名。真混进非图标名，比对时会指名道姓列出来。
 */
export function collectIconNames(sources) {
  const names = new Set();
  for (const { code } of sources) {
    for (const m of code.matchAll(/\b(?:icon|endIcon|name)\s*[=:]\s*['"]([a-z][a-z0-9_]*)['"]/g)) {
      names.add(m[1]);
    }
    for (const m of code.matchAll(/['"]([a-z][a-z0-9]*(?:_[a-z0-9]+)+)['"]/g)) {
      names.add(m[1]);
    }
  }
  return names;
}

/** 标签名 -> 注册入口文件名的等价映射（组件分散在子目录里） */
export const ENTRY_ALIAS = {
  'list-subheader': 'list',
  'list-item': 'list-item',
  'menu-item': 'menu-item',
  'top-app-bar-title': 'top-app-bar-title',
  'collapse-item': 'collapse',
};

/**
 * 这些组件没有对应的 JSX 标签，是函数式 API 在运行时用 createElement
 * 造出来的，静态扫描看不到"使用"，但删掉会导致 toast / 确认框静默消失。
 */
export const RUNTIME_ONLY = new Set(['dialog', 'snackbar']);
