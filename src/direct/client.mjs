import crypto from 'node:crypto';

import { ApiError, AuthExpiredError, PromptTooLongError, RateLimitError, TimeoutError, UpstreamError } from '../errors.mjs';
import { sleep } from '../util.mjs';
import { AccountPool } from './account-pool.mjs';
import {
  backoffDelay,
  buildBrowserHeaders,
  buildUploadHeaders,
  padPowDuration,
  runColdStartSequence,
  switchAccountDelay,
  typingDelayFor,
} from './fingerprint.mjs';
import { PowSolver } from './pow.mjs';
import { destroyProxyAgents, probeProxy, proxyFetch } from './proxy.mjs';
import { ProxyPool } from './proxy-pool.mjs';
import { parseHeaderLines } from './subscription.mjs';
import { applyPatch, collectText, createSseParser, createStreamState, createTextTracker } from './stream.mjs';

const COMPLETION_PATH = '/api/v0/chat/completion';
const UPLOAD_PATH = '/api/v0/file/upload_file';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const FILE_CACHE_TTL_MS = 30 * 60_000;
const API_ERROR_MAX_RETRIES = 3;
const API_ERROR_RETRY_DELAY_MS = 500;

/**
 * 每个账号最多预解几个 PoW。
 *
 * 只留 1 个时，两个并发请求里第二个必然拿不到、要现场解（多花一次 80–200ms）；
 * 但 PoW 有 expire_at（通常几分钟），预解太多会白白过期浪费 CPU。
 * 2 个足以覆盖常见的"agent 并发发两个请求"，且过期风险低。
 */
const POW_POOL_SIZE = 2;

/**
 * 登录态失效的账号停用多久（毫秒）。
 *
 * token 失效不会自己恢复，换 token / 重启进程之前都不该再选它；
 * 这里用一个有限的大值（而不是 Infinity），保证 /healthz 的 cooldownMs 能正常序列化。
 */
export const AUTH_INVALID_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * DeepSeek 的登录态失效不走 HTTP 401，而是 HTTP 200 + 业务错误：
 *
 *   {"code":40003,"msg":"INVALID_TOKEN","data":null}
 *
 * 只按 res.status 判定的话，这类响应会落进通用的 UpstreamError，
 * 对外表现为两种错误语义：
 *   1) 多 token 全失效 → 误报 429「所有账号都在限流冷却中」，客户端按 Retry-After 白等；
 *   2) 单 token 失效 → 完全不标记，每次请求都真打一次上游（白付 session + PoW）。
 *
 * 这里只认 **msg 精确等于这几个值**（不做宽松正则）：
 * 「Authorization Failed (invalid token)」这类文案分不清是真失效还是风控临时拦截，
 * 用它触发 24h 停用会把好号误锁一天（authFailed 一旦置位就不会自愈，必须换 token 才恢复）。
 */
const AUTH_INVALID_MESSAGES = new Set([
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
  'TOKEN_INVALID',
  'USER_NOT_FOUND',
  'NOT_LOGGED_IN',
]);

/** 上游 msg 是否是明确的「登录态失效」 */
export function isAuthInvalidMessage(message) {
  if (!message) return false;
  return AUTH_INVALID_MESSAGES.has(String(message).trim().toUpperCase());
}

/**
 * 判断错误是否属于「这个账号此刻不能用」，可以在同一个请求里换号重试。
 *
 * 客户端断开（499）、超时、参数类错误都跟账号无关，直接抛给调用方；
 * 限流、登录态失效、上游报错则先停用当前号再试下一个。
 */
export function isAccountScopedFailure(err) {
  if (err instanceof RateLimitError || err instanceof AuthExpiredError) return true;
  if (err instanceof UpstreamError) {
    return !(err.status === 499 || err.code === 'client_closed');
  }
  return false;
}

/**
 * PoW header 缓存的安全余量（毫秒）。
 *
 * create_pow_challenge 返回的 challenge 带 expire_at：过期后服务端会拒收
 * （INVALID_POW_RESPONSE / 40301）。预解好的 header 可能因为「解完很久才用到」
 * 而接近/超过有效期，所以取用时必须留出余量，不足就重新取 challenge + 重新解。
 * 5s 足够覆盖取 header 到真正发出补全请求之间的行为时序伪装延迟。
 */
export const POW_EXPIRY_SAFETY_MS = 5_000;

/**
 * 判断 challenge 的 expire_at 是否仍可用（未过期且还有 safetyMs 余量）。
 *
 * 服务端给的是 unix 秒；若数值明显像毫秒（> 1e12）也兼容。字段缺失（falsy）时
 * 保守地认为可用，保持与旧行为一致。
 */
export function powNotExpired(expireAt, now = Date.now(), safetyMs = POW_EXPIRY_SAFETY_MS) {
  if (!expireAt) return true;
  const expireMs = expireAt > 1e12 ? expireAt : expireAt * 1000;
  return expireMs - now > safetyMs;
}

/**
 * 直连引擎：不走浏览器，直接调 chat.deepseek.com 的内部接口。
 *
 *   POST /api/v0/chat_session/create       → 每次请求一个新会话
 *   POST /api/v0/chat/create_pow_challenge → 拿 PoW 挑战
 *   POST /api/v0/chat/completion           → SSE 流式补全
 *
 * 多账号：DeepSeek 按「窗口内消息条数」限流（不是按间隔），撞了就换池里的下一个账号。
 * PoW 用 Go 求解（bin/ds-pow），14.4 万次搜索约 20–30ms。
 */
