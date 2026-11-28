/* ===========================================================
   share.js — 가족 실시간 공유 (Firebase Realtime Database REST)
   · 링크의 #k=(256비트 열쇠)를 아는 사람만 열 수 있다 (종단간 암호화)
   · 클라우드에는 사진·메모·제목·설정 전부 AES-256-GCM 암호문
     { v: 2, iv, ct } 으로만 올린다 — 서버에 평문이 남지 않는다
   · 삭제는 암호화된 tombstone({deleted:true})으로 남겨 다른 기기에도 전파한다
   =========================================================== */

import { newShareKey, seal, unseal } from './crypto.js';

const RTDB = 'https://pickle-office-c7e87-default-rtdb.firebaseio.com';
const ROOT = `${RTDB}/ootd`;
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32자 · 헷갈리는 l/o/0/1 제외
const MAX_H = 720;
const WEBP_Q = 0.82;
const TIMEOUT = 20000;

export { newShareKey };

export const albumApi = (id) => `${ROOT}/${id}`;

/* ── 링크 (열쇠는 # 뒤에만 — 서버로 전송되지 않는다) ── */
const base = () => `${location.origin}${location.pathname}`;
export const viewLink = (id, key) => `${base()}?album=${encodeURIComponent(id)}&mode=view#k=${key}`;
export const editLink = (id, key) => `${base()}?album=${encodeURIComponent(id)}#k=${key}`;

/* ── albumId ── */
export function newAlbumId() {
  const buf = new Uint8Array(20);
  if (self.crypto?.getRandomValues) self.crypto.getRandomValues(buf);
  else for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
  let s = '';
  for (let i = 0; i < buf.length; i++) s += ALPHABET[buf[i] & 31];
  return `fam_${s}`; // 예: fam_k3m9p2xr7tqv4hzn8bwd (링크와 열쇠를 아는 사람만 접근)
}

