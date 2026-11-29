/* ===========================================================
   app.js — OOTD 누끼 캘린더
   =========================================================== */
import {
  POSTER_W, POSTER_H, THEMES, drawPoster, renderPosterBlob, hitTest,
  weeksInMonth, daysInMonth, firstWeekday, posterHeight,
} from './poster.js';
import * as db from './db.js';
import * as cloud from './share.js';
import { holidaysFor } from './holidays.js';
import { preparePhoto, removeBackground, warmupIfCached } from './cutout.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const DEFAULT_SETTINGS = {
  title: 'Our OOTD',
  theme: 'classic',
  lang: 'en',
  showHolidays: true,
  footer: 'OOTD CALENDAR',
};

const state = {
  year: 0,
  month: 0,
  days: new Map(),
  images: new Map(),
  settings: { ...DEFAULT_SETTINGS },
  hover: null,
  preview: false,
  editor: null, // { day, rec }
  deferredPrompt: null,
  busy: false,
  // 가족 공유
  albumId: null,
  keyB64: null,        // 공유 열쇠(링크 #k=) · 이 기기 IndexedDB 에만 있다
  shareOn: false,
  viewMode: false,
  cloudSig: null,      // 마지막으로 받은 (설정+그 달) 서명 — 바뀌었을 때만 다시 그린다
  cloudDays: null,     // 보기 화면: 마지막으로 받은 달 데이터
  viewerError: null,   // 보기 화면 안내 문구(실패 등)
  lastSyncAt: 0,
  pending: new Set(),  // 못 올린 날짜 키 (오프라인 등) — 연결되면 다시 시도
};

const today = new Date();
const TODAY = { year: today.getFullYear(), month: today.getMonth() + 1, day: today.getDate() };

/* ────────────────────────── 초기화 ────────────────────────── */
async function boot() {
  const params = new URLSearchParams(location.search);
  const albumParam = (params.get('album') || '').trim();
  const linkKey = shareKeyFromHash();

  // 부모님 보기 전용 링크: 이 기기 저장소(IndexedDB)를 전혀 쓰지 않는다
  if (albumParam && params.get('mode') === 'view') {
    await bootViewer(albumParam, linkKey);
    return;
  }

  const saved = await db.getSettings().catch(() => null);
  if (saved) state.settings = { ...DEFAULT_SETTINGS, ...saved };
  applyTheme(state.settings.theme);

  state.year = TODAY.year;
  state.month = TODAY.month;

  const shareMeta = await db.getMeta('share').catch(() => null);
  if (shareMeta?.albumId) {
    state.albumId = shareMeta.albumId;
    state.keyB64 = shareMeta.key || null;
    state.shareOn = !!shareMeta.on;
  }
  if (albumParam) {
    // 함께 올리기 링크에도 열쇠(#k=)가 붙어 있어야 한다
    if (!linkKey) {
      toast('비밀 열쇠가 포함된 전체 공유 링크로 열어주세요');
      await loadMonth(state.year, state.month);
    } else {
      await adoptAlbum(albumParam, shareMeta, linkKey);
    }
  } else {
    await loadMonth(state.year, state.month);
  }

  bindEvents();
  render();
  updateMonthLabel();

  setupInstall();
  registerServiceWorker();
  startCloudPolling();
  bindShareSheet();
  syncShareButton();
  maybeUpgradeShare();

  // manifest 단축아이콘: ?action=save 로 열면 바로 PNG 저장
  if (new URLSearchParams(location.search).get('action') === 'save') {
    setTimeout(() => savePNG(), 600);
    history.replaceState(null, '', location.pathname);
  }
  window.addEventListener('resize', () => {
    resizeCanvas();
    render();
    if (draft) applyPreviewTransform();
  });
  if (document.fonts?.ready) document.fonts.ready.then(() => render());
}

function applyTheme(id) {
  const theme = THEMES[id] ? id : 'classic';
  state.settings.theme = theme;
  document.body.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEMES[theme].bg);
}

/* ────────────────────────── 데이터 ────────────────────────── */
async function loadMonth(year, month) {
  if (state.viewMode) return loadViewerMonth(year, month);
  state.days = await db.getMonth(year, month);
  await syncImages();
}

async function syncImages() {
  const alive = new Set();
  for (const [day, rec] of state.days) {
    const blob = pickBlob(rec);
    if (!blob) continue;
    alive.add(day);
    const cur = state.images.get(day);
    if (cur && cur.__src === blob) continue;
    try {
      const bmp = await createImageBitmap(blob);
      bmp.__src = blob;
      state.images.set(day, bmp);
    } catch { /* 깨진 이미지는 건너뛴다 */ }
  }
  for (const day of Array.from(state.images.keys())) {
    if (!alive.has(day)) state.images.delete(day);
  }
}

const pickBlob = (rec) => (rec.mode === 'original' ? (rec.orig || rec.cut) : (rec.cut || rec.orig));

/* ────────────────────────── 가족 공유 (클라우드) ────────────────────────── */
const shareOn = () => !!(state.shareOn && state.albumId && state.keyB64);

