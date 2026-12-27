/**
 * VMess 出口（AEAD）。
 *
 * ## 为什么它不在 proxy.mjs 的协议表里
 *
 * 其它协议都是「对代理说一句 CONNECT/SOCKS 握手，然后拿到一条裸 TCP」；
 * VMess 是**端到端加密隧道** —— 握手之后每个字节都要过 AEAD 分帧，
 * 而且要自己实现 WS/TLS 传输。所以它单独一个模块，只对外暴露
 * 「给我一条连到 target 的双工流」这一个能力，正好对上 `openPipe` 的约定。
 *
 * ## 支持的子集（刻意收窄）
 *
 * | 维度 | 支持 | 不支持（明确报错，不静默降级） |
 * |---|---|---|
 * | 加密 | `auto` / `aes-128-gcm`、`chacha20-poly1305`、`none` | `legacy`（alterId>0 的 AES-CFB 老协议） |
 * | 传输 | `tcp`、`ws`（都可叠加 TLS） | `grpc`、`h2`、`quic`、`kcp` |
 * | 命令 | TCP | UDP / Mux |
 *
 * 覆盖面是刻意的：现代 Clash 订阅里的 vmess 节点几乎都是 AEAD + tcp/ws，
 * legacy 和 grpc 属于长尾。不支持时**直接报清楚的错**，比连上去然后莫名超时好。
 *
 * ## 协议参数的来源
 *
 * 全部来自 v2ray-core 的参考实现（`proxy/vmess/aead`、`proxy/vmess/encoding`），
 * 不是凭记忆写的：KDF 的嵌套 HMAC 构造、authID 的 AES-ECB+crc32、头部的两段 GCM、
 * 响应头的两段 GCM、body 的 2 字节长度前缀 + 每块一个递增 nonce。
 * KDF 还用官方测试向量校验（见 test/vmess.test.mjs）。
 */

import crypto from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

/** KDF 的盐（v2ray-core `proxy/vmess/aead/consts.go`） */
const SALT = {
  authId: 'AES Auth ID Encryption',
  respLenKey: 'AEAD Resp Header Len Key',
  respLenIv: 'AEAD Resp Header Len IV',
  respPayloadKey: 'AEAD Resp Header Key',
  respPayloadIv: 'AEAD Resp Header IV',
  kdf: 'VMess AEAD KDF',
  headerKey: 'VMess Header AEAD Key',
  headerIv: 'VMess Header AEAD Nonce',
  headerLenKey: 'VMess Header AEAD Key_Length',
  headerLenIv: 'VMess Header AEAD Nonce_Length',
};

/** 协议里的固定值 */
const VERSION = 0x01;
const CMD_TCP = 0x01;
const OPT_CHUNK_STREAM = 0x01;
const SECURITY = { aes128gcm: 3, chacha20: 4, none: 5 };
/** 单个 body 块的最大明文长度（长度字段是 uint16） */
const MAX_CHUNK = 16 * 1024;

/* ------------------------------------------------------------------ *
 * KDF：嵌套 HMAC
 * ------------------------------------------------------------------ */

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

/**
 * 「哈希对象」两种形态：
 *   - `null` → 裸 SHA-256
 *   - `{ key, parent }` → 以 key 为键、以 parent 为哈希函数的 HMAC
 *
 * 注意 Go 那边的写法 `hmac.New(h.parent.Create, h.value)`：**键是路径字符串**，
 * 而哈希函数是上一层 HMAC。最内层 `hmac.New(sha256.New, "VMess AEAD KDF")`
 * 是「以盐为键的 HMAC」，不是裸 sha256 —— 这一层算错，后面全错。
 */
function digest(hashNode, data) {
  if (!hashNode) return sha256(data);
  return hmac(hashNode.parent, hashNode.key, data);
}

