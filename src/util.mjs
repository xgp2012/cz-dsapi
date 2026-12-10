import fs from 'node:fs';

import { ApiError } from './errors.mjs';

const TEXT_PART_TYPES = new Set(['text', 'input_text']);
const IMAGE_PART_TYPES = new Set(['image_url', 'input_image', 'image']);

/**
 * 读一个 JSON 文件，容忍 UTF-8 BOM。
 *
 * 为什么需要：Windows 上的记事本 / PowerShell 5 的 `Set-Content -Encoding utf8`
 * 都会写出 **BOM**，而 `JSON.parse('\uFEFF{...}')` 直接抛。原来的代码把异常
 * 一律当成「文件不存在或损坏」静默吞掉 —— 于是 `data/auth.json` 带 BOM 时，
 * 服务会安静地跑成「未配置 token」，日志里只有一句「还没有配置登录态」，
 * 用户手里明明有文件。这类静默失败比报错难查得多。
 *
 * 顺带容忍首尾空白（手改文件时常见）。
 */
export function readJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, '').trim());
}

/**
 * 从 OpenAI content（string 或 parts 数组）里取文本。
 * 网页版输入框只能塞纯文本，图片/音频直接报错，避免静默丢内容。
 */
export function contentToText(content, role = 'user') {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    throw new ApiError(400, `messages 中 ${role} 的 content 类型不支持: ${typeof content}`, {
      code: 'invalid_content',
    });
  }
  const chunks = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const type = part.type || (part.text !== undefined ? 'text' : '');
    if (TEXT_PART_TYPES.has(type) || typeof part.text === 'string') {
      if (typeof part.text === 'string') chunks.push(part.text);
      continue;
    }
    if (IMAGE_PART_TYPES.has(type)) {
      // 图片由 normalizeChatRequest 单独收集，这里只取文本
      continue;
    }
    throw new ApiError(400, `不支持的 content part 类型: ${type}`, { code: 'unsupported_content' });
  }
  return chunks.join('\n');
}

/**
 * 极粗略的 token 估算：中文按 1 字 1 token，其余按 4 字符 1 token。
 *
 * 原实现对每个字符跑一次正则，超长 prompt（10 万字起）下是可观的
 * 常数开销；改成码点区间比较，并按码点（而非 UTF-16 单元）计数，
 * 表情等增补字符不再被算成两个。openai/response.mjs 原来还有一份
 * 逻辑相同但阈值不同的私有实现，现统一到这里，两协议口径一致。
 *
 * 再进一步：**不要用 `for (const ch of text)`**。字符串迭代器会为每个码点
 * 分配一个临时字符串，10 万字符实测 2.83ms —— 比逐 UTF-16 单元扫描慢一个量级
 * （实测见 `npm run bench`）。改成 `charCodeAt` 扫描 + 手动跳过代理对后是
 * 0.3ms 级，而且**语义完全一致**（见 test/util.test.mjs 的等价性用例）。
 *
 * 这也是「要不要把这段迁到 Go」的答案：同样的收益用 10 行 JS 就拿到了，
 * 而跨进程调用一次就要 0.2ms（空 payload）到 1.3ms（100KB），比 JS 自己算还贵。
 */
export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x2e80) {
      // 代理对（emoji / 增补平面）占两个 UTF-16 单元，但只算一个码点：
      // 高代理后紧跟低代理时跳过后者，语义与 `for...of` 逐码点一致。
      if (code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      }
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk + other / 4));
}

/**
 * 解析 .env 文本：config.mjs（启动加载）和 admin/routes.mjs（后台读配置）
 * 原来各写了一份，且对引号/注释的处理要保持一致，抽到这里。
 * 返回键值对象；不处理 export 前缀以外的 shell 语法，和原来保持一致。
 */
export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function commonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

/**
 * 解析可执行文件路径，处理 Windows 的 PATHEXT 问题。
 *
 * `go build -o bin/ds-pow` 在 Windows 上产出的文件就叫 `bin/ds-pow`（不带 `.exe`），
 * shell 能跑，但 Node 的 `spawn` **只对不带路径的命令名**按 PATHEXT 补扩展名；
 * 这里给的是完整路径，所以不会补，直接报 `spawn ... ENOENT`。
 *
 * 规则：
 *   1. 原路径已存在 → 原样返回（Linux/macOS 行为不变，Windows 上手动改名成 `.exe` 也照旧可用）；
 *   2. Windows：依次尝试 `.exe` / `.cmd` / `.bat`，命中就用；
 *   3. 都不存在 → 返回原路径，让调用方照常报"找不到，先 npm run pow:build"。
 */
export function resolveExecutable(p, platform = process.platform, exists = (f) => fs.existsSync(f)) {
  if (!p) return p;
  if (exists(p)) return p;
  if (platform !== 'win32') return p;
  for (const ext of ['.exe', '.cmd', '.bat']) {
    const candidate = `${p}${ext}`;
    if (exists(candidate)) return candidate;
  }
  return p;
}

export const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error('aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export function withTimeout(promise, ms, message = 'operation timed out') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
