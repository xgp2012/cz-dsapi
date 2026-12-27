/**
 * 订阅解析：把「拉到的配置」变成代理 URL 列表。
 *
 * 背景：`sources` 原来只能吃纯文本（每行一个代理）。但真实世界里大家手里的是
 * **Clash 订阅 / 配置**，于是要么手工抄一遍，要么根本用不上。这个模块补上那条路。
 *
 * 支持的输入（自动识别）：
 *   1. Clash 配置（YAML 子集）：`proxies:` 列表，外加一层 `proxy-providers:` 的 url；
 *   2. base64 编码的上面那种（机场订阅链接常见）；
 *   3. 纯文本列表（每行一个），退回 `parseProxyList`。
 *
 * ## 只保留「本项目真的能当出口用」的协议
 *
 * 我们能走的是 http / https / socks4 / socks4a / socks5。Clash 订阅里绝大多数是
 * ss / vmess / trojan / hysteria —— 这些**不是 HTTP 代理**，用不了。
 * 关键是不能静默丢弃：用户会以为"拉到了 50 个节点却一个都没用上"，所以
 * `skipped` 会把跳过的类型和数量带出去，控制台能看到「跳过 48 个（ss、vmess…）」。
 *
 * ## 为什么自己写 YAML 子集
 *
 * 只解析 `proxies:` 这一段，字段都是标量，没必要为此引入一个 YAML 库
 * （本项目运行时零第三方依赖是刻意的）。解析器对缩进、引号、行内注释、
 * `- key: value` / 流式 `[{...}]` 都做了兼容；遇到不认识的结构就跳过该项，
 * 不让一条奇怪节点毁掉整批。
 */

import { parseProxyList } from './proxy-list.mjs';

/** 我们支持的 Clash 节点类型 → URL scheme */
const SCHEMES = {
  http: 'http',
  https: 'https',
  socks4: 'socks4',
  socks4a: 'socks4a',
  socks5: 'socks5',
};

/**
 * 解析「拉取时要带的请求头」：每行 `Name: value`。
 *
 * 为什么要校验：这些值会进 HTTP 请求头，**CR/LF 是请求头注入的入口**。
 * 一个手滑粘贴进来的换行就能让请求被拆成两个。
 */
export function parseHeaderLines(text) {
  const headers = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    // 头名只允许 token 字符；值里出现控制字符直接拒绝（不静默截断，防止"看起来成功了"）
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
      throw new Error(`请求头名不合法：${name}`);
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`请求头 ${name} 的值含控制字符（可能被粘贴进了换行）`);
    }
    headers[name] = value;
  }
  return headers;
}

/** 去掉行内注释（引号内的 `#` 不算注释） */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** 去掉成对的引号，处理简单转义 */
function unquote(value) {
  const v = String(value ?? '').trim();
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
    const inner = v.slice(1, -1);
    return v[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
  }
  return v;
}

/** `true/yes/on/1` 都当作真（YAML 里这几种都有人写） */
function isTrue(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === 'on' || v === '1';
}

/** 把一行 `key: value` 拆开；不是这种形状返回 null */
function splitKeyValue(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  const at = trimmed.indexOf(':');
  if (at <= 0) return null;
  const key = unquote(trimmed.slice(0, at));
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) return null;
  return { key, value: unquote(trimmed.slice(at + 1)) };
}

/**
 * 流式列表：`[{name: a, type: http, server: 1.2.3.4, port: 8080}, {...}]`
 *
 * 只在引号/括号深度为 0 的逗号处切；引号内的逗号属于值。
 */
function parseFlowList(text) {
  const body = text.trim().replace(/^\[/, '').replace(/\]$/, '');
  const items = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (const ch of body) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    if (ch === '}' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current);

  return items
    .map((item) => {
      const obj = {};
      let q = null;
      let key = '';
      let value = '';
      let inValue = false;
      for (const ch of item.replace(/^\{|\}$/g, '')) {
        if (q) {
          (inValue ? (value += ch) : (key += ch));
          if (ch === q) q = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          q = ch;
          continue;
        }
        if (ch === ':' && !inValue) {
          inValue = true;
          continue;
        }
        if (ch === ',' && inValue) {
          if (key.trim()) obj[unquote(key)] = unquote(value);
          key = '';
          value = '';
          inValue = false;
          continue;
        }
        if (inValue) value += ch;
        else key += ch;
      }
      if (key.trim()) obj[unquote(key)] = unquote(value);
      return obj;
    })
    .filter((obj) => Object.keys(obj).length);
}