function hmac(hashNode, key, msg) {
  const BLOCK = 64;
  let k = Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'utf8');
  if (k.length > BLOCK) k = digest(hashNode, k);
  const kp = Buffer.alloc(BLOCK);
  k.copy(kp);
  const ipad = Buffer.alloc(BLOCK);
  const opad = Buffer.alloc(BLOCK);
  for (let i = 0; i < BLOCK; i += 1) {
    ipad[i] = kp[i] ^ 0x36;
    opad[i] = kp[i] ^ 0x5c;
  }
  return digest(hashNode, Buffer.concat([opad, digest(hashNode, Buffer.concat([ipad, msg]))]));
}

/** KDF(key, ...paths) —— 返回 32 字节 */
export function kdf(key, ...paths) {
  let node = { key: Buffer.from(SALT.kdf, 'utf8'), parent: null };
  for (const p of paths) {
    node = { key: Buffer.isBuffer(p) ? p : Buffer.from(String(p), 'utf8'), parent: node };
  }
  return digest(node, Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'utf8'));
}

/** KDF16：取前 16 字节（AES-128 的键） */
export function kdf16(key, ...paths) {
  return kdf(key, ...paths).subarray(0, 16);
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** CRC32（IEEE）—— 自己算，不吃 Node 版本差异 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function aesEcbEncryptBlock(key, block) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

/** GCM 封装：Node 的 tag 是分开的，Go 的 Seal 把 tag 拼在密文后面 */
function gcmSeal(key, iv, plain, aad) {
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
  if (aad?.length) cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function gcmOpen(key, iv, sealed, aad) {
  const tag = sealed.subarray(sealed.length - 16);
  const body = sealed.subarray(0, sealed.length - 16);
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, iv);
  if (aad?.length) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** chacha20-poly1305 的 32 字节键：md5(seed) || md5(md5(seed)[:16]) */
function chachaKey(seed) {
  const a = crypto.createHash('md5').update(seed).digest();
  const b = crypto.createHash('md5').update(a).digest();
  return Buffer.concat([a, b]);
}

function sealChunk(security, key, nonce, plain) {
  if (security === SECURITY.none) return plain;
  if (security === SECURITY.chacha20) {
    const cipher = crypto.createCipheriv('chacha20-poly1305', chachaKey(key), nonce, { authTagLength: 16 });
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  }
  return gcmSeal(key, nonce, plain, null);
}

function openChunk(security, key, nonce, sealed) {
  if (security === SECURITY.none) return sealed;
  if (security === SECURITY.chacha20) {
    const decipher = crypto.createDecipheriv('chacha20-poly1305', chachaKey(key), nonce, { authTagLength: 16 });
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  }
  return gcmOpen(key, nonce, sealed, null);
}

/** 每块一个 nonce：把计数器写进 IV 的前两个字节（大端），从 0 开始 */
function nonceGenerator(iv, size = 12) {
  const buf = Buffer.from(iv.subarray(0, size));
  let count = 0;
  return () => {
    buf.writeUInt16BE(count, 0);
    count = (count + 1) & 0xffff;
    return buf;
  };
}

/** uuid → cmdKey：md5(uuid 字节 || 固定后缀)（v2ray-core common/protocol/id.go） */
export function cmdKeyOf(uuid) {
  const hex = String(uuid).replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`VMess 的 id 不是合法 UUID：${uuid}`);
  const bytes = Buffer.from(hex, 'hex');
  return crypto
    .createHash('md5')
    .update(bytes)
    .update('c48619fe-8f02-49e0-b9e9-edf763e17e21')
    .digest();
}

/* ------------------------------------------------------------------ *
 * 报文构造 / 解析
 * ------------------------------------------------------------------ */

/** authID：AES-128-ECB([时间(8)][随机(4)][crc32(前12)(4)]) */
export function createAuthId(cmdKey, timeSec) {
  const buf = Buffer.alloc(16);
  buf.writeBigInt64BE(BigInt(timeSec), 0);
  crypto.randomBytes(4).copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(0, 12)), 12);
  return aesEcbEncryptBlock(kdf16(cmdKey, SALT.authId), buf);
}

