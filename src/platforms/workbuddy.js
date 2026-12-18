/**
 * 模块二：WorkBuddy —— 支持国内版 (copilot.tencent.com) 与 AI 国际版 (www.workbuddy.ai)
 *
 * 融合特性：
 * - 来自 workbuddy-trae-checkin：微信扫码登录、refreshToken 自动轮换、KV 加密隔离
 * - 来自 workbuddy-auto-signin (signin.py)：
 *   1. WorkBuddy AI 国际版支持 (www.workbuddy.ai)
 *   2. 签到 HTTP 429 "请求处理中" 自动回查、已签正则兜底、非签到季识别
 *   3. 成长中心 11 步全套自动化：
 *      旅行收礼 → 桌面/小程序任务接单与领奖 → 等级任务 → 新手礼包/补偿 →
 *      官方横幅与活动页领奖 → 断登自动补登 → 连登三档兑换 → 盲盒抽奖 →
 *      能量开 Buddy 盲盒 → 派出 Buddy 旅行 → 能量/连签/真实余额汇总
 *   4. 免费版 Cloudflare Workers 子请求预算感知（按阶段检查剩余配额，安全收尾绝不爆 50 次上限）
 */

import {
  bjDate,
  bjDateTime,
  jwtClaims,
  openRecord,
  randomId,
  sealRecord,
} from '../core/crypto.js';
import { createAccountStore } from '../core/kv.js';
import { BudgetExhaustedError, sortForRotation } from '../core/budget.js';
import { jsonResponse, readJsonBody, sleep, trackedFetch } from '../core/http.js';

export const EDITIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    endpoint: 'https://copilot.tencent.com',
    domain: 'copilot.tencent.com',
  },
  ai: {
    key: 'ai',
    name: 'AI 国际版',
    endpoint: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
  },
};

export function editionOf(key) {
  return String(key || '').toLowerCase() === 'ai' ? EDITIONS.ai : EDITIONS.cn;
}

const HKDF_INFO = 'wb-signin/v1/account';
const store = createAccountStore('wb:', HKDF_INFO);

const MINIPROGRAM_HEADERS = { 'X-Client-Platform': 'miniprogram' };
const DEFAULT_CAMPAIGN_CODES = ['campaign_reporter_2026'];
const CAMPAIGN_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAKEUP_MAX_PER_RUN = 1;
const CLAIM_IN_FLIGHT_WAIT_MS = 1800;

const REDEEM_REWARDS = {
  '7d': '+2 能量 +1 补登卡 +1 次抽奖',
  '14d': '+50 积分 +3 能量 +1 补登卡 +1 次抽奖',
  '28d': '+150 积分 +5 能量 +1 补登卡 +1 次抽奖',
};

const REDEEM_TIERS = [
  ['7d', 'starter', '入门', 7],
  ['14d', 'advanced', '进阶', 14],
  ['28d', 'legendary', '巅峰', 28],
];

/* ---- 通用数据挖掘与判断工具（对齐 signin.py） ---- */

export function dig(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  const d = obj.data;
  if (d && typeof d === 'object' && key in d && d[key] !== undefined && d[key] !== null) {
    return d[key];
  }
  return undefined;
}

export function asInt(v, fallback = 0) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fallback;
}

function firstInt(body, key, fallback = 0) {
  const v = dig(body, key);
  if (v !== undefined && v !== null) return asInt(v, asInt(fallback, 0));
  return asInt(fallback, 0);
}

function fmtCredit(v) {
  const n = Number(v);
  return Number.isFinite(n) ? (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : String(Math.round(n * 100) / 100)) : String(v);
}

function formatCreditBalance(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  if (Math.abs(n - Math.round(n)) < 1e-6) return Math.round(n);
  return Math.round(n * 100) / 100;
}

function safeRouteToken(val) {
  return typeof val === 'string' && CAMPAIGN_CODE_RE.test(val);
}

function clientToken(prefix = 'u') {
  return `${prefix}-${crypto.randomUUID()}`;
}

function apiSuccess(status, body) {
  if (status < 200 || status >= 300) return false;
  if (!body || typeof body !== 'object') return false;
  if ('code' in body && body.code !== 0 && body.code !== '0' && body.code !== undefined && body.code !== null) {
    return false;
  }
  if ('success' in body && body.success === false) return false;
  return true;
}

function taskProgressDone(task) {
  const prog = task?.progress;
  if (!prog || typeof prog !== 'object') return false;
  const target = asInt(prog.target, 0);
  const cur = asInt(prog.current, 0);
  return target > 0 && cur >= target;
}

function isAlreadyCheckedIn(status, body) {
  if (body == null) return status >= 200 && status < 300;
  if (!((status >= 200 && status < 300) || status === 400) || typeof body !== 'object') return false;
  if (body.code === 10001 && !isClaimInFlight(status, body)) {
    const m = String(body.msg || '').trim();
    if (!m || /已签|已领|重复签到/.test(m)) return true;
  }
  const msg = body.msg;
  return (
    typeof msg === 'string' &&
    /^(?:您|你)?(?:今日|今天)?(?:已经|已)(?:签到(?:过)?|签过|打卡(?:过)?)(?:了)?(?:$|[。！!，,；;\s])/.test(msg.trim())
  );
}

function isClaimInFlight(status, body) {
  if (status !== 429 || !body || typeof body !== 'object' || body.code !== 10001) return false;
  const msg = String(body.msg || '').trim();
  return msg === '请求处理中' || msg === '请求处理中，请勿重复操作';
}

function isUnknownTier(status, body) {
  if (status !== 400 || !body || typeof body !== 'object') return false;
  const msg = String(body.msg || body.error || '').toLowerCase();
  return msg.includes('unknown tier') || msg.includes('invalid tier');
}

function isTierLocked(status, body) {
  if (status !== 403 || !body || typeof body !== 'object') return false;
  const msg = String(body.msg || body.error || '').toLowerCase();
  return msg.includes('streak') || msg.includes('连登') || msg.includes('天数不足') || msg.includes('locked') || msg.includes('not enough');
}

function isNoChance(msg) {
  const s = String(msg || '').toLowerCase();
  return s.includes('no chance') || s.includes('无抽奖') || s.includes('次数不足') || s.includes('insufficient');
}

function fmtEta(arriveAt, serverNow) {
  const left = Number(arriveAt) - Number(serverNow);
  if (!Number.isFinite(left)) return '';
  if (left <= 0) return '，已到达待领取';
  const mins = Math.round(left / 60);
  if (mins < 60) return `，约 ${Math.max(1, mins)} 分钟后回`;
  return `，约 ${(left / 3600).toFixed(1)} 小时后回`;
}

function redeemRewardDesc(body, tier) {
  const bits = [];
  const credit = asInt(dig(body, 'credit_granted'), 0);
  const energy = asInt(dig(body, 'energy_granted'), 0);
  const cards = asInt(dig(body, 'cards_granted'), 0);
  const chances = asInt(dig(body, 'chances_granted'), 0);
  if (credit) bits.push(`+${fmtCredit(credit)} 积分`);
  if (energy) bits.push(`+${fmtCredit(energy)} 能量`);
  if (cards) bits.push(`+${fmtCredit(cards)} 补登卡`);
  if (chances) bits.push(`+${fmtCredit(chances)} 次抽奖`);
  return bits.length ? `（${bits.join(' ')}）` : `（${REDEEM_REWARDS[tier] || '奖励已到账'}）`;
}

