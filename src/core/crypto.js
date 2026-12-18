/**
 * 编码、加密与安全辅助工具（纯 WebCrypto，零外部依赖）
 * - AES-256-GCM + 每条记录独立 salt / IV + HKDF-SHA256 密钥派生
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64encode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function b64decode(str) {
  const bin = atob(String(str));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64urlEncode(buf) {
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

export function randomId(bytes = 12) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function randomHex(bytes = 16) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export async function sha256b64url(str) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(str)));
  return b64urlEncode(new Uint8Array(digest));
}

export function timingSafeEqual(a, b) {
  const x = enc.encode(String(a ?? ''));
  const y = enc.encode(String(b ?? ''));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** 仅解析 JWT 载荷（用于读昵称/uid/过期时间，不做签名校验） */
export function jwtClaims(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return {};
  try {
    return JSON.parse(dec.decode(b64urlDecode(parts[1]))) || {};
  } catch {
    return {};
  }
}

export async function deriveAesKey(env, salt, info = 'checkin-worker/v1/account') {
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

export async function sealRecord(env, obj, info = 'checkin-worker/v1/account') {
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

export async function openRecord(env, text, info = 'checkin-worker/v1/account') {
  const box = JSON.parse(text);
  const key = await deriveAesKey(env, b64decode(box.s), info);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(box.i) },
    key,
    b64decode(box.d)
  );
  return JSON.parse(dec.decode(pt));
}

export function bjDate(ms = Date.now()) {
  return new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
}

export function bjDateTime(ms = Date.now()) {
  return new Date(ms + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19) + ' +08:00';
}