/** 把请求头明文封成 AEAD 头（authID + 长度密文 + 8 字节 nonce + 负载密文） */
export function sealHeader(cmdKey, payload) {
  const authId = createAuthId(cmdKey, Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(8);
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(payload.length, 0);

  const lenSealed = gcmSeal(
    kdf16(cmdKey, SALT.headerLenKey, authId, nonce),
    kdf(cmdKey, SALT.headerLenIv, authId, nonce).subarray(0, 12),
    lenBuf,
    authId,
  );
  const payloadSealed = gcmSeal(
    kdf16(cmdKey, SALT.headerKey, authId, nonce),
    kdf(cmdKey, SALT.headerIv, authId, nonce).subarray(0, 12),
    payload,
    authId,
  );
  return Buffer.concat([authId, lenSealed, nonce, payloadSealed]);
}

/** 地址编码：1=IPv4，2=域名，3=IPv6 */
export function encodeAddress(host, port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  if (net.isIPv4(host)) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number)), portBuf]);
  }
  if (net.isIPv6(host)) {
    const expanded = host.replace(/^\[|\]$/g, '');
    const groups = expandIPv6(expanded);
    const bytes = Buffer.alloc(16);
    groups.forEach((g, i) => bytes.writeUInt16BE(g, i * 2));
    return Buffer.concat([Buffer.from([0x03]), bytes, portBuf]);
  }
  const name = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x02, name.length]), name, portBuf]);
}

function expandIPv6(host) {
  const [head, tail] = host.split('::');
  const left = head ? head.split(':').filter(Boolean) : [];
  const right = tail ? tail.split(':').filter(Boolean) : [];
  const fill = new Array(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map((g) => parseInt(g || '0', 16));
}

function fnv1a32(buf) {
  let hash = 0x811c9dc5;
  for (const byte of buf) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** 请求头明文：V(1) IV(16) Key(16) responseV(1) option(1) sec(1) 0(1) cmd(1) addr padding fnv */
export function buildHeaderPayload({
  bodyKey,
  bodyIv,
  responseV,
  security,
  host,
  port,
  option = OPT_CHUNK_STREAM,
}) {
  const paddingLen = crypto.randomInt(0, 16);
  const parts = [
    Buffer.from([VERSION]),
    bodyIv,
    bodyKey,
    Buffer.from([responseV, option, ((paddingLen << 4) | security) & 0xff, 0x00, CMD_TCP]),
    encodeAddress(host, port),
  ];
  if (paddingLen) parts.push(crypto.randomBytes(paddingLen));
  const body = Buffer.concat(parts);
  const fnv = Buffer.alloc(4);
  fnv.writeUInt32BE(fnv1a32(body), 0);
  return Buffer.concat([body, fnv]);
}

/* ------------------------------------------------------------------ *
 * 传输层：tcp / tls / ws
 * ------------------------------------------------------------------ */

/**
 * 把裸 socket 包成与 WS 一致的「read() 取下一段字节」接口。
 * 握手和分帧都要按需读，不能依赖 socket 的 flowing/paused 状态。
 */
function wrapRaw(socket) {
  const queue = [];
  let waiter = null;
  let ended = false;
  let failure = null;

  const flush = () => {
    if (!waiter) return;
    if (queue.length) {
      const w = waiter;
      waiter = null;
      w.resolve(queue.shift());
    } else if (failure) {
      const w = waiter;
      waiter = null;
      w.reject(failure);
    } else if (ended) {
      const w = waiter;
      waiter = null;
      w.resolve(null);
    }
  };

  socket.on('data', (chunk) => {
    queue.push(chunk);
    flush();
  });
  socket.on('end', () => {
    ended = true;
    flush();
  });
  socket.on('close', () => {
    ended = true;
    flush();
  });
  socket.on('error', (err) => {
    failure = err;
    flush();
  });

  return {
    read: () =>
      new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        flush();
      }),
    write: (buf) => socket.write(buf),
    end: () => socket.end(),
    destroy: (err) => socket.destroy(err),
    on: (event, fn) => socket.on(event, fn),
  };
}

