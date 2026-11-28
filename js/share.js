/* ===========================================================
   share.js — 가족 실시간 공유 (Firebase Realtime Database REST)
   · 추측 불가능한 albumId 링크로만 들어올 수 있다
   · 클라우드에는 최대 높이 720px 로 줄인 투명 사본만 올린다 (로컬 원본은 그대로)
   · 삭제는 tombstone({deleted:true})으로 남겨 다른 기기에도 전파한다
   =========================================================== */

const RTDB = 'https://pickle-office-c7e87-default-rtdb.firebaseio.com';
const ROOT = `${RTDB}/ootd`;
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32자 · 헷갈리는 l/o/0/1 제외
const MAX_H = 720;
const WEBP_Q = 0.82;
const TIMEOUT = 20000;

export const albumApi = (id) => `${ROOT}/${id}`;

/* ── 링크 ── */
const base = () => `${location.origin}${location.pathname}`;
export const viewLink = (id) => `${base()}?album=${encodeURIComponent(id)}&mode=view`;
export const editLink = (id) => `${base()}?album=${encodeURIComponent(id)}`;

/* ── albumId ── */
export function newAlbumId() {
  const buf = new Uint8Array(20);
  if (self.crypto?.getRandomValues) self.crypto.getRandomValues(buf);
  else for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
  let s = '';
  for (let i = 0; i < buf.length; i++) s += ALPHABET[buf[i] & 31];
  return `fam_${s}`; // 예: fam_k3m9p2xr7tqv4hzn8bwd (링크를 아는 사람만 접근)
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
export const fetchAlbum = (id) => req(`${albumApi(id)}.json`);
export const fetchSettings = (id) => req(`${albumApi(id)}/settings.json`);
export const fetchUpdatedAt = (id) => req(`${albumApi(id)}/updatedAt.json`);
export const fetchDayKeys = (id) => req(`${albumApi(id)}/days.json?shallow=true`);

/** 한 달치만 가져온다 (보기 화면 10초 폴링용 · 전체를 받지 않는다) */
export function fetchMonth(id, year, month) {
  const start = `${year}-${String(month).padStart(2, '0')}`;
  const end = month === 12
    ? `${year + 1}-01`
    : `${year}-${String(month + 1).padStart(2, '0')}`;
  const q = new URLSearchParams({
    orderBy: '"$key"',
    startAt: `"${start}"`,
    endAt: `"${end}"`,
  });
  return req(`${albumApi(id)}/days.json?${q.toString()}`);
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

/** 공유방이 없으면 만든다 (있으면 settings 만 갱신) */
export async function ensureAlbum(id, settings) {
  const createdAt = await req(`${albumApi(id)}/createdAt.json`);
  if (createdAt) {
    await putSettings(id, settings);
    return false;
  }
  await req(`${albumApi(id)}.json`, jsonWrite({
    v: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    settings: cleanSettings(settings),
  }));
  return true;
}

export async function putSettings(id, settings) {
  await req(`${albumApi(id)}.json`, patchWrite({
    updatedAt: Date.now(),
    settings: cleanSettings(settings),
  }));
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

/** 하루치를 올린다 */
export async function pushDay(id, rec) {
  const { key, payload, bytes } = await buildDayPayload(rec);
  await req(`${albumApi(id)}.json`, patchWrite({
    updatedAt: payload.updatedAt,
    [`days/${key}`]: payload,
  }));
  return { key, bytes, payload };
}

/** 여러 날을 한 번의 쓰기로 올린다(기존 사진 한꺼번에) */
export async function pushDays(id, recs, onProgress) {
  const body = {};
  let updates = 0;
  let bytes = 0;
  let total = 0;
  for (const rec of recs) {
    if (!pickBlob(rec)) continue;
    onProgress?.(++total, recs.length);
    const { key, payload, bytes: b } = await buildDayPayload(rec);
    body[`days/${key}`] = payload;
    updates = Math.max(updates, payload.updatedAt);
    bytes += b;
  }
  if (!Object.keys(body).length) return { count: 0, bytes: 0 };
  await req(`${albumApi(id)}.json`, patchWrite({ ...body, updatedAt: Math.max(updates, Date.now()) }), 90000);
  return { count: Object.keys(body).length, bytes };
}

export async function removeDay(id, rec) {
  const ts = Date.now();
  await req(`${albumApi(id)}.json`, patchWrite({
    updatedAt: ts,
    [`days/${dayKeyOf(rec)}`]: { deleted: true, updatedAt: ts },
  }));
}
