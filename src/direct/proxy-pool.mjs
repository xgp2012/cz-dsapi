import fs from 'node:fs';
import path from 'node:path';

import { maskProxy, parseProxy } from './proxy.mjs';
import { parseProxyList } from './proxy-list.mjs';
import { parseSubscription } from './subscription.mjs';

// 老调用方（测试、脚本）一直从 proxy-pool 里拿 parseProxyList，保持兼容
export { parseProxyList };

/**
 * 代理池：从「列表来源」拉一批代理，探活后分给号池里的账号。
 *
 * ## 它解决什么
 *
 * 手工给每个号配一个代理，账号一多就变成运维负担；而且代理会死，死了要人工换。
 * 池子做三件事：**定期拉列表 → 探活 → 稳定分配**。
 *
 * ## 它不解决什么（重要）
 *
 * 池子**不会**让"公共免费代理"变得可用。免费代理列表的真实情况是：
 *   - 存活率极低（大量条目连不上，或者连上就断），
 *   - 出口 IP 早已被打烂，风控看到的是"一堆代理 IP 在轮流访问同一个账号"，
 *     比固定家宽 IP 更像机器人 —— 也就是**更容易被封**，与防封目标相反；
 *   - 稳定性差到会让「同一账号的四个请求走同一出口」这条不变量（I12）频繁失效。
 *
 * 所以默认**不内置任何公共列表地址**。`sources` 必须由部署者自己给：
 * 自建代理、付费代理商的 API、内网清单都行。文档里写清了这一点（§6.7）。
 *
 * ## 分配策略：稳定优先，失败才换
 *
 * `assign(index)` 用 `healthy[index % healthy.length]` —— 同一个号在池子不变时
 * **永远拿到同一个出口**。这是刻意的：出口 IP 频繁变化本身就是风控特征
 * （和 §16.11 里"设备画像长期自洽"同一个理由）。只有该代理冷却时才顺延到下一个。
 */