/** 링크의 #k=<열쇠> 읽기 (프래그먼트는 서버로 전송되지 않는다) */
function shareKeyFromHash() {
  const m = /(?:^|[#&])k=([A-Za-z0-9_-]{20,})/.exec(location.hash || '');
  return m ? m[1] : '';
}
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (rec) => `${rec.monthKey}-${pad2(rec.day)}`;

let settingsPushTimer = null;
function queueSettingsPush() {
  if (!shareOn() || state.viewMode) return;
  clearTimeout(settingsPushTimer);
  settingsPushTimer = setTimeout(() => {
    settingsPushTimer = null;
    cloud.putSettings(state.albumId, state.keyB64, state.settings)
      .then(() => { state.lastSyncAt = Date.now(); })
      .catch((e) => console.warn('공유 설정 전송 실패', e));
  }, 700);
}

async function pushDayToCloud(rec) {
  if (!shareOn() || state.viewMode) return;
  const key = dayKey(rec);
  try {
    await cloud.pushDay(state.albumId, state.keyB64, rec);
    state.pending.delete(key);
    state.lastSyncAt = Date.now();
    setShareStatus();
  } catch (e) {
    console.warn('공유 전송 실패', e);
    state.pending.add(key);
    setShareStatus('오프라인 · 연결되면 다시 올릴게요');
  }
}

async function removeDayFromCloud(rec) {
  if (!shareOn() || state.viewMode) return;
  try {
    await cloud.removeDay(state.albumId, state.keyB64, rec);
    state.pending.delete(dayKey(rec));
    state.lastSyncAt = Date.now();
    setShareStatus();
  } catch (e) {
    console.warn('공유 삭제 전파 실패', e);
    state.pending.add(dayKey(rec));
  }
}

/** 오프라인 때 못 올린 날짜를 연결되면 다시 올린다 */
async function flushPending() {
  if (!shareOn() || state.viewMode || !state.pending.size) return;
  for (const key of Array.from(state.pending)) {
    const rec = await db.getDay(key).catch(() => null);
    if (!rec) { state.pending.delete(key); continue; }
    await pushDayToCloud(rec);
  }
}

/** 원격 변경을 이 기기 기록에 합친다 (더 최근 것만) — 함께 올리기용 */
async function mergeRemoteDays(daysObj) {
  let changed = 0;
  for (const [key, rec] of Object.entries(daysObj || {})) {
    if (!rec) continue;
    const cur = await db.getDay(key).catch(() => null);
    if (rec.deleted) {
      if (cur && (rec.updatedAt || 0) > (cur.updatedAt || 0)) {
        await db.deleteDay(key);
        changed++;
      }
      continue;
    }
    if (cur && (cur.updatedAt || 0) >= (rec.updatedAt || 0)) continue;
    const [y, m] = key.split('-').map(Number);
    const localRec = {
      id: key,
      monthKey: `${y}-${pad2(m)}`,
      day: rec.day ?? Number(key.slice(8)),
      memo: rec.memo || '',
      scale: rec.scale ?? 1,
      ox: rec.ox ?? 0,
      oy: rec.oy ?? 0,
      mode: rec.mode || 'cutout',
      cut: rec.img ? await cloud.dataUrlToBlob(rec.img) : null,
      orig: null,
      updatedAt: rec.updatedAt || Date.now(),
    };
    await db.putDay(localRec);
    changed++;
  }
  return changed;
}

/** 보기 전용: 달 데이터를 메모리만으로 구성 (IndexedDB 안 씀) */
async function applyViewerDays(daysObj) {
  const prevDays = state.days;
  const prevImages = state.images;
  const days = new Map();
  const images = new Map();
  for (const rec of Object.values(daysObj || {})) {
    if (!rec || rec.deleted) continue;
    days.set(rec.day, rec);
    if (!rec.img) continue;
    const old = prevDays?.get(rec.day);
    if (old && old.img === rec.img && prevImages.has(rec.day)) {
      images.set(rec.day, prevImages.get(rec.day)); // 바뀌지 않은 사진은 다시 디코드하지 않는다
      continue;
    }
    try {
      const bmp = await createImageBitmap(await cloud.dataUrlToBlob(rec.img));
      bmp.__src = rec.img;
      images.set(rec.day, bmp);
    } catch { /* 깨진 사진은 건너뛴다 */ }
  }
  state.days = days;
  state.images = images;
  state.cloudDays = daysObj || {};
}

async function loadViewerMonth(year, month) {
  const daysObj = await cloud.fetchMonth(state.albumId, state.keyB64, year, month);
  await applyViewerDays(daysObj);
  state.cloudSig = JSON.stringify([state.cloudSettings, daysObj]);
}

/** 설정+그 달을 받아 바뀐 것만 반영. 보기·함께 올리기 공용 */
async function refreshFromCloud({ force = false } = {}) {
  if (!state.albumId || !state.keyB64 || state.busy) return false;
  try {
    const [meta, daysObj] = await Promise.all([
      cloud.fetchMeta(state.albumId, state.keyB64),
      cloud.fetchMonth(state.albumId, state.keyB64, state.year, state.month),
    ]);
    const settings = meta?.settings || null;
    const sig = JSON.stringify([settings, daysObj]);
    if (!force && sig === state.cloudSig) return false;
    state.cloudSig = sig;

    let changed = false;
    if (settings && settingsPushTimer === null) {
      state.cloudSettings = settings;
      const before = JSON.stringify(state.settings);
      state.settings = { ...DEFAULT_SETTINGS, ...settings };
      if (JSON.stringify(state.settings) !== before) {
        applyTheme(state.settings.theme);
        if (!state.viewMode) await db.putSettings(state.settings);
        changed = true;
      }
    }

    if (state.viewMode) {
      await applyViewerDays(daysObj);
      state.viewerError = null;
      changed = true;
    } else {
      const n = await mergeRemoteDays(daysObj);
      if (n) { changed = true; await loadMonth(state.year, state.month); }
    }

    if (changed) {
      state.lastSyncAt = Date.now();
      render();
      updateMonthLabel();
      flashSyncBadge();
    }
    return changed;
  } catch (e) {
    return false; // 네트워크 실패는 조용히 다음 주기에 맡긴다
  }
}

let cloudTimer = null;
function startCloudPolling() {
  if (cloudTimer) return;
  const tick = () => {
    if (document.visibilityState !== 'visible' || !state.albumId) return;
    if (state.viewMode) refreshFromCloud();
    else { flushPending(); if (state.shareOn) refreshFromCloud(); }
  };
  cloudTimer = setInterval(tick, 10000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
  });
  window.addEventListener('online', () => { flushPending(); refreshFromCloud(); });
}

function flashSyncBadge() {
  const el = $('#sync-live');
  if (!el || el.hidden) return;
  el.classList.add('fresh');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('fresh'), 2200);
}