function connectRaw(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接 VMess 节点超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function connectTls(host, port, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const options = { host, port };
    if (servername && !net.isIP(servername)) options.servername = servername;
    else if (!net.isIP(host)) options.servername = host;
    const socket = tls.connect(options);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`VMess 节点 TLS 握手超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * WebSocket 传输：VMess over ws 就是「整条字节流切成 WS 二进制帧」。
 * 只需要客户端侧的握手 + 收发帧，不做分片重组的复杂边角（连续帧按字节流拼）。
 */
async function connectWs(baseSocket, { host, path: wsPath, timeoutMs }) {
  const key = crypto.randomBytes(16).toString('base64');
  const path = wsPath && wsPath !== '/' ? wsPath : '/';
  const request =
    `GET ${path} HTTP/1.1\r\n` +
    `Host: ${host}\r\n` +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Key: ${key}\r\n` +
    'Sec-WebSocket-Version: 13\r\n\r\n';
  baseSocket.write(request);

  const head = await new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`WebSocket 握手超时（${timeoutMs}ms）`));
    }, timeoutMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end >= 0) {
        cleanup();
        resolve({ text: buf.subarray(0, end).toString('latin1'), rest: buf.subarray(end + 4) });
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      baseSocket.off('data', onData);
      baseSocket.off('error', onError);
    };
    baseSocket.on('data', onData);
    baseSocket.on('error', onError);
  });

  const status = head.text.split('\r\n')[0];
  if (!/101/.test(status)) throw new Error(`WebSocket 握手被拒绝：${status}`);

  return { socket: wrapWs(baseSocket, head.rest) };
}

/** 把裸 socket 包成「写出去是 WS 二进制帧、读进来是解好的载荷」 */
function wrapWs(socket, initial) {
  let buf = initial && initial.length ? initial : Buffer.alloc(0);
  let waiter = null;
  let ended = false;
  let failure = null;

  /** null = 对端关闭；undefined = 还不够一帧 */
  const takeFrame = () => {
    for (;;) {
      if (buf.length < 2) return undefined;
      const b1 = buf[0];
      const b2 = buf[1];
      const masked = (b2 & 0x80) !== 0;
      let len = b2 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return undefined;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return undefined;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return undefined;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      buf = buf.subarray(offset + maskLen + len);

      const opcode = b1 & 0x0f;
      if (opcode === 0x8) return null;
      if (opcode === 0x9) {
        // ping → pong
        socket.write(Buffer.concat([Buffer.from([0x8a, 0x80]), crypto.randomBytes(4)]));
        continue;
      }
      if (opcode === 0x0 || opcode === 0x2) return payload;
    }
  };

  const flush = () => {
    if (!waiter) return;
    const frame = takeFrame();
    if (frame === undefined) return;
    const w = waiter;
    waiter = null;
    if (frame === null) {
      if (failure) w.reject(failure);
      else if (ended) w.resolve(null);
      return;
    }
    w.resolve(frame);
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    flush();
  });
  socket.on('end', () => {
    ended = true;
    flush();
  });
  socket.on('close', () => {
    ended = true;
    flush();
  });
  socket.on('error', (err) => {
    failure = err;
    flush();
  });

  return {
    write(chunk) {
      const mask = crypto.randomBytes(4);
      const payload = Buffer.from(chunk);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      let header;
      if (chunk.length < 126) {
        header = Buffer.from([0x82, 0x80 | chunk.length]);
      } else if (chunk.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x82;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(chunk.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x82;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(chunk.length), 2);
      }
      socket.write(Buffer.concat([header, mask, payload]));
    },
    /** 读一段应用层字节；返回 null 表示对端关闭 */
    read() {
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        flush();
      });
    },
    end() {
      try {
        socket.write(Buffer.concat([Buffer.from([0x88, 0x82]), crypto.randomBytes(4)]));
      } catch {
        /* 忽略 */
      }
      socket.end();
    },
    destroy(err) {
      socket.destroy(err);
    },
    on(event, fn) {
      socket.on(event, fn);
    },
  };
}

