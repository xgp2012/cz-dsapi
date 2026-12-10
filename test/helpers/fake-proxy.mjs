import net from 'node:net';

/**
 * 假的 SOCKS / HTTP 代理，用来验证「握手字节」而不只是「能不能连上」。
 *
 * 为什么不用真实代理：测试必须自包含（§14.1）。而且这里的重点恰恰是**协议细节** ——
 * 版本号、方法协商、认证子协商、地址类型、应答码，任何一处写错都只在真实代理上暴露，
 * 报错还只有一句"代理不可用"。
 */

/**
 * 每个连接一个常驻读取器。
 *
 * 不能用「读一次挂一个 data 监听、读完 unshift 回去」那种写法：`unshift()` 在流动
 * 模式下会立刻重新派发，而此时旧监听已摘、新监听未挂 —— 字节就丢了。
 * 表现是握手卡住直到超时（这正是第一版测试 100% 复现的那个 bug）。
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
      w.reject(new Error('closed'));
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });
  socket.on('end', () => {
    closed = true;
    pump();
  });
  socket.on('error', () => {
    closed = true;
    pump();
  });

  const take = (n) => {
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };

  return {
    async read(n) {
      while (buf.length < n) await new Promise((resolve, reject) => {
        waiter = { check: () => buf.length >= n, resolve, reject };
        pump();
      });
      return take(n);
    },
    async readCString() {
      for (;;) {
        const end = buf.indexOf(0);
        if (end >= 0) return take(end + 1).subarray(0, end).toString('latin1');
        await new Promise((resolve, reject) => {
          waiter = { check: () => buf.indexOf(0) >= 0, resolve, reject };
          pump();
        });
      }
    },
  };
}

/** 把两条 socket 对接（模拟"隧道建好了"） */
function pipe(a, b) {
  a.pipe(b);
  b.pipe(a);
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
}

/**
 * 假 SOCKS5 服务端。
 *
 * @param {{ username?: string, password?: string, reply?: number }} [options]
 *   reply 非 0 时直接返回该应答码（用于测错误映射）
 */
