/* ===========================================================
   app.js — OOTD 누끼 캘린더
   =========================================================== */
import {
  POSTER_W, POSTER_H, THEMES, drawPoster, renderPosterBlob, hitTest,
  weeksInMonth, daysInMonth, firstWeekday, posterHeight,
} from './poster.js';
import * as db from './db.js';
import { holidaysFor } from './holidays.js';
import { preparePhoto, removeBackground, warmup } from './cutout.js';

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
};

const today = new Date();
const TODAY = { year: today.getFullYear(), month: today.getMonth() + 1, day: today.getDate() };

/* ────────────────────────── 초기화 ────────────────────────── */
async function boot() {
  const saved = await db.getSettings().catch(() => null);
  if (saved) state.settings = { ...DEFAULT_SETTINGS, ...saved };
  applyTheme(state.settings.theme);

  state.year = TODAY.year;
  state.month = TODAY.month;
  await loadMonth(state.year, state.month);

  bindEvents();
  render();
  updateMonthLabel();

  setupInstall();
  registerServiceWorker();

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
    preview: state.preview || state.busy,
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
    hint.textContent = state.days.size
      ? `${state.month}월에 ${state.days.size}장의 옷차림을 담았어요 · 눌러서 수정`
      : '날짜를 눌러 그날의 옷차림 사진을 넣어보세요';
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
  warmup();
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
  edBusy(true, '누끼 엔진 준비 중…', 0.04);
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
    toast('이 사진은 자동 누끼가 어려워 배경을 유지했어요');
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
    await syncImages();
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
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW 등록 실패', e));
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