export class DirectEngine {
  constructor({ config, logger }) {
    this.config = config;
    this.log = logger;
    this.baseUrl = config.deepseek.baseUrl.replace(/\/+$/, '');
    this.tokens = config.deepseek.tokens?.length
      ? config.deepseek.tokens
      : [config.deepseek.token].filter(Boolean);

    this.pool = new AccountPool({
      tokens: this.tokens,
      proxies: config.deepseek.proxies,
      dataDir: config.dataDir,
      logger,
      maxInflightPerAccount: config.direct.maxInflightPerAccount,
    });

    /**
     * 代理池（可选）：从配置的列表来源拉代理、探活后分给「没手工配代理」的账号。
     *
     * 三个刻意的取舍：
     *   1. 人配的出口（auth.json / DEEPSEEK_PROXIES）永远优先，池子不覆盖；
     *   2. 分配是**稳定**的（同一号在池子不变时拿同一个出口）—— 出口频繁变化
     *      本身就是风控特征；
     *   3. 探活只做「连上 + TLS 握手」，不发 HTTP 请求 —— 后台定时任务不该制造消息流量。
     */
    this.proxyPool = null;
    const poolConfig = config.direct.proxyPool;
    if (poolConfig?.sources?.length || poolConfig?.inline?.length) {
      let poolHeaders = {};
      if (poolConfig.headers) {
        try {
          poolHeaders = parseHeaderLines(poolConfig.headers);
        } catch (err) {
          logger.warn(`拉取代理配置用的请求头不合法，已忽略：${err.message}`);
        }
      }
      this.proxyPool = new ProxyPool({
        sources: poolConfig.sources,
        inline: poolConfig.inline,
        headers: poolHeaders,
        probe: (proxy) => probeProxy(proxy, this.#upstreamTarget()),
        logger: logger.child('proxy-pool'),
        refreshMs: poolConfig.refreshMs,
        maxSize: poolConfig.maxSize,
        probeConcurrency: poolConfig.probeConcurrency,
        onRefresh: () => this.#applyPoolProxies(),
      });
      this.proxyPool.start();
    }
    // 显式把 POW_WORKERS 下发给求解器：.env 里的值原来永远到不了子进程（死配置）。
    // powWorkers = 0 表示不设置，交给 Go 用 runtime.NumCPU()。
    const powEnv = { ...process.env };
    const workers = Number(config.direct.powWorkers);
    if (Number.isFinite(workers) && workers > 0) powEnv.POW_WORKERS = String(Math.floor(workers));
    else delete powEnv.POW_WORKERS;
    this.pow = new PowSolver({ bin: config.direct.powBin, logger, env: powEnv });
    this.fileCache = new Map();
    /**
     * 上传得到的 file id → 上传它的账号 index。
     *
     * DeepSeek 的附件/图片是**账号私有**的：用 A 账号上传、再用 B 账号发请求，
     * ref_file_ids 会被静默忽略 —— 模型只看到「已作为附件上传」的说明却读不到内容，
     * 表现为莫名其妙地回一句「我遇到了问题」或者干脆不干活。
     * 所以发请求时要按 file id 把账号钉回上传方。
     */
    this.fileOwners = new Map();
    this.inflight = 0;
    this.closed = false;
    this.coldStarted = false;
  }

  /* ------------------------------------------------------------------ */

  async ensureStarted() {
    if (!this.tokens.length) {
      throw new AuthExpiredError(
        '还没有配置 DeepSeek 的 userToken：执行 `npm run auth -- <userToken>`，或设置 DEEPSEEK_USER_TOKEN',
      );
    }
  }

  /** 预热：第一个账号提前解好 PoW、建好会话，并跑一次冷启动序列 */
  async warmUp() {
    await this.ensureStarted();
    const account = this.pool.accounts[0];
    if (!account) return;
    this.#prefetchPow(account);
    this.#prewarmSession(account);
    await account.powPending?.catch((err) => this.log.warn('PoW 预热失败:', err.message));

    // 冷启动：让账号在服务端有一份「网页打开过」的痕迹，
    // 而不是凭空开始发 API 请求。失败不影响主流程。
    if (this.config.deepseek.coldStart !== false) {
      this.#coldStart(account).catch((err) => this.log.warn('冷启动序列失败（忽略）:', err.message));
    }
  }

  async #coldStart(account) {
    if (this.coldStarted || this.closed) return;
    this.coldStarted = true;
    const { did } = await runColdStartSequence({
      baseUrl: this.baseUrl,
      headers: this.#headers(account),
      deviceId: account.deviceId,
      log: this.log,
    });
    account.did = did;
    this.log.debug(`账号 #${account.index + 1} 冷启动完成`, { did });
  }

  status() {
    return {
      engine: 'direct',
      browser: false,
      pages: 0,
      busy: this.inflight,
      queued: 0,
      token: this.tokens.length > 0,
      accounts: this.pool.status(),
      // 代理池状态（没配来源时为 null）：健康数 / 冷却数 / 上次刷新 / 最近错误，
      // 以及**打码后**的出口列表 —— 排查「为什么这个号走了直连」时看这里。
      proxyPool: this.proxyPool?.status() ?? null,
    };
  }

  async close() {
    this.closed = true;
    this.proxyPool?.stop();
    this.pool.close();
    this.pow.close();
    // 隧道 socket 也要一起拆掉，否则关服务后还挂着到代理的长连接
    destroyProxyAgents();
  }

  /* ------------------------------------------------------------------ *
   * 后台探活
   * ------------------------------------------------------------------ */

