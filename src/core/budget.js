/**
 * Cloudflare Workers 免费版子请求（Subrequest）预算管理器
 *
 * 背景：
 * - Cloudflare Workers 免费版单次请求/Cron 最多发起 50 次外部 fetch；
 * - 超过 50 次会直接抛出 Too many subrequests，导致剩余账号与通知全部中断；
 * - 通过软上限（默认 42，给通知留出 8 次安全垫）+ 公平轮转，可让多账号在多次 Cron 中稳定推进。
 */

export const DEFAULT_FREE_SOFT_LIMIT = 42;
export const RESERVE_FOR_NOTIFY = 4;

export class BudgetExhaustedError extends Error {
  constructor(used, limit) {
    super(`子请求预算已用尽 (${used}/${limit})，剩余账号留到下一轮继续`);
    this.name = 'BudgetExhaustedError';
    this.code = 'BUDGET_EXHAUSTED';
    this.used = used;
    this.limit = limit;
  }
}

export class SubrequestBudget {
  constructor(limit = DEFAULT_FREE_SOFT_LIMIT, { reserveForNotify = RESERVE_FOR_NOTIFY } = {}) {
    const parsed = Number(limit);
    this.limit = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_FREE_SOFT_LIMIT;
    this.reserveForNotify = Math.max(0, Math.min(Math.floor(reserveForNotify), this.limit));
    this.used = 0;
  }

  static fromEnv(env, { reserveForNotify = RESERVE_FOR_NOTIFY } = {}) {
    const raw = env?.CF_SUBREQUEST_LIMIT;
    const n = raw != null && String(raw).trim() !== '' ? Number(raw) : DEFAULT_FREE_SOFT_LIMIT;
    return new SubrequestBudget(n, { reserveForNotify });
  }

  /** 总剩余次数（含通知预留） */
  totalRemaining() {
    return Math.max(0, this.limit - this.used);
  }

  /** 业务可用剩余次数（扣除通知预留） */
  remaining() {
    return Math.max(0, this.limit - this.reserveForNotify - this.used);
  }

  /** 是否还够执行需要 need 次请求的任务 */
  canAfford(need = 1, { forNotify = false } = {}) {
    const avail = forNotify ? this.totalRemaining() : this.remaining();
    return avail >= need;
  }

  /** 消耗 1 次预算（不抛异常版本，返回是否允许发出） */
  consume(count = 1, { forNotify = false } = {}) {
    if (!this.canAfford(count, { forNotify })) return false;
    this.used += count;
    return true;
  }

  /** 消耗预算，不够时抛出 BudgetExhaustedError */
  acquire(count = 1, { forNotify = false } = {}) {
    if (!this.consume(count, { forNotify })) {
      throw new BudgetExhaustedError(this.used, this.limit);
    }
  }

  snapshot() {
    return {
      used: this.used,
      limit: this.limit,
      remaining: this.remaining(),
      totalRemaining: this.totalRemaining(),
    };
  }
}

/**
 * 公平轮转排序：优先未跑过的，其次按上次运行时间戳从早到晚，最后保持原索引顺序
 */
export function sortForRotation(accounts, timeField = 'lastRun') {
  return accounts
    .map((acct, idx) => ({ acct, idx }))
    .sort((a, b) => {
      const ta = Number(a.acct?.[timeField] || 0);
      const tb = Number(b.acct?.[timeField] || 0);
      if (ta !== tb) return ta - tb;
      return a.idx - b.idx;
    })
    .map((x) => x.acct);
}
