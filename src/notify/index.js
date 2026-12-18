/**
 * 三渠道通知模块：Telegram + QQ 官方机器人 + Server酱（Turbo / Server酱³）
 *
 * - 配置加密保存在 KV（notify:config，兼容原版 HKDF info notify/v1/config）
 * - 支持轮询空跑静默（quietIdle）：每 2 小时轮询若全部账号无新动态且无失败，静默跳过避免刷屏
 * - 所有推送请求计入 SubrequestBudget（使用 forNotify 预留配额）
 */

import { openRecord, sealRecord } from '../core/crypto.js';
import { kvNamespace } from '../core/kv.js';
import { trackedFetch } from '../core/http.js';

const NOTIFY_KEY = 'config';
const HKDF_INFO = 'notify/v1/config';
const NOTIFY_TIMEOUT = 10000;

function envDefaults(env) {
  const s = (k) => String(env?.[k] || '').trim();
  const cfg = { quietIdle: true };
  if (s('TG_BOT_TOKEN') || s('TG_CHAT_ID')) {
    cfg.telegram = { enabled: true, token: s('TG_BOT_TOKEN'), chatId: s('TG_CHAT_ID') };
  }
  if (s('QQ_APP_ID') || s('QQ_OPENID')) {
    cfg.qq = {
      enabled: true,
      appId: s('QQ_APP_ID'),
      secret: s('QQ_APP_SECRET'),
      openid: s('QQ_OPENID'),
      sandbox: /^(1|true|yes)$/i.test(s('QQ_SANDBOX')),
    };
  }
  const scKey = s('SERVERCHAN_SENDKEY') || s('WORKBUDDY_SERVERCHAN_SENDKEY');
  if (scKey) {
    cfg.serverchan = { enabled: true, sendKey: scKey };
  }
  return cfg;
}

export async function loadNotifyConfig(env) {
  try {
    const raw = await kvNamespace(env, 'notify:').get(NOTIFY_KEY);
    if (raw) return await openRecord(env, raw, HKDF_INFO);
  } catch {
    /* 解不开按未配置处理 */
  }
  return envDefaults(env);
}

export async function saveNotifyConfig(env, cfg) {
  await kvNamespace(env, 'notify:').put(NOTIFY_KEY, await sealRecord(env, cfg, HKDF_INFO));
}

export async function notifyChannels(env) {
  const cfg = await loadNotifyConfig(env);
  const ch = {};
  const str = (v) => String(v || '').trim();

  const t = cfg.telegram || {};
  if (t.enabled !== false && str(t.token) && str(t.chatId)) {
    ch.telegram = { token: str(t.token), chatId: str(t.chatId) };
  }

  const q = cfg.qq || {};
  if (q.enabled !== false && str(q.appId) && str(q.secret) && str(q.openid)) {
    ch.qq = {
      appId: str(q.appId),
      secret: str(q.secret),
      openid: str(q.openid),
      sandbox: !!q.sandbox,
    };
  }

  const sc = cfg.serverchan || {};
  if (sc.enabled !== false && str(sc.sendKey)) {
    ch.serverchan = { sendKey: str(sc.sendKey) };
  }

  return { channels: ch, quietIdle: cfg.quietIdle !== false };
}

export async function notifyConfigForUi(env) {
  const cfg = await loadNotifyConfig(env);
  const t = cfg.telegram || {};
  const q = cfg.qq || {};
  const sc = cfg.serverchan || {};
  return {
    quietIdle: cfg.quietIdle !== false,
    telegram: {
      enabled: t.enabled !== false,
      token: t.token || '',
      chatId: t.chatId || '',
      tokenSet: !!t.token,
    },
    qq: {
      enabled: q.enabled !== false,
      appId: q.appId || '',
      secret: q.secret || '',
      secretSet: !!q.secret,
      openid: q.openid || '',
      sandbox: !!q.sandbox,
    },
    serverchan: {
      enabled: sc.enabled !== false,
      sendKey: sc.sendKey || '',
      keySet: !!sc.sendKey,
    },
    fromEnv: !(await kvNamespace(env, 'notify:').get(NOTIFY_KEY)),
  };
}

