import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWebhookPayload,
  detectWebhookPreset,
  isQuietRun,
  notifyRun,
  parseCustomHeaders,
  sendWebhook,
} from '../src/notify/index.js';

test('detectWebhookPreset 按 URL 自动识别企业微信 / 钉钉 / 飞书 / Discord / Bark / 通用', () => {
  assert.equal(detectWebhookPreset('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc'), 'wecom');
  assert.equal(detectWebhookPreset('https://oapi.dingtalk.com/robot/send?access_token=xyz'), 'dingtalk');
  assert.equal(detectWebhookPreset('https://open.feishu.cn/open-apis/bot/v2/hook/123'), 'feishu');
  assert.equal(detectWebhookPreset('https://discord.com/api/webhooks/1/abc'), 'discord');
  assert.equal(detectWebhookPreset('https://api.day.app/mykey'), 'bark');
  assert.equal(detectWebhookPreset('https://hooks.example.com/notify'), 'generic');
  assert.equal(detectWebhookPreset('https://hooks.example.com/notify', 'feishu'), 'feishu');
});

test('buildWebhookPayload 为各预设生成正确的 JSON 载荷', () => {
  assert.deepEqual(buildWebhookPayload('wecom', 'T', 'hello'), { msgtype: 'text', text: { content: 'hello' } });
  assert.deepEqual(buildWebhookPayload('feishu', 'T', 'hello'), { msg_type: 'text', content: { text: 'hello' } });
  assert.deepEqual(buildWebhookPayload('discord', 'T', 'hello'), { content: 'hello' });
  assert.deepEqual(buildWebhookPayload('bark', 'T', 'hello'), { title: 'T', body: 'hello' });
  const generic = buildWebhookPayload('generic', 'T', 'hello', { at: '2026-10-10', mode: 'auto' });
  assert.equal(generic.title, 'T');
  assert.equal(generic.text, 'hello');
  assert.equal(generic.content, 'hello');
  assert.equal(generic.mode, 'auto');
});

test('parseCustomHeaders 同时支持多行 Key: Value 和 JSON 对象', () => {
  assert.deepEqual(parseCustomHeaders('Authorization: Bearer abc\nX-Tag: checkin'), {
    Authorization: 'Bearer abc',
    'X-Tag': 'checkin',
  });
  assert.deepEqual(parseCustomHeaders('{"X-Secret":"123"}'), { 'X-Secret': '123' });
  assert.throws(() => parseCustomHeaders('bad-header-line'), /格式无效/);
});

test('sendWebhook 正确识别企业微信/飞书业务错误码且不泄露 URL query 密钥', async () => {
  const mockFetch = async () => new Response(JSON.stringify({ errcode: 93000, errmsg: 'invalid key' }), { status: 200 });
  await assert.rejects(
    () => sendWebhook({ url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SUPER_SECRET' }, 'T', 'hi', {}, { fetchImpl: mockFetch }),
    (err) => {
      assert.match(err.message, /errcode=93000/);
      assert.ok(!err.message.includes('SUPER_SECRET'));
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
    isQuietRun({ wb: { results: [{ label: 'w1', state: 'checked', creditsGained: 30 }] } }),
    false
  );
  assert.equal(
    isQuietRun({ trae: { results: [{ label: 't1', state: 'token_dead' }] } }),
    false
  );
});

test('notifyRun 在 quietIdle 模式下空跑静默，有收益时并发推送 Telegram 与 Webhook', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
  };
  const env = {
    KV: { async get() { return null; }, async put() {}, async delete() {} },
    TG_BOT_TOKEN: '111:AAA',
    TG_CHAT_ID: '999',
    WEBHOOK_URL: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    WEBHOOK_HEADERS: 'X-From: checkin-worker',
  };

  const r1 = await notifyRun(
    env,
    { at: '2026-10-10 10:00:00 +08:00', wb: { results: [{ label: 'A', state: 'skipped' }] } },
    { fetchImpl: mockFetch }
  );
  assert.equal(r1.skipped, true);
  assert.equal(r1.reason, 'quiet_idle');
  assert.equal(calls.length, 0);

  const r2 = await notifyRun(
    env,
    { at: '2026-10-10 10:00:00 +08:00', wb: { results: [{ label: 'A', state: 'checked', msg: '+100 积分', creditsGained: 100 }] } },
    { fetchImpl: mockFetch }
  );
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.channels, ['telegram', 'webhook']);
  assert.equal(calls.length, 2);
  const wh = calls.find((c) => c.url.includes('qyapi.weixin.qq.com'));
  assert.equal(wh.headers['X-From'], 'checkin-worker');
  assert.equal(wh.body.msgtype, 'text');
  assert.match(wh.body.text.content, /\+100 积分/);
});
