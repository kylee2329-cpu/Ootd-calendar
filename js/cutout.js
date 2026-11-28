/* ===========================================================
   cutout.js — 브라우저 안에서만 도는 온디바이스 배경 제거
   MediaPipe Tasks Vision (ImageSegmenter + DeepLab v3) 를
   앱에 함께 담아 두고(자체 호스팅) 오프라인에서도 동작한다.
   =========================================================== */

const LIB_URL = new URL('../assets/lib/vision_bundle.mjs', import.meta.url).href;
const WASM_DIR = new URL('../assets/lib/wasm', import.meta.url).href;
const MODEL_URL = new URL('../assets/models/deeplab_v3.tflite', import.meta.url).href;

let libPromise = null;
let segmenter = null;
let loadingPromise = null;
let personIndex = 15; // DeepLab v3: 15 = person

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadLib() {
  if (!libPromise) libPromise = import(/* @vite-ignore */ LIB_URL);
  return libPromise;
}

async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`모델을 불러오지 못했어요 (${res.status})`);
  const total = Number(res.headers.get('content-length') || 0);
  if (!res.body || !total) {
    return new Uint8Array(await res.arrayBuffer());
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(loaded / total);
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

/** 세그멘터 준비 (최초 1회, 이후 캐시) */
export function ensureSegmenter(onProgress) {
  if (segmenter) return Promise.resolve(segmenter);
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    onProgress?.('누끼 엔진 준비 중…', 0.04);
    const lib = await loadLib();
    const fileset = await lib.FilesetResolver.forVisionTasks(WASM_DIR);
    onProgress?.('인물 인식 모델 불러오는 중…', 0.12);
    const buf = await fetchWithProgress(MODEL_URL, (p) =>
      onProgress?.('인물 인식 모델 불러오는 중…', 0.12 + p * 0.66));

    const base = {
      baseOptions: { modelAssetBuffer: buf, delegate: 'GPU' },
      runningMode: 'IMAGE',
      outputCategoryMask: false,
      outputConfidenceMasks: true,
    };
    let seg;
    try {
      seg = await lib.ImageSegmenter.createFromOptions(fileset, base);
    } catch (err) {
      // WebGL2 가 없는 기기/브라우저는 CPU 로
      base.baseOptions = { modelAssetBuffer: buf, delegate: 'CPU' };
      seg = await lib.ImageSegmenter.createFromOptions(fileset, base);
    }
    try {
      const labels = seg.getLabels?.() || [];
      const idx = labels.findIndex((l) => String(l).toLowerCase() === 'person');
      if (idx >= 0) personIndex = idx;
    } catch { /* 라벨이 없으면 기본값 유지 */ }

    segmenter = seg;
    onProgress?.('준비 완료', 1);
    return seg;
  })().catch((e) => { loadingPromise = null; throw e; });

  return loadingPromise;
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

/* ── 마스크 다듬기: 가장 큰 덩어리만 남기고 테두리를 부드럽게 ── */
function cleanupMask(prob, w, h) {
  const n = w * h;
  const hard = new Uint8Array(n);
  for (let i = 0; i < n; i++) hard[i] = prob[i] > 0.5 ? 1 : 0;

  // 연결 요소 라벨링 (스캔라인 스택 flood fill)
  const label = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  let best = -1, bestSize = 0, cur = 0;
  for (let s = 0; s < n; s++) {
    if (!hard[s] || label[s] !== -1) continue;
    let sp = 0;
    stack[sp++] = s;
    label[s] = cur;
    let size = 0;
    while (sp) {
      const p = stack[--sp];
      size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0) { const q = p - 1; if (hard[q] && label[q] === -1) { label[q] = cur; stack[sp++] = q; } }
      if (x < w - 1) { const q = p + 1; if (hard[q] && label[q] === -1) { label[q] = cur; stack[sp++] = q; } }
      if (y > 0) { const q = p - w; if (hard[q] && label[q] === -1) { label[q] = cur; stack[sp++] = q; } }
      if (y < h - 1) { const q = p + w; if (hard[q] && label[q] === -1) { label[q] = cur; stack[sp++] = q; } }
    }
    if (size > bestSize) { bestSize = size; best = cur; }
    cur++;
  }
  if (best < 0) return null;

  // 큰 덩어리를 2px 팽창시켜 테두리(머리카락 등)를 살린다
  const keep = new Uint8Array(n);
  for (let i = 0; i < n; i++) keep[i] = label[i] === best ? 1 : 0;
  const tmp = new Uint8Array(n);
  const R = 2;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let v = 0;
      const x0 = Math.max(0, x - R), x1 = Math.min(w - 1, x + R);
      for (let k = x0; k <= x1; k++) { if (keep[row + k]) { v = 1; break; } }
      tmp[row + x] = v;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let v = 0;
      const y0 = Math.max(0, y - R), y1 = Math.min(h - 1, y + R);
      for (let k = y0; k <= y1; k++) { if (tmp[k * w + x]) { v = 1; break; } }
      keep[y * w + x] = v;
    }
  }

  // 알파 = (부드러운 확률) × (남긴 영역)
  const alpha = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) {
    const p = prob[i];
    let a = (p - 0.28) / 0.44;
    a = a < 0 ? 0 : a > 1 ? 1 : a;
    alpha[i] = keep[i] ? Math.round(a * 255) : 0;
  }
  return alpha;
}

