/* ===========================================================
   cutout-engine.js — RMBG-1.4 추론 엔진 (워커/메인 공용)
   onnxruntime-web(WebAssembly, 싱글스레드)로 기기 안에서만 돈다.
   GitHub Pages 는 COOP/COEP 헤더가 없어 SharedArrayBuffer 를 못 쓰므로
   멀티스레드는 아예 시도하지 않는다.
   =========================================================== */

export const SIZE = 1024;
const MODEL_BYTES = 88217533; // 진행률 계산용

let ortPromise = null;
let session = null;
let loadingPromise = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadOrt(ortEntry, ortDir) {
  if (!ortPromise) {
    ortPromise = (async () => {
      const m = await import(/* @vite-ignore */ ortEntry);
      m.env.wasm.numThreads = 1; // 싱글스레드 (GitHub Pages 에서 안전)
      m.env.wasm.simd = true;
      m.env.wasm.proxy = false;
      m.env.wasm.wasmPaths = ortDir;
      m.env.logLevel = 'error';
      return m;
    })().catch((e) => { ortPromise = null; throw e; });
  }
  return ortPromise;
}

async function fetchModelParts(urls, onProgress) {
  const total = urls.modelBytes || MODEL_BYTES;
  const out = new Uint8Array(total);
  let off = 0;
  let last = 0;
  for (const url of urls.modelParts) {
    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`모델을 불러오지 못했어요 (${res.status})`);
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      out.set(buf, off);
      off += buf.length;
      onProgress?.(Math.min(1, off / total));
      continue;
    }
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.set(value, off);
      off += value.length;
      const now = Date.now();
      if (now - last > 80) { last = now; onProgress?.(Math.min(1, off / total)); }
    }
  }
  onProgress?.(1);
  return out.subarray(0, off);
}

/** 엔진 준비 — 최초 1회 모델(88MB)을 받아 오고, 이후엔 캐시/메모리 재사용 */
export function initEngine(urls, onProgress) {
  if (session) return Promise.resolve();
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    onProgress?.('고화질 누끼 엔진 준비 중…', 0.02);
    const m = await loadOrt(urls.ortEntry, urls.ortDir);

    onProgress?.('고화질 누끼 모델 불러오는 중… 최초 1회만 걸려요', 0.05);
    let buf = await fetchModelParts(urls, (p) =>
      onProgress?.(`고화질 누끼 모델 불러오는 중… ${Math.round(p * 100)}% (최초 1회만)`, 0.05 + p * 0.8));

    onProgress?.('누끼 엔진 켜는 중…', 0.88);
    await sleep(16);
    session = await m.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    buf = null; // 세션에 넘겼으니 참조를 놓아 메모리를 돌려준다
    onProgress?.('준비 완료', 1);
  })().catch((e) => {
    loadingPromise = null;
    session = null;
    const err = new Error(e?.message || '고화질 누끼 엔진을 켜지 못했어요');
    err.code = 'engine_load';
    throw err;
  });

  return loadingPromise;
}

export const isReady = () => !!session;

/** 1024×1024 정규화 입력(CHW float32) → 알파(1024×1024 float32) */
export async function runEngine(input) {
  if (!session) throw new Error('엔진이 준비되지 않았어요');
  const url = session.inputNames[0];
  const outName = session.outputNames[0];
  const ort = await ortPromise;
  const tensor = new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]);
  let result;
  try {
    result = await session.run({ [url]: tensor });
  } finally {
    tensor.dispose?.();
  }
  const o = result[outName];
  let mask = o.data;
  if (!(mask instanceof Float32Array)) mask = Float32Array.from(mask);
  else mask = mask.slice();
  o.dispose?.();
  return mask;
}
