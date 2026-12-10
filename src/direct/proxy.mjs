import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

/**
 * 每号独立出口：把 direct 引擎的 HTTP 请求送到指定代理。
 *
 * 为什么需要：DeepSeek 的风控是**按出口 IP + 设备 + 账号**关联的。
 * 号池里几个号如果都从同一个出口 IP 发请求，换号本身就成了最明显的特征
 * （「A 刚被限流，同一 IP 上 B 立刻发消息」）。给每个号配独立出口是唯一能
 * 真正解耦多号的措施（docs/DEVELOPMENT.md §16.11）。
 *
 * 为什么不用现成的 `fetch` + `undici.ProxyAgent`：本项目刻意只有一个运行时依赖
 * （playwright）。这里的实现只做「HTTPS over HTTP(S) CONNECT 隧道」这一件事，
 * 用 `node:http` 的 agent 钩子把隧道塞进标准请求流程，行为与 `fetch` 对齐：
 *
 *   - 返回对象有 `ok` / `status` / `headers.get()` / `body`（async iterable）/ `text()`；
 *   - 支持 `AbortSignal`（客户端断开时连隧道一起拆掉）；
 *   - 支持 `FormData`（附件上传），自己序列化成 multipart —— 因为
 *     `fetch` 之外的传输层不会替我们做这件事。
 *
 * 明确的边界：**只支持 HTTP/HTTPS 代理**（CONNECT 隧道）。SOCKS5 需要另一套握手，
 * 这里直接报错而不是假装支持；也不做代理链、不做 PAC。
 */

/** 代理连接（TCP + CONNECT 握手）超时：比请求超时短，避免卡在一个死代理上 */
const CONNECT_TIMEOUT_MS = 10_000;

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 解析代理地址。
 *
 * 接受 `http://host:port`、`https://user:pass@host:port`，也接受省略协议的
 * `host:port`（按 http 处理，运维常见写法）。
 *
 * @returns {{ raw: string, protocol: string, host: string, port: number, auth: string|null, label: string } | null}
 */
export function parseProxy(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;

  let url;
  try {
    url = new URL(text.includes('://') ? text : `http://${text}`);
  } catch {
    throw new Error(
      `代理地址无法解析：${text}（期望 http://host:port 或 host:port，端口 1–65535）`,
    );
  }
  if (!SUPPORTED_PROTOCOLS.has(url.protocol)) {
    throw new Error(`不支持的代理协议 ${url.protocol}（只支持 http / https 代理，不支持 SOCKS）`);
  }
  if (!url.hostname) throw new Error(`代理地址缺少主机名：${text}`);

  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 8080));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`代理端口不合法：${text}`);
  }

  const auth =
    url.username || url.password
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
        ).toString('base64')}`
      : null;

  return {
    raw: text,
    protocol: url.protocol,
    host: url.hostname,
    port,
    auth,
    /** 日志/状态里用的安全写法：不带凭据 */
    label: `${url.protocol}//${url.hostname}:${port}`,
  };
}

/** 状态与日志里展示代理：**绝不输出密码** */
export function maskProxy(proxy) {
  if (!proxy) return null;
  return `${proxy.protocol}//${proxy.auth ? '***@' : ''}${proxy.host}:${proxy.port}`;
}

