import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import test from 'node:test';

import {
  cmdKeyOf,
  createAuthId,
  decodeVmessUrl,
  encodeAddress,
  kdf,
  kdf16,
  openVmessPipe,
} from '../src/direct/vmess.mjs';

/**
 * 这个测试文件的两层验证：
 *
 * 1. **单向可验证的**：KDF 用 v2ray-core 自带的测试向量（kdf_test.go）比对 ——
 *    这是唯一能证明「我的 KDF 和官方实现一致」的办法，不是自己跟自己对。
 * 2. **对称可验证的**：起一个按协议规范实现的服务端（独立于客户端的代码路径），
 *    走完「认证头 → 响应头 → 双向分帧」全流程。
 *
 * 说清楚做不到的：**这不等于跟真实 VMess 服务端互通**。真实节点用的是同一份规范，
 * 但传输层（ws / tls）、时间窗口、alterId 变体都可能有出入。真机验证留给
 * `npm run verify:proxy -- --only vmess`（需要用户自己的节点）。
 */

const SALT = {
  authId: 'AES Auth ID Encryption',
  respLenKey: 'AEAD Resp Header Len Key',
  respLenIv: 'AEAD Resp Header Len IV',
  respPayloadKey: 'AEAD Resp Header Key',
  respPayloadIv: 'AEAD Resp Header IV',
  headerKey: 'VMess Header AEAD Key',
  headerIv: 'VMess Header AEAD Nonce',
  headerLenKey: 'VMess Header AEAD Key_Length',
  headerLenIv: 'VMess Header AEAD Nonce_Length',
};

const UUID = 'b831381d-6324-4d53-ad4f-8cda48b30811';

/* ------------------------------------------------------------------ *
 * 参考实现侧的独立原语（不复用 src 里的封装，避免「自己验自己」）
 * ------------------------------------------------------------------ */

function gcmSeal(key, iv, plain, aad) {
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
  if (aad) cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function gcmOpen(key, iv, sealed, aad) {
  const tag = sealed.subarray(sealed.length - 16);
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
}

function counterNonce(iv) {
  const buf = Buffer.from(iv.subarray(0, 12));
  let n = 0;
  return () => {
    buf.writeUInt16BE(n, 0);
    n = (n + 1) & 0xffff;
    return buf;
  };
}

/** 从 socket 精确读 n 字节 */
function makeReader(socket) {
  let pending = Buffer.alloc(0);
  const waiters = [];
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (waiters.length) {
      const w = waiters[0];
      if (pending.length < w.n) break;
      waiters.shift();
      const out = pending.subarray(0, w.n);
      pending = pending.subarray(w.n);
      w.resolve(out);
    }
  });
  socket.on('close', () => {
    while (waiters.length) waiters.shift().reject(new Error('连接已关闭'));
  });
  return (n) =>
    new Promise((resolve, reject) => {
      if (pending.length >= n) {
        const out = pending.subarray(0, n);
        pending = pending.subarray(n);
        resolve(out);
        return;
      }
      waiters.push({ n, resolve, reject });
    });
}

/**
 * 一个最小但符合规范的 VMess AEAD 服务端：
 * 校验认证头 → 回响应头 → 把收到的 body 原样回写（用反方向的键）。
 */