/**
 * Clash 的 vmess 节点 → `vmess://<base64(JSON)>` 分享链接。
 *
 * 为什么要绕一圈：节点字段（ws-opts / servername / cipher…）和分享链接的字段名
 * 不是一一对应的，直接在这里拼 URL 会把两套命名混乱散落在解析器里。
 * 统一转成分享链接后，`parseProxy` 只有 `decodeVmessUrl` 一个入口读 vmess。
 *
 * `alterId > 0` 是 AES-CFB 老协议，我们没有实现 —— 返回 `skip: 'vmess-legacy'`
 * 让调用方明确计入 skipped，而不是拼一个连不上的 URL 让探活去失败。
 */
function toVmessUrl(item) {
  const host = String(item.server ?? item.host ?? '').trim();
  const port = Number(String(item.port ?? '').trim());
  const uuid = String(item.uuid ?? item.id ?? '').trim();
  if (!host || !uuid || !Number.isInteger(port) || port < 1 || port > 65535) return { skip: 'invalid' };
  const aid = Number(item.alterId ?? item.aid ?? 0);
  if (aid > 0) return { skip: 'vmess-legacy' };

  const wsOpts = item['ws-opts'] ?? item.wsopts ?? {};
  const wsHeaders = wsOpts.headers ?? {};
  const payload = {
    v: '2',
    ps: String(item.name ?? ''),
    add: host,
    port: String(port),
    id: uuid,
    aid: '0',
    scy: String(item.cipher ?? item.scy ?? 'auto'),
    net: String(item.network ?? item.net ?? 'tcp').toLowerCase(),
    type: 'none',
    host: String(wsHeaders.Host ?? wsHeaders.host ?? item.servername ?? ''),
    path: String(wsOpts.path ?? '/'),
    tls: isTrue(item.tls) ? 'tls' : '',
    sni: String(item.servername ?? item.sni ?? ''),
  };
  return { url: `vmess://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}` };
}

/**
 * 解析 Clash 配置里的 `proxies:` 与 `proxy-providers:`。
 *
 * 返回 `{ proxies, skipped, providers }`：
 *   - `proxies`：能用的代理 URL（已按支持协议过滤）
 *   - `skipped`：被跳过的类型计数，例如 `{ ss: 12, vmess: 3 }`
 *   - `providers`：`proxy-providers` 里声明的 url（由调用方决定拉不拉）
 */
