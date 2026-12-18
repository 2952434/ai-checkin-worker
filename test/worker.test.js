import test from 'node:test';
import assert from 'node:assert/strict';
import workerDefault, { handleFetch, runScheduled } from '../dist/worker.js';

function createMemKv() {
  const map = new Map();
  return {
    _map: map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, v); },
    async delete(k) { map.delete(k); },
  };
}

function makeEnv(extra = {}) {
  const bytes = new Uint8Array(32).fill(42);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return {
    KV: createMemKv(),
    MASTER_KEY: btoa(s),
    ADMIN_TOKEN: 'admin-secret',
    CRON_SECRET: 'cron-secret',
    CF_SUBREQUEST_LIMIT: '42',
    ...extra,
  };
}

test('打包后的 dist/worker.js 完整导出 fetch 与 scheduled 且页面和鉴权正常', async () => {
  assert.equal(typeof workerDefault.fetch, 'function');
  assert.equal(typeof workerDefault.scheduled, 'function');

  const env = makeEnv();
  const home = await handleFetch(new Request('https://example.workers.dev/'), env, {});
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /云端多账号签到控制台/);
  assert.match(html, /Webhook 通知/);
  assert.doesNotMatch(html, /QQ 官方机器人/);
  assert.doesNotMatch(html, /Server酱/);

  const unauth = await handleFetch(new Request('https://example.workers.dev/api/ping'), env, {});
  assert.equal(unauth.status, 401);

  const auth = await handleFetch(
    new Request('https://example.workers.dev/api/ping', { headers: { 'X-Admin-Token': 'admin-secret' } }),
    env,
    {}
  );
  assert.equal(auth.status, 200);
});

test('多账号免费版分批调度：5 个 WorkBuddy 账号严格不超 42 次子请求上限，分轮全部完成', async () => {
  const env = makeEnv({ CF_SUBREQUEST_LIMIT: '30', TG_BOT_TOKEN: '111:AAA', TG_CHAT_ID: '999' });
  const adminHeaders = { 'X-Admin-Token': 'admin-secret', 'Content-Type': 'application/json' };

  const mockFetch = async (url) => {
    const u = new URL(url);
    if (u.host === 'api.telegram.org') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'at-new', refreshToken: 'rt-new', uid: 'u-1' } }), { status: 200 });
    }
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
      return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false, streak_days: 3, total_credits: 300 } }), { status: 200 });
    }
    if (u.pathname === '/v2/billing/meter/daily-checkin') {
      return new Response(JSON.stringify({ code: 0, data: { credit: 100 } }), { status: 200 });
    }
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      return new Response(JSON.stringify({ code: 0, data: { TotalCredits: 1500 } }), { status: 200 });
    }
    if (u.pathname === '/v2/activity/growth/buddy/travel/status') {
      return new Response(JSON.stringify({ code: 0, data: { state: 'idle', daily_limit_reached: true } }), { status: 200 });
    }
    if (u.pathname === '/v2/activity/growth/streak') {
      return new Response(JSON.stringify({ code: 0, data: { launch_date: '2026-06-17', makeup_cards: 0, streak: { days: 3, makeup_dates: [] } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
  };

  // 导入 5 个 WorkBuddy 账号（含 1 个 AI 国际版）
  for (let i = 1; i <= 5; i++) {
    const res = await handleFetch(
      new Request('https://example.workers.dev/wb/api/import', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          label: `号-${i}`,
          edition: i === 5 ? 'ai' : 'cn',
          refreshToken: `rt-${i}`,
          uid: `uid-${i}`,
        }),
      }),
      env,
      {},
      { fetchImpl: mockFetch }
    );
    assert.equal(res.status, 200);
  }

  // 第 1 轮（mode=signin）：5 个账号每个 ~4 次 fetch，20 次左右即可全部完成每日签到，且不超 30 上限
  const round1 = await runScheduled(env, { mode: 'signin', fetchImpl: mockFetch });
  assert.ok(round1.budget.used <= 30, `第1轮子请求超限: ${round1.budget.used}`);
  assert.equal(round1.wb.checked, 5);

  // 第 2 轮（mode=growth）：受 30 次预算限制（业务额度 26 次），应完成部分账号，其余安全标记 deferred 留给下轮，绝不报错
  const round2 = await runScheduled(env, { mode: 'growth', fetchImpl: mockFetch });
  assert.ok(round2.budget.used <= 30, `第2轮子请求超限: ${round2.budget.used}`);
  assert.equal(round2.wb.failed, 0);
  assert.ok(round2.wb.deferred > 0, '预期剩余账号安全推迟到下轮');

  // 验证 KV 里存的是加密密文，不含明文 refreshToken
  for (const [k, v] of env.KV._map.entries()) {
    if (k.startsWith('wb:acct:')) {
      assert.ok(!String(v).includes('rt-new'), 'KV 中不应存在明文令牌');
      const box = JSON.parse(v);
      assert.equal(box.v, 1);
    }
  }
});
