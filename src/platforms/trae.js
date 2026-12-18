/**
 * 模块一：Trae —— 抖音扫码授权 / ECDSA P-256 设备证明 / 令牌续期 / 每日积分领取
 * 保持与原版 KV 前缀 (trae:) 及 HKDF info (trae-signin/v1/account) 100% 兼容。
 */

import {
  b64decode,
  b64encode,
  b64urlDecode,
  b64urlEncode,
  bjDate,
  bjDateTime,
  openRecord,
  randomHex,
  randomId,
  sealRecord,
} from '../core/crypto.js';
import { createAccountStore } from '../core/kv.js';
import { BudgetExhaustedError, sortForRotation } from '../core/budget.js';
import { jsonResponse, readJsonBody, trackedFetch } from '../core/http.js';

const API = 'https://api.trae.cn';
const EP = {
  claim: '/trae/api/v2/ug/checkin_credits/claim',
  status: '/trae/api/v2/ug/checkin_credits/status',
  entitle: '/trae/api/v2/pay/user_current_entitlement_list',
  exchange: '/trae/api/v3/oauth/ExchangeToken',
  exchangeLegacy: 'https://api.trae.com.cn/cloudide/api/v3/trae/oauth/ExchangeToken',
};

const CLIENT_ID_IDE = 'ono9krqynydwx5';
const CLIENT_ID_OLD = 'en1oxy7wnw8j9n';
const IDE_VERSION = '1.107.1';
const UA = 'Trae/' + IDE_VERSION;

const AUTHORIZE_BASE = 'https://www.trae.cn';
const OAUTH_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
const OAUTH_APP_VERSION = '3.3.100';
const OAUTH_PLUGIN_VERSION = '2.3.83560';
const CALLBACK_LOCAL = 'http://127.0.0.1:17388/authorize';
const TRAE_LINE = { authFrom: 'trae', clientId: CLIENT_ID_IDE, platform: 'IDE_PC', label: 'Trae' };

const LOGIN_TTL = 900;
const LOGIN_LATEST = 'login:latest';
const REQ_BODY = '{"req_source": 1}';
const CODE_OK = 0;
const CODE_ALREADY = 9095;
const CODE_RATE = 9074;
const AUTH_FAIL_CODES = [1001, 1002, 401, 403];
const COOLDOWN_MIN = 55;
const PEAK_COOLDOWN_MIN = 12;

const HKDF_INFO = 'trae-signin/v1/account';
const store = createAccountStore('trae:', HKDF_INFO);
const enc = new TextEncoder();
const dec = new TextDecoder();

/* ---- ECDSA P-256 / SHA-256（低 s 归一化 DER） ---- */

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const ecdsaAlg = { name: 'ECDSA', namedCurve: 'P-256' };

function pemToDer(pem) {
  return b64decode(String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
}

function bytesToBig(bytes) {
  let h = '';
  for (const b of bytes) h += b.toString(16).padStart(2, '0');
  return h ? BigInt('0x' + h) : 0n;
}

function bigToBytes(x) {
  let h = x.toString(16);
  if (h.length % 2) h = '0' + h;
  const out = [];
  for (let i = 0; i < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2), 16));
  return Uint8Array.from(out);
}

function derInt(bytes) {
  const arr = Array.from(bytes);
  let i = 0;
  while (i < arr.length - 1 && arr[i] === 0) i++;
  let v = arr.slice(i);
  if (v.length === 0 || (v[0] & 0x80)) v = [0, ...v];
  return [0x02, v.length, ...v];
}

export function derSig(rBytes, sBytes) {
  const body = derInt(rBytes).concat(derInt(sBytes));
  return Uint8Array.from([0x30, body.length, ...body]);
}

function derNext(buf, i) {
  const tag = buf[i++];
  let len = buf[i++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let k = 0; k < n; k++) len = len * 256 + buf[i++];
  }
  return { tag, val: buf.subarray(i, i + len), next: i + len };
}

function sec1Scalar(pem) {
  const der = pemToDer(pem);
  const outer = derNext(der, 0);
  if (outer.tag !== 0x30) throw new Error('SEC1 私钥结构异常');
  let i = 0;
  let d = null;
  while (i < outer.val.length) {
    const node = derNext(outer.val, i);
    if (node.tag === 0x04 && !d) d = node.val;
    i = node.next;
  }
  if (!d) throw new Error('SEC1 私钥里没找到私钥标量');
  return d;
}

function spkiPoint(pem) {
  const der = pemToDer(pem);
  const outer = derNext(der, 0);
  if (outer.tag !== 0x30) throw new Error('公钥结构异常');
  const alg = derNext(outer.val, 0);
  const bits = derNext(outer.val, alg.next);
  if (bits.tag !== 0x03 || bits.val[0] !== 0 || bits.val[1] !== 0x04) {
    throw new Error('公钥不是未压缩的 P-256 点');
  }
  return { x: bits.val.subarray(2, 34), y: bits.val.subarray(34, 66) };
}