/* ── REST ── */
async function req(url, opts = {}, timeout = TIMEOUT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { cache: 'no-store', ...opts, signal: ctrl.signal });
    if (!res.ok) throw new Error(`share ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

const jsonWrite = (body) => ({
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const patchWrite = (body) => ({
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/* ── 읽기 ── */
export const fetchMetaRaw = (id) => req(`${albumApi(id)}/meta.json`);
export const fetchDayKeys = (id) => req(`${albumApi(id)}/days.json?shallow=true`);

export const decryptMeta = (key, raw) => (raw ? unseal(key, raw) : null);

/** meta 를 열어 설정 꺼내기 (열쇠가 틀리면 null) */
export async function fetchMeta(id, key) {
  const raw = await fetchMetaRaw(id);
  return raw ? unseal(key, raw) : null;
}

async function openDays(key, rawDays) {
  const out = {};
  for (const [k, box] of Object.entries(rawDays || {})) {
    const rec = await unseal(key, box);
    if (rec) out[k] = rec;
  }
  return out;
}

/** 앨범 전체(설정 + 모든 날) · 열쇠가 틀리면 code:'key' 오류 */
export async function fetchAlbum(id, key) {
  const rawMeta = await fetchMetaRaw(id);
  if (!rawMeta) return null;
  const meta = await unseal(key, rawMeta);
  if (!meta) {
    const err = new Error('비밀 열쇠가 맞지 않아요');
    err.code = 'key';
    throw err;
  }
  const days = await openDays(key, await req(`${albumApi(id)}/days.json`));
  return { meta, settings: meta.settings || null, days };
}

/** 한 달치만 가져온다 (보기 화면 10초 폴링용 · 전체를 받지 않는다) */
export async function fetchMonth(id, key, year, month) {
  const start = `${year}-${String(month).padStart(2, '0')}`;
  const end = month === 12
    ? `${year + 1}-01`
    : `${year}-${String(month + 1).padStart(2, '0')}`;
  const q = new URLSearchParams({
    orderBy: '"$key"',
    startAt: `"${start}"`,
    endAt: `"${end}"`,
  });
  const raw = await req(`${albumApi(id)}/days.json?${q.toString()}`);
  return openDays(key, raw);
}

/* ── 이미지 압축 ── */
export async function compressForCloud(blob, maxH = MAX_H) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, maxH / bmp.height);
  const w = Math.max(1, Math.round(bmp.width * k));
  const h = Math.max(1, Math.round(bmp.height * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { alpha: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  let url = c.toDataURL('image/webp', WEBP_Q); // 투명도 유지
  if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/png');
  return url;
}

export const dataUrlToBlob = async (u) => (await fetch(u)).blob();

/** data URL 대략 용량(bytes) */
export function dataUrlBytes(u) {
  if (!u) return 0;
  const i = u.indexOf(',');
  const b64 = i >= 0 ? u.slice(i + 1) : u;
  return Math.round((b64.length * 3) / 4);
}

/* ── 쓰기 ── */
export function cleanSettings(s = {}) {
  return {
    title: s.title || '',
    theme: s.theme || 'classic',
    lang: s.lang || 'en',
    showHolidays: s.showHolidays !== false,
    footer: s.footer || 'OOTD CALENDAR',
  };
}

export const dayKeyOf = (rec) => `${rec.monthKey}-${String(rec.day).padStart(2, '0')}`;

const pickBlob = (rec) => (rec.mode === 'original' ? (rec.orig || rec.cut) : (rec.cut || rec.orig));

/** meta 의 createdAt 을 기억해 두었다가 다시 쓴다 */
const createdAtOf = new Map();

function metaBody(createdAt, settings) {
  const now = Date.now();
  return {
    app: 'ootd-calendar',
    v: 2,
    createdAt: createdAt || now,
    updatedAt: now,
    settings: cleanSettings(settings),
  };
}

/** 공유방이 없으면 만든다 (있으면 settings 만 갱신) · 열쇠가 다르면 code:'key' */
export async function ensureAlbum(id, key, settings) {
  const raw = await fetchMetaRaw(id);
  if (raw) {
    const meta = await unseal(key, raw);
    if (!meta) {
      const err = new Error('이 공유방은 다른 열쇠로 만들어졌어요');
      err.code = 'key';
      throw err;
    }
    createdAtOf.set(id, meta.createdAt || Date.now());
    await putSettings(id, key, settings);
    return false;
  }
  // 이전(평문) 구조가 남아 있으면 지우고 암호 구조로 새로 만든다
  await req(`${albumApi(id)}.json`, { method: 'DELETE' }).catch(() => {});
  const body = metaBody(0, settings);
  createdAtOf.set(id, body.createdAt);
  await req(`${albumApi(id)}/meta.json`, jsonWrite(await seal(key, body)));
  return true;
}

export async function putSettings(id, key, settings) {
  if (!createdAtOf.has(id)) {
    const meta = await fetchMeta(id, key).catch(() => null);
    if (meta?.createdAt) createdAtOf.set(id, meta.createdAt);
  }
  const body = metaBody(createdAtOf.get(id), settings);
  await req(`${albumApi(id)}/meta.json`, jsonWrite(await seal(key, body)));
}

/** 하루치 전송 본문 (사진이 없으면 메모만) */
async function buildDayPayload(rec) {
  const blob = pickBlob(rec);
  const img = blob ? await compressForCloud(blob) : null;
  const payload = {
    day: rec.day,
    memo: (rec.memo || '').slice(0, 20),
    scale: rec.scale ?? 1,
    ox: rec.ox ?? 0,
    oy: rec.oy ?? 0,
    mode: rec.mode || 'cutout',
    updatedAt: rec.updatedAt || Date.now(),
  };
  if (img) payload.img = img;
  return { key: dayKeyOf(rec), bytes: img ? dataUrlBytes(img) : 0, payload };
}

/** 하루치를 올린다 (매번 새 IV 로 암호화) */
export async function pushDay(id, key, rec) {
  const { key: dk, payload, bytes } = await buildDayPayload(rec);
  const box = await seal(key, payload);
  await req(`${albumApi(id)}/days/${dk}.json`, jsonWrite(box));
  return { key: dk, bytes, payload };
}

/** 여러 날을 한 번의 쓰기로 올린다(기존 사진 한꺼번에) */
export async function pushDays(id, key, recs, onProgress) {
  const body = {};
  let updates = 0;
  let bytes = 0;
  let total = 0;
  for (const rec of recs) {
    if (!pickBlob(rec)) continue;
    onProgress?.(++total, recs.length);
    const { key: dk, payload, bytes: b } = await buildDayPayload(rec);
    body[`days/${dk}`] = await seal(key, payload);
    updates = Math.max(updates, payload.updatedAt);
    bytes += b;
  }
  if (!Object.keys(body).length) return { count: 0, bytes: 0 };
  await req(`${albumApi(id)}.json`, patchWrite({ ...body, updatedAt: Math.max(updates, Date.now()) }), 90000);
  return { count: Object.keys(body).length, bytes };
}

/** 삭제도 암호화된 tombstone 으로만 남긴다 */
export async function removeDay(id, key, rec) {
  const ts = Date.now();
  const box = await seal(key, { deleted: true, updatedAt: ts });
  await req(`${albumApi(id)}/days/${dayKeyOf(rec)}.json`, jsonWrite(box));
}
