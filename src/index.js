/**
 * AI IDE 云端多账号自动签到 · Cloudflare Worker 入口
 *
 * 融合：
 * - workbuddy-trae-checkin（Cloudflare Workers 云端底座 + Trae / WorkBuddy / Qoder）
 * - workbuddy-auto-signin（WorkBuddy 成长中心全套 + AI 国际版 + Qoder 国际版 + Server酱）
 * - 针对 Cloudflare Workers 免费版 50 次 subrequest 限制设计的预算控制与分批轮转调度
 */

import { bjDateTime } from './core/crypto.js';
import { SubrequestBudget } from './core/budget.js';
import {
  htmlResponse,
  jsonResponse,
  readJsonBody,
  requireAdmin,
  requireCron,
} from './core/http.js';
import * as Trae from './platforms/trae.js';
import * as WorkBuddy from './platforms/workbuddy.js';
import * as Qoder from './platforms/qoder.js';
import {
  loadNotifyConfig,
  notifyChannels,
  notifyConfigForUi,
  notifyRun,
  saveNotifyConfig,
} from './notify/index.js';
import { QQ_OPENID_HELPER } from './notify/qq-helper.js';
import { PAGE } from './ui/page.js';

/**
 * 免费版多账号智能批处理调度：
 * - mode = 'signin' ：三平台仅基础签到（快速、每号 3~4 次 fetch，优先保证所有账号当天不断签）
 * - mode = 'growth' ：先补跑未签账号，剩余预算全部用于 WorkBuddy 成长中心公平轮转
 * - mode = 'auto'   ：先跑三平台基础签到，若剩余子请求预算 >= 12 次再顺带轮转 WorkBuddy 成长中心
 */
export async function runScheduled(
  env,
  {
    mode = 'auto',
    platform = 'all',
    force = false,
    notify = true,
    forceNotify = false,
    fetchImpl = globalThis.fetch,
  } = {}
) {
  const budget = SubrequestBudget.fromEnv(env);
  const out = {};
  const want = (p) => platform === 'all' || platform === p;

  // 第一阶段：每日基础签到（低开销，保证多账号全覆盖）
  if (mode === 'signin' || mode === 'auto' || mode === 'growth') {
    if (want('trae') && budget.canAfford(4)) {
      try {
        out.trae = await Trae.runBatch(env, { force, budget, fetchImpl });
      } catch (e) {
        out.trae = { error: e.message || String(e) };
      }
    }
    if (want('wb') && budget.canAfford(3)) {
      try {
        out.wb = await WorkBuddy.runBatch(env, { mode: 'signin', force, budget, fetchImpl });
      } catch (e) {
        out.wb = { error: e.message || String(e) };
      }
    }
    if (want('qoder') && budget.canAfford(3)) {
      try {
        out.qoder = await Qoder.runBatch(env, { force, budget, fetchImpl });
      } catch (e) {
        out.qoder = { error: e.message || String(e) };
      }
    }
  }

  // 第二阶段：WorkBuddy 成长中心公平轮转（按剩余预算能跑几个跑几个，跑不完的自动留到下一轮 Cron）
  if (want('wb') && (mode === 'growth' || mode === 'auto') && budget.canAfford(10)) {
    try {
      const growthOut = await WorkBuddy.runBatch(env, { mode: 'growth', force, budget, fetchImpl });
      if (!out.wb || out.wb.error) {
        out.wb = growthOut;
      } else {
        // 合并签到与成长结果（按账号 id 归并）
        const byId = new Map((out.wb.results || []).map((r) => [r.id, { ...r }]));
        for (const gr of growthOut.results || []) {
          const prev = byId.get(gr.id);
          if (!prev) {
            byId.set(gr.id, gr);
          } else {
            const combinedMsg = [prev.msg, gr.msg].filter((s) => s && s !== '今日已签' && s !== '近期已轮询成长中心').join('；');
            prev.msg = combinedMsg || gr.msg || prev.msg;
            prev.creditsGained = (prev.creditsGained || 0) + (gr.creditsGained || 0);
            prev.growthCredits = gr.growthCredits || 0;
            if (gr.remainingCredits != null) prev.remainingCredits = gr.remainingCredits;
            if (gr.state === 'token_dead' || gr.state === 'error') prev.state = gr.state;
            else if (prev.state === 'skipped' && gr.state === 'checked') prev.state = 'checked';
            else if (gr.state === 'deferred' && prev.state === 'skipped') prev.state = 'deferred';
          }
        }
        const merged = Array.from(byId.values());
        out.wb = {
          ...out.wb,
          mode,
          checked: merged.filter((r) => r.state === 'checked').length,
          already: merged.filter((r) => ['already', 'skipped'].includes(r.state)).length,
          deferred: merged.filter((r) => r.state === 'deferred' || r.partial).length,
          failed: merged.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
          results: merged,
        };
      }
    } catch (e) {
      if (!out.wb) out.wb = { error: e.message || String(e) };
    }
  }

  const result = {
    at: bjDateTime(),
    mode,
    ...out,
    budget: budget.snapshot(),
  };

  if (notify) {
    try {
      const n = await notifyRun(env, result, { forceSend: forceNotify, budget, fetchImpl });
      result.notify = n;
      if (n?.errors) result.notifyError = n.errors;
    } catch (e) {
      result.notifyError = [e.message || String(e)];
    }
  }

  result.budget = budget.snapshot();
  return result;
}

