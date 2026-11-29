/* ===========================================================
   cutout.js — 브라우저 안에서만 도는 온디바이스 고화질 누끼
   RMBG-1.4 (ISNet 알파 매팅) 를 onnxruntime-web(WebAssembly)로
   앱에 함께 담아 두고 실행한다.

   · 추론은 웹 워커에서 돌려 화면이 멈추지 않게 한다
   · GitHub Pages 는 COOP/COEP 헤더를 줄 수 없어 SharedArrayBuffer
     멀티스레드가 막히므로, 처음부터 싱글스레드(numThreads=1)로만 돈다
   =========================================================== */

import { SIZE, initEngine as initEngineInline, runEngine as runEngineInline } from './cutout-engine.js';

const ORT_DIR = new URL('../assets/lib/ort/', import.meta.url).href;
const ORT_ENTRY = ORT_DIR + 'ort.wasm.min.mjs';
// GitHub 푸시 한 번에 담기는 용량 한도 때문에 모델은 3조각으로 나눠 두고 이어 붙인다
const MODEL_PARTS = [1, 2, 3].map((i) => new URL(`../assets/models/rmbg/model.onnx.p${i}`, import.meta.url).href);
const MODEL_BYTES = 88217533;
const URLS = { ortDir: ORT_DIR, ortEntry: ORT_ENTRY, modelParts: MODEL_PARTS, modelBytes: MODEL_BYTES };

const ALPHA_LO = 0.06;       // 알파 대비 리맵: 이 아래는 완전 투명
const ALPHA_HI = 0.88;       // 이 위는 완전 불투명
const HOLE_MAX_FRAC = 0.004; // 이 비율보다 작은 구멍만 메운다(겨드랑이 사이 같은 큰 배경은 그대로)
const KEEP_BAND = 25;        // 인물 윤곽에서 이 픽셀(1024 기준) 밖의 희미한 잔여물은 지운다
const IDLE_FREE_MS = 120000; // 마지막 사용 후 이만큼 지나면 워커 메모리를 놓아준다

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── 워커 관리 ───────────────────────────────────────────── */
let worker = null;
let workerBroken = false;
let seq = 0;
const pending = new Map();
let idleTimer = null;

function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!worker) return;
    try { worker.terminate(); } catch { /* ignore */ }
    worker = null;
    enginePromise = null; // 다음에 쓸 땐 캐시된 모델로 다시 켠다
  }, IDLE_FREE_MS);
}

function ensureWorker() {
  if (worker) return worker;
  if (workerBroken || typeof Worker === 'undefined') return null;
  try {
    const w = new Worker(new URL('./cutout-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      const m = e.data || {};
      const p = pending.get(m.id);
      if (!p) return;
      if (m.type === 'progress') { p.onProgress?.(m.label, m.ratio); return; }
      pending.delete(m.id);
      if (m.type === 'result') p.resolve(m.mask);
      else if (m.type === 'ready') p.resolve(true);
      else p.reject(Object.assign(new Error(m.message || 'engine fail'), { code: m.code || 'engine_load' }));
    };
    w.onerror = () => {
      // 모듈 워커 미지원·로드 실패 → 이번 것부터 메인 스레드로
      workerBroken = true;
      try { w.terminate(); } catch { /* ignore */ }
      if (worker === w) worker = null;
      for (const [id, p] of pending) {
        pending.delete(id);
        p.reject(Object.assign(new Error('worker failed'), { code: 'worker_fail' }));
      }
    };
    worker = w;
    touchIdle();
    return w;
  } catch {
    workerBroken = true;
    return null;
  }
}

function callWorker(type, payload, onProgress, transfer) {
  const w = ensureWorker();
  if (!w) return Promise.reject(Object.assign(new Error('no worker'), { code: 'worker_fail' }));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    w.postMessage({ type, id, ...payload }, transfer || []);
  });
}

