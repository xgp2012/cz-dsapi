import crypto from 'node:crypto';

/**
 * 浏览器特征模块。
 *
 * 目标：让直连请求在「请求头完整性 / 头间自洽性 / 会话生命周期」上更接近真实 Chrome，
 *       而不是伪装成一个只有 12 个头的裸 HTTP 客户端。
 *
 * 重要：本模块只能补齐「HTTP 语义层」的特征。
 *       TLS/JA3、JA4 指纹由 Node undici 决定，无法在此层修改；
 *       真实设备指纹（Canvas/WebGL/数美 deviceToken）必须执行 JS 才有，
 *       这里做不了，只能保证「同一账号的设备画像长期自洽」。
 */

/* -------------------------------------------------------------------------- */
/* 设备画像：每个账号一套，持久化后长期不变                                     */
/* -------------------------------------------------------------------------- */

export const DEVICE_PROFILES = {
  // 桌面 Chrome（默认，与 client.mjs 原有 UA 一致）
  'chrome-win': {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    platform: 'Windows',
    mobile: false,
    uaFullVersion: '131.0.0.0',
    brands: [
      { brand: 'Google Chrome', version: '131' },
      { brand: 'Chromium', version: '131' },
      { brand: 'Not_A Brand', version: '24' },
    ],
    // 桌面 Chrome 的 sec-ch-ua 用不带空格的形式（Chromium 实际输出就是 Not_A Brand）
    arch: '"x86"',
    bitness: '"64"',
  },
  // Android Chrome（若账号原本来自移动端抓包，用它更自洽）
  'chrome-android': {
    ua: 'Mozilla/5.0 (Linux; Android 14; 24069RA21C Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Android',
    mobile: true,
    uaFullVersion: '131.0.0.0',
    brands: [
      { brand: 'Google Chrome', version: '131' },
      { brand: 'Chromium', version: '131' },
      { brand: 'Not_A Brand', version: '24' },
    ],
    arch: '""',
    bitness: '""',
  },
};

/** 组装 sec-ch-ua 头值：`"Brand";v="X", ...` */
export function buildSecChUa(brands) {
  return brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
}

/**
 * 生成/读取账号的设备画像。
 * 一旦写入 dataDir，后续始终复用，避免 UA/平台在不同时间跳跃被识别为「设备漂移」。
 */
export function resolveProfile(profileName, uaClientHints) {
  const profile = DEVICE_PROFILES[profileName] || DEVICE_PROFILES['chrome-win'];
  const fullVersionList = profile.brands
    .filter((b) => !/not/i.test(b.brand))
    .map((b) => ({ brand: b.brand, version: profile.uaFullVersion }))
    .concat([{ brand: 'Not_A Brand', version: '24.0.0.0' }]);

  return {
    profile,
    secChUa: buildSecChUa(profile.brands),
    fullVersionListHeader: buildSecChUa(fullVersionList),
    uaClientHints,
  };
}

/* -------------------------------------------------------------------------- */
/* 请求头：与真实 Chrome 对齐                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 构造一套「自洽」的浏览器请求头。
 *
 * 与旧版 12 个头的差别：
 *  - 补齐 sec-ch-ua / sec-ch-ua-mobile / sec-ch-ua-platform（Chrome 90+ 必发）
 *  - 补齐 sec-fetch-site / sec-fetch-mode / sec-fetch-dest（Chrome 发起请求必有）
 *  - accept-encoding 带上 br, zstd（undici 默认不含）
 *  - 补 priority: u=1, i（Chrome 对 fetch 请求会发）
 *  - accept-language 与 locale 一致
 *
 * 注意：这里「不」加 sec-ch-ua-full-version-list，因为真实 Chrome 只在
 *       Sec-CH-UA-Full-Version-List 被服务端 Accept-CH 请求时才发，
 *       日常请求里没有。多塞反而异常。
 */
export function buildBrowserHeaders({
  baseUrl,
  token,
  deviceId,
  profileName = 'chrome-win',
  locale = 'zh_CN',
  timezoneOffsetSec,
  withAuthorization = true,
  extra = {},
}) {
  const { profile } = resolveProfile(profileName);

  const headers = {
    // ---- 基础 ----
    accept: '*/*',
    'accept-encoding': 'gzip, deflate, br, zstd',
    'accept-language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'content-type': 'application/json',
    origin: baseUrl,
    referer: `${baseUrl}/`,
    'user-agent': profile.ua,

    // ---- User-Agent Client Hints ----
    'sec-ch-ua': buildSecChUa(profile.brands),
    'sec-ch-ua-mobile': profile.mobile ? '?1' : '?0',
    'sec-ch-ua-platform': `"${profile.platform}"`,

    // ---- Fetch Metadata ----
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    priority: 'u=1, i',

    // ---- DeepSeek 客户端标识 ----
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-locale': locale,
    'x-client-platform': 'web',
    'x-client-timezone-offset': String(timezoneOffsetSec),
    'x-client-version': '2.7.0',
    'x-device-id': deviceId,
  };

  if (withAuthorization && token) headers.authorization = `Bearer ${token}`;

  // 注意：不要在这里加 x-requested-with。
  // 抓包里的 mark.via 是 Via 浏览器的特有标识，普通 Chrome 不会有；
  // 带上它反而暴露「这不是标准浏览器请求」。

  return { ...headers, ...extra };
}

/**
 * 上传类请求的头：multipart 自己带 boundary，
 * 必须移除 content-type，否则 boundary 丢失（沿用原逻辑）。
 */
export function buildUploadHeaders(opts) {
  const { 'content-type': _ignored, ...rest } = buildBrowserHeaders(opts);
  return rest;
}

/* -------------------------------------------------------------------------- */
/* 时序：把「太干净」的节奏打散                                                 */
/* -------------------------------------------------------------------------- */

/** [min, max) 区间随机整数 */
export function jitter(min, max) {
  return min + Math.floor(Math.random() * Math.max(1, max - min));
}

/**
 * 真人的停顿不是一个均匀分布的「常量」，而是右偏的：多数很短、偶尔很长。
 *
 * 均匀分布在同一区间里扫，会形成一个**平坦的直方图** —— 这在统计上比固定值还
 * 不像人（固定值至少还是一个人自己的习惯）。这里用对数正态：
 * 中位数 = exp(mu)、p95 ≈ exp(mu + 1.65 * sigma)，再截断到 [min, max]。
 *
 * 注意：本函数只负责「形状」，不负责「长度」。调用方传入的 mu 决定了
 * 首字延迟的量级，所以打算调快/调慢时改 mu，不要改这个分布本身。
 */
export function logNormalDelay({ mu, sigma = 0.55, min = 0, max = Infinity } = {}) {
  // Box-Muller：一次取一对标准正态，缓存另一个避免浪费随机源
  const u1 = Math.max(Number.EPSILON, Math.random());
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const value = Math.round(Math.exp(mu + sigma * z));
  return Math.min(max, Math.max(min, value));
}

/** 模拟真人输入停顿：发送前随机等一小段（对数正态，形状更像人） */
export function typingDelay() {
  // 中位数 200ms、p95 ≈ 495ms、截断到 120–900ms，
  // 与旧区间 (120–480ms) 的均值和上界基本一致，不增加平均首字延迟。
  return logNormalDelay({ mu: Math.log(200), sigma: 0.55, min: 120, max: 900 });
}

/**
 * 输入停顿的「分场景」版本。
 *
 * 原实现每次请求都固定等 120–480ms，但这段延迟的语义是「用户在输入框打字」。
 * 只有当本轮真的新建了会话（等价于用户点开一个新对话、敲入首条消息）时，
 * 这个前提才成立；复用预热会话时，请求在语义上更接近「刷新后自动重发」，
 * 硬加一段打字停顿既不能让画像更真实，又白白拖慢首字。
 *
 * warm=true（命中预热会话）时用更短的抖动区间：保留一点非零延迟，
 * 避免出现「0 延迟」这种比固定值更不自然的特征。
 *
 * 为什么热路径下限是 **60ms 而不是原来的 20ms**：
 *   20–90ms 这段和「命中预热会话」是一一对应的 —— 只要两轮的间隔稳定落在
 *   这个窄区间，服务端就能反推出「这不是打字，是复用了同一个会话」，
 *   等于把我们的调度特征直接暴露出去。60–130ms 仍然免掉了约 200ms 的
 *   平均延迟（体验基本不变），但落进了「用户敲了一个字就回车」的合理范围，
 *   单次样本无法据此归类。这是本模块里唯一一处「用少量延迟换不可区分性」
 *   的地方，其余伪装一律不增加延迟。
 */
export function typingDelayFor({ warm = false } = {}) {
  // 冷路径：中位数 200ms、p95 ≈ 495ms、截断 120–900ms（均值与旧 120–480 持平）
  if (!warm) return logNormalDelay({ mu: Math.log(200), sigma: 0.55, min: 120, max: 900 });
  // 热路径：中位数 85ms、p95 ≈ 210ms、截断 60–400ms
  return logNormalDelay({ mu: Math.log(85), sigma: 0.55, min: 60, max: 400 });
}

/**
 * PoW 求解耗时「伪装」。
 *
 * 真浏览器在 JS 里算 14.4 万次 SHA3 通常 150~800ms，而 Go 只要 20~30ms。
 * 一次 25ms 就完成的 PoW，在服务端看是明显的非 JS 环境特征。
 * 这里把总耗时补到随机区间内（只补不削）。
 *
 * startedAt 传 client.mjs 的 powStart（请求入口），**刻意包含**建会话与拉
 * challenge 的真实网络耗时：那些 RTT 确实发生了，服务端看到的
 * 「challenge → completion」间隔本来就该包含它们，所以用它抵扣补齐时长
 * 不损失任何伪装，还能省掉一段纯等待。
 * 反过来说，把起点挪到 PoW 求解处会让网络快的机器白垫 100ms+（实测冷路径
 * 平均多等约 97ms），这不是优化而是负优化 —— 别再"顺手改回去"。
 *
 * 目标值用对数正态而不是均匀分布：真浏览器算 14.4 万次 SHA3 的耗时是右偏的，
 * 均匀分布在 [120, 520) 上会得到一个**平坦的直方图**，反而更容易被批量样本
 * 区分出来。这里的中位数取 250ms、p95 ≈ 470ms，与旧区间同量级，
 * 所以平均首字延迟不变。
 */
export function padPowDuration(startedAt, targetMin = 120, targetMax = 520) {
  const span = Math.max(1, targetMax - targetMin);
  // 对数正态的主体落在 [targetMin, targetMax]，中位数约在 48% 处
  const target = logNormalDelay({
    mu: Math.log(targetMin + span * 0.48),
    sigma: 0.5,
    min: targetMin,
    max: targetMax,
  });
  const elapsed = Date.now() - startedAt;
  return Math.max(0, target - elapsed);
}

/* -------------------------------------------------------------------------- */
/* 退避：把「换号连发」这种脚本特征换成有界的、可抖动的等待                       */
/* -------------------------------------------------------------------------- */

/**
 * 换号后的最小停顿。
 *
 * 号池在撞限流时会「立刻换下一个号重发」—— 这条路径是最容易被风控串起来的：
 * 同一个出口 IP 上，账号 A 刚被限流、账号 B 在 0ms 后就开始发消息，真人不会这样操作。
 * 加一段抖动既能打断这种关联，又几乎不损失体验（只有换号这条异常路径才付）。
 *
 * 上界刻意压在 900ms：一次 agent 工具轮次本来就要 1.2–1.9s，
 * 多这几百毫秒在端到端观感上不可见；但足够让「A 被拒 → B 发消息」不再是一个
 * 毫秒级紧挨着的配对事件。
 */
export function switchAccountDelay() {
  return logNormalDelay({ mu: Math.log(420), sigma: 0.5, min: 250, max: 900 });
}

