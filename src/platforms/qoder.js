/**
 * 模块三：Qoder —— 支持国内版 (qoder.com.cn) 与 国际版 (qoder.com / openapi.qoder.sh)
 *
 * 融合特性：
 * - 来自 workbuddy-trae-checkin：PKCE 设备授权、refreshToken 自动轮换、KV 加密隔离、/api/inspect 诊断
 * - 来自 workbuddy-auto-signin (qoder_signin.py)：
 *   1. 支持国际版 (openapi.qoder.sh) 与国内版 (openapi.qoder.com.cn) 双区域
 *   2. 每日 10:00 (UTC+8) 活动窗口判断（10:00 前算前一窗口，不误判今日已领）
 *   3. 可选绑定本机 UMID 风控三件套 (Cosy-MachineToken/Code/Type) + 手动导入令牌兜底
 *   4. 更精准的活动优先级筛选与活动资格/窗口诊断文案
 */

import {
  bjDateTime,
  jwtClaims,
  openRecord,
  randomHex,
  randomId,
  sealRecord,
  sha256b64url,
} from '../core/crypto.js';
import { createAccountStore } from '../core/kv.js';
import { BudgetExhaustedError, sortForRotation } from '../core/budget.js';
import { jsonResponse, readJsonBody, trackedFetch } from '../core/http.js';

export const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    web: 'https://qoder.com.cn',
    api: 'https://openapi.qoder.com.cn',
    clientId: '',
    redirectUri: '',
    lang: 'zh-CN',
  },
  global: {
    key: 'global',
    name: '国际版',
    web: 'https://qoder.com',
    api: 'https://openapi.qoder.sh',
    clientId: '',
    redirectUri: '',
    lang: 'en-US',
  },
};

export function regionOf(key) {
  return String(key || '').toLowerCase() === 'global' ? REGIONS.global : REGIONS.cn;
}

const EP = {
  devicePage: '/device/selectAccounts',
  poll: '/api/v1/deviceToken/poll',
  refresh: '/api/v1/deviceToken/refresh',
  campaigns: '/sash/api/v1/me/campaigns',
};

const CLIENT_TYPE = '10';
const CLIENT_VERSION = '0.4.8';
const MACHINE_OS = 'x86_64_win32';
const MACHINE_HOSTNAME = 'DESKTOP';
const UA = 'Qoder';
const LOGIN_TTL = 900;
const COOLDOWN_MIN = 30;

const HKDF_INFO = 'qoder-signin/v1/account';
const store = createAccountStore('qoder:', HKDF_INFO);
const loginKey = (nonce) => `login:${nonce}`;

/**
 * Qoder 每日 100 Credits 活动在每天 10:00 (UTC+8) 刷新。
 * 返回当前所处的“活动日”标识（YYYY-MM-DD）：北京时间 10:00 前归属前一天。
 */
export function qoderWindowDay(ms = Date.now()) {
  const bjShifted = ms + 8 * 3600e3 - 10 * 3600e3;
  return new Date(bjShifted).toISOString().slice(0, 10);
}

async function qoderFetch(region, path, { method = 'GET', headers = {}, body, timeout = 20000, budget, fetchImpl } = {}) {
  return trackedFetch(region.api + path, {
    method,
    headers: {
      accept: 'application/json',
      'accept-language': region.lang,
      'user-agent': UA,
      ...headers,
    },
    body,
    timeout,
    budget,
    fetchImpl,
  });
}

function authHeaders(at, region, extra) {
  const h = {
    authorization: 'Bearer ' + at,
    'cosy-clienttype': CLIENT_TYPE,
    'user-agent': UA,
    accept: 'application/json',
    'accept-language': region.lang,
  };
  return extra ? Object.assign(h, extra) : h;
}