/**
 * 严格计算当月可补登断点日期（100% 对齐 signin.py _makeup_candidates 规则）
 * - 仅取当月、严格早于服务端 today、不早于 launch_date 与 2026-06-17、score === 0 且未在 makeup_dates 中
 * - 任意结构异常直接抛错停止，绝不盲目消耗补登卡
 */
export function selectMakeupCandidates(streakBody, heatmapBody) {
  const parseIso = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      throw new Error('补登日期格式无效');
    }
    const t = Date.parse(v + 'T00:00:00Z');
    if (!Number.isFinite(t)) throw new Error('补登日期无法解析');
    return v;
  };
  const todayObj = dig(heatmapBody, 'today');
  if (!todayObj || typeof todayObj !== 'object') throw new Error('活跃日历缺少服务端日期');
  const today = parseIso(todayObj.date);
  const launch = parseIso(dig(streakBody, 'launch_date'));
  const monthStart = today.slice(0, 8) + '01';
  const floorDate = '2026-06-17';
  const start = [monthStart, launch, floorDate].sort().at(-1);

  const streak = dig(streakBody, 'streak');
  if (!streak || typeof streak !== 'object') throw new Error('连登状态格式无效');
  const madeUpRaw = streak.makeup_dates ?? [];
  if (!Array.isArray(madeUpRaw)) throw new Error('已补登记录格式无效');
  const madeUp = new Set(madeUpRaw.map(parseIso));

  const cells = dig(heatmapBody, 'cells');
  if (!Array.isArray(cells)) throw new Error('活跃日历缺少日期列表');
  const scores = new Map();
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object') throw new Error('活跃日历记录格式无效');
    const day = parseIso(cell.date);
    const score = cell.score;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) {
      throw new Error('活跃日历分数无效');
    }
    if (scores.has(day) && scores.get(day) !== score) {
      throw new Error('活跃日历同一日期的记录冲突');
    }
    scores.set(day, score);
  }
  const out = [];
  for (const [day, score] of scores.entries()) {
    if (day >= start && day < today && score === 0 && !madeUp.has(day)) {
      out.push(day);
    }
  }
  return out.sort().reverse();
}

/* ---- HTTP 与鉴权 ---- */

function buildHeaders(at, acct) {
  const ed = editionOf(acct?.edition);
  const h = {
    Accept: 'application/json',
    Authorization: `Bearer ${at}`,
    'Content-Type': 'application/json',
    'User-Agent': 'WorkBuddy',
    'X-Domain': ed.domain,
  };
  const uid = String(acct?.uid || '').trim();
  if (uid) h['X-User-Id'] = uid;
  const ent = String(acct?.enterpriseId || '').trim();
  if (ent) {
    h['X-Enterprise-Id'] = ent;
    h['X-Tenant-Id'] = ent;
  }
  return h;
}

async function wbRequest(ed, path, { method = 'POST', headers = {}, body, timeout = 15000, budget, fetchImpl } = {}) {
  const url = path.startsWith('http') ? path : ed.endpoint + path;
  return trackedFetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'WorkBuddy',
      ...headers,
    },
    body: method === 'GET' ? undefined : body === undefined ? '{}' : body,
    timeout,
    budget,
    fetchImpl,
  });
}

async function refreshTokens(ed, refreshToken, ctx = {}) {
  const r = await wbRequest(ed, '/v2/plugin/auth/token/refresh', {
    method: 'POST',
    headers: {
      'X-Refresh-Token': refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
      'X-Domain': ed.domain,
    },
    ...ctx,
  });
  if (r.json?.code !== 0 || !r.json?.data?.accessToken) {
    const err = new Error(`刷新令牌失败 code=${r.json?.code} ${r.json?.msg ?? ''} (HTTP ${r.status})`.trim());
    err.code = r.json?.code;
    err.fatal = r.status === 401 || r.status === 403 || (r.json?.code != null && r.json?.code !== 0);
    throw err;
  }
  const d = r.json.data;
  return {
    accessToken: d.accessToken,
    refreshToken: d.refreshToken || refreshToken,
    uid: String(d.uid || d.userId || d.user_id || '').trim(),
    enterpriseId: String(d.enterpriseId || d.enterprise_id || '').trim(),
    expiresIn: Number(d.expiresIn) || 0,
  };
}

async function requestLoginState(ed, ctx = {}) {
  const r = await wbRequest(ed, '/v2/plugin/auth/state?platform=workbuddy', {
    method: 'POST',
    headers: {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
      'X-Domain': ed.domain,
    },
    ...ctx,
  });
  if (r.json?.code !== 0 || !r.json?.data?.state) {
    throw new Error(`申请登录态失败 code=${r.json?.code} ${r.json?.msg ?? ''} (HTTP ${r.status})`);
  }
  return { state: r.json.data.state, authUrl: r.json.data.authUrl };
}

