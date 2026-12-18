/**
 * AI IDE 云端多账号自动签到 · Cloudflare Worker 单文件部署产物
 * 支持：Trae + WorkBuddy（国内版 / AI 国际版 + 成长中心全套）+ Qoder（国内版 / 国际版）
 * 通知：Telegram + QQ 官方机器人 + Server酱（Turbo / Server酱³）
 * 特性：针对 Cloudflare Workers 免费版 50 次 subrequest 限制设计的预算控制与分批轮转
 *
 * 由 scripts/build.mjs 自动生成，请勿直接手工修改本文件（修改 src/ 后运行 npm run build）
 */

const __defs = Object.create(null);
const __cache = Object.create(null);
function __req(id) {
  if (__cache[id]) return __cache[id];
  const mod = Object.create(null);
  __cache[id] = mod;
  __defs[id](mod, __req);
  return mod;
}

// ---- src/core/crypto.js ----
__defs["src/core/crypto.js"] = (__exports, __req) => {
/**
 * 编码、加密与安全辅助工具（纯 WebCrypto，零外部依赖）
 * - AES-256-GCM + 每条记录独立 salt / IV + HKDF-SHA256 密钥派生
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64encode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(String(str));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncode(buf) {
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

function randomId(bytes = 12) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomHex(bytes = 16) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

async function sha256b64url(str) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(str)));
  return b64urlEncode(new Uint8Array(digest));
}

function timingSafeEqual(a, b) {
  const x = enc.encode(String(a ?? ''));
  const y = enc.encode(String(b ?? ''));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** 仅解析 JWT 载荷（用于读昵称/uid/过期时间，不做签名校验） */
function jwtClaims(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return {};
  try {
    return JSON.parse(dec.decode(b64urlDecode(parts[1]))) || {};
  } catch {
    return {};
  }
}

async function deriveAesKey(env, salt, info = 'checkin-worker/v1/account') {
  const raw = String(env?.MASTER_KEY || '').trim();
  if (!raw) throw new Error('缺少 MASTER_KEY 环境变量');
  const master = b64decode(raw);
  if (master.length !== 32) throw new Error('MASTER_KEY 必须是 32 字节的 base64');
  const baseKey = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function sealRecord(env, obj, info = 'checkin-worker/v1/account') {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(env, salt, info);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(JSON.stringify(obj))
  );
  return JSON.stringify({ v: 1, s: b64encode(salt), i: b64encode(iv), d: b64encode(ct) });
}

async function openRecord(env, text, info = 'checkin-worker/v1/account') {
  const box = JSON.parse(text);
  const key = await deriveAesKey(env, b64decode(box.s), info);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(box.i) },
    key,
    b64decode(box.d)
  );
  return JSON.parse(dec.decode(pt));
}

function bjDate(ms = Date.now()) {
  return new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
}

function bjDateTime(ms = Date.now()) {
  return new Date(ms + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19) + ' +08:00';
}

  __exports.b64encode = b64encode;
  __exports.b64decode = b64decode;
  __exports.b64urlEncode = b64urlEncode;
  __exports.b64urlDecode = b64urlDecode;
  __exports.randomId = randomId;
  __exports.randomHex = randomHex;
  __exports.sha256b64url = sha256b64url;
  __exports.timingSafeEqual = timingSafeEqual;
  __exports.jwtClaims = jwtClaims;
  __exports.deriveAesKey = deriveAesKey;
  __exports.sealRecord = sealRecord;
  __exports.openRecord = openRecord;
  __exports.bjDate = bjDate;
  __exports.bjDateTime = bjDateTime;
};

// ---- src/core/budget.js ----
__defs["src/core/budget.js"] = (__exports, __req) => {
/**
 * Cloudflare Workers 免费版子请求（Subrequest）预算管理器
 *
 * 背景：
 * - Cloudflare Workers 免费版单次请求/Cron 最多发起 50 次外部 fetch；
 * - 超过 50 次会直接抛出 Too many subrequests，导致剩余账号与通知全部中断；
 * - 通过软上限（默认 42，给通知留出 8 次安全垫）+ 公平轮转，可让多账号在多次 Cron 中稳定推进。
 */

const DEFAULT_FREE_SOFT_LIMIT = 42;
const RESERVE_FOR_NOTIFY = 4;

class BudgetExhaustedError extends Error {
  constructor(used, limit) {
    super(`子请求预算已用尽 (${used}/${limit})，剩余账号留到下一轮继续`);
    this.name = 'BudgetExhaustedError';
    this.code = 'BUDGET_EXHAUSTED';
    this.used = used;
    this.limit = limit;
  }
}

class SubrequestBudget {
  constructor(limit = DEFAULT_FREE_SOFT_LIMIT, { reserveForNotify = RESERVE_FOR_NOTIFY } = {}) {
    const parsed = Number(limit);
    this.limit = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_FREE_SOFT_LIMIT;
    this.reserveForNotify = Math.max(0, Math.min(Math.floor(reserveForNotify), this.limit));
    this.used = 0;
  }

  static fromEnv(env, { reserveForNotify = RESERVE_FOR_NOTIFY } = {}) {
    const raw = env?.CF_SUBREQUEST_LIMIT;
    const n = raw != null && String(raw).trim() !== '' ? Number(raw) : DEFAULT_FREE_SOFT_LIMIT;
    return new SubrequestBudget(n, { reserveForNotify });
  }

  /** 总剩余次数（含通知预留） */
  totalRemaining() {
    return Math.max(0, this.limit - this.used);
  }

  /** 业务可用剩余次数（扣除通知预留） */
  remaining() {
    return Math.max(0, this.limit - this.reserveForNotify - this.used);
  }

  /** 是否还够执行需要 need 次请求的任务 */
  canAfford(need = 1, { forNotify = false } = {}) {
    const avail = forNotify ? this.totalRemaining() : this.remaining();
    return avail >= need;
  }

  /** 消耗 1 次预算（不抛异常版本，返回是否允许发出） */
  consume(count = 1, { forNotify = false } = {}) {
    if (!this.canAfford(count, { forNotify })) return false;
    this.used += count;
    return true;
  }

  /** 消耗预算，不够时抛出 BudgetExhaustedError */
  acquire(count = 1, { forNotify = false } = {}) {
    if (!this.consume(count, { forNotify })) {
      throw new BudgetExhaustedError(this.used, this.limit);
    }
  }

  snapshot() {
    return {
      used: this.used,
      limit: this.limit,
      remaining: this.remaining(),
      totalRemaining: this.totalRemaining(),
    };
  }
}

/**
 * 公平轮转排序：优先未跑过的，其次按上次运行时间戳从早到晚，最后保持原索引顺序
 */
function sortForRotation(accounts, timeField = 'lastRun') {
  return accounts
    .map((acct, idx) => ({ acct, idx }))
    .sort((a, b) => {
      const ta = Number(a.acct?.[timeField] || 0);
      const tb = Number(b.acct?.[timeField] || 0);
      if (ta !== tb) return ta - tb;
      return a.idx - b.idx;
    })
    .map((x) => x.acct);
}

  __exports.BudgetExhaustedError = BudgetExhaustedError;
  __exports.SubrequestBudget = SubrequestBudget;
  __exports.sortForRotation = sortForRotation;
  __exports.DEFAULT_FREE_SOFT_LIMIT = DEFAULT_FREE_SOFT_LIMIT;
  __exports.RESERVE_FOR_NOTIFY = RESERVE_FOR_NOTIFY;
};