/* ── 엔진 준비 ──────────────────────────────────────────── */
let enginePromise = null;

function prepareEngine(onProgress) {
  if (enginePromise) {
    return enginePromise.then(() => true).catch((e) => { throw e; });
  }
  enginePromise = (async () => {
    try {
      await callWorker('init', { urls: URLS }, onProgress);
      touchIdle();
      return true;
    } catch (err) {
      if (err && err.code === 'worker_fail') {
        // 워커를 못 쓰는 환경: 메인 스레드에서 그대로 돌린다
        await initEngineInline(URLS, onProgress);
        return true;
      }
      throw err;
    }
  })().catch((e) => {
    enginePromise = null;
    const err = new Error(e?.message || '고화질 누끼 엔진을 켜지 못했어요');
    err.code = e?.code || 'engine_load';
    throw err;
  });
  return enginePromise;
}

async function runMask(input, onProgress, retried = false) {
  try {
    const mask = await callWorker('run', { input, urls: URLS }, onProgress);
    touchIdle();
    return mask;
  } catch (err) {
    if (err && err.code === 'worker_fail') {
      await initEngineInline(URLS, onProgress);
      onProgress?.('머리카락까지 정밀하게 따는 중…', 0.92);
      await sleep(16);
      return runEngineInline(input);
    }
    // 워커가 놓아준 뒤였거나 엔진 상태가 깨졌으면 한 번 다시 켜 본다
    if (err && err.code === 'engine_load' && !retried) {
      enginePromise = null;
      await prepareEngine(onProgress);
      return runMask(input, onProgress, true);
    }
    throw err;
  }
}

/** 모델이 이미 캐시에 있으면 미리 데워 둔다 (안 받아져 있으면 아무 것도 안 함) */
export async function warmupIfCached() {
  if (enginePromise) return;
  try {
    if (!('caches' in self)) return;
    let hit = null;
    for (const key of await caches.keys()) {
      if (!key.startsWith('ootd-heavy-')) continue;
      const c = await caches.open(key);
      hit = await c.match(MODEL_PARTS[MODEL_PARTS.length - 1]);
      if (hit) break;
    }
    if (!hit) return;
    prepareEngine().catch(() => {});
  } catch { /* 미리 데우기는 실패해도 그만 */ }
}

/** 사진을 화면/저장에 적당한 크기로 정규화 (긴 변 maxSide, EXIF 회전 반영) */
export async function preparePhoto(blob, maxSide = 1600) {
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const sc = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * sc));
  const h = Math.max(1, Math.round(bmp.height * sc));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const cx = cv.getContext('2d');
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const out = await new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
  return { blob: out, width: w, height: h };
}

/* ── 마스크 정리 ────────────────────────────────────────────
   1) 알파 대비 리맵  : 희미하게 남은 배경 얼룩 제거
   2) 작은 구멍 메우기 : 옷 안쪽에 생긴 반투명 점 제거
   3) 내부 코어 고정   : 인물 안쪽은 완전 불투명
   ──────────────────────────────────────────────────────── */
