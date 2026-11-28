/* ===========================================================
   db.js — IndexedDB 저장소 (사진 Blob + 메모 + 배치값)
   localStorage 용량 제한을 피하려고 Blob 을 그대로 보관한다.
   =========================================================== */

const DB_NAME = 'ootd-calendar';
const DB_VERSION = 1;
const STORE_DAYS = 'days';
const STORE_META = 'meta';

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DAYS)) {
        const s = db.createObjectStore(STORE_DAYS, { keyPath: 'id' });
        s.createIndex('byMonth', 'monthKey', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'k' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const tx = async (store, mode, fn) => {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    try { out = fn(s); } catch (e) { reject(e); return; }
    t.oncomplete = () => resolve(out?.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
};

export const monthKeyOf = (year, month) => `${year}-${String(month).padStart(2, '0')}`;
export const dayId = (year, month, day) => `${monthKeyOf(year, month)}-${String(day).padStart(2, '0')}`;

export async function getMonth(year, month) {
  const db = await openDb();
  const key = monthKeyOf(year, month);
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE_DAYS, 'readonly');
    const idx = t.objectStore(STORE_DAYS).index('byMonth');
    const req = idx.getAll(IDBKeyRange.only(key));
    req.onsuccess = () => {
      const map = new Map();
      for (const rec of req.result) map.set(rec.day, rec);
      resolve(map);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function putDay(rec) {
  return tx(STORE_DAYS, 'readwrite', (s) => s.put(rec));
}

export async function deleteDay(id) {
  return tx(STORE_DAYS, 'readwrite', (s) => s.delete(id));
}

export async function getDay(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE_DAYS, 'readonly');
    const req = t.objectStore(STORE_DAYS).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function allDays() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE_DAYS, 'readonly');
    const req = t.objectStore(STORE_DAYS).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getSettings() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE_META, 'readonly');
    const req = t.objectStore(STORE_META).get('settings');
    req.onsuccess = () => resolve(req.result?.value || null);
    req.onerror = () => reject(req.error);
  });
}

export async function putSettings(value) {
  return tx(STORE_META, 'readwrite', (s) => s.put({ k: 'settings', value }));
}

/** 설정 외 잡동사니(공유방 정보 등) */
export async function getMeta(k) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE_META, 'readonly');
    const req = t.objectStore(STORE_META).get(k);
    req.onsuccess = () => resolve(req.result?.value ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function putMeta(k, value) {
  return tx(STORE_META, 'readwrite', (s) => s.put({ k, value }));
}

const blobToDataUrl = (b) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(b);
});

const dataUrlToBlob = async (u) => (await fetch(u)).blob();

/** 전체 백업(JSON) */
export async function exportBackup() {
  const recs = await allDays();
  const settings = await getSettings();
  const out = { app: 'ootd-calendar', version: 1, exportedAt: new Date().toISOString(), settings, days: [] };
  for (const r of recs) {
    out.days.push({
      monthKey: r.monthKey, day: r.day, memo: r.memo, scale: r.scale, ox: r.ox, oy: r.oy, mode: r.mode,
      cut: r.cut ? await blobToDataUrl(r.cut) : null,
      orig: r.orig ? await blobToDataUrl(r.orig) : null,
    });
  }
  return out;
}

/** 백업 되돌리기 */
export async function importBackup(json) {
  if (!json || json.app !== 'ootd-calendar' || !Array.isArray(json.days)) {
    throw new Error('이 앱의 백업 파일이 아니에요');
  }
  if (json.settings) await putSettings(json.settings);
  let n = 0;
  for (const d of json.days) {
    const [y, m] = d.monthKey.split('-').map(Number);
    const rec = {
      id: dayId(y, m, d.day), monthKey: d.monthKey, day: d.day,
      memo: d.memo || '', scale: d.scale ?? 1, ox: d.ox ?? 0, oy: d.oy ?? 0,
      mode: d.mode || 'cutout',
      cut: d.cut ? await dataUrlToBlob(d.cut) : null,
      orig: d.orig ? await dataUrlToBlob(d.orig) : null,
      updatedAt: Date.now(),
    };
    await putDay(rec);
    n++;
  }
  return n;
}
