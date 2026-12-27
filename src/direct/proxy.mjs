import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { decodeVmessUrl, openVmessPipe } from './vmess.mjs';

/**
 * 每号独立出口：把 direct 引擎的 HTTP 请求送到指定代理。
 *
 * 为什么需要：DeepSeek 的风控是**按出口 IP + 设备 + 账号**关联的。
 * 号池里几个号如果都从同一个出口 IP 发请求，换号本身就成了最明显的特征
 * （「A 刚被限流，同一 IP 上 B 立刻发消息」）。给每个号配独立出口是唯一能
 * 真正解耦多号的措施（docs/DEVELOPMENT.md §6.7 / §16.11）。
 *
 * ## 支持的代理协议
 *
 * | 写法 | 说明 |
 * |---|---|
 * | `http://host:port` | HTTP CONNECT 代理（最常见） |
 * | `https://host:port` | 到代理这一段也走 TLS 的 CONNECT 代理 |
 * | `socks5://user:pass@host:port` | SOCKS5，**本地**解析目标域名 |
 * | `socks5h://user:pass@host:port` | SOCKS5，域名交给**代理**解析（避免 DNS 泄露） |
 * | `socks4://user@host:port` | SOCKS4（只支持 IPv4 目标，本地解析） |
 * | `socks4a://user@host:port` | SOCKS4a（域名交给代理解析） |
 * | `host:port` | 省略协议，按 http 处理（运维常见写法） |
 *
 * 六种协议最后都收敛到同一件事：**拿到一条连到目标 host:port 的裸 socket**（`openPipe`），
 * 再由调用方在它上面做 TLS。所以 `proxyFetch` / 附件上传 / 流式响应这些上层逻辑
 * 完全不感知协议差异 —— 新增协议只需要写一个握手。
 *
 * ## 为什么不用现成的 `fetch` + `undici.ProxyAgent`
 *
 * 本项目刻意只有一个运行时依赖（playwright），而 undici 的 ProxyAgent 也只支持
 * HTTP CONNECT（不支持 SOCKS）。这里用 `https.Agent#createConnection` 钩子把
 * 隧道塞进标准请求流程：请求行、请求头、流式响应、keep-alive、证书校验全部复用标准库。
 *
 * 明确的边界：不做代理链、不做 PAC、不做 TLS 中间人（证书校验保持默认）。
 */

/** 代理连接 + 握手超时：比请求超时短，避免卡在一个死代理上 */
const CONNECT_TIMEOUT_MS = 10_000;

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const SOCKS_PROTOCOLS = new Set(['socks4:', 'socks4a:', 'socks5:', 'socks5h:']);

/** SOCKS5 应答码 → 人话（排查时比数字有用得多） */
const SOCKS5_REPLY = {
  0x01: '一般性失败',
  0x02: '规则不允许',
  0x03: '网络不可达',
  0x04: '主机不可达',
  0x05: '连接被拒绝',
  0x06: 'TTL 过期',
  0x07: '不支持的命令',
  0x08: '不支持的地址类型',
};

/**
 * 解析代理地址。
 *
 * @returns {{
 *   raw: string, protocol: string, kind: 'http'|'socks4'|'socks5',
 *   host: string, port: number, auth: string|null,
 *   username: string, password: string, remoteDns: boolean, label: string
 * } | null}
 */
export function parseProxy(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;

  // VMess 分享链接不是「代理地址」，是加密的 JSON，先分流
  if (/^vmess:\/\//i.test(text)) return decodeVmessUrl(text);

  let url;
  try {
    url = new URL(text.includes('://') ? text : `http://${text}`);
  } catch {
    throw new Error(
      `代理地址无法解析：${text}（期望 scheme://host:port 或 host:port，端口 1–65535）`,
    );
  }

  const protocol = url.protocol;
  const isHttp = HTTP_PROTOCOLS.has(protocol);
  const isSocks = SOCKS_PROTOCOLS.has(protocol);
  if (!isHttp && !isSocks) {
    throw new Error(
      `不支持的代理协议 ${protocol}（支持 http / https / socks4 / socks4a / socks5 / socks5h）`,
    );
  }
  if (!url.hostname) throw new Error(`代理地址缺少主机名：${text}`);

  const defaultPort = isHttp ? (protocol === 'https:' ? 443 : 8080) : 1080;
  const port = Number(url.port || defaultPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`代理端口不合法：${text}`);
  }

  const username = url.username ? decodeURIComponent(url.username) : '';
  const password = url.password ? decodeURIComponent(url.password) : '';

  return {
    raw: text,
    protocol,
    kind: isHttp ? 'http' : protocol.startsWith('socks4') ? 'socks4' : 'socks5',
    host: url.hostname,
    port,
    // HTTP 代理用 Proxy-Authorization 头；SOCKS 用自己的握手字段
    auth: isHttp && (username || password)
      ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
      : null,
    username,
    password,
    /** socks5h / socks4a：域名交给代理解析（避免本机 DNS 泄露） */
    remoteDns: protocol === 'socks5h:' || protocol === 'socks4a:',
    /** 日志/状态里用的安全写法：不带凭据 */
    label: `${protocol}//${url.hostname}:${port}`,
  };
}