async function pollLoginToken(ed, state, ctx = {}) {
  const r = await wbRequest(ed, `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
    method: 'GET',
    headers: {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
      'X-Domain': ed.domain,
    },
    ...ctx,
  });
  if (r.json?.code === 11217) return { pending: true };
  if (r.json?.code === 0 && r.json?.data?.accessToken) return { tokens: r.json.data };
  throw new Error(`轮询登录结果失败 code=${r.json?.code} ${r.json?.msg ?? ''} (HTTP ${r.status})`);
}

/** 查询账号昵称 + uid + enterpriseId（尽量取，取不到不阻断主流程） */
async function fetchProfile(ed, at, ctx = {}) {
  try {
    const r = await wbRequest(ed, '/v2/accounts', {
      method: 'GET',
      headers: { Authorization: `Bearer ${at}`, 'X-Domain': ed.domain },
      ...ctx,
    });
    const list = r.json?.data?.accounts ?? r.json?.data;
    const first = Array.isArray(list) ? list[0] : list && typeof list === 'object' ? list : null;
    if (!first) return {};
    return {
      nickname: String(first.nickname ?? first.nickName ?? first.name ?? '').trim(),
      uid: String(first.uid ?? first.userId ?? first.user_id ?? first.id ?? '').trim(),
      enterpriseId: String(first.enterpriseId ?? first.enterprise_id ?? '').trim(),
    };
  } catch {
    return {};
  }
}

async function fetchRemainingCredits(ed, headers, ctx = {}) {
  if (ctx.budget && !ctx.budget.canAfford(1)) return null;
  try {
    const r = await wbRequest(ed, '/billing/meter/get-user-resource-summary', {
      method: 'POST',
      headers,
      body: {},
      ...ctx,
    });
    if (apiSuccess(r.status, r.json)) {
      return formatCreditBalance(dig(r.json, 'TotalCredits'));
    }
  } catch {
    /* 只读展示字段，失败静默 */
  }
  return null;
}

/* ---- 成长中心全套自动化（11 个阶段） ---- */

export async function runGrowth(ed, headers, { env, budget = null, fetchImpl } = {}) {
  const base = '/v2/activity/growth';
  const ctx = { budget, fetchImpl };
  const get = (path, h = headers) => wbRequest(ed, path, { method: 'GET', headers: h, ...ctx });
  const post = (path, payload = {}, h = headers) => wbRequest(ed, path, { method: 'POST', headers: h, body: payload, ...ctx });

  const canRun = (need = 1) => !budget || budget.canAfford(need);

  const parts = [];
  let creditsGained = 0;
  let failures = 0;
  let hardFailures = 0;
  let successes = 0;
  let partial = false;
  const pendingActivities = [];

  const isAuthErr = (status) => status === 401 || status === 403;
  const stopForAuth = (status, step) => ({
    ok: false,
    authError: status === 401 ? 'token_dead' : 'forbidden',
    step,
    creditsGained,
    report: [...parts, `${step}被拒绝（HTTP ${status}）`].join('；'),
    idle: false,
    partial: false,
    failures: failures + 1,
  });

  const noteHttp = (r, label, required = false) => {
    if (r.status >= 200 && r.status < 300 && (!required || apiSuccess(r.status, r.json))) {
      return false;
    }
    const detail = String(r.json?.error || r.json?.msg || `HTTP ${r.status}`);
    parts.push(`${label}失败：${detail}`);
    if (required || r.status >= 500) {
      failures++;
      hardFailures++;
    }
    return true;
  };

  // --- 1. Buddy 旅行：先领礼物，最后才派出 ---
  let travel = null;
  let dailyLimit = false;
  if (!canRun(1)) {
    return {
      ok: true,
      creditsGained: 0,
      report: '子请求预算不足，成长中心留到下一轮继续',
      idle: false,
      partial: true,
      failures: 0,
    };
  }
  try {
    const sr = await get(base + '/buddy/travel/status');
    if (isAuthErr(sr.status)) return stopForAuth(sr.status, '查旅行状态');
    if (!noteHttp(sr, '查旅行状态', true)) {
      const state = dig(sr.json, 'state');
      if (state === 'idle' || state === 'traveling' || state === 'arrived') {
        travel = state;
        dailyLimit = Boolean(dig(sr.json, 'daily_limit_reached'));
      } else {
        parts.push('旅行状态无法识别，跳过开 Buddy 与派出');
        failures++;
        hardFailures++;
      }
    }
    if (travel === 'arrived' && canRun(1)) {
      const recordId = dig(sr.json, 'record_id');
      const cr = await post(base + '/buddy/travel/claim', { record_id: recordId });
      if (isAuthErr(cr.status)) return stopForAuth(cr.status, '领旅行礼物');
      if (apiSuccess(cr.status, cr.json) && dig(cr.json, 'reward_credit') !== undefined) {
        const got = asInt(dig(cr.json, 'reward_credit'), 0);
        creditsGained += got;
        parts.push(`领旅行礼物 +${fmtCredit(got)} 积分`);
        successes++;
        travel = 'idle';
      } else {
        parts.push(`领旅行礼物失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
        failures++;
        if (cr.status >= 500) hardFailures++;
      }
    }
    if (travel === 'idle' && dailyLimit) {
      parts.push('今日旅行名额已用完');
    } else if (travel === 'traveling') {
      const loc = dig(sr.json, 'location');
      const locName = loc && typeof loc === 'object' ? loc.name || '?' : '?';
      parts.push(`Buddy 旅行中（${locName}${fmtEta(dig(sr.json, 'arrive_at'), dig(sr.json, 'server_now'))}）`);
    }
  } catch (e) {
    if (e instanceof BudgetExhaustedError) {
      partial = true;
    } else {
      parts.push(`旅行模块异常：${e.message}`);
      failures++;
      hardFailures++;
    }
  }

  // --- 2. 多端任务领奖（桌面 + 小程序去重） ---
  const attemptedAccepts = new Set();
  const attemptedClaims = new Set();
  const pendingTaskHints = new Map();
  const mpHeaders = { ...headers, ...MINIPROGRAM_HEADERS };
  const channels = [
    ['桌面', headers, false],
    ['小程序', mpHeaders, true],
  ];

  for (const [chLabel, chHeaders, isOptional] of channels) {
    if (!canRun(1)) {
      partial = true;
      break;
    }
    try {
      const tr = await get(base + '/tasks', chHeaders);
      if (isOptional && (tr.status === 400 || tr.status === 403 || tr.status === 404)) continue;
      if (isAuthErr(tr.status)) return stopForAuth(tr.status, `查${isOptional ? chLabel : ''}任务列表`);
      if (!noteHttp(tr, `查${isOptional ? chLabel : ''}任务列表`, tr.status >= 200 && tr.status < 300)) {
        const rawTasks = Array.isArray(dig(tr.json, 'tasks')) ? dig(tr.json, 'tasks') : [];
        const tasks = rawTasks.filter((t) => t && typeof t === 'object' && safeRouteToken(t.task_code));
        const titles = Object.fromEntries(tasks.map((t) => [t.task_code, t.title || t.task_code]));

        const pending = [];
        for (const t of tasks) {
          if (!attemptedAccepts.has(t.task_code) && !t.locked && t.accept_status === 'not_accepted' && !pending.includes(t.task_code)) {
            pending.push(t.task_code);
          }
        }
        let permissionDenied = false;
        for (let i = 0; i < pending.length; i += 20) {
          if (!canRun(1)) {
            partial = true;
            break;
          }
          const batch = pending.slice(i, i + 20);
          batch.forEach((c) => attemptedAccepts.add(c));
          const ar = await post(base + '/tasks/accept', { task_codes: batch }, chHeaders);
          if (isOptional && ar.status === 403) {
            permissionDenied = true;
            break;
          }
          if (isAuthErr(ar.status)) return stopForAuth(ar.status, `接任务单（${chLabel}）`);
          const accepted = apiSuccess(ar.status, ar.json);
          const results = accepted && Array.isArray(dig(ar.json, 'results'))
            ? dig(ar.json, 'results')
            : batch.map((c) => ({ task_code: c, status: accepted ? 'ok' : 'error', message: dig(ar.json, 'msg') }));
          for (const item of results) {
            const title = titles[item.task_code] || item.task_code;
            if (item.status === 'error') {
              parts.push(`接任务「${title}」失败：${item.message || 'HTTP ' + ar.status}`);
              failures++;
              if (ar.status >= 500) hardFailures++;
            } else {
              parts.push(`接任务「${title}」`);
              successes++;
            }
          }
        }
        if (permissionDenied) continue;

        for (const t of tasks) {
          if (!canRun(1)) {
            partial = true;
            break;
          }
          const code = t.task_code;
          if (attemptedClaims.has(code) || t.locked || t.accept_status === 'claimed' || t.claimed) continue;
          if (t.accept_status !== 'completed' && !taskProgressDone(t)) {
            if (t.valid_end && pendingTaskHints.size < 10 && !pendingTaskHints.has(code)) {
              pendingTaskHints.set(code, {
                source: chLabel,
                task_code: code,
                title: titles[code] || code,
                valid_end: t.valid_end,
                reward_credit: asInt(t.reward_credit, 0),
              });
            }
            continue;
          }
          attemptedClaims.add(code);
          pendingTaskHints.delete(code);
          const title = titles[code] || code;
          const cr = await post(`${base}/tasks/${code}/claim`, {}, chHeaders);
          if (isOptional && cr.status === 403) break;
          if (isAuthErr(cr.status)) return stopForAuth(cr.status, `领任务奖「${title}」`);
          if (apiSuccess(cr.status, cr.json) && !dig(cr.json, 'already_claimed')) {
            const rc = firstInt(cr.json, 'credit', t.reward_credit);
            const re = firstInt(cr.json, 'energy', t.reward_energy);
            creditsGained += rc;
            parts.push(`领任务奖「${title}」+${rc}积分/+${re}能量`);
            successes++;
          } else if (!apiSuccess(cr.status, cr.json)) {
            parts.push(`领任务奖「${title}」失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
            failures++;
            if (cr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
        break;
      }
      if (!isOptional) {
        parts.push(`任务模块异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  }
  pendingActivities.push(...pendingTaskHints.values());

  // --- 2b. 等级任务领奖 ---
  if (canRun(1)) {
    try {
      const lr = await get('/activity/growth/tasks');
      if (lr.status === 401) return stopForAuth(lr.status, '查等级任务');
      if (apiSuccess(lr.status, lr.json)) {
        const list = Array.isArray(dig(lr.json, 'tasks')) ? dig(lr.json, 'tasks') : [];
        for (const t of list) {
          if (!t || typeof t !== 'object') continue;
          const tcode = t.code || t.task_code;
          if (!safeRouteToken(tcode)) continue;
          const st = String(t.status || t.accept_status || '').toLowerCase();
          if (st === 'claimed' || st === 'locked' || t.locked || t.claimed) continue;
          if (st !== 'completed' && !taskProgressDone(t)) continue;
          if (!canRun(1)) {
            partial = true;
            break;
          }
          const cr = await post(`/activity/growth/tasks/${tcode}/claim`, {});
          if (cr.status === 401) return stopForAuth(cr.status, `领等级任务「${tcode}」`);
          if (apiSuccess(cr.status, cr.json) && !dig(cr.json, 'already_claimed')) {
            const got = firstInt(cr.json, 'credit', t.reward_credit);
            creditsGained += got;
            parts.push(`领等级任务「${t.title || tcode}」+${fmtCredit(got)} 积分`);
            successes++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) partial = true;
    }
  } else {
    partial = true;
  }

  // --- 2c. 新手礼包 & 一次性补偿 ---
  for (const [blabel, statusPath, claimPath] of [
    ['新手礼包', '/billing/meter/check-gift-claimed', '/billing/meter/claim-gift'],
    ['补偿积分', '/billing/meter/compensation-status', '/billing/meter/claim-compensation'],
  ]) {
    if (!canRun(1)) {
      partial = true;
      break;
    }
    try {
      const br = await post(statusPath, {});
      if (br.status === 401) return stopForAuth(br.status, `查${blabel}`);
      if (!apiSuccess(br.status, br.json)) continue;
      if (dig(br.json, 'active') === true && (dig(br.json, 'claimed') === false || dig(br.json, 'claimed') === 0)) {
        const creditNum = asInt(dig(br.json, 'credit_num'), 0);
        if (creditNum > 0 && canRun(1)) {
          const cr = await post(claimPath, {});
          if (cr.status === 401) return stopForAuth(cr.status, `领${blabel}`);
          if (apiSuccess(cr.status, cr.json)) {
            const got = firstInt(cr.json, 'credit', creditNum);
            creditsGained += got;
            parts.push(`领${blabel} +${fmtCredit(got)} 积分`);
            successes++;
          } else if (![400, 403, 404].includes(cr.status)) {
            parts.push(`领${blabel}失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
            failures++;
            if (cr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
        break;
      }
    }
  }

  // --- 2d. 官方横幅 & 活动页任务领奖 ---
  if (canRun(1)) {
    const codes = [];
    const addCode = (c) => {
      if (safeRouteToken(c) && !codes.includes(c)) codes.push(c);
    };
    const rawEnvCodes = String(env?.WORKBUDDY_CAMPAIGN_CODES || '').trim();
    if (rawEnvCodes) rawEnvCodes.split(/[,\s]+/).forEach(addCode);
    try {
      const br = await get('/v2/activity/workbuddy/banner');
      if (apiSuccess(br.status, br.json)) {
        const data = br.json?.data;
        if (data && typeof data === 'object') {
          addCode(data.activity_id);
          const action = data.action;
          if (action && typeof action === 'object') {
            for (const k of ['url', 'fallback_url']) {
              const link = action[k];
              if (typeof link === 'string' && link.includes('activity_code=')) {
                try {
                  const u = new URL(link, ed.endpoint);
                  u.searchParams.getAll('activity_code').forEach(addCode);
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) partial = true;
    }
    DEFAULT_CAMPAIGN_CODES.forEach(addCode);

    for (const campCode of codes) {
      if (!canRun(1)) {
        partial = true;
        break;
      }
      try {
        const qr = await get(`/portal/activity/tasks?activity_code=${encodeURIComponent(campCode)}`, mpHeaders);
        if (qr.status === 401) return stopForAuth(qr.status, `查活动任务（${campCode}）`);
        if (!apiSuccess(qr.status, qr.json)) continue;
        const progMap = new Map();
        for (const p of dig(qr.json, 'progress') || []) {
          if (p && typeof p === 'object' && p.task_code) progMap.set(p.task_code, p);
        }
        for (const t of dig(qr.json, 'tasks') || []) {
          if (!t || typeof t !== 'object' || t.enabled === 0 || t.enabled === false) continue;
          const tcode = t.task_code;
          if (!safeRouteToken(tcode)) continue;
          const prow = progMap.get(tcode) || {};
          if (prow.claimed_at) continue;
          const target = asInt(t.target_count, 0);
          const cur = asInt(prow.progress, 0);
          if (prow.completed_at || (target > 0 && cur >= target)) {
            if (!canRun(1)) {
              partial = true;
              break;
            }
            const cr = await post(
              `/portal/activity/tasks/${encodeURIComponent(tcode)}/claim?activity_code=${encodeURIComponent(campCode)}`,
              {},
              mpHeaders
            );
            if (cr.status === 401) return stopForAuth(cr.status, `领活动「${tcode}」`);
            if (apiSuccess(cr.status, cr.json)) {
              const got = firstInt(cr.json, 'credit', t.reward_credit);
              creditsGained += got;
              parts.push(`领活动「${t.title || tcode}」+${fmtCredit(got)} 积分`);
              successes++;
            }
          } else if (pendingActivities.length < 10) {
            pendingActivities.push({
              source: campCode,
              task_code: tcode,
              title: t.title || tcode,
              reward_credit: asInt(t.reward_credit, 0),
            });
          }
        }
      } catch (e) {
        if (e instanceof BudgetExhaustedError) {
          partial = true;
          break;
        }
      }
    }
  } else {
    partial = true;
  }

  // --- 3. 补登卡：断登自动补一张 ---
  let streakBody = null;
  let streakStale = false;
  if (canRun(1)) {
    try {
      const mr = await get(base + '/streak');
      if (isAuthErr(mr.status)) return stopForAuth(mr.status, '查连登状态');
      if (!noteHttp(mr, '查连登状态', true)) {
        streakBody = mr.json;
        const cardsObj = dig(mr.json, 'makeup_cards');
        let cards = cardsObj && typeof cardsObj === 'object' ? asInt(cardsObj.balance, 0) : asInt(cardsObj, 0);
        let dates = [];
        if (cards > 0 && canRun(1)) {
          const hr = await get(base + '/heatmap');
          if (isAuthErr(hr.status)) return stopForAuth(hr.status, '查补登日历');
          if (!noteHttp(hr, '查补登日历', true)) {
            dates = selectMakeupCandidates(mr.json, hr.json);
          }
        }
        if (dates.length) {
          let madeUp = 0;
          for (const d of dates.slice(0, Math.min(cards, MAKEUP_MAX_PER_RUN))) {
            if (!canRun(1)) {
              partial = true;
              break;
            }
            const ur = await post(base + '/makeup-cards/use', { target_date: d });
            if (isAuthErr(ur.status)) return stopForAuth(ur.status, `补登 ${d}`);
            if (apiSuccess(ur.status, ur.json)) {
              cards--;
              madeUp++;
              streakStale = true;
              const leftObj = dig(ur.json, 'makeup_cards');
              const leftCards =
                leftObj && typeof leftObj === 'object' ? asInt(leftObj.balance, cards) : asInt(leftObj, cards);
              parts.push(`补登 ${d}（剩 ${Math.max(0, leftCards)} 张卡）`);
              cards = Math.max(0, leftCards);
              successes++;
            } else {
              const msg = String(dig(ur.json, 'msg') || '');
              if (ur.status === 400 && msg.trim().toLowerCase() === 'date is not broken, no makeup needed') {
                parts.push(`${d} 已活跃或已补登，无需再次补登`);
                break;
              }
              parts.push(`补登 ${d} 失败：${msg || 'HTTP ' + ur.status}`);
              failures++;
              hardFailures++;
              break;
            }
          }
          if (madeUp && dates.length > madeUp && cards > 0) {
            parts.push(`另有 ${dates.length - madeUp} 天可补、剩 ${cards} 张卡，下轮继续`);
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
      } else {
        parts.push(`补登模块异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  } else {
    partial = true;
  }

  // --- 4. 连登奖励兑换（7d / 14d / 28d） ---
  if (canRun(1)) {
    try {
      const rr = await get(base + '/redeem/summary');
      if (isAuthErr(rr.status)) return stopForAuth(rr.status, '查连登兑换');
      if (!noteHttp(rr, '查连登兑换')) {
        for (const [tier, statusKey, label, days] of REDEEM_TIERS) {
          const st = dig(rr.json, `${statusKey}_status`);
          if (!st || st === 'claimed' || st === 'locked') continue;
          if (!canRun(1)) {
            partial = true;
            break;
          }
          let cr = await post(base + '/redeem', { tier, client_token: clientToken() });
          if (isUnknownTier(cr.status, cr.json) && canRun(1)) {
            cr = await post(base + '/redeem', { tier: days, client_token: clientToken() });
          }
          if (isTierLocked(cr.status, cr.json)) {
            parts.push(`连登兑换「${label}」未解锁`);
            continue;
          }
          if (isAuthErr(cr.status)) return stopForAuth(cr.status, `连登兑换「${label}」`);
          if (cr.status >= 200 && cr.status < 300) {
            creditsGained += asInt(dig(cr.json, 'credit_granted'), 0);
            parts.push(`连登兑换「${label}」${redeemRewardDesc(cr.json, tier)}`);
            successes++;
          } else {
            parts.push(`连登兑换「${label}」失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
            failures++;
            if (cr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
      } else {
        parts.push(`连登兑换异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  } else {
    partial = true;
  }

  // --- 5. 盲盒抽奖（每轮最多 1 次） ---
  if (canRun(1)) {
    try {
      const lr = await get(base + '/lottery/chances');
      if (isAuthErr(lr.status)) return stopForAuth(lr.status, '查抽奖机会');
      const chances = noteHttp(lr, '查抽奖机会') ? 0 : asInt(dig(lr.json, 'balance'), 0);
      if (chances > 0 && canRun(1)) {
        const dr = await post(base + '/lottery/draw', { client_token: clientToken() });
        if (isAuthErr(dr.status)) return stopForAuth(dr.status, '开盲盒');
        if (dr.status >= 200 && dr.status < 300) {
          let prize = dig(dr.json, 'prize_name') ?? dig(dr.json, 'prize') ?? '未知';
          if (typeof prize !== 'string') prize = String(prize);
          if (dig(dr.json, 'need_address') || dig(dr.json, 'require_address')) {
            prize += '（实物奖，请到成长中心填收件地址）';
          }
          parts.push(`开盲盒获得：${prize}`);
          successes++;
          if (chances > 1) parts.push(`还剩 ${chances - 1} 次抽奖，下轮继续`);
        } else {
          const msg = String(dig(dr.json, 'msg') || '');
          if (isNoChance(msg)) {
            parts.push(`开盲盒：${msg || '无抽奖机会'}`);
          } else {
            parts.push(`开盲盒失败：${msg || 'HTTP ' + dr.status}`);
            failures++;
            if (dr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
      } else {
        parts.push(`盲盒异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  } else {
    partial = true;
  }

  // --- 6. Buddy 盲盒（仅确认 idle 时才开，防止覆盖在途礼物） ---
  if (travel === 'idle') {
    if (canRun(1)) {
      try {
        const qr = await get(base + '/buddy/quota');
        if (isAuthErr(qr.status)) return stopForAuth(qr.status, '查 Buddy 能量');
        if (!noteHttp(qr, '查 Buddy 能量')) {
          const affordable = asInt(dig(qr.json, 'affordable'), 0);
          const maxOpen = asInt(dig(qr.json, 'max_open_count'), 1) || 1;
          if (affordable > 0 && canRun(1)) {
            const count = Math.min(affordable, maxOpen);
            const or = await post(base + '/buddy/open', { count, client_token: clientToken() });
            if (isAuthErr(or.status)) return stopForAuth(or.status, '开 Buddy 盲盒');
            if (or.status >= 200 && or.status < 300) {
              const rawName = dig(or.json, 'buddy') ?? dig(or.json, 'name') ?? dig(or.json, 'buddies');
              const name = typeof rawName === 'string' ? rawName : '新 Buddy';
              parts.push(`开 Buddy 盲盒 ×${count}（${name}）`);
              successes++;
            } else {
              parts.push(`开 Buddy 盲盒失败：${dig(or.json, 'msg') || 'HTTP ' + or.status}`);
              failures++;
              if (or.status >= 500) hardFailures++;
            }
          }
        }
      } catch (e) {
        if (e instanceof BudgetExhaustedError) {
          partial = true;
        } else {
          parts.push(`Buddy 盲盒异常：${e.message}`);
          failures++;
          hardFailures++;
        }
      }
    } else {
      partial = true;
    }
  }

  // --- 6b. 最后派出 Buddy 旅行 ---
  if (travel === 'idle' && !dailyLimit) {
    if (canRun(2)) {
      try {
        const cr = await get(base + '/buddy/travel/config');
        if (isAuthErr(cr.status)) return stopForAuth(cr.status, '查旅行配置');
        if (!noteHttp(cr, '查旅行配置', true)) {
          const locs = dig(cr.json, 'locations');
          if (Array.isArray(locs) && locs[0] && typeof locs[0] === 'object') {
            const dr = await post(base + '/buddy/travel/depart', { location_id: locs[0].id });
            const msg = String(dig(dr.json, 'msg') || '');
            if (dr.status === 403 && msg.trim().toLowerCase() === 'no active buddy') {
              parts.push('派 Buddy 跳过：尚未领养 Buddy');
            } else if (isAuthErr(dr.status)) {
              return stopForAuth(dr.status, '派 Buddy');
            } else if (apiSuccess(dr.status, dr.json)) {
              const loc = dig(dr.json, 'location');
              const locObj = loc && typeof loc === 'object' ? loc : {};
              const dur = dig(dr.json, 'duration_hours') ?? locObj.duration_hours ?? '?';
              parts.push(`派 Buddy 去${locObj.name || '?'}（${dur}h 后回）`);
              successes++;
            } else {
              parts.push(`派 Buddy 失败：${msg || 'HTTP ' + dr.status}`);
              failures++;
              if (dr.status >= 500) hardFailures++;
            }
          }
        }
      } catch (e) {
        if (e instanceof BudgetExhaustedError) {
          partial = true;
        } else {
          parts.push(`派 Buddy 异常：${e.message}`);
          failures++;
          hardFailures++;
        }
      }
    } else {
      partial = true;
    }
  }

  // --- 7. 能量、连签天数（复用步骤 3）与真实积分余额 ---
  let energy = null;
  let streakDays = null;
  if (canRun(1)) {
    try {
      const er = await get(base + '/energy');
      if (er.status >= 200 && er.status < 300) {
        const val = dig(er.json, 'balance');
        if (val !== undefined && val !== null) energy = asInt(val, 0);
      }
    } catch {
      /* ignore */
    }
  }

  try {
    if (streakBody && !streakStale) {
      const so = dig(streakBody, 'streak');
      if (so && typeof so === 'object' && so.days != null) streakDays = asInt(so.days, null);
    } else if (canRun(1)) {
      const sr2 = await get(base + '/streak');
      if (sr2.status >= 200 && sr2.status < 300) {
        const so = dig(sr2.json, 'streak');
        if (so && typeof so === 'object' && so.days != null) streakDays = asInt(so.days, null);
      }
    }
  } catch {
    /* ignore */
  }

  const remainingCredits = await fetchRemainingCredits(ed, headers, ctx);

  const tail = [];
  if (energy !== null) tail.push(`能量 ${energy}`);
  if (streakDays !== null) tail.push(`连登 ${streakDays} 天`);
  if (remainingCredits !== null) tail.push(`余额 ${remainingCredits}`);
  if (creditsGained) tail.push(`本次 +${fmtCredit(creditsGained)} 积分`);
  if (partial) tail.push('部分步骤因预算留待下轮');

  const head = parts.length
    ? parts.join('；')
    : failures
    ? '成长中心各步骤均失败'
    : '成长中心无可领取项';
  const report = tail.length ? `${head}（${tail.join('，')}）` : head;

  return {
    ok: hardFailures === 0,
    creditsGained,
    energy,
    streakDays,
    remainingCredits,
    pendingActivities,
    report,
    idle: successes === 0 && failures === 0 && !partial,
    partial,
    failures,
  };
}

/* ---- 每日基础签到（含 429 回查） ---- */

export async function runCheckinOnly(ed, headers, { budget = null, fetchImpl } = {}) {
  const ctx = { budget, fetchImpl };
  const post = (path) => wbRequest(ed, path, { method: 'POST', headers, body: {}, ...ctx });

  const sr = await post('/v2/billing/meter/checkin-activity-status');
  if (sr.status === 401) return { state: 'token_dead', msg: '登录态被拒绝（HTTP 401）' };
  if (sr.status === 403) return { state: 'error', msg: '服务端拒绝访问签到状态（HTTP 403）' };
  if (!apiSuccess(sr.status, sr.json)) {
    return { state: 'error', msg: `查签到状态失败：${dig(sr.json, 'msg') || 'HTTP ' + sr.status}` };
  }

  const active = dig(sr.json, 'active');
  if (active === false) {
    const name = dig(sr.json, 'activity_name');
    return { state: 'inactive', msg: `签到活动未开启${name ? '（' + name + '）' : ''}` };
  }

  const checkedToday = dig(sr.json, 'today_checked_in') ?? dig(sr.json, 'checked_in_today');
  const extractMeta = (body) => ({
    streak: dig(body, 'streak_days') ?? null,
    total: dig(body, 'total_credits') ?? null,
  });

  if (checkedToday === true || checkedToday === 1) {
    const meta = extractMeta(sr.json);
    return { state: 'already', credit: 0, msg: '今日已签', ...meta };
  }

  const cr = await post('/v2/billing/meter/daily-checkin');
  if (cr.status === 401) return { state: 'token_dead', msg: '领取每日积分被拒绝（HTTP 401）' };
  if (cr.status === 403) return { state: 'error', msg: '领取每日积分被拒绝（HTTP 403）' };

  if (isAlreadyCheckedIn(cr.status, cr.json)) {
    const meta = extractMeta(sr.json);
    return { state: 'already', credit: 0, msg: '今日已签', ...meta };
  }

  // HTTP 429 code=10001 请求处理中 → 等待并回查
  if (isClaimInFlight(cr.status, cr.json)) {
    if (!budget || budget.canAfford(1)) {
      await sleep(CLAIM_IN_FLIGHT_WAIT_MS);
      const re = await post('/v2/billing/meter/checkin-activity-status');
      if (apiSuccess(re.status, re.json)) {
        const done = dig(re.json, 'today_checked_in') ?? dig(re.json, 'checked_in_today');
        const meta = extractMeta(re.json);
        if (done === true || done === 1) {
          return { state: 'already', credit: 0, msg: '今日已签（服务端已处理同一笔领取）', ...meta };
        }
        return { state: 'pending', credit: 0, msg: '服务端正在处理同一笔领取，留到下轮确认', ...meta };
      }
    }
    return { state: 'pending', credit: 0, msg: '领取处理中，留到下轮确认' };
  }

  const credit = dig(cr.json, 'credit');
  if (apiSuccess(cr.status, cr.json) && credit !== undefined) {
    let meta = extractMeta(sr.json);
    if (!budget || budget.canAfford(1)) {
      try {
        const fresh = await post('/v2/billing/meter/checkin-activity-status');
        if (apiSuccess(fresh.status, fresh.json)) meta = extractMeta(fresh.json);
      } catch {
        /* ignore */
      }
    }
    const cNum = asInt(credit, 100);
    return { state: 'checked', credit: cNum, msg: `+${cNum} 积分`, ...meta };
  }

  return {
    state: 'error',
    msg: `签到失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`,
  };
}

/* ---- 令牌保障（续期 + 补全 uid） ---- */

async function ensureTokenAndProfile(env, acct, ctx = {}) {
  const ed = editionOf(acct.edition);
  let at = '';

  if (acct.refreshToken) {
    const tokens = await refreshTokens(ed, acct.refreshToken, ctx);
    at = tokens.accessToken;
    acct.refreshToken = tokens.refreshToken;
    acct.accessToken = at;
    acct.tokenRefreshedAt = Date.now();
    if (tokens.uid && !acct.uid) acct.uid = tokens.uid;
    if (tokens.enterpriseId && !acct.enterpriseId) acct.enterpriseId = tokens.enterpriseId;
    await store.putAccount(env, acct, sealRecord);
  } else if (acct.accessToken) {
    at = acct.accessToken;
  } else {
    const e = new Error('账号缺少有效令牌，请删掉重新添加');
    e.fatal = true;
    throw e;
  }

  // 补全 uid（成长中心接口依赖 X-User-Id）
  if (!acct.uid) {
    const claims = jwtClaims(at);
    const jwtUid = String(claims.uid || claims.userId || claims.sub || '').trim();
    if (jwtUid) {
      acct.uid = jwtUid;
    } else if (!ctx.budget || ctx.budget.canAfford(1)) {
      const prof = await fetchProfile(ed, at, ctx);
      if (prof.uid) acct.uid = prof.uid;
      if (prof.enterpriseId) acct.enterpriseId = prof.enterpriseId;
      if (prof.nickname && /^账号-/.test(acct.label)) acct.label = prof.nickname.slice(0, 40);
    }
    if (acct.uid) await store.putAccount(env, acct, sealRecord);
  }
  return { ed, at, headers: buildHeaders(at, acct) };
}

/* ---- 单账号执行（支持 mode = 'signin' | 'growth' | 'all'） ---- */

export async function runOne(env, acct, { mode = 'all', force = false, budget = null, fetchImpl } = {}) {
  const now = Date.now();
  const today = bjDate(now);
  const ed = editionOf(acct.edition);
  const baseOut = { id: acct.id, label: acct.label, edition: ed.key };
  const ctx = { budget, fetchImpl };

  const growthIntervalMs = Math.max(1, Number(env?.WB_GROWTH_INTERVAL_HOURS || 3)) * 3600e3;
  const needSignin =
    mode === 'signin' || mode === 'all' || (mode === 'growth' && acct.lastOkDate !== today);
  const wantGrowth = (mode === 'growth' || mode === 'all') && acct.growthEnabled !== false;
  const growthDue =
    force || !acct.lastGrowthRun || now - Number(acct.lastGrowthRun) >= growthIntervalMs || acct.lastGrowthPartial;

  if (mode === 'signin' && !force && acct.lastOkDate === today && acct.lastState !== 'error') {
    return { ...baseOut, state: 'skipped', msg: '今日已签', remainingCredits: acct.remainingCredits ?? null };
  }
  if (mode === 'growth' && !needSignin && (!wantGrowth || !growthDue)) {
    return { ...baseOut, state: 'skipped', msg: wantGrowth ? '近期已轮询成长中心' : '已关闭成长中心' };
  }

  // 预算准入判断：避免启动一个必然半途中断的账号
  const minBudget = wantGrowth && growthDue ? 8 : 3;
  if (budget && !budget.canAfford(minBudget)) {
    return { ...baseOut, state: 'deferred', msg: '子请求预算不足，留到下一轮继续' };
  }

  let auth;
  try {
    auth = await ensureTokenAndProfile(env, acct, ctx);
  } catch (e) {
    if (e instanceof BudgetExhaustedError) return { ...baseOut, state: 'deferred', msg: e.message };
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await store.putAccount(env, acct, sealRecord);
    return { ...baseOut, state: acct.lastState, msg: e.message };
  }

  let checkinRes = null;
  if (needSignin && (force || acct.lastOkDate !== today || acct.lastState === 'error')) {
    try {
      checkinRes = await runCheckinOnly(auth.ed, auth.headers, ctx);
    } catch (e) {
      if (e instanceof BudgetExhaustedError) return { ...baseOut, state: 'deferred', msg: e.message };
      checkinRes = { state: 'error', msg: `签到异常：${e.message}` };
    }
    acct.lastRun = now;
    if (checkinRes.streak != null) acct.streak = checkinRes.streak;
    if (checkinRes.total != null) acct.total = checkinRes.total;

    if (checkinRes.state === 'checked' || checkinRes.state === 'already' || checkinRes.state === 'inactive') {
      acct.lastState = checkinRes.state === 'inactive' ? 'idle' : checkinRes.state;
      acct.lastMsg = checkinRes.msg;
      acct.lastOkDate = today;
      if (checkinRes.state === 'checked') {
        acct.lastCredit = checkinRes.credit;
        acct.totalSigned = (acct.totalSigned ?? 0) + 1;
      }
    } else {
      acct.lastState = checkinRes.state;
      acct.lastMsg = checkinRes.msg;
    }

    // 仅签到模式也顺带刷一次真实余额（1 次请求，很值）
    if (mode === 'signin' && checkinRes.state !== 'token_dead') {
      const bal = await fetchRemainingCredits(auth.ed, auth.headers, ctx);
      if (bal !== null) acct.remainingCredits = bal;
    }
    await store.putAccount(env, acct, sealRecord);

    if (checkinRes.state === 'token_dead') {
      return { ...baseOut, state: 'token_dead', msg: checkinRes.msg };
    }
  }

  let growthRes = null;
  if (wantGrowth && growthDue) {
    try {
      growthRes = await runGrowth(auth.ed, auth.headers, { env, budget, fetchImpl });
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        growthRes = { ok: true, partial: true, idle: false, creditsGained: 0, report: '预算耗尽，部分成长任务留待下轮' };
      } else {
        growthRes = { ok: false, partial: false, idle: false, creditsGained: 0, report: `成长中心异常：${e.message}` };
      }
    }
    acct.lastRun = now;
    acct.lastGrowthRun = now;
    acct.lastGrowthMsg = growthRes.report;
    acct.lastGrowthPartial = !!growthRes.partial;
    if (growthRes.energy != null) acct.energy = growthRes.energy;
    if (growthRes.streakDays != null) acct.growthStreak = growthRes.streakDays;
    if (growthRes.remainingCredits != null) acct.remainingCredits = growthRes.remainingCredits;
    if (growthRes.creditsGained) {
      acct.lastGrowthCredits = growthRes.creditsGained;
      acct.totalGrowthCredits = (acct.totalGrowthCredits ?? 0) + growthRes.creditsGained;
    }
    if (growthRes.authError === 'token_dead') {
      acct.lastState = 'token_dead';
      acct.lastMsg = growthRes.report;
    }
    await store.putAccount(env, acct, sealRecord);
  }

  const checkinCredit = checkinRes?.state === 'checked' ? asInt(checkinRes.credit, 0) : 0;
  const growthCredit = asInt(growthRes?.creditsGained, 0);
  const totalGained = checkinCredit + growthCredit;

  let finalState = checkinRes?.state || (acct.lastOkDate === today ? 'already' : acct.lastState || 'idle');
  if (growthRes?.authError === 'token_dead') finalState = 'token_dead';
  else if (finalState !== 'error' && finalState !== 'token_dead' && totalGained > 0) finalState = 'checked';
  else if (growthRes && !growthRes.ok && finalState !== 'token_dead') finalState = 'error';
  else if (!checkinRes && growthRes?.idle) finalState = 'skipped';

  const msgParts = [];
  if (checkinRes?.msg) msgParts.push(checkinRes.msg);
  if (growthRes?.report) msgParts.push(growthRes.report);

  return {
    ...baseOut,
    state: finalState,
    msg: msgParts.join('；') || '今日已完成',
    streak: acct.streak ?? null,
    total: acct.total ?? null,
    remainingCredits: acct.remainingCredits ?? null,
    energy: acct.energy ?? null,
    growthCredits: growthCredit,
    creditsGained: totalGained,
    growthIdle: growthRes ? !!growthRes.idle : true,
    partial: !!growthRes?.partial,
  };
}

/* ---- 批量调度 & 路由 ---- */

export async function runBatch(env, { mode = 'all', force = false, id = '', budget = null, fetchImpl } = {}) {
  const metas = await store.listMeta(env);
  const accounts = [];
  for (const m of metas) {
    if (id && m.id !== id) continue;
    const a = await store.getAccount(env, m.id, openRecord);
    if (a) accounts.push(a);
  }
  const timeField = mode === 'growth' ? 'lastGrowthRun' : 'lastRun';
  const ordered = sortForRotation(accounts, timeField);
  const results = [];
  for (const acct of ordered) {
    try {
      results.push(await runOne(env, acct, { mode, force, budget, fetchImpl }));
    } catch (e) {
      results.push({ id: acct.id, label: acct.label, edition: editionOf(acct.edition).key, state: 'error', msg: e.message });
    }
  }
  return {
    at: bjDateTime(),
    mode,
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => ['already', 'skipped'].includes(r.state)).length,
    deferred: results.filter((r) => r.state === 'deferred' || r.partial).length,
    failed: results.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
    results,
  };
}

async function persistAccount(env, { refreshToken, accessToken, uid, enterpriseId, label, edition, ctx = {} }) {
  const ed = editionOf(edition);
  const id = randomId(9);
  let name = String(label || '').trim().slice(0, 40);
  let resolvedUid = String(uid || '').trim();
  let resolvedEnt = String(enterpriseId || '').trim();

  if (accessToken && (!name || !resolvedUid)) {
    const prof = await fetchProfile(ed, accessToken, ctx);
    if (!name && prof.nickname) name = prof.nickname.slice(0, 40);
    if (!resolvedUid && prof.uid) resolvedUid = prof.uid;
    if (!resolvedEnt && prof.enterpriseId) resolvedEnt = prof.enterpriseId;
  }
  if (!name) name = `${ed.key === 'ai' ? 'WB-AI-' : '账号-'}${id.slice(0, 4)}`;

  const acct = {
    id,
    label: name,
    edition: ed.key,
    refreshToken: String(refreshToken || ''),
    accessToken: String(accessToken || ''),
    uid: resolvedUid,
    enterpriseId: resolvedEnt,
    growthEnabled: true,
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '尚未运行',
    verified: true,
    tokenRefreshedAt: Date.now(),
  };
  await store.putAccount(env, acct, sealRecord);
  const list = await store.listMeta(env);
  list.push({ id, label: acct.label, edition: ed.key, createdAt: acct.createdAt });
  await store.saveMeta(env, list);
  return acct;
}

export async function handleRoute(subpath, request, env, { budget = null, fetchImpl } = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const ctx = { budget, fetchImpl };

  if (subpath === '/api/login/start' && method === 'POST') {
    const body = await readJsonBody(request);
    const ed = editionOf(body.edition);
    const { state, authUrl } = await requestLoginState(ed, ctx);
    await store.kv(env).put(
      `login:${state}`,
      JSON.stringify({ edition: ed.key, at: Date.now() }),
      { expirationTtl: 900 }
    );
    return jsonResponse({ ok: true, state, edition: ed.key, editionName: ed.name, authUrl });
  }

  if (subpath === '/api/login/poll' && method === 'GET') {
    const state = String(url.searchParams.get('state') ?? '').trim();
    if (!state) return jsonResponse({ error: '缺少 state' }, 400);
    const knownRaw = await store.kv(env).get(`login:${state}`);
    if (!knownRaw) return jsonResponse({ error: '登录会话已过期，请重新获取二维码' }, 400);
    let edition = 'cn';
    try {
      const parsed = JSON.parse(knownRaw);
      if (parsed?.edition) edition = parsed.edition;
    } catch {
      /* 兼容旧时间戳字符串 */
    }
    const ed = editionOf(edition);
    const r = await pollLoginToken(ed, state, ctx);
    if (r.pending) return jsonResponse({ status: 'pending' });
    const rt = String(r.tokens.refreshToken ?? '').trim();
    if (!rt) return jsonResponse({ error: '登录成功但服务端没返回 refreshToken' }, 502);

    const acct = await persistAccount(env, {
      refreshToken: rt,
      accessToken: r.tokens.accessToken,
      uid: r.tokens.uid || r.tokens.userId,
      enterpriseId: r.tokens.enterpriseId,
      edition: ed.key,
      ctx,
    });
    await store.kv(env).delete(`login:${state}`);
    return jsonResponse({ status: 'ok', id: acct.id, label: acct.label, edition: ed.key });
  }

  /** 手动导入（支持粘贴 refreshToken、accessToken 或桌面端 workbuddy-desktop.info 明文 JSON） */
  if (subpath === '/api/import' && method === 'POST') {
    const body = await readJsonBody(request);
    let refreshToken = String(body.refreshToken || '').trim();
    let accessToken = String(body.accessToken || '').trim();
    let uid = String(body.uid || '').trim();
    let enterpriseId = String(body.enterpriseId || '').trim();
    let edition = body.edition || 'cn';
    let label = String(body.label || '').trim();

    if (body.rawJson) {
      try {
        const parsed = typeof body.rawJson === 'string' ? JSON.parse(body.rawJson) : body.rawJson;
        const auth = parsed.auth || parsed;
        const acc = parsed.account || {};
        accessToken = accessToken || String(auth.accessToken || '').trim();
        refreshToken = refreshToken || String(auth.refreshToken || '').trim();
        uid = uid || String(acc.uid || auth.uid || '').trim();
        enterpriseId = enterpriseId || String(acc.enterpriseId || '').trim();
        if (String(auth.domain || auth.endpoint || '').includes('workbuddy.ai')) edition = 'ai';
        if (!label && acc.nickname) label = String(acc.nickname);
      } catch {
        return jsonResponse({ error: 'JSON 格式无法解析' }, 400);
      }
    }
    if (!refreshToken && !accessToken) {
      return jsonResponse({ error: '请至少提供 refreshToken 或 accessToken' }, 400);
    }
    const acct = await persistAccount(env, {
      refreshToken,
      accessToken,
      uid,
      enterpriseId,
      label,
      edition,
      ctx,
    });
    return jsonResponse({ ok: true, id: acct.id, label: acct.label, edition: acct.edition });
  }

  if (subpath === '/api/list' && method === 'GET') {
    const list = await store.listMeta(env);
    const out = [];
    const today = bjDate();
    for (const meta of list) {
      const a = await store.getAccount(env, meta.id, openRecord);
      if (!a) continue;
      const ed = editionOf(a.edition);
      out.push({
        id: a.id,
        label: a.label,
        edition: ed.key,
        editionName: ed.name,
        growthEnabled: a.growthEnabled !== false,
        lastState: a.lastState,
        lastMsg: a.lastMsg,
        lastRun: a.lastRun ? bjDateTime(a.lastRun) : null,
        lastOkDate: a.lastOkDate ?? null,
        streak: a.streak ?? a.growthStreak ?? null,
        total: a.total ?? null,
        remainingCredits: a.remainingCredits ?? null,
        energy: a.energy ?? null,
        lastGrowthRun: a.lastGrowthRun ? bjDateTime(a.lastGrowthRun) : null,
        lastGrowthMsg: a.lastGrowthMsg ?? null,
        lastGrowthPartial: !!a.lastGrowthPartial,
        totalGrowthCredits: a.totalGrowthCredits ?? 0,
        lastCredit: a.lastCredit ?? null,
        totalSigned: a.totalSigned ?? 0,
        signedToday: a.lastOkDate === today,
        today,
      });
    }
    return jsonResponse({ count: out.length, today, accounts: out });
  }

  if (subpath === '/api/toggle-growth' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id || '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    acct.growthEnabled = body.enabled !== undefined ? !!body.enabled : acct.growthEnabled === false;
    await store.putAccount(env, acct, sealRecord);
    return jsonResponse({ ok: true, id, growthEnabled: acct.growthEnabled });
  }

  if (subpath === '/api/remove' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id ?? '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    await store.deleteAccount(env, id);
    return jsonResponse({ ok: true, removed: id });
  }

  if (subpath === '/api/rename' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id ?? '').trim();
    const label = String(body.label ?? '').trim().slice(0, 40);
    if (!id || !label) return jsonResponse({ error: '缺少 id 或备注为空' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    acct.label = label;
    await store.putAccount(env, acct, sealRecord);
    const list = await store.listMeta(env);
    await store.saveMeta(env, list.map((x) => (x.id === id ? { ...x, label } : x)));
    return jsonResponse({ ok: true, id, label });
  }

  if (subpath === '/api/run' && method === 'POST') {
    const body = await readJsonBody(request);
    const force = url.searchParams.get('force') === '1' || !!body.force;
    const mode = String(url.searchParams.get('mode') || body.mode || 'all');
    const id = String(url.searchParams.get('id') || body.id || '').trim();
    return jsonResponse(await runBatch(env, { mode, force, id, budget, fetchImpl }));
  }

  return jsonResponse({ error: 'not found' }, 404);
}