/* ---- Telegram ---- */

async function sendTelegram(cfg, text, ctx) {
  const r = await trackedFetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: { chat_id: cfg.chatId, text, disable_web_page_preview: true },
    timeout: NOTIFY_TIMEOUT,
    forNotify: true,
    ...ctx,
  });
  if (r.status >= 400 || r.json?.ok === false) {
    throw new Error(`Telegram HTTP ${r.status}：${r.json?.description || r.text.slice(0, 120)}`);
  }
}

/* ---- QQ 官方机器人 ---- */

let qqTokenCache = null;

async function qqAccessToken(cfg, ctx) {
  if (qqTokenCache && qqTokenCache.appId === cfg.appId && qqTokenCache.exp > Date.now()) {
    return qqTokenCache.token;
  }
  const r = await trackedFetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: { appId: cfg.appId, clientSecret: cfg.secret },
    timeout: NOTIFY_TIMEOUT,
    forNotify: true,
    ...ctx,
  });
  const token = r.json?.access_token || r.json?.accessToken;
  if (r.status >= 400 || !token) {
    throw new Error(`QQ 换 access_token 失败 HTTP ${r.status}：${r.text.slice(0, 140)}`);
  }
  const ttl = Number(r.json?.expires_in || r.json?.expiresIn || 7200);
  qqTokenCache = { appId: cfg.appId, token, exp: Date.now() + Math.max(60, ttl - 120) * 1000 };
  return token;
}

async function sendQQ(cfg, text, ctx) {
  const token = await qqAccessToken(cfg, ctx);
  const base = cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
  const r = await trackedFetch(`${base}/v2/users/${encodeURIComponent(cfg.openid)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token },
    body: { content: text, msg_type: 0 },
    timeout: NOTIFY_TIMEOUT,
    forNotify: true,
    ...ctx,
  });
  if (r.status >= 400) {
    throw new Error(`QQ 发送失败 HTTP ${r.status}：${r.json?.message || r.text.slice(0, 140)}`);
  }
}

/* ---- Server酱（Turbo SCT... & Server酱³ sctp<uid>t...） ---- */

export function resolveServerChanUrl(sendKey) {
  const key = String(sendKey || '').trim();
  if (!key || key.length > 512 || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new Error('Server酱 SendKey 格式无效，请检查配置');
  }
  const encoded = encodeURIComponent(key);
  if (key.startsWith('sctp')) {
    const m = /^sctp([0-9]{1,63})t.+/.exec(key);
    if (!m) throw new Error('Server酱³ SendKey 格式无效（应形如 sctp<数字>t...）');
    return `https://${m[1]}.push.ft07.com/send/${encoded}.send`;
  }
  if (key.startsWith('SCT') && key.length > 3) {
    return `https://sctapi.ftqq.com/${encoded}.send`;
  }
  throw new Error('Server酱 SendKey 应以 SCT（Turbo）或 sctp（Server酱³）开头');
}

export async function sendServerChan(cfg, title, text, ctx) {
  const url = resolveServerChanUrl(cfg.sendKey);
  // 错误信息严禁拼入 SendKey
  let r;
  try {
    r = await trackedFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=utf-8', accept: 'application/json' },
      body: { title, desp: text },
      timeout: NOTIFY_TIMEOUT,
      forNotify: true,
      ...ctx,
    });
  } catch (e) {
    throw new Error('Server酱推送网络异常（请检查网络或配额）');
  }
  const code = r.json?.code;
  if (r.status < 200 || r.status >= 300 || typeof code !== 'number' || code !== 0) {
    throw new Error(`Server酱推送失败（HTTP ${r.status}，请检查额度与 SendKey）`);
  }
}

/* ---- 汇总文本与静默判定 ---- */

const PLATFORM_LABEL = { trae: 'Trae', wb: 'WorkBuddy', qoder: 'Qoder' };

function tally(d) {
  const rs = Array.isArray(d?.results) ? d.results : [];
  let ok = 0;
  let skip = 0;
  let deferred = 0;
  let bad = 0;
  for (const r of rs) {
    if (r.state === 'checked') ok++;
    else if (r.state === 'skipped' || r.state === 'already' || r.state === 'idle') skip++;
    else if (r.state === 'deferred') deferred++;
    else bad++;
  }
  return { ok, skip, deferred, bad, total: rs.length };
}