/** 状态与日志里展示代理：**绝不输出密码** */
export function maskProxy(proxy) {
  if (!proxy) return null;
  const hasCred = proxy.auth || proxy.username;
  return `${proxy.protocol}//${hasCred ? '***@' : ''}${proxy.host}:${proxy.port}`;
}

/* ------------------------------------------------------------------ *
 * 底层：带缓冲的读取器（SOCKS 握手是二进制 + 变长，且可能一次到多段）
 * ------------------------------------------------------------------ */

/**
 * 给 socket 挂一个**常驻**读取器，按需精确读 N 字节。
 *
 * 为什么不能用「每次读都挂/摘 data 监听 + 读完 unshift 回去」那种写法：
 * `unshift()` 在**流动模式**下会立刻把数据重新派发出去，而此时旧监听已经摘掉、
 * 新监听还没挂上 —— 那一段数据就被丢掉了。表现是握手偶发卡住 10s 后超时，
 * 报「代理握手超时」，但代理日志里一切正常。测试里 100% 复现，生产里是偶发。
 *
 * 常驻读取器把「多读到的字节」留在自己的缓冲区里，由调用方决定什么时候取走
 * （`release()`），不依赖流的模式切换。
 */
function createReader(socket) {
  let buf = Buffer.alloc(0);
  let waiter = null;
  let closed = false;

  const pump = () => {
    if (!waiter) return;
    if (waiter.check()) {
      const w = waiter;
      waiter = null;
      w.resolve();
    } else if (closed) {
      const w = waiter;
      waiter = null;
      w.reject(new Error('代理在握手过程中断开了连接'));
    }
  };

  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  };
  const onEnd = () => {
    closed = true;
    pump();
  };
  const onError = (err) => {
    closed = true;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(err);
    }
  };

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);

  const take = (n) => {
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };

  return {
    /** 等到缓冲区满足条件（握手各阶段的通用等待原语） */
    waitFor(check) {
      return new Promise((resolve, reject) => {
        waiter = { check, resolve, reject };
        pump();
      });
    },
    async read(n) {
      while (buf.length < n) await this.waitFor(() => buf.length >= n);
      return take(n);
    },
    /** 读到某个分隔符为止（HTTP CONNECT 的响应头） */
    async readUntil(marker, maxBytes = 16 * 1024) {
      const needle = Buffer.from(marker, 'latin1');
      for (;;) {
        const index = buf.indexOf(needle);
        if (index >= 0) return take(index + needle.length);
        if (buf.length > maxBytes) throw new Error('代理响应头过长');
        await this.waitFor(() => buf.indexOf(needle) >= 0);
      }
    },
    /** 握手完成：摘掉监听，把多读到的字节交给调用方（TLS 握手要用） */
    release() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

/**
 * 握手收尾：把多读到的字节还给 socket，交给下一层（TLS / HTTP）。
 *
 * `pause()` 是必须的 —— 在流动模式下 unshift 会立刻派发，而此时我们刚摘掉监听、
 * 下一层还没挂上，数据就丢了。先暂停，unshift 只会进缓冲区，下一层接手后再恢复。
 */
function handOver(socket, reader) {
  const rest = reader.release();
  if (!rest.length) return socket;
  socket.pause();
  socket.unshift(rest);
  return socket;
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接代理超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** https 代理：到代理这一段先做 TLS */
function connectTls(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const options = { host, port };
    // 给 IP 设 SNI 会被 Node 拒绝（RFC 6066 不允许），并打弃用警告。
    // 只有域名才需要 servername；用 IP 连代理时证书校验照样按 IP 的 SAN 走。
    if (!net.isIP(host)) options.servername = host;
    const socket = tls.connect(options);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接代理超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/* ------------------------------------------------------------------ *
 * 协议握手：都返回「已连到 target 的裸 socket」
 * ------------------------------------------------------------------ */

async function openHttpPipe(proxy, target, socket) {
  const reader = createReader(socket);
  try {
    const lines = [
      `CONNECT ${target.host}:${target.port} HTTP/1.1`,
      `Host: ${target.host}:${target.port}`,
    ];
    if (proxy.auth) lines.push(`Proxy-Authorization: ${proxy.auth}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    const head = (await reader.readUntil('\r\n\r\n')).toString('latin1');
    const status = Number(head.split(' ')[1]);
    if (status !== 200) {
      throw new Error(`代理拒绝 CONNECT（${head.split('\r\n')[0]}）`);
    }
    return handOver(socket, reader);
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function openSocks4Pipe(proxy, target, socket) {
  const reader = createReader(socket);
  try {
    let addr;
    if (proxy.remoteDns) {
      // SOCKS4a：0.0.0.1 + 用户 id + 域名（由代理解析）
      addr = Buffer.from([0, 0, 0, 1]);
    } else {
      const ip = await resolveIPv4(target.host);
      addr = Buffer.from(ip.split('.').map((n) => Number(n)));
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(target.port);
    const userId = Buffer.from(`${proxy.username || ''}\0`, 'utf8');
    const hostPart = proxy.remoteDns ? Buffer.from(`${target.host}\0`, 'utf8') : Buffer.alloc(0);

    socket.write(Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, addr, userId, hostPart]));
    const reply = await reader.read(8);
    if (reply[0] !== 0x00) throw new Error(`SOCKS4 应答版本异常（${reply[0]}）`);
    if (reply[1] !== 0x5a) {
      throw new Error(`SOCKS4 代理拒绝连接（应答码 0x${reply[1].toString(16)}）`);
    }
    return handOver(socket, reader);
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function openSocks5Pipe(proxy, target, socket) {
  const reader = createReader(socket);
  try {
    // 1) 方法协商：有凭据时提供 0x00(无认证) 与 0x02(用户名密码)
    const wantAuth = Boolean(proxy.username || proxy.password);
    const methods = wantAuth ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const chosen = await reader.read(2);
    if (chosen[0] !== 0x05) throw new Error(`SOCKS5 应答版本异常（${chosen[0]}）`);
    if (chosen[1] === 0xff) throw new Error('SOCKS5 代理不接受任何认证方式');
    if (chosen[1] === 0x02) {
      // 2) RFC 1929 用户名密码子协商
      const user = Buffer.from(proxy.username, 'utf8');
      const pass = Buffer.from(proxy.password, 'utf8');
      if (user.length > 255 || pass.length > 255) throw new Error('SOCKS5 用户名/密码过长');
      socket.write(Buffer.from([0x01, user.length, ...user, pass.length, ...pass]));
      const authReply = await reader.read(2);
      if (authReply[1] !== 0x00) throw new Error('SOCKS5 用户名/密码认证失败');
    } else if (chosen[1] !== 0x00) {
      throw new Error(`SOCKS5 代理选择了不支持的认证方式（0x${chosen[1].toString(16)}）`);
    }

    // 3) 请求：CONNECT + 地址
    let addrBuf;
    if (proxy.remoteDns) {
      const host = Buffer.from(target.host, 'utf8');
      if (host.length > 255) throw new Error('目标域名过长（SOCKS5 上限 255 字节）');
      addrBuf = Buffer.concat([Buffer.from([0x03, host.length]), host]);
    } else {
      const ip = await resolveIPv4(target.host);
      addrBuf = Buffer.concat([Buffer.from([0x01]), Buffer.from(ip.split('.').map(Number))]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(target.port);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    // 4) 应答：VER REP RSV ATYP [ADDR] PORT
    const head = await reader.read(4);
    if (head[0] !== 0x05) throw new Error(`SOCKS5 应答版本异常（${head[0]}）`);
    if (head[1] !== 0x00) {
      throw new Error(`SOCKS5 代理拒绝连接：${SOCKS5_REPLY[head[1]] ?? `应答码 ${head[1]}`}`);
    }
    const atyp = head[3];
    if (atyp === 0x01) await reader.read(4 + 2);
    else if (atyp === 0x04) await reader.read(16 + 2);
    else if (atyp === 0x03) {
      const len = await reader.read(1);
      await reader.read(len[0] + 2);
    } else {
      throw new Error(`SOCKS5 应答里出现未知地址类型（${atyp}）`);
    }
    return handOver(socket, reader);
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function resolveIPv4(host) {
  if (net.isIPv4(host)) return host;
  const list = await dns.lookup(host, { family: 4, all: true });
  const first = list?.[0]?.address;
  if (!first) throw new Error(`解析不出 IPv4 地址：${host}`);
  return first;
}

/**
 * 打开一条「连到 target」的裸 socket（已完成协议握手，未做 TLS）。
 *
 * 这是六种协议的唯一分叉点：新增协议只要在这里加一个分支。
 */
export async function openPipe(proxy, target, timeoutMs = CONNECT_TIMEOUT_MS) {
  // VMess 是隧道不是 CONNECT：连节点、握手、分帧全在它自己那一层
  if (proxy.kind === 'vmess') return openVmessPipe(proxy, target, timeoutMs);

  // 先连代理本身（https 代理在这一层就做 TLS），再按协议握手。
  // 整个握手共用一个超时：读写是异步的，没有全局兜底就可能永远挂着。
  let socket;
  try {
    socket =
      proxy.kind === 'http' && proxy.protocol === 'https:'
        ? await connectTls(proxy.host, proxy.port, timeoutMs)
        : await connectTcp(proxy.host, proxy.port, timeoutMs);
  } catch (err) {
    // 连接阶段也要套上统一前缀：否则上层只能看到裸的 ECONNREFUSED，
    // 用户看不出是"代理挂了"还是"上游挂了"。
    throw new Error(`代理 ${proxy.label} 不可用：${err.message}`);
  }

  const timer = setTimeout(() => {
    // destroy(err) 会让握手期间挂起的读取以这个错误结束，不会泄漏 socket
    socket.destroy(new Error(`代理握手超时（${timeoutMs}ms）`));
  }, timeoutMs);
  timer.unref?.();

  try {
    if (proxy.kind === 'http') return await openHttpPipe(proxy, target, socket);
    if (proxy.kind === 'socks4') return await openSocks4Pipe(proxy, target, socket);
    return await openSocks5Pipe(proxy, target, socket);
  } catch (err) {
    socket.destroy();
    throw new Error(`代理 ${proxy.label} 不可用：${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 隧道 agent：把 openPipe 挂到 https.Agent 上
 * ------------------------------------------------------------------ */

class TunnelAgent extends https.Agent {
  constructor(proxy, target) {
    super({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2 });
    this.proxy = proxy;
    /**
     * 目标必须在这里归一化成 {host, port}。
     *
     * `new URL('https://host/path').port` 是**空串**（443 是默认端口，URL 不填），
     * 直接拼 CONNECT 会得到 `CONNECT host: HTTP/1.1` —— 畸形请求，
     * 代理多半直接断连，而错误信息只会说"代理不可用"，极难定位。
     */
    this.target = {
      host: target.hostname,
      port: Number(target.port || (target.protocol === 'https:' ? 443 : 80)),
    };
  }

  createConnection(options, callback) {
    const { proxy, target } = this;
    openPipe(proxy, target)
      .then((socket) => {
        // 在隧道上做 TLS（证书按目标主机名校验，不提供关闭开关）。
        // 这里也要有超时：代理可能「接受了 CONNECT 却什么都不转发」，
        // 那种情况下没有兜底会一直挂到 240s 的请求超时。
        const secured = tls.connect({ socket, servername: target.host });
        const timer = setTimeout(() => {
          secured.destroy();
          callback(new Error(`代理 ${proxy.label} 不可用：TLS 握手超时（${CONNECT_TIMEOUT_MS}ms）`));
        }, CONNECT_TIMEOUT_MS);
        timer.unref?.();
        secured.once('error', (err) => {
          clearTimeout(timer);
          socket.destroy();
          callback(new Error(`代理 ${proxy.label} 不可用：TLS 握手失败（${err.message}）`));
        });
        secured.once('secureConnect', () => {
          clearTimeout(timer);
          callback(null, secured);
        });
      })
      .catch((err) => callback(err));
  }
}

/** 每个「代理 + 目标」一个 agent（同账号复用隧道，不同账号互不共享） */
const agents = new Map();

function agentFor(proxy, target) {
  const host = target.hostname;
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const key = `${proxy.protocol}//${proxy.username}:${proxy.password}@${proxy.host}:${proxy.port}|${host}:${port}`;
  let agent = agents.get(key);
  if (!agent) {
    agent = new TunnelAgent(proxy, target);
    agents.set(key, agent);
  }
  return agent;
}

/** 关闭所有隧道（进程退出 / 引擎关闭时调用，避免留下半开的 socket） */
export function destroyProxyAgents() {
  for (const agent of agents.values()) {
    try {
      agent.destroy();
    } catch {
      /* 关不掉就算了，进程要退出了 */
    }
  }
  agents.clear();
}

/** 仅供测试：当前缓存了几个隧道 agent */
export function proxyAgentCount() {
  return agents.size;
}

/**
 * 探活一个代理：走完整的 openPipe + TLS 握手，但**不发任何 HTTP 请求**。
 *
 * 为什么不发请求：探活会跑在后台定时任务里，用 DeepSeek 的接口探活等于自己制造
 * 消息流量（和 §6.6 的账号探活同一个理由）。能连上并完成 TLS 握手，就说明
 * 「这个代理能到达目标」，足以决定要不要把它分给账号。
 */
/**
 * 探活一个代理：走完整的 openPipe（+ https 目标的 TLS 握手），但**不发 HTTP 请求**。
 *
 * 为什么不发请求：探活会跑在后台定时任务里，用 DeepSeek 的接口探活等于自己制造
 * 消息流量（和 §6.6 的账号探活同一个理由）。能连上并完成 TLS 握手，就说明
 * 「这个代理能到达目标」，足以决定要不要把它分给账号。
 *
 * `secure` 由目标 URL 的协议决定：**http 目标不做 TLS**（否则本地镜像 / 自建反代
 * 永远探活失败，池子会把所有代理判死）。https 目标仍然完整握手。
 */
export async function probeProxy(proxy, target, timeoutMs = CONNECT_TIMEOUT_MS) {
  const startedAt = Date.now();
  let socket;
  try {
    socket = await openPipe(proxy, target, timeoutMs);
    if (target.secure === false) {
      // 明文目标：能建起隧道就说明代理可用
      socket.destroy();
      return { ok: true, ms: Date.now() - startedAt };
    }
    await new Promise((resolve, reject) => {
      const secured = tls.connect({ socket, servername: target.host });
      const timer = setTimeout(() => {
        secured.destroy();
        reject(new Error(`TLS 握手超时（${timeoutMs}ms）`));
      }, timeoutMs);
      secured.once('secureConnect', () => {
        clearTimeout(timer);
        secured.end();
        resolve();
      });
      secured.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return { ok: true, ms: Date.now() - startedAt };
  } catch (err) {
    socket?.destroy?.();
    return { ok: false, ms: Date.now() - startedAt, error: err.message };
  }
}

/**
 * 通过代理发一个请求，返回与 `fetch` 对齐的最小对象。
 *
 * 只实现 direct 引擎实际用到的能力：`ok` / `status` / `headers.get()` /
 * `body`（async iterable）/ `text()` / `json()`。
 */
export async function proxyFetch(proxy, url, init = {}) {
  const target = new URL(url);
  const { body, contentType } = await serializeBody(init.body);
  const headers = { ...(init.headers || {}) };
  if (contentType && !hasHeader(headers, 'content-type')) headers['content-type'] = contentType;
  if (body) headers['content-length'] = String(body.length);

  if (target.protocol === 'http:') return proxyFetchPlain(proxy, target, headers, body, init);
  if (target.protocol !== 'https:') {
    throw new Error(`代理出口不支持这种目标协议：${target.protocol}`);
  }

  const agent = agentFor(proxy, target);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: target.hostname,
        port: Number(target.port || 443),
        path: `${target.pathname}${target.search}`,
        method: init.method || 'GET',
        headers,
        agent,
        signal: init.signal,
      },
      (res) => resolve(adaptResponse(res)),
    );

    req.on('error', (err) => {
      if (init.signal?.aborted) {
        reject(Object.assign(new Error('客户端已断开'), { name: 'AbortError', code: 'client_closed' }));
        return;
      }
      reject(withProxyContext(proxy, err));
    });

    if (body) req.write(body);
    req.end();
  });
}

/**
 * 明文 http 目标：按标准 HTTP 代理语义，把**绝对 URI** 作为请求行发给代理。
 *
 * 只有 HTTP 系代理能这么干（SOCKS 不区分协议，一律走隧道），所以 SOCKS 配明文目标
 * 会走 `openPipe` + 裸 HTTP。这里保留这条分支是为了「本地镜像 / 自建反代」和可测性。
 */
function proxyFetchPlain(proxy, target, headers, body, init) {
  if (proxy.kind !== 'http') return proxyFetchPlainOverTunnel(proxy, target, headers, body, init);

  const transport = proxy.protocol === 'https:' ? https : http;
  const outgoing = { ...headers, host: target.host };

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        host: proxy.host,
        port: proxy.port,
        method: init.method || 'GET',
        path: target.href,
        headers: outgoing,
        signal: init.signal,
      },
      (res) => resolve(adaptResponse(res)),
    );

    req.on('error', (err) => {
      if (init.signal?.aborted) {
        reject(Object.assign(new Error('客户端已断开'), { name: 'AbortError', code: 'client_closed' }));
        return;
      }
      reject(withProxyContext(proxy, err));
    });

    if (body) req.write(body);
    req.end();
  });
}

/** SOCKS 配明文目标：先建隧道，再让标准库在裸 socket 上说 HTTP/1.1 */
function proxyFetchPlainOverTunnel(proxy, target, headers, body, init) {
  const host = target.hostname;
  const port = Number(target.port || 80);
  return new Promise((resolve, reject) => {
    openPipe(proxy, { host, port })
      .then((socket) => {
        const req = http.request({
          host,
          port,
          path: `${target.pathname}${target.search}`,
          method: init.method || 'GET',
          headers,
          // agent: false 让 Node 为这次请求单独建 agent，从而走我们给的 createConnection
          agent: false,
          createConnection: () => socket,
        });
        req.on('response', (res) => resolve(adaptResponse(res)));
        req.on('error', (err) =>
          reject(withProxyContext(proxy, err)),
        );
        if (body) req.write(body);
        req.end();
      })
      .catch(reject);
  });
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * 给代理相关的错误加统一前缀，但**不重复包装**。
 *
 * `openPipe` 抛出的错误已经是「代理 X 不可用：…」了；再套一层会变成
 * 「经代理 X 请求失败：代理 X 不可用：…」，日志里又长又难读，
 * 而且用户第一眼看到的是"请求失败"，会误以为是上游的问题。
 */
function withProxyContext(proxy, err) {
  const message = String(err?.message || err);
  if (message.startsWith('代理 ') || message.startsWith('经代理 ')) {
    return err instanceof Error ? err : new Error(message);
  }
  return new Error(`经代理 ${proxy.label} 请求失败：${message}`);
}

function adaptResponse(res) {
  const headerMap = res.headers;
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage,
    headers: {
      get(name) {
        const value = headerMap[String(name).toLowerCase()];
        return Array.isArray(value) ? value.join(', ') : value ?? null;
      },
      has(name) {
        return String(name).toLowerCase() in headerMap;
      },
      raw: headerMap,
    },
    /** IncomingMessage 本身就是 async iterable，SSE 路径直接 for await */
    body: res,
    async text() {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    },
    async json() {
      return JSON.parse(await this.text());
    },
  };
}

/**
 * 把请求体序列化成可写出的 Buffer。
 *
 * `FormData` 必须自己序列化：`fetch` 会替我们做 multipart 编码，
 * 而 `http.request` 不会。附件上传依赖这一条（见 client.mjs 的 #uploadFile）。
 */
export async function serializeBody(body) {
  if (body === undefined || body === null) return { body: null, contentType: null };
  if (typeof body === 'string') return { body: Buffer.from(body, 'utf8'), contentType: null };
  if (Buffer.isBuffer(body)) return { body, contentType: null };
  if (body instanceof Uint8Array) return { body: Buffer.from(body), contentType: null };

  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const boundary = `----czdsapi${crypto.randomBytes(8).toString('hex')}`;
    const parts = [];
    for (const [name, value] of body.entries()) {
      if (typeof value === 'string') {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
            'utf8',
          ),
        );
        continue;
      }
      const filename = value.name || 'blob';
      const type = value.type || 'application/octet-stream';
      const bytes = Buffer.from(await value.arrayBuffer());
      parts.push(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\n` +
            `Content-Type: ${type}\r\n\r\n`,
          'utf8',
        ),
        bytes,
        Buffer.from('\r\n', 'utf8'),
      );
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
  }

  throw new Error(`代理出口不支持这种请求体：${Object.prototype.toString.call(body)}`);
}