  /**
   * 探活一个账号：用**尽可能便宜**的方式确认它还能不能干活。
   *
   * 设计取舍（为什么不是「发一条最短消息」）：
   *   - 发消息会消耗账号的「窗口内条数」额度，探活本身就成了限流的来源；
   *   - 建会话 + 解 PoW 对「登录态是否有效」是零信息量的，纯浪费首字延迟；
   *   - 因此这里走到「预建会话」为止，拿到的 PoW 会**留进池子**给真实请求用，
   *     探活不额外消耗任何额度，只是顺带把预热也做了。
   *
   * 账号如果靠真实请求自己就恢复了（checkLogin 都省了），
   * 那是 `chat()` 的 markHealthy 负责的，这里只管「已经歇着的号」。
   *
   * 返回 { ok, kind, detail }，kind 用于调用方决定是否恢复账号：
   *   ok       探活成功，可以恢复
   *   limited  被限流：token 有效，但此刻没额度 —— **不能**延长停用
   *   unknown  网络抖动 / 上游 5xx —— **不能**延长停用
   *   auth     token 确实失效了 —— 维持停用
   */
  async probe(account) {
    if (!account) throw new Error('probe: 缺少账号');
    if (this.closed) return { ok: false, kind: 'unknown', detail: '引擎已关闭' };
    this.pool.beginProbe(account);
    const startedAt = Date.now();
    try {
      // 走到「预建会话」为止就够判定登录态了，而且这一步顺带把预热做了。
      // 每个探活只做一件事：会话和 PoW 各认一条路，避免一次探活撞两次风控。
      //
      // 注意必须 await #powHeader：它返回时已经 #prefetchPow 把池子补回去了，
      // 所以探活得到的 PoW 是**留给真实请求用**的，不是消耗。
      const warm = await this.#prewarmSession(account, { wait: true });
      this.pool.endProbe(account);
      const revived = this.pool.markProbeSuccess(account);
      const ms = Date.now() - startedAt;
      if (revived) {
        this.log.info(
          `账号 #${account.index + 1} 探活通过，已自动恢复（累计恢复 ${account.recovered} 次，用时 ${ms}ms）`,
        );
      } else {
        this.log.debug(`账号 #${account.index + 1} 探活通过（原本健康，用时 ${ms}ms）`);
      }
      return { ok: true, kind: 'ok', detail: '探活通过', ms, warm };
    } catch (err) {
      this.pool.endProbe(account);
      const kind = classifyProbeFailure(err);
      const detail = err?.message || String(err);
      // 只有「确定是登录态问题」才把账号钉死在停用状态。
      // 反例：探活撞上限流就续期冷却，会让恢复永远追不上冷却。
      if (kind === 'auth') {
        this.pool.markUnavailable(account, AUTH_INVALID_COOLDOWN_MS, '探活：登录态失效', { authFailed: true });
      }
      const failures = this.pool.markProbeFailure(account, `探活失败：${detail}`);
      this.log.warn(`账号 #${account.index + 1} 探活失败（${kind}，连续 ${failures} 次）：${detail}`);
      return { ok: false, kind, detail, ms: Date.now() - startedAt };
    }
  }

  /* ------------------------------------------------------------------ *
   * 请求
   * ------------------------------------------------------------------ */