export async function handleFetch(request, env, ctx, { fetchImpl = globalThis.fetch } = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  try {
    if (path === '/' || path === '/index.html') return htmlResponse(PAGE);

    if (path === '/qq/openid-helper.mjs' && method === 'GET') {
      return new Response(QQ_OPENID_HELPER, {
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    // Trae 根路径回调
    if (path === '/oauth/callback' && method === 'GET') {
      return Trae.handleOauthCallback(request, env);
    }
    if (path === '/oauth/probe') {
      return new Response('ok', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
    }

    // 外部定时器入口（支持 mode=auto|signin|growth & platform=all|trae|wb|qoder）
    if (path === '/cron') {
      const c = requireCron(request, env);
      if (!c.ok) return c.res;
      const mode = url.searchParams.get('mode') || 'auto';
      const platform = url.searchParams.get('platform') || 'all';
      const force = url.searchParams.get('force') === '1';
      const notify = url.searchParams.get('notify') !== '0';
      const forceNotify = url.searchParams.get('forceNotify') === '1';
      return jsonResponse(
        await runScheduled(env, { mode, platform, force, notify, forceNotify, fetchImpl })
      );
    }

    // 管理员接口鉴权
    if (
      path.startsWith('/api/') ||
      path.startsWith('/trae/api/') ||
      path.startsWith('/wb/api/') ||
      path.startsWith('/qoder/api/')
    ) {
      const a = requireAdmin(request, env);
      if (!a.ok) return a.res;
    }

    if (path === '/api/ping' && method === 'GET') {
      return jsonResponse({ ok: true });
    }

    if (path === '/api/run-all' && method === 'POST') {
      const force = url.searchParams.get('force') === '1';
      const mode = url.searchParams.get('mode') || 'auto';
      return jsonResponse(await runScheduled(env, { mode, force, notify: true, forceNotify: true, fetchImpl }));
    }

    // 前端逐号跑完后的汇总通知接口
    if (path === '/api/notify/summary' && method === 'POST') {
      const body = await readJsonBody(request);
      const summary = {
        at: bjDateTime(),
        mode: body.mode || '控制台汇总',
        trae: body.trae,
        wb: body.wb,
        qoder: body.qoder,
      };
      const budget = SubrequestBudget.fromEnv(env);
      const r = await notifyRun(env, summary, { forceSend: false, budget, fetchImpl });
      return jsonResponse(r);
    }

    if (path === '/api/notify' && method === 'GET') {
      return jsonResponse(await notifyConfigForUi(env));
    }

    if (path === '/api/notify' && method === 'POST') {
      const body = await readJsonBody(request);
      const prev = await loadNotifyConfig(env);
      const pick = (next, key, fallback) => {
        const v = String(next?.[key] ?? '').trim();
        return v || String(fallback?.[key] ?? '');
      };
      const tIn = body.telegram || {};
      const qIn = body.qq || {};
      const scIn = body.serverchan || {};
      const cfg = {
        quietIdle: body.quietIdle !== false,
        telegram: {
          enabled: tIn.enabled !== false,
          token: pick(tIn, 'token', prev.telegram),
          chatId: String(tIn.chatId ?? '').trim(),
        },
        qq: {
          enabled: qIn.enabled !== false,
          appId: String(qIn.appId ?? '').trim(),
          secret: pick(qIn, 'secret', prev.qq),
          openid: String(qIn.openid ?? '').trim(),
          sandbox: !!qIn.sandbox,
        },
        serverchan: {
          enabled: scIn.enabled !== false,
          sendKey: pick(scIn, 'sendKey', prev.serverchan),
        },
      };
      await saveNotifyConfig(env, cfg);
      const { channels } = await notifyChannels(env);
      return jsonResponse({ ok: true, channels: Object.keys(channels) });
    }

    if (path === '/api/notify/test' && method === 'POST') {
      const { channels } = await notifyChannels(env);
      if (!Object.keys(channels).length) {
        return jsonResponse({ error: '请先至少配置一个通知渠道（Server酱 / Telegram / QQ）' }, 400);
      }
      const demo = {
        at: bjDateTime(),
        mode: '测试推送',
        trae: { results: [{ label: 'Trae 主号', state: 'checked', msg: '+50 积分', credits: 1250 }] },
        wb: { results: [{ label: 'WorkBuddy 主号', state: 'checked', msg: '+100 积分；领旅行礼物 +30 积分', remainingCredits: 2480 }] },
        qoder: { results: [{ label: 'Qoder Pro', state: 'checked', msg: '领取成功 +100 Credits' }] },
      };
      const budget = SubrequestBudget.fromEnv(env);
      const r = await notifyRun(env, demo, { forceSend: true, budget, fetchImpl });
      return jsonResponse({ ...r, channels: Object.keys(channels) });
    }

    if (path === '/trae' || path === '/wb' || path === '/qoder') {
      return Response.redirect(url.origin + '/', 302);
    }

    const budget = SubrequestBudget.fromEnv(env);
    if (path.startsWith('/trae/')) {
      return Trae.handleRoute(path.slice(5), request, env, { budget, fetchImpl });
    }
    if (path.startsWith('/wb/')) {
      return WorkBuddy.handleRoute(path.slice(3), request, env, { budget, fetchImpl });
    }
    if (path.startsWith('/qoder/')) {
      return Qoder.handleRoute(path.slice(6), request, env, { budget, fetchImpl });
    }

    return jsonResponse({ error: 'not found' }, 404);
  } catch (e) {
    return jsonResponse({ error: e.message || String(e) }, 500);
  }
}

export default {
  fetch(request, env, ctx) {
    return handleFetch(request, env, ctx);
  },

  /**
   * Cloudflare Cron Trigger 入口：
   * - UTC 0 点（北京时间 08:xx）主签到 cron：优先三平台基础签到 + 剩余预算跑成长中心
   * - 其他轮询 cron（如 15 *\/2 * * *）：补签 + WorkBuddy 成长中心分批轮转
   */
  async scheduled(event, env, ctx) {
    const cronExpr = String(event?.cron || '');
    const isDailyPrimary = /^\d+\s+0\s+\*\s+\*\s+\*$/.test(cronExpr.trim());
    const mode = isDailyPrimary ? 'auto' : 'growth';
    ctx.waitUntil(
      runScheduled(env, {
        mode,
        platform: 'all',
        force: false,
        notify: true,
        forceNotify: false,
      }).catch(() => {})
    );
  },
};