/**
 * 隧道 agent：`https.Agent` 的 `createConnection` 被换成了
 * 「连代理 → CONNECT host:port → 在隧道上做 TLS」。
 *
 * 每个代理一个 agent（`keepAlive`），这样同一账号的后续请求能复用隧道 ——
 * 否则每次请求都要重付一次 TCP + CONNECT + TLS 握手，跨机房代理上是 100ms 级。
 * **不同账号之间不能共享 agent**：那会把两个出口混在一起，等于没做隔离。
 */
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
    const proxyTls = proxy.protocol === 'https:';

    // 1) 连到代理本身（https 代理要先生一层 TLS）
    const socket = proxyTls
      ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
      : net.connect({ host: proxy.host, port: proxy.port });

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      callback(new Error(`代理 ${proxy.label} 不可用：${err?.message || err}`));
    };

    socket.setTimeout(CONNECT_TIMEOUT_MS, () => fail(new Error(`连接代理超时（${CONNECT_TIMEOUT_MS}ms）`)));
    socket.once('error', fail);

    const onConnected = () => {
      // 2) 发 CONNECT，等 200
      const lines = [
        `CONNECT ${target.host}:${target.port} HTTP/1.1`,
        `Host: ${target.host}:${target.port}`,
      ];
      if (proxy.auth) lines.push(`Proxy-Authorization: ${proxy.auth}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);

      let buffered = Buffer.alloc(0);
      const onData = (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf('\r\n\r\n');
        if (end < 0) {
          // 代理回了个超长响应头：别无限吃内存
          if (buffered.length > 16 * 1024) fail(new Error('代理响应头过长'));
          return;
        }
        socket.off('data', onData);
        socket.setTimeout(0);

        const head = buffered.subarray(0, end).toString('latin1');
        const status = Number(head.split(' ')[1]);
        if (status !== 200) {
          fail(new Error(`代理拒绝 CONNECT（${head.split('\r\n')[0]}）`));
          return;
        }

        // CONNECT 响应之后可能已经粘了 TLS 握手的字节，必须塞回 socket
        const rest = buffered.subarray(end + 4);
        if (rest.length) socket.unshift(rest);

        // 3) 在隧道上做 TLS（证书按目标主机名校验）
        const secured = tls.connect({ socket, servername: target.host });
        secured.once('error', fail);
        secured.once('secureConnect', () => {
          if (settled) return;
          settled = true;
          socket.off('error', fail);
          socket.setTimeout(0);
          callback(null, secured);
        });
      };
      socket.on('data', onData);
    };

    if (proxyTls) socket.once('secureConnect', onConnected);
    else socket.once('connect', onConnected);
  }
}

/** 每个「代理 + 目标」一个 agent（同账号复用隧道，不同账号互不共享） */
const agents = new Map();

function agentFor(proxy, target) {
  const host = target.hostname;
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const key = `${proxy.protocol}//${proxy.auth ?? ''}@${proxy.host}:${proxy.port}|${host}:${port}`;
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

/**
 * 通过代理发一个请求，返回与 `fetch` 对齐的最小对象。
 *
 * 只实现 direct 引擎实际用到的能力：`ok` / `status` / `headers.get()` /
 * `body`（async iterable）/ `text()` / `json()`。刻意不实现 redirect、
 * credentials 等 —— 用不到，实现了也没人测。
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
      reject(new Error(`经代理 ${proxy.label} 请求失败：${err.message}`));
    });

    if (body) req.write(body);
    req.end();
  });
}

/**
 * 明文 http 目标：按标准 HTTP 代理语义，把**绝对 URI** 作为请求行发给代理。
 *
 * 不建隧道（不需要 CONNECT），因此这条路径没有 TLS 那一层，
 * 也可以在没有证书的环境里被完整测试（见 test/proxy.test.mjs）。
 * 生产上 DEEPSEEK_BASE_URL 是 https，走的是上面的隧道分支；
 * 这条分支存在的意义是「本地镜像 / 自建反代」以及可测性。
 */
function proxyFetchPlain(proxy, target, headers, body, init) {
  const transport = proxy.protocol === 'https:' ? https : http;
  const outgoing = { ...headers, host: target.host };

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        host: proxy.host,
        port: proxy.port,
        method: init.method || 'GET',
        // 绝对 URI：HTTP 代理靠这个知道该转发到哪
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
      reject(new Error(`经代理 ${proxy.label} 请求失败：${err.message}`));
    });

    if (body) req.write(body);
    req.end();
  });
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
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

/** 仅供测试：当前缓存了几个隧道 agent */
export function proxyAgentCount() {
  return agents.size;
}