/* ────────────────────────── 보기 전용 부트 ────────────────────────── */
async function bootViewer(albumId, key) {
  state.viewMode = true;
  state.albumId = albumId;
  state.keyB64 = key || null;
  document.body.classList.add('view-mode');
  document.title = '가족 OOTD 캘린더';
  const barTitle = document.querySelector('.bar-title');
  if (barTitle) barTitle.textContent = '가족 OOTD 캘린더';
  const live = $('#sync-live');
  if (live) live.hidden = false;

  state.year = TODAY.year;
  state.month = TODAY.month;

  bindViewerEvents();
  setupInstall();
  registerServiceWorker();
  startCloudPolling();

  const hint = $('#stage-hint');
  if (hint) hint.textContent = key ? '가족 앨범을 불러오는 중…' : '비밀 열쇠가 포함된 전체 공유 링크로 열어주세요';

  // 열쇠가 없으면 아무것도 복호화하지 않고 안내만 보여준다
  if (!key) {
    showViewerError('비밀 열쇠가 포함된 전체 공유 링크로 열어주세요', '링크의 #k= 부분까지 모두 복사해 주세요');
    return;
  }

  try {
    const [rawMeta, keys] = await Promise.all([
      cloud.fetchMetaRaw(albumId),
      cloud.fetchDayKeys(albumId).catch(() => null),
    ]);
    if (!rawMeta) {
      showViewerError('공유방을 찾을 수 없어요', '링크를 다시 확인해 주세요');
      return;
    }
    const meta = await cloud.decryptMeta(key, rawMeta);
    if (!meta) {
      showViewerError('비밀 열쇠가 포함된 전체 공유 링크로 열어주세요', '열쇠가 맞지 않아요 · 링크를 다시 복사해 주세요');
      return;
    }
    const settings = meta.settings || null;
    state.cloudSettings = settings;
    state.settings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
    applyTheme(state.settings.theme);

    // 이번 달에 사진이 없으면 가장 최근 사진이 있는 달을 보여준다
    const keysList = Object.keys(keys || {}).sort();
    const thisMonth = `${TODAY.year}-${pad2(TODAY.month)}`;
    if (keysList.length && !keysList.some((k) => k.startsWith(thisMonth))) {
      const [y, m] = keysList[keysList.length - 1].slice(0, 7).split('-').map(Number);
      state.year = y;
      state.month = m;
    }

    await loadViewerMonth(state.year, state.month);
    state.viewerError = null;
    updateMonthLabel();
    render();
  } catch (e) {
    console.error(e);
    showViewerError('가족 앨범을 불러오지 못했어요', '인터넷 연결을 확인해 주세요');
  }
}

function showViewerError(msg, tail = '') {
  state.viewerError = tail ? `${msg} · ${tail}` : msg;
  render();
  toast(msg);
}

function bindViewerEvents() {
  $('#prev').addEventListener('click', async () => { await goMonth(-1); });
  $('#next').addEventListener('click', async () => { await goMonth(1); });
  $('#btn-save').addEventListener('click', savePNG);
  $('#backdrop').addEventListener('click', closeAllSheets);
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => closeSheet(b.dataset.close)));
  window.addEventListener('resize', () => { resizeCanvas(); render(); });
  if (document.fonts?.ready) document.fonts.ready.then(() => render());
  document.addEventListener('keydown', (e) => {
    if ($('.sheet:not([hidden])')) return;
    if (e.key === 'ArrowLeft') goMonth(-1);
    if (e.key === 'ArrowRight') goMonth(1);
  });
}

/* ────────────────────────── 렌더 ────────────────────────── */
const canvas = $('#poster-canvas');
const posterEl = $('#poster');

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2.4);
  const w = Math.round(rect.width * dpr);
  const h = Math.round((rect.width / posterAspect()) * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return true;
}

/* 그 달 주 수에 맞는 포스터 비율 */
function posterAspect() {
  const rows = weeksInMonth(state.year, state.month);
  return POSTER_W / posterHeight(POSTER_W, rows);
}

function applyPosterAspect() {
  const rows = weeksInMonth(state.year, state.month);
  const h = posterHeight(POSTER_W, rows);
  posterEl.style.aspectRatio = `${POSTER_W} / ${Math.round(h)}`;
}

function model() {
  return {
    year: state.year,
    month: state.month,
    days: state.days,
    images: state.images,
    settings: state.settings,
    holidays: holidaysFor(state.year, state.month),
    hover: state.hover,
    preview: state.viewMode || state.preview || state.busy,
    today: TODAY,
  };
}