/** 把 skipped 计数变成人能读的一行，例如 `ss×12、vmess×3` */
function formatSkipped(skipped) {
  return Object.entries(skipped)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${type}×${count}`)
    .join('、');
}

export class ProxyPool {
  /**
   * @param {{
   *   sources: string[],                    // http(s) URL 或本地文件路径
   *   inline?: string[],                    // 直接粘贴的代理
   *   headers?: Record<string,string>,      // 拉取时带的请求头（可选）
   *   probe: (proxy: object) => Promise<{ok: boolean, ms: number, error?: string}>,
   *   logger: object,
   *   refreshMs?: number,
   *   maxSize?: number,
   *   probeConcurrency?: number,
   *   fetchImpl?: typeof fetch,
   *   onRefresh?: () => void,
   * }} options
   */
  constructor({
    sources = [],
    inline = [],
    headers = {},
    probe,
    logger,
    refreshMs = 15 * 60_000,
    maxSize = 50,
    probeConcurrency = 6,
    fetchImpl = globalThis.fetch,
    onRefresh = null,
  }) {
    this.sources = sources.filter(Boolean);
    /** 直接粘贴的代理（每行一个）：容器里不需要挂载文件，也不用改 compose */
    this.inline = inline.filter(Boolean);
    /** 拉取订阅时的请求头（有些服务商的 API 要 token） */
    this.headers = headers;
    this.probe = probe;
    this.log = logger;
    this.refreshMs = Math.max(60_000, Number(refreshMs) || 15 * 60_000);
    this.maxSize = Math.max(1, Number(maxSize) || 50);
    this.probeConcurrency = Math.max(1, Number(probeConcurrency) || 6);
    this.fetchImpl = fetchImpl;
    /** 刷新成功后回调（引擎用它把新出口分给账号） */
    this.onRefresh = onRefresh;

    /** 最近一次刷新得到的可用代理（按探活耗时升序，快的优先） */
    this.healthy = [];
    /** 冷却中的代理：label → 恢复时间戳 */
    this.cooldowns = new Map();
    /** 粘性分配：账号下标 → 出口 label（刷新后仍然保留，见 assign） */
    this.assignments = new Map();
    /** 诊断：上次刷新拉了多少、探活通过多少、失败原因 */
    this.lastRefreshAt = 0;
    this.lastError = null;
    this.candidates = 0;
    /** 被跳过的节点类型计数（Clash 里的 ss/vmess 用不了，要让人看见） */
    this.skipped = {};
    /** 上次刷新识别出的格式：clash / list / unknown（诊断用） */
    this.lastKind = null;
    /** proxy-providers 里展开的 url 数量 */
    this.providers = 0;
    this.timer = null;
    this.refreshing = null;
  }

  get enabled() {
    return this.sources.length > 0 || this.inline.length > 0;
  }

  /** 拉列表 → 去重 → 限量 → 探活 → 更新 healthy */
  async refresh() {
    if (!this.enabled) return { ok: false, reason: 'no_sources' };
    // 并发调用共享同一次刷新，别把同一个列表拉两遍
    if (this.refreshing) return this.refreshing;

    this.refreshing = (async () => {
      const startedAt = Date.now();
      const candidates = [];
      const errors = [];

      // 先放"直接粘贴"的那批：它们不需要网络，来源挂了也照样能用
      candidates.push(...parseProxyList(this.inline.join('\n')));

      const skipped = new Map();
      const kinds = new Set();
      /** 从 proxy-providers 收集到的二级 url（只展开一层，避免订阅互相引用打成环） */
      const providerUrls = new Set();

      const absorb = (parsed) => {
        candidates.push(...parsed.proxies);
        kinds.add(parsed.kind);
        for (const [type, count] of parsed.skipped) {
          skipped.set(type, (skipped.get(type) ?? 0) + count);
        }
        for (const url of parsed.providers) providerUrls.add(url);
      };

      for (const source of this.sources) {
        try {
          const text = await this.#readSource(source);
          absorb(parseSubscription(text));
        } catch (err) {
          errors.push(`${source}: ${err.message}`);
        }
      }

      // proxy-providers：Clash 配置里常见的间接层（配置本身不含节点，只有 url）
      const providers = [...providerUrls].filter((url) => !this.sources.includes(url)).slice(0, 5);
      for (const url of providers) {
        try {
          const text = await this.#readSource(url);
          candidates.push(...parseSubscription(text).proxies);
        } catch (err) {
          errors.push(`${url}: ${err.message}`);
        }
      }
      this.providers = providers.length;
      this.skipped = Object.fromEntries(skipped);
      this.lastKind = kinds.size ? [...kinds].join('+') : null;
      if (providerUrls.size > providers.length) {
        errors.push(`proxy-providers 超过 5 个，只展开了前 ${providers.length} 个`);
      }

      const unique = [...new Set(candidates)].slice(0, this.maxSize);
      this.candidates = unique.length;

      const parsed = [];
      for (const raw of unique) {
        try {
          parsed.push(parseProxy(raw));
        } catch (err) {
          errors.push(`${raw}: ${err.message}`);
        }
      }

      const results = [];
      await this.#forEachLimited(parsed, this.probeConcurrency, async (proxy) => {
        const res = await this.probe(proxy).catch((err) => ({ ok: false, error: err.message }));
        if (res.ok) results.push({ proxy, ms: res.ms ?? 0 });
      });

      results.sort((a, b) => a.ms - b.ms);
      const before = this.healthy.length;
      this.healthy = results.map((r) => r.proxy);
      this.lastRefreshAt = Date.now();
      this.lastError = errors.length ? errors.slice(0, 5).join('；') : null;

      this.log.info(
        `代理池刷新完成：候选 ${this.candidates} 个，可用 ${this.healthy.length} 个` +
          `（${Date.now() - startedAt}ms）` +
          (this.lastKind ? `，格式 ${this.lastKind}` : '') +
          (Object.keys(this.skipped).length ? `，跳过 ${formatSkipped(this.skipped)}` : ''),
      );
      if (!this.healthy.length && this.candidates) {
        this.log.warn('代理池里没有可用代理，账号会回落到直连（等于所有号共用本机出口）');
      } else if (before === 0 && this.healthy.length) {
        this.log.info(`代理池首次可用：${this.healthy.length} 个出口`);
      }
      if (this.lastError) this.log.warn(`代理池部分来源失败：${this.lastError}`);
      try {
        this.onRefresh?.();
      } catch (err) {
        this.log.warn(`代理池刷新回调失败：${err.message}`);
      }
      return { ok: true, healthy: this.healthy.length, candidates: this.candidates };
    })().finally(() => {
      this.refreshing = null;
    });

    return this.refreshing;
  }

  async #readSource(source) {
    if (/^https?:\/\//i.test(source)) {
      // 注意：这是**部署者配置**的地址，不是客户端可控输入，所以不走 net-guard
      // 的私网拦截（内网自建清单是合理用法）。风险与 baseUrl 同级。
      const res = await this.fetchImpl(source, {
        headers: this.headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    }
    return fs.readFileSync(path.resolve(source), 'utf8');
  }

  async #forEachLimited(items, limit, fn) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        await fn(items[index]);
      }
    });
    await Promise.all(workers);
  }

  /**
   * 给第 index 个账号分配出口。**粘性**：一旦分过，就记住它，直到那个出口消失或冷却。
   *
   * 为什么不能用「按下标取模」：`healthy` 是按探活耗时排序的，一次刷新（某个代理变快/变慢，
   * 或者新加了一个）就会让所有账号的出口集体换一遍。出口 IP 频繁变化本身就是风控特征，
   * 那样等于把"每号独立出口"做成了"每轮换一次出口"，比不配代理还糟。
   *
   * 所以：先看记忆里的分配还在不在 → 在就用它；不在（被剔除/冷却）才重新挑一个
   * **当前分到账号最少**的（同分按 label 排序，保证确定性），并记住。
   */
  assign(index, now = Date.now()) {
    if (!this.healthy.length) return null;

    const usable = (proxy) => (this.cooldowns.get(proxy.label) ?? 0) <= now;
    const previous = this.assignments.get(index);
    if (previous) {
      const kept = this.healthy.find((proxy) => proxy.label === previous);
      if (kept && usable(kept)) return kept;
    }

    // 每个出口当前被分给了几个账号（用于尽量摊开）
    const load = new Map();
    for (const label of this.assignments.values()) load.set(label, (load.get(label) ?? 0) + 1);

    const candidates = this.healthy.filter(usable);
    if (!candidates.length) return null; // 全在冷却

    let best = null;
    let bestLoad = Infinity;
    for (const proxy of [...candidates].sort((a, b) => a.label.localeCompare(b.label))) {
      const count = load.get(proxy.label) ?? 0;
      if (count < bestLoad) {
        best = proxy;
        bestLoad = count;
      }
    }

    if (best) this.assignments.set(index, best.label);
    return best;
  }

  /** 某个出口失败：冷却一段时间（默认 5 分钟），下次刷新前不再分给它 */
  markFailed(proxy, ms = 5 * 60_000) {
    if (!proxy) return;
    this.cooldowns.set(proxy.label, Date.now() + ms);
  }

  start() {
    if (!this.enabled || this.timer) return;
    // 启动即刷新一次；之后定时。unref 保证不阻止进程退出（和探活循环一致）。
    this.refresh().catch((err) => this.log.warn(`代理池首次刷新失败：${err.message}`));
    this.timer = setInterval(() => {
      this.refresh().catch((err) => this.log.warn(`代理池刷新失败：${err.message}`));
    }, this.refreshMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    const now = Date.now();
    return {
      enabled: this.enabled,
      sources: this.sources.length,
      inline: this.inline.length,
      candidates: this.candidates,
      healthy: this.healthy.length,
      cooling: [...this.cooldowns.values()].filter((until) => until > now).length,
      lastRefreshAt: this.lastRefreshAt || null,
      lastError: this.lastError,
      refreshMs: this.refreshMs,
      /** 上次拉到的配置是什么格式（clash / list / clash+base64…） */
      kind: this.lastKind,
      /** 跳过了哪些类型的节点（ss/vmess 之类，我们用不了） */
      skipped: this.skipped,
      /** proxy-providers 展开的二级订阅数 */
      providers: this.providers,
      // 只暴露打码后的出口，凭据不出网
      proxies: this.healthy.slice(0, 20).map((proxy) => maskProxy(proxy)),
    };
  }
}