function riskHeaders(acct, overrides) {
  const h = {
    'cosy-version': (overrides && overrides.version) || acct?.clientVersion || CLIENT_VERSION,
    'cosy-machineos': MACHINE_OS,
    'cosy-machinehostname': MACHINE_HOSTNAME,
  };
  const mid = String(acct?.machineId || '').trim();
  if (mid) h['cosy-machineid'] = mid;
  // 若用户可选绑定了本机 UMID 三件套，必须三者齐全才附带
  const mt = String(acct?.machineToken || '').trim();
  const mc = String(acct?.machineCode || '').trim();
  const mtype = String(acct?.machineType || '').trim();
  if (mt && mc && mtype) {
    h['cosy-machinetoken'] = mt;
    h['cosy-machinecode'] = mc;
    h['cosy-machinetype'] = mtype;
  }
  return h;
}

async function persistAccount(env, { accessToken, refreshToken, userId, email, machineId, region, label, via, umid }) {
  const id = randomId(9);
  const reg = regionOf(region);
  const claims = jwtClaims(accessToken);
  const fallback =
    (reg.key === 'global' ? 'Qoder-Intl-' : 'Qoder-') + (userId ? String(userId).slice(-4) : id.slice(0, 4));
  const name =
    String(label || claims.nickname || claims.name || claims.email || email || '').trim().slice(0, 40) || fallback;

  const acct = {
    id,
    label: name,
    region: reg.key,
    accessToken: String(accessToken || ''),
    refreshToken: String(refreshToken || ''),
    userId: String(userId || claims.sub || ''),
    machineId: String(machineId || crypto.randomUUID()),
    machineToken: String(umid?.machineToken || ''),
    machineCode: String(umid?.machineCode || ''),
    machineType: String(umid?.machineType || ''),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '授权完成，尚未运行',
    totalCredit: 0,
    totalSigned: 0,
    cooldownUntil: 0,
    via: String(via || 'device'),
  };
  await store.putAccount(env, acct, sealRecord);
  const list = await store.listMeta(env);
  list.push({ id, label: acct.label, region: reg.key, createdAt: acct.createdAt });
  await store.saveMeta(env, list);
  return acct;
}

