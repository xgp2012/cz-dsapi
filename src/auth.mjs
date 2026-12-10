import fs from 'node:fs';
import path from 'node:path';

import { readJsonFile } from './util.mjs';

/**
 * 把用户粘贴进来的各种形态的 token 统一成纯 token 字符串：
 *   - 裸 token
 *   - "Bearer xxx"
 *   - {"value":"xxx","__version":"0"}   ← localStorage.userToken 的原始值
 *   - 带引号的 JSON 字符串
 */
export function normalizeUserToken(input) {
  if (typeof input !== 'string') throw new Error('token 必须是字符串');
  let value = input.trim();
  if (!value) throw new Error('token 为空');

  if (/^bearer\s+/i.test(value)) value = value.replace(/^bearer\s+/i, '').trim();

  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed.value === 'string') value = parsed.value.trim();
    } catch {
      // 不是合法 JSON，就认为用户粘的是裸 token
    }
  }

  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }

  if (value.length < 16) throw new Error(`token 看起来太短了（${value.length} 字符），请检查是否复制完整`);
  if (/\s/.test(value)) throw new Error('token 里不应该有空格或换行');
  return value;
}

export function saveToken(config, token) {
  return saveTokens(config, [token]);
}

function readAuthFile(file) {
  try {
    const parsed = readJsonFile(file);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * token → 出口代理 的映射。
 *
 * auth.json 里 tokens 与 proxies 是**按下标对齐**的两个数组（见 saveTokens）。
 * 这里转成 Map，是为了让「保存 token 时不丢代理」可以按 token 匹配，
 * 而不是靠下标 —— 用户可能重排、删中间某个号。
 */
export function loadProxies(config) {
  const parsed = readAuthFile(config.authFile);
  const tokens = Array.isArray(parsed.tokens) ? parsed.tokens : [];
  const proxies = Array.isArray(parsed.proxies) ? parsed.proxies : [];
  const map = new Map();
  tokens.forEach((token, i) => {
    const proxy = proxies[i];
    if (token && proxy) map.set(String(token).trim(), String(proxy).trim());
  });
  return map;
}

/**
 * 号池：保存多个 token（第一个同时写到 token 字段，兼容旧逻辑）。
 *
 * `proxies` 可选，与 `tokens` 按下标对齐；**不传时保留已有代理**
 * （按 token 匹配）。这条很重要：控制台里改完 token 保存一次，
 * 不应该把好不容易配好的每号出口全清空。
 */
export function saveTokens(config, tokens, proxies = null) {
  const existing = loadProxies(config);
  const seen = new Set();
  const list = [];
  const proxyList = [];

  tokens.forEach((raw, i) => {
    const token = String(raw).trim();
    if (!token || seen.has(token)) return;
    seen.add(token);
    const explicit = proxies ? String(proxies[i] ?? '').trim() : '';
    list.push(token);
    proxyList.push(explicit || existing.get(token) || '');
  });

  if (!list.length) throw new Error('没有可保存的 token');
  const payload = { token: list[0], tokens: list, savedAt: new Date().toISOString() };
  if (proxyList.some(Boolean)) payload.proxies = proxyList;
  writeAuthFile(config, payload);
  return payload;
}

/**
 * 只改出口代理：`proxies[i]` 对应当前号池里的第 i 个 token（空串 = 直连）。
 *
 * 之所以单独一个入口：代理是按**账号**的，而账号顺序由 token 列表决定；
 * 混在「保存 token」里会让 append/replace 两种模式各自有一套对齐语义，
 * 非常容易错位（错位的后果是 A 号的流量走了 B 号的出口）。
 */
export function saveProxies(config, proxies) {
  const tokens = loadTokens(config);
  if (!tokens.length) throw new Error('号池是空的，先加 token 再配代理');
  const proxyList = tokens.map((_, i) => String(proxies[i] ?? '').trim());
  const payload = { token: tokens[0], tokens, savedAt: new Date().toISOString() };
  if (proxyList.some(Boolean)) payload.proxies = proxyList;
  writeAuthFile(config, payload);
  return payload;
}

/**
 * 把「控制台编辑框里的每一行」合并成最终的代理列表。
 *
 * 关键约定：**带 `***@` 的行表示「这一行没改」**，沿用已有值。
 *
 * 页面为了不把代理密码抄进浏览器，回显的是打码值（`http://***@host:port`）。
 * 如果保存时把它当成真值写下去，代理会从此认证失败 —— 而报错只是「代理不可用」，
 * 几乎不可能联想到是密码变成了三个星号。这与 `API_KEY` 的掩码处理是同一套约定
 * （见 admin/routes.mjs#saveConfig）。
 *
 * 校验（协议/端口）留给调用方：这里只做合并，不抛业务错误。
 *
 * @param {{ tokens: string[], incoming: Array<string|undefined>, existing: Map<string,string> }} input
 * @returns {string[]} 与 tokens 等长的列表，空串 = 直连
 */
export function mergeProxyEdits({ tokens, incoming = [], existing = new Map() }) {
  return tokens.map((token, i) => {
    const raw = incoming[i];
    const value = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!value) return '';
    if (/\*\*\*@/.test(value)) return existing.get(token) ?? '';
    return value;
  });
}

function writeAuthFile(config, payload) {
  fs.mkdirSync(path.dirname(config.authFile), { recursive: true });
  fs.writeFileSync(config.authFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

export function loadTokens(config) {
  const parsed = readAuthFile(config.authFile);
  const list = [];
  if (Array.isArray(parsed.tokens)) list.push(...parsed.tokens);
  if (parsed.token) list.push(parsed.token);
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))];
}

export function maskToken(token) {
  if (!token) return '(空)';
  if (token.length <= 12) return `${token.slice(0, 3)}***`;
  return `${token.slice(0, 6)}…${token.slice(-6)} (${token.length} 字符)`;
}