export async function importPrivateKey(pem, pubPem) {
  if (!pem) throw new Error('缺少设备私钥');
  try {
    return await crypto.subtle.importKey('pkcs8', pemToDer(pem), ecdsaAlg, false, ['sign']);
  } catch {
    if (!pubPem) throw new Error('私钥不是 PKCS#8，且没有公钥可用于 SEC1 转换');
    const d = sec1Scalar(pem);
    const { x, y } = spkiPoint(pubPem);
    return crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', d: b64urlEncode(d), x: b64urlEncode(x), y: b64urlEncode(y), ext: true },
      ecdsaAlg,
      false,
      ['sign']
    );
  }
}

export async function ecSign(pem, data, pubPem) {
  const key = await importPrivateKey(pem, pubPem);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data));
  let r = bytesToBig(raw.subarray(0, 32));
  let s = bytesToBig(raw.subarray(32));
  if (s > P256_N >> 1n) s = P256_N - s;
  return b64encode(derSig(bigToBytes(r), bigToBytes(s)));
}

/* ---- API 封装 ---- */

async function traeFetch(path, { method = 'POST', headers = {}, body = '{}', timeout = 20000, budget, fetchImpl } = {}) {
  const url = path.startsWith('http') ? path : API + path;
  const r = await trackedFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : body,
    timeout,
    budget,
    fetchImpl,
  });
  return { status: r.status, json: r.json && !('raw' in r.json && Object.keys(r.json).length === 1) ? r.json : null, text: r.text };
}

function ugHeaders(token, acct) {
  const h = {
    Authorization: 'Cloud-IDE-JWT ' + token,
    'X-User-Region': 'CN',
    'User-Agent': UA,
    'Content-Type': 'application/json',
  };
  const did = String(acct?.deviceId ?? '').trim();
  if (did) h['x-device-id'] = did;
  h['x-device-type'] = String(acct?.deviceType || 'Windows');
  h['x-os-version'] = String(acct?.osVersion || '10.0.19045');
  h['x-app-version'] = IDE_VERSION;
  const brand = String(acct?.deviceBrand ?? '').trim();
  if (brand) h['x-device-brand'] = brand;
  return h;
}

export function jwtExp(token) {
  try {
    const json = JSON.parse(dec.decode(b64urlDecode(String(token).split('.')[1])));
    let v = Number(json.exp || json.TokenExpireAt || 0) || 0;
    if (v > 1e12) v = Math.floor(v / 1000);
    return v;
  } catch {
    return 0;
  }
}

export async function buildProof(acct, path, clientId, platformCode, refreshToken) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = randomHex(16);
  const canonical = ['POST', path, clientId, refreshToken, String(ts), nonce].join('\n');
  const signature = await ecSign(acct.privateKeyPem, enc.encode(canonical), acct.publicKeyPem);
  return {
    proof: { Timestamp: ts, Nonce: nonce, Signature: signature },
    info: {
      DeviceID: String(acct.deviceId || ''),
      MachineID: String(acct.machineId || ''),
      PlatformCode: platformCode,
      DeviceType: 'PC',
      DeviceName: String(acct.deviceName || 'PC'),
      DeviceModel: String(acct.deviceModel || ''),
      ClientVersion: IDE_VERSION,
      DevicePublicKey: String(acct.publicKeyPem || ''),
      DeviceBrand: String(acct.deviceBrand || ''),
      DeviceCPU: '',
      OSInfo: String(acct.osInfo || 'Windows'),
      OSVersion: String(acct.osVersion || '10.0.19045'),
    },
  };
}

function explainRefreshErr(json, text) {
  const err = json?.ResponseMetadata?.Error || {};
  const code = err.Code;
  const msg = (err.Data && err.Data['__Message.error']) || err.Message || String(text).slice(0, 200);
  const hint =
    {
      20101: 'refreshToken 已失效或被别处轮换，请删掉该账号重新扫码登录',
      10101: 'refreshToken 与当前产品线不匹配，请重新扫码登录',
      20405: '服务端要求设备证明，但该账号缺少设备密钥，请删掉后重新扫码登录',
      20403: '设备密钥与令牌不匹配，请删掉该账号重新扫码登录',
    }[code] || '';
  return `code=${code ?? '?'} ${msg}${hint ? '（' + hint + '）' : ''}`;
}