function refineAlpha(raw) {
  const n = SIZE * SIZE;
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = (raw[i] - ALPHA_LO) / (ALPHA_HI - ALPHA_LO);
    a[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }

  const hard = new Uint8Array(n);
  for (let i = 0; i < n; i++) hard[i] = a[i] > 0.5 ? 1 : 0;

  /* 1) 인물 덩어리 중 가장 큰 것만 주인공으로 잡는다 */
  const fgLabel = label(hard, 1);
  let main = -1, mainSize = 0;
  for (let c = 0; c < fgLabel.sizes.length; c++) {
    if (fgLabel.sizes[c] > mainSize) { mainSize = fgLabel.sizes[c]; main = c; }
  }

  /* 2) 주인공 윤곽에서 KEEP_BAND 밖의 희미한 잔여물(배경 얼룩)은 지운다 */
  if (main >= 0 && mainSize > n * 0.002) {
    const mainMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (fgLabel.label[i] === main) mainMask[i] = 1;
    const near = dilate(mainMask, KEEP_BAND);
    for (let i = 0; i < n; i++) if (!near[i]) a[i] = 0;
  }

  /* 3) 옷 안쪽에 생긴 작은 구멍만 메우고, 4) 코어는 완전 불투명 */
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid[i] = a[i] > 0.5 ? 1 : 0;
  const bgLabel = label(solid, 0);
  const limit = HOLE_MAX_FRAC * n;
  const fillable = new Uint8Array(bgLabel.sizes.length);
  for (let c = 0; c < bgLabel.sizes.length; c++) {
    if (!bgLabel.border[c] && bgLabel.sizes[c] <= limit) fillable[c] = 1;
  }
  const filled = solid.slice();
  for (let i = 0; i < n; i++) {
    const c = bgLabel.label[i];
    if (c >= 0 && fillable[c]) filled[i] = 1;
  }
  const core = erode(filled, 2);
  for (let i = 0; i < n; i++) if (core[i] && a[i] < 1) a[i] = 1;

  const out = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(a[i] * 255);
  return out;
}

/** 이진 마스크 연결 요소 라벨링 — value 가 1이면 전경, 0이면 배경 요소를 찾는다 */
function label(mask, value) {
  const n = SIZE * SIZE;
  const lab = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const sizes = [];
  const border = [];
  let cur = 0;
  for (let s = 0; s < n; s++) {
    if (mask[s] !== value || lab[s] !== -1) continue;
    let sp = 0;
    stack[sp++] = s;
    lab[s] = cur;
    let size = 0, touch = false;
    while (sp) {
      const p = stack[--sp];
      size++;
      const x = p % SIZE, y = (p - x) / SIZE;
      if (x === 0 || y === 0 || x === SIZE - 1 || y === SIZE - 1) touch = true;
      if (x > 0) { const q = p - 1; if (mask[q] === value && lab[q] === -1) { lab[q] = cur; stack[sp++] = q; } }
      if (x < SIZE - 1) { const q = p + 1; if (mask[q] === value && lab[q] === -1) { lab[q] = cur; stack[sp++] = q; } }
      if (y > 0) { const q = p - SIZE; if (mask[q] === value && lab[q] === -1) { lab[q] = cur; stack[sp++] = q; } }
      if (y < SIZE - 1) { const q = p + SIZE; if (mask[q] === value && lab[q] === -1) { lab[q] = cur; stack[sp++] = q; } }
    }
    sizes.push(size);
    border.push(touch);
    cur++;
  }
  return { label: lab, sizes, border };
}

/** 이진 마스크 팽창 (가로·세로 분리, 누적합으로 O(n)) */
function dilate(mask, r) {
  const n = SIZE * SIZE;
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);
  const pre = new Int32Array(SIZE + 1);
  for (let y = 0; y < SIZE; y++) {
    const row = y * SIZE;
    pre[0] = 0;
    for (let x = 0; x < SIZE; x++) pre[x + 1] = pre[x] + mask[row + x];
    for (let x = 0; x < SIZE; x++) {
      const x0 = x - r > 0 ? x - r : 0;
      const x1 = x + r < SIZE - 1 ? x + r : SIZE - 1;
      tmp[row + x] = pre[x1 + 1] - pre[x0] > 0 ? 1 : 0;
    }
  }
  for (let x = 0; x < SIZE; x++) {
    pre[0] = 0;
    for (let y = 0; y < SIZE; y++) pre[y + 1] = pre[y] + tmp[y * SIZE + x];
    for (let y = 0; y < SIZE; y++) {
      const y0 = y - r > 0 ? y - r : 0;
      const y1 = y + r < SIZE - 1 ? y + r : SIZE - 1;
      out[y * SIZE + x] = pre[y1 + 1] - pre[y0] > 0 ? 1 : 0;
    }
  }
  return out;
}

