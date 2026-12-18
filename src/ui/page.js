/**
 * Web 控制台页面（自包含 HTML + CSS + Vanilla JS，零外部 CDN 依赖）
 *
 * 免费版防超限关键设计：
 * - 点击「全部签到」或「单平台全部运行」时，由浏览器按账号逐个调用单账号执行 API
 *   （每次请求独享 Cloudflare Workers 50 次 subrequest 配额），实时展示进度，
 *   绑定几十个账号也能稳定跑完，跑完后统一触发一次汇总通知。
 */

export const BUILD = '2026-12-18';

export const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>云端签到控制台 · Trae + WorkBuddy + Qoder</title>
<style>
:root{
  --bg:#eef2f6;--surface:#ffffff;--surface-2:#f6f8fb;--line:rgba(15,23,42,.09);--line-2:rgba(15,23,42,.16);
  --txt:#0f172a;--dim:#64748b;--pri:#0d8a61;--pri-2:#0a6c4c;--pri-ink:#ffffff;--ring:rgba(13,138,97,.18);
  --ok:#0d8a61;--ok-bg:rgba(13,138,97,.11);--warn:#9a6407;--warn-bg:rgba(217,119,6,.13);
  --bad:#c83226;--bad-bg:rgba(200,50,38,.11);--info:#2563eb;--info-bg:rgba(37,99,235,.10);
  --idle:#64748b;--idle-bg:rgba(15,23,42,.06);--sh:0 12px 30px -18px rgba(15,23,42,.25);
  --r:14px;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#090d12;--surface:#111822;--surface-2:#0d131c;--line:rgba(255,255,255,.08);--line-2:rgba(255,255,255,.16);
    --txt:#e8eef5;--dim:#8b9bb0;--pri:#2fd07e;--pri-2:#22b36a;--pri-ink:#03140c;--ring:rgba(47,208,126,.22);
    --ok:#3ddc97;--ok-bg:rgba(61,220,151,.14);--warn:#f0b44c;--warn-bg:rgba(240,180,76,.14);
    --bad:#ff7d6e;--bad-bg:rgba(255,125,110,.14);--info:#60a5fa;--info-bg:rgba(96,165,250,.15);
    --idle:#94a3b8;--idle-bg:rgba(255,255,255,.07);--sh:0 18px 40px -22px rgba(0,0,0,.9);
  }
}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:1380px;margin:0 auto;padding:22px 20px 64px}
.gate{max-width:420px;margin:10vh auto;background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:30px;box-shadow:var(--sh)}
.gate h1{margin:0 0 6px;font-size:20px}
.gate p{margin:0 0 18px;color:var(--dim);font-size:13px}
.bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;padding:16px 20px;background:var(--surface);border:1px solid var(--line);border-radius:16px;box-shadow:var(--sh);margin-bottom:18px}
.brand{display:flex;align-items:center;gap:12px}
.logo{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;background:linear-gradient(145deg,var(--pri),var(--pri-2));color:#fff;font-weight:700;font-size:18px}
.brand h1{margin:0;font-size:17px;letter-spacing:-.01em}
.sub{font-size:12px;color:var(--dim)}
.ver{font-family:var(--mono);font-size:11px;padding:1px 6px;border-radius:5px;background:var(--idle-bg);margin-left:6px}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.pill-stat{padding:6px 12px;border-radius:10px;background:var(--surface-2);border:1px solid var(--line);font-size:13px}
.pill-stat b{color:var(--pri);font-family:var(--mono)}
button{appearance:none;border:1px solid var(--line-2);background:var(--surface);color:var(--txt);padding:8px 13px;border-radius:10px;font:inherit;font-weight:500;cursor:pointer;transition:.15s}
button:hover:not(:disabled){border-color:var(--pri);color:var(--pri)}
button:disabled{opacity:.55;cursor:not-allowed}
button.pri{background:var(--pri);border-color:var(--pri);color:var(--pri-ink)}
button.pri:hover:not(:disabled){background:var(--pri-2);border-color:var(--pri-2);color:var(--pri-ink)}
button.sm{padding:4px 9px;font-size:12px;border-radius:7px}
button.danger:hover:not(:disabled){border-color:var(--bad);color:var(--bad)}
input,textarea,select{width:100%;padding:9px 11px;border-radius:10px;border:1px solid var(--line-2);background:var(--surface-2);color:var(--txt);font:inherit;outline:none}
input:focus,textarea:focus,select:focus{border-color:var(--pri);box-shadow:0 0 0 3px var(--ring)}
textarea{resize:vertical;min-height:74px;font-family:var(--mono);font-size:12px}
.tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px}
.tab{display:inline-flex;align-items:center;gap:8px;padding:9px 15px;border-radius:12px;background:var(--surface);border:1px solid var(--line);font-weight:600}
.tab.active{background:var(--pri);border-color:var(--pri);color:var(--pri-ink)}
.tab .cnt{font-family:var(--mono);font-size:12px;padding:1px 7px;border-radius:99px;background:rgba(127,127,127,.16)}
.tab.active .cnt{background:rgba(0,0,0,.18);color:var(--pri-ink)}
.grid{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:18px;align-items:start}
@media (max-width:980px){.grid{grid-template-columns:1fr}}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:18px;box-shadow:var(--sh)}
.card-hd{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
.card-hd h2{margin:0;font-size:15px}
.hint{font-size:12px;color:var(--dim);line-height:1.5}
.table-wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;color:var(--dim);font-weight:600;white-space:nowrap}
tr:last-child td{border-bottom:none}
.num{font-family:var(--mono);white-space:nowrap}
.tag{display:inline-block;padding:2px 8px;border-radius:99px;font-size:11.5px;font-weight:600;white-space:nowrap}
.tag.ok{background:var(--ok-bg);color:var(--ok)}
.tag.warn{background:var(--warn-bg);color:var(--warn)}
.tag.bad{background:var(--bad-bg);color:var(--bad)}
.tag.info{background:var(--info-bg);color:var(--info)}
.tag.idle{background:var(--idle-bg);color:var(--idle)}
.rgn{display:inline-block;margin-left:5px;padding:1px 6px;border-radius:5px;font-size:11px;font-weight:500;background:var(--info-bg);color:var(--info)}
.rgn.ai,.rgn.global{background:var(--warn-bg);color:var(--warn)}
.lab-name{font-weight:600;cursor:pointer}
.lab-name:hover{color:var(--pri);text-decoration:underline}
.row-ops{display:flex;flex-wrap:wrap;gap:5px;white-space:nowrap}
.empty{text-align:center;padding:34px 12px;color:var(--dim)}
.box{padding:12px;border-radius:11px;background:var(--surface-2);border:1px solid var(--line);margin-top:10px}
.btn-group{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.toast{position:fixed;right:20px;bottom:20px;z-index:50;max-width:420px;padding:12px 15px;border-radius:12px;background:var(--txt);color:var(--surface);font-size:13px;box-shadow:var(--sh);opacity:0;transform:translateY(8px);pointer-events:none;transition:.2s}
.toast.show{opacity:1;transform:translateY(0)}
.prog{margin-bottom:14px;padding:11px 14px;border-radius:12px;background:var(--info-bg);color:var(--info);font-size:13px;display:flex;justify-content:space-between;align-items:center}
details{margin-top:12px;border-top:1px solid var(--line);padding-top:10px}
summary{cursor:pointer;font-size:12.5px;color:var(--dim);font-weight:600;user-select:none}
.field{margin-top:9px}
.field label{display:block;font-size:12px;color:var(--dim);margin-bottom:4px}
.modal-bg{position:fixed;inset:0;z-index:40;background:rgba(0,0,0,.48);display:grid;place-items:center;padding:18px}
.modal{width:min(600px,96vw);max-height:90vh;overflow:auto;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:22px;box-shadow:var(--sh)}
.modal h3{margin:0 0 4px;font-size:16px}
.sec{border:1px solid var(--line);border-radius:12px;padding:13px;margin-top:12px;background:var(--surface-2)}
.sec-hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:600;font-size:13.5px}
.chk{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:500;cursor:pointer}
.chk input{width:auto;margin:0}
.code-line{font-family:var(--mono);font-size:11.5px;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:8px;word-break:break-all;margin-top:6px}
.grow-msg{max-width:340px;font-size:12px;color:var(--dim);word-break:break-word;margin-top:3px}
</style>
</head>
<body>