export async function startSocks5({ username, password, reply = 0 } = {}) {
  const seen = { connections: 0, methods: null, auth: null, target: null };
  const server = net.createServer(async (socket) => {
    seen.connections += 1;
    try {
      const reader = createReader(socket);
      const head = await reader.read(2);
      const methods = await reader.read(head[1]);
      seen.methods = [...methods];

      if (username !== undefined) {
        if (!methods.includes(0x02)) {
          socket.end(Buffer.from([0x05, 0xff]));
          return;
        }
        socket.write(Buffer.from([0x05, 0x02]));
        const ver = await reader.read(1);
        const ulen = await reader.read(1);
        const uname = await reader.read(ulen[0]);
        const plen = await reader.read(1);
        const passwd = await reader.read(plen[0]);
        seen.auth = { ver: ver[0], user: uname.toString(), pass: passwd.toString() };
        const okAuth = uname.toString() === username && passwd.toString() === password;
        socket.write(Buffer.from([0x01, okAuth ? 0x00 : 0x01]));
        if (!okAuth) return socket.destroy();
      } else {
        socket.write(Buffer.from([0x05, 0x00]));
      }

      const req = await reader.read(4);
      const atyp = req[3];
      let host;
      if (atyp === 0x01) {
        const ip = await reader.read(4);
        host = [...ip].join('.');
      } else if (atyp === 0x03) {
        const len = await reader.read(1);
        host = (await reader.read(len[0])).toString();
      } else {
        const ip = await reader.read(16);
        host = ip.toString('hex');
      }
      const portBuf = await reader.read(2);
      seen.target = { host, port: portBuf.readUInt16BE(0), atyp };

      if (reply !== 0) {
        socket.write(Buffer.from([0x05, reply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        return socket.destroy();
      }

      const upstream = net.connect({ host, port: seen.target.port });
      await new Promise((resolve, reject) => {
        upstream.once('connect', resolve);
        upstream.once('error', reject);
      });
      socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      pipe(socket, upstream);
    } catch {
      socket.destroy();
    }
  });

  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { port, seen, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/**
 * 假 SOCKS4 / 4a 服务端。
 *
 * SOCKS4 请求：VER(0x04) CMD(0x01) PORT(2) IP(4) USERID\0
 * SOCKS4a 额外在 USERID 之后跟 HOSTNAME\0（IP 固定 0.0.0.1）
 */
export async function startSocks4({ reply = 0x5a } = {}) {
  const seen = { connections: 0, version: null, command: null, ip: null, user: null, hostname: null, port: null };
  const server = net.createServer(async (socket) => {
    seen.connections += 1;
    try {
      const reader = createReader(socket);
      const head = await reader.read(2);
      seen.version = head[0];
      seen.command = head[1];
      const portBuf = await reader.read(2);
      seen.port = portBuf.readUInt16BE(0);
      const ip = await reader.read(4);
      seen.ip = [...ip].join('.');
      seen.user = await reader.readCString();
      if (seen.ip === '0.0.0.1') seen.hostname = await reader.readCString();

      if (reply !== 0x5a) {
        socket.end(Buffer.from([0x00, reply, 0, 0, 0, 0, 0, 0]));
        return;
      }

      const target = seen.hostname ?? seen.ip;
      const upstream = net.connect({ host: target, port: seen.port });
      await new Promise((resolve, reject) => {
        upstream.once('connect', resolve);
        upstream.once('error', reject);
      });
      socket.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
      pipe(socket, upstream);
    } catch {
      socket.destroy();
    }
  });

  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { port, seen, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/** 假 HTTP CONNECT 代理：只记录 CONNECT 请求行与认证头，回完状态就断开 */
export async function startHttpConnect({ status = 200 } = {}) {
  const seen = { connections: 0, method: null, url: null, auth: null };
  const server = net.createServer((socket) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onData);
      const lines = buf.slice(0, end).split('\r\n');
      const [method, url] = lines[0].split(' ');
      seen.method = method;
      seen.url = url;
      seen.auth = lines.find((l) => /^proxy-authorization:/i.test(l))?.split(': ')[1] ?? null;
      socket.write(`HTTP/1.1 ${status} Connection Established\r\n\r\n`);
      // 立刻断开：模拟「代理接受了 CONNECT 但不转发」。
      // 否则客户端会在隧道上等 TLS 握手直到超时，测试被挂住。
      socket.end();
    };
    socket.on('data', onData);
  });

  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { port, seen, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/**
 * **真的会转发**的 HTTP CONNECT 代理。
 *
 * 与上面的 `startHttpConnect` 的区别：那个只验证"握手长什么样"，回完 200 就断开；
 * 这个会把隧道真正建起来（连目标 + pipe），用于 `scripts/verify-proxy.mjs` 的
 * 端到端验证（TLS 腿必须真的能走通）。
 */
export async function startHttpConnectTunnel() {
  const seen = { connections: 0, method: null, url: null, auth: null };
  const server = net.createServer((socket) => {
    seen.connections += 1;
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onData);
      const lines = buf.slice(0, end).split('\r\n');
      const [method, url] = lines[0].split(' ');
      seen.method = method;
      seen.url = url;
      seen.auth = lines.find((l) => /^proxy-authorization:/i.test(l))?.split(': ')[1] ?? null;

      if (method !== 'CONNECT') {
        socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
        return;
      }
      const [host, portText] = url.split(':');
      const upstream = net.connect({ host, port: Number(portText || 443) });
      upstream.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        pipe(socket, upstream);
      });
      upstream.once('error', () => {
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      });
    };
    socket.on('data', onData);
  });

  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { port, seen, close: () => { server.closeAllConnections?.(); server.close(); } };
}