async function refreshTokens(acct, ctx = {}) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) throw new Error('账号没有 refreshToken');

  const hasKeys = !!(acct.privateKeyPem && acct.publicKeyPem);
  if (!hasKeys) {
    const body = JSON.stringify({
      ClientID: CLIENT_ID_OLD,
      RefreshToken: rt,
      ClientSecret: '-',
      UserID: '',
    });
    const r = await traeFetch(EP.exchangeLegacy, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      body,
      ...ctx,
    });
    const token = r.json?.Result?.Token;
    if (r.status >= 400 || !token) throw new Error('刷新令牌失败: ' + explainRefreshErr(r.json, r.text));
    return { accessToken: token, refreshToken: r.json.Result.RefreshToken || rt };
  }

  const combos = [
    [acct.clientId || CLIENT_ID_IDE, acct.platformCode || 'IDE_PC'],
    [CLIENT_ID_OLD, 'IDE_PC'],
    [CLIENT_ID_OLD, 'SOLO_PC'],
  ].filter((v, i, arr) => arr.findIndex((x) => x[0] === v[0] && x[1] === v[1]) === i);

  let lastErr = null;
  for (const [clientId, platformCode] of combos) {
    let built;
    try {
      built = await buildProof(acct, EP.exchange, clientId, platformCode, rt);
    } catch (e) {
      throw new Error('设备签名失败（检查设备私钥）: ' + e.message);
    }
    const body = JSON.stringify({
      ClientID: clientId,
      ClientSecret: '',
      RefreshToken: rt,
      DeviceInfo: built.info,
      DeviceProof: built.proof,
      IDEVersion: IDE_VERSION,
    });
    const r = await traeFetch(EP.exchange, {
      headers: { 'x-cloudide-token': '' },
      body,
      ...ctx,
    });
    const token = r.json?.Result?.Token;
    if (r.status < 400 && token) {
      return { accessToken: token, refreshToken: r.json.Result.RefreshToken || rt };
    }
    lastErr = explainRefreshErr(r.json, r.text);
    const raw = String(r.text || '');
    if (!raw.includes('10101') && !raw.includes('20403')) break;
  }
  throw new Error('刷新令牌失败: ' + (lastErr || '未知错误'));
}

async function claim(token, acct, ctx = {}) {
  const r = await traeFetch(EP.claim, { headers: ugHeaders(token, acct), body: REQ_BODY, ...ctx });
  if (!r.json) return { status: r.status, code: '?', msg: String(r.text).slice(0, 160), points: null };
  const data = r.json.data;
  const points = data && typeof data === 'object' ? data.points ?? null : null;
  return {
    status: r.status,
    code: r.json.code ?? -1,
    msg: r.json.message || String(r.text).slice(0, 160),
    points,
  };
}

async function statusOf(token, acct, ctx = {}) {
  const r = await traeFetch(EP.status, { headers: ugHeaders(token, acct), body: REQ_BODY, ...ctx });
  if (!r.json) return { ok: false, code: '?', raw: String(r.text).slice(0, 160) };
  if (r.status >= 400) return { ok: false, code: r.json.code ?? -1, raw: String(r.text).slice(0, 160) };
  return {
    ok: true,
    checked: r.json.checked_in === true,
    credits: typeof r.json.credits === 'number' ? r.json.credits : null,
    enable: r.json.enable ?? null,
    code: r.json.code ?? -1,
  };
}

async function creditsOf(token, acct, ctx = {}) {
  const r = await traeFetch(EP.entitle, {
    headers: ugHeaders(token, acct),
    body: '{"require_usage": true}',
    ...ctx,
  });
  const d = r.json;
  if (!d) return null;
  const root = d.data || d;
  const us = root.usage_summary || {};
  const total = Number(us.total_amount || 0);
  const used = Number(us.consumed_amount || 0);
  if (total > 0) return total - used;
  const packs = root.user_entitlement_pack_list || [];
  let sum = 0;
  let found = false;
  for (const p of packs) {
    const limit = Number(p?.entitlement_base_info?.quota?.credits_limit || 0);
    const consumed = Number(p?.usage?.credits_amount || 0);
    if (limit > 0) {
      found = true;
      sum += Math.max(limit - consumed, 0);
    }
  }
  return found ? sum : null;
}

const bjHour = (ms = Date.now()) => new Date(ms + 8 * 3600e3).getUTCHours();
const cooldownMinutes = () => (bjHour() === 0 ? PEAK_COOLDOWN_MIN : COOLDOWN_MIN);

/* ---- 单账号签到 ---- */