// ---- src/core/http.js ----
__defs["src/core/http.js"] = (__exports, __req) => {
/**
 * HTTP 响应、鉴权与带超时/子请求预算追踪的 fetch 封装
 */

const {  timingSafeEqual  } = __req("src/core/crypto.js");
const {  BudgetExhaustedError  } = __req("src/core/budget.js");
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function htmlResponse(html, status = 200) {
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

function requireAdmin(request, env) {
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

function requireCron(request, env) {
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

async function readJsonBody(request) {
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
async function trackedFetch(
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

  __exports.jsonResponse = jsonResponse;
  __exports.htmlResponse = htmlResponse;
  __exports.requireAdmin = requireAdmin;
  __exports.requireCron = requireCron;
  __exports.readJsonBody = readJsonBody;
  __exports.trackedFetch = trackedFetch;
  __exports.sleep = sleep;
};

// ---- src/core/kv.js ----
__defs["src/core/kv.js"] = (__exports, __req) => {
/**
 * 命名空间隔离 KV 封装
 * 所有平台与通知共用一个 KV 绑定（env.KV），通过前缀隔离数据。
 * 保持与 workbuddy-trae-checkin 相同的键前缀（trae:/wb:/qoder:/notify:），方便平滑迁移。
 */

function kvNamespace(env, prefix) {
  const kv = env?.KV;
  if (!kv) {
    const fail = () => {
      throw new Error('未绑定 KV 命名空间：请到 Worker 设置 → Bindings 添加名为 KV 的 KV Namespace');
    };
    return { get: fail, put: fail, delete: fail };
  }
  return {
    get: (k, opt) => kv.get(prefix + k, opt),
    put: (k, v, opt) => kv.put(prefix + k, v, opt),
    delete: (k) => kv.delete(prefix + k),
  };
}

function createAccountStore(prefix, hkdfInfo) {
  const INDEX_KEY = 'index:accounts';
  const acctKey = (id) => `acct:${id}`;
  return {
    kv(env) {
      return kvNamespace(env, prefix);
    },
    async listMeta(env) {
      const raw = await this.kv(env).get(INDEX_KEY);
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
      } catch {
        return [];
      }
    },
    async saveMeta(env, list) {
      await this.kv(env).put(INDEX_KEY, JSON.stringify(list));
    },
    async getAccount(env, id, openFn) {
      const raw = await this.kv(env).get(acctKey(id));
      if (!raw) return null;
      return openFn(env, raw, hkdfInfo);
    },
    async putAccount(env, acct, sealFn) {
      await this.kv(env).put(acctKey(acct.id), await sealFn(env, acct, hkdfInfo));
    },
    async deleteAccount(env, id) {
      await this.kv(env).delete(acctKey(id));
      const list = (await this.listMeta(env)).filter((m) => m.id !== id);
      await this.saveMeta(env, list);
    },
  };
}

  __exports.kvNamespace = kvNamespace;
  __exports.createAccountStore = createAccountStore;
};

// ---- src/platforms/trae.js ----
__defs["src/platforms/trae.js"] = (__exports, __req) => {
/**
 * 模块一：Trae —— 抖音扫码授权 / ECDSA P-256 设备证明 / 令牌续期 / 每日积分领取
 * 保持与原版 KV 前缀 (trae:) 及 HKDF info (trae-signin/v1/account) 100% 兼容。
 */

const { 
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
 } = __req("src/core/crypto.js");
const {  createAccountStore  } = __req("src/core/kv.js");
const {  BudgetExhaustedError, sortForRotation  } = __req("src/core/budget.js");
const {  jsonResponse, readJsonBody, trackedFetch  } = __req("src/core/http.js");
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

function derSig(rBytes, sBytes) {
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

async function importPrivateKey(pem, pubPem) {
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

async function ecSign(pem, data, pubPem) {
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

function jwtExp(token) {
  try {
    const json = JSON.parse(dec.decode(b64urlDecode(String(token).split('.')[1])));
    let v = Number(json.exp || json.TokenExpireAt || 0) || 0;
    if (v > 1e12) v = Math.floor(v / 1000);
    return v;
  } catch {
    return 0;
  }
}

async function buildProof(acct, path, clientId, platformCode, refreshToken) {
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

async function signinOne(env, acct, { force = false, budget = null, fetchImpl } = {}) {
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

async function runBatch(env, { force = false, id = '', budget = null, fetchImpl } = {}) {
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

async function handleOauthCallback(request, env) {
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

async function handleRoute(subpath, request, env, { budget = null, fetchImpl } = {}) {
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

  __exports.derSig = derSig;
  __exports.importPrivateKey = importPrivateKey;
  __exports.ecSign = ecSign;
  __exports.jwtExp = jwtExp;
  __exports.buildProof = buildProof;
  __exports.signinOne = signinOne;
  __exports.runBatch = runBatch;
  __exports.handleOauthCallback = handleOauthCallback;
  __exports.handleRoute = handleRoute;
};

// ---- src/platforms/workbuddy.js ----
__defs["src/platforms/workbuddy.js"] = (__exports, __req) => {
/**
 * 模块二：WorkBuddy —— 支持国内版 (copilot.tencent.com) 与 AI 国际版 (www.workbuddy.ai)
 *
 * 融合特性：
 * - 来自 workbuddy-trae-checkin：微信扫码登录、refreshToken 自动轮换、KV 加密隔离
 * - 来自 workbuddy-auto-signin (signin.py)：
 *   1. WorkBuddy AI 国际版支持 (www.workbuddy.ai)
 *   2. 签到 HTTP 429 "请求处理中" 自动回查、已签正则兜底、非签到季识别
 *   3. 成长中心 11 步全套自动化：
 *      旅行收礼 → 桌面/小程序任务接单与领奖 → 等级任务 → 新手礼包/补偿 →
 *      官方横幅与活动页领奖 → 断登自动补登 → 连登三档兑换 → 盲盒抽奖 →
 *      能量开 Buddy 盲盒 → 派出 Buddy 旅行 → 能量/连签/真实余额汇总
 *   4. 免费版 Cloudflare Workers 子请求预算感知（按阶段检查剩余配额，安全收尾绝不爆 50 次上限）
 */

const { 
  bjDate,
  bjDateTime,
  jwtClaims,
  openRecord,
  randomId,
  sealRecord,
 } = __req("src/core/crypto.js");
const {  createAccountStore  } = __req("src/core/kv.js");
const {  BudgetExhaustedError, sortForRotation  } = __req("src/core/budget.js");
const {  jsonResponse, readJsonBody, sleep, trackedFetch  } = __req("src/core/http.js");
const EDITIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    endpoint: 'https://copilot.tencent.com',
    domain: 'copilot.tencent.com',
  },
  ai: {
    key: 'ai',
    name: 'AI 国际版',
    endpoint: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
  },
};

function editionOf(key) {
  return String(key || '').toLowerCase() === 'ai' ? EDITIONS.ai : EDITIONS.cn;
}

const HKDF_INFO = 'wb-signin/v1/account';
const store = createAccountStore('wb:', HKDF_INFO);

const MINIPROGRAM_HEADERS = { 'X-Client-Platform': 'miniprogram' };
const DEFAULT_CAMPAIGN_CODES = ['campaign_reporter_2026'];
const CAMPAIGN_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAKEUP_MAX_PER_RUN = 1;
const CLAIM_IN_FLIGHT_WAIT_MS = 1800;

const REDEEM_REWARDS = {
  '7d': '+2 能量 +1 补登卡 +1 次抽奖',
  '14d': '+50 积分 +3 能量 +1 补登卡 +1 次抽奖',
  '28d': '+150 积分 +5 能量 +1 补登卡 +1 次抽奖',
};

const REDEEM_TIERS = [
  ['7d', 'starter', '入门', 7],
  ['14d', 'advanced', '进阶', 14],
  ['28d', 'legendary', '巅峰', 28],
];

/* ---- 通用数据挖掘与判断工具（对齐 signin.py） ---- */

function dig(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  const d = obj.data;
  if (d && typeof d === 'object' && key in d && d[key] !== undefined && d[key] !== null) {
    return d[key];
  }
  return undefined;
}

function asInt(v, fallback = 0) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fallback;
}

function firstInt(body, key, fallback = 0) {
  const v = dig(body, key);
  if (v !== undefined && v !== null) return asInt(v, asInt(fallback, 0));
  return asInt(fallback, 0);
}

function fmtCredit(v) {
  const n = Number(v);
  return Number.isFinite(n) ? (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : String(Math.round(n * 100) / 100)) : String(v);
}

function formatCreditBalance(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  if (Math.abs(n - Math.round(n)) < 1e-6) return Math.round(n);
  return Math.round(n * 100) / 100;
}

function safeRouteToken(val) {
  return typeof val === 'string' && CAMPAIGN_CODE_RE.test(val);
}

function clientToken(prefix = 'u') {
  return `${prefix}-${crypto.randomUUID()}`;
}

function apiSuccess(status, body) {
  if (status < 200 || status >= 300) return false;
  if (!body || typeof body !== 'object') return false;
  if ('code' in body && body.code !== 0 && body.code !== '0' && body.code !== undefined && body.code !== null) {
    return false;
  }
  if ('success' in body && body.success === false) return false;
  return true;
}

function taskProgressDone(task) {
  const prog = task?.progress;
  if (!prog || typeof prog !== 'object') return false;
  const target = asInt(prog.target, 0);
  const cur = asInt(prog.current, 0);
  return target > 0 && cur >= target;
}

function isAlreadyCheckedIn(status, body) {
  if (body == null) return status >= 200 && status < 300;
  if (!((status >= 200 && status < 300) || status === 400) || typeof body !== 'object') return false;
  if (body.code === 10001 && !isClaimInFlight(status, body)) {
    const m = String(body.msg || '').trim();
    if (!m || /已签|已领|重复签到/.test(m)) return true;
  }
  const msg = body.msg;
  return (
    typeof msg === 'string' &&
    /^(?:您|你)?(?:今日|今天)?(?:已经|已)(?:签到(?:过)?|签过|打卡(?:过)?)(?:了)?(?:$|[。！!，,；;\s])/.test(msg.trim())
  );
}

function isClaimInFlight(status, body) {
  if (status !== 429 || !body || typeof body !== 'object' || body.code !== 10001) return false;
  const msg = String(body.msg || '').trim();
  return msg === '请求处理中' || msg === '请求处理中，请勿重复操作';
}

function isUnknownTier(status, body) {
  if (status !== 400 || !body || typeof body !== 'object') return false;
  const msg = String(body.msg || body.error || '').toLowerCase();
  return msg.includes('unknown tier') || msg.includes('invalid tier');
}

function isTierLocked(status, body) {
  if (status !== 403 || !body || typeof body !== 'object') return false;
  const msg = String(body.msg || body.error || '').toLowerCase();
  return msg.includes('streak') || msg.includes('连登') || msg.includes('天数不足') || msg.includes('locked') || msg.includes('not enough');
}

function isNoChance(msg) {
  const s = String(msg || '').toLowerCase();
  return s.includes('no chance') || s.includes('无抽奖') || s.includes('次数不足') || s.includes('insufficient');
}

function fmtEta(arriveAt, serverNow) {
  const left = Number(arriveAt) - Number(serverNow);
  if (!Number.isFinite(left)) return '';
  if (left <= 0) return '，已到达待领取';
  const mins = Math.round(left / 60);
  if (mins < 60) return `，约 ${Math.max(1, mins)} 分钟后回`;
  return `，约 ${(left / 3600).toFixed(1)} 小时后回`;
}

function redeemRewardDesc(body, tier) {
  const bits = [];
  const credit = asInt(dig(body, 'credit_granted'), 0);
  const energy = asInt(dig(body, 'energy_granted'), 0);
  const cards = asInt(dig(body, 'cards_granted'), 0);
  const chances = asInt(dig(body, 'chances_granted'), 0);
  if (credit) bits.push(`+${fmtCredit(credit)} 积分`);
  if (energy) bits.push(`+${fmtCredit(energy)} 能量`);
  if (cards) bits.push(`+${fmtCredit(cards)} 补登卡`);
  if (chances) bits.push(`+${fmtCredit(chances)} 次抽奖`);
  return bits.length ? `（${bits.join(' ')}）` : `（${REDEEM_REWARDS[tier] || '奖励已到账'}）`;
}

/**
 * 严格计算当月可补登断点日期（100% 对齐 signin.py _makeup_candidates 规则）
 * - 仅取当月、严格早于服务端 today、不早于 launch_date 与 2026-06-17、score === 0 且未在 makeup_dates 中
 * - 任意结构异常直接抛错停止，绝不盲目消耗补登卡
 */
function selectMakeupCandidates(streakBody, heatmapBody) {
  const parseIso = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      throw new Error('补登日期格式无效');
    }
    const t = Date.parse(v + 'T00:00:00Z');
    if (!Number.isFinite(t)) throw new Error('补登日期无法解析');
    return v;
  };
  const todayObj = dig(heatmapBody, 'today');
  if (!todayObj || typeof todayObj !== 'object') throw new Error('活跃日历缺少服务端日期');
  const today = parseIso(todayObj.date);
  const launch = parseIso(dig(streakBody, 'launch_date'));
  const monthStart = today.slice(0, 8) + '01';
  const floorDate = '2026-06-17';
  const start = [monthStart, launch, floorDate].sort().at(-1);

  const streak = dig(streakBody, 'streak');
  if (!streak || typeof streak !== 'object') throw new Error('连登状态格式无效');
  const madeUpRaw = streak.makeup_dates ?? [];
  if (!Array.isArray(madeUpRaw)) throw new Error('已补登记录格式无效');
  const madeUp = new Set(madeUpRaw.map(parseIso));

  const cells = dig(heatmapBody, 'cells');
  if (!Array.isArray(cells)) throw new Error('活跃日历缺少日期列表');
  const scores = new Map();
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object') throw new Error('活跃日历记录格式无效');
    const day = parseIso(cell.date);
    const score = cell.score;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) {
      throw new Error('活跃日历分数无效');
    }
    if (scores.has(day) && scores.get(day) !== score) {
      throw new Error('活跃日历同一日期的记录冲突');
    }
    scores.set(day, score);
  }
  const out = [];
  for (const [day, score] of scores.entries()) {
    if (day >= start && day < today && score === 0 && !madeUp.has(day)) {
      out.push(day);
    }
  }
  return out.sort().reverse();
}

/* ---- HTTP 与鉴权 ---- */

function buildHeaders(at, acct) {
  const ed = editionOf(acct?.edition);
  const h = {
    Accept: 'application/json',
    Authorization: `Bearer ${at}`,
    'Content-Type': 'application/json',
    'User-Agent': 'WorkBuddy',
    'X-Domain': ed.domain,
  };
  const uid = String(acct?.uid || '').trim();
  if (uid) h['X-User-Id'] = uid;
  const ent = String(acct?.enterpriseId || '').trim();
  if (ent) {
    h['X-Enterprise-Id'] = ent;
    h['X-Tenant-Id'] = ent;
  }
  return h;
}

async function wbRequest(ed, path, { method = 'POST', headers = {}, body, timeout = 15000, budget, fetchImpl } = {}) {
  const url = path.startsWith('http') ? path : ed.endpoint + path;
  return trackedFetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'WorkBuddy',
      ...headers,
    },
    body: method === 'GET' ? undefined : body === undefined ? '{}' : body,
    timeout,
    budget,
    fetchImpl,
  });
}

async function refreshTokens(ed, refreshToken, ctx = {}) {
  const r = await wbRequest(ed, '/v2/plugin/auth/token/refresh', {
    method: 'POST',
    headers: {
      'X-Refresh-Token': refreshToken,
      'X-Auth-Refresh-Source': 'plugin',
      'X-Domain': ed.domain,
    },
    ...ctx,
  });
  if (r.json?.code !== 0 || !r.json?.data?.accessToken) {
    const err = new Error(`刷新令牌失败 code=${r.json?.code} ${r.json?.msg ?? ''} (HTTP ${r.status})`.trim());
    err.code = r.json?.code;
    err.fatal = r.status === 401 || r.status === 403 || (r.json?.code != null && r.json?.code !== 0);
    throw err;
  }
  const d = r.json.data;
  return {
    accessToken: d.accessToken,
    refreshToken: d.refreshToken || refreshToken,
    uid: String(d.uid || d.userId || d.user_id || '').trim(),
    enterpriseId: String(d.enterpriseId || d.enterprise_id || '').trim(),
    expiresIn: Number(d.expiresIn) || 0,
  };
}

async function requestLoginState(ed, ctx = {}) {
  const r = await wbRequest(ed, '/v2/plugin/auth/state?platform=workbuddy', {
    method: 'POST',
    headers: {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
      'X-Domain': ed.domain,
    },
    ...ctx,
  });
  if (r.json?.code !== 0 || !r.json?.data?.state) {
    throw new Error(`申请登录态失败 code=${r.json?.code} ${r.json?.msg ?? ''} (HTTP ${r.status})`);
  }
  return { state: r.json.data.state, authUrl: r.json.data.authUrl };
}

async function pollLoginToken(ed, state, ctx = {}) {
  const r = await wbRequest(ed, `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
    method: 'GET',
    headers: {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
      'X-Domain': ed.domain,
    },
    ...ctx,
  });
  if (r.json?.code === 11217) return { pending: true };
  if (r.json?.code === 0 && r.json?.data?.accessToken) return { tokens: r.json.data };
  throw new Error(`轮询登录结果失败 code=${r.json?.code} ${r.json?.msg ?? ''} (HTTP ${r.status})`);
}

/** 查询账号昵称 + uid + enterpriseId（尽量取，取不到不阻断主流程） */
async function fetchProfile(ed, at, ctx = {}) {
  try {
    const r = await wbRequest(ed, '/v2/accounts', {
      method: 'GET',
      headers: { Authorization: `Bearer ${at}`, 'X-Domain': ed.domain },
      ...ctx,
    });
    const list = r.json?.data?.accounts ?? r.json?.data;
    const first = Array.isArray(list) ? list[0] : list && typeof list === 'object' ? list : null;
    if (!first) return {};
    return {
      nickname: String(first.nickname ?? first.nickName ?? first.name ?? '').trim(),
      uid: String(first.uid ?? first.userId ?? first.user_id ?? first.id ?? '').trim(),
      enterpriseId: String(first.enterpriseId ?? first.enterprise_id ?? '').trim(),
    };
  } catch {
    return {};
  }
}

async function fetchRemainingCredits(ed, headers, ctx = {}) {
  if (ctx.budget && !ctx.budget.canAfford(1)) return null;
  try {
    const r = await wbRequest(ed, '/billing/meter/get-user-resource-summary', {
      method: 'POST',
      headers,
      body: {},
      ...ctx,
    });
    if (apiSuccess(r.status, r.json)) {
      return formatCreditBalance(dig(r.json, 'TotalCredits'));
    }
  } catch {
    /* 只读展示字段，失败静默 */
  }
  return null;
}

/* ---- 成长中心全套自动化（11 个阶段） ---- */

async function runGrowth(ed, headers, { env, budget = null, fetchImpl } = {}) {
  const base = '/v2/activity/growth';
  const ctx = { budget, fetchImpl };
  const get = (path, h = headers) => wbRequest(ed, path, { method: 'GET', headers: h, ...ctx });
  const post = (path, payload = {}, h = headers) => wbRequest(ed, path, { method: 'POST', headers: h, body: payload, ...ctx });

  const canRun = (need = 1) => !budget || budget.canAfford(need);

  const parts = [];
  let creditsGained = 0;
  let failures = 0;
  let hardFailures = 0;
  let successes = 0;
  let partial = false;
  const pendingActivities = [];

  const isAuthErr = (status) => status === 401 || status === 403;
  const stopForAuth = (status, step) => ({
    ok: false,
    authError: status === 401 ? 'token_dead' : 'forbidden',
    step,
    creditsGained,
    report: [...parts, `${step}被拒绝（HTTP ${status}）`].join('；'),
    idle: false,
    partial: false,
    failures: failures + 1,
  });

  const noteHttp = (r, label, required = false) => {
    if (r.status >= 200 && r.status < 300 && (!required || apiSuccess(r.status, r.json))) {
      return false;
    }
    const detail = String(r.json?.error || r.json?.msg || `HTTP ${r.status}`);
    parts.push(`${label}失败：${detail}`);
    if (required || r.status >= 500) {
      failures++;
      hardFailures++;
    }
    return true;
  };

  // --- 1. Buddy 旅行：先领礼物，最后才派出 ---
  let travel = null;
  let dailyLimit = false;
  if (!canRun(1)) {
    return {
      ok: true,
      creditsGained: 0,
      report: '子请求预算不足，成长中心留到下一轮继续',
      idle: false,
      partial: true,
      failures: 0,
    };
  }
  try {
    const sr = await get(base + '/buddy/travel/status');
    if (isAuthErr(sr.status)) return stopForAuth(sr.status, '查旅行状态');
    if (!noteHttp(sr, '查旅行状态', true)) {
      const state = dig(sr.json, 'state');
      if (state === 'idle' || state === 'traveling' || state === 'arrived') {
        travel = state;
        dailyLimit = Boolean(dig(sr.json, 'daily_limit_reached'));
      } else {
        parts.push('旅行状态无法识别，跳过开 Buddy 与派出');
        failures++;
        hardFailures++;
      }
    }
    if (travel === 'arrived' && canRun(1)) {
      const recordId = dig(sr.json, 'record_id');
      const cr = await post(base + '/buddy/travel/claim', { record_id: recordId });
      if (isAuthErr(cr.status)) return stopForAuth(cr.status, '领旅行礼物');
      if (apiSuccess(cr.status, cr.json) && dig(cr.json, 'reward_credit') !== undefined) {
        const got = asInt(dig(cr.json, 'reward_credit'), 0);
        creditsGained += got;
        parts.push(`领旅行礼物 +${fmtCredit(got)} 积分`);
        successes++;
        travel = 'idle';
      } else {
        parts.push(`领旅行礼物失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
        failures++;
        if (cr.status >= 500) hardFailures++;
      }
    }
    if (travel === 'idle' && dailyLimit) {
      parts.push('今日旅行名额已用完');
    } else if (travel === 'traveling') {
      const loc = dig(sr.json, 'location');
      const locName = loc && typeof loc === 'object' ? loc.name || '?' : '?';
      parts.push(`Buddy 旅行中（${locName}${fmtEta(dig(sr.json, 'arrive_at'), dig(sr.json, 'server_now'))}）`);
    }
  } catch (e) {
    if (e instanceof BudgetExhaustedError) {
      partial = true;
    } else {
      parts.push(`旅行模块异常：${e.message}`);
      failures++;
      hardFailures++;
    }
  }

  // --- 2. 多端任务领奖（桌面 + 小程序去重） ---
  const attemptedAccepts = new Set();
  const attemptedClaims = new Set();
  const pendingTaskHints = new Map();
  const mpHeaders = { ...headers, ...MINIPROGRAM_HEADERS };
  const channels = [
    ['桌面', headers, false],
    ['小程序', mpHeaders, true],
  ];

  for (const [chLabel, chHeaders, isOptional] of channels) {
    if (!canRun(1)) {
      partial = true;
      break;
    }
    try {
      const tr = await get(base + '/tasks', chHeaders);
      if (isOptional && (tr.status === 400 || tr.status === 403 || tr.status === 404)) continue;
      if (isAuthErr(tr.status)) return stopForAuth(tr.status, `查${isOptional ? chLabel : ''}任务列表`);
      if (!noteHttp(tr, `查${isOptional ? chLabel : ''}任务列表`, tr.status >= 200 && tr.status < 300)) {
        const rawTasks = Array.isArray(dig(tr.json, 'tasks')) ? dig(tr.json, 'tasks') : [];
        const tasks = rawTasks.filter((t) => t && typeof t === 'object' && safeRouteToken(t.task_code));
        const titles = Object.fromEntries(tasks.map((t) => [t.task_code, t.title || t.task_code]));

        const pending = [];
        for (const t of tasks) {
          if (!attemptedAccepts.has(t.task_code) && !t.locked && t.accept_status === 'not_accepted' && !pending.includes(t.task_code)) {
            pending.push(t.task_code);
          }
        }
        let permissionDenied = false;
        for (let i = 0; i < pending.length; i += 20) {
          if (!canRun(1)) {
            partial = true;
            break;
          }
          const batch = pending.slice(i, i + 20);
          batch.forEach((c) => attemptedAccepts.add(c));
          const ar = await post(base + '/tasks/accept', { task_codes: batch }, chHeaders);
          if (isOptional && ar.status === 403) {
            permissionDenied = true;
            break;
          }
          if (isAuthErr(ar.status)) return stopForAuth(ar.status, `接任务单（${chLabel}）`);
          const accepted = apiSuccess(ar.status, ar.json);
          const results = accepted && Array.isArray(dig(ar.json, 'results'))
            ? dig(ar.json, 'results')
            : batch.map((c) => ({ task_code: c, status: accepted ? 'ok' : 'error', message: dig(ar.json, 'msg') }));
          for (const item of results) {
            const title = titles[item.task_code] || item.task_code;
            if (item.status === 'error') {
              parts.push(`接任务「${title}」失败：${item.message || 'HTTP ' + ar.status}`);
              failures++;
              if (ar.status >= 500) hardFailures++;
            } else {
              parts.push(`接任务「${title}」`);
              successes++;
            }
          }
        }
        if (permissionDenied) continue;

        for (const t of tasks) {
          if (!canRun(1)) {
            partial = true;
            break;
          }
          const code = t.task_code;
          if (attemptedClaims.has(code) || t.locked || t.accept_status === 'claimed' || t.claimed) continue;
          if (t.accept_status !== 'completed' && !taskProgressDone(t)) {
            if (t.valid_end && pendingTaskHints.size < 10 && !pendingTaskHints.has(code)) {
              pendingTaskHints.set(code, {
                source: chLabel,
                task_code: code,
                title: titles[code] || code,
                valid_end: t.valid_end,
                reward_credit: asInt(t.reward_credit, 0),
              });
            }
            continue;
          }
          attemptedClaims.add(code);
          pendingTaskHints.delete(code);
          const title = titles[code] || code;
          const cr = await post(`${base}/tasks/${code}/claim`, {}, chHeaders);
          if (isOptional && cr.status === 403) break;
          if (isAuthErr(cr.status)) return stopForAuth(cr.status, `领任务奖「${title}」`);
          if (apiSuccess(cr.status, cr.json) && !dig(cr.json, 'already_claimed')) {
            const rc = firstInt(cr.json, 'credit', t.reward_credit);
            const re = firstInt(cr.json, 'energy', t.reward_energy);
            creditsGained += rc;
            parts.push(`领任务奖「${title}」+${rc}积分/+${re}能量`);
            successes++;
          } else if (!apiSuccess(cr.status, cr.json)) {
            parts.push(`领任务奖「${title}」失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
            failures++;
            if (cr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
        break;
      }
      if (!isOptional) {
        parts.push(`任务模块异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  }
  pendingActivities.push(...pendingTaskHints.values());

  // --- 2b. 等级任务领奖 ---
  if (canRun(1)) {
    try {
      const lr = await get('/activity/growth/tasks');
      if (lr.status === 401) return stopForAuth(lr.status, '查等级任务');
      if (apiSuccess(lr.status, lr.json)) {
        const list = Array.isArray(dig(lr.json, 'tasks')) ? dig(lr.json, 'tasks') : [];
        for (const t of list) {
          if (!t || typeof t !== 'object') continue;
          const tcode = t.code || t.task_code;
          if (!safeRouteToken(tcode)) continue;
          const st = String(t.status || t.accept_status || '').toLowerCase();
          if (st === 'claimed' || st === 'locked' || t.locked || t.claimed) continue;
          if (st !== 'completed' && !taskProgressDone(t)) continue;
          if (!canRun(1)) {
            partial = true;
            break;
          }
          const cr = await post(`/activity/growth/tasks/${tcode}/claim`, {});
          if (cr.status === 401) return stopForAuth(cr.status, `领等级任务「${tcode}」`);
          if (apiSuccess(cr.status, cr.json) && !dig(cr.json, 'already_claimed')) {
            const got = firstInt(cr.json, 'credit', t.reward_credit);
            creditsGained += got;
            parts.push(`领等级任务「${t.title || tcode}」+${fmtCredit(got)} 积分`);
            successes++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) partial = true;
    }
  } else {
    partial = true;
  }

  // --- 2c. 新手礼包 & 一次性补偿 ---
  for (const [blabel, statusPath, claimPath] of [
    ['新手礼包', '/billing/meter/check-gift-claimed', '/billing/meter/claim-gift'],
    ['补偿积分', '/billing/meter/compensation-status', '/billing/meter/claim-compensation'],
  ]) {
    if (!canRun(1)) {
      partial = true;
      break;
    }
    try {
      const br = await post(statusPath, {});
      if (br.status === 401) return stopForAuth(br.status, `查${blabel}`);
      if (!apiSuccess(br.status, br.json)) continue;
      if (dig(br.json, 'active') === true && (dig(br.json, 'claimed') === false || dig(br.json, 'claimed') === 0)) {
        const creditNum = asInt(dig(br.json, 'credit_num'), 0);
        if (creditNum > 0 && canRun(1)) {
          const cr = await post(claimPath, {});
          if (cr.status === 401) return stopForAuth(cr.status, `领${blabel}`);
          if (apiSuccess(cr.status, cr.json)) {
            const got = firstInt(cr.json, 'credit', creditNum);
            creditsGained += got;
            parts.push(`领${blabel} +${fmtCredit(got)} 积分`);
            successes++;
          } else if (![400, 403, 404].includes(cr.status)) {
            parts.push(`领${blabel}失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
            failures++;
            if (cr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
        break;
      }
    }
  }

  // --- 2d. 官方横幅 & 活动页任务领奖 ---
  if (canRun(1)) {
    const codes = [];
    const addCode = (c) => {
      if (safeRouteToken(c) && !codes.includes(c)) codes.push(c);
    };
    const rawEnvCodes = String(env?.WORKBUDDY_CAMPAIGN_CODES || '').trim();
    if (rawEnvCodes) rawEnvCodes.split(/[,\s]+/).forEach(addCode);
    try {
      const br = await get('/v2/activity/workbuddy/banner');
      if (apiSuccess(br.status, br.json)) {
        const data = br.json?.data;
        if (data && typeof data === 'object') {
          addCode(data.activity_id);
          const action = data.action;
          if (action && typeof action === 'object') {
            for (const k of ['url', 'fallback_url']) {
              const link = action[k];
              if (typeof link === 'string' && link.includes('activity_code=')) {
                try {
                  const u = new URL(link, ed.endpoint);
                  u.searchParams.getAll('activity_code').forEach(addCode);
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) partial = true;
    }
    DEFAULT_CAMPAIGN_CODES.forEach(addCode);

    for (const campCode of codes) {
      if (!canRun(1)) {
        partial = true;
        break;
      }
      try {
        const qr = await get(`/portal/activity/tasks?activity_code=${encodeURIComponent(campCode)}`, mpHeaders);
        if (qr.status === 401) return stopForAuth(qr.status, `查活动任务（${campCode}）`);
        if (!apiSuccess(qr.status, qr.json)) continue;
        const progMap = new Map();
        for (const p of dig(qr.json, 'progress') || []) {
          if (p && typeof p === 'object' && p.task_code) progMap.set(p.task_code, p);
        }
        for (const t of dig(qr.json, 'tasks') || []) {
          if (!t || typeof t !== 'object' || t.enabled === 0 || t.enabled === false) continue;
          const tcode = t.task_code;
          if (!safeRouteToken(tcode)) continue;
          const prow = progMap.get(tcode) || {};
          if (prow.claimed_at) continue;
          const target = asInt(t.target_count, 0);
          const cur = asInt(prow.progress, 0);
          if (prow.completed_at || (target > 0 && cur >= target)) {
            if (!canRun(1)) {
              partial = true;
              break;
            }
            const cr = await post(
              `/portal/activity/tasks/${encodeURIComponent(tcode)}/claim?activity_code=${encodeURIComponent(campCode)}`,
              {},
              mpHeaders
            );
            if (cr.status === 401) return stopForAuth(cr.status, `领活动「${tcode}」`);
            if (apiSuccess(cr.status, cr.json)) {
              const got = firstInt(cr.json, 'credit', t.reward_credit);
              creditsGained += got;
              parts.push(`领活动「${t.title || tcode}」+${fmtCredit(got)} 积分`);
              successes++;
            }
          } else if (pendingActivities.length < 10) {
            pendingActivities.push({
              source: campCode,
              task_code: tcode,
              title: t.title || tcode,
              reward_credit: asInt(t.reward_credit, 0),
            });
          }
        }
      } catch (e) {
        if (e instanceof BudgetExhaustedError) {
          partial = true;
          break;
        }
      }
    }
  } else {
    partial = true;
  }

  // --- 3. 补登卡：断登自动补一张 ---
  let streakBody = null;
  let streakStale = false;
  if (canRun(1)) {
    try {
      const mr = await get(base + '/streak');
      if (isAuthErr(mr.status)) return stopForAuth(mr.status, '查连登状态');
      if (!noteHttp(mr, '查连登状态', true)) {
        streakBody = mr.json;
        const cardsObj = dig(mr.json, 'makeup_cards');
        let cards = cardsObj && typeof cardsObj === 'object' ? asInt(cardsObj.balance, 0) : asInt(cardsObj, 0);
        let dates = [];
        if (cards > 0 && canRun(1)) {
          const hr = await get(base + '/heatmap');
          if (isAuthErr(hr.status)) return stopForAuth(hr.status, '查补登日历');
          if (!noteHttp(hr, '查补登日历', true)) {
            dates = selectMakeupCandidates(mr.json, hr.json);
          }
        }
        if (dates.length) {
          let madeUp = 0;
          for (const d of dates.slice(0, Math.min(cards, MAKEUP_MAX_PER_RUN))) {
            if (!canRun(1)) {
              partial = true;
              break;
            }
            const ur = await post(base + '/makeup-cards/use', { target_date: d });
            if (isAuthErr(ur.status)) return stopForAuth(ur.status, `补登 ${d}`);
            if (apiSuccess(ur.status, ur.json)) {
              cards--;
              madeUp++;
              streakStale = true;
              const leftObj = dig(ur.json, 'makeup_cards');
              const leftCards =
                leftObj && typeof leftObj === 'object' ? asInt(leftObj.balance, cards) : asInt(leftObj, cards);
              parts.push(`补登 ${d}（剩 ${Math.max(0, leftCards)} 张卡）`);
              cards = Math.max(0, leftCards);
              successes++;
            } else {
              const msg = String(dig(ur.json, 'msg') || '');
              if (ur.status === 400 && msg.trim().toLowerCase() === 'date is not broken, no makeup needed') {
                parts.push(`${d} 已活跃或已补登，无需再次补登`);
                break;
              }
              parts.push(`补登 ${d} 失败：${msg || 'HTTP ' + ur.status}`);
              failures++;
              hardFailures++;
              break;
            }
          }
          if (madeUp && dates.length > madeUp && cards > 0) {
            parts.push(`另有 ${dates.length - madeUp} 天可补、剩 ${cards} 张卡，下轮继续`);
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
      } else {
        parts.push(`补登模块异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  } else {
    partial = true;
  }

  // --- 4. 连登奖励兑换（7d / 14d / 28d） ---
  if (canRun(1)) {
    try {
      const rr = await get(base + '/redeem/summary');
      if (isAuthErr(rr.status)) return stopForAuth(rr.status, '查连登兑换');
      if (!noteHttp(rr, '查连登兑换')) {
        for (const [tier, statusKey, label, days] of REDEEM_TIERS) {
          const st = dig(rr.json, `${statusKey}_status`);
          if (!st || st === 'claimed' || st === 'locked') continue;
          if (!canRun(1)) {
            partial = true;
            break;
          }
          let cr = await post(base + '/redeem', { tier, client_token: clientToken() });
          if (isUnknownTier(cr.status, cr.json) && canRun(1)) {
            cr = await post(base + '/redeem', { tier: days, client_token: clientToken() });
          }
          if (isTierLocked(cr.status, cr.json)) {
            parts.push(`连登兑换「${label}」未解锁`);
            continue;
          }
          if (isAuthErr(cr.status)) return stopForAuth(cr.status, `连登兑换「${label}」`);
          if (cr.status >= 200 && cr.status < 300) {
            creditsGained += asInt(dig(cr.json, 'credit_granted'), 0);
            parts.push(`连登兑换「${label}」${redeemRewardDesc(cr.json, tier)}`);
            successes++;
          } else {
            parts.push(`连登兑换「${label}」失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`);
            failures++;
            if (cr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
      } else {
        parts.push(`连登兑换异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  } else {
    partial = true;
  }

  // --- 5. 盲盒抽奖（每轮最多 1 次） ---
  if (canRun(1)) {
    try {
      const lr = await get(base + '/lottery/chances');
      if (isAuthErr(lr.status)) return stopForAuth(lr.status, '查抽奖机会');
      const chances = noteHttp(lr, '查抽奖机会') ? 0 : asInt(dig(lr.json, 'balance'), 0);
      if (chances > 0 && canRun(1)) {
        const dr = await post(base + '/lottery/draw', { client_token: clientToken() });
        if (isAuthErr(dr.status)) return stopForAuth(dr.status, '开盲盒');
        if (dr.status >= 200 && dr.status < 300) {
          let prize = dig(dr.json, 'prize_name') ?? dig(dr.json, 'prize') ?? '未知';
          if (typeof prize !== 'string') prize = String(prize);
          if (dig(dr.json, 'need_address') || dig(dr.json, 'require_address')) {
            prize += '（实物奖，请到成长中心填收件地址）';
          }
          parts.push(`开盲盒获得：${prize}`);
          successes++;
          if (chances > 1) parts.push(`还剩 ${chances - 1} 次抽奖，下轮继续`);
        } else {
          const msg = String(dig(dr.json, 'msg') || '');
          if (isNoChance(msg)) {
            parts.push(`开盲盒：${msg || '无抽奖机会'}`);
          } else {
            parts.push(`开盲盒失败：${msg || 'HTTP ' + dr.status}`);
            failures++;
            if (dr.status >= 500) hardFailures++;
          }
        }
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        partial = true;
      } else {
        parts.push(`盲盒异常：${e.message}`);
        failures++;
        hardFailures++;
      }
    }
  } else {
    partial = true;
  }

  // --- 6. Buddy 盲盒（仅确认 idle 时才开，防止覆盖在途礼物） ---
  if (travel === 'idle') {
    if (canRun(1)) {
      try {
        const qr = await get(base + '/buddy/quota');
        if (isAuthErr(qr.status)) return stopForAuth(qr.status, '查 Buddy 能量');
        if (!noteHttp(qr, '查 Buddy 能量')) {
          const affordable = asInt(dig(qr.json, 'affordable'), 0);
          const maxOpen = asInt(dig(qr.json, 'max_open_count'), 1) || 1;
          if (affordable > 0 && canRun(1)) {
            const count = Math.min(affordable, maxOpen);
            const or = await post(base + '/buddy/open', { count, client_token: clientToken() });
            if (isAuthErr(or.status)) return stopForAuth(or.status, '开 Buddy 盲盒');
            if (or.status >= 200 && or.status < 300) {
              const rawName = dig(or.json, 'buddy') ?? dig(or.json, 'name') ?? dig(or.json, 'buddies');
              const name = typeof rawName === 'string' ? rawName : '新 Buddy';
              parts.push(`开 Buddy 盲盒 ×${count}（${name}）`);
              successes++;
            } else {
              parts.push(`开 Buddy 盲盒失败：${dig(or.json, 'msg') || 'HTTP ' + or.status}`);
              failures++;
              if (or.status >= 500) hardFailures++;
            }
          }
        }
      } catch (e) {
        if (e instanceof BudgetExhaustedError) {
          partial = true;
        } else {
          parts.push(`Buddy 盲盒异常：${e.message}`);
          failures++;
          hardFailures++;
        }
      }
    } else {
      partial = true;
    }
  }

  // --- 6b. 最后派出 Buddy 旅行 ---
  if (travel === 'idle' && !dailyLimit) {
    if (canRun(2)) {
      try {
        const cr = await get(base + '/buddy/travel/config');
        if (isAuthErr(cr.status)) return stopForAuth(cr.status, '查旅行配置');
        if (!noteHttp(cr, '查旅行配置', true)) {
          const locs = dig(cr.json, 'locations');
          if (Array.isArray(locs) && locs[0] && typeof locs[0] === 'object') {
            const dr = await post(base + '/buddy/travel/depart', { location_id: locs[0].id });
            const msg = String(dig(dr.json, 'msg') || '');
            if (dr.status === 403 && msg.trim().toLowerCase() === 'no active buddy') {
              parts.push('派 Buddy 跳过：尚未领养 Buddy');
            } else if (isAuthErr(dr.status)) {
              return stopForAuth(dr.status, '派 Buddy');
            } else if (apiSuccess(dr.status, dr.json)) {
              const loc = dig(dr.json, 'location');
              const locObj = loc && typeof loc === 'object' ? loc : {};
              const dur = dig(dr.json, 'duration_hours') ?? locObj.duration_hours ?? '?';
              parts.push(`派 Buddy 去${locObj.name || '?'}（${dur}h 后回）`);
              successes++;
            } else {
              parts.push(`派 Buddy 失败：${msg || 'HTTP ' + dr.status}`);
              failures++;
              if (dr.status >= 500) hardFailures++;
            }
          }
        }
      } catch (e) {
        if (e instanceof BudgetExhaustedError) {
          partial = true;
        } else {
          parts.push(`派 Buddy 异常：${e.message}`);
          failures++;
          hardFailures++;
        }
      }
    } else {
      partial = true;
    }
  }

  // --- 7. 能量、连签天数（复用步骤 3）与真实积分余额 ---
  let energy = null;
  let streakDays = null;
  if (canRun(1)) {
    try {
      const er = await get(base + '/energy');
      if (er.status >= 200 && er.status < 300) {
        const val = dig(er.json, 'balance');
        if (val !== undefined && val !== null) energy = asInt(val, 0);
      }
    } catch {
      /* ignore */
    }
  }

  try {
    if (streakBody && !streakStale) {
      const so = dig(streakBody, 'streak');
      if (so && typeof so === 'object' && so.days != null) streakDays = asInt(so.days, null);
    } else if (canRun(1)) {
      const sr2 = await get(base + '/streak');
      if (sr2.status >= 200 && sr2.status < 300) {
        const so = dig(sr2.json, 'streak');
        if (so && typeof so === 'object' && so.days != null) streakDays = asInt(so.days, null);
      }
    }
  } catch {
    /* ignore */
  }

  const remainingCredits = await fetchRemainingCredits(ed, headers, ctx);

  const tail = [];
  if (energy !== null) tail.push(`能量 ${energy}`);
  if (streakDays !== null) tail.push(`连登 ${streakDays} 天`);
  if (remainingCredits !== null) tail.push(`余额 ${remainingCredits}`);
  if (creditsGained) tail.push(`本次 +${fmtCredit(creditsGained)} 积分`);
  if (partial) tail.push('部分步骤因预算留待下轮');

  const head = parts.length
    ? parts.join('；')
    : failures
    ? '成长中心各步骤均失败'
    : '成长中心无可领取项';
  const report = tail.length ? `${head}（${tail.join('，')}）` : head;

  return {
    ok: hardFailures === 0,
    creditsGained,
    energy,
    streakDays,
    remainingCredits,
    pendingActivities,
    report,
    idle: successes === 0 && failures === 0 && !partial,
    partial,
    failures,
  };
}

/* ---- 每日基础签到（含 429 回查） ---- */

async function runCheckinOnly(ed, headers, { budget = null, fetchImpl } = {}) {
  const ctx = { budget, fetchImpl };
  const post = (path) => wbRequest(ed, path, { method: 'POST', headers, body: {}, ...ctx });

  const sr = await post('/v2/billing/meter/checkin-activity-status');
  if (sr.status === 401) return { state: 'token_dead', msg: '登录态被拒绝（HTTP 401）' };
  if (sr.status === 403) return { state: 'error', msg: '服务端拒绝访问签到状态（HTTP 403）' };
  if (!apiSuccess(sr.status, sr.json)) {
    return { state: 'error', msg: `查签到状态失败：${dig(sr.json, 'msg') || 'HTTP ' + sr.status}` };
  }

  const active = dig(sr.json, 'active');
  if (active === false) {
    const name = dig(sr.json, 'activity_name');
    return { state: 'inactive', msg: `签到活动未开启${name ? '（' + name + '）' : ''}` };
  }

  const checkedToday = dig(sr.json, 'today_checked_in') ?? dig(sr.json, 'checked_in_today');
  const extractMeta = (body) => ({
    streak: dig(body, 'streak_days') ?? null,
    total: dig(body, 'total_credits') ?? null,
  });

  if (checkedToday === true || checkedToday === 1) {
    const meta = extractMeta(sr.json);
    return { state: 'already', credit: 0, msg: '今日已签', ...meta };
  }

  const cr = await post('/v2/billing/meter/daily-checkin');
  if (cr.status === 401) return { state: 'token_dead', msg: '领取每日积分被拒绝（HTTP 401）' };
  if (cr.status === 403) return { state: 'error', msg: '领取每日积分被拒绝（HTTP 403）' };

  if (isAlreadyCheckedIn(cr.status, cr.json)) {
    const meta = extractMeta(sr.json);
    return { state: 'already', credit: 0, msg: '今日已签', ...meta };
  }

  // HTTP 429 code=10001 请求处理中 → 等待并回查
  if (isClaimInFlight(cr.status, cr.json)) {
    if (!budget || budget.canAfford(1)) {
      await sleep(CLAIM_IN_FLIGHT_WAIT_MS);
      const re = await post('/v2/billing/meter/checkin-activity-status');
      if (apiSuccess(re.status, re.json)) {
        const done = dig(re.json, 'today_checked_in') ?? dig(re.json, 'checked_in_today');
        const meta = extractMeta(re.json);
        if (done === true || done === 1) {
          return { state: 'already', credit: 0, msg: '今日已签（服务端已处理同一笔领取）', ...meta };
        }
        return { state: 'pending', credit: 0, msg: '服务端正在处理同一笔领取，留到下轮确认', ...meta };
      }
    }
    return { state: 'pending', credit: 0, msg: '领取处理中，留到下轮确认' };
  }

  const credit = dig(cr.json, 'credit');
  if (apiSuccess(cr.status, cr.json) && credit !== undefined) {
    let meta = extractMeta(sr.json);
    if (!budget || budget.canAfford(1)) {
      try {
        const fresh = await post('/v2/billing/meter/checkin-activity-status');
        if (apiSuccess(fresh.status, fresh.json)) meta = extractMeta(fresh.json);
      } catch {
        /* ignore */
      }
    }
    const cNum = asInt(credit, 100);
    return { state: 'checked', credit: cNum, msg: `+${cNum} 积分`, ...meta };
  }

  return {
    state: 'error',
    msg: `签到失败：${dig(cr.json, 'msg') || 'HTTP ' + cr.status}`,
  };
}

/* ---- 令牌保障（续期 + 补全 uid） ---- */

async function ensureTokenAndProfile(env, acct, ctx = {}) {
  const ed = editionOf(acct.edition);
  let at = '';

  if (acct.refreshToken) {
    const tokens = await refreshTokens(ed, acct.refreshToken, ctx);
    at = tokens.accessToken;
    acct.refreshToken = tokens.refreshToken;
    acct.accessToken = at;
    acct.tokenRefreshedAt = Date.now();
    if (tokens.uid && !acct.uid) acct.uid = tokens.uid;
    if (tokens.enterpriseId && !acct.enterpriseId) acct.enterpriseId = tokens.enterpriseId;
    await store.putAccount(env, acct, sealRecord);
  } else if (acct.accessToken) {
    at = acct.accessToken;
  } else {
    const e = new Error('账号缺少有效令牌，请删掉重新添加');
    e.fatal = true;
    throw e;
  }

  // 补全 uid（成长中心接口依赖 X-User-Id）
  if (!acct.uid) {
    const claims = jwtClaims(at);
    const jwtUid = String(claims.uid || claims.userId || claims.sub || '').trim();
    if (jwtUid) {
      acct.uid = jwtUid;
    } else if (!ctx.budget || ctx.budget.canAfford(1)) {
      const prof = await fetchProfile(ed, at, ctx);
      if (prof.uid) acct.uid = prof.uid;
      if (prof.enterpriseId) acct.enterpriseId = prof.enterpriseId;
      if (prof.nickname && /^账号-/.test(acct.label)) acct.label = prof.nickname.slice(0, 40);
    }
    if (acct.uid) await store.putAccount(env, acct, sealRecord);
  }
  return { ed, at, headers: buildHeaders(at, acct) };
}

/* ---- 单账号执行（支持 mode = 'signin' | 'growth' | 'all'） ---- */

async function runOne(env, acct, { mode = 'all', force = false, budget = null, fetchImpl } = {}) {
  const now = Date.now();
  const today = bjDate(now);
  const ed = editionOf(acct.edition);
  const baseOut = { id: acct.id, label: acct.label, edition: ed.key };
  const ctx = { budget, fetchImpl };

  const growthIntervalMs = Math.max(1, Number(env?.WB_GROWTH_INTERVAL_HOURS || 3)) * 3600e3;
  const needSignin =
    mode === 'signin' || mode === 'all' || (mode === 'growth' && acct.lastOkDate !== today);
  const wantGrowth = (mode === 'growth' || mode === 'all') && acct.growthEnabled !== false;
  const growthDue =
    force || !acct.lastGrowthRun || now - Number(acct.lastGrowthRun) >= growthIntervalMs || acct.lastGrowthPartial;

  if (mode === 'signin' && !force && acct.lastOkDate === today && acct.lastState !== 'error') {
    return { ...baseOut, state: 'skipped', msg: '今日已签', remainingCredits: acct.remainingCredits ?? null };
  }
  if (mode === 'growth' && !needSignin && (!wantGrowth || !growthDue)) {
    return { ...baseOut, state: 'skipped', msg: wantGrowth ? '近期已轮询成长中心' : '已关闭成长中心' };
  }

  // 预算准入判断：避免启动一个必然半途中断的账号
  const minBudget = wantGrowth && growthDue ? 8 : 3;
  if (budget && !budget.canAfford(minBudget)) {
    return { ...baseOut, state: 'deferred', msg: '子请求预算不足，留到下一轮继续' };
  }

  let auth;
  try {
    auth = await ensureTokenAndProfile(env, acct, ctx);
  } catch (e) {
    if (e instanceof BudgetExhaustedError) return { ...baseOut, state: 'deferred', msg: e.message };
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await store.putAccount(env, acct, sealRecord);
    return { ...baseOut, state: acct.lastState, msg: e.message };
  }

  let checkinRes = null;
  if (needSignin && (force || acct.lastOkDate !== today || acct.lastState === 'error')) {
    try {
      checkinRes = await runCheckinOnly(auth.ed, auth.headers, ctx);
    } catch (e) {
      if (e instanceof BudgetExhaustedError) return { ...baseOut, state: 'deferred', msg: e.message };
      checkinRes = { state: 'error', msg: `签到异常：${e.message}` };
    }
    acct.lastRun = now;
    if (checkinRes.streak != null) acct.streak = checkinRes.streak;
    if (checkinRes.total != null) acct.total = checkinRes.total;

    if (checkinRes.state === 'checked' || checkinRes.state === 'already' || checkinRes.state === 'inactive') {
      acct.lastState = checkinRes.state === 'inactive' ? 'idle' : checkinRes.state;
      acct.lastMsg = checkinRes.msg;
      acct.lastOkDate = today;
      if (checkinRes.state === 'checked') {
        acct.lastCredit = checkinRes.credit;
        acct.totalSigned = (acct.totalSigned ?? 0) + 1;
      }
    } else {
      acct.lastState = checkinRes.state;
      acct.lastMsg = checkinRes.msg;
    }

    // 仅签到模式也顺带刷一次真实余额（1 次请求，很值）
    if (mode === 'signin' && checkinRes.state !== 'token_dead') {
      const bal = await fetchRemainingCredits(auth.ed, auth.headers, ctx);
      if (bal !== null) acct.remainingCredits = bal;
    }
    await store.putAccount(env, acct, sealRecord);

    if (checkinRes.state === 'token_dead') {
      return { ...baseOut, state: 'token_dead', msg: checkinRes.msg };
    }
  }

  let growthRes = null;
  if (wantGrowth && growthDue) {
    try {
      growthRes = await runGrowth(auth.ed, auth.headers, { env, budget, fetchImpl });
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        growthRes = { ok: true, partial: true, idle: false, creditsGained: 0, report: '预算耗尽，部分成长任务留待下轮' };
      } else {
        growthRes = { ok: false, partial: false, idle: false, creditsGained: 0, report: `成长中心异常：${e.message}` };
      }
    }
    acct.lastRun = now;
    acct.lastGrowthRun = now;
    acct.lastGrowthMsg = growthRes.report;
    acct.lastGrowthPartial = !!growthRes.partial;
    if (growthRes.energy != null) acct.energy = growthRes.energy;
    if (growthRes.streakDays != null) acct.growthStreak = growthRes.streakDays;
    if (growthRes.remainingCredits != null) acct.remainingCredits = growthRes.remainingCredits;
    if (growthRes.creditsGained) {
      acct.lastGrowthCredits = growthRes.creditsGained;
      acct.totalGrowthCredits = (acct.totalGrowthCredits ?? 0) + growthRes.creditsGained;
    }
    if (growthRes.authError === 'token_dead') {
      acct.lastState = 'token_dead';
      acct.lastMsg = growthRes.report;
    }
    await store.putAccount(env, acct, sealRecord);
  }

  const checkinCredit = checkinRes?.state === 'checked' ? asInt(checkinRes.credit, 0) : 0;
  const growthCredit = asInt(growthRes?.creditsGained, 0);
  const totalGained = checkinCredit + growthCredit;

  let finalState = checkinRes?.state || (acct.lastOkDate === today ? 'already' : acct.lastState || 'idle');
  if (growthRes?.authError === 'token_dead') finalState = 'token_dead';
  else if (finalState !== 'error' && finalState !== 'token_dead' && totalGained > 0) finalState = 'checked';
  else if (growthRes && !growthRes.ok && finalState !== 'token_dead') finalState = 'error';
  else if (!checkinRes && growthRes?.idle) finalState = 'skipped';

  const msgParts = [];
  if (checkinRes?.msg) msgParts.push(checkinRes.msg);
  if (growthRes?.report) msgParts.push(growthRes.report);

  return {
    ...baseOut,
    state: finalState,
    msg: msgParts.join('；') || '今日已完成',
    streak: acct.streak ?? null,
    total: acct.total ?? null,
    remainingCredits: acct.remainingCredits ?? null,
    energy: acct.energy ?? null,
    growthCredits: growthCredit,
    creditsGained: totalGained,
    growthIdle: growthRes ? !!growthRes.idle : true,
    partial: !!growthRes?.partial,
  };
}

/* ---- 批量调度 & 路由 ---- */

async function runBatch(env, { mode = 'all', force = false, id = '', budget = null, fetchImpl } = {}) {
  const metas = await store.listMeta(env);
  const accounts = [];
  for (const m of metas) {
    if (id && m.id !== id) continue;
    const a = await store.getAccount(env, m.id, openRecord);
    if (a) accounts.push(a);
  }
  const timeField = mode === 'growth' ? 'lastGrowthRun' : 'lastRun';
  const ordered = sortForRotation(accounts, timeField);
  const results = [];
  for (const acct of ordered) {
    try {
      results.push(await runOne(env, acct, { mode, force, budget, fetchImpl }));
    } catch (e) {
      results.push({ id: acct.id, label: acct.label, edition: editionOf(acct.edition).key, state: 'error', msg: e.message });
    }
  }
  return {
    at: bjDateTime(),
    mode,
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => ['already', 'skipped'].includes(r.state)).length,
    deferred: results.filter((r) => r.state === 'deferred' || r.partial).length,
    failed: results.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
    results,
  };
}

async function persistAccount(env, { refreshToken, accessToken, uid, enterpriseId, label, edition, ctx = {} }) {
  const ed = editionOf(edition);
  const id = randomId(9);
  let name = String(label || '').trim().slice(0, 40);
  let resolvedUid = String(uid || '').trim();
  let resolvedEnt = String(enterpriseId || '').trim();

  if (accessToken && (!name || !resolvedUid)) {
    const prof = await fetchProfile(ed, accessToken, ctx);
    if (!name && prof.nickname) name = prof.nickname.slice(0, 40);
    if (!resolvedUid && prof.uid) resolvedUid = prof.uid;
    if (!resolvedEnt && prof.enterpriseId) resolvedEnt = prof.enterpriseId;
  }
  if (!name) name = `${ed.key === 'ai' ? 'WB-AI-' : '账号-'}${id.slice(0, 4)}`;

  const acct = {
    id,
    label: name,
    edition: ed.key,
    refreshToken: String(refreshToken || ''),
    accessToken: String(accessToken || ''),
    uid: resolvedUid,
    enterpriseId: resolvedEnt,
    growthEnabled: true,
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '尚未运行',
    verified: true,
    tokenRefreshedAt: Date.now(),
  };
  await store.putAccount(env, acct, sealRecord);
  const list = await store.listMeta(env);
  list.push({ id, label: acct.label, edition: ed.key, createdAt: acct.createdAt });
  await store.saveMeta(env, list);
  return acct;
}

async function handleRoute(subpath, request, env, { budget = null, fetchImpl } = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const ctx = { budget, fetchImpl };

  if (subpath === '/api/login/start' && method === 'POST') {
    const body = await readJsonBody(request);
    const ed = editionOf(body.edition);
    const { state, authUrl } = await requestLoginState(ed, ctx);
    await store.kv(env).put(
      `login:${state}`,
      JSON.stringify({ edition: ed.key, at: Date.now() }),
      { expirationTtl: 900 }
    );
    return jsonResponse({ ok: true, state, edition: ed.key, editionName: ed.name, authUrl });
  }

  if (subpath === '/api/login/poll' && method === 'GET') {
    const state = String(url.searchParams.get('state') ?? '').trim();
    if (!state) return jsonResponse({ error: '缺少 state' }, 400);
    const knownRaw = await store.kv(env).get(`login:${state}`);
    if (!knownRaw) return jsonResponse({ error: '登录会话已过期，请重新获取二维码' }, 400);
    let edition = 'cn';
    try {
      const parsed = JSON.parse(knownRaw);
      if (parsed?.edition) edition = parsed.edition;
    } catch {
      /* 兼容旧时间戳字符串 */
    }
    const ed = editionOf(edition);
    const r = await pollLoginToken(ed, state, ctx);
    if (r.pending) return jsonResponse({ status: 'pending' });
    const rt = String(r.tokens.refreshToken ?? '').trim();
    if (!rt) return jsonResponse({ error: '登录成功但服务端没返回 refreshToken' }, 502);

    const acct = await persistAccount(env, {
      refreshToken: rt,
      accessToken: r.tokens.accessToken,
      uid: r.tokens.uid || r.tokens.userId,
      enterpriseId: r.tokens.enterpriseId,
      edition: ed.key,
      ctx,
    });
    await store.kv(env).delete(`login:${state}`);
    return jsonResponse({ status: 'ok', id: acct.id, label: acct.label, edition: ed.key });
  }

  /** 手动导入（支持粘贴 refreshToken、accessToken 或桌面端 workbuddy-desktop.info 明文 JSON） */
  if (subpath === '/api/import' && method === 'POST') {
    const body = await readJsonBody(request);
    let refreshToken = String(body.refreshToken || '').trim();
    let accessToken = String(body.accessToken || '').trim();
    let uid = String(body.uid || '').trim();
    let enterpriseId = String(body.enterpriseId || '').trim();
    let edition = body.edition || 'cn';
    let label = String(body.label || '').trim();

    if (body.rawJson) {
      try {
        const parsed = typeof body.rawJson === 'string' ? JSON.parse(body.rawJson) : body.rawJson;
        const auth = parsed.auth || parsed;
        const acc = parsed.account || {};
        accessToken = accessToken || String(auth.accessToken || '').trim();
        refreshToken = refreshToken || String(auth.refreshToken || '').trim();
        uid = uid || String(acc.uid || auth.uid || '').trim();
        enterpriseId = enterpriseId || String(acc.enterpriseId || '').trim();
        if (String(auth.domain || auth.endpoint || '').includes('workbuddy.ai')) edition = 'ai';
        if (!label && acc.nickname) label = String(acc.nickname);
      } catch {
        return jsonResponse({ error: 'JSON 格式无法解析' }, 400);
      }
    }
    if (!refreshToken && !accessToken) {
      return jsonResponse({ error: '请至少提供 refreshToken 或 accessToken' }, 400);
    }
    const acct = await persistAccount(env, {
      refreshToken,
      accessToken,
      uid,
      enterpriseId,
      label,
      edition,
      ctx,
    });
    return jsonResponse({ ok: true, id: acct.id, label: acct.label, edition: acct.edition });
  }

  if (subpath === '/api/list' && method === 'GET') {
    const list = await store.listMeta(env);
    const out = [];
    const today = bjDate();
    for (const meta of list) {
      const a = await store.getAccount(env, meta.id, openRecord);
      if (!a) continue;
      const ed = editionOf(a.edition);
      out.push({
        id: a.id,
        label: a.label,
        edition: ed.key,
        editionName: ed.name,
        growthEnabled: a.growthEnabled !== false,
        lastState: a.lastState,
        lastMsg: a.lastMsg,
        lastRun: a.lastRun ? bjDateTime(a.lastRun) : null,
        lastOkDate: a.lastOkDate ?? null,
        streak: a.streak ?? a.growthStreak ?? null,
        total: a.total ?? null,
        remainingCredits: a.remainingCredits ?? null,
        energy: a.energy ?? null,
        lastGrowthRun: a.lastGrowthRun ? bjDateTime(a.lastGrowthRun) : null,
        lastGrowthMsg: a.lastGrowthMsg ?? null,
        lastGrowthPartial: !!a.lastGrowthPartial,
        totalGrowthCredits: a.totalGrowthCredits ?? 0,
        lastCredit: a.lastCredit ?? null,
        totalSigned: a.totalSigned ?? 0,
        signedToday: a.lastOkDate === today,
        today,
      });
    }
    return jsonResponse({ count: out.length, today, accounts: out });
  }

  if (subpath === '/api/toggle-growth' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id || '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    acct.growthEnabled = body.enabled !== undefined ? !!body.enabled : acct.growthEnabled === false;
    await store.putAccount(env, acct, sealRecord);
    return jsonResponse({ ok: true, id, growthEnabled: acct.growthEnabled });
  }

  if (subpath === '/api/remove' && method === 'POST') {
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
    const mode = String(url.searchParams.get('mode') || body.mode || 'all');
    const id = String(url.searchParams.get('id') || body.id || '').trim();
    return jsonResponse(await runBatch(env, { mode, force, id, budget, fetchImpl }));
  }

  return jsonResponse({ error: 'not found' }, 404);
}

  __exports.editionOf = editionOf;
  __exports.dig = dig;
  __exports.asInt = asInt;
  __exports.selectMakeupCandidates = selectMakeupCandidates;
  __exports.runGrowth = runGrowth;
  __exports.runCheckinOnly = runCheckinOnly;
  __exports.runOne = runOne;
  __exports.runBatch = runBatch;
  __exports.handleRoute = handleRoute;
  __exports.EDITIONS = EDITIONS;
};

// ---- src/platforms/qoder.js ----
__defs["src/platforms/qoder.js"] = (__exports, __req) => {
/**
 * 模块三：Qoder —— 支持国内版 (qoder.com.cn) 与 国际版 (qoder.com / openapi.qoder.sh)
 *
 * 融合特性：
 * - 来自 workbuddy-trae-checkin：PKCE 设备授权、refreshToken 自动轮换、KV 加密隔离、/api/inspect 诊断
 * - 来自 workbuddy-auto-signin (qoder_signin.py)：
 *   1. 支持国际版 (openapi.qoder.sh) 与国内版 (openapi.qoder.com.cn) 双区域
 *   2. 每日 10:00 (UTC+8) 活动窗口判断（10:00 前算前一窗口，不误判今日已领）
 *   3. 可选绑定本机 UMID 风控三件套 (Cosy-MachineToken/Code/Type) + 手动导入令牌兜底
 *   4. 更精准的活动优先级筛选与活动资格/窗口诊断文案
 */

const { 
  bjDateTime,
  jwtClaims,
  openRecord,
  randomHex,
  randomId,
  sealRecord,
  sha256b64url,
 } = __req("src/core/crypto.js");
const {  createAccountStore  } = __req("src/core/kv.js");
const {  BudgetExhaustedError, sortForRotation  } = __req("src/core/budget.js");
const {  jsonResponse, readJsonBody, trackedFetch  } = __req("src/core/http.js");
const REGIONS = {
  cn: {
    key: 'cn',
    name: '国内版',
    web: 'https://qoder.com.cn',
    api: 'https://openapi.qoder.com.cn',
    clientId: '',
    redirectUri: '',
    lang: 'zh-CN',
  },
  global: {
    key: 'global',
    name: '国际版',
    web: 'https://qoder.com',
    api: 'https://openapi.qoder.sh',
    clientId: '',
    redirectUri: '',
    lang: 'en-US',
  },
};

function regionOf(key) {
  return String(key || '').toLowerCase() === 'global' ? REGIONS.global : REGIONS.cn;
}

const EP = {
  devicePage: '/device/selectAccounts',
  poll: '/api/v1/deviceToken/poll',
  refresh: '/api/v1/deviceToken/refresh',
  campaigns: '/sash/api/v1/me/campaigns',
};

const CLIENT_TYPE = '10';
const CLIENT_VERSION = '0.4.8';
const MACHINE_OS = 'x86_64_win32';
const MACHINE_HOSTNAME = 'DESKTOP';
const UA = 'Qoder';
const LOGIN_TTL = 900;
const COOLDOWN_MIN = 30;

const HKDF_INFO = 'qoder-signin/v1/account';
const store = createAccountStore('qoder:', HKDF_INFO);
const loginKey = (nonce) => `login:${nonce}`;

/**
 * Qoder 每日 100 Credits 活动在每天 10:00 (UTC+8) 刷新。
 * 返回当前所处的“活动日”标识（YYYY-MM-DD）：北京时间 10:00 前归属前一天。
 */
function qoderWindowDay(ms = Date.now()) {
  const bjShifted = ms + 8 * 3600e3 - 10 * 3600e3;
  return new Date(bjShifted).toISOString().slice(0, 10);
}

async function qoderFetch(region, path, { method = 'GET', headers = {}, body, timeout = 20000, budget, fetchImpl } = {}) {
  return trackedFetch(region.api + path, {
    method,
    headers: {
      accept: 'application/json',
      'accept-language': region.lang,
      'user-agent': UA,
      ...headers,
    },
    body,
    timeout,
    budget,
    fetchImpl,
  });
}

function authHeaders(at, region, extra) {
  const h = {
    authorization: 'Bearer ' + at,
    'cosy-clienttype': CLIENT_TYPE,
    'user-agent': UA,
    accept: 'application/json',
    'accept-language': region.lang,
  };
  return extra ? Object.assign(h, extra) : h;
}

function riskHeaders(acct, overrides) {
  const h = {
    'cosy-version': (overrides && overrides.version) || acct?.clientVersion || CLIENT_VERSION,
    'cosy-machineos': MACHINE_OS,
    'cosy-machinehostname': MACHINE_HOSTNAME,
  };
  const mid = String(acct?.machineId || '').trim();
  if (mid) h['cosy-machineid'] = mid;
  // 若用户可选绑定了本机 UMID 三件套，必须三者齐全才附带
  const mt = String(acct?.machineToken || '').trim();
  const mc = String(acct?.machineCode || '').trim();
  const mtype = String(acct?.machineType || '').trim();
  if (mt && mc && mtype) {
    h['cosy-machinetoken'] = mt;
    h['cosy-machinecode'] = mc;
    h['cosy-machinetype'] = mtype;
  }
  return h;
}

async function persistAccount(env, { accessToken, refreshToken, userId, email, machineId, region, label, via, umid }) {
  const id = randomId(9);
  const reg = regionOf(region);
  const claims = jwtClaims(accessToken);
  const fallback =
    (reg.key === 'global' ? 'Qoder-Intl-' : 'Qoder-') + (userId ? String(userId).slice(-4) : id.slice(0, 4));
  const name =
    String(label || claims.nickname || claims.name || claims.email || email || '').trim().slice(0, 40) || fallback;

  const acct = {
    id,
    label: name,
    region: reg.key,
    accessToken: String(accessToken || ''),
    refreshToken: String(refreshToken || ''),
    userId: String(userId || claims.sub || ''),
    machineId: String(machineId || crypto.randomUUID()),
    machineToken: String(umid?.machineToken || ''),
    machineCode: String(umid?.machineCode || ''),
    machineType: String(umid?.machineType || ''),
    createdAt: Date.now(),
    lastState: 'new',
    lastMsg: '授权完成，尚未运行',
    totalCredit: 0,
    totalSigned: 0,
    cooldownUntil: 0,
    via: String(via || 'device'),
  };
  await store.putAccount(env, acct, sealRecord);
  const list = await store.listMeta(env);
  list.push({ id, label: acct.label, region: reg.key, createdAt: acct.createdAt });
  await store.saveMeta(env, list);
  return acct;
}

async function refreshAccount(acct, ctx = {}) {
  const rt = String(acct.refreshToken || '').trim();
  if (!rt) {
    if (acct.accessToken) return acct.accessToken;
    const e = new Error('账号缺少 refreshToken，无法续期，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  const region = regionOf(acct.region);
  const r = await qoderFetch(region, EP.refresh, {
    method: 'POST',
    headers: { 'user-agent': 'qoder-local-proxy', 'content-type': 'application/json' },
    body: { refresh_token: rt },
    ...ctx,
  });
  if (r.status === 401 || r.status === 403) {
    const e = new Error('refreshToken 已失效，请删掉后重新添加');
    e.fatal = true;
    throw e;
  }
  if (r.status >= 400) throw new Error(`令牌续期失败（HTTP ${r.status}）`);
  const d = r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json;
  const token = String(d?.device_token || d?.deviceToken || d?.token || d?.access_token || '').trim();
  if (!token) throw new Error('续期响应里没有新的 access token');
  acct.accessToken = token;
  const nr = String(d?.refresh_token || d?.refreshToken || '').trim();
  if (nr) acct.refreshToken = nr;
  acct.tokenRefreshedAt = Date.now();
  return token;
}

async function fetchCampaigns(at, acct, { risk = true, force = true, version, budget, fetchImpl } = {}) {
  const region = regionOf(acct.region);
  const url = EP.campaigns + (force ? '?forceRefresh=true' : '');
  const extra = risk ? riskHeaders(acct, { version }) : null;
  return qoderFetch(region, url, { headers: authHeaders(at, region, extra), budget, fetchImpl });
}

async function claimCampaign(at, campaignId, acct, { budget, fetchImpl } = {}) {
  const region = regionOf(acct.region);
  const headers = Object.assign(
    { 'content-type': 'application/json', origin: region.api },
    riskHeaders(acct)
  );
  return qoderFetch(region, EP.campaigns + '/' + encodeURIComponent(campaignId) + '/claim', {
    method: 'POST',
    headers: authHeaders(at, region, headers),
    body: {},
    budget,
    fetchImpl,
  });
}

/* ---- 活动识别与筛选 ---- */

function campaignRows(payload) {
  const rows = payload?.campaigns ?? payload?.data?.campaigns;
  return Array.isArray(rows) ? rows : [];
}

const isClaimable = (s) => /^(CLAIMABLE|UNCLAIMED|UN_CLAIMED|AVAILABLE|PENDING_CLAIM)$/i.test(String(s || ''));
const isClaimedStatus = (s) => /^(CLAIMED|ALREADY_CLAIMED|RECEIVED|GRANTED|DONE)$/i.test(String(s || ''));
const ACTION_PRIORITY = ['CLAIM_BENEFIT', 'DAILY_CHECKIN', 'SIGN_IN', 'VIEW_DETAILS'];

function actionRank(t) {
  const i = ACTION_PRIORITY.indexOf(String(t || ''));
  return i < 0 ? ACTION_PRIORITY.length : i;
}

function rowAmount(row) {
  return Number(row?.benefit?.amount ?? row?.reward?.amount ?? row?.credits ?? row?.creditAmount ?? 0) || 0;
}

function describeRow(row) {
  const type = String(row?.actionType ?? '空');
  const st = String(row?.claimStatus ?? '空');
  const title = String(row?.title || row?.name || row?.campaignName || row?.displayName || '').trim();
  const amt = rowAmount(row);
  return type + ' / ' + st + (title ? '「' + title.slice(0, 14) + '」' : '') + (amt ? ' +' + amt : '');
}

function digestCampaigns(payload) {
  const rows = campaignRows(payload);
  if (!rows.length) return '返回 0 条活动（可能未到 10:00 刷新窗口或账号不符合订阅/试用资格）';
  const head = rows.slice(0, 3).map(describeRow).join('；');
  return `返回 ${rows.length} 条：${head}${rows.length > 3 ? ` 等 ${rows.length} 条` : ''}`;
}

function pickCampaigns(payload) {
  const rows = campaignRows(payload);
  const claimable = [];
  const claimed = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const id = r.campaignId ?? r.id ?? r.campaignKey;
    if (!id) continue;
    if (isClaimable(r.claimStatus)) {
      claimable.push(r);
    } else if (isClaimedStatus(r.claimStatus)) {
      claimed.push(r);
    }
  }
  claimable.sort((a, b) => actionRank(a.actionType) - actionRank(b.actionType));
  return { claimable, claimed, total: rows.length };
}

/* ---- 单账号签到 ---- */

async function signinOne(env, acct, { force = false, budget = null, fetchImpl } = {}) {
  const now = Date.now();
  const winDay = qoderWindowDay(now);
  const base = { id: acct.id, label: acct.label, region: regionOf(acct.region).key };
  const ctx = { budget, fetchImpl };

  if (!force && Number(acct.cooldownUntil || 0) > now) {
    const left = Math.ceil((acct.cooldownUntil - now) / 60000);
    return { ...base, state: 'cooldown', msg: `限流冷却中，约 ${left} 分钟` };
  }

  if (!force && acct.lastOkDate === winDay) {
    return { ...base, state: 'skipped', msg: '本窗口已完成' };
  }

  if (budget && !budget.canAfford(3)) {
    return { ...base, state: 'deferred', msg: '子请求预算不足，留到下一轮继续' };
  }

  let token = String(acct.accessToken || '').trim();
  const refreshIfNeeded = async () => {
    const t = await refreshAccount(acct, ctx);
    await store.putAccount(env, acct, sealRecord);
    return t;
  };

  if (!token) {
    try {
      token = await refreshIfNeeded();
    } catch (e) {
      if (e instanceof BudgetExhaustedError) return { ...base, state: 'deferred', msg: e.message };
      acct.lastState = e.fatal ? 'token_dead' : 'error';
      acct.lastMsg = e.message;
      acct.lastRun = now;
      await store.putAccount(env, acct, sealRecord);
      return { ...base, state: acct.lastState, msg: e.message };
    }
  }

  let listRes;
  try {
    listRes = await fetchCampaigns(token, acct, ctx);
    if (listRes.status === 401 && acct.refreshToken) {
      token = await refreshIfNeeded();
      listRes = await fetchCampaigns(token, acct, ctx);
    }
  } catch (e) {
    if (e instanceof BudgetExhaustedError) return { ...base, state: 'deferred', msg: e.message };
    acct.lastState = e.fatal ? 'token_dead' : 'error';
    acct.lastMsg = e.message;
    acct.lastRun = now;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: acct.lastState, msg: e.message };
  }

  acct.lastRun = now;

  if (listRes.status === 401) {
    acct.lastState = 'token_dead';
    acct.lastMsg = '登录态失效（HTTP 401），请重新添加账号';
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'token_dead', msg: acct.lastMsg };
  }
  if (listRes.status === 403) {
    acct.lastState = 'error';
    acct.lastMsg = '服务端拒绝（HTTP 403），请核对订阅/试用期活动资格';
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }
  if (listRes.status === 429) {
    acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
    acct.lastState = 'rate';
    acct.lastMsg = `触发限流（HTTP 429），冷却 ${COOLDOWN_MIN} 分钟`;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'rate', msg: acct.lastMsg };
  }
  if (listRes.status >= 400) {
    acct.lastState = 'error';
    acct.lastMsg = `查询活动失败（HTTP ${listRes.status}）`;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'error', msg: acct.lastMsg };
  }

  const picked = pickCampaigns(listRes.json);
  const digest = digestCampaigns(listRes.json);

  if (picked.claimable.length === 0) {
    if (picked.claimed.length > 0) {
      const amt = picked.claimed.reduce((s, r) => s + rowAmount(r), 0);
      acct.lastState = 'already';
      acct.lastMsg = amt ? `本周期已领取 ${amt} Credits` : '本周期已领取';
      acct.lastOkDate = winDay;
      acct.cooldownUntil = 0;
      await store.putAccount(env, acct, sealRecord);
      return { ...base, state: 'already', msg: acct.lastMsg, lastCredit: amt || null };
    }
    acct.lastState = 'idle';
    acct.lastMsg = digest;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'idle', msg: digest };
  }

  let totalGained = 0;
  const claimedNames = [];
  const errors = [];

  for (const row of picked.claimable) {
    if (budget && !budget.canAfford(1)) {
      errors.push('子请求预算不足，其余活动下轮继续');
      break;
    }
    const cid = row.campaignId ?? row.id ?? row.campaignKey;
    try {
      const cr = await claimCampaign(token, cid, acct, ctx);
      if (cr.status === 429) {
        acct.cooldownUntil = now + COOLDOWN_MIN * 60000;
        acct.lastState = 'rate';
        acct.lastMsg = `领取触发限流，冷却 ${COOLDOWN_MIN} 分钟`;
        await store.putAccount(env, acct, sealRecord);
        return { ...base, state: 'rate', msg: acct.lastMsg };
      }
      if (cr.status >= 200 && cr.status < 300) {
        const d = cr.json?.data || cr.json || {};
        const amt = Number(d?.benefit?.amount ?? d?.reward?.amount ?? d?.credits ?? rowAmount(row)) || 0;
        totalGained += amt;
        claimedNames.push(row.campaignKey || row.title || String(cid));
      } else {
        const msg = cr.json?.errorMessage || cr.json?.msg || cr.json?.message || `HTTP ${cr.status}`;
        errors.push(`${row.campaignKey || cid}: ${msg}`);
      }
    } catch (e) {
      if (e instanceof BudgetExhaustedError) {
        errors.push(e.message);
        break;
      }
      errors.push(`${row.campaignKey || cid}: ${e.message}`);
    }
  }

  if (claimedNames.length > 0) {
    acct.lastState = 'checked';
    acct.lastMsg =
      (totalGained ? `领取成功 +${totalGained} Credits` : `已领取 ${claimedNames.length} 项活动`) +
      (errors.length ? `（部分失败：${errors[0]}）` : '');
    acct.lastOkDate = winDay;
    acct.lastCredit = totalGained || null;
    acct.totalCredit = (acct.totalCredit ?? 0) + totalGained;
    acct.totalSigned = (acct.totalSigned ?? 0) + 1;
    acct.cooldownUntil = 0;
    await store.putAccount(env, acct, sealRecord);
    return { ...base, state: 'checked', msg: acct.lastMsg, lastCredit: totalGained || null };
  }

  acct.lastState = 'error';
  acct.lastMsg = errors.join('；') || '领取失败';
  await store.putAccount(env, acct, sealRecord);
  return { ...base, state: 'error', msg: acct.lastMsg };
}

/* ---- 批量运行 & 路由 ---- */

async function runBatch(env, { force = false, id = '', budget = null, fetchImpl } = {}) {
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
      results.push({ id: acct.id, label: acct.label, region: regionOf(acct.region).key, state: 'error', msg: e.message });
    }
  }
  return {
    at: bjDateTime(),
    count: results.length,
    accounts: results.length,
    checked: results.filter((r) => r.state === 'checked').length,
    already: results.filter((r) => ['already', 'skipped'].includes(r.state)).length,
    deferred: results.filter((r) => r.state === 'deferred').length,
    failed: results.filter((r) => ['error', 'token_dead'].includes(r.state)).length,
    results,
  };
}

async function handleRoute(subpath, request, env, { budget = null, fetchImpl } = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (subpath === '/api/login/start' && method === 'POST') {
    const body = await readJsonBody(request);
    const region = regionOf(body.region);
    const verifier = randomId(32);
    const challenge = await sha256b64url(verifier);
    const nonce = randomHex(16);
    const machineId = crypto.randomUUID();
    const pairs = [
      ['challenge', challenge],
      ['challenge_method', 'S256'],
    ];
    if (region.clientId) pairs.push(['client_id', region.clientId]);
    pairs.push(['machine_id', machineId], ['nonce', nonce]);
    if (region.redirectUri) pairs.push(['redirect_uri', region.redirectUri]);
    const authUrl =
      region.web + EP.devicePage + '?' + pairs.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

    await store.kv(env).put(
      loginKey(nonce),
      await sealRecord(env, { verifier, machineId, region: region.key, at: Date.now() }, HKDF_INFO),
      { expirationTtl: LOGIN_TTL }
    );
    return jsonResponse({ ok: true, nonce, region: region.key, regionName: region.name, authUrl });
  }

  if (subpath === '/api/login/poll' && method === 'GET') {
    const nonce = String(url.searchParams.get('nonce') ?? '').trim();
    if (!nonce) return jsonResponse({ error: '缺少 nonce' }, 400);
    const raw = await store.kv(env).get(loginKey(nonce));
    if (!raw) return jsonResponse({ error: '授权会话已过期，请重新点「添加账号」' }, 400);
    let sess;
    try {
      sess = await openRecord(env, raw, HKDF_INFO);
    } catch {
      return jsonResponse({ error: '授权会话损坏，请重新添加' }, 400);
    }
    const region = regionOf(sess.region);
    const q =
      '?nonce=' +
      encodeURIComponent(nonce) +
      '&verifier=' +
      encodeURIComponent(sess.verifier) +
      '&challenge_method=S256';
    const r = await qoderFetch(region, EP.poll + q, {
      headers: { 'Cosy-Version': '1.0.1', 'Cosy-ClientType': '5', 'user-agent': 'qoder-local-proxy' },
      budget,
      fetchImpl,
    });
    if (r.status === 202 || r.status === 404) return jsonResponse({ status: 'pending' });
    if (r.status >= 400) {
      const msg = r.json?.errorMessage || r.json?.message || r.json?.msg || '';
      return jsonResponse({ error: `授权轮询失败（HTTP ${r.status}）${msg}` }, 502);
    }
    const data = r.json && typeof r.json.data === 'object' && r.json.data ? r.json.data : r.json;
    const token = String(data?.token || data?.access_token || data?.device_token || '').trim();
    if (!token) {
      const code = r.json?.code;
      if (code != null && code !== 0 && code !== '0') {
        const msg = r.json?.errorMessage || r.json?.msg || r.json?.message || '';
        return jsonResponse({ error: `授权失败（code=${code}）${msg}` }, 502);
      }
      return jsonResponse({ status: 'pending' });
    }
    const acct = await persistAccount(env, {
      accessToken: token,
      refreshToken: String(data?.refresh_token || data?.refreshToken || '').trim(),
      userId: String(data?.user_id || data?.userId || '').trim(),
      email: String(data?.email || data?.user_email || '').trim(),
      machineId: sess.machineId,
      region: region.key,
    });
    await store.kv(env).delete(loginKey(nonce));
    return jsonResponse({ status: 'ok', id: acct.id, label: acct.label, region: region.key });
  }

  /** 手动导入（支持粘贴 token/refreshToken，也支持附带本机 UMID 三件套） */
  if (subpath === '/api/import' && method === 'POST') {
    const body = await readJsonBody(request);
    const accessToken = String(body.accessToken || body.token || '').trim();
    const refreshToken = String(body.refreshToken || body.refresh_token || '').trim();
    if (!accessToken && !refreshToken) {
      return jsonResponse({ error: '至少提供 accessToken 或 refreshToken' }, 400);
    }
    const acct = await persistAccount(env, {
      accessToken,
      refreshToken,
      label: body.label,
      region: body.region,
      machineId: body.machineId,
      via: 'import',
      umid: {
        machineToken: body.machineToken,
        machineCode: body.machineCode,
        machineType: body.machineType,
      },
    });
    return jsonResponse({ ok: true, id: acct.id, label: acct.label, region: acct.region });
  }

  /** 为已有账号绑定/清除本机 UMID 三件套 */
  if (subpath === '/api/umid' && method === 'POST') {
    const body = await readJsonBody(request);
    const id = String(body.id || '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    acct.machineToken = String(body.machineToken || '').trim();
    acct.machineCode = String(body.machineCode || '').trim();
    acct.machineType = String(body.machineType || '').trim();
    if (body.machineId) acct.machineId = String(body.machineId).trim();
    await store.putAccount(env, acct, sealRecord);
    return jsonResponse({
      ok: true,
      id,
      umidBound: !!(acct.machineToken && acct.machineCode && acct.machineType),
    });
  }

  if (subpath === '/api/list' && method === 'GET') {
    const list = await store.listMeta(env);
    const out = [];
    const now = Date.now();
    const winDay = qoderWindowDay(now);
    for (const meta of list) {
      const a = await store.getAccount(env, meta.id, openRecord);
      if (!a) continue;
      const reg = regionOf(a.region);
      out.push({
        id: a.id,
        label: a.label,
        region: reg.key,
        regionName: reg.name,
        lastState: a.lastState,
        lastMsg: a.lastMsg,
        lastRun: a.lastRun ? bjDateTime(a.lastRun) : null,
        lastOkDate: a.lastOkDate ?? null,
        lastCredit: a.lastCredit ?? null,
        totalCredit: a.totalCredit ?? 0,
        totalSigned: a.totalSigned ?? 0,
        cooldownUntil: Number(a.cooldownUntil || 0) > now ? a.cooldownUntil : 0,
        umidBound: !!(a.machineToken && a.machineCode && a.machineType),
        windowDay: winDay,
        signedToday: a.lastOkDate === winDay,
      });
    }
    return jsonResponse({ count: out.length, windowDay: winDay, accounts: out });
  }

  if (subpath === '/api/inspect' && method === 'GET') {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!id) return jsonResponse({ error: '缺少 id' }, 400);
    const acct = await store.getAccount(env, id, openRecord);
    if (!acct) return jsonResponse({ error: '账号不存在' }, 404);
    let token = String(acct.accessToken || '').trim();
    if (!token && acct.refreshToken) token = await refreshAccount(acct, { budget, fetchImpl });
    const r = await fetchCampaigns(token, acct, { budget, fetchImpl });
    const rows = campaignRows(r.json);
    return jsonResponse({
      id: acct.id,
      label: acct.label,
      region: regionOf(acct.region).key,
      status: r.status,
      count: rows.length,
      summary: rows.map(describeRow),
      campaigns: rows,
    });
  }

  if (subpath === '/api/remove' && method === 'POST') {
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

  __exports.regionOf = regionOf;
  __exports.qoderWindowDay = qoderWindowDay;
  __exports.campaignRows = campaignRows;
  __exports.describeRow = describeRow;
  __exports.digestCampaigns = digestCampaigns;
  __exports.pickCampaigns = pickCampaigns;
  __exports.signinOne = signinOne;
  __exports.runBatch = runBatch;
  __exports.handleRoute = handleRoute;
  __exports.REGIONS = REGIONS;
};

// ---- src/notify/index.js ----
__defs["src/notify/index.js"] = (__exports, __req) => {
/**
 * 三渠道通知模块：Telegram + QQ 官方机器人 + Server酱（Turbo / Server酱³）
 *
 * - 配置加密保存在 KV（notify:config，兼容原版 HKDF info notify/v1/config）
 * - 支持轮询空跑静默（quietIdle）：每 2 小时轮询若全部账号无新动态且无失败，静默跳过避免刷屏
 * - 所有推送请求计入 SubrequestBudget（使用 forNotify 预留配额）
 */

const {  openRecord, sealRecord  } = __req("src/core/crypto.js");
const {  kvNamespace  } = __req("src/core/kv.js");
const {  trackedFetch  } = __req("src/core/http.js");
const NOTIFY_KEY = 'config';
const HKDF_INFO = 'notify/v1/config';
const NOTIFY_TIMEOUT = 10000;

function envDefaults(env) {
  const s = (k) => String(env?.[k] || '').trim();
  const cfg = { quietIdle: true };
  if (s('TG_BOT_TOKEN') || s('TG_CHAT_ID')) {
    cfg.telegram = { enabled: true, token: s('TG_BOT_TOKEN'), chatId: s('TG_CHAT_ID') };
  }
  if (s('QQ_APP_ID') || s('QQ_OPENID')) {
    cfg.qq = {
      enabled: true,
      appId: s('QQ_APP_ID'),
      secret: s('QQ_APP_SECRET'),
      openid: s('QQ_OPENID'),
      sandbox: /^(1|true|yes)$/i.test(s('QQ_SANDBOX')),
    };
  }
  const scKey = s('SERVERCHAN_SENDKEY') || s('WORKBUDDY_SERVERCHAN_SENDKEY');
  if (scKey) {
    cfg.serverchan = { enabled: true, sendKey: scKey };
  }
  return cfg;
}

async function loadNotifyConfig(env) {
  try {
    const raw = await kvNamespace(env, 'notify:').get(NOTIFY_KEY);
    if (raw) return await openRecord(env, raw, HKDF_INFO);
  } catch {
    /* 解不开按未配置处理 */
  }
  return envDefaults(env);
}

async function saveNotifyConfig(env, cfg) {
  await kvNamespace(env, 'notify:').put(NOTIFY_KEY, await sealRecord(env, cfg, HKDF_INFO));
}

async function notifyChannels(env) {
  const cfg = await loadNotifyConfig(env);
  const ch = {};
  const str = (v) => String(v || '').trim();

  const t = cfg.telegram || {};
  if (t.enabled !== false && str(t.token) && str(t.chatId)) {
    ch.telegram = { token: str(t.token), chatId: str(t.chatId) };
  }

  const q = cfg.qq || {};
  if (q.enabled !== false && str(q.appId) && str(q.secret) && str(q.openid)) {
    ch.qq = {
      appId: str(q.appId),
      secret: str(q.secret),
      openid: str(q.openid),
      sandbox: !!q.sandbox,
    };
  }

  const sc = cfg.serverchan || {};
  if (sc.enabled !== false && str(sc.sendKey)) {
    ch.serverchan = { sendKey: str(sc.sendKey) };
  }

  return { channels: ch, quietIdle: cfg.quietIdle !== false };
}

async function notifyConfigForUi(env) {
  const cfg = await loadNotifyConfig(env);
  const t = cfg.telegram || {};
  const q = cfg.qq || {};
  const sc = cfg.serverchan || {};
  return {
    quietIdle: cfg.quietIdle !== false,
    telegram: {
      enabled: t.enabled !== false,
      token: t.token || '',
      chatId: t.chatId || '',
      tokenSet: !!t.token,
    },
    qq: {
      enabled: q.enabled !== false,
      appId: q.appId || '',
      secret: q.secret || '',
      secretSet: !!q.secret,
      openid: q.openid || '',
      sandbox: !!q.sandbox,
    },
    serverchan: {
      enabled: sc.enabled !== false,
      sendKey: sc.sendKey || '',
      keySet: !!sc.sendKey,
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

/* ---- QQ 官方机器人 ---- */

let qqTokenCache = null;

async function qqAccessToken(cfg, ctx) {
  if (qqTokenCache && qqTokenCache.appId === cfg.appId && qqTokenCache.exp > Date.now()) {
    return qqTokenCache.token;
  }
  const r = await trackedFetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: { appId: cfg.appId, clientSecret: cfg.secret },
    timeout: NOTIFY_TIMEOUT,
    forNotify: true,
    ...ctx,
  });
  const token = r.json?.access_token || r.json?.accessToken;
  if (r.status >= 400 || !token) {
    throw new Error(`QQ 换 access_token 失败 HTTP ${r.status}：${r.text.slice(0, 140)}`);
  }
  const ttl = Number(r.json?.expires_in || r.json?.expiresIn || 7200);
  qqTokenCache = { appId: cfg.appId, token, exp: Date.now() + Math.max(60, ttl - 120) * 1000 };
  return token;
}

async function sendQQ(cfg, text, ctx) {
  const token = await qqAccessToken(cfg, ctx);
  const base = cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
  const r = await trackedFetch(`${base}/v2/users/${encodeURIComponent(cfg.openid)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'QQBot ' + token },
    body: { content: text, msg_type: 0 },
    timeout: NOTIFY_TIMEOUT,
    forNotify: true,
    ...ctx,
  });
  if (r.status >= 400) {
    throw new Error(`QQ 发送失败 HTTP ${r.status}：${r.json?.message || r.text.slice(0, 140)}`);
  }
}

/* ---- Server酱（Turbo SCT... & Server酱³ sctp<uid>t...） ---- */

function resolveServerChanUrl(sendKey) {
  const key = String(sendKey || '').trim();
  if (!key || key.length > 512 || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new Error('Server酱 SendKey 格式无效，请检查配置');
  }
  const encoded = encodeURIComponent(key);
  if (key.startsWith('sctp')) {
    const m = /^sctp([0-9]{1,63})t.+/.exec(key);
    if (!m) throw new Error('Server酱³ SendKey 格式无效（应形如 sctp<数字>t...）');
    return `https://${m[1]}.push.ft07.com/send/${encoded}.send`;
  }
  if (key.startsWith('SCT') && key.length > 3) {
    return `https://sctapi.ftqq.com/${encoded}.send`;
  }
  throw new Error('Server酱 SendKey 应以 SCT（Turbo）或 sctp（Server酱³）开头');
}

async function sendServerChan(cfg, title, text, ctx) {
  const url = resolveServerChanUrl(cfg.sendKey);
  // 错误信息严禁拼入 SendKey
  let r;
  try {
    r = await trackedFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=utf-8', accept: 'application/json' },
      body: { title, desp: text },
      timeout: NOTIFY_TIMEOUT,
      forNotify: true,
      ...ctx,
    });
  } catch (e) {
    throw new Error('Server酱推送网络异常（请检查网络或配额）');
  }
  const code = r.json?.code;
  if (r.status < 200 || r.status >= 300 || typeof code !== 'number' || code !== 0) {
    throw new Error(`Server酱推送失败（HTTP ${r.status}，请检查额度与 SendKey）`);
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
function isQuietRun(result) {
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

function formatReport(result) {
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

async function notifyRun(env, result, { forceSend = false, budget = null, fetchImpl } = {}) {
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
  if (ch.qq) {
    jobs.push(sendQQ(ch.qq, text, ctx).then(() => null, (e) => 'QQ：' + (e.message || e)));
  }
  if (ch.serverchan) {
    jobs.push(sendServerChan(ch.serverchan, title, text, ctx).then(() => null, (e) => 'Server酱：' + (e.message || e)));
  }

  const errors = (await Promise.all(jobs)).filter(Boolean);
  return errors.length ? { errors, channels: names } : { ok: true, channels: names };
}

  __exports.loadNotifyConfig = loadNotifyConfig;
  __exports.saveNotifyConfig = saveNotifyConfig;
  __exports.notifyChannels = notifyChannels;
  __exports.notifyConfigForUi = notifyConfigForUi;
  __exports.resolveServerChanUrl = resolveServerChanUrl;
  __exports.sendServerChan = sendServerChan;
  __exports.isQuietRun = isQuietRun;
  __exports.formatReport = formatReport;
  __exports.notifyRun = notifyRun;
};

// ---- src/notify/qq-helper.js ----
__defs["src/notify/qq-helper.js"] = (__exports, __req) => {
/**
 * 本机抓 QQ 官方机器人 user_openid 的辅助脚本（由 /qq/openid-helper.mjs 下发）
 */
const QQ_OPENID_HELPER = `#!/usr/bin/env node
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

  __exports.QQ_OPENID_HELPER = QQ_OPENID_HELPER;
};

// ---- src/ui/page.js ----
__defs["src/ui/page.js"] = (__exports, __req) => {
/**
 * Web 控制台页面（自包含 HTML + CSS + Vanilla JS，零外部 CDN 依赖）
 *
 * 免费版防超限关键设计：
 * - 点击「全部签到」或「单平台全部运行」时，由浏览器按账号逐个调用单账号执行 API
 *   （每次请求独享 Cloudflare Workers 50 次 subrequest 配额），实时展示进度，
 *   绑定几十个账号也能稳定跑完，跑完后统一触发一次汇总通知。
 */

const BUILD = '2026-12-18';

const PAGE = `<!DOCTYPE html>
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

  __exports.BUILD = BUILD;
  __exports.PAGE = PAGE;
};

// ---- src/index.js ----
__defs["src/index.js"] = (__exports, __req) => {
/**
 * AI IDE 云端多账号自动签到 · Cloudflare Worker 入口
 *
 * 融合：
 * - workbuddy-trae-checkin（Cloudflare Workers 云端底座 + Trae / WorkBuddy / Qoder）
 * - workbuddy-auto-signin（WorkBuddy 成长中心全套 + AI 国际版 + Qoder 国际版 + Server酱）
 * - 针对 Cloudflare Workers 免费版 50 次 subrequest 限制设计的预算控制与分批轮转调度
 */

const {  bjDateTime  } = __req("src/core/crypto.js");
const {  SubrequestBudget  } = __req("src/core/budget.js");
const { 
  htmlResponse,
  jsonResponse,
  readJsonBody,
  requireAdmin,
  requireCron,
 } = __req("src/core/http.js");
const Trae = __req("src/platforms/trae.js");
const WorkBuddy = __req("src/platforms/workbuddy.js");
const Qoder = __req("src/platforms/qoder.js");
const { 
  loadNotifyConfig,
  notifyChannels,
  notifyConfigForUi,
  notifyRun,
  saveNotifyConfig,
 } = __req("src/notify/index.js");
const {  QQ_OPENID_HELPER  } = __req("src/notify/qq-helper.js");
const {  PAGE  } = __req("src/ui/page.js");
/**
 * 免费版多账号智能批处理调度：
 * - mode = 'signin' ：三平台仅基础签到（快速、每号 3~4 次 fetch，优先保证所有账号当天不断签）
 * - mode = 'growth' ：先补跑未签账号，剩余预算全部用于 WorkBuddy 成长中心公平轮转
 * - mode = 'auto'   ：先跑三平台基础签到，若剩余子请求预算 >= 12 次再顺带轮转 WorkBuddy 成长中心
 */
async function runScheduled(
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

async function handleFetch(request, env, ctx, { fetchImpl = globalThis.fetch } = {}) {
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

const __default_export__ = {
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

  __exports.runScheduled = runScheduled;
  __exports.handleFetch = handleFetch;
  __exports.default = __default_export__;
};

const __entry = __req("src/index.js");
export default __entry.default;
export const handleFetch = __entry.handleFetch;
export const runScheduled = __entry.runScheduled;
