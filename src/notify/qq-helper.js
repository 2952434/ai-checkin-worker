/**
 * 本机抓 QQ 官方机器人 user_openid 的辅助脚本（由 /qq/openid-helper.mjs 下发）
 */
export const QQ_OPENID_HELPER = `#!/usr/bin/env node
/**
 * 获取 QQ 官方机器人给你的 user_openid（无需域名、无需备案，仅需 Node 18+）
 * 用法：node openid-helper.mjs <AppID> <AppSecret>
 */
const [appId, secret] = process.argv.slice(2);
if (!appId || !secret) {
  console.error('用法: node openid-helper.mjs <AppID> <AppSecret>');
  process.exit(1);
}
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API = 'https://api.sgroup.qq.com';
const INTENTS_GROUP_AND_C2C = 1 << 25;

async function main() {
  console.log('1/3 换取 access_token…');
  const tr = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: secret }),
  });
  const tj = await tr.json().catch(() => ({}));
  if (!tj.access_token) {
    console.error('✗ 换取 token 失败：' + JSON.stringify(tj));
    process.exit(1);
  }
  console.log('2/3 获取 WebSocket 网关…');
  const gr = await fetch(API + '/gateway', {
    headers: { authorization: 'QQBot ' + tj.access_token },
  });
  const gj = await gr.json().catch(() => ({}));
  if (!gj.url) {
    console.error('✗ 获取网关失败：' + JSON.stringify(gj));
    process.exit(1);
  }
  console.log('3/3 已连接，请在 60 秒内用手机 QQ 给机器人发一条私聊消息…\\n');
  const ws = new WebSocket(gj.url);
  let seq = null;
  let heartbeat = null;
  const timer = setTimeout(() => {
    console.error('✗ 超时：60 秒内没收到消息。请确认机器人已开通私聊事件权限。');
    cleanup(1);
  }, 60000);
  function cleanup(code) {
    clearTimeout(timer);
    if (heartbeat) clearInterval(heartbeat);
    try { ws.close(); } catch (e) {}
    setTimeout(() => process.exit(code), 80);
  }
  ws.onmessage = (ev) => {
    let p;
    try { p = JSON.parse(ev.data); } catch { return; }
    if (p.s) seq = p.s;
    if (p.op === 10) {
      ws.send(JSON.stringify({
        op: 2,
        d: {
          token: 'QQBot ' + tj.access_token,
          intents: INTENTS_GROUP_AND_C2C,
          shard: [0, 1],
          properties: { $os: 'linux', $browser: 'node', $device: 'node' },
        },
      }));
      heartbeat = setInterval(() => { try { ws.send(JSON.stringify({ op: 1, d: seq })); } catch {} }, 40000);
      return;
    }
    if (p.op === 9) { console.error('✗ 鉴权失败：请确认开通了私聊消息事件。'); cleanup(1); return; }
    if (p.op !== 0 || !p.t) return;
    const d = p.d || {};
    const author = d.author || {};
    const oid = author.user_openid || author.member_openid || d.user_openid || '';
    if (oid) {
      console.log('\\n✅ 拿到了 OpenID：\\n\\n   ' + oid + '\\n');
      cleanup(0);
    }
  };
}
main().catch((e) => { console.error('✗ ' + (e?.message || e)); process.exit(1); });
`;