/* ------------------------------------------------------------------ *
 * 隧道：握手 + 双向 AEAD 分帧
 * ------------------------------------------------------------------ */

/**
 * VMess 隧道：一个 Duplex，写进去的字节被分帧加密，读出来的是解密后的字节。
 * 上层（TLS / HTTP）完全可以把它当 socket 用。
 */
class VmessStream extends Duplex {
  constructor(transport, opts) {
    super();
    this.transport = transport;
    this.security = opts.security;
    this.writeKey = opts.writeKey;
    this.readKey = opts.readKey;
    this.writeNonce = nonceGenerator(opts.writeIv);
    this.readNonce = nonceGenerator(opts.readIv);
    // 不能叫 closed：Stream 上已有同名只读属性
    this.settled = false;
    this.pumping = false;
    // 握手时可能多读到了 body 的字节，交给解帧逻辑，别丢
    this.pending = opts.pending?.length ? Buffer.from(opts.pending) : Buffer.alloc(0);
    this.transport.on('close', () => {
      if (!this.settled) {
        this.settled = true;
        this.push(null);
      }
    });
    this.transport.on('error', (err) => this.destroy(err));
  }

  _read() {
    this.#pump();
  }

  async #pump() {
    if (this.settled || this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const sizeBuf = await this.#readExact(2);
        if (!sizeBuf) break;
        const size = sizeBuf.readUInt16BE(0);
        if (size < 16 && this.security !== SECURITY.none) {
          throw new Error(`VMess 分帧异常：块长度 ${size} 小于认证标签`);
        }
        const sealed = await this.#readExact(size);
        if (!sealed) break;
        const plain = openChunk(this.security, this.readKey, this.readNonce(), sealed);
        if (!this.push(plain)) break;
      }
    } catch (err) {
      this.destroy(err);
    } finally {
      this.pumping = false;
    }
  }

  /** 从传输层读满 n 字节（ws 模式下可能跨帧） */
  async #readExact(n) {
    while (this.pending.length < n) {
      const chunk = await this.transport.read();
      if (!chunk) return null;
      this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    }
    const out = this.pending.subarray(0, n);
    this.pending = this.pending.subarray(n);
    return out;
  }

  _write(chunk, _enc, callback) {
    try {
      // 长度字段是 uint16，所以一块最多 64KiB；大块必须切开，不能直接写
      for (let offset = 0; offset < chunk.length; offset += MAX_CHUNK) {
        const slice = chunk.subarray(offset, Math.min(offset + MAX_CHUNK, chunk.length));
        const sealed = sealChunk(this.security, this.writeKey, this.writeNonce(), slice);
        const sizeBuf = Buffer.alloc(2);
        sizeBuf.writeUInt16BE(sealed.length, 0);
        this.transport.write(Buffer.concat([sizeBuf, sealed]));
      }
      callback();
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    this.transport.end();
    callback();
  }

  _destroy(err, callback) {
    this.settled = true;
    this.transport.destroy(err);
    callback(err);
  }
}

/**
 * 打开一条到 target 的 VMess 隧道。
 *
 * @param {object} node   parseProxy 解析出来的 vmess 节点
 * @param {{host: string, port: number}} target
 */