<div id="gate" class="gate" hidden>
  <h1>云端签到控制台</h1>
  <p>Trae · WorkBuddy（国内/AI + 成长中心）· Qoder（国内/国际版）</p>
  <div class="field">
    <label for="pw">管理密码（ADMIN_TOKEN）</label>
    <input id="pw" type="password" placeholder="输入 ADMIN_TOKEN" autocomplete="current-password">
  </div>
  <div class="btn-group">
    <button id="loginBtn" class="pri" style="width:100%">登录控制台</button>
  </div>
  <div id="gateErr" class="hint" style="color:var(--bad);margin-top:10px"></div>
</div>

<div id="app" class="wrap" hidden>
  <div class="bar">
    <div class="brand">
      <div class="logo">✓</div>
      <div>
        <h1>云端多账号签到控制台 <span class="ver">${BUILD}</span></h1>
        <div class="sub">Trae · WorkBuddy 成长中心 · Qoder 双区 · 免费版防超限轮转</div>
      </div>
    </div>
    <div class="actions">
      <div class="pill-stat">今日已签 <b id="statDone">0/0</b></div>
      <button id="btnRunAll" class="pri">全部签到（逐号）</button>
      <button id="btnGrowthAll">全部成长中心</button>
      <button id="btnNotify">通知设置</button>
      <button id="btnRefresh">刷新</button>
      <button id="btnLogout">退出</button>
    </div>
  </div>

  <div id="progBar" class="prog" hidden>
    <span id="progText">正在执行…</span>
    <span id="progCount" class="num">0/0</span>
  </div>

  <div class="tabs">
    <button class="tab active" data-tab="wb">WorkBuddy <span class="cnt" id="cntWb">0/0</span></button>
    <button class="tab" data-tab="trae">Trae <span class="cnt" id="cntTrae">0/0</span></button>
    <button class="tab" data-tab="qoder">Qoder <span class="cnt" id="cntQoder">0/0</span></button>
  </div>

  <!-- WorkBuddy -->
  <section id="pane-wb" class="grid">
    <div class="card">
      <div class="card-hd">
        <div>
          <h2>WorkBuddy 账号列表</h2>
          <div class="hint">支持每日签到 + 成长中心全套（旅行/多端任务/等级/礼包/活动/补登/连登/盲盒/开Buddy）+ 真实余额</div>
        </div>
        <div class="btn-group" style="margin:0">
          <button class="sm" id="btnWbSigninAll">全跑签到</button>
          <button class="sm pri" id="btnWbGrowthAll">全跑成长中心</button>
        </div>
      </div>
      <div id="list-wb" class="table-wrap"><div class="empty">加载中…</div></div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 6px;font-size:15px">添加 WorkBuddy 账号</h2>
      <div class="hint">微信扫码自动入库并续期；支持国内版与 AI 国际版。</div>
      <div class="btn-group">
        <button class="pri" id="btnWbScanCn">微信扫码（国内版）</button>
        <button id="btnWbScanAi">扫码（AI 国际版）</button>
      </div>
      <div id="wbScanBox" class="box" hidden>
        <div id="wbScanMsg" class="hint">等待扫码确认…</div>
        <div class="btn-group">
          <button class="sm" id="btnWbOpenAgain">重新打开授权页</button>
          <button class="sm" id="btnWbCancel">取消</button>
        </div>
      </div>
      <details>
        <summary>手动导入 Token / 桌面凭据 JSON</summary>
        <div class="field">
          <label>版本</label>
          <select id="wbImpEd"><option value="cn">国内版 (copilot.tencent.com)</option><option value="ai">AI 国际版 (www.workbuddy.ai)</option></select>
        </div>
        <div class="field"><label>备注名（可选）</label><input id="wbImpLabel" placeholder="例如：主号"></div>
        <div class="field"><label>RefreshToken（或留空粘贴下方 JSON）</label><input id="wbImpRt" placeholder="refreshToken"></div>
        <div class="field"><label>或粘贴桌面端明文 workbuddy-desktop.info JSON</label><textarea id="wbImpJson" placeholder='{"auth":{"accessToken":"..."},"account":{"uid":"..."}}'></textarea></div>
        <div class="btn-group"><button class="pri sm" id="btnWbImport">导入账号</button></div>
      </details>
    </div>
  </section>

  <!-- Trae -->
  <section id="pane-trae" class="grid" hidden>
    <div class="card">
      <div class="card-hd">
        <div>
          <h2>Trae 账号列表</h2>
          <div class="hint">自动 ECDSA 设备签名续期 + 每日积分领取 + 限流智能冷却</div>
        </div>
        <button class="sm pri" id="btnTraeRunAll">全跑 Trae</button>
      </div>
      <div id="list-trae" class="table-wrap"><div class="empty">加载中…</div></div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 6px;font-size:15px">添加 Trae 账号（抖音扫码）</h2>
      <div class="hint">1. 点下方按钮打开官网扫码；2. 浏览器会跳到一个打不开的 <code>127.0.0.1</code> 页面；3. 复制完整地址栏链接粘到下方框中即生效。</div>
      <div class="btn-group">
        <button class="pri" id="btnTraeScan">打开 Trae 扫码页</button>
      </div>
      <div class="field" style="margin-top:12px">
        <label>粘贴 127.0.0.1 回调链接（粘贴即自动绑定）</label>
        <textarea id="traeClaimUrl" placeholder="http://127.0.0.1:17388/authorize?authCodeInfo=..."></textarea>
      </div>
      <div class="btn-group">
        <button class="sm pri" id="btnTraeClaim">提交绑定</button>
      </div>
      <div id="traeScanMsg" class="hint" style="margin-top:8px"></div>
    </div>
  </section>

  <!-- Qoder -->
  <section id="pane-qoder" class="grid" hidden>
    <div class="card">
      <div class="card-hd">
        <div>
          <h2>Qoder 账号列表</h2>
          <div class="hint">每日 10:00 (UTC+8) 刷新窗口 · 兼容国内版（qoder.com.cn）与国际版（qoder.com / openapi.qoder.sh）</div>
        </div>
        <button class="sm pri" id="btnQoderRunAll">全跑 Qoder</button>
      </div>
      <div id="list-qoder" class="table-wrap"><div class="empty">加载中…</div></div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 6px;font-size:15px">添加 Qoder 账号</h2>
      <div class="hint">打开官网确认设备授权，Worker 轮询到结果后自动加密入库。</div>
      <div class="btn-group">
        <button class="pri" id="btnQoderCn">添加账号（国内版）</button>
        <button id="btnQoderGlobal">添加账号（国际版）</button>
      </div>
      <div id="qoderScanBox" class="box" hidden>
        <div id="qoderScanMsg" class="hint">等待授权确认…</div>
        <div class="btn-group">
          <button class="sm" id="btnQoderOpenAgain">重新打开授权页</button>
          <button class="sm" id="btnQoderCancel">取消</button>
        </div>
      </div>
      <details>
        <summary>手动导入 Token / 绑定本机 UMID</summary>
        <div class="field">
          <label>区域</label>
          <select id="qdImpReg"><option value="cn">国内版 (openapi.qoder.com.cn)</option><option value="global">国际版 (openapi.qoder.sh)</option></select>
        </div>
        <div class="field"><label>备注名（可选）</label><input id="qdImpLabel" placeholder="例如：Qoder Pro"></div>
        <div class="field"><label>RefreshToken</label><input id="qdImpRt" placeholder="refresh_token（推荐）"></div>
        <div class="field"><label>AccessToken（可选）</label><input id="qdImpAt" placeholder="access_token"></div>
        <div class="field"><label>可选：Cosy-MachineToken</label><input id="qdImpMt" placeholder="留空使用默认伪装"></div>
        <div class="field"><label>可选：Cosy-MachineCode</label><input id="qdImpMc" placeholder="三件套需同时填写"></div>
        <div class="field"><label>可选：Cosy-MachineType</label><input id="qdImpMtype" placeholder="例如 1 / 2"></div>
        <div class="btn-group"><button class="pri sm" id="btnQoderImport">导入账号</button></div>
      </details>
    </div>
  </section>