function startFakeVmessServer(uuid, seen) {
  const cmdKey = cmdKeyOf(uuid);

  const server = net.createServer(async (socket) => {
    try {
      const read = makeReader(socket);

      const authId = await read(16);
      const lenSealed = await read(18);
      const nonce = await read(8);

      const len = gcmOpen(
        kdf16(cmdKey, SALT.headerLenKey, authId, nonce),
        kdf(cmdKey, SALT.headerLenIv, authId, nonce).subarray(0, 12),
        lenSealed,
        authId,
      ).readUInt16BE(0);

      const header = gcmOpen(
        kdf16(cmdKey, SALT.headerKey, authId, nonce),
        kdf(cmdKey, SALT.headerIv, authId, nonce).subarray(0, 12),
        await read(len + 16),
        authId,
      );

      // 头部布局：V(1) IV(16) Key(16) responseV(1) option(1) sec(1) 0(1) cmd(1) addr...
      const version = header[0];
      const bodyIv = header.subarray(1, 17);
      const bodyKey = header.subarray(17, 33);
      const responseV = header[33];
      const paddingLen = header[35] >> 4;
      const security = header[35] & 0x0f;
      const command = header[37];

      const addrStart = 38;
      const addrType = header[addrStart];
      let host;
      let offset;
      if (addrType === 1) {
        host = [...header.subarray(addrStart + 1, addrStart + 5)].join('.');
        offset = addrStart + 5;
      } else if (addrType === 2) {
        const len2 = header[addrStart + 1];
        host = header.subarray(addrStart + 2, addrStart + 2 + len2).toString('utf8');
        offset = addrStart + 2 + len2;
      } else {
        host = 'ipv6';
        offset = addrStart + 17;
      }
      const port = header.readUInt16BE(offset);

      if (seen) Object.assign(seen, { version, responseV, security, command, host, port, paddingLen });

      // 响应头：先 2 字节长度（GCM），再载荷（GCM）
      const respKey = crypto.createHash('sha256').update(bodyKey).digest().subarray(0, 16);
      const respIv = crypto.createHash('sha256').update(bodyIv).digest().subarray(0, 16);

      const respPayload = Buffer.from([responseV, 0x01, 0x00, 0x00]);
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16BE(respPayload.length, 0);
      socket.write(
        Buffer.concat([
          gcmSeal(kdf16(respKey, SALT.respLenKey), kdf(respIv, SALT.respLenIv).subarray(0, 12), lenBuf, null),
          gcmSeal(
            kdf16(respKey, SALT.respPayloadKey),
            // 两段 IV 都从 responseBodyIV 派生（server.go 的写法），键才来自 responseBodyKey
            kdf(respIv, SALT.respPayloadIv).subarray(0, 12),
            respPayload,
            null,
          ),
        ]),
      );

      // body：读客户端方向 → 用服务端方向的键回写
      const readNonce = counterNonce(bodyIv);
      const writeNonce = counterNonce(respIv);
      for (;;) {
        let sizeBuf;
        try {
          sizeBuf = await read(2);
        } catch {
          break;
        }
        const size = sizeBuf.readUInt16BE(0);
        const sealed = await read(size);
        const plain = gcmOpen(bodyKey, readNonce(), sealed, null);
        const out = gcmSeal(respKey, writeNonce(), plain, null);
        const outSize = Buffer.alloc(2);
        outSize.writeUInt16BE(out.length, 0);
        socket.write(Buffer.concat([outSize, out]));
      }
    } catch {
      socket.destroy();
    }
  });

  return server;
}

/* ------------------------------------------------------------------ *
 * KDF
 * ------------------------------------------------------------------ */

test('KDF：与 v2ray-core 官方测试向量一致', () => {
  // proxy/vmess/aead/kdf_test.go 里的 TestKDFValue
  const got = kdf(
    'Demo Key for KDF Value Test',
    'Demo Path for KDF Value Test',
    'Demo Path for KDF Value Test2',
    'Demo Path for KDF Value Test3',
  ).toString('hex');
  assert.equal(got, '53e9d7e1bd7bd25022b71ead07d8a596efc8a845c7888652fd684b4903dc8892');
});

test('KDF：无路径时退化成单层 HMAC-SHA256', () => {
  const want = crypto.createHmac('sha256', 'VMess AEAD KDF').update('key').digest().toString('hex');
  assert.equal(kdf('key').toString('hex'), want);
});

test('KDF16：就是 KDF 的前 16 字节', () => {
  assert.equal(kdf16('abc', 'p').toString('hex'), kdf('abc', 'p').subarray(0, 16).toString('hex'));
});

/* ------------------------------------------------------------------ *
 * 认证头
 * ------------------------------------------------------------------ */

test('cmdKeyOf：md5(uuid || 固定后缀)，并拒绝非法 uuid', () => {
  const bytes = Buffer.from(UUID.replace(/-/g, ''), 'hex');
  const want = crypto
    .createHash('md5')
    .update(bytes)
    .update('c48619fe-8f02-49e0-b9e9-edf763e17e21')
    .digest()
    .toString('hex');
  assert.equal(cmdKeyOf(UUID).toString('hex'), want);
  assert.throws(() => cmdKeyOf('not-a-uuid'), /不是合法 UUID/);
});

test('createAuthId：能被 AES-ECB 解回，且时间与 crc32 都对得上', () => {
  const cmdKey = cmdKeyOf(UUID);
  const now = 1_700_000_000;
  const authId = createAuthId(cmdKey, now);

  const decipher = crypto.createDecipheriv('aes-128-ecb', kdf16(cmdKey, SALT.authId), null);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(authId), decipher.final()]);

  assert.equal(plain.readBigInt64BE(0), BigInt(now));
  // crc32 覆盖前 12 字节
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  let crc = 0xffffffff;
  for (const byte of plain.subarray(0, 12)) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  assert.equal(plain.readUInt32BE(12), crc);
});

/* ------------------------------------------------------------------ *
 * 地址编码
 * ------------------------------------------------------------------ */

