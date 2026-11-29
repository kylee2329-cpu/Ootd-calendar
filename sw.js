/* ===========================================================
   sw.js — 앱 셸은 캐시 우선, 누끼 엔진/모델은 처음 받은 뒤 캐시
   Firebase RTDB(*.firebaseio.com)는 절대 캐시하지 않고 네트워크 직통
   =========================================================== */
const VERSION = 'v2.0.4';
const SHELL_CACHE = `ootd-shell-${VERSION}`;
const HEAVY_CACHE = `ootd-heavy-${VERSION}`;

const SHELL = [
  './',
  './index.html',
  './css/styles.css',
  './js/app.js',
  './js/crypto.js',
  './js/share.js',
  './js/poster.js',
  './js/cutout.js',
  './js/cutout-engine.js',
  './js/cutout-worker.js',
  './js/db.js',
  './js/holidays.js',
  './manifest.webmanifest',
  './assets/icon-192.png?v=2',
  './assets/icon-512.png?v=2',
  './assets/favicon.png?v=2',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // HTTP 캐시(max-age)에 남은 옛 파일을 물지 않도록 캐시를 건너뛰고 받는다
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (res.ok) await cache.put(url, res);
      } catch { /* 오프라인 설치 등은 건너뛴다 */ }
    }));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await dropOldCaches();
    await self.clients.claim();
  })());
});

const isHeavy = (path) => /\/assets\/(lib|models)\//.test(path);
// 실시간 공유(Firebase RTDB REST)는 캐시 금지 · 서비스워커가 손대지 않는다
const isCloud = (url) => /(^|\.)firebaseio\.com$/i.test(url.hostname)
  || /(^|\.)firebasedatabase\.app$/i.test(url.hostname);

/* 구버전 캐시 정리 — activate 때 지우고, 교체 직후 늘 쓰던 구워커가
   다시 만들어 버리는 경우까지 잡기 위해 이 워커의 첫 요청에서 한 번 더 지운다 */
async function dropOldCaches() {
  const keys = await caches.keys();
  await Promise.all(keys
    .filter((k) => k.startsWith('ootd-') && k !== SHELL_CACHE && k !== HEAVY_CACHE)
    .map((k) => caches.delete(k)));
}
let sweptOnFetch = false;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (!sweptOnFetch) {
    sweptOnFetch = true;
    event.waitUntil(dropOldCaches().catch(() => {}));
  }
  const url = new URL(req.url);
  if (isCloud(url)) return; // 네트워크 직통
  if (url.origin !== self.location.origin) return; // 그 밖의 외부 요청도 건드리지 않는다

  // 페이지 이동: 네트워크 우선, 실패하면 앱 셸
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(SHELL_CACHE);
        cache.put('./index.html', fresh.clone()).catch(() => {});
        return fresh;
      } catch {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }

  // 누끼 엔진(wasm) · 모델: 캐시 우선 (한 번 받으면 오프라인에서도)
  if (isHeavy(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(HEAVY_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (e) {
        return hit || Response.error();
      }
    })());
    return;
  }

  // 그 밖의 같은 출처 자원: 캐시 우선 + 백그라운드 갱신
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const hit = await cache.match(req);
    const network = fetch(req).then((res) => {
      if (res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);
    if (hit) { network; return hit; }
    const res = await network;
    return res || Response.error();
  })());
});