function render() {
  applyPosterAspect();
  if (!resizeCanvas()) return;
  const ctx = canvas.getContext('2d');
  drawPoster(ctx, canvas.width, canvas.height, model());
  posterEl.classList.toggle('has-photos', state.days.size > 0);
  const hint = $('#stage-hint');
  if (hint) {
    if (state.viewMode) {
      hint.textContent = state.viewerError || (state.days.size
        ? `${state.month}월 · 옷차림 ${state.days.size}장`
        : '이 달에는 아직 사진이 없어요 · 위 ‹ › 로 다른 달을 볼 수 있어요');
    } else {
      hint.textContent = state.days.size
        ? `${state.month}월에 ${state.days.size}장의 옷차림을 담았어요 · 눌러서 수정`
        : '날짜를 눌러 그날의 옷차림 사진을 넣어보세요';
    }
  }
}

function updateMonthLabel() {
  $('#month-label').textContent = `${state.year}. ${String(state.month).padStart(2, '0')}`;
}

/* ────────────────────────── 달 이동 ────────────────────────── */
async function goMonth(delta) {
  let y = state.year;
  let m = state.month + delta;
  if (m < 1) { m = 12; y -= 1; }
  if (m > 12) { m = 1; y += 1; }
  state.year = y; state.month = m;
  await loadMonth(y, m);
  updateMonthLabel();
  render();
}

async function goToday() {
  state.year = TODAY.year; state.month = TODAY.month;
  await loadMonth(state.year, state.month);
  updateMonthLabel();
  render();
}

