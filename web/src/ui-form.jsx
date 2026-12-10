/**
 * 表单控件（输入框 / 下拉 / 开关）。
 *
 * **为什么单独一个文件**：这三个组件依赖 mdui 的 text-field / select /
 * menu-item / switch，而这四个组件的体积非常大 —— 实测它们占 mdui 全部
 * 体积的 43%（173 KB → 98 KB，gzip 40.2 → 25.6 KB）。
 *
 * 但首屏（概览页）根本不需要任何表单控件。把它们留在 ui.jsx 里，
 * 就会因为 ui.jsx 被所有页面 import 而进主 chunk，白白多下 75 KB。
 * 拆出来之后，只有真正用表单的页面（账号 / 日志 / 测试 / 设置）才会
 * 通过懒加载拉到这部分代码。
 *
 * **注册在这里做**：`import 'mdui/components/*.js'` 放在本文件顶部，
 * 谁 import 本文件谁就负责注册这些组件。这样"用到的组件"和"注册的组件"
 * 在同一个模块里，不会出现"页面引了 ui-form 但组件没注册"的错配。
 * `scripts/check-frontend.mjs` 会扫描全部源码来核对这一点。
 *
 * 新加表单类组件时：把 mdui 的 import 加在这里，**不要**加回 mdui-setup.js，
 * 否则又会把体积推回主 chunk。
 */
import 'mdui/components/text-field.js';
import 'mdui/components/select.js';
import 'mdui/components/menu-item.js';
import 'mdui/components/switch.js';

import { useRef } from 'react';

import { useEventListener, useProperty } from './ui.jsx';

export function TextField({
  value,
  onChange,
  label,
  placeholder,
  helper,
  rows,
  autosize,
  minRows,
  maxRows,
  type = 'text',
  variant = 'outlined',
  disabled,
  togglePassword,
  inputMode,
  style,
  className,
}) {
  const ref = useRef(null);
  useProperty(ref, 'value', value ?? '', [value]);
  useEventListener(ref, 'input', (event) => onChange?.(event.target.value));
  return (
    <mdui-text-field
      ref={ref}
      label={label}
      placeholder={placeholder}
      helper={helper}
      rows={rows}
      autosize={autosize ? '' : undefined}
      minRows={minRows}
      maxRows={maxRows}
      type={type}
      variant={variant}
      disabled={disabled || undefined}
      togglePassword={togglePassword || undefined}
      inputMode={inputMode}
      style={style}
      className={className}
    />
  );
}

export function Select({ value, onChange, label, options, disabled, style, className }) {
  const ref = useRef(null);
  useProperty(ref, 'value', value, [value]);
  useEventListener(ref, 'change', () => onChange?.(ref.current.value));
  return (
    <mdui-select
      ref={ref}
      label={label}
      disabled={disabled || undefined}
      style={style}
      className={className}
    >
      {options.map((option) => (
        <mdui-menu-item key={option.value} value={option.value}>
          {option.label}
        </mdui-menu-item>
      ))}
    </mdui-select>
  );
}

export function Toggle({ checked, onChange, disabled, style, className }) {
  const ref = useRef(null);
  useProperty(ref, 'checked', Boolean(checked), [checked]);
  useEventListener(ref, 'change', () => onChange?.(ref.current.checked));
  return <mdui-switch ref={ref} disabled={disabled || undefined} style={style} className={className} />;
}
