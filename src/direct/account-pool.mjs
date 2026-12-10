import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { maskProxy, parseProxy } from './proxy.mjs';

/**
 * 风控分数的半衰期：每过一个半衰期，历史事件对风险分的贡献减半。
 *
 * 作用是把「历史限流次数」从**终身累计**变成**近期活跃度**：
 * 一个号三周前被限流两次、之后一直正常，不该继续背着这个包袱；
 * 而十分钟内被限流两次的号，此刻确实高危。
 */
const RISK_HALF_LIFE_MS = 2 * 60 * 60_000;

/** 单次事件的等效风险分（未衰减时） */
const RISK_LIMITED = 15;
const RISK_ERROR = 5;
const RISK_AUTH_FAILED = 100;

/**
 * 账号池。
 *
 * DeepSeek 网页是按「窗口内消息条数」限流的，不是按发送间隔，
 * 所以多准备几个 userToken，撞限流就换下一个，比干等冷却快得多。
 *
 * 每个账号有独立的：门禁（冷却）、PoW 预解、会话预建、设备 ID。
 *
 * 选号策略：纯轮询会让所有号的风险**同步上升**（每个号被打到的概率相等），
 * 所以 pick() 在轮询的基础上优先挑近期风险分低的号 —— 让状态好的号多担一点，
 * 状态差的号自然歇一歇。这是纯排序，不做主动限流，不会挡住任何请求。
 */
export class AccountPool {
  constructor({ tokens, proxies = [], dataDir, logger, maxInflightPerAccount = 0 }) {
    this.log = logger;
    this.dataDir = dataDir;
    /**
     * 每个账号同时在途的请求上限（0 = 不限）。
     *
     * 不加限制时，纯轮询会把**所有**并发请求压到同一个账号上（游标转一圈还是它，
     * 因为它一直"有空"），于是该账号的 PoW 预解/会话预建被抢空、风控集中命中，
     * 而其它账号闲着。有上限时请求会自动摊到还没打满的账号上。
     */
    this.maxInflightPerAccount = Math.max(0, Number(maxInflightPerAccount) || 0);
    this.accounts = tokens.map((token, index) => ({
      index,
      token,
      /**
       * 这个账号的出口代理（null = 直连）。
       *
       * 风控按「出口 IP + 设备 + 账号」关联，几个号共用同一个出口时，
       * 换号本身就成了最明显的特征。所以每个号可以配独立代理，
       * 由 client.mjs 的 #request() 统一使用 —— 建会话 / 取 PoW / 补全 /
       * 上传附件四个请求必须走同一个出口。
       */
      proxy: parseProxySafe(proxies[index], index, this.log),
      /**
       * 这个出口是「人配的」还是「代理池分的」。
       *
       * 区别在于：人配的（auth.json / DEEPSEEK_PROXIES）**永远不被代理池覆盖**；
       * 池子分的可以在刷新时被换掉，失败时也要回报给池子冷却。
       */
      explicitProxy: Boolean(proxies[index]),
      deviceId: loadDeviceId(dataDir, token),
      /** 预解好的 PoW：数组，每个请求取走一个（并发时才能各自拿到，只留一个会立刻被抢空） */
      powPool: [],
      powPending: null,
      sessionPool: [],
      /** 在途请求数，配合 maxInflightPerAccount 做摊分 */
      inflight: 0,
      cooldownUntil: 0,
      limitedCount: 0,
      errorCount: 0,
      lastError: null,
      /** 登录态失效：换 token / 重启进程之前这个号不会再被选中 */
      authFailed: false,
      /**
       * 最近一次失败的种类：'auth' | 'rate_limit' | 'error' | null。
       *
       * 用来在「所有号都在冷却」时给出正确的对外语义 ——
       * 只看 authFailed 标志位是不够的：DeepSeek 的失效 token 返回的是
       * HTTP 200 + `{"code":40003,"msg":"INVALID_TOKEN"}`，这种响应走普通
       * markUnavailable，不会置 authFailed，于是「所有 token 都废了」
       * 被误报成「所有账号都在限流冷却中」，客户端按 Retry-After 白等。
       */
      lastFailureKind: null,
      lastUsedAt: 0,
      requests: 0,
      /**
       * 风险分的事件流：只记「什么时候发生了什么」，分值在读取时按半衰期折算。
       * 只存 { at, weight } 而不是直接累加分数，是为了让「时间衰减」可计算 ——
       * 直接累加的分数无法回溯它是多久以前攒下的。
       */
      riskEvents: [],
      /**
       * 后台探活（见 src/account-monitor.mjs）：
       * 账号被停用后不是死等 24h 或人工重启，而是由探活循环定期复检、
       * 成功就自动恢复。这四个字段全部由探活循环写入。
       */
      probing: false,
      lastProbeAt: 0,
      recovered: 0,
      probeFailures: 0,
    }));
    this.cursor = 0;
    const withProxy = this.accounts.filter((a) => a.proxy).length;
    if (this.accounts.length > 1) {
      this.log.info(
        `账号池已加载 ${this.accounts.length} 个 token` +
          (withProxy ? `（${withProxy} 个配了独立出口代理）` : ''),
      );
    }
  }

