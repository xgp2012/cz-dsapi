import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 控制台静态资源的传输压缩。
 *
 * 为什么需要：控制台的主 JS 有 400+ KB（React + lit + mdui），**未压缩**发送时
 * 首次打开要完整传这 400 KB；gzip 之后只有 ~119 KB，是本项目里最划算的一次优化。
 * 之前完全没有压缩 —— 浏览器拿到的就是原始字节。
 *
 * 几个刻意的取舍：
 *
 *   1. **只用 gzip，不用 brotli。** 实测（scripts/_bench-compress.mjs）：
 *        gzip-6  118.6 KB  17.0 ms
 *        br-5    111.0 KB  22.8 ms
 *        br-11   100.6 KB  1523.9 ms
 *      br-11 能再省 18 KB，但单次压缩要 1.5 秒；br-5 只比 gzip 好 6%。
 *      对"本地/内网控制台"这个场景，多 6% 不值得多一份 CPU 和复杂度。
 *      gzip 还是所有 HTTP 客户端都支持的底线。
 *
 *   2. **压缩结果常驻内存缓存。** 产物文件名带内容 hash（index-DmoeyCpn.js），
 *      内容变了文件名就变，所以缓存键用「路径 + mtime + size」即可，
 *      不需要自己算 hash。缓存上限防止反复构建时无限增长。
 *
 *   3. **不压缩已压缩格式**（png/woff2/ttf/zip）。字体是 ttf，实测只能压掉 42%，
 *      但 .woff2/.png 这类再套一层 gzip 纯属浪费 CPU，且可能略微变大。
 *      这里只对文本类做。
 *
 *   4. **低于阈值的不压。** 小文件压缩后可能反而更大（gzip 头 + 字典开销），
 *      而且压缩本身有成本。阈值取 1KB。
 */

/** 只压文本类；已压缩格式再套 gzip 没有收益 */
const COMPRESSIBLE = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.svg',
  '.txt',
  '.map',
  // ttf 不是压缩格式（woff2 才是），实测还能再压掉 ~42%。
  // 子集字体只有 5.7KB，省下的 2.4KB 不多，但白拿。
  // 注意 woff2 不能加进来：它内部已经是 brotli，再 gzip 只会更大。
  '.ttf',
]);

/** 小于这个大小不压：省下的字节还不够抵消 gzip 头和 CPU */
const MIN_SIZE = 1024;

/** 缓存上限（条），防止频繁重新构建时无界增长 */
const MAX_CACHE_ENTRIES = 32;

const cache = new Map();

/**
 * 判断客户端是否接受 gzip。
 *
 * 只看 Accept-Encoding 里有没有 gzip。
 * `gzip;q=0` 表示显式拒绝，必须尊重 —— 只查子串会把 q=0 误判成接受。
 */
export function acceptsGzip(req) {
  const header = req.headers['accept-encoding'];
  if (!header || typeof header !== 'string') return false;
  return header
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => {
      const [token, ...params] = part.split(';').map((s) => s.trim());
      if (token !== 'gzip' && token !== '*') return false;
      const q = params.find((p) => p.startsWith('q='));
      if (q && Number.parseFloat(q.slice(2)) === 0) return false;
      return true;
    });
}

export function isCompressible(ext, size) {
  return COMPRESSIBLE.has(ext.toLowerCase()) && size >= MIN_SIZE;
}

/**
 * 决定这次请求怎么发：给一个压缩好的 Buffer，还是让调用方流式读原文件。
 *
 * 为什么不全走 Buffer：原实现刻意用 fs.createReadStream 发送，
 * 就是为了避免把整个大文件读进内存（并发访问时内存峰值随并发线性增长）。
 * 压缩版本本来就必须在内存里（压缩产物要缓存复用），但**未压缩**的路径
 * 没有任何理由读整份文件，所以保留流式。
 *
 * @returns {{body?: Buffer, stream?: string, encoding: 'gzip'|null, length: number}}
 */
export function planFor(file, ext, size, mtimeMs, wantGzip) {
  const streamPlan = () => ({ stream: file, encoding: null, length: size });

  if (!wantGzip || !isCompressible(ext, size)) return streamPlan();

  const key = `${file}:${mtimeMs}:${size}`;
  const hit = cache.get(key);
  if (hit) return { body: hit, encoding: 'gzip', length: hit.length };

  let gz;
  try {
    gz = zlib.gzipSync(fs.readFileSync(file), { level: 6 });
  } catch {
    // 压缩失败不能把页面弄挂：退回原始文件，浏览器照样能用
    return streamPlan();
  }

  if (cache.size >= MAX_CACHE_ENTRIES) {
    // 简单的 FIFO 淘汰：产物 hash 变了就产生新键，旧的不会再被访问
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, gz);
  return { body: gz, encoding: 'gzip', length: gz.length };
}

/** 测试用：清空缓存 */
export function _clearCache() {
  cache.clear();
}

export const _internals = { COMPRESSIBLE, MIN_SIZE, MAX_CACHE_ENTRIES };