export async function signinOne(env, acct, { force = false, budget = null, fetchImpl } = {}) {
  const now = Date.now();
  const today = bjDate(now);
  const base = { id: acct.id, label: acct.label };
  const ctx = { budget, fetchImpl };

  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.ceil((acct.cooldownUntil - now) / 60000);
    return { ...base, state: 'cooldown', msg: `限流冷却中，约 ${left} 分钟` };
  }

  if (!force && acct.lastOkDate === today) {
    return { ...base, state: 'skipped', msg: '今日已完成' };
  }

  if (budget && !budget.canAfford(4)) {
    return { ...base, state: 'deferred', msg: '子请求预算不足，留到下一轮继续' };
  }

  let token = String(acct.accessToken || '');
  const exp = jwtExp(token);
  const usable = token && (!exp || exp * 1000 - now > 120000);

  if (!usable) {
    try {
      const t = await refreshTokens(acct, ctx);
      token = t.accessToken;
      acct.refreshToken = t.refreshToken;
      acct.accessToken = token;
      acct.accessExp = jwtExp(token);
      acct.tokenRefreshedAt = now;
      await store.putAccount(env, acct, sealRecord);
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        return { ...base, state: 'deferred', msg: e.message };
      }
      acct.lastState = 'token_dead';
      acct.lastMsg = e.message;
      acct.lastRun = now;
      await store.putAccount(env, acct, sealRecord);
      return { ...base, state: 'token_dead', msg: e.message };
    }
  }

  let res;
  try {
    res = await claim(token, acct, ctx);
    if (AUTH_FAIL_CODES.includes(res.code)) {
      const t = await refreshTokens(acct, ctx);
      token = t.accessToken;
      acct.refreshToken = t.refreshToken;
      acct.accessToken = token;
      acct.accessExp = jwtExp(token);
      await store.putAccount(env, acct, sealRecord);
      res = await claim(token, acct, ctx);
    }
  } catch (e) {
    if (e instanceof BudgetExhaustedError) {
      return { ...base, state: 'deferred', msg: e.message };
    }
    acct.lastState = 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'error', msg: e.message };
  }

  acct.lastRun = now;

  if (res.code === CODE_RATE || res.status === 429 || res.status >= 500) {
    const mins = cooldownMinutes();
    acct.cooldownUntil = now + mins * 60000;
    acct.lastState = 'rate';
    acct.lastMsg = `限流 ${res.code}，冷却 ${mins} 分钟`;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'rate', msg: acct.lastMsg };
  }

  if (res.code === CODE_ALREADY) {
    acct.lastState = 'already';
    acct.lastMsg = '今日已签';
    acct.lastOkDate = today;
    acct.cooldownUntil = 0;
    if (!budget || budget.canAfford(1)) {
      const st = await statusOf(token, acct, ctx).catch(() => null);
      if (st?.ok) {
        acct.credits = st.credits ?? acct.credits ?? null;
        acct.checkedIn = true;
      }
    }
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'already', msg: '今日已签', credits: acct.credits ?? null };
  }

  if (res.code !== CODE_OK) {
    acct.lastState = 'error';
    acct.lastMsg = `签到失败 code=${res.code} ${res.msg ?? ''}`.trim();
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }

  let confirmed = false;
  let credits = null;
  if (!budget || budget.canAfford(1)) {
    try {
      const st = await statusOf(token, acct, ctx);
      if (st.ok) {
        confirmed = st.checked === true;
        credits = st.credits;
      }
    } catch {
      /* 留到下轮确认 */
    }
  }

  if (!confirmed) {
    const bal = !budget || budget.canAfford(1) ? await creditsOf(token, acct, ctx).catch(() => null) : null;
    acct.lastState = 'pending';
    acct.lastMsg = '已提交，但回查未确认，等下轮再试';
    acct.credits = bal ?? credits ?? acct.credits ?? null;
    acct.cooldownUntil = now + 12 * 60000;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'pending', msg: acct.lastMsg, credits: acct.credits ?? null };
  }

  const bal = !budget || budget.canAfford(1) ? await creditsOf(token, acct, ctx).catch(() => null) : null;
  acct.lastState = 'checked';
  acct.lastMsg = res.points ? `+${res.points} 积分` : '签到成功';
  acct.lastOkDate = today;
  acct.lastCredit = res.points ?? null;
  acct.totalCredit = (acct.totalCredit ?? 0) + (Number(res.points) || 0);
  acct.totalSigned = (acct.totalSigned ?? 0) + 1;
  acct.credits = bal ?? credits ?? acct.credits ?? null;
  acct.checkedIn = true;
  acct.cooldownUntil = 0;
  await store.putAccount(env, acct, sealRecord);

  return {
    ...base,
    state: 'checked',
    msg: acct.lastMsg,
    credits: acct.credits ?? null,
    points: res.points ?? null,
  };
}

/* ---- 扫码登录 ---- */

