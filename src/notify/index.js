/**
 * 双渠道通知模块：Telegram + 通用 Webhook
 *
 * - 配置加密保存在 KV（notify:config，兼容原版 HKDF info notify/v1/config）
 * - Webhook 支持自动识别主流机器人（企业微信 / 钉钉 / 飞书 / Discord / Bark）及通用 JSON、自定义请求头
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
  if (s('WEBHOOK_URL')) {
    cfg.webhook = {
      enabled: true,
      url: s('WEBHOOK_URL'),
      preset: s('WEBHOOK_PRESET') || 'auto',
      headers: s('WEBHOOK_HEADERS') || '',
    };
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

  const w = cfg.webhook || {};
  if (w.enabled !== false && str(w.url)) {
    ch.webhook = {
      url: str(w.url),
      preset: str(w.preset) || 'auto',
      headers: str(w.headers),
    };
  }

  return { channels: ch, quietIdle: cfg.quietIdle !== false };
}

export async function notifyConfigForUi(env) {
  const cfg = await loadNotifyConfig(env);
  const t = cfg.telegram || {};
  const w = cfg.webhook || {};
  return {
    quietIdle: cfg.quietIdle !== false,
    telegram: {
      enabled: t.enabled !== false,
      token: t.token || '',
      chatId: t.chatId || '',
      tokenSet: !!t.token,
    },
    webhook: {
      enabled: w.enabled !== false,
      url: w.url || '',
      preset: w.preset || 'auto',
      headers: w.headers || '',
      urlSet: !!w.url,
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

/* ---- 通用 Webhook ---- */

export function detectWebhookPreset(url, preset = 'auto') {
  const p = String(preset || 'auto').trim().toLowerCase();
  if (p && p !== 'auto') return p;
  let host = '';
  let pathname = '';
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    pathname = u.pathname.toLowerCase();
  } catch {
    return 'generic';
  }
  if (host.includes('qyapi.weixin.qq.com')) return 'wecom';
  if (host.includes('oapi.dingtalk.com')) return 'dingtalk';
  if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) return 'feishu';
  if ((host.includes('discord.com') || host.includes('discordapp.com')) && pathname.includes('/webhooks/')) return 'discord';
  if (host === 'api.day.app') return 'bark';
  return 'generic';
}

export function buildWebhookPayload(preset, title, text, result) {
  switch (preset) {
    case 'wecom':
    case 'dingtalk':
      return { msgtype: 'text', text: { content: text } };
    case 'feishu':
      return { msg_type: 'text', content: { text } };
    case 'discord':
      return { content: text.slice(0, 2000) };
    case 'bark':
      return { title, body: text };
    default:
      return {
        title,
        text,
        content: text,
        body: text,
        at: result?.at || '',
        mode: result?.mode || '',
        result,
      };
  }
}

export function parseCustomHeaders(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
          const name = String(k).trim();
          if (name && v != null) out[name] = String(v);
        }
        return out;
      }
    } catch {
      throw new Error('Webhook 自定义请求头 JSON 格式无效');
    }
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) throw new Error(`Webhook 请求头格式无效（应为 Key: Value）：${trimmed.slice(0, 40)}`);
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export async function sendWebhook(cfg, title, text, result, ctx) {
  let u;
  try {
    u = new URL(cfg.url);
  } catch {
    throw new Error('Webhook URL 格式无效');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Webhook URL 必须以 http:// 或 https:// 开头');
  }

  const preset = detectWebhookPreset(cfg.url, cfg.preset);
  const payload = buildWebhookPayload(preset, title, text, result);
  const extraHeaders = parseCustomHeaders(cfg.headers);

  let r;
  try {
    r = await trackedFetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        accept: 'application/json, text/plain, */*',
        ...extraHeaders,
      },
      body: payload,
      timeout: NOTIFY_TIMEOUT,
      forNotify: true,
      ...ctx,
    });
  } catch (e) {
    throw new Error(`Webhook 请求失败（${u.host}）：${e.message || '网络异常'}`);
  }

  if (r.status >= 400) {
    throw new Error(`Webhook 返回 HTTP ${r.status}（${u.host}）`);
  }
  // 兼容企业微信/钉钉/飞书业务错误码（HTTP 200 但 errcode / StatusCode 非 0）
  if (r.json && typeof r.json === 'object') {
    if (typeof r.json.errcode === 'number' && r.json.errcode !== 0) {
      throw new Error(`Webhook 业务错误 errcode=${r.json.errcode} ${r.json.errmsg || ''}`.trim());
    }
    if (typeof r.json.StatusCode === 'number' && r.json.StatusCode !== 0) {
      throw new Error(`Webhook 业务错误 StatusCode=${r.json.StatusCode} ${r.json.StatusMessage || ''}`.trim());
    }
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
  if (ch.webhook) {
    jobs.push(sendWebhook(ch.webhook, title, text, result, ctx).then(() => null, (e) => 'Webhook：' + (e.message || e)));
  }

  const errors = (await Promise.all(jobs)).filter(Boolean);
  return errors.length ? { errors, channels: names } : { ok: true, channels: names };
}
