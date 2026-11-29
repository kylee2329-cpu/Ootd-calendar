/* ===========================================================
   cutout-worker.js — 누끼 추론을 메인 스레드 밖에서 돌린다.
   (추론 중에도 화면·진행률이 멈추지 않고, iOS 가 페이지를
    응답 없음으로 정리하는 일도 막는다)
   =========================================================== */
import { initEngine, runEngine } from './cutout-engine.js';

let urls = null;

self.onmessage = async (e) => {
  const msg = e.data || {};
  const { id } = msg;

  if (msg.type === 'init') {
    urls = msg.urls;
    try {
      await initEngine(urls, (label, ratio) => self.postMessage({ type: 'progress', id, label, ratio }));
      self.postMessage({ type: 'ready', id });
    } catch (err) {
      self.postMessage({ type: 'error', id, code: err?.code || 'engine_load', message: String(err?.message || err) });
    }
    return;
  }

  if (msg.type === 'run') {
    try {
      if (msg.urls) urls = msg.urls;
      if (!urls) throw Object.assign(new Error('엔진이 준비되지 않았어요'), { code: 'engine_load' });
      await initEngine(urls, (label, ratio) => self.postMessage({ type: 'progress', id, label, ratio }));
      self.postMessage({ type: 'progress', id, label: '머리카락까지 정밀하게 따는 중…', ratio: 0.92 });
      const mask = await runEngine(msg.input);
      self.postMessage({ type: 'result', id, mask }, [mask.buffer]);
    } catch (err) {
      self.postMessage({ type: 'error', id, code: err?.code || 'run_fail', message: String(err?.message || err) });
    }
    return;
  }
};