export async function openVmessPipe(node, target, timeoutMs) {
  const security = node.security;
  if (security === undefined) {
    throw new Error('VMess 节点缺少可用的加密方式（legacy/alterId>0 不支持，请用 AEAD 节点）');
  }

  let transport;
  if (node.network === 'ws') {
    const base = node.tls
      ? await connectTls(node.host, node.port, node.sni || node.wsHost || node.host, timeoutMs)
      : await connectRaw(node.host, node.port, timeoutMs);
    transport = (await connectWs(base, { host: node.wsHost || node.host, path: node.wsPath, timeoutMs })).socket;
  } else if (node.network === 'tcp' || !node.network) {
    const base = node.tls
      ? await connectTls(node.host, node.port, node.sni || node.host, timeoutMs)
      : await connectRaw(node.host, node.port, timeoutMs);
    transport = wrapRaw(base);
  } else {
    throw new Error(`VMess 不支持 ${node.network} 传输（只做了 tcp / ws）`);
  }

  const cmdKey = cmdKeyOf(node.uuid);
  const bodyKey = crypto.randomBytes(16);
  const bodyIv = crypto.randomBytes(16);
  const responseV = crypto.randomInt(0, 256);

  const payload = buildHeaderPayload({
    bodyKey,
    bodyIv,
    responseV,
    security,
    host: target.host,
    port: target.port,
  });

  transport.write(sealHeader(cmdKey, payload));

  let buffered = Buffer.alloc(0);
  const readExact = async (n) => {
    while (buffered.length < n) {
      const chunk = await transport.read();
      if (!chunk) throw new Error('VMess 节点在握手中断开了连接');
      buffered = Buffer.concat([buffered, chunk]);
    }
    const out = buffered.subarray(0, n);
    buffered = buffered.subarray(n);
    return out;
  };

  // 响应方向的两把键：AEAD 下是 requestBodyKey/IV 的 sha256 前 16 字节
  const respKey = sha256(bodyKey).subarray(0, 16);
  const respIv = sha256(bodyIv).subarray(0, 16);

  // 响应头：18 字节的长度密文 → 长度 → 载荷密文
  const lenSealed = await readExact(18);
  const lenPlain = gcmOpen(
    kdf16(respKey, SALT.respLenKey),
    // 注意：IV 从 responseBodyIV 派生，不是从 responseBodyKey
    kdf(respIv, SALT.respLenIv).subarray(0, 12),
    lenSealed,
    null,
  );
  const respLen = lenPlain.readUInt16BE(0);
  const payloadSealed = await readExact(respLen + 16);
  const respHeader = gcmOpen(
    kdf16(respKey, SALT.respPayloadKey),
    kdf(respIv, SALT.respPayloadIv).subarray(0, 12),
    payloadSealed,
    null,
  );
  if (respHeader[0] !== responseV) {
    throw new Error(`VMess 响应头校验失败（期望 V=${responseV}，收到 ${respHeader[0]}）`);
  }
  const respCmd = respHeader[2];
  if (respCmd !== 0) {
    throw new Error(`VMess 节点返回了错误响应（命令 0x${Number(respCmd).toString(16)}）`);
  }

  return new VmessStream(transport, {
    security,
    writeKey: bodyKey,
    readKey: respKey,
    writeIv: bodyIv,
    readIv: respIv,
    pending: buffered,
  });
}

/**
 * 解析 `vmess://<base64(JSON)>` 分享链接（v2rayN / Clash 常见格式）。
 *
 * 注意：uuid 是凭据，`label` 里**不能**带它 —— 控制台会把 label 打出来。
 */
export function decodeVmessUrl(raw) {
  const text = String(raw ?? '').trim();
  const body = text.replace(/^vmess:\/\//i, '');
  const json = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
  const uuid = json.id || json.uuid;
  if (!uuid) throw new Error('vmess 链接缺少 id');
  const aid = Number(json.aid ?? json.alterId ?? 0);
  if (aid > 0) throw new Error('不支持 alterId>0 的 legacy VMess 节点');
  const network = String(json.net || json.network || 'tcp').toLowerCase();
  const useTls = /^(tls|reality)$/i.test(String(json.tls || ''));
  const cypher = String(json.scy || json.cipher || json.security || 'auto').toLowerCase();
  const security =
    cypher === 'none' ? SECURITY.none : cypher === 'chacha20-poly1305' ? SECURITY.chacha20 : SECURITY.aes128gcm;
  return {
    kind: 'vmess',
    protocol: 'vmess:',
    host: String(json.add || json.host || ''),
    port: Number(json.port),
    uuid: String(uuid),
    network,
    tls: useTls,
    sni: json.sni || json.host || '',
    wsHost: json.host || '',
    wsPath: json.path || '/',
    security,
    label: `vmess://${json.add || json.host}:${json.port}`,
  };
}