function toPem(der, label) {
  const b = b64encode(der);
  const lines = b.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

async function genDeviceIdentity() {
  const kp = await crypto.subtle.generateKey(ecdsaAlg, true, ['sign', 'verify']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', kp.privateKey);
  const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
  return {
    privateKeyPem: toPem(pkcs8, 'PRIVATE KEY'),
    publicKeyPem: toPem(spki, 'PUBLIC KEY'),
  };
}

function genDeviceId() {
  const a = crypto.getRandomValues(new Uint8Array(15));
  let s = String(1 + (a[0] % 9));
  for (let i = 1; i < 15; i++) s += String(a[i] % 10);
  return s;
}

async function pkcePair() {
  const verifier = randomHex(32);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return { verifier, challenge: b64urlEncode(digest) };
}

function qsQuote(v) {
  return encodeURIComponent(String(v)).replace(/%2F/g, '/');
}

function buildAuthorizeUrl(o) {
  const params = [
    ['login_version', '1'],
    ['auth_from', o.authFrom],
    ['login_channel', 'native_ide'],
    ['plugin_version', OAUTH_PLUGIN_VERSION],
    ['auth_type', 'local'],
    ['client_id', o.clientId],
    ['redirect', '0'],
    ['login_trace_id', o.trace],
    ['auth_callback_url', o.callback],
    ['machine_id', o.machineId],
    ['device_id', o.deviceId],
    ['x_device_id', o.deviceId],
    ['x_machine_id', o.machineId],
    ['x_device_brand', 'PC'],
    ['x_device_type', 'Windows'],
    ['x_os_version', '10.0.19045'],
    ['x_env', ''],
    ['x_app_version', OAUTH_APP_VERSION],
    ['x_app_type', 'stable'],
    ['code_challenge', o.challenge],
    ['code_challenge_method', 'S256'],
    ['channel_name', 'common'],
  ];
  return AUTHORIZE_BASE + '/authorization?' + params.map(([k, v]) => k + '=' + qsQuote(v)).join('&');
}

function hostBase(h) {
  const s = String(h || '').trim();
  if (!s) return API;
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, '');
  return 'https://' + s.replace(/\/+$/, '');
}

function deepFind(obj, keys, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return '';
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const v of Object.values(obj)) {
    const r = deepFind(v, keys, depth + 1);
    if (r) return r;
  }
  return '';
}

const ACCESS_KEYS = ['AccessToken', 'access_token', 'token', 'Jwt', 'JWT'];
const REFRESH_KEYS = ['RefreshToken', 'refresh_token'];
const NICK_KEYS = [
  'Nickname', 'nickname', 'NickName', 'nick_name',
  'UserName', 'userName', 'user_name', 'username',
  'ScreenName', 'screen_name', 'DisplayName', 'displayName', 'display_name',
  'Name', 'name',
];

function pickNickname(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return '';
  for (const k of NICK_KEYS) {
    const v = obj[k];
    if (typeof v === 'string') {
      const s = v.trim();
      if (s && s.length <= 32 && !/^(pc|windows|web|ide|trae|unknown)$/i.test(s)) return s;
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const r = pickNickname(v, depth + 1);
      if (r) return r;
    }
  }
  return '';
}

function nicknameFromJwt(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length < 3) return '';
  try {
    return pickNickname(JSON.parse(dec.decode(b64urlDecode(parts[1]))));
  } catch {
    return '';
  }
}

function describeExchangeErr(json, text, status) {
  const err = json?.ResponseMetadata?.Error || json?.error || {};
  const code = err.Code ?? json?.code;
  const msg =
    (err.Data && err.Data['__Message.error']) ||
    err.Message ||
    json?.message ||
    json?.msg ||
    String(text || '').slice(0, 160);
  return `code=${code ?? '?'} ${msg} (HTTP ${status})`;
}

