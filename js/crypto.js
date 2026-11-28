/* ===========================================================
   crypto.js — 링크 비밀키 기반 종단간 암호화 (Web Crypto)
   · 열쇠: 256비트 난수 → base64url (43자) · 링크의 #k= 에만 들어간다
   · 암호: AES-256-GCM · 쓰기마다 새 12바이트 IV
   · 서버(Firebase)에는 { v: 2, iv, ct } 만 남는다
   =========================================================== */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64url(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(str) {
  const b64 = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 새 256비트 열쇠 (base64url 43자) */
export function newShareKey() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return toB64url(buf);
}

/** 형식이 그럴듯한 열쇠인지 (32바이트로 풀리는지) */
export function looksLikeKey(key) {
  try { return fromB64url(key).length === 32; } catch { return false; }
}

const keyCache = new Map();

async function importKey(keyB64) {
  let k = keyCache.get(keyB64);
  if (k) return k;
  const raw = fromB64url(keyB64);
  if (raw.length !== 32) throw new Error('열쇠 형식이 올바르지 않아요');
  k = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  keyCache.set(keyB64, k);
  return k;
}

/** 값(JSON) → { v: 2, iv, ct } · 매번 새 IV */
export async function seal(keyB64, value) {
  const key = await importKey(keyB64);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const pt = enc.encode(JSON.stringify(value));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt);
  return { v: 2, iv: toB64url(iv), ct: toB64url(new Uint8Array(ct)) };
}

/** { v: 2, iv, ct } → 값 · 열쇠가 틀리면 null (복호화하지 않고 실패) */
export async function unseal(keyB64, box) {
  if (!box || typeof box !== 'object' || box.v !== 2 || !box.iv || !box.ct) return null;
  let key;
  try { key = await importKey(keyB64); } catch { return null; }
  try {
    const iv = fromB64url(box.iv);
    const ct = fromB64url(box.ct);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return JSON.parse(dec.decode(pt));
  } catch {
    return null;
  }
}