async function refreshAccount(acct, ctx = {}) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) {
    if (acct.accessToken) return acct.accessToken;
    const e = new Error('账号缺少 refreshToken，无法续期，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  const region = regionOf(acct.region);
  const r = await qoderFetch(region, EP.refresh, {
    method: 'POST',
    headers: { 'user-agent': 'qoder-local-proxy', 'content-type': 'application/json' },
    body: { refresh_token: rt },
    ...ctx,
  });
  if (r.status === 401 || r.status === 403) {
    const e = new Error('refreshToken 已失效，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  if (r.status >= 400) throw new Error(`令牌续期失败（HTTP ${r.status}）`);
  const d = r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json;
  const token = String(d?.device_token || d?.deviceToken || d?.token || d?.access_token || '').trim();
  if (!token) throw new Error('续期响应里没有新的 access token');
  acct.accessToken = token;
  const nr = String(d?.refresh_token || d?.refreshToken || '').trim();
  if (nr) acct.refreshToken = nr;
  acct.tokenRefreshedAt = Date.now();
  return token;
}

async function fetchCampaigns(at, acct, { risk = true, force = true, version, budget, fetchImpl } = {}) {
  const region = regionOf(acct.region);
  const url = EP.campaigns + (force ? '?forceRefresh=true' : '');
  const extra = risk ? riskHeaders(acct, { version }) : null;
  return qoderFetch(region, url, { headers: authHeaders(at, region, extra), budget, fetchImpl });
}

async function claimCampaign(at, campaignId, acct, { budget, fetchImpl } = {}) {
  const region = regionOf(acct.region);
  const headers = Object.assign(
    { 'content-type': 'application/json', origin: region.api },
    riskHeaders(acct)
  );
  return qoderFetch(region, EP.campaigns + '/' + encodeURIComponent(campaignId) + '/claim', {
    method: 'POST',
    headers: authHeaders(at, region, headers),
    body: {},
    budget,
    fetchImpl,
  });
}

/* ---- 活动识别与筛选 ---- */

export function campaignRows(payload) {
  const rows = payload?.campaigns ?? payload?.data?.campaigns;
  return Array.isArray(rows) ? rows : [];
}

const isClaimable = (s) => /^(CLAIMABLE|UNCLAIMED|UN_CLAIMED|AVAILABLE|PENDING_CLAIM)$/i.test(String(s || ''));
const isClaimedStatus = (s) => /^(CLAIMED|ALREADY_CLAIMED|RECEIVED|GRANTED|DONE)$/i.test(String(s || ''));
const ACTION_PRIORITY = ['CLAIM_BENEFIT', 'DAILY_CHECKIN', 'SIGN_IN', 'VIEW_DETAILS'];

function actionRank(t) {
  const i = ACTION_PRIORITY.indexOf(String(t || ''));
  return i < 0 ? ACTION_PRIORITY.length : i;
}

function rowAmount(row) {
  return Number(row?.benefit?.amount ?? row?.reward?.amount ?? row?.credits ?? row?.creditAmount ?? 0) || 0;
}

export function describeRow(row) {
  const type = String(row?.actionType ?? '空');
  const st = String(row?.claimStatus ?? '空');
  const title = String(row?.title || row?.name || row?.campaignName || row?.displayName || '').trim();
  const amt = rowAmount(row);
  return type + ' / ' + st + (title ? '「' + title.slice(0, 14) + '」' : '') + (amt ? ' +' + amt : '');
}

export function digestCampaigns(payload) {
  const rows = campaignRows(payload);
  if (!rows.length) return '返回 0 条活动（可能未到 10:00 刷新窗口或账号不符合订阅/试用资格）';
  const head = rows.slice(0, 3).map(describeRow).join('；');
  return `返回 ${rows.length} 条：${head}${rows.length > 3 ? ` 等 ${rows.length} 条` : ''}`;
}

export function pickCampaigns(payload) {
  const rows = campaignRows(payload);
  const claimable = [];
  const claimed = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const id = r.campaignId ?? r.id ?? r.campaignKey;
    if (!id) continue;
    if (isClaimable(r.claimStatus)) {
      claimable.push(r);
    } else if (isClaimedStatus(r.claimStatus)) {
      claimed.push(r);
    }
  }
  claimable.sort((a, b) => actionRank(a.actionType) - actionRank(b.actionType));
  return { claimable, claimed, total: rows.length };
}

/* ---- 单账号签到 ---- */

export async function signinOne(env, acct, { force = false, budget = null, fetchImpl } = {}) {
  const now = Date.now();
  const winDay = qoderWindowDay(now);
  const base = { id: acct.id, label: acct.label, region: regionOf(acct.region).key };
  const ctx = { budget, fetchImpl };

  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.ceil((acct.cooldownUntil - now) / 60000);
    return { ...base, state: 'cooldown', msg: `限流冷却中，约 ${left} 分钟` };
  }

  if (!force && acct.lastOkDate === winDay) {
    return { ...base, state: 'skipped', msg: '本窗口已完成' };
  }

  if (budget && !budget.canAfford(3)) {
    return { ...base, state: 'deferred', msg: '子请求预算不足，留到下一轮继续' };
  }

  let token = String(acct.accessToken || '').trim();
  const refreshIfNeeded = async () => {
    const t = await refreshAccount(acct, ctx);
    await store.putAccount(env, acct, sealRecord);
    return t;
  };

  if (!token) {
    try {
      token = await refreshIfNeeded();
    } catch (e) {
      if (e instanceof BudgetExhaustedError) return { ...base, state: 'deferred', msg: e.message };
      acct.lastState = e.fatal ? 'token_dead' : 'error';
      acct.lastMsg = e.message;
      acct.lastRun = now;
      await store.putAccount(env, acct, sealRecord);
      return { ...base, state: acct.lastState, msg: e.message };
    }
  }

  let listRes;
  try {
    listRes = await fetchCampaigns(token, acct, ctx);
    if (listRes.status === 401 && acct.refreshToken) {
      token = await refreshIfNeeded();
      listRes = await fetchCampaigns(token, acct, ctx);
    }
  } catch (e) {
    if (e instanceof BudgetExhaustedError) return { ...base, state: 'deferred', msg: e.message };
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: acct.lastState, msg: e.message };
  }

  acct.lastRun = now;

  if (listRes.status === 401) {
    acct.lastState = 'token_dead';
    acct.lastMsg = '登录态失效（HTTP 401），请重新添加账号';
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'token_dead', msg: acct.lastMsg };
  }
  if (listRes.status === 403) {
    acct.lastState = 'error';
    acct.lastMsg = '服务端拒绝（HTTP 403），请核对订阅/试用期活动资格';
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }
  if (listRes.status === 429) {
    acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    acct.lastState = 'rate';
    acct.lastMsg = `触发限流（HTTP 429），冷却 ${COOLDOWN_MIN} 分钟`;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'rate', msg: acct.lastMsg };
  }
  if (listRes.status >= 400) {
    acct.lastState = 'error';
    acct.lastMsg = `查询活动失败（HTTP ${listRes.status}）`;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }

  const picked = pickCampaigns(listRes.json);
  const digest = digestCampaigns(listRes.json);

  if (picked.claimable.length === 0) {
    if (picked.claimed.length > 0) {
      const amt = picked.claimed.reduce((s, r) => s + rowAmount(r), 0);
      acct.lastState = 'already';
      acct.lastMsg = amt ? `本周期已领取 ${amt} Credits` : '本周期已领取';
      acct.lastOkDate = winDay;
      acct.cooldownUntil = 0;
      await store.putAccount(env, acct, sealRecord);
      return { ...base, state: 'already', msg: acct.lastMsg, lastCredit: amt || null };
    }
    acct.lastState = 'idle';
    acct.lastMsg = digest;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'idle', msg: digest };
  }

  let totalGained = 0;
  const claimedNames = [];
  const errors = [];

  for (const row of picked.claimable) {
    if (budget && !budget.canAfford(1)) {
      errors.push('子请求预算不足，其余活动下轮继续');
      break;
    }
    const cid = row.campaignId ?? row.id ?? row.campaignKey;
    try {
      const cr = await claimCampaign(token, cid, acct, ctx);
      if (cr.status === 429) {
        acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
        acct.lastState = 'rate';
        acct.lastMsg = `领取触发限流，冷却 ${COOLDOWN_MIN} 分钟`;
        await store.putAccount(env, acct, sealRecord);
        return { ...base, state: 'rate', msg: acct.lastMsg };
      }
      if (cr.status >= 200 && cr.status < 300) {
        const d = cr.json?.data || cr.json || {};
        const amt = Number(d?.benefit?.amount ?? d?.reward?.amount ?? d?.credits ?? rowAmount(row)) || 0;
        totalGained += amt;
        claimedNames.push(row.campaignKey || row.title || String(cid));
      } else {
        const msg = cr.json?.errorMessage || cr.json?.msg || cr.json?.message || `HTTP ${cr.status}`;
        errors.push(`${row.campaignKey || cid}: ${msg}`);
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        errors.push(e.message);
        break;
      }
      errors.push(`${row.campaignKey || cid}: ${e.message}`);
    }
  }

  if (claimedNames.length > 0) {
    acct.lastState = 'checked';
    acct.lastMsg =
      (totalGained ? `领取成功 +${totalGained} Credits` : `已领取 ${claimedNames.length} 项活动`) +
      (errors.length ? `（部分失败：${errors[0]}）` : '');
    acct.lastOkDate = winDay;
    acct.lastCredit = totalGained || null;
    acct.totalCredit = (acct.totalCredit ?? 0) + totalGained;
    acct.totalSigned = (acct.totalSigned ?? 0) + 1;
    acct.cooldownUntil = 0;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'checked', msg: acct.lastMsg, lastCredit: totalGained || null };
  }

  acct.lastState = 'error';
  acct.lastMsg = errors.join('；') || '领取失败';
  await store.putAccount(env, acct, sealRecord);
  return { ...base, state: 'error', msg: acct.lastMsg };
}