async function exchangeAuthCode({ authCode, verifier, device, clientId, platform, host }, ctx = {}) {
  const dev = {
    DeviceID: String(device.deviceId || ''),
    MachineID: String(device.machineId || ''),
    PlatformCode: platform,
    DeviceType: 'PC',
    DeviceName: 'PC',
    DeviceModel: '',
    ClientVersion: OAUTH_APP_VERSION,
    DevicePublicKey: String(device.publicKeyPem || ''),
    DeviceBrand: '',
    DeviceCPU: '',
    OSInfo: 'Windows',
    OSVersion: '10.0.19045',
  };
  const baseHeaders = {
    Accept: '*/*',
    'User-Agent': 'Trae/' + OAUTH_APP_VERSION,
    'x-device-id': dev.DeviceID,
    'x-app-id': OAUTH_APP_ID,
    'x-platform-code': platform,
  };
  const variants = [
    {
      tag: 'DeviceInfo',
      url: hostBase(host) + EP.exchange,
      headers: { ...baseHeaders, 'x-cloudide-token': '' },
      body: { ClientID: clientId, AuthCode: authCode, CodeVerifier: verifier, DeviceInfo: dev, IDEVersion: OAUTH_APP_VERSION },
    },
    {
      tag: 'AuthCode',
      url: EP.exchangeLegacy,
      headers: baseHeaders,
      body: { ClientID: clientId, AuthCode: authCode, CodeVerifier: verifier, DeviceID: dev.DeviceID, PlatformCode: platform },
    },
    {
      tag: 'Code',
      url: EP.exchangeLegacy,
      headers: baseHeaders,
      body: { ClientID: clientId, Code: authCode, CodeVerifier: verifier, DeviceID: dev.DeviceID, PlatformCode: platform },
    },
  ];
  const errors = [];
  for (const v of variants) {
    const { status, json, text } = await traeFetch(v.url, {
      method: 'POST',
      headers: v.headers,
      body: JSON.stringify(v.body),
      ...ctx,
    });
    const refreshToken = deepFind(json, REFRESH_KEYS);
    const accessToken = deepFind(json, ACCESS_KEYS);
    if (refreshToken) {
      return {
        tokens: { refreshToken, accessToken },
        tag: v.tag,
        name: pickNickname(json) || nicknameFromJwt(accessToken),
      };
    }
    errors.push(
      accessToken
        ? `${v.tag}: 响应缺少 RefreshToken ${describeExchangeErr(json, text, status)}`
        : `${v.tag}: ${describeExchangeErr(json, text, status)}`
    );
  }
  throw new Error('登录失败 → ' + errors.join(' | '));
}

const loginKey = (trace) => `login:${trace}`;

async function putLoginSession(env, sess) {
  const kv = store.kv(env);
  await kv.put(loginKey(sess.trace), await sealRecord(env, sess, HKDF_INFO), { expirationTtl: LOGIN_TTL });
  await kv.put(LOGIN_LATEST, sess.trace, { expirationTtl: LOGIN_TTL });
}

async function getLoginSession(env, trace) {
  const raw = await store.kv(env).get(loginKey(trace));
  if (!raw) return null;
  try {
    return await openRecord(env, raw, HKDF_INFO);
  } catch {
    return null;
  }
}

async function saveScannedAccount(env, { label, refreshToken, device, clientId, platform }) {
  const rt = String(refreshToken || '').trim();
  if (!rt) throw new Error('登录响应里没有 refreshToken');
  const id = randomId(9);
  const acct = {
    id,
    label: String(label || '').trim().slice(0, 40) || `Trae-${String(device.deviceId || '').slice(-4)}`,
    refreshToken: rt,
    deviceId: String(device.deviceId || ''),
    machineId: String(device.machineId || ''),
    privateKeyPem: String(device.privateKeyPem || ''),
    publicKeyPem: String(device.publicKeyPem || ''),
    deviceName: 'PC',
    deviceModel: '',
    deviceBrand: '',
    deviceType: 'Windows',
    osInfo: 'Windows',
    osVersion: '10.0.19045',
    clientId: String(clientId || ''),
    platformCode: String(platform || ''),
    source: 'scan',
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '扫码登录，尚未运行',
    cooldownUntil: 0,
  };
  await store.putAccount(env, acct, sealRecord);
  const list = await store.listMeta(env);
  list.push({ id, label: acct.label, createdAt: acct.createdAt });
  await store.saveMeta(env, list);
  return acct;
}

function parseCallbackParams(url) {
  const q = url.searchParams;
  let authCode = '';
  const raw = q.get('authCodeInfo');
  if (raw) {
    try {
      authCode = String(JSON.parse(raw).AuthCode || '').trim();
    } catch {
      /* ignore */
    }
  }
  if (!authCode) authCode = String(q.get('code') || q.get('AuthCode') || '').trim();
  let refreshToken = '';
  for (const k of ['refreshToken', 'refresh_token', 'RefreshToken']) {
    const v = String(q.get(k) || '').trim().replace(/^"+|"+$/g, '');
    if (v) {
      refreshToken = v;
      break;
    }
  }
  return {
    authCode,
    refreshToken,
    trace: String(q.get('loginTraceID') || q.get('login_trace_id') || q.get('state') || '').trim(),
    host: String(q.get('host') || '').trim(),
    name: String(q.get('name') || q.get('nickname') || q.get('userName') || '').trim(),
    uid: String(q.get('uid') || '').trim(),
    error: String(q.get('error') || '').trim(),
  };
}