/* ────────────────────────── 포스터 상호작용 ────────────────────────── */
function canvasPoint(ev) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((ev.clientX - rect.left) / rect.width) * canvas.width,
    y: ((ev.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function dayAt(ev) {
  const p = canvasPoint(ev);
  return hitTest(p.x, p.y, canvas.width, canvas.height, { year: state.year, month: state.month });
}

/* ────────────────────────── 편집 시트 ────────────────────────── */
const editorEl = $('#editor');
let draft = null;
let draftUrls = [];

function clearDraftUrls() {
  for (const u of draftUrls) URL.revokeObjectURL(u);
  draftUrls = [];
}
const objectUrl = (blob) => {
  const u = URL.createObjectURL(blob);
  draftUrls.push(u);
  return u;
};

async function openEditor(day) {
  const existing = state.days.get(day) || null;
  draft = existing
    ? { ...existing }
    : { day, memo: '', scale: 1, ox: 0, oy: 0, mode: 'cutout', cut: null, orig: null };
  draft.day = day;

  const wd = ['일', '월', '화', '수', '목', '금', '토'][new Date(state.year, state.month - 1, day).getDay()];
  $('#ed-title').textContent = `${state.month}월 ${day}일 (${wd})`;
  $('#ed-sub').textContent = existing
    ? '사진을 바꾸거나 배치를 조정할 수 있어요'
    : '사진을 고르면 배경을 자동으로 지워드려요';

  $('#ed-original').checked = draft.mode === 'original';
  $('#ed-scale').value = Math.round((draft.scale ?? 1) * 100);
  $('#ed-ox').value = Math.round((draft.ox ?? 0) * 100);
  $('#ed-oy').value = Math.round((draft.oy ?? 0) * 100);
  $('#ed-memo').value = draft.memo || '';
  updateSliderOutputs();

  const del = $('#ed-delete');
  if (existing) {
    del.textContent = '삭제';
    del.className = 'btn danger';
  } else {
    del.textContent = '취소';
    del.className = 'btn';
  }
  $('#ed-recut').hidden = !draft.cut;

  openSheet('editor');
  refreshEditorPreview();
  warmupIfCached();
}

function updateSliderOutputs() {
  $('#ed-scale-out').textContent = `${$('#ed-scale').value}%`;
  $('#ed-ox-out').textContent = `${$('#ed-ox').value}`;
  $('#ed-oy-out').textContent = `${$('#ed-oy').value}`;
}

function refreshEditorPreview() {
  clearDraftUrls();
  const imgEl = $('#ed-img');
  const ph = $('#ed-ph');
  const rec = draft;
  const blob = rec ? pickBlob(rec) : null;
  if (!blob) {
    imgEl.hidden = true;
    imgEl.removeAttribute('src');
    ph.hidden = false;
    $('#ed-repick').hidden = true;
    return;
  }
  imgEl.src = objectUrl(blob);
  imgEl.hidden = false;
  ph.hidden = true;
  $('#ed-repick').hidden = false;
  requestAnimationFrame(applyPreviewTransform);
}

function applyPreviewTransform() {
  const imgEl = $('#ed-img');
  const rec = draft;
  if (!rec || imgEl.hidden) return;
  const box = $('#ed-preview');
  const bw = box.clientWidth || 1;
  const cellH = bw * 0.965;             // 포스터 칸의 세로/가로 비율
  const s = rec.scale ?? 1;
  imgEl.style.height = `${1.10 * s * bw}px`;
  imgEl.style.left = `calc(50% + ${(rec.ox ?? 0) * 100}%)`;
  imgEl.style.bottom = `${(rec.oy ?? 0) * cellH}px`;
}

function edBusy(on, label, ratio) {
  state.busy = on;
  const bar = $('#ed-progress');
  if (on) {
    bar.hidden = false;
    if (label) $('#ed-progress-label').textContent = label;
    if (typeof ratio === 'number') $('#ed-progress-fill').style.width = `${Math.max(4, Math.round(ratio * 100))}%`;
  } else {
    bar.hidden = true;
  }
  // 처리 중엔 '사진 바꾸기'를 감춘다 (진행률 문구와 겹치고, 중간에 사진이 바뀌면 엉키기 때문)
  if (on) $('#ed-repick').hidden = true;
  $('#ed-save').disabled = on;
  $('#ed-save').style.opacity = on ? 0.5 : 1;
  render();
}

async function handleFile(file) {
  if (!file) return;
  edBusy(true, '사진 준비 중…', 0.02);
  try {
    const norm = await preparePhoto(file, 1600);
    draft.orig = norm.blob;
    draft.cut = null;
    draft.mode = 'cutout';
    draft.scale = 1; draft.ox = 0; draft.oy = 0;
    refreshEditorPreview();
    applyPreviewTransform();
    if ($('#ed-original').checked) {
      await applyOriginalMode();
    } else {
      await runCut();
    }
  } catch (err) {
    console.error(err);
    toast('사진을 불러오지 못했어요. 다른 사진으로 해보세요.');
  } finally {
    edBusy(false);
    refreshEditorPreview();
  }
}

async function applyOriginalMode() {
  draft.mode = 'original';
  $('#ed-recut').hidden = !draft.cut;
  refreshEditorPreview();
}

async function runCut() {
  if (!draft.orig) { toast('먼저 사진을 골라주세요'); return; }
  edBusy(true, '고화질 누끼 엔진 준비 중…', 0.04);
  try {
    const res = await removeBackground(draft.orig, {
      onProgress: (label, ratio) => edBusy(true, label, ratio),
    });
    draft.cut = res.blob;
    draft.mode = 'cutout';
    $('#ed-original').checked = false;
    $('#ed-recut').hidden = false;
    edBusy(true, '완료', 1);
    await new Promise((r) => setTimeout(r, 160));
  } catch (err) {
    console.error(err);
    draft.mode = 'original';
    $('#ed-original').checked = true;
    toast(err && err.code === 'engine_load'
      ? '고화질 누끼 모델을 불러오지 못했어요. 인터넷 연결 확인 후 다시 시도해 주세요'
      : '이 사진은 자동 누끼가 어려워 배경을 유지했어요');
  } finally {
    edBusy(false);
    refreshEditorPreview();
    applyPreviewTransform();
  }
}

async function saveEditor() {
  if (!draft) return;
  const day = draft.day;
  const rec = {
    id: db.dayId(state.year, state.month, day),
    monthKey: db.monthKeyOf(state.year, state.month),
    day,
    memo: ($('#ed-memo').value || '').trim().slice(0, 20),
    scale: Number($('#ed-scale').value) / 100,
    ox: Number($('#ed-ox').value) / 100,
    oy: Number($('#ed-oy').value) / 100,
    mode: draft.mode,
    cut: draft.cut || null,
    orig: draft.orig || null,
    updatedAt: Date.now(),
  };
  const hasPhoto = !!(rec.cut || rec.orig);
  if (!hasPhoto && !rec.memo) {
    toast('사진이나 메모를 넣어주세요');
    return;
  }
  await db.putDay(rec);
  if (state.images.has(day)) { state.images.delete(day); }
  state.days.set(day, rec);
  if (hasPhoto) {
    try {
      const bmp = await createImageBitmap(pickBlob(rec));
      bmp.__src = pickBlob(rec);
      state.images.set(day, bmp);
    } catch { /* ignore */ }
  }
  closeSheet('editor');
  render();
  toast(hasPhoto
    ? (rec.mode === 'cutout' ? '누끼 사진을 넣었어요' : '사진을 넣었어요')
    : '메모를 저장했어요');
  if (shareOn()) pushDayToCloud(rec);
}

async function deleteEditor() {
  if (!draft) return;
  const day = draft.day;
  const rec = state.days.get(day);
  if (!rec) { closeSheet('editor'); return; }  if (!confirm(`${state.month}월 ${day}일의 사진과 메모를 지울까요?`)) return;
  await db.deleteDay(rec.id);
  state.days.delete(day);
  state.images.delete(day);
  closeSheet('editor');
  render();
  toast('지웠어요');
  if (shareOn()) removeDayFromCloud(rec);
}

/* ────────────────────────── 가족 공유 시트 ────────────────────────── */

/** `?album=` 함께 올리기 링크로 들어온 기기를 공유방에 연결한다 */
async function adoptAlbum(albumId, shareMeta, key) {
  const isNew = shareMeta?.albumId !== albumId;
  let remote = null;
  try {
    remote = await cloud.fetchAlbum(albumId, key);
  } catch (e) {
    console.warn(e);
    if (e?.code === 'key') {
      toast('비밀 열쇠가 포함된 전체 공유 링크로 열어주세요');
      await loadMonth(state.year, state.month);
      return;
    }
    toast('공유방에 연결하지 못했어요 · 인터넷 연결을 확인해 주세요');
  }

  if (isNew && remote?.days) {
    const local = await db.allDays().catch(() => []);
    const remoteCount = Object.keys(remote.days).length;
    if (local.length && remoteCount) {
      const ok = confirm(
        `이 기기에 이미 ${local.length}일치 기록이 있어요.\n` +
        '가족 공유방의 기록과 합칠까요? (겹치는 날짜는 최근 것 사용)'
      );
      if (!ok) {
        state.year = TODAY.year;
        state.month = TODAY.month;
        await loadMonth(state.year, state.month);
        return;
      }
    }
  }

  state.albumId = albumId;
  state.keyB64 = key;
  state.shareOn = true;
  await db.putMeta('share', { albumId, on: true, key, joinedAt: Date.now() });

  if (remote?.settings) {
    state.settings = { ...DEFAULT_SETTINGS, ...remote.settings };
    applyTheme(state.settings.theme);
    await db.putSettings(state.settings);
  }
  if (remote?.days) await mergeRemoteDays(remote.days);

  state.year = TODAY.year;
  state.month = TODAY.month;
  await loadMonth(state.year, state.month);
  if (isNew) toast('가족 공유방에 연결했어요');
}

/** 예전(평문 공유) 방식으로 켜 둔 공유방을 암호 방식으로 다시 올린다 */
async function maybeUpgradeShare() {
  if (!state.shareOn || !state.albumId || state.keyB64) return;
  try {
    state.keyB64 = cloud.newShareKey();
    await db.putMeta('share', { albumId: state.albumId, on: true, key: state.keyB64, createdAt: Date.now() });
    await cloud.ensureAlbum(state.albumId, state.keyB64, state.settings);
    const recs = (await db.allDays().catch(() => [])).filter((r) => pickBlob(r));
    if (recs.length) await cloud.pushDays(state.albumId, state.keyB64, recs);
    await cloud.putSettings(state.albumId, state.keyB64, state.settings);
    syncShareUI();
    toast('공유를 암호화 방식으로 다시 올렸어요 · 링크를 새로 보내주세요');
  } catch (e) {
    console.warn('공유 암호화 이전 실패', e);
  }
}

function syncShareButton() {
  const btn = $('#btn-share');
  if (!btn) return;
  btn.classList.toggle('on', shareOn());
  btn.title = shareOn() ? '가족 공유 켜짐' : '가족과 공유하기';
}

function setShareStatus(msg) {
  const el = $('#sh-status');
  if (!el) return;
  if (msg) { el.textContent = msg; return; }
  const at = state.lastSyncAt;
  el.textContent = at
    ? `마지막 동기화 ${new Date(at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`
    : '아직 올리지 않았어요';
}

function syncShareUI() {
  const on = shareOn();
  const sw = $('#sh-on');
  if (sw) sw.checked = on;
  $('#sh-on-body').hidden = !on;
  $('#sh-off-body').hidden = on;
  if (on) {
    $('#sh-view-link').value = cloud.viewLink(state.albumId, state.keyB64);
    $('#sh-edit-link').value = cloud.editLink(state.albumId, state.keyB64);
  }
  setShareStatus();
  syncShareButton();
}

async function enableShare() {
  if (!state.albumId) state.albumId = cloud.newAlbumId();
  // 열쇠는 이 기기에만 저장되고 링크의 #k= 로만 가족에게 간다
  if (!state.keyB64) state.keyB64 = cloud.newShareKey();
  state.shareOn = true;
  await db.putMeta('share', { albumId: state.albumId, on: true, key: state.keyB64, createdAt: Date.now() });
  syncShareUI();
  try {
    await cloud.ensureAlbum(state.albumId, state.keyB64, state.settings);
    state.lastSyncAt = Date.now();
    toast('가족 공유를 켰어요 · 링크를 복사해 보내세요');
  } catch (e) {
    console.warn(e);
    toast('공유방을 만들지 못했어요 · 인터넷 연결을 확인해 주세요');
  }
  setShareStatus();
}

async function disableShare() {
  state.shareOn = false;
  await db.putMeta('share', { albumId: state.albumId, on: false, key: state.keyB64 });
  syncShareUI();
  toast('공유를 껐어요 · 이미 보낸 링크는 열려 있어요');
}

async function copyLink(inputSel, okMsg) {
  const input = $(inputSel);
  const text = input?.value || '';
  if (!text) return;
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { ok = false; }
  if (!ok) {
    try {
      input.removeAttribute('readonly');
      input.select();
      input.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
      input.setAttribute('readonly', '');
      input.blur();
    } catch { ok = false; }
  }
  toast(ok ? okMsg : '복사하지 못했어요 · 링크를 길게 눌러 복사해 주세요');
}

async function syncAllToCloud() {
  if (!shareOn()) return;
  const btn = $('#sh-sync-all');
  const recs = await db.allDays().catch(() => []);
  const withPhoto = recs.filter((r) => pickBlob(r));
  if (!withPhoto.length) { toast('이 기기에 올릴 사진이 없어요'); return; }
  btn.disabled = true;
  const label = btn.textContent;
  try {
    await cloud.putSettings(state.albumId, state.keyB64, state.settings);
    const { count, bytes } = await cloud.pushDays(state.albumId, state.keyB64, withPhoto, (done, total) => {
      btn.textContent = `올리는 중… ${done}/${total}`;
    });
    state.lastSyncAt = Date.now();
    setShareStatus(`사진 ${count}장 · 약 ${Math.max(1, Math.round(bytes / 1024))}KB 올렸어요`);
    toast(`가족 공유방에 사진 ${count}장을 올렸어요`);
  } catch (e) {
    console.warn(e);
    setShareStatus('올리지 못했어요 · 잠시 뒤 다시 시도해 주세요');
    toast('사진을 올리지 못했어요 · 인터넷 연결을 확인해 주세요');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function bindShareSheet() {
  const btn = $('#btn-share');
  if (btn) btn.addEventListener('click', () => { openSheet('share'); syncShareUI(); });
  const btnSet = $('#set-share');
  if (btnSet) btnSet.addEventListener('click', () => { closeSheet('settings'); openSheet('share'); syncShareUI(); });

  $('#sh-on').addEventListener('change', async (e) => {
    if (e.target.checked) await enableShare();
    else await disableShare();
  });
  $('#sh-copy-view').addEventListener('click', () => copyLink('#sh-view-link', '👀 부모님 보기 전용 링크를 복사했어요'));
  $('#sh-copy-edit').addEventListener('click', () => copyLink('#sh-edit-link', '✏️ 함께 올리기 링크를 복사했어요'));
  $('#sh-open-view').addEventListener('click', () => {
    if (state.albumId) window.open(cloud.viewLink(state.albumId, state.keyB64), '_blank', 'noopener');
  });
  $('#sh-sync-all').addEventListener('click', syncAllToCloud);
  $('#sh-close').addEventListener('click', () => closeSheet('share'));
  if (navigator.share && $('#sh-native')) {
    $('#sh-native').hidden = false;
    $('#sh-native').addEventListener('click', () => {
      navigator.share({
        title: '우리 가족 OOTD 캘린더',
        text: '우리 가족 옷차림 달력이에요. 링크를 누르면 바로 보여요.',
        url: cloud.viewLink(state.albumId, state.keyB64),
      }).catch(() => {});
    });
  }
}

/* ────────────────────────── 시트 열고 닫기 ────────────────────────── */
function openSheet(name) {
  const sheet = document.getElementById(name);
  $('#backdrop').hidden = false;
  sheet.hidden = false;
  if (name === 'settings') syncSettingsUI();
  document.body.style.overflow = 'hidden';
}

function closeSheet(name) {
  const sheet = document.getElementById(name);
  if (sheet) sheet.hidden = true;
  if (name === 'editor') { clearDraftUrls(); draft = null; }
  const anyOpen = $$('.sheet').some((s) => !s.hidden);
  if (!anyOpen) {
    $('#backdrop').hidden = true;
    document.body.style.overflow = '';
  }
}

function closeAllSheets() {
  $$('.sheet').forEach((s) => { s.hidden = true; });
  $('#backdrop').hidden = true;
  document.body.style.overflow = '';
  clearDraftUrls();
  draft = null;
}

/* ────────────────────────── 설정 ────────────────────────── */
function syncSettingsUI() {
  $('#set-title-input').value = state.settings.title || '';
  $('#set-holidays').checked = state.settings.showHolidays !== false;
  $$('#set-lang button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === state.settings.lang)));
  renderThemeChips();
}

function renderThemeChips() {
  const row = $('#set-theme');
  row.innerHTML = '';
  for (const t of Object.values(THEMES)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'theme-chip';
    b.setAttribute('aria-pressed', String(state.settings.theme === t.id));
    b.innerHTML = `<span class="sw" style="background:${t.sw}"></span><span>${t.name}</span>`;
    b.addEventListener('click', async () => {
      applyTheme(t.id);
      await db.putSettings(state.settings);
      queueSettingsPush();
      renderThemeChips();
      render();
    });
    row.appendChild(b);
  }
}

async function saveSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  await db.putSettings(state.settings);
  render();
  queueSettingsPush();
}

/* ────────────────────────── PNG 저장 ────────────────────────── */
async function savePNG() {
  if (state.busy) return;
  const btn = $('#btn-save');
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = '만드는 중…';
  state.busy = true;
  render();
  try {
    if (!state.viewMode) await syncImages();
    const blob = await renderPosterBlob(model());
    if (!blob) throw new Error('이미지를 만들지 못했어요');
    const name = `OOTD-${state.year}-${String(state.month).padStart(2, '0')}.png`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    setTimeout(() => URL.revokeObjectURL(url), 20000);
    toast(isIOS
      ? 'PNG를 저장했어요 · 파일 앱의 다운로드에서 확인하세요'
      : 'PNG 저장 완료 · 다운로드 폴더에서 확인하세요');
  } catch (err) {
    console.error(err);
    toast('PNG를 만들지 못했어요. 사진을 줄여서 다시 시도해 주세요');
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.innerHTML = label;
    render();
  }
}

/* ────────────────────────── 미리보기 ────────────────────────── */
function togglePreview(on) {
  state.preview = on ?? !state.preview;
  document.body.classList.toggle('preview', state.preview);
  if (!state.preview) { render(); }
  else {
    // 미리보기에서는 화면에 맞춰 다시 그린다
    requestAnimationFrame(() => { resizeCanvas(); render(); });
  }
}

/* ────────────────────────── PWA 설치 ────────────────────────── */
function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function setupInstall() {
  const banner = $('#install-banner');
  const dismissed = sessionStorage.getItem('ootd-install-dismissed') === '1';
  if (!isStandalone() && !dismissed) banner.hidden = false;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPrompt = e;
    const native = $('#ig-native');
    if (native) native.hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    banner.hidden = true;
    toast('홈 화면에 추가했어요');
  });

  $('#btn-install').addEventListener('click', () => {
    if (state.deferredPrompt) return promptInstall();
    openSheet('install-guide');
  });
  $('#ib-how').addEventListener('click', () => openSheet('install-guide'));
  $('#ib-close').addEventListener('click', () => {
    banner.hidden = true;
    sessionStorage.setItem('ootd-install-dismissed', '1');
  });
  $('#ig-native')?.addEventListener('click', promptInstall);

  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  if (ios) $('#guide-android').style.display = 'none';
  else $('#guide-ios').style.display = 'none';
}

async function promptInstall() {
  if (!state.deferredPrompt) return;
  state.deferredPrompt.prompt();
  try { await state.deferredPrompt.userChoice; } catch { /* ignore */ }
  state.deferredPrompt = null;
  closeSheet('install-guide');
}

/* ────────────────────────── 서비스 워커 ────────────────────────── */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  const register = () => {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .catch((e) => console.warn('SW 등록 실패', e));
    // 누끼 모델(수십 MB)이 브라우저 저장소 정리로 날아가지 않게
    navigator.storage?.persist?.().catch(() => {});
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

/* ────────────────────────── 토스트 ────────────────────────── */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

/* ────────────────────────── 이벤트 ────────────────────────── */
function bindEvents() {
  $('#prev').addEventListener('click', () => goMonth(-1));
  $('#next').addEventListener('click', () => goMonth(1));
  $('#btn-today').addEventListener('click', goToday);
  $('#month-label').addEventListener('click', goToday);
  $('#btn-save').addEventListener('click', savePNG);
  $('#btn-preview').addEventListener('click', () => togglePreview());
  $('#btn-theme').addEventListener('click', async () => {
    const ids = Object.keys(THEMES);
    const next = ids[(ids.indexOf(state.settings.theme) + 1) % ids.length];
    applyTheme(next);
    await db.putSettings(state.settings);
    queueSettingsPush();
    render();
    toast(`${THEMES[next].name} 테마`);
  });
  $('#btn-settings').addEventListener('click', () => openSheet('settings'));

  // 미리보기 종료 버튼(동적)
  const exit = document.createElement('button');
  exit.className = 'preview-exit';
  exit.textContent = '닫기';
  exit.addEventListener('click', () => togglePreview(false));
  document.body.appendChild(exit);

  // 포스터 클릭 / 호버
  canvas.addEventListener('click', (ev) => {
    if (state.preview) { togglePreview(false); return; }
    const d = dayAt(ev);
    if (d) openEditor(d);
  });
  if (window.matchMedia('(hover: hover)').matches) {
    canvas.addEventListener('mousemove', (ev) => {
      const d = dayAt(ev);
      if (d !== state.hover) {
        state.hover = d;
        canvas.style.cursor = d ? 'pointer' : 'default';
        render();
      }
    });
    canvas.addEventListener('mouseleave', () => {
      if (state.hover !== null) { state.hover = null; render(); }
    });
  }

  // 시트 닫기
  $('#backdrop').addEventListener('click', closeAllSheets);
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => closeSheet(b.dataset.close)));

  // 편집 시트
  $('#ed-ph').addEventListener('click', () => $('#ed-file').click());
  $('#ed-repick').addEventListener('click', () => $('#ed-file').click());
  $('#ed-file').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) handleFile(f);
  });
  $('#ed-original').addEventListener('change', async (e) => {
    if (e.target.checked) {
      if (!draft?.orig) { toast('먼저 사진을 골라주세요'); e.target.checked = false; return; }
      await applyOriginalMode();
      applyPreviewTransform();
    } else {
      if (!draft?.cut) { await runCut(); }
      else { draft.mode = 'cutout'; refreshEditorPreview(); applyPreviewTransform(); }
    }
  });
  $('#ed-recut').addEventListener('click', runCut);
  for (const id of ['ed-scale', 'ed-ox', 'ed-oy']) {
    $(`#${id}`).addEventListener('input', () => {
      if (!draft) return;
      draft.scale = Number($('#ed-scale').value) / 100;
      draft.ox = Number($('#ed-ox').value) / 100;
      draft.oy = Number($('#ed-oy').value) / 100;
      updateSliderOutputs();
      applyPreviewTransform();
    });
  }
  $('#ed-memo').addEventListener('input', () => { if (draft) draft.memo = $('#ed-memo').value; });
  $$('#ed-chips button').forEach((b) => b.addEventListener('click', () => {
    $('#ed-memo').value = b.textContent;
    if (draft) draft.memo = b.textContent;
  }));
  $('#ed-save').addEventListener('click', saveEditor);
  $('#ed-delete').addEventListener('click', deleteEditor);

  // 설정 시트
  $('#set-title-input').addEventListener('input', (e) => {
    state.settings.title = e.target.value;
    render();
  });
  $('#set-title-input').addEventListener('change', () => saveSettings({}));
  $('#set-holidays').addEventListener('change', (e) => saveSettings({ showHolidays: e.target.checked }));
  $$('#set-lang button').forEach((b) => b.addEventListener('click', async () => {
    await saveSettings({ lang: b.dataset.lang });
    syncSettingsUI();
  }));
  $('#set-export').addEventListener('click', async () => {
    try {
      const data = await db.exportBackup();
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `ootd-calendar-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast('백업 파일을 저장했어요');
    } catch (e) { console.error(e); toast('백업에 실패했어요'); }
  });
  $('#set-import-file').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const json = JSON.parse(await f.text());
      const n = await db.importBackup(json);
      state.settings = { ...DEFAULT_SETTINGS, ...(await db.getSettings() || {}) };
      applyTheme(state.settings.theme);
      await loadMonth(state.year, state.month);
      render();
      syncSettingsUI();
      toast(`${n}일치 사진을 불러왔어요`);
    } catch (err) {
      console.error(err);
      toast('불러오지 못했어요 · 백업 파일인지 확인해 주세요');
    }
  });

  // 키보드
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.preview) return togglePreview(false);
      closeAllSheets();
    }
    const anySheet = $$('.sheet').some((s) => !s.hidden);
    if (anySheet || state.preview) return;
    if (e.key === 'ArrowLeft') goMonth(-1);
    if (e.key === 'ArrowRight') goMonth(1);
  });
}

/* 시작 */
boot().catch((e) => {
  console.error(e);
  toast('앱을 불러오지 못했어요');
});