/** 이진 마스크 침식 (r 픽셀) */
function erode(mask, r) {
  const out = mask.slice();
  for (let pass = 0; pass < r; pass++) {
    const prev = out.slice();
    for (let y = 0; y < SIZE; y++) {
      const row = y * SIZE;
      for (let x = 0; x < SIZE; x++) {
        const i = row + x;
        if (!prev[i]) continue;
        const up = y > 0 ? prev[i - SIZE] : 0;
        const dn = y < SIZE - 1 ? prev[i + SIZE] : 0;
        const lf = x > 0 ? prev[i - 1] : 0;
        const rt = x < SIZE - 1 ? prev[i + 1] : 0;
        if (!up || !dn || !lf || !rt) out[i] = 0;
      }
    }
  }
  return out;
}

/** 반투명 테두리에 섞인 배경색(halo)을 인물 색 쪽으로 당긴다 */
function decontaminate(rgbCanvas, alphaCanvas, w, h) {
  const sw = Math.max(8, Math.round(w / 24));
  const sh = Math.max(8, Math.round(h / 24));

  const small = document.createElement('canvas');
  small.width = sw; small.height = sh;
  const sctx = small.getContext('2d');
  sctx.drawImage(rgbCanvas, 0, 0, sw, sh);
  const simg = sctx.getImageData(0, 0, sw, sh);

  const amask = document.createElement('canvas');
  amask.width = sw; amask.height = sh;
  const actx = amask.getContext('2d');
  actx.drawImage(alphaCanvas, 0, 0, sw, sh);
  const adata = actx.getImageData(0, 0, sw, sh).data;

  const sd = simg.data;
  for (let i = 0; i < sd.length; i += 4) {
    if (adata[i + 3] < 140) { sd[i] = 0; sd[i + 1] = 0; sd[i + 2] = 0; }
  }
  sctx.putImageData(simg, 0, 0);

  const blurC = document.createElement('canvas');
  blurC.width = sw; blurC.height = sh;
  const bctx = blurC.getContext('2d');
  bctx.filter = 'blur(1px)';
  bctx.drawImage(small, 0, 0);
  bctx.filter = 'none';

  const up = document.createElement('canvas');
  up.width = w; up.height = h;
  const uctx = up.getContext('2d', { willReadFrequently: true });
  uctx.imageSmoothingQuality = 'high';
  uctx.drawImage(blurC, 0, 0, w, h);
  return uctx.getImageData(0, 0, w, h).data;
}

/**
 * 사진 → 누끼 PNG
 * @returns {Promise<{blob:Blob,width:number,height:number,ms:number,threshold:number}>}
 */
