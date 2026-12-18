import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isQuietRun,
  notifyRun,
} from '../src/notify/index.js';

test('isQuietRun 正确识别轮询空跑与有收益/报错场景', () => {
  assert.equal(
    isQuietRun({
      trae: { results: [{ label: 't1', state: 'skipped' }] },
      wb: { results: [{ label: 'w1', state: 'already', creditsGained: 0 }] },
      qoder: { results: [{ label: 'q1', state: 'idle' }] },
    }),
    true
  );
  assert.equal(
    isQuietRun({
      wb: { results: [{ label: 'w1', state: 'checked', creditsGained: 30 }] },
    }),
    false
  );
  assert.equal(
    isQuietRun({
      trae: { results: [{ label: 't1', state: 'token_dead' }] },
    }),
    false
  );
});

test('notifyRun 在 quietIdle 模式下空跑静默，有收益时并发推送 Telegram 与 QQ', async () => {
  const hits = [];
  const mockFetch = async (url) => {
    hits.push(url);
    if (url.includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.includes('getAppAccessToken')) return new Response(JSON.stringify({ access_token: 'qq-at', expires_in: 7200 }), { status: 200 });
    if (url.includes('api.sgroup.qq.com')) return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const env = {
    KV: { async get() { return null; }, async put() {}, async delete() {} },
    TG_BOT_TOKEN: '111:AAA',
    TG_CHAT_ID: '999',
    QQ_APP_ID: 'app-1',
    QQ_APP_SECRET: 'sec-1',
    QQ_OPENID: 'open-1',
  };

  const r1 = await notifyRun(
    env,
    { at: '2026-10-10 10:00:00 +08:00', wb: { results: [{ label: 'A', state: 'skipped' }] } },
    { fetchImpl: mockFetch }
  );
  assert.equal(r1.skipped, true);
  assert.equal(r1.reason, 'quiet_idle');
  assert.equal(hits.length, 0);

  const r2 = await notifyRun(
    env,
    { at: '2026-10-10 10:00:00 +08:00', wb: { results: [{ label: 'A', state: 'checked', msg: '+100 积分', creditsGained: 100 }] } },
    { fetchImpl: mockFetch }
  );
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.channels, ['telegram', 'qq']);
  assert.equal(hits.length, 3); // TG sendMessage + QQ getAppAccessToken + QQ sendMessage
});