</div>

<!-- 通知设置弹窗 -->
<div id="notifyModal" class="modal-bg" hidden>
  <div class="modal">
    <div class="card-hd" style="margin-bottom:6px">
      <h3>签到结果通知设置</h3>
      <button class="sm" id="btnNotifyClose">关闭</button>
    </div>
    <div class="hint">配置加密存入 KV；三个渠道相互独立，留空即停用。</div>
    <div class="field" style="margin-top:10px">
      <label class="chk"><input type="checkbox" id="nvQuietIdle" checked> 轮询空跑静默（每 2 小时轮询无新签/无成长奖励/无异常时不发消息，防止刷屏）</label>
    </div>

    <div class="sec">
      <div class="sec-hd">
        <span>Server酱（Turbo / Server酱³）</span>
        <label class="chk"><input type="checkbox" id="nvScOn"> 启用</label>
      </div>
      <div class="field">
        <label>SendKey（支持 SCT... 或 sctp&lt;uid&gt;t...）</label>
        <input id="nvScKey" placeholder="SCTxxxx 或 sctp1234t...">
      </div>
    </div>

    <div class="sec">
      <div class="sec-hd">
        <span>Telegram Bot</span>
        <label class="chk"><input type="checkbox" id="nvTgOn"> 启用</label>
      </div>
      <div class="field"><label>Bot Token</label><input id="nvTgToken" placeholder="123456:ABC-DEF..."></div>
      <div class="field"><label>Chat ID</label><input id="nvTgChat" placeholder="123456789"></div>
    </div>

    <div class="sec">
      <div class="sec-hd">
        <span>QQ 官方机器人</span>
        <label class="chk"><input type="checkbox" id="nvQqOn"> 启用</label>
      </div>
      <div class="field"><label>AppID</label><input id="nvQqApp" placeholder="AppID"></div>
      <div class="field"><label>AppSecret</label><input id="nvQqSec" placeholder="AppSecret"></div>
      <div class="field"><label>OpenID（user_openid）</label><input id="nvQqOpen" placeholder="通过下方本机脚本获取"></div>
      <div class="field"><label class="chk"><input type="checkbox" id="nvQqSand"> 沙箱环境</label></div>
      <div class="hint" style="margin-top:8px">获取 OpenID 命令（macOS / Linux，Windows 把 curl 换 curl.exe）：</div>
      <div class="code-line" id="qqCmd"></div>
    </div>

    <div class="btn-group" style="justify-content:flex-end;margin-top:14px">
      <button id="btnNotifyTest">保存并发送测试</button>
      <button class="pri" id="btnNotifySave">保存配置</button>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>