async function completeLogin(env, sess, p) {
  if (sess.status === 'ok') return { ok: true, label: sess.label, id: sess.accountId, repeat: true };
  let refreshToken = p.refreshToken;
  let via = 'callback';
  let nick = p.name || nicknameFromJwt(p.refreshToken);
  if (!refreshToken) {
    if (!p.authCode) throw new Error('回调里既没有 AuthCode 也没有 refreshToken');
    const r = await exchangeAuthCode({
      authCode: p.authCode,
      verifier: sess.verifier,
      device: sess,
      clientId: sess.clientId,
      platform: sess.platform,
      host: p.host,
    });
    refreshToken = r.tokens.refreshToken;
    via = r.tag;
    nick = nick || r.name;
  }
  const label = String(nick || p.uid || '').trim() || `Trae-${String(sess.deviceId || '').slice(-4)}`;
  const acct = await saveScannedAccount(env, {
    label,
    refreshToken,
    device: sess,
    clientId: sess.clientId,
    platform: sess.platform,
  });
  sess.status = 'ok';
  sess.label = acct.label;
  sess.accountId = acct.id;
  sess.via = via;
  sess.error = '';
  await putLoginSession(env, sess);
  return { ok: true, label: acct.label, id: acct.id, via };
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function oauthPage(title, detail, ok, label = '') {
  const payload = JSON.stringify({ type: 'trae-login', ok: !!ok, label: String(label || '') }).replace(/</g, '\\u003c');
  const color = ok ? '#0d8a61' : '#bf3529';
  const bg = ok ? 'rgba(13,138,97,.10)' : 'rgba(191,53,41,.10)';
  const html =
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escHtml(title)}</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;font:14px/1.6 system-ui,sans-serif;background:#eef1f5;color:#0c141d;padding:24px}` +
    `.c{width:min(420px,92vw);background:#fff;border-radius:16px;padding:28px;text-align:center;box-shadow:0 18px 44px -24px rgba(15,23,42,.35)}` +
    `.b{width:48px;height:48px;margin:0 auto 14px;border-radius:14px;display:grid;place-items:center;background:${bg};color:${color};font-size:24px;font-weight:700}</style></head><body>` +
    `<div class="c"><div class="b">${ok ? '✓' : '✕'}</div><h2>${escHtml(title)}</h2><p>${escHtml(detail)}</p></div>` +
    `<script>try{if(window.opener)window.opener.postMessage(${payload},'*')}catch(e){}` +
    (ok ? 'setTimeout(function(){try{window.close()}catch(e){}},1400);' : '') +
    '</script></body></html>';
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/* ---- 平台统一导出接口 ---- */

export async function runBatch(env, { force = false, id = '', budget = null, fetchImpl } = {}) {
  const metas = await store.listMeta(env);
  const accounts = [];
  for (const m of metas) {
    if (id && m.id !== id) continue;
    const a = await store.getAccount(env, m.id, openRecord);
    if (a) accounts.push(a);
  }
  const ordered = sortForRotation(accounts, 'lastRun');
  const results = [];
  for (const acct of ordered) {
    try {
      results.push(await signinOne(env, acct, { force, budget, fetchImpl }));
    } catch (e) {
      results.push({ id: acct.id, label: acct.label, state: 'error', msg: e.message || String(e) });
    }
  }
  return {
    at: bjDateTime(),
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => ['already', 'skipped'].includes(r.state)).length,
    deferred: results.filter((r) => r.state === 'deferred').length,
    failed: results.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
    cooling: results.filter((r) => ['rate', 'cooldown', 'pending'].includes(r.state)).length,
    results,
  };
}