/** 判断本轮是否完全是“空跑”（无新签、无成长收益、无报错），供轮询静默使用 */
export function isQuietRun(result) {
  for (const key of ['trae', 'wb', 'qoder']) {
    const d = result?.[key];
    if (!d) continue;
    if (d.error) return false;
    for (const r of d.results || []) {
      if (r.state === 'checked') return false;
      if (['error', 'token_dead', 'rate', 'pending'].includes(r.state)) return false;
      if (Number(r.creditsGained || r.growthCredits || 0) > 0) return false;
    }
  }
  return true;
}

export function formatReport(result) {
  const lines = [];
  const at = String(result.at || '').replace(' +08:00', '');
  const tag = result.mode ? ` [${result.mode}]` : '';
  lines.push(`📋 签到汇报${tag} · ${at ? at.slice(5, 16) : ''}`);

  let anyBad = false;
  for (const key of ['trae', 'wb', 'qoder']) {
    const d = result[key];
    if (!d) continue;
    const name = PLATFORM_LABEL[key];
    if (d.error) {
      lines.push(`${name}  ❌ ${String(d.error).slice(0, 90)}`);
      anyBad = true;
      continue;
    }
    const t = tally(d);
    if (!t.total) continue;
    const mark = t.bad ? '⚠️' : '✅';
    if (t.bad) anyBad = true;
    const done = t.ok + t.skip;
    const extra = [];
    if (t.ok) extra.push(`有收获 ${t.ok}`);
    if (t.skip) extra.push(`已签/空跑 ${t.skip}`);
    if (t.deferred) extra.push(`下轮继续 ${t.deferred}`);
    if (t.bad) extra.push(`异常 ${t.bad}`);
    const suffix = extra.length ? ' · ' + extra.join(' · ') : '';
    lines.push(`${name}  ${mark} ${done}/${t.total}${suffix}`);

    for (const r of (d.results || []).slice(0, 8)) {
      if (r.state === 'skipped' && !r.creditsGained) continue;
      const bal = r.remainingCredits != null ? ` [余 ${r.remainingCredits}]` : r.credits != null ? ` [余 ${r.credits}]` : '';
      const msg = String(r.msg || r.state || '').slice(0, 80);
      lines.push(`   · ${r.label}${bal}: ${msg}`);
    }
    if ((d.results || []).length > 8) {
      lines.push(`   · …共 ${d.results.length} 个账号`);
    }
  }

  if (result.budget) {
    lines.push(`⚙️ 子请求消耗：${result.budget.used}/${result.budget.limit}`);
  }
  if (anyBad) lines.push('', '存在异常账号，请打开控制台查看详情。');
  return lines.join('\n');
}

export async function notifyRun(env, result, { forceSend = false, budget = null, fetchImpl } = {}) {
  const { channels: ch, quietIdle } = await notifyChannels(env);
  const names = Object.keys(ch);
  if (!names.length) return { skipped: true, reason: 'no_channel' };

  if (!forceSend && quietIdle && isQuietRun(result)) {
    return { skipped: true, reason: 'quiet_idle' };
  }

  const text = formatReport(result);
  const title = 'AI IDE 每日签到与成长中心汇报';
  const ctx = { budget, fetchImpl };
  const jobs = [];

  if (ch.telegram) {
    jobs.push(sendTelegram(ch.telegram, text, ctx).then(() => null, (e) => 'Telegram：' + (e.message || e)));
  }
  if (ch.qq) {
    jobs.push(sendQQ(ch.qq, text, ctx).then(() => null, (e) => 'QQ：' + (e.message || e)));
  }
  if (ch.serverchan) {
    jobs.push(sendServerChan(ch.serverchan, title, text, ctx).then(() => null, (e) => 'Server酱：' + (e.message || e)));
  }

  const errors = (await Promise.all(jobs)).filter(Boolean);
  return errors.length ? { errors, channels: names } : { ok: true, channels: names };
}