(function(){
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const state = {
    token: sessionStorage.getItem('ADMIN_TOKEN') || '',
    tab: 'wb',
    data: { wb: { accounts: [] }, trae: { accounts: [] }, qoder: { accounts: [] } },
    busy: false,
    wbTimer: null, wbUrl: '',
    qdTimer: null, qdUrl: '',
  };

  let toastT;
  function toast(msg){
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.remove('show'), 3200);
  }

  async function api(path, opts = {}){
    const headers = Object.assign({ 'X-Admin-Token': state.token }, opts.headers || {});
    if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const r = await fetch(path, Object.assign({}, opts, { headers }));
    const data = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
    if (!r.ok) {
      if (r.status === 401) {
        sessionStorage.removeItem('ADMIN_TOKEN');
        state.token = '';
        showGate('密码失效，请重新登录');
      }
      throw new Error(data.error || ('HTTP ' + r.status));
    }
    return data;
  }

  function showGate(err){
    $('#app').hidden = true;
    $('#gate').hidden = false;
    $('#gateErr').textContent = err || '';
    setTimeout(() => $('#pw').focus(), 40);
  }

  function showApp(){
    $('#gate').hidden = true;
    $('#app').hidden = false;
    loadAll();
  }

  async function tryLogin(pw){
    state.token = pw.trim();
    if (!state.token) return;
    $('#loginBtn').disabled = true;
    $('#gateErr').textContent = '';
    try {
      await api('/api/ping');
      sessionStorage.setItem('ADMIN_TOKEN', state.token);
      showApp();
    } catch (e) {
      $('#gateErr').textContent = e.message;
    } finally {
      $('#loginBtn').disabled = false;
    }
  }

  $('#loginBtn').onclick = () => tryLogin($('#pw').value);
  $('#pw').onkeydown = (e) => { if (e.key === 'Enter') tryLogin($('#pw').value); };
  $('#btnLogout').onclick = () => { sessionStorage.removeItem('ADMIN_TOKEN'); state.token = ''; showGate(''); };

  document.querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => {
      state.tab = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
      ['wb', 'trae', 'qoder'].forEach(k => { $('#pane-' + k).hidden = k !== state.tab; });
    };
  });

  function stateTag(st, signedToday, cooldownUntil){
    if (cooldownUntil && cooldownUntil > Date.now()) {
      const m = Math.ceil((cooldownUntil - Date.now()) / 60000);
      return '<span class="tag warn">限流 ' + m + 'm</span>';
    }
    if (st === 'token_dead') return '<span class="tag bad">令牌失效</span>';
    if (st === 'error') return '<span class="tag bad">失败</span>';
    if (st === 'pending') return '<span class="tag warn">待确认</span>';
    if (st === 'rate') return '<span class="tag warn">限流</span>';
    if (st === 'deferred') return '<span class="tag info">下轮继续</span>';
    if (signedToday || st === 'checked' || st === 'already') return '<span class="tag ok">已签</span>';
    if (st === 'idle') return '<span class="tag idle">无可领</span>';
    return '<span class="tag idle">未签</span>';
  }

  function updateStats(){
    const wb = state.data.wb.accounts || [];
    const tr = state.data.trae.accounts || [];
    const qd = state.data.qoder.accounts || [];
    const doneWb = wb.filter(a => a.signedToday).length;
    const doneTr = tr.filter(a => a.signedToday).length;
    const doneQd = qd.filter(a => a.signedToday).length;
    $('#cntWb').textContent = doneWb + '/' + wb.length;
    $('#cntTrae').textContent = doneTr + '/' + tr.length;
    $('#cntQoder').textContent = doneQd + '/' + qd.length;
    $('#statDone').textContent = (doneWb + doneTr + doneQd) + '/' + (wb.length + tr.length + qd.length);
  }

  function renderWb(d){
    state.data.wb = d;
    const list = d.accounts || [];
    if (!list.length) { $('#list-wb').innerHTML = '<div class="empty">还没有 WorkBuddy 账号，请点击右侧扫码或手动导入</div>'; return; }
    $('#list-wb').innerHTML = '<table><thead><tr><th>备注</th><th>签到状态</th><th>真实余额 / 能量</th><th>成长中心</th><th>操作</th></tr></thead><tbody>'
      + list.map(a => {
        const badge = '<span class="rgn ' + esc(a.edition) + '">' + esc(a.editionName || (a.edition === 'ai' ? 'AI国际' : '国内')) + '</span>';
        const bal = a.remainingCredits != null ? ('<b>' + esc(a.remainingCredits) + '</b> 积分') : (a.total != null ? ('累计 ' + esc(a.total)) : '—');
        const sub = [a.streak != null ? ('连签 ' + a.streak + ' 天') : '', a.energy != null ? ('能量 ' + a.energy) : ''].filter(Boolean).join(' · ');
        const gBtn = '<button class="sm" data-act="wb-toggle" data-id="' + esc(a.id) + '" data-on="' + (a.growthEnabled ? '0' : '1') + '">' + (a.growthEnabled ? '已开启' : '已关闭') + '</button>';
        return '<tr>'
          + '<td><span class="lab-name" data-rename="wb" data-id="' + esc(a.id) + '">' + esc(a.label) + '</span>' + badge + '<div class="hint">' + esc(a.lastRun ? a.lastRun.slice(5, 16) : '未运行') + '</div></td>'
          + '<td>' + stateTag(a.lastState, a.signedToday, 0) + '<div class="hint" style="margin-top:3px">' + esc(a.lastMsg || '') + '</div></td>'
          + '<td class="num">' + bal + (sub ? '<div class="hint">' + esc(sub) + '</div>' : '') + '</td>'
          + '<td>' + gBtn + (a.lastGrowthMsg ? '<div class="grow-msg">' + esc(a.lastGrowthMsg) + '</div>' : '<div class="hint" style="margin-top:3px">尚未运行成长中心</div>') + '</td>'
          + '<td><div class="row-ops">'
            + '<button class="sm" data-act="run-one" data-p="wb" data-mode="signin" data-id="' + esc(a.id) + '">签到</button>'
            + '<button class="sm pri" data-act="run-one" data-p="wb" data-mode="growth" data-id="' + esc(a.id) + '">成长</button>'
            + '<button class="sm danger" data-act="del" data-p="wb" data-id="' + esc(a.id) + '">删</button>'
          + '</div></td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderTrae(d){
    state.data.trae = d;
    const list = d.accounts || [];
    if (!list.length) { $('#list-trae').innerHTML = '<div class="empty">还没有 Trae 账号，请点击右侧打开扫码页</div>'; return; }
    $('#list-trae').innerHTML = '<table><thead><tr><th>备注</th><th>状态</th><th>余额</th><th>本次</th><th>上次运行</th><th>操作</th></tr></thead><tbody>'
      + list.map(a => '<tr>'
        + '<td><span class="lab-name" data-rename="trae" data-id="' + esc(a.id) + '">' + esc(a.label) + '</span></td>'
        + '<td>' + stateTag(a.lastState, a.signedToday, a.cooldownUntil) + '<div class="hint" style="margin-top:3px">' + esc(a.lastMsg || '') + '</div></td>'
        + '<td class="num">' + (a.credits != null ? esc(a.credits) : '—') + '</td>'
        + '<td class="num">' + (a.lastCredit != null ? '+' + esc(a.lastCredit) : '—') + '</td>'
        + '<td class="num hint">' + esc(a.lastRun ? a.lastRun.slice(5, 16) : '—') + '</td>'
        + '<td><div class="row-ops">'
          + '<button class="sm pri" data-act="run-one" data-p="trae" data-id="' + esc(a.id) + '">签到</button>'
          + '<button class="sm danger" data-act="del" data-p="trae" data-id="' + esc(a.id) + '">删</button>'
        + '</div></td></tr>'
      ).join('') + '</tbody></table>';
  }

  function renderQoder(d){
    state.data.qoder = d;
    const list = d.accounts || [];
    if (!list.length) { $('#list-qoder').innerHTML = '<div class="empty">还没有 Qoder 账号，请点击右侧添加国内版或国际版</div>'; return; }
    $('#list-qoder').innerHTML = '<table><thead><tr><th>备注</th><th>状态</th><th>本次</th><th>累计</th><th>上次运行</th><th>操作</th></tr></thead><tbody>'
      + list.map(a => {
        const badge = '<span class="rgn ' + esc(a.region) + '">' + esc(a.regionName || a.region) + '</span>' + (a.umidBound ? '<span class="rgn">UMID</span>' : '');
        return '<tr>'
          + '<td><span class="lab-name" data-rename="qoder" data-id="' + esc(a.id) + '">' + esc(a.label) + '</span>' + badge + '</td>'
          + '<td>' + stateTag(a.lastState, a.signedToday, a.cooldownUntil) + '<div class="hint" style="margin-top:3px">' + esc(a.lastMsg || '') + '</div></td>'
          + '<td class="num">' + (a.lastCredit ? '+' + esc(a.lastCredit) : '—') + '</td>'
          + '<td class="num">' + esc(a.totalCredit || 0) + '</td>'
          + '<td class="num hint">' + esc(a.lastRun ? a.lastRun.slice(5, 16) : '—') + '</td>'
          + '<td><div class="row-ops">'
            + '<button class="sm pri" data-act="run-one" data-p="qoder" data-id="' + esc(a.id) + '">领取</button>'
            + '<button class="sm" data-act="qd-inspect" data-id="' + esc(a.id) + '">诊断</button>'
            + '<button class="sm danger" data-act="del" data-p="qoder" data-id="' + esc(a.id) + '">删</button>'
          + '</div></td></tr>';
      }).join('') + '</tbody></table>';
  }

  async function loadAll(){
    try {
      const [wb, trae, qoder] = await Promise.all([
        api('/wb/api/list'),
        api('/trae/api/list'),
        api('/qoder/api/list'),
      ]);
      renderWb(wb);
      renderTrae(trae);
      renderQoder(qoder);
      updateStats();
    } catch (e) {
      toast('加载失败：' + e.message);
    }
  }

  $('#btnRefresh').onclick = loadAll;

  /** 逐账号队列执行（免费版核心防超限机制：每个账号独享 1 次 Worker 请求的 50 次 fetch 额度） */
  async function runQueue(jobs, { sendSummary = false, modeLabel = '手动执行' } = {}){
    if (state.busy) { toast('已有任务正在执行中'); return; }
    if (!jobs.length) { toast('没有可执行的账号'); return; }
    state.busy = true;
    const bar = $('#progBar');
    bar.hidden = false;
    const agg = { trae: { results: [] }, wb: { results: [] }, qoder: { results: [] } };
    let done = 0;
    try {
      for (const j of jobs) {
        $('#progText').textContent = '正在执行 ' + j.title + '…';
        $('#progCount').textContent = done + '/' + jobs.length;
        try {
          const qs = '?force=1&id=' + encodeURIComponent(j.id) + (j.mode ? '&mode=' + encodeURIComponent(j.mode) : '');
          const res = await api('/' + j.platform + '/api/run' + qs, { method: 'POST', body: '{}' });
          if (Array.isArray(res.results)) agg[j.platform].results.push(...res.results);
        } catch (e) {
          agg[j.platform].results.push({ id: j.id, label: j.label, state: 'error', msg: e.message });
        }
        done++;
        $('#progCount').textContent = done + '/' + jobs.length;
      }
      if (sendSummary) {
        await api('/api/notify/summary', {
          method: 'POST',
          body: JSON.stringify({ mode: modeLabel, ...agg }),
        }).catch(() => {});
      }
      toast('全部完成（共 ' + done + ' 个任务）');
      await loadAll();
    } finally {
      state.busy = false;
      bar.hidden = true;
    }
  }

  $('#btnRunAll').onclick = () => {
    const jobs = [
      ...(state.data.trae.accounts || []).map(a => ({ platform: 'trae', id: a.id, label: a.label, title: 'Trae · ' + a.label })),
      ...(state.data.wb.accounts || []).map(a => ({ platform: 'wb', id: a.id, label: a.label, mode: 'signin', title: 'WorkBuddy 签到 · ' + a.label })),
      ...(state.data.qoder.accounts || []).map(a => ({ platform: 'qoder', id: a.id, label: a.label, title: 'Qoder · ' + a.label })),
    ];
    runQueue(jobs, { sendSummary: true, modeLabel: '控制台全部签到' });
  };

  $('#btnGrowthAll').onclick = () => {
    const jobs = (state.data.wb.accounts || [])
      .filter(a => a.growthEnabled !== false)
      .map(a => ({ platform: 'wb', id: a.id, label: a.label, mode: 'growth', title: 'WorkBuddy 成长中心 · ' + a.label }));
    runQueue(jobs, { sendSummary: true, modeLabel: '控制台成长中心' });
  };

  $('#btnWbSigninAll').onclick = () => runQueue((state.data.wb.accounts || []).map(a => ({ platform: 'wb', id: a.id, label: a.label, mode: 'signin', title: 'WorkBuddy 签到 · ' + a.label })));
  $('#btnWbGrowthAll').onclick = () => runQueue((state.data.wb.accounts || []).filter(a => a.growthEnabled !== false).map(a => ({ platform: 'wb', id: a.id, label: a.label, mode: 'growth', title: 'WorkBuddy 成长中心 · ' + a.label })));
  $('#btnTraeRunAll').onclick = () => runQueue((state.data.trae.accounts || []).map(a => ({ platform: 'trae', id: a.id, label: a.label, title: 'Trae · ' + a.label })));
  $('#btnQoderRunAll').onclick = () => runQueue((state.data.qoder.accounts || []).map(a => ({ platform: 'qoder', id: a.id, label: a.label, title: 'Qoder · ' + a.label })));

  // 委托点击：单号运行、删除、改名、成长开关、Qoder 诊断
  document.body.addEventListener('click', async (e) => {
    const ren = e.target.closest('[data-rename]');
    if (ren) {
      const p = ren.dataset.rename, id = ren.dataset.id, old = ren.textContent;
      const next = prompt('修改备注名：', old);
      if (!next || next.trim() === old) return;
      try {
        await api('/' + p + '/api/rename', { method: 'POST', body: JSON.stringify({ id, label: next.trim() }) });
        toast('已改名');
        loadAll();
      } catch (err) { toast(err.message); }
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const p = btn.dataset.p;
    const id = btn.dataset.id;

    if (act === 'run-one') {
      const mode = btn.dataset.mode || '';
      runQueue([{ platform: p, id, label: id, mode, title: p.toUpperCase() + (mode ? ' ' + mode : '') }]);
    } else if (act === 'del') {
      if (!confirm('确认删除该账号？令牌将从 KV 永久移除。')) return;
      try {
        await api('/' + p + '/api/remove', { method: 'POST', body: JSON.stringify({ id }) });
        toast('已删除');
        loadAll();
      } catch (err) { toast(err.message); }
    } else if (act === 'wb-toggle') {
      try {
        await api('/wb/api/toggle-growth', { method: 'POST', body: JSON.stringify({ id, enabled: btn.dataset.on === '1' }) });
        toast(btn.dataset.on === '1' ? '已开启成长中心' : '已关闭成长中心');
        loadAll();
      } catch (err) { toast(err.message); }
    } else if (act === 'qd-inspect') {
      try {
        const d = await api('/qoder/api/inspect?id=' + encodeURIComponent(id));
        alert('Qoder 诊断 [' + d.region + '] HTTP ' + d.status + '，返回 ' + d.count + ' 条：\\n\\n' + (d.summary.join('\\n') || '无活动'));
      } catch (err) { toast('诊断失败：' + err.message); }
    }
  });

  /* ---- WorkBuddy 登录与导入 ---- */
  function stopWbScan(){
    if (state.wbTimer) { clearInterval(state.wbTimer); state.wbTimer = null; }
    $('#wbScanBox').hidden = true;
  }
  async function startWbScan(edition){
    stopWbScan();
    try {
      const d = await api('/wb/api/login/start', { method: 'POST', body: JSON.stringify({ edition }) });
      state.wbUrl = d.authUrl;
      $('#wbScanBox').hidden = false;
      $('#wbScanMsg').textContent = '已打开「' + d.editionName + '」登录页，请扫码确认…';
      window.open(d.authUrl, '_blank', 'noopener');
      state.wbTimer = setInterval(async () => {
        try {
          const p = await api('/wb/api/login/poll?state=' + encodeURIComponent(d.state));
          if (p.status === 'ok') {
            stopWbScan();
            toast('已添加 WorkBuddy 账号：' + p.label);
            loadAll();
          }
        } catch (err) {
          stopWbScan();
          toast('扫码轮询结束：' + err.message);
        }
      }, 2500);
    } catch (err) { toast(err.message); }
  }
  $('#btnWbScanCn').onclick = () => startWbScan('cn');
  $('#btnWbScanAi').onclick = () => startWbScan('ai');
  $('#btnWbOpenAgain').onclick = () => { if (state.wbUrl) window.open(state.wbUrl, '_blank', 'noopener'); };
  $('#btnWbCancel').onclick = stopWbScan;

  $('#btnWbImport').onclick = async () => {
    try {
      const d = await api('/wb/api/import', {
        method: 'POST',
        body: JSON.stringify({
          edition: $('#wbImpEd').value,
          label: $('#wbImpLabel').value,
          refreshToken: $('#wbImpRt').value,
          rawJson: $('#wbImpJson').value,
        }),
      });
      $('#wbImpRt').value = ''; $('#wbImpJson').value = ''; $('#wbImpLabel').value = '';
      toast('导入成功：' + d.label);
      loadAll();
    } catch (err) { toast('导入失败：' + err.message); }
  };

  /* ---- Trae 登录 ---- */
  $('#btnTraeScan').onclick = async () => {
    try {
      const d = await api('/trae/api/login/start', { method: 'POST', body: '{}' });
      $('#traeScanMsg').textContent = '扫码后把浏览器地址栏的 127.0.0.1 整段链接粘贴到上方输入框。';
      window.open(d.authUrl, '_blank', 'noopener');
    } catch (err) { toast(err.message); }
  };
  async function claimTrae(){
    const text = $('#traeClaimUrl').value.trim();
    if (!text) return;
    try {
      const d = await api('/trae/api/login/claim', { method: 'POST', body: JSON.stringify({ url: text }) });
      $('#traeClaimUrl').value = '';
      $('#traeScanMsg').textContent = '绑定成功：' + d.label;
      toast('已添加 Trae 账号：' + d.label);
      loadAll();
    } catch (err) {
      $('#traeScanMsg').textContent = '绑定失败：' + err.message;
      toast(err.message);
    }
  }
  $('#btnTraeClaim').onclick = claimTrae;
  $('#traeClaimUrl').addEventListener('paste', () => setTimeout(claimTrae, 80));

  /* ---- Qoder 登录与导入 ---- */
  function stopQdScan(){
    if (state.qdTimer) { clearInterval(state.qdTimer); state.qdTimer = null; }
    $('#qoderScanBox').hidden = true;
  }
  async function startQdScan(region){
    stopQdScan();
    try {
      const d = await api('/qoder/api/login/start', { method: 'POST', body: JSON.stringify({ region }) });
      state.qdUrl = d.authUrl;
      $('#qoderScanBox').hidden = false;
      $('#qoderScanMsg').textContent = '已打开 Qoder「' + d.regionName + '」授权页，请登录并确认授权…';
      window.open(d.authUrl, '_blank', 'noopener');
      state.qdTimer = setInterval(async () => {
        try {
          const p = await api('/qoder/api/login/poll?nonce=' + encodeURIComponent(d.nonce));
          if (p.status === 'ok') {
            stopQdScan();
            toast('已添加 Qoder 账号：' + p.label);
            loadAll();
          }
        } catch (err) {
          stopQdScan();
          toast('授权轮询结束：' + err.message);
        }
      }, 2500);
    } catch (err) { toast(err.message); }
  }
  $('#btnQoderCn').onclick = () => startQdScan('cn');
  $('#btnQoderGlobal').onclick = () => startQdScan('global');
  $('#btnQoderOpenAgain').onclick = () => { if (state.qdUrl) window.open(state.qdUrl, '_blank', 'noopener'); };
  $('#btnQoderCancel').onclick = stopQdScan;

  $('#btnQoderImport').onclick = async () => {
    try {
      const d = await api('/qoder/api/import', {
        method: 'POST',
        body: JSON.stringify({
          region: $('#qdImpReg').value,
          label: $('#qdImpLabel').value,
          refreshToken: $('#qdImpRt').value,
          accessToken: $('#qdImpAt').value,
          machineToken: $('#qdImpMt').value,
          machineCode: $('#qdImpMc').value,
          machineType: $('#qdImpMtype').value,
        }),
      });
      $('#qdImpRt').value = ''; $('#qdImpAt').value = '';
      toast('导入成功：' + d.label);
      loadAll();
    } catch (err) { toast('导入失败：' + err.message); }
  };

  /* ---- 通知弹窗 ---- */
  function readNotifyForm(){
    return {
      quietIdle: $('#nvQuietIdle').checked,
      serverchan: { enabled: $('#nvScOn').checked, sendKey: $('#nvScKey').value.trim() },
      telegram: { enabled: $('#nvTgOn').checked, token: $('#nvTgToken').value.trim(), chatId: $('#nvTgChat').value.trim() },
      qq: {
        enabled: $('#nvQqOn').checked,
        appId: $('#nvQqApp').value.trim(),
        secret: $('#nvQqSec').value.trim(),
        openid: $('#nvQqOpen').value.trim(),
        sandbox: $('#nvQqSand').checked,
      },
    };
  }
  $('#btnNotify').onclick = async () => {
    try {
      const c = await api('/api/notify');
      $('#nvQuietIdle').checked = c.quietIdle !== false;
      $('#nvScOn').checked = c.serverchan?.enabled !== false;
      $('#nvScKey').value = c.serverchan?.sendKey || '';
      $('#nvTgOn').checked = c.telegram?.enabled !== false;
      $('#nvTgToken').value = c.telegram?.token || '';
      $('#nvTgChat').value = c.telegram?.chatId || '';
      $('#nvQqOn').checked = c.qq?.enabled !== false;
      $('#nvQqApp').value = c.qq?.appId || '';
      $('#nvQqSec').value = c.qq?.secret || '';
      $('#nvQqOpen').value = c.qq?.openid || '';
      $('#nvQqSand').checked = !!c.qq?.sandbox;
      $('#qqCmd').textContent = 'curl -O ' + location.origin + '/qq/openid-helper.mjs && node openid-helper.mjs <AppID> <AppSecret>';
      $('#notifyModal').hidden = false;
    } catch (err) { toast(err.message); }
  };
  $('#btnNotifyClose').onclick = () => { $('#notifyModal').hidden = true; };
  $('#btnNotifySave').onclick = async () => {
    try {
      const r = await api('/api/notify', { method: 'POST', body: JSON.stringify(readNotifyForm()) });
      toast('通知配置已保存（生效渠道：' + (r.channels.join(', ') || '无') + '）');
      $('#notifyModal').hidden = true;
    } catch (err) { toast(err.message); }
  };
  $('#btnNotifyTest').onclick = async () => {
    try {
      await api('/api/notify', { method: 'POST', body: JSON.stringify(readNotifyForm()) });
      const r = await api('/api/notify/test', { method: 'POST', body: '{}' });
      if (r.errors?.length) toast('部分失败：' + r.errors.join('；'));
      else toast('测试通知已发送（' + (r.channels || []).join(', ') + '）');
    } catch (err) { toast('测试失败：' + err.message); }
  };

  if (state.token) {
    api('/api/ping').then(showApp).catch(() => showGate(''));
  } else {
    showGate('');
  }
})();
</script>
</body>
</html>`;