export async function handleOauthCallback(request, env) {
  const url = new URL(request.url);
  const p = parseCallbackParams(url);
  if (!p.authCode && !p.refreshToken && !p.error && !p.trace) {
    return new Response('ok', { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
  }
  if (p.error) return oauthPage('授权未完成', p.error, false);
  let trace = p.trace || String((await store.kv(env).get(LOGIN_LATEST)) || '');
  if (!trace) return oauthPage('登录会话丢失', '找不到对应的登录会话，请回到控制台重新发起', false);
  const sess = await getLoginSession(env, trace);
  if (!sess) return oauthPage('登录会话已过期', '二维码有效期 15 分钟，请回到控制台重新获取', false);
  try {
    const r = await completeLogin(env, sess, p);
    return oauthPage(r.repeat ? '这个二维码已经用过了' : '登录成功', `已保存为「${r.label}」`, true, r.label);
  } catch (e) {
    sess.status = 'error';
    sess.error = e.message;
    await putLoginSession(env, sess);
    return oauthPage('换取令牌失败', e.message, false);
  }
}

export async function handleRoute(subpath, request, env, { budget = null, fetchImpl } = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (subpath === '/api/login/start' && method === 'POST') {
    const device = await genDeviceIdentity();
    const deviceId = genDeviceId();
    const machineId = randomHex(16);
    const { verifier, challenge } = await pkcePair();
    const trace = randomHex(8);
    const authUrl = buildAuthorizeUrl({
      authFrom: TRAE_LINE.authFrom,
      clientId: TRAE_LINE.clientId,
      trace,
      callback: CALLBACK_LOCAL,
      deviceId,
      machineId,
      challenge,
    });
    await putLoginSession(env, {
      trace,
      line: 'trae',
      verifier,
      callback: CALLBACK_LOCAL,
      deviceId,
      machineId,
      privateKeyPem: device.privateKeyPem,
      publicKeyPem: device.publicKeyPem,
      clientId: TRAE_LINE.clientId,
      platform: TRAE_LINE.platform,
      status: 'pending',
      createdAt: Date.now(),
    });
    return jsonResponse({ ok: true, trace, authUrl, callback: CALLBACK_LOCAL, deviceId, line: 'trae', label: TRAE_LINE.label });
  }

  if (subpath === '/api/login/poll' && method === 'GET') {
    const trace = String(url.searchParams.get('trace') || '').trim();
    if (!trace) return jsonResponse({ error: '缺少 trace' }, 400);
    const sess = await getLoginSession(env, trace);
    if (!sess) return jsonResponse({ status: 'expired' });
    return jsonResponse({
      status: sess.status || 'pending',
      label: sess.label || '',
      error: sess.error || '',
      accountId: sess.accountId || '',
      via: sess.via || '',
    });
  }

  if (subpath === '/api/login/claim' && method === 'POST') {
    const body = await readJsonBody(request);
    const text = String(body.url || body.text || '').trim();
    if (!text) return jsonResponse({ error: '请粘贴回调地址' }, 400);
    let u;
    try {
      u = new URL(text);
    } catch {
      try {
        const tail = text.startsWith('?') ? text : text.replace(/^[?/]+/, '');
        u = new URL('https://placeholder.local/' + tail);
      } catch {
        return jsonResponse({ error: '这不像是回调地址' }, 400);
      }
    }
    const p = parseCallbackParams(u);
    if (!p.authCode && !p.refreshToken) {
      return jsonResponse({ error: '地址里没找到 authCodeInfo / code，请复制完整地址（含 ? 之后的部分）' }, 400);
    }
    const trace = p.trace || String((await store.kv(env).get(LOGIN_LATEST)) || '');
    if (!trace) return jsonResponse({ error: '没有待完成的登录会话，请先点「添加账号」' }, 400);
    const sess = await getLoginSession(env, trace);
    if (!sess) return jsonResponse({ error: '登录会话已过期，请重新发起' }, 400);
    try {
      const r = await completeLogin(env, sess, p);
      return jsonResponse({ ok: true, label: r.label, id: r.id, via: r.via });
    } catch (e) {
      sess.status = 'error';
      sess.error = e.message;
      await putLoginSession(env, sess);
      return jsonResponse({ error: e.message }, 502);
    }
  }

  if (subpath === '/api/list' && method === 'GET') {
    const list = await store.listMeta(env);
    const out = [];
    const now = Date.now();
    const today = bjDate(now);
    for (const meta of list) {
      const a = await store.getAccount(env, meta.id, openRecord);
      if (!a) continue;
      out.push({
        id: a.id,
        label: a.label,
        lastState: a.lastState,
        lastMsg: a.lastMsg,
        lastRun: a.lastRun ? bjDateTime(a.lastRun) : null,
        lastOkDate: a.lastOkDate ?? null,
        lastCredit: a.lastCredit ?? null,
        credits: typeof a.credits === 'number' ? Math.round(a.credits * 100) / 100 : null,
        totalCredit: a.totalCredit ?? 0,
        totalSigned: a.totalSigned ?? 0,
        cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
        today,
        signedToday: a.lastOkDate === today,
        ranToday: a.lastRun ? bjDate(a.lastRun) === today : false,
      });
    }
    return jsonResponse({ count: out.length, today, accounts: out });
  }

  if ((subpath === '/api/accounts/remove' || subpath === '/api/remove') && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id ?? '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    await store.deleteAccount(env, id);
    return jsonResponse({ ok: true, removed: id });
  }

  if (subpath === '/api/rename' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id ?? '').trim();
    const label = String(body.label ?? '').trim().slice(0, 40);
    if (!id || !label) return jsonResponse({ error: '缺少 id 或备注为空' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    acct.label = label;
    await store.putAccount(env, acct, sealRecord);
    const list = await store.listMeta(env);
    await store.saveMeta(env, list.map((x) => (x.id === id ? { ...x, label } : x)));
    return jsonResponse({ ok: true, id, label });
  }

  if (subpath === '/api/run' && method === 'POST') {
    const body = await readJsonBody(request);
    const force = url.searchParams.get('force') === '1' || !!body.force;
    const id = String(url.searchParams.get('id') || body.id || '').trim();
    return jsonResponse(await runBatch(env, { force, id, budget, fetchImpl }));
  }

  return jsonResponse({ error: 'not found' }, 404);
}