/**
 * 사진 → 누끼 PNG
 * @returns {Promise<{blob:Blob,width:number,height:number}>}
 */
export async function removeBackground(blob, { maxSide = 1500, onProgress } = {}) {
  const seg = await ensureSegmenter(onProgress);
  onProgress?.('사진 준비 중…', 0.80);

  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const sc = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * sc));
  const h = Math.max(1, Math.round(bmp.height * sc));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();

  onProgress?.('누끼 따는 중…', 0.85);
  await sleep(24);

  let result;
  try { result = seg.segment(cv); }
  catch (e) { result = seg.segment(document.createElement('canvas')); throw e; }

  const masks = result.confidenceMasks || [];
  if (!masks.length) { result.close?.(); throw new Error('인물을 찾지 못했어요'); }
  const mask = masks[Math.min(personIndex, masks.length - 1)];
  const mw = mask.width, mh = mask.height;
  const prob = mask.getAsFloat32Array();

  onProgress?.('테두리 다듬는 중…', 0.93);
  await sleep(12);

  // 마스크 해상도 → 원본 해상도 알파
  let alphaMask = null;
  try { alphaMask = cleanupMask(prob, mw, mh); } catch { alphaMask = null; }

  const img = cx.getImageData(0, 0, w, h);
  const px = img.data;
  let bx0 = w, by0 = h, bx1 = -1, by1 = -1;
  for (let y = 0; y < h; y++) {
    const my = Math.min(mh - 1, Math.floor((y * mh) / h));
    for (let x = 0; x < w; x++) {
      const mx = Math.min(mw - 1, Math.floor((x * mw) / w));
      const a = alphaMask ? alphaMask[my * mw + mx] : Math.round(Math.max(0, Math.min(1, (prob[my * mw + mx] - 0.3) / 0.4)) * 255);
      px[(y * w + x) * 4 + 3] = a;
      if (a > 12) {
        if (x < bx0) bx0 = x;
        if (x > bx1) bx1 = x;
        if (y < by0) by0 = y;
        if (y > by1) by1 = y;
      }
    }
  }
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  out.getContext('2d').putImageData(img, 0, 0);
  result.close?.();

  /* 인물만 남게 잘라내기 — 달력 칸에서 인물이 꽉 차게 보이도록 */
  let cropped = out;
  if (bx1 > bx0 && by1 > by0) {
    const padX = Math.round((bx1 - bx0 + 1) * 0.025) + 2;
    const padY = Math.round((by1 - by0 + 1) * 0.015) + 2;
    const cx0 = Math.max(0, bx0 - padX);
    const cy0 = Math.max(0, by0 - padY);
    const cw = Math.min(w, bx1 + padX) - cx0 + 1;
    const ch = Math.min(h, by1 + padY) - cy0 + 1;
    const area = (bx1 - bx0 + 1) * (by1 - by0 + 1) / (w * h);
    if (area > 0.02) {
      cropped = document.createElement('canvas');
      cropped.width = cw; cropped.height = ch;
      cropped.getContext('2d').drawImage(out, cx0, cy0, cw, ch, 0, 0, cw, ch);
    }
  }

  const cutBlob = await new Promise((res) => cropped.toBlob(res, 'image/png'));
  onProgress?.('완료', 1);
  return { blob: cutBlob, width: cropped.width, height: cropped.height };
}

/** 세그멘터를 미리 데워 둔다(첫 사진이 빨라진다) */
export function warmup() {
  ensureSegmenter().catch(() => {});
}
