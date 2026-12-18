import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isQuietRun,
  notifyRun,
  resolveServerChanUrl,
  sendServerChan,
} from '../src/notify/index.js';

test('resolveServerChanUrl 同时支持 Server酱 Turbo (SCT...) 与 Server酱³ (sctp<uid>t...)', () => {
  assert.equal(
    resolveServerChanUrl('SCT123456abcdef'),
    'https://sctapi.ftqq.com/SCT123456abcdef.send'
  );
  assert.equal(
    resolveServerChanUrl('sctp9876tsecretKey'),
    'https://9876.push.ft07.com/send/sctp9876tsecretKey.send'
  );
  assert.throws(() => resolveServerChanUrl('INVALID_KEY'), /SendKey/);
  assert.throws(() => resolveServerChanUrl('sctpNOTNUMt123'), /SendKey/);
});

test('sendServerChan 出错时绝不泄露 SendKey', async () => {
  const secretKey = 'SCT99999SUPERSECRET';
  const mockFetch = async () => new Response('{"code":40001}', { status: 400 });
  await assert.rejects(
    () => sendServerChan({ sendKey: secretKey }, 'title', 'body', { fetchImpl: mockFetch }),
    (err) => {
      assert.ok(!err.message.includes(secretKey), '错误日志中不应包含 SendKey');
      return true;
    }
  );
});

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

test('notifyRun 在 quietIdle 模式下空跑静默，有收益时并发推送 Server酱与 Telegram', async () => {
  const hits = [];
  const mockFetch = async (url) => {
    hits.push(url);
    if (url.includes('sctapi.ftqq.com')) return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    if (url.includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const env = {
    KV: { async get() { return null; }, async put() {}, async delete() {} },
    SERVERCHAN_SENDKEY: 'SCT12345abc',
    TG_BOT_TOKEN: '111:AAA',
    TG_CHAT_ID: '999',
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
  assert.equal(hits.length, 2);
});