  get size() {
    return this.accounts.length;
  }

  /** 这个账号现在能不能接新活 */
  #usable(account, now) {
    if (account.cooldownUntil > now) return false;
    if (this.maxInflightPerAccount > 0 && account.inflight >= this.maxInflightPerAccount) return false;
    return true;
  }

  /**
   * 记一笔风险事件（写入时不做任何计算，只入队）。
   * 事件表按需裁剪：超过 64 条时丢掉最旧的，避免长期运行后无限增长。
   */
  #recordRisk(account, weight, now = Date.now()) {
    account.riskEvents.push({ at: now, weight });
    if (account.riskEvents.length > 64) account.riskEvents.splice(0, account.riskEvents.length - 64);
  }

  /**
   * 读风险分（0–100），按半衰期对每个历史事件做指数衰减。
   *
   * 为什么不是只累加次数：`limitedCount` 是终身累计的，用它做排序会让
   * 一个「早期偶尔撞限流、现在很健康」的号永久排在最后 —— 那是惩罚历史，不是评估风险。
   */
  riskScore(account, now = Date.now()) {
    if (!account) return 0;
    if (account.authFailed) return RISK_AUTH_FAILED;
    let total = 0;
    const decay = Math.LN2 / RISK_HALF_LIFE_MS;
    for (const event of account.riskEvents) {
      total += event.weight * Math.exp(-(now - event.at) * decay);
    }
    return Math.round(Math.min(100, total));
  }

  /**
   * 轮询取一个可用账号；全都不可用就返回 null。
   *
   * 在两个条件下仍保持纯轮询，不引入任何额外行为：
   *   - 池里只有一个号（本来就没有选择余地）；
   *   - 候选号的风险分完全相同（此时排序没有意义）。
   *
   * 多号时从「游标之后的第一个可用」开始，在整轮可用号里挑风险分最低的；
   * 分数相同就保留游标顺序（严格小于比较），轮询的公平性不被破坏。
   */
  pick(now = Date.now()) {
    const start = this.cursor;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < this.accounts.length; i += 1) {
      const account = this.accounts[(start + i) % this.accounts.length];
      if (!this.#usable(account, now)) continue;
      if (this.accounts.length === 1) {
        best = account;
        break;
      }
      const score = this.riskScore(account, now);
      if (score < bestScore) {
        best = account;
        bestScore = score;
      }
    }
    if (!best) return null;
    this.cursor = (best.index + 1) % this.accounts.length;
    best.lastUsedAt = now;
    best.requests += 1;
    best.inflight += 1;
    return best;
  }

  /**
   * 取一个**指定**账号（附件钉号时用），记账语义与 `pick()` 完全一致。
   *
   * 与 `pick()` 的区别只有两条：不检查冷却 / 在途上限，也不动轮询游标 ——
   * 调用方（`DirectEngine#chat`）已经确认过这个号可用，而且**必须**用它
   * （附件是账号私有的，换号会静默丢附件）。
   *
   * 但仍然要记账：以前钉号路径直接拿 `accounts[i]` 用，`requests` / `lastUsedAt` /
   * `inflight` 全都漏掉，控制台的"请求数 / 最近使用"对这类请求是错的，
   * 而且 `finally` 里的 `release()` 配不上对（靠 `Math.max(0, …)` 兜底才没炸）。
   */
  acquire(account, now = Date.now()) {
    if (!account) return null;
    account.lastUsedAt = now;
    account.requests += 1;
    account.inflight += 1;
    return account;
  }

  /**
   * 归还一个账号（请求结束时调用，与 pick / acquire 成对）。
   * 必须在 finally 里调，否则 inflight 只增不减，最终把账号永久锁死。
   */
  release(account) {
    if (!account) return;
    account.inflight = Math.max(0, account.inflight - 1);
  }

  /** 最近的可用时间 */
  nextAvailableAt() {
    if (!this.accounts.length) return 0;
    return Math.min(...this.accounts.map((a) => a.cooldownUntil));
  }

  /** 池里还有没有立刻能用的账号（只看状态，不消耗轮询游标） */
  hasAvailable(now = Date.now()) {
    return this.accounts.some((a) => this.#usable(a, now));
  }

  /** 是否所有账号都因为登录态失效被停用 */
  allAuthFailed() {
    return this.accounts.length > 0 && this.accounts.every((a) => a.authFailed);
  }

  /**
   * 所有账号是不是都因为「登录态失效」在冷却（不只看 authFailed 标志位）。
   *
   * 用来区分「真限流」和「所有 token 都废了」：后者应当报登录态错误 + 提示重新 auth，
   * 而不是 429 让客户端按 Retry-After 白等。
   */
  allAuthUnavailable() {
    if (!this.accounts.length) return false;
    return this.accounts.every((a) => a.authFailed || a.lastFailureKind === 'auth');
  }

  markLimited(account, ms) {
    account.cooldownUntil = Math.max(account.cooldownUntil, Date.now() + ms);
    account.limitedCount += 1;
    account.lastError = '触发限流';
    account.lastFailureKind = 'rate_limit';
    this.#recordRisk(account, RISK_LIMITED);
    const seconds = Math.round(ms / 100) / 10;
    this.log.warn(
      `账号 #${account.index + 1} 触发限流，冷却 ${seconds}s（风险评估 ${this.riskScore(account)}，池内还有 ${
        this.accounts.filter((a) => a !== account && a.cooldownUntil <= Date.now()).length
      } 个可用）`,
    );
  }

  /**
   * 账号级失败（登录态失效 / 上游报错）导致的停用。
   * 冷却期内这个号不会被选中，避免每次请求先撞一次坏号、要靠客户端重发才能换号。
   */
  markUnavailable(account, ms, reason, { authFailed = false, kind = 'error' } = {}) {
    account.cooldownUntil = Math.max(account.cooldownUntil, Date.now() + ms);
    account.errorCount += 1;
    account.lastError = reason;
    account.lastFailureKind = authFailed ? 'auth' : kind;
    if (authFailed) account.authFailed = true;
    this.#recordRisk(account, authFailed ? RISK_AUTH_FAILED : RISK_ERROR);
    const seconds = Math.round(ms / 100) / 10;
    this.log.warn(
      `账号 #${account.index + 1} 不可用（${reason}），停用 ${seconds}s（池内还有 ${
        this.accounts.filter((a) => a !== account && a.cooldownUntil <= Date.now()).length
      } 个可用）`,
    );
  }

  markHealthy(account) {
    account.cooldownUntil = 0;
    account.authFailed = false;
    account.lastError = null;
    account.lastFailureKind = null;
    // 注意：**不清空 riskEvents**。一次成功不能证明历史风险不存在，
    // 真正的恢复是让事件随时间自然衰减（见 riskScore 的半衰期）。
  }

  /* ------------------------------------------------------------------ *
   * 后台探活：给「手工恢复」补上自动路径
   * ------------------------------------------------------------------ */

  /**
   * 挑出值得探活的账号。
   *
   * 只挑**当前不可能被请求选中**的号，这样探活永远不会和正常流量抢同一个号
   * （抢了会白白多消耗一份限流额度，还可能把好号打成冷却）：
   *   - 登录态失效停用的（这是主要的自愈目标，否则要等 24h 或人工重启）
   *   - 冷却中的（探活成功说明它其实已经恢复，可以提前结束冷却）
   *
   * 已经健康的号不探活：它们由真实请求负责验证，多探一次纯浪费额度。
   */
  probeCandidates({ now = Date.now(), includeHealthy = false } = {}) {
    return this.accounts.filter((account) => {
      if (account.probing) return false;
      if (this.maxInflightPerAccount > 0 && account.inflight >= this.maxInflightPerAccount) return false;
      const needsProbe = account.authFailed || account.cooldownUntil > now;
      return includeHealthy || needsProbe;
    });
  }

  /** 标记探活开始，防止同一账号被两轮探活同时抓走 */
  beginProbe(account, now = Date.now()) {
    account.probing = true;
    account.lastProbeAt = now;
  }

  endProbe(account) {
    account.probing = false;
  }

  /**
   * 探活成功：账号从停用/冷却里恢复。
   * 复用 markHealthy 的语义（清冷却、清 authFailed），并把这次恢复记在账号上，
   * 便于 /admin 与日志回答「这个号是不是自己恢复的」。
   */
  markProbeSuccess(account) {
    const wasFailed = account.authFailed || account.cooldownUntil > Date.now();
    this.markHealthy(account);
    account.probeFailures = 0;
    if (wasFailed) {
      account.recovered += 1;
      return true;
    }
    return false;
  }

  /**
   * 探活失败：只累计次数，**不动冷却与 authFailed**。
   *
   * 失败要分级，不能一律判死：限流（说明 token 有效，只是此刻额度用完）
   * 和网络抖动都不该延长停用，否则一次探活抖动就能把好号永久锁在冷却里。
   * 具体的分级判定在 DirectEngine.probe() 里做，这里只负责记账。
   */
  markProbeFailure(account, reason) {
    account.probeFailures += 1;
    if (reason) account.lastError = reason;
    return account.probeFailures;
  }

  status() {
    const now = Date.now();
    return this.accounts.map((a) => ({
      index: a.index + 1,
      token: maskToken(a.token),
      available: a.cooldownUntil <= now,
      cooldownMs: Math.max(0, a.cooldownUntil - now),
      requests: a.requests,
      limited: a.limitedCount,
      errors: a.errorCount,
      lastError: a.lastError,
      authFailed: a.authFailed,
      inflight: a.inflight,
      powReady: a.powPool.length,
      sessionsReady: a.sessionPool.length,
      probing: a.probing,
      lastProbeAt: a.lastProbeAt || null,
      probeFailures: a.probeFailures,
      recovered: a.recovered,
      // 近期风险评估（0–100，历史事件按 2h 半衰期衰减）。选号时优先用低分号。
      risk: this.riskScore(a, now),
      /** 出口代理（已打码，绝不输出密码）；null = 直连 */
      proxy: maskProxy(a.proxy),
    }));
  }

  close() {
    for (const account of this.accounts) {
      account.powPool = [];
      account.powPending = null;
      account.sessionPool = [];
      account.inflight = 0;
    }
  }
}

export function maskToken(token) {
  if (!token) return '(空)';
  if (token.length <= 12) return `${token.slice(0, 3)}***`;
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

/**
 * 解析某个账号的代理；解析失败**不抛**，只 warn 并当作直连。
 *
 * 理由：代理配错（少个端口、写成 SOCKS）是运维常犯的错，但一个坏代理
 * 不该让整个服务起不来 —— 号池里其它号还能干活，控制台上也能看到
 * 「这个号没代理」并去改。真要严格校验，`test/proxy.test.mjs` 直接测 parseProxy。
 */
function parseProxySafe(raw, index, log) {
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    return parseProxy(raw);
  } catch (err) {
    log.warn(`账号 #${index + 1} 的代理配置无效，按直连处理：${err.message}`);
    return null;
  }
}

function loadDeviceId(dataDir, token) {
  const id = crypto.createHash('sha256').update(token).digest('hex').slice(0, 10);
  const file = path.join(dataDir, `device-${id}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof saved.deviceId === 'string' && saved.deviceId.length > 8) return saved.deviceId;
  } catch {
    /* 新建 */
  }
  const deviceId = crypto.randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ deviceId }, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* 写不了就算了 */
  }
  return deviceId;
}