  async chat({ prompt, thinking = false, search = false, refFileIds = [], signal, onDelta, onThinking, meta = {} }) {
    if (prompt.length > this.config.runtime.maxPromptChars) {
      throw new PromptTooLongError(
        `拼接后的 prompt 有 ${prompt.length} 字符，超过上限 ${this.config.runtime.maxPromptChars}`,
      );
    }
    await this.ensureStarted();

    // 附件是账号私有的：只要有 ref_file_ids，就锁定上传它们的那个账号
    const fileOwnerIndex = (() => {
      if (!refFileIds?.length) return null;
      const owners = refFileIds
        .map((fileId) => this.fileOwners.get(fileId))
        .filter((index) => index !== undefined);
      if (!owners.length) return null;
      // 混了多个账号的文件就没法钉死，交给轮询
      return owners.every((index) => index === owners[0]) ? owners[0] : null;
    })();

    this.inflight += 1;
    const startedAt = Date.now();
    const { accountCooldownMs, rateLimitBackoffMs, maxCooldownWaitMs } = this.config.runtime;

    try {
      const maxAttempts = Math.max(1, this.pool.size) + 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted) throw new UpstreamError('客户端已断开', { status: 499, code: 'client_closed' });

        const now = Date.now();
        // 带 ref_file_ids 时必须回到上传它们的那个账号：附件是账号私有的，
        // 换号会让附件静默丢失（模型读不到内容，只看到"已上传"的说明）。
        // 但那个号正在冷却时不要强行钉住 —— 宁可回退到轮询，也不要干等一个坏号。
        //
        // 钉号走 pool.acquire() 而不是直接拿 accounts[i]：这条路径同样要记
        // requests / lastUsedAt / inflight，否则控制台的统计漏掉它，
        // 下面 finally 里的 release() 也配不上对。
        const pinned =
          fileOwnerIndex !== null && fileOwnerIndex !== undefined
            ? this.pool.accounts[fileOwnerIndex] ?? null
            : null;
        const account =
          pinned && pinned.cooldownUntil <= now ? this.pool.acquire(pinned, now) : this.pool.pick(now);
        if (!account) {
          const wait = this.pool.nextAvailableAt() - now;
          if (wait > maxCooldownWaitMs) {
            // 所有号都是登录态失效停用的：报登录态错误，别让调用方误以为是限流
            if (this.pool.allAuthUnavailable()) throw new AuthExpiredError();
            throw new RateLimitError(
              `所有账号都在限流冷却中，约 ${Math.ceil(wait / 1000)}s 后恢复（可往号池加 token）`,
              { retryAfterMs: wait },
            );
          }
          await sleep(Math.max(0, wait), signal).catch(() => {});
          continue;
        }

        // 归还 inflight 名额：用 try/finally 包住整个 "用这个号干活" 的过程，
        // 因为下面有多条 continue / throw 路径，漏掉任何一条都会让该账号的
        // inflight 只增不减，最终被永久锁死（maxInflightPerAccount 时尤其致命）。
        try {
          try {
            const result = await this.#run({
              account, prompt, thinking, search, refFileIds, signal, onDelta, onThinking, startedAt, meta,
            });
            this.pool.markHealthy(account);
            return result;
          } catch (err) {
          if (signal?.aborted) throw err;
          // 客户端断开 / 超时 / 参数问题：跟账号无关，直接抛
          if (!isAccountScopedFailure(err)) throw err;
          // 账号级失败：先停用当前号，再在同一个请求里换号重试。
          // 不能把失败抛回客户端等它重发——那样下一次轮询又会先撞回这个坏号。
          // 但如果这一轮已经把部分正文/思考流给客户端了，就不能换号重放（会重复），只能抛。
          const partialOutput = Boolean(err.partialOutput);
          let retryAfterMs;
          if (err instanceof RateLimitError) {
            retryAfterMs = Math.max(rateLimitBackoffMs, accountCooldownMs);
            this.pool.markLimited(account, retryAfterMs);
          } else if (err instanceof AuthExpiredError) {
            retryAfterMs = AUTH_INVALID_COOLDOWN_MS;
            this.pool.markUnavailable(account, retryAfterMs, '登录态失效', { authFailed: true });
          } else {
            // 上游报错 / 人机验证 / 登录态问题：先标记这个号，免得下次请求又从它开始重撞一遍。
            //
            // 以前这里分叉：pool.size > 1 才标记，单 token 直接 throw 什么都不记 ——
            // 实测单 token 时 cooldownMs=0、errorCount=0、lastError=null、连一条 WARN 都没有，
            // 每次请求都真打一次上游，白付一次 session + PoW，而 /healthz 上什么都看不出来。
            //
            // 标记但不「锁死」：用一个很短的冷却（最多 1s），唯一的号不会被困住，
            // 又能把 lastError / errorCount / lastFailureKind 留下来给日志和 /healthz 看。
            retryAfterMs = Math.min(1000, Math.max(0, accountCooldownMs));
            this.pool.markUnavailable(account, retryAfterMs, err.message || '账号不可用');
            if (this.pool.size === 1) throw err;
          }

          if (partialOutput) throw err;
          if (attempt >= maxAttempts) throw err;
          // 池子分的出口失败也要记账：冷却它，下次刷新前不再分给这个号，
          // 免得一个坏出口把整个号池拖成"每次请求先失败一次"。
          if (this.proxyPool && !account.explicitProxy && account.proxy) {
            this.proxyPool.markFailed(account.proxy);
          }
          // 池里还有别的号：换一个继续，但**不要**在同一个毫秒就发出去。
          // 「A 被限流 → B 立刻发消息」是同 IP 多号最明显的关联特征，
          // 真人换号/等待后重试不会与故障发生在同一瞬间。
          // 这段停顿只在换号这条异常路径上付，正常请求完全不受影响。
          if (this.pool.hasAvailable()) {
            await sleep(switchAccountDelay(), signal).catch(() => {});
            continue;
          }

          // 其它号都在冷却：短时间内能恢复就等一下，否则直接抛
          const wait = this.pool.nextAvailableAt() - Date.now();
          if (this.pool.size > 1 && wait <= maxCooldownWaitMs) {
            await sleep(Math.max(0, wait), signal).catch(() => {});
            continue;
          }
          if (this.pool.size > 1) {
            if (this.pool.allAuthUnavailable()) throw new AuthExpiredError();
            if (err instanceof RateLimitError) {
              throw new RateLimitError('号池里的账号都被限流了，稍后重试或再加 token', {
                retryAfterMs: Math.max(1000, wait),
              });
            }
            throw err;
          }
          if (err instanceof RateLimitError) {
            throw new RateLimitError(err.message, { retryAfterMs: Math.max(1000, retryAfterMs) });
          }
          throw err;
          }
        } finally {
          this.pool.release(account);
        }
      }
      throw new RateLimitError('暂时没有可用账号');
    } finally {
      this.inflight -= 1;
    }
  }

  /**
   * 发一个上游请求：账号配了代理就走代理，否则走直连。
   *
   * 为什么包一层而不是在 4 个调用点各写一次三元表达式：这 4 个请求
   * （建会话 / 取 PoW / 补全 / 上传附件）**必须走同一个出口**。
   * 「上传用一个 IP、对话用另一个 IP」本身就是风控最好串的特征，
   * 也违反不变量 I9 的同一账号语义。集中在这里，新增请求点时不会漏。
   */
  #request(account, url, init) {
    if (!account.proxy) return fetch(url, init);
    // 代理层的失败要归类成**账号级失败**（UpstreamError），否则它会以普通 Error
    // 冒到客户端，而不会触发「冷却这个号 + 换下一个号」—— 出口挂了等于这个号暂时
    // 不能用，这正是账号级语义（见 §6.7 的失败语义）。code 单独给一个，便于排查。
    return proxyFetch(account.proxy, url, init).catch((err) => {
      throw new UpstreamError(`出口代理不可用：${err.message}`, { code: 'proxy_unavailable' });
    });
  }

  /** 上游 host:port（代理探活用它做 TLS 握手，不发 HTTP 请求） */
  #upstreamTarget() {
    const url = new URL(this.baseUrl);
    return {
      host: url.hostname,
      port: Number(url.port || 443),
      // http 目标不做 TLS（否则本地镜像 / 自建反代会被探活判死）
      secure: url.protocol === 'https:',
    };
  }

  /**
   * 把代理池里的出口分给「没有手工配代理」的账号。
   *
   * 分配是**稳定**的（见 proxy-pool.mjs#assign）：池子不变时同一个号拿到同一个出口。
   * 人配的出口（auth.json / DEEPSEEK_PROXIES）永远优先 —— 池子只是补空缺，
   * 不覆盖运维显式指定的东西。
   */
  #applyPoolProxies() {
    if (!this.proxyPool) return;
    let assigned = 0;
    for (const account of this.pool.accounts) {
      if (account.explicitProxy) continue;
      const proxy = this.proxyPool.assign(account.index);
      if (proxy && proxy !== account.proxy) {
        account.proxy = proxy;
        assigned += 1;
      }
    }
    if (assigned) this.log.info(`代理池已分配给 ${assigned} 个账号（其余沿用直连或手工配置）`);
  }

  async #run({ account, prompt, thinking, search, refFileIds = [], signal, onDelta, onThinking, startedAt }) {
    const powStart = Date.now();
    // powHeader 必须是 let：40301 重试时要把它置空，逼下一轮重新 fetch+solve，
    // 否则会一直拿同一个失效 header 重试（历史 bug：日志里连续 3 次 INVALID_POW_RESPONSE）。
    let powHeader;
    const [session, initialPow] = await Promise.all([
      this.#takeSession(account, signal),
      this.#powHeader(account),
    ]);
    const sessionId = session.id;
    powHeader = initialPow.header;
    const powMs = Date.now() - powStart;
    this.#prefetchPow(account);

    // 行为时序伪装：真浏览器不会「PoW 一解完就立刻发」。
    // 1) PoW 在 JS 里本就比 Go 慢，补足到合理区间 —— 起点用 powStart（请求入口）。
    //    这里刻意**包含**建会话与 challenge 的真实网络耗时：那些 RTT 是真实发生的，
    //    已经帮 pad 完成了一部分「耗时伪装」，用它们抵扣补齐时长并不损失伪装，
    //    反而省掉一段纯等待。若改成只按 PoW 求解计时，网络快的机器会白垫 100ms+。
    // 2) 发送前的「输入停顿」只在真的新建会话（语义上等于用户敲首条消息）时付全额，
    //    复用预热会话时缩短到很小的抖动 —— 那条路径上「用户在打字」本就不成立。
    if (this.config.deepseek.humanTiming !== false) {
      const powPad = padPowDuration(powStart);
      if (powPad > 0) await sleep(powPad, signal);
      await sleep(typingDelayFor({ warm: session.warm }), signal);
    }

    let powRetried = false;
    let apiRetries = 0;
    /** 空流重试次数：限流时接口经常只回一个空的 event: ready，先短等重试几次再判定为限流 */
    let emptyRetries = 0;
    for (;;) {

      const controller = new AbortController();
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      // 总超时兜底：上游流迟迟不结束时（比如模型编造 RESULT 后无限续写），
      // 没有这个看门狗 for await 会一直挂着。客户端主动断开的语义不在这里处理。
      const timeoutMs = this.config.runtime.requestTimeoutMs;
      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new TimeoutError(`等待 DeepSeek 响应超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      timeoutTimer.unref?.();

      try {
        let header = powHeader;
        if (!header) {
          // 走到这里说明是 40301 重试：现场取一个新的 PoW。
          // 重试路径不补 pad：伪装只针对「正常一轮」的 PoW 耗时特征，
          // 重试本身已是异常路径，再垫延迟只会让用户多等。
          header = (await this.#powHeader(account)).header;
          // 重试消耗掉了之前预解的那个，顺手再预解一个给后续请求。
          this.#prefetchPow(account);
        }
        const res = await this.#request(account, `${this.baseUrl}${COMPLETION_PATH}`, {
          method: 'POST',
          signal: controller.signal,
          headers: { ...this.#headers(account), 'x-ds-pow-response': header },
          body: JSON.stringify({
            chat_session_id: sessionId,
            parent_message_id: null,
            model_type: 'default',
            prompt,
            ref_file_ids: refFileIds,
            thinking_enabled: Boolean(thinking),
            search_enabled: Boolean(search),
            action: null,
            preempt: false,
          }),
        });

        const contentType = String(res.headers.get('content-type') || '');
        if (!contentType.includes('event-stream')) {
          const body = await readJsonSafely(res);
          const code = body?.code ?? body?.data?.biz_code;
          const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;

          if ((code === 40301 || /POW/i.test(message)) && !powRetried) {
            // PoW 一次性 / 有过期时间：失败后必须换一个新的，不能复用旧 header。
            powRetried = true;
            powHeader = null;
            this.log.debug(`账号 #${account.index + 1} PoW 被拒（${message}），重新获取后重试一次`);
            continue;
          }
          // 登录态失效既可能是 HTTP 401/403，也可能是 HTTP 200 + code 40003
          // + msg INVALID_TOKEN（DeepSeek 的实际行为），两种都要认出来。
          if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
            throw new AuthExpiredError();
          }
          if (res.status === 429 || /频繁|rate/i.test(message)) throw new RateLimitError(message);

          // 网页接口返回错误：重试最多 3 次再抛错。
          // 退避用指数 + 抖动（backoffDelay）：500 / 1000 / 2000 的期望不变，
          // 但不再输出「500、500、500」这种规整到毫秒的固定间隔。
          apiRetries += 1;
          if (apiRetries <= API_ERROR_MAX_RETRIES) {
            this.log.warn(
              `网页接口返回错误（第 ${apiRetries}/${API_ERROR_MAX_RETRIES} 次重试）：${message}`,
              { status: res.status, code },
            );
            if (API_ERROR_RETRY_DELAY_MS > 0) {
              const waitMs = backoffDelay(API_ERROR_RETRY_DELAY_MS, apiRetries);
              await sleep(waitMs, signal).catch(() => {});
            }
            continue;
          }
          throw new UpstreamError(`网页接口返回错误：${message}`, { code: 'api_error' });
        }

        const state = createStreamState();
        let emittedContent = '';
        let emittedReasoning = '';
        let firstTokenAt = 0;
        // 增量追踪器：正常追加时只 join 新增量，不拼全文（见 stream.mjs）。
        // 追踪器返回 null（片段被改写/回退）时回退到全文 join + 前缀校验。
        const contentTracker = createTextTracker();
        const reasoningTracker = createTextTracker();

        const emitOne = (tracker, type, emitted, onEmit) => {
          const delta = tracker(state.fragments, type);
          if (delta) {
            if (!firstTokenAt) firstTokenAt = Date.now();
            onEmit?.(delta);
            return emitted + delta;
          }
          if (delta === null) {
            // 回退分支必须走 collectText：它会在读取前把 _parts 里的增量合并进
            // content。直接读 f.content 会漏掉尚未合并的部分，导致回退时反而丢字。
            const full = collectText(state, type);
            if (full.length > emitted.length && full.startsWith(emitted)) {
              if (!firstTokenAt) firstTokenAt = Date.now();
              onEmit?.(full.slice(emitted.length));
              return full;
            }
          }
          return emitted;
        };

        const emit = () => {
          emittedContent = emitOne(contentTracker, 'RESPONSE', emittedContent, onDelta);
          emittedReasoning = emitOne(reasoningTracker, 'THINK', emittedReasoning, onThinking);
        };

        const parser = createSseParser((payload, event) => {
          // 限流 / 风控提示走 event: hint
          if (event === 'hint' && payload && payload.type === 'error') {
            const message = String(payload.content || '网页接口提示错误');
            if (payload.finish_reason === 'rate_limit_reached' || /频繁|休息/.test(message)) {
              throw new RateLimitError(message);
            }
            throw new UpstreamError(message, { code: 'upstream_hint' });
          }
          applyPatch(state, payload);
          emit();
        });

        const decoder = new TextDecoder();
        try {
          for await (const chunk of res.body) {
            if (signal?.aborted) {
              controller.abort();
              throw new UpstreamError('客户端已断开，已停止生成', { status: 499, code: 'client_closed' });
            }
            parser.push(decoder.decode(chunk, { stream: true }));
          }
        } catch (err) {
          if (signal?.aborted) {
            throw new UpstreamError('客户端已断开，已停止生成', { status: 499, code: 'client_closed' });
          }
          if (timedOut || err instanceof TimeoutError) {
            throw new TimeoutError(`等待 DeepSeek 响应超时（${Math.round(timeoutMs / 1000)}s）`);
          }
          // 已经流出一部分正文/思考：换号重放会让客户端看到重复内容，外层据此不再重试
          if (err && typeof err === 'object' && (emittedContent || emittedReasoning)) {
            err.partialOutput = true;
          }
          throw err;
        }
        parser.flush();
        emit();

        if (!emittedContent && !emittedReasoning) {
          // 被限流时接口常常只回一个空的 event: ready。先短等重试几次：
          // 不少空流只是瞬时抖动，直接抛 429 会让 agent 的工具调用轮次「丢流」失败。
          //
          // 退避用指数 + 抖动而不是 700/1400 两档定值：定值重试在服务端看来是
          // 「同一个客户端以毫秒级精度在 0.7s、2.1s 各发了一次」，本身就是指纹。
          if (emptyRetries < 2) {
            emptyRetries += 1;
            powHeader = null; // PoW 是一次性的，重试前必须换新的
            const waitMs = backoffDelay(700, emptyRetries, { maxMs: 3000 });
            this.log.warn(
              `账号 #${account.index + 1} 收到空流，${waitMs}ms 后重试（${emptyRetries}/2）`,
            );
            await sleep(waitMs, signal).catch(() => {});
            continue;
          }
          throw new RateLimitError('网页接口没有返回内容（多半是消息发得太频繁，被限流）');
        }

        return {
          text: emittedContent,
          reasoning: emittedReasoning,
          streamed: emittedContent,
          streamedReasoning: emittedReasoning,
          elapsedMs: Date.now() - startedAt,
          timings: {
            account: account.index + 1,
            sessionAndPowMs: powMs,
            firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
            totalMs: Date.now() - startedAt,
          },
          usage: state.usage,
        };
      } finally {
        clearTimeout(timeoutTimer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
  }

  /**
   * 把图片传成 DeepSeek 的附件，返回 file id 列表（塞进 ref_file_ids）。
   * 按内容 hash 缓存 30 分钟，同一张图重复问不会重复上传。
   */
  async uploadImages(images = [], { signal } = {}) {
    if (!images.length) return [];
    await this.ensureStarted();

    const ids = [];
    for (const image of images) {
      const buffer = image?.buffer;
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new ApiError(400, '图片内容为空', { code: 'invalid_image' });
      }
      if (buffer.length > MAX_IMAGE_BYTES) {
        throw new ApiError(400, `图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 10MB`, {
          code: 'image_too_large',
        });
      }
      // 每张图按自己的内容 hash 选号：同一张图永远落在同一个账号，缓存才命中
      const account = this.#uploadAccount(this.#contentHash(buffer));
      ids.push(
        await this.#uploadFile(
          account,
          {
            buffer,
            mime: image.mime || 'image/png',
            name: image.name || `image-${Date.now()}.png`,
          },
          signal,
        ),
      );
    }
    return ids;
  }

  /**
   * 通用附件上传：超长上下文拆出来的 .txt 走这里。
   * 和图片共用一套 hash 缓存，同样内容 30 分钟内不重复上传。
   */
  async uploadAttachments(files = [], { signal } = {}) {
    if (!files.length) return [];
    await this.ensureStarted();

    const ids = [];
    for (const file of files) {
      const buffer = file?.buffer;
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new ApiError(400, '附件内容为空', { code: 'invalid_attachment' });
      }
      if (buffer.length > MAX_ATTACHMENT_BYTES) {
        throw new ApiError(400, `附件过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 20MB`, {
          code: 'attachment_too_large',
        });
      }
      // 同图片：按内容 hash 选号，保证同一份内容永远落在同一个账号
      const account = this.#uploadAccount(this.#contentHash(buffer));
      ids.push(
        await this.#uploadFile(
          account,
          {
            buffer,
            mime: file.mime || 'text/plain',
            name: file.name || `context-${Date.now()}.txt`,
          },
          signal,
        ),
      );
    }
    return ids;
  }

  /**
   * 选一个账号做文件上传。
   *
   * 注意：这里**不占用** inflight 名额 —— 上传是一次短请求，用 pick() 拿号却不
   * release 会让该账号的 inflight 只增不减，配了 MAX_INFLIGHT_PER_ACCOUNT 时
   * 几个文件传完就把账号永久锁死。所以只在可用账号里挑，不动 inflight/requests 计数。
   *
   * 传 `hash` 时按内容稳定选号（而不是每次轮询）：
   *  - 同一份内容永远落在同一个账号上，`文件 → 账号` 的归属稳定，缓存才能真正命中；
   *  - 轮询会让同一内容每次换号上传，既浪费请求，缓存也永远 miss，
   *    而且每次都要多一条 `file id → 账号` 的归属记录。
   */
  #uploadAccount(hash) {
    const now = Date.now();
    const usable = (account) => account.cooldownUntil <= now && !account.authFailed;

    if (this.pool.size === 1) {
      if (!this.pool.accounts.length) throw new AuthExpiredError();
      return this.pool.accounts[0];
    }

    // 已经缓存过这份内容：必须回到那个账号，否则 file id 在别的账号下不通
    if (hash) {
      for (const [key, entry] of this.fileCache) {
        if (entry.expiresAt > now && key.endsWith(`:${hash}`)) {
          const index = Number.parseInt(key.slice(0, key.indexOf(':')), 10);
          const owner = this.pool.accounts[index];
          if (owner && usable(owner)) return owner;
        }
      }
      // 按 hash 稳定映射到一个账号；优先在可用的里挑
      const list = this.pool.accounts.filter(usable);
      const pool = list.length ? list : this.pool.accounts;
      let sum = 0;
      for (let i = 0; i < hash.length; i += 1) sum = (sum * 31 + hash.charCodeAt(i)) % 1000003;
      return pool[sum % pool.length];
    }

    const first = this.pool.accounts.find(usable);
    if (first) return first;
    if (!this.pool.accounts.length) throw new AuthExpiredError();
    return this.pool.accounts[0];
  }

  /** 内容 hash（和 #uploadFile 里的缓存 key 用同一套算法） */
  #contentHash(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  async #uploadFile(account, file, signal) {
    const { buffer, mime, name } = file;
    const hash = this.#contentHash(buffer);
    // 同一个文件在不同账号下是两个互不相通的 file id，缓存必须按账号隔离
    const cacheKey = `${account.index}:${hash}`;
    const cached = this.fileCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.id;
    // 原来只在命中时检查过期：长期运行的进程里过期条目永远不删，
    // Map 会随上传次数无限增长。这里在写入前顺手清掉过期项并设上限。
    if (cached) this.fileCache.delete(cacheKey);
    if (this.fileCache.size >= 512) {
      const now = Date.now();
      for (const [key, entry] of this.fileCache) {
        if (entry.expiresAt <= now) this.fileCache.delete(key);
      }
      if (this.fileCache.size >= 512) this.fileCache.delete(this.fileCache.keys().next().value);
    }

    const powHeader = await this.#powHeaderFor(account, UPLOAD_PATH, signal);
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), name);

    // 注意：multipart 不能手动带 content-type，否则 boundary 丢失
    const uploadHeaders = buildUploadHeaders({
      baseUrl: this.baseUrl,
      token: account.token,
      deviceId: account.deviceId,
      profileName: this.config.deepseek.deviceProfile || 'chrome-win',
      locale: 'zh_CN',
      timezoneOffsetSec: -new Date().getTimezoneOffset() * 60,
    });
    const res = await this.#request(account, `${this.baseUrl}${UPLOAD_PATH}`, {
      method: 'POST',
      headers: { ...uploadHeaders, 'x-ds-pow-response': powHeader },
      body: form,
      signal,
    });
    const body = await readJsonSafely(res);
    const id = body?.data?.biz_data?.id;
    if (!id) {
      const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;
      // 同 chat 路径：登录态失效也可能是 HTTP 200 + INVALID_TOKEN
      if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
        throw new AuthExpiredError();
      }
      if (res.status === 429 || /频繁/.test(message)) throw new RateLimitError(message);
      this.log.warn('上传附件失败', { name, message, status: res.status });
      throw new UpstreamError(`上传附件失败：${message}`, { code: 'attachment_upload_failed' });
    }

    this.fileCache.set(cacheKey, { id, expiresAt: Date.now() + FILE_CACHE_TTL_MS });
    // 记下归属：发请求时要按 file id 把账号钉回上传方
    this.fileOwners.set(id, account.index);
    this.log.debug('附件已上传', { name, bytes: buffer.length, account: account.index + 1 });
    return id;
  }

  /* ------------------------------------------------------------------ *
   * 每账号的 PoW / 会话缓存
   * ------------------------------------------------------------------ */

  #headers(account) {
    return buildBrowserHeaders({
      baseUrl: this.baseUrl,
      token: account.token,
      deviceId: account.deviceId,
      profileName: this.config.deepseek.deviceProfile || 'chrome-win',
      locale: 'zh_CN',
      timezoneOffsetSec: -new Date().getTimezoneOffset() * 60,
    });
  }

  async #takeSession(account, signal) {
    const pooled = account.sessionPool.pop();
    const warm = Boolean(pooled);
    const id = pooled || (await this.#createSession(account, signal));
    this.#prewarmSession(account); // 本轮生成期间就把下一轮会话建好
    return { id, warm };
  }

  /**
   * 预建一个会话。
   *
   * 默认是「发射后不管」：调用方正在跑生成，不想它等这个 RTT。
   * 探活需要**结果**（并且要拿到真实错误），所以支持 { wait: true } 同步等待。
   * 会复用池里已有的会话，避免探活把一个好会话浪费掉。
   */
  #prewarmSession(account, { wait = false } = {}) {
    if (this.closed) return wait ? Promise.resolve(null) : undefined;
    if (account.sessionPool.length) {
      return wait ? Promise.resolve(account.sessionPool[account.sessionPool.length - 1]) : undefined;
    }
    const create = () =>
      this.#createSession(account).then((id) => {
        if (!this.closed) account.sessionPool.push(id);
        return id;
      });

    if (wait) return create();

    setTimeout(() => {
      if (this.closed || account.sessionPool.length) return;
      create().catch(() => {});
    }, 0).unref?.();
    return undefined;
  }

  async #createSession(account, signal) {
    const res = await this.#request(account, `${this.baseUrl}/api/v0/chat_session/create`, {
      method: 'POST',
      headers: this.#headers(account),
      body: '{}',
      signal,
    });
    const body = await readJsonSafely(res);
    const session = body?.data?.biz_data?.chat_session;
    if (!session?.id) {
      const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;
      // 同 chat 路径：登录态失效也可能是 HTTP 200 + INVALID_TOKEN
      if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
        throw new AuthExpiredError();
      }
      if (res.status === 429 || /频繁/.test(message)) throw new RateLimitError(message);
      throw new UpstreamError(`创建会话失败：${message}`, { code: 'session_failed' });
    }
    return session.id;
  }

  async #fetchChallenge(account, targetPath = COMPLETION_PATH, signal) {
    const res = await this.#request(account, `${this.baseUrl}/api/v0/chat/create_pow_challenge`, {
      method: 'POST',
      headers: this.#headers(account),
      body: JSON.stringify({ target_path: targetPath }),
      signal,
    });
    const body = await readJsonSafely(res);
    const challenge = body?.data?.biz_data?.challenge;
    if (!challenge) {
      const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;
      // 同 chat 路径：登录态失效也可能是 HTTP 200 + INVALID_TOKEN
      if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
        throw new AuthExpiredError();
      }
      throw new UpstreamError(`获取 PoW 挑战失败：${message}`, {
        code: 'pow_challenge_failed',
      });
    }
    return challenge;
  }

  /**
   * 取一个可用的 PoW header，返回 { header }。
   *
   * 预解结果带 expireAt：如果取用时剩余有效期不足 POW_EXPIRY_SAFETY_MS，
   * 说明 challenge 已过期/即将过期，服务端会拒收，直接丢弃并重新 fetch+solve。
   */
  async #powHeader(account) {
    // 池里的预解件可能全部过期（空闲很久后突然来请求）：挑第一份没过期的，
    // 过期件直接丢掉。原来只看 shift 出来的那一个 —— 若它过期就现场重解，
    // 但池子里剩下那发同样过期，下次请求要再重解一次，等于白解两发。
    let solved = null;
    while (account.powPool.length) {
      const candidate = account.powPool.shift();
      if (powNotExpired(candidate.expireAt)) {
        solved = candidate;
        break;
      }
      this.log.debug(
        `账号 #${account.index + 1} 丢弃已过期的预解 PoW（expire_at=${candidate.expireAt}）`,
      );
    }
    // 池子空了但后台仍在解：那是并发请求共享的结果，直接等它，别再起一发
    if (!solved && account.powPending) {
      try {
        solved = await account.powPending;
      } catch {
        // 共享求解失败，落到下面现场解
      }
    }
    // 取走（或丢弃）后立刻补池：过期场景下这里的补池尤其重要，
    // 否则一次空闲就可能让后续每个请求都退化成现场 fetch+solve。
    this.#prefetchPow(account);
    if (solved && powNotExpired(solved.expireAt)) return { header: solved.header };
    this.log.debug(`账号 #${account.index + 1} 没有可用的预解 PoW，现场获取`);
    return { header: (await this.#solveNew(account)).header };
  }

  #prefetchPow(account) {
    if (this.closed) return;
    // 池子满了就别再解（每个 PoW 都有 expire_at，解太多会白白过期）
    if (account.powPool.length >= POW_POOL_SIZE || account.powPending) return;
    const pending = this.#solveNew(account);
    account.powPending = pending;
    pending
      .then((solved) => {
        if (this.closed) return;
        if (account.powPool.length < POW_POOL_SIZE) account.powPool.push(solved);
      })
      .catch(() => {})
      .finally(() => {
        if (account.powPending === pending) account.powPending = null;
      });
  }

  async #powHeaderFor(account, targetPath, signal) {
    const challenge = await this.#fetchChallenge(account, targetPath, signal);
    const solved = await this.pow.solve({
      challenge: challenge.challenge,
      salt: challenge.salt,
      expireAt: challenge.expire_at,
      difficulty: challenge.difficulty,
    });
    return Buffer.from(
      JSON.stringify({
        algorithm: challenge.algorithm,
        challenge: challenge.challenge,
        salt: challenge.salt,
        answer: solved.answer,
        signature: challenge.signature,
        target_path: challenge.target_path || targetPath,
      }),
    ).toString('base64');
  }

  async #solveNew(account) {
    const challenge = await this.#fetchChallenge(account);
    const solved = await this.pow.solve({
      challenge: challenge.challenge,
      salt: challenge.salt,
      expireAt: challenge.expire_at,
      difficulty: challenge.difficulty,
    });

    const header = Buffer.from(
      JSON.stringify({
        algorithm: challenge.algorithm,
        challenge: challenge.challenge,
        salt: challenge.salt,
        answer: solved.answer,
        signature: challenge.signature,
        target_path: challenge.target_path || COMPLETION_PATH,
      }),
    ).toString('base64');

    this.log.debug(`账号 #${account.index + 1} PoW 已解`, { answer: solved.answer, ms: solved.ms });
    // expire_at 用于取用时判断是否已过期（见 #powHeader）；服务端字段缺失时为 undefined。
    return { header, expireAt: challenge.expire_at };
  }
}

async function readJsonSafely(res) {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

/**
 * 给探活失败分级。
 *
 * 分级的意义在于「能不能据此延长停用」：
 *   auth    token 确实失效（401/403 / AuthExpiredError）→ 维持停用
 *   limited 额度用完（RateLimitError）→ token 有效，**不延长**
 *   unknown 网络 / 上游 5xx / PoW 抖动 → **不延长**
 *
 * 把后两类判成 auth 是很危险的：一次网络抖动就能把一个好号钉死 24 小时，
 * 而这正是探活本身要解决的问题，不能在探活里再造一个。
 */
export function classifyProbeFailure(err) {
  if (err instanceof AuthExpiredError) return 'auth';
  if (err instanceof RateLimitError) return 'limited';
  const status = err?.status;
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'limited';
  if (err?.code === 'deepseek_auth_required') return 'auth';
  if (err?.code === 'deepseek_rate_limited') return 'limited';
  return 'unknown';
}