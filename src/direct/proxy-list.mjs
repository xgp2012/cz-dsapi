/**
 * 代理列表的「一行一个」解析：`host:port` / `scheme://...` / 带凭据 / 带注释 / CSV。
 *
 * 单独成一个模块是为了避免 `subscription.mjs`（要解析 Clash）和 `proxy-pool.mjs`
 * （要用解析结果）互相 import。`proxy-pool.mjs` 仍然 re-export 它，老调用方不受影响。
 */

/** 一行里可能是 `host:port`、`scheme://...`、带凭据、带注释、带引号 */
export function parseProxyList(text) {
  const out = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    // 常见列表格式：`1.2.3.4:8080`、`http://1.2.3.4:8080`、`socks5://u:p@h:1080`、
    // 以及 CSV 里带逗号的情况（取第一个字段）
    line = line.replace(/^["']|["',]+$/g, '').trim();
    if (line.includes(',')) line = line.split(',')[0].trim();
    if (!line) continue;
    // 明显不是代理的行（比如 HTML 片段、表头）直接跳过，别让整批失败
    if (!/^[a-z0-9]+:\/\//i.test(line) && !/^[\w.-]+:\d{1,5}$/.test(line)) continue;
    out.push(line);
  }
  return [...new Set(out)];
}
