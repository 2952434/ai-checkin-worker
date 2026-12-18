/**
 * HTTP 响应、鉴权与带超时/子请求预算追踪的 fetch 封装
 */

import { timingSafeEqual } from './crypto.js';
import { BudgetExhaustedError } from './budget.js';

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    },
  });
}

export function requireAdmin(request, env) {
  const url = new URL(request.url);
  const given =
    request.headers.get('X-Admin-Token') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    url.searchParams.get('token');
  if (!env?.ADMIN_TOKEN) {
    return { ok: false, res: jsonResponse({ error: '未配置 ADMIN_TOKEN 环境变量' }, 500) };
  }
  if (!timingSafeEqual(given, env.ADMIN_TOKEN)) {
    return { ok: false, res: jsonResponse({ error: '登录密码不正确' }, 401) };
  }
  return { ok: true };
}

export function requireCron(request, env) {
  const secret = env?.CRON_SECRET || env?.ADMIN_TOKEN;
  const url = new URL(request.url);
  const given = request.headers.get('X-Cron-Secret') || url.searchParams.get('key');
  if (!secret) {
    return { ok: false, res: jsonResponse({ error: '未配置 CRON_SECRET / ADMIN_TOKEN' }, 500) };
  }
  if (!timingSafeEqual(given, secret)) {
    return { ok: false, res: jsonResponse({ error: '口令不对' }, 401) };
  }
  return { ok: true };
}

export async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

/**
 * 统一受控 fetch：
 * - 自动计入 SubrequestBudget（若提供），避免撞 Cloudflare 免费版 50 次硬限制
 * - 自动 AbortController 超时保护
 * - 自动解析 JSON 响应（非 JSON 时安全保留 text）
 */
export async function trackedFetch(
  url,
  {
    method = 'GET',
    headers = {},
    body,
    timeout = 15000,
    budget = null,
    forNotify = false,
    fetchImpl = globalThis.fetch,
  } = {}
) {
  if (budget) {
    budget.acquire(1, { forNotify });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const init = {
      method,
      headers,
      signal: ctrl.signal,
    };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetchImpl(url, init);
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    return { status: res.status, ok: res.ok, json, text, headers: res.headers };
  } catch (err) {
    if (err instanceof BudgetExhaustedError) throw err;
    const msg = err?.name === 'AbortError' ? `请求超时 (${timeout}ms)` : err?.message || String(err);
    const e = new Error(msg);
    e.isNetwork = true;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