export async function removeBackground(blob, { onProgress } = {}) {
  const t0 = performance.now();
  await prepareEngine(onProgress);
  onProgress?.('사진 준비 중…', 0.9);

  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const w = Math.min(2048, bmp.width);
  const h = Math.round(bmp.height * (w / bmp.width));

  // 1024×1024 모델 입력 (RMBG 전처리와 동일: 종횡비 무시하고 리사이즈)
  const inCv = document.createElement('canvas');
  inCv.width = SIZE; inCv.height = SIZE;
  const ictx = inCv.getContext('2d', { willReadFrequently: true });
  ictx.imageSmoothingQuality = 'high';
  ictx.drawImage(bmp, 0, 0, SIZE, SIZE);
  const inData = ictx.getImageData(0, 0, SIZE, SIZE).data;

  const px = SIZE * SIZE;
  const input = new Float32Array(3 * px);
  for (let i = 0, j = 0; i < px; i++, j += 4) {
    input[i] = inData[j] / 255 - 0.5;
    input[i + px] = inData[j + 1] / 255 - 0.5;
    input[i + 2 * px] = inData[j + 2] / 255 - 0.5;
  }
  onProgress?.('머리카락까지 정밀하게 따는 중…', 0.92);
  await sleep(24);

  const raw = await runMask(input, onProgress);

  onProgress?.('테두리 다듬는 중…', 0.97);
  await sleep(12);

  const alpha1024 = refineAlpha(raw);

  // 마스크를 사진 해상도로 올린다
  const maskCv = document.createElement('canvas');
  maskCv.width = SIZE; maskCv.height = SIZE;
  const mctx = maskCv.getContext('2d');
  const mimg = mctx.createImageData(SIZE, SIZE);
  for (let i = 0, j = 0; i < px; i++, j += 4) {
    mimg.data[j] = 255; mimg.data[j + 1] = 255; mimg.data[j + 2] = 255;
    mimg.data[j + 3] = alpha1024[i];
  }
  mctx.putImageData(mimg, 0, 0);

  const alphaCv = document.createElement('canvas');
  alphaCv.width = w; alphaCv.height = h;
  const actx = alphaCv.getContext('2d', { willReadFrequently: true });
  actx.imageSmoothingQuality = 'high';
  actx.drawImage(maskCv, 0, 0, w, h);
  const alpha = actx.getImageData(0, 0, w, h).data;

  const rgbCv = document.createElement('canvas');
  rgbCv.width = w; rgbCv.height = h;
  const rctx = rgbCv.getContext('2d', { willReadFrequently: true });
  rctx.imageSmoothingQuality = 'high';
  rctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();

  const blurred = decontaminate(rgbCv, alphaCv, w, h);
  const img = rctx.getImageData(0, 0, w, h);
  const data = img.data;
  let bx0 = w, by0 = h, bx1 = -1, by1 = -1;
  const total = w * h;
  for (let p = 0, j = 0; p < total; p++, j += 4) {
    const a = alpha[j + 3];
    data[j + 3] = a;
    if (a > 3 && a < 250) {
      // 테두리 색 보정: 반투명할수록 주변 인물색 쪽으로
      const k = Math.min(1, (1 - a / 255) * 1.6) * 0.55;
      data[j] = data[j] * (1 - k) + blurred[j] * k;
      data[j + 1] = data[j + 1] * (1 - k) + blurred[j + 1] * k;
      data[j + 2] = data[j + 2] * (1 - k) + blurred[j + 2] * k;
    }
    if (a > 12) {
      const x = p % w, y = (p - x) / w;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
    }
  }
  rctx.putImageData(img, 0, 0);

  /* 인물만 남게 잘라내기 — 달력 칸에서 인물이 꽉 차게 보이도록 */
  let cropped = rgbCv;
  if (bx1 > bx0 && by1 > by0) {
    const padX = Math.round((bx1 - bx0 + 1) * 0.025) + 2;
    const padY = Math.round((by1 - by0 + 1) * 0.015) + 2;
    const cx0 = Math.max(0, bx0 - padX);
    const cy0 = Math.max(0, by0 - padY);
    const cw = Math.min(w, bx1 + padX) - cx0 + 1;
    const ch = Math.min(h, by1 + padY) - cy0 + 1;
    const area = ((bx1 - bx0 + 1) * (by1 - by0 + 1)) / (w * h);
    if (area > 0.02) {
      cropped = document.createElement('canvas');
      cropped.width = cw; cropped.height = ch;
      cropped.getContext('2d').drawImage(rgbCv, cx0, cy0, cw, ch, 0, 0, cw, ch);
    }
  }

  const cutBlob = await new Promise((res) => cropped.toBlob(res, 'image/png'));
  const ms = Math.round(performance.now() - t0);
  onProgress?.('완료', 1);
  return { blob: cutBlob, width: cropped.width, height: cropped.height, ms };
}

/** 엔진이 준비돼 있으면 미리 데운다 */
export function warmup() {
  prepareEngine().catch(() => {});
}