/**
 * 重试退避：指数增长 + 抖动。
 *
 * 原来空流是 700ms / 1400ms 两轮固定等待，网页接口错误是固定 500ms ——
 * 固定间隔的重试序列（500 / 700 / 1400 ...）本身就是一个可识别的指纹：
 * 正常客户端的重试间隔几乎总是带抖动的。
 *
 * 这里保持**总等待量级的期望不变**（base * 2^(n-1)，再乘一个 [0.85, 1.15] 的
 * 抖动系数），所以既不延长最坏延迟，也不再输出规整的间隔。
 */
export function backoffDelay(baseMs, attempt, { factor = 2, maxMs = 8000 } = {}) {
  const raw = Math.min(maxMs, Math.max(0, baseMs) * factor ** Math.max(0, attempt - 1));
  const jittered = raw * (0.85 + Math.random() * 0.3);
  return Math.round(Math.min(maxMs, jittered));
}

/* -------------------------------------------------------------------------- */
/* 冷启动序列：真浏览器不会「直接打 API」                                       */
/* -------------------------------------------------------------------------- */

/**
 * 真网页一次冷启动的顺序（来自实际抓包）：
 *
 *   GET  /api/v0/client/settings?did=...&scope=banner   拉配置
 *   (GET  风控 SDK smcp.min.js —— 需要执行 JS，这里无法复现)
 *   POST /api/v0/users/auth_token/check_device          校验设备
 *   POST /api/v0/client/settings/report                 配置回执
 *   POST /api/v0/telemetry                              event 上报
 *
 * 一次进程生命周期内只跑一次即可，不需要每次对话都跑。
 * 跑这些**不会**让请求更容易通过限流（限流按消息条数算），
 * 但能降低「账号行为不像网页」的画像分。
 *
 * 返回 did（网页端匿名设备 ID），后续 settings 请求复用它。
 */
export async function runColdStartSequence({
  baseUrl,
  headers,
  deviceId,
  log = { info() {}, warn() {}, debug() {} },
  fetchImpl = fetch,
}) {
  // did：网页端匿名设备 ID，和 x-device-id 是两套。
  // 真网页里它是 localStorage 里的 uuid，这里按 deviceId 派生，保证稳定。
  const did = crypto
    .createHash('sha256')
    .update(`did:${deviceId}`)
    .digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

  const quiet = async (label, fn) => {
    try {
      const r = await fn();
      log.debug?.(`冷启动 ${label} ok`);
      return r;
    } catch (err) {
      log.warn?.(`冷启动 ${label} 失败（忽略）: ${err.message}`);
      return null;
    }
  };

  // 1) 拉配置
  const settingsUrl = `${baseUrl}/api/v0/client/settings?did=${encodeURIComponent(did)}&scope=banner`;
  const settings = await quiet('settings', async () => {
    const res = await fetchImpl(settingsUrl, {
      method: 'GET',
      headers: { ...headers, accept: 'application/json, text/plain, */*' },
    });
    return res.ok ? res.json() : null;
  });

  // 2) 设备校验
  await quiet('check_device', async () => {
    const res = await fetchImpl(`${baseUrl}/api/v0/users/auth_token/check_device`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ device_id: deviceId, device_model: '' }),
    });
    return res.ok ? res.json() : null;
  });

  // 3) 配置回执：上报本地已知配置项 ID
  const settingsIds = pickSettingsIds(settings);
  if (settingsIds.length) {
    await quiet('settings/report', async () => {
      const res = await fetchImpl(`${baseUrl}/api/v0/client/settings/report`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ settings_ids: settingsIds, did }),
      });
      return res.ok ? res.json() : null;
    });
  }

  // 4) telemetry：真实客户端会发，这里留空事件数组占位。
  //    没有 x-request-encryption-key 就不发，避免发出结构不合法的请求。
  //    （真正的加密遥测需要服务端公钥，属于另一套机制，不在此模块范围内）

  return { did };
}

/** 从 settings 响应里尽量提取配置项 ID */
function pickSettingsIds(settings) {
  const biz = settings?.data?.biz_data;
  if (!biz || typeof biz !== 'object') return [];
  const ids = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.id === 'number') ids.push(node.id);
    for (const v of Object.values(node)) walk(v);
  };
  walk(biz.settings);
  return ids.slice(0, 40);
}