test('encodeAddress：IPv4 / 域名 / IPv6 三种编码', () => {
  assert.deepEqual([...encodeAddress('1.2.3.4', 443)], [1, 1, 2, 3, 4, 0x01, 0xbb]);

  const domain = encodeAddress('example.com', 80);
  assert.equal(domain[0], 2);
  assert.equal(domain[1], 11);
  assert.equal(domain.subarray(2, 13).toString(), 'example.com');
  assert.equal(domain.readUInt16BE(13), 80);

  const v6 = encodeAddress('::1', 8080);
  assert.equal(v6[0], 3);
  assert.equal(v6.length, 19);
  assert.equal(v6.readUInt16BE(17), 8080);
});

/* ------------------------------------------------------------------ *
 * 分享链接
 * ------------------------------------------------------------------ */

test('decodeVmessUrl：解析 ws+tls 节点，label 不含 uuid', () => {
  const json = {
    v: '2',
    ps: '香港',
    add: 'hk.example.com',
    port: '443',
    id: UUID,
    aid: '0',
    scy: 'auto',
    net: 'ws',
    host: 'cdn.example.com',
    path: '/ray',
    tls: 'tls',
    sni: 'hk.example.com',
  };
  const node = decodeVmessUrl(`vmess://${Buffer.from(JSON.stringify(json)).toString('base64')}`);

  assert.equal(node.kind, 'vmess');
  assert.equal(node.host, 'hk.example.com');
  assert.equal(node.port, 443);
  assert.equal(node.network, 'ws');
  assert.equal(node.tls, true);
  assert.equal(node.wsHost, 'cdn.example.com');
  assert.equal(node.wsPath, '/ray');
  assert.equal(node.security, 3);
  // uuid 是凭据：日志/控制台会打 label，绝不能带出去
  assert.ok(!node.label.includes(UUID));
  assert.equal(node.label, 'vmess://hk.example.com:443');
});

test('decodeVmessUrl：alterId>0 的 legacy 节点直接拒绝', () => {
  const json = { add: 'a.com', port: '443', id: UUID, aid: '4' };
  assert.throws(
    () => decodeVmessUrl(`vmess://${Buffer.from(JSON.stringify(json)).toString('base64')}`),
    /alterId>0/,
  );
});

test('decodeVmessUrl：缺 id 报错', () => {
  const json = { add: 'a.com', port: '443' };
  assert.throws(
    () => decodeVmessUrl(`vmess://${Buffer.from(JSON.stringify(json)).toString('base64')}`),
    /缺少 id/,
  );
});

/* ------------------------------------------------------------------ *
 * 端到端：握手 + 双向分帧
 * ------------------------------------------------------------------ */

test('隧道：与规范服务端完成握手，目标地址与 body 双向都正确', async () => {
  const seen = {};
  const server = startFakeVmessServer(UUID, seen);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const node = {
    kind: 'vmess',
    host: '127.0.0.1',
    port,
    uuid: UUID,
    network: 'tcp',
    tls: false,
    security: 3,
    sni: '',
    wsHost: '',
    wsPath: '/',
  };

  const stream = await openVmessPipe(node, { host: 'example.com', port: 443 }, 5000);
  try {
    // 服务端解析出的目标地址必须就是我们请求的
    assert.equal(seen.host, 'example.com');
    assert.equal(seen.port, 443);
    assert.equal(seen.version, 1);
    assert.equal(seen.command, 1);
    assert.equal(seen.security, 3);
    assert.ok(seen.paddingLen >= 0 && seen.paddingLen <= 15);

    const echoed = await new Promise((resolve, reject) => {
      stream.once('data', resolve);
      stream.once('error', reject);
      stream.write('hello vmess');
    });
    assert.equal(echoed.toString(), 'hello vmess');

    // 大块写入必须被切成多帧（长度字段是 uint16，不能一次写 64KiB 以上）
    const big = crypto.randomBytes(40 * 1024);
    const back = await new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      const onData = (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= big.length) {
          stream.off('data', onData);
          resolve(Buffer.concat(chunks));
        }
      };
      stream.on('data', onData);
      stream.write(big);
    });
    assert.equal(back.subarray(0, big.length).toString('hex'), big.toString('hex'));
  } finally {
    stream.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('隧道：节点连不上时报清楚的错', async () => {
  const node = {
    kind: 'vmess',
    host: '127.0.0.1',
    port: 1,
    uuid: UUID,
    network: 'tcp',
    tls: false,
    security: 3,
  };
  await assert.rejects(() => openVmessPipe(node, { host: 'example.com', port: 443 }, 2000));
});

test('隧道：不支持的传输方式立刻报错，不静默降级', async () => {
  const node = { kind: 'vmess', host: '127.0.0.1', port: 1, uuid: UUID, network: 'grpc', security: 3 };
  await assert.rejects(
    () => openVmessPipe(node, { host: 'example.com', port: 443 }, 1000),
    /不支持 grpc 传输/,
  );
});
