#!/usr/bin/env node
/**
 * 对 scripts/check-frontend.mjs 做变异测试。
 *
 * 守卫本身也要被验证：一个从来不会失败的检查等于没有检查。
 * 这里故意制造两种真实故障，确认检查器都能抓到并给出可读的原因。
 *
 * 用法：node scripts/test-check-frontend.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHECKER = path.join(ROOT, 'scripts', 'check-frontend.mjs');
const SETUP = path.join(ROOT, 'web', 'src', 'mdui-setup.js');
const FORM = path.join(ROOT, 'web', 'src', 'ui-form.jsx');
const OVERVIEW = path.join(ROOT, 'web', 'src', 'pages', 'Overview.jsx');

function runChecker() {
  try {
    const out = execFileSync('node', [CHECKER], { encoding: 'utf8' });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

function withMutation(file, mutate, label, expect) {
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, mutate(original), 'utf8');
  let result;
  try {
    result = runChecker();
  } finally {
    fs.writeFileSync(file, original, 'utf8');
  }
  const caught = result.code !== 0 && expect.test(result.out);
  console.log(`${caught ? 'OK ' : 'BAD'} ${label}`);
  console.log(`      退出码 ${result.code}（期望非 0）`);
  if (!caught) {
    console.log('      检查器输出：\n' + result.out.split('\n').map((l) => '        ' + l).join('\n'));
  }
  return caught;
}

// 基线：不改任何东西，必须通过
const baseline = runChecker();
const baselineOk = baseline.code === 0;
console.log(`${baselineOk ? 'OK ' : 'BAD'} 基线（未修改代码时应通过），退出码 ${baseline.code}`);
if (!baselineOk) console.log(baseline.out);

const results = [
  baselineOk,
  withMutation(
    SETUP,
    (s) => s.replace("import 'mdui/components/top-app-bar.js';\n", ''),
    '漏注册 <mdui-top-app-bar> 应被抓住',
    /没注册.*top-app-bar/s,
  ),
  withMutation(
    OVERVIEW,
    (s) => s.replace('endIcon="arrow_forward"', 'endIcon="nonexistent_icon"'),
    '用了字体里没有的图标名应被抓住',
    /nonexistent_icon/,
  ),
  withMutation(
    SETUP,
    (s) => s.replace("import 'mdui/components/card.js';\n", ''),
    '漏注册 <mdui-card> 应被抓住',
    /没注册.*card/s,
  ),
  // 表单组件的注册**不在** mdui-setup.js 里，而在 ui-form.jsx 顶部
  // （为了让首屏不下载这 75 KB）。守卫必须能扫到分散的注册点，
  // 否则这里删掉一行没人会发现，页面上的输入框会静默变成空白。
  withMutation(
    FORM,
    (s) => s.replace("import 'mdui/components/text-field.js';\n", ''),
    '漏注册 <mdui-text-field>（分散在 ui-form.jsx）应被抓住',
    /没注册.*text-field/s,
  ),
];

const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} 项未通过` : '\n变异测试全部通过：检查器能抓住这些故障');
process.exit(failed ? 1 : 0);