/* ---- 批量运行 & 路由 ---- */

export async function runBatch(env, { force = false, id = '', budget = null, fetchImpl } = {}) {
  const metas = await store.listMeta(env);
  const accounts = [];
  for (const m of metas) {
    if (id && m.id !== id) continue;
    const a = await store.getAccount(env, m.id, openRecord);
    if (a) accounts.push(a);
  }
  const ordered = sortForRotation(accounts, 'lastRun');
  const results = [];
  for (const acct of ordered) {
    try {
      results.push(await signinOne(env, acct, { force, budget, fetchImpl }));
    } catch (e) {
      results.push({ id: acct.id, label: acct.label, region: regionOf(acct.region).key, state: 'error', msg: e.message });
    }
  }
  return {
    at: bjDateTime(),
    count: results.length,
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => ['already', 'skipped'].includes(r.state)).length,
    deferred: results.filter((r) => r.state === 'deferred').length,
    failed: results.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
    results,
  };
}

export async function handleRoute(subpath, request, env, { budget = null, fetchImpl } = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (subpath === '/api/login/start' && method === 'POST') {
    const body = await readJsonBody(request);
    const region = regionOf(body.region);
    const verifier = randomId(32);
    const challenge = await sha256b64url(verifier);
    const nonce = randomHex(16);
    const machineId = crypto.randomUUID();
    const pairs = [
      ['challenge', challenge],
      ['challenge_method', 'S256'],
    ];
    if (region.clientId) pairs.push(['client_id', region.clientId]);
    pairs.push(['machine_id', machineId], ['nonce', nonce]);
    if (region.redirectUri) pairs.push(['redirect_uri', region.redirectUri]);
    const authUrl =
      region.web + EP.devicePage + '?' + pairs.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

    await store.kv(env).put(
      loginKey(nonce),
      await sealRecord(env, { verifier, machineId, region: region.key, at: Date.now() }, HKDF_INFO),
      { expirationTtl: LOGIN_TTL }
    );
    return jsonResponse({ ok: true, nonce, region: region.key, regionName: region.name, authUrl });
  }

  if (subpath === '/api/login/poll' && method === 'GET') {
    const nonce = String(url.searchParams.get('nonce') ?? '').trim();
    if (!nonce) return jsonResponse({ error: '缺少 nonce' }, 400);
    const raw = await store.kv(env).get(loginKey(nonce));
    if (!raw) return jsonResponse({ error: '授权会话已过期，请重新点「添加账号」' }, 400);
    let sess;
    try {
      sess = await openRecord(env, raw, HKDF_INFO);
    } catch {
      return jsonResponse({ error: '授权会话损坏，请重新添加' }, 400);
    }
    const region = regionOf(sess.region);
    const q =
      '?nonce=' +
      encodeURIComponent(nonce) +
      '&verifier=' +
      encodeURIComponent(sess.verifier) +
      '&challenge_method=S256';
    const r = await qoderFetch(region, EP.poll + q, {
      headers: { 'Cosy-Version': '1.0.1', 'Cosy-ClientType': '5', 'user-agent': 'qoder-local-proxy' },
      budget,
      fetchImpl,
    });
    if (r.status === 202 || r.status === 404) return jsonResponse({ status: 'pending' });
    if (r.status >= 400) {
      const msg = r.json?.errorMessage || r.json?.message || r.json?.msg || '';
      return jsonResponse({ error: `授权轮询失败（HTTP ${r.status}）${msg}` }, 502);
    }
    const data = r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json;
    const token = String(data?.token || data?.access_token || data?.device_token || '').trim();
    if (!token) {
      const code = r.json?.code;
      if (code != null && code !== 0 && code !== '0') {
        const msg = r.json?.errorMessage || r.json?.msg || r.json?.message || '';
        return jsonResponse({ error: `授权失败（code=${code}）${msg}` }, 502);
      }
      return jsonResponse({ status: 'pending' });
    }
    const acct = await persistAccount(env, {
      accessToken: token,
      refreshToken: String(data?.refresh_token || data?.refreshToken || '').trim(),
      userId: String(data?.user_id || data?.userId || '').trim(),
      email: String(data?.email || data?.user_email || '').trim(),
      machineId: sess.machineId,
      region: region.key,
    });
    await store.kv(env).delete(loginKey(nonce));
    return jsonResponse({ status: 'ok', id: acct.id, label: acct.label, region: region.key });
  }

  /** 手动导入（支持粘贴 token/refreshToken，也支持附带本机 UMID 三件套） */
  if (subpath === '/api/import' && method === 'POST') {
    const body = await readJsonBody(request);
    const accessToken = String(body.accessToken || body.token || '').trim();
    const refreshToken = String(body.refreshToken || body.refresh_token || '').trim();
    if (!accessToken && !refreshToken) {
      return jsonResponse({ error: '至少提供 accessToken 或 refreshToken' }, 400);
    }
    const acct = await persistAccount(env, {
      accessToken,
      refreshToken,
      label: body.label,
      region: body.region,
      machineId: body.machineId,
      via: 'import',
      umid: {
        machineToken: body.machineToken,
        machineCode: body.machineCode,
        machineType: body.machineType,
      },
    });
    return jsonResponse({ ok: true, id: acct.id, label: acct.label, region: acct.region });
  }

  /** 为已有账号绑定/清除本机 UMID 三件套 */
  if (subpath === '/api/umid' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id || '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    acct.machineToken = String(body.machineToken || '').trim();
    acct.machineCode = String(body.machineCode || '').trim();
    acct.machineType = String(body.machineType || '').trim();
    if (body.machineId) acct.machineId = String(body.machineId).trim();
    await store.putAccount(env, acct, sealRecord);
    return jsonResponse({
      ok: true,
      id,
      umidBound: !!(acct.machineToken && acct.machineCode && acct.machineType),
    });
  }

  if (subpath === '/api/list' && method === 'GET') {
    const list = await store.listMeta(env);
    const out = [];
    const now = Date.now();
    const winDay = qoderWindowDay(now);
    for (const meta of list) {
      const a = await store.getAccount(env, meta.id, openRecord);
      if (!a) continue;
      const reg = regionOf(a.region);
      out.push({
        id: a.id,
        label: a.label,
        region: reg.key,
        regionName: reg.name,
        lastState: a.lastState,
        lastMsg: a.lastMsg,
        lastRun: a.lastRun ? bjDateTime(a.lastRun) : null,
        lastOkDate: a.lastOkDate ?? null,
        lastCredit: a.lastCredit ?? null,
        totalCredit: a.totalCredit ?? 0,
        totalSigned: a.totalSigned ?? 0,
        cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
        umidBound: !!(a.machineToken && a.machineCode && a.machineType),
        windowDay: winDay,
        signedToday: a.lastOkDate === winDay,
      });
    }
    return jsonResponse({ count: out.length, windowDay: winDay, accounts: out });
  }

  if (subpath === '/api/inspect' && method === 'GET') {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    let token = String(acct.accessToken || '').trim();
    if (!token && acct.refreshToken) token = await refreshAccount(acct, { budget, fetchImpl });
    const r = await fetchCampaigns(token, acct, { budget, fetchImpl });
    const rows = campaignRows(r.json);
    return jsonResponse({
      id: acct.id,
      label: acct.label,
      region: regionOf(acct.region).key,
      status: r.status,
      count: rows.length,
      summary: rows.map(describeRow),
      campaigns: rows,
    });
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
    const id = String(url.searchParams.get('id') || body.id || '').trim();
    return jsonResponse(await runBatch(env, { force, id, budget, fetchImpl }));
  }

  return jsonResponse({ error: 'not found' }, 404);
}