export function parseClashConfig(text) {
  const proxies = [];
  const skipped = new Map();
  const providers = [];
  const lines = String(text ?? '').split(/\r?\n/);

  const addItem = (item) => {
    const type = String(item.type ?? '').trim().toLowerCase();
    if (!type) {
      // 没有 type 的条目（比如 proxy-providers 里的 use:）不是节点，忽略
      return;
    }
    if (type === 'vmess') {
      const result = toVmessUrl(item);
      if (result.url) proxies.push(result.url);
      else skipped.set(result.skip, (skipped.get(result.skip) ?? 0) + 1);
      return;
    }
    let scheme = SCHEMES[type];
    if (scheme && type === 'http' && isTrue(item.tls)) scheme = 'https';
    if (!scheme) {
      skipped.set(type, (skipped.get(type) ?? 0) + 1);
      return;
    }
    const host = String(item.server ?? item.host ?? '').trim();
    const port = Number(String(item.port ?? '').trim());
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      skipped.set('invalid', (skipped.get('invalid') ?? 0) + 1);
      return;
    }
    const user = item.username ?? item.user;
    const pass = item.password ?? item.pass;
    const hasUser = user != null && String(user) !== '';
    const hasPass = pass != null && String(pass) !== '';
    const auth = hasUser || hasPass
      ? `${hasUser ? encodeURIComponent(String(user)) : ''}:${hasPass ? encodeURIComponent(String(pass)) : ''}@`
      : '';
    const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    proxies.push(`${scheme}://${auth}${bracketed}:${port}`);
  };

  /** 收集从 `start` 开始的一个块（同级或更深缩进），返回 [块行, 下一行下标] */
  const collectBlock = (start, parentIndent) => {
    const block = [];
    let i = start;
    for (; i < lines.length; i += 1) {
      const raw = lines[i];
      if (!raw.trim()) continue;
      const line = stripComment(raw);
      if (!line.trim()) continue;
      const indent = line.match(/^ */)[0].length;
      const isItem = /^\s*-(\s|$)/.test(line);
      // 同级但不是列表项 → 块结束（例如后面的 proxy-groups:）
      if (indent <= parentIndent && !isItem) break;
      // 退到更浅的缩进也结束
      if (indent < parentIndent) break;
      block.push({ indent, isItem, text: line });
    }
    return [block, i];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = stripComment(lines[i]);
    const proxiesMatch = /^\s*proxies\s*:\s*(.*)$/.exec(line);
    if (proxiesMatch) {
      const inline = proxiesMatch[1].trim();
      const parentIndent = line.match(/^ */)[0].length;
      if (inline.startsWith('[')) {
        for (const item of parseFlowList(inline)) addItem(item);
        continue;
      }
      if (inline && !inline.startsWith('#')) continue; // 奇怪写法，忽略
      const [block] = collectBlock(i + 1, parentIndent);
      // 列表项的缩进：取第一个 `-` 行
      const firstItem = block.find((b) => b.isItem);
      if (!firstItem) continue;
      const itemIndent = firstItem.indent;
      let current = null;
      for (const entry of block) {
        if (entry.indent < itemIndent) break;
        if (entry.isItem && entry.indent === itemIndent) {
          if (current) addItem(current);
          current = {};
          const kv = splitKeyValue(entry.text.replace(/^\s*-\s*/, ''));
          if (kv) current[kv.key] = kv.value;
          continue;
        }
        if (!current) continue;
        const kv = splitKeyValue(entry.text);
        if (kv && entry.indent > itemIndent) current[kv.key] = kv.value;
        // 更深的嵌套（ws-opts 之类）对我们没意义，忽略
      }
      if (current) addItem(current);
      i += block.length;
      continue;
    }

    const providersMatch = /^\s*proxy-providers\s*:\s*(.*)$/.exec(line);
    if (providersMatch) {
      const parentIndent = line.match(/^ */)[0].length;
      const [block] = collectBlock(i + 1, parentIndent);
      for (const entry of block) {
        const kv = splitKeyValue(entry.text);
        if (kv && kv.key === 'url' && /^https?:\/\//i.test(kv.value)) providers.push(kv.value);
      }
      i += block.length;
    }
  }

  return { proxies: [...new Set(proxies)], skipped, providers: [...new Set(providers)] };
}

/**
 * 如果整段文本是 base64（机场订阅常见），解码后返回；否则 null。
 *
 * 判定刻意保守：只接受严格 base64 字符集 + 长度为 4 的倍数 + **能原样重新编码回去**，
 * 这样 `1.2.3.4:8080` 这类普通列表不会被误判成 base64。
 */
export function decodeBase64IfAny(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 16) return null;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) return null;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;

  const buf = Buffer.from(compact, 'base64');
  if (!buf.length) return null;
  const decoded = buf.toString('utf8');
  // 必须"可打印"，且是 UTF-8 无损往返（挡住二进制/误判）
  if (!/^[\t\n\r\x20-\x7e\u00a0-\uffff]*$/.test(decoded)) return null;
  if (Buffer.from(decoded, 'utf8').toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) {
    return null;
  }
  // 解码结果得像配置/列表，否则大概率是误判
  if (!/proxies\s*:|:\d{2,5}|:\/\//.test(decoded)) return null;
  return decoded;
}

/**
 * 解析一段"拉到的配置"。
 *
 * 探测顺序：原文按 Clash 解析 → base64 解码后再按 Clash 解析 → 原文按行列表解析。
 * 返回 `{ proxies, skipped, providers, kind }`。
 */
export function parseSubscription(text) {
  const raw = String(text ?? '');
  const attempts = [];
  const clash = parseClashConfig(raw);
  attempts.push({ kind: 'clash', ...clash });
  // 只有 proxy-providers、没有 nodes 的配置也是有效结果（providers 要带出去）
  if (clash.proxies.length || clash.skipped.size || clash.providers.length) return attempts[0];

  const decoded = decodeBase64IfAny(raw);
  if (decoded) {
    const inner = parseClashConfig(decoded);
    if (inner.proxies.length || inner.skipped.size || inner.providers.length) {
      return { kind: 'clash+base64', ...inner };
    }
  }

  const list = parseProxyList(raw);
  if (list.length) return { kind: 'list', proxies: list, skipped: new Map(), providers: [] };

  if (decoded) {
    const decodedList = parseProxyList(decoded);
    if (decodedList.length) {
      return { kind: 'list+base64', proxies: decodedList, skipped: new Map(), providers: [] };
    }
  }

  return { kind: 'unknown', proxies: [], skipped: new Map(), providers: [] };
}
