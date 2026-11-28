/* ===========================================================
   poster.js — 포스터 렌더러 (화면 표시 · PNG 내보내기 공용)
   하나의 그리기 코드로 화면과 2160×2700 고화질 PNG를 모두 만든다.
   =========================================================== */

export const POSTER_W = 2160;
export const POSTER_H = 2700;

const FONT_STACK = '"Helvetica Neue", Helvetica, Arial, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", "Noto Sans CJK KR", sans-serif';
const font = (weight, size, extra = '') => `${weight} ${size}px ${extra}${FONT_STACK}`;

export const THEMES = {
  classic: {
    id: 'classic', name: '클래식 화이트', sw: '#ffffff',
    bg: '#ffffff', ink: '#141414', inkSoft: '#3f3f3f', inkMute: '#a3a3a3',
    line: 'rgba(20,20,20,0.80)', lineSoft: 'rgba(20,20,20,0.13)',
    accent: '#b23a2f', hover: 'rgba(20,20,20,0.045)', todayTint: 'rgba(20,20,20,0.05)',
  },
  cream: {
    id: 'cream', name: '웜 크림', sw: '#f7f1e6',
    bg: '#f7f1e6', ink: '#2a2018', inkSoft: '#4b3d2e', inkMute: '#a8977f',
    line: 'rgba(42,32,24,0.72)', lineSoft: 'rgba(42,32,24,0.13)',
    accent: '#a4552f', hover: 'rgba(120,86,45,0.07)', todayTint: 'rgba(120,86,45,0.07)',
  },
  pastel: {
    id: 'pastel', name: '파스텔', sw: 'linear-gradient(135deg,#eae6ff,#dff3ea)',
    bg: '#f6f4fd', ink: '#2b2340', inkSoft: '#4a4166', inkMute: '#a29bb8',
    line: 'rgba(43,35,64,0.62)', lineSoft: 'rgba(43,35,64,0.12)',
    accent: '#8a5cc9', hover: 'rgba(120,90,200,0.07)', todayTint: 'rgba(120,90,200,0.08)',
  },
};

export const MONTH_EN = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
export const DOW_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
export const DOW_KO = ['일', '월', '화', '수', '목', '금', '토'];

export const daysInMonth = (y, m) => new Date(y, m, 0).getDate();
export const firstWeekday = (y, m) => new Date(y, m - 1, 1).getDay();
export const weeksInMonth = (y, m) => Math.ceil((firstWeekday(y, m) + daysInMonth(y, m)) / 7);

/* 레이아웃: 모든 값을 포스터 폭(W) 기준 비율로 계산해 어떤 해상도에서도 동일한 비례.
   포스터 높이는 그 달의 주 수(rows)에 맞춰 정해진다 — 5주·6주 모두 아래가 비지 않게. */
export function metrics(W, rows) {
  const pad = W * 0.080;
  const numSize = W * 0.207;
  const headTop = pad * 0.34;
  const headH = numSize * 0.80;
  const subSize = W * 0.0162;
  const subH = subSize * 3.0;
  const dowSize = W * 0.0182;
  const dowH = dowSize * 2.6;
  const cellW = (W - pad * 2) / 7;
  const cellH = cellW * 0.965;
  const gridW = cellW * 7;
  const gridH = cellH * rows;
  const footSize = W * 0.0122;
  const footH = footSize * 3.0;
  const gapBeforeGrid = W * 0.016;
  const gridTop = headTop + headH + subH + dowH + gapBeforeGrid;
  const H = gridTop + gridH + footH + pad * 0.34;
  return {
    pad, numSize, headTop, headH, subSize, subH, dowSize, dowH,
    cellW, cellH, rows, gridW, gridH,
    gridLeft: pad, gridTop, footSize, footH, H,
  };
}

export const posterHeight = (W, rows) => metrics(W, rows).H;

/* 이전 이름 호환 */
export function layout(W, H, rows) {
  void H;
  return metrics(W, rows);
}

function setSpacing(ctx, px) {
  if ('letterSpacing' in ctx) ctx.letterSpacing = px + 'px';
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ─────────────────────────── 메인 ─────────────────────────── */
export function drawPoster(ctx, W, H, model) {
  const { year, month, days, images, settings, hover, preview, today } = model;
  const theme = THEMES[settings.theme] || THEMES.classic;
  const rows = weeksInMonth(year, month);
  const L = layout(W, H, rows);
  const lang = settings.lang || 'en';

  ctx.save();
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  /* ── 헤더: 큰 월 숫자 ── */
  ctx.fillStyle = theme.ink;
  ctx.font = font(800, L.numSize);
  setSpacing(ctx, -L.numSize * 0.045);
  const numStr = String(month);
  const numW = ctx.measureText(numStr).width;
  const numBaseline = L.headTop + L.headH * 0.94;
  ctx.fillText(numStr, L.pad, numBaseline);
  setSpacing(ctx, 0);

  /* ── 세로 구분선 ── */
  const ruleX = L.pad + numW + W * 0.032;
  ctx.strokeStyle = theme.line;
  ctx.lineWidth = Math.max(1, W * 0.0016);
  ctx.beginPath();
  ctx.moveTo(ruleX, L.headTop + L.headH * 0.02);
  ctx.lineTo(ruleX, L.headTop + L.headH * 0.98);
  ctx.stroke();

  /* ── 월 / 연도 ── */
  const rightX = W - L.pad;
  const monthSize = W * 0.057;
  ctx.textAlign = 'right';
  ctx.fillStyle = theme.ink;
  ctx.font = font(600, monthSize);
  setSpacing(ctx, -monthSize * 0.012);
  const monthLabel = lang === 'ko' ? `${month}월` : MONTH_EN[month - 1];
  const yearLabel = lang === 'ko' ? `${year}년` : String(year);
  const mLines = (() => {
    // 두 줄(월/연도)의 폭이 서로 다르면 오른쪽 정렬로 자연스럽게 맞춘다
    const wm = ctx.measureText(monthLabel).width;
    const wy = ctx.measureText(yearLabel).width;
    return Math.max(wm, wy);
  })();
  const monthBaseline = L.headTop + L.headH * 0.52;
  const yearBaseline = L.headTop + L.headH * 1.0;
  ctx.fillText(monthLabel, rightX, monthBaseline);
  ctx.fillText(yearLabel, rightX, yearBaseline);
  setSpacing(ctx, 0);

  /* 숫자와 월 사이 최소 간격 확보 (좁은 폭에서 겹침 방지) */
  void mLines;

  /* ── 서브 라인: 제목 · 공휴일 ── */
  const subY = L.headTop + L.headH + L.subH * 0.80;
  const title = (settings.title || 'Our OOTD').trim();
  const hols = settings.showHolidays === false ? [] : (model.holidays || []);
  ctx.font = font(600, L.subSize);
  setSpacing(ctx, L.subSize * 0.14);
  const titleW = title ? ctx.measureText(title).width : 0;
  const holText = hols.length
    ? hols.map(h => `${h.day} ${h.name}`).join(' · ')
    : '';
  const sepW = holText ? ctx.measureText('  ').width : 0;
  const holW = holText ? ctx.measureText(holText).width : 0;
  const totalW = titleW + sepW + holW;
  let sx = (W - totalW) / 2;
  ctx.textAlign = 'left';
  if (title) {
    ctx.fillStyle = theme.inkSoft;
    ctx.fillText(title, sx, subY);
    sx += titleW;
  }
  if (holText) {
    ctx.fillStyle = theme.inkMute;
    ctx.fillText('  ', sx, subY);
    sx += sepW;
    ctx.fillStyle = theme.accent;
    ctx.fillText(holText, sx, subY);
  }
  setSpacing(ctx, 0);

  /* ── 요일 헤더 ── */
  const dowBaseline = L.gridTop - L.dowH * 0.42;
  ctx.font = font(600, L.dowSize);
  setSpacing(ctx, L.dowSize * 0.09);
  ctx.textAlign = 'center';
  ctx.fillStyle = theme.inkSoft;
  for (let i = 0; i < 7; i++) {
    const label = lang === 'ko' ? DOW_KO[i] : DOW_EN[i];
    ctx.fillText(label, L.gridLeft + L.cellW * (i + 0.5), dowBaseline);
  }
  setSpacing(ctx, 0);

  /* 요일 아래 얇은 선 */
  ctx.strokeStyle = theme.lineSoft;
  ctx.lineWidth = Math.max(1, W * 0.0009);
  ctx.beginPath();
  ctx.moveTo(L.gridLeft, L.gridTop - L.dowH * 0.02);
  ctx.lineTo(L.gridLeft + L.gridW, L.gridTop - L.dowH * 0.02);
  ctx.stroke();

  /* ── 셀 배경(오늘/호버) ── */
  const todayDay = (today && today.year === year && today.month === month) ? today.day : null;
  for (let d = 1; d <= daysInMonth(year, month); d++) {
    const { x, y } = cellOrigin(L, d, year, month);
    if (d === todayDay && !preview) {
      ctx.fillStyle = theme.todayTint;
      ctx.fillRect(x, y, L.cellW, L.cellH);
    }
    if (hover === d && !preview) {
      ctx.fillStyle = theme.hover;
      ctx.fillRect(x, y, L.cellW, L.cellH);
    }
  }

  /* ── 그리드 선 (사진보다 먼저: 사진이 선을 덮는다) ── */
  ctx.strokeStyle = theme.line;
  ctx.lineWidth = Math.max(1, W * 0.0012);
  ctx.beginPath();
  for (let r = 0; r <= rows; r++) {
    const yy = L.gridTop + L.cellH * r;
    ctx.moveTo(L.gridLeft, yy);
    ctx.lineTo(L.gridLeft + L.gridW, yy);
  }
  for (let c = 0; c <= 7; c++) {
    const xx = L.gridLeft + L.cellW * c;
    ctx.moveTo(xx, L.gridTop);
    ctx.lineTo(xx, L.gridTop + L.gridH);
  }
  ctx.stroke();

  /* ── 날짜 숫자 (선언: 사진을 그린 뒤 맨 위에 그린다) ── */
  const holSet = new Set((model.holidays || []).map(h => h.day));
  const dateSize = L.cellW * 0.145;
  ctx.font = font(500, dateSize);
  setSpacing(ctx, 0);
  ctx.textAlign = 'left';
  const lastDay = daysInMonth(year, month);

  /* ── 사진 ── */
  ctx.save();
  ctx.beginPath();
  const clipIn = W * 0.016;
  const topRoom = W * 0.010;
  ctx.rect(L.gridLeft - clipIn, L.gridTop - topRoom, L.gridW + clipIn * 2, L.gridH + topRoom + W * 0.02);
  ctx.clip();
  for (let d = 1; d <= lastDay; d++) {
    const rec = days.get(d);
    if (!rec) continue;
    const img = images.get(d);
    if (!img || !img.width) continue;
    const { x, y } = cellOrigin(L, d, year, month);
    const ar = img.width / img.height;
    const baseH = L.cellH * 1.10;
    const h = baseH * (rec.scale || 1);
    const w = h * ar;
    const cx = x + L.cellW / 2 + (rec.ox || 0) * L.cellW;
    const bottom = y + L.cellH * 1.005 + (rec.oy || 0) * L.cellH;
    ctx.drawImage(img, cx - w / 2, bottom - h, w, h);
  }
  ctx.restore();

  /* ── 날짜 숫자(사진 위에서도 읽히게 살짝 테두리) ── */
  for (let d = 1; d <= lastDay; d++) {
    const { x, y } = cellOrigin(L, d, year, month);
    const txt = String(d);
    const tx = x + L.cellW * 0.075;
    const ty = y + L.cellH * 0.155;
    if (days.get(d)) {
      ctx.strokeStyle = theme.bg;
      ctx.lineWidth = Math.max(2, dateSize * 0.20);
      ctx.lineJoin = 'round';
      ctx.strokeText(txt, tx, ty);
    }
    ctx.fillStyle = holSet.has(d) ? theme.accent : (days.get(d) ? theme.ink : theme.inkMute);
    ctx.fillText(txt, tx, ty);
    if (d === todayDay && !preview) {
      ctx.fillStyle = theme.accent;
      ctx.beginPath();
      ctx.arc(tx + dateSize * 0.36, ty + dateSize * 0.34, Math.max(1.4, L.cellW * 0.016), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  /* ── 메모 (날짜 숫자 아래, 작게) ── */
  const memoSize = L.cellW * 0.105;
  for (let d = 1; d <= lastDay; d++) {
    const rec = days.get(d);
    if (!rec || !rec.memo) continue;
    const { x, y } = cellOrigin(L, d, year, month);
    ctx.font = font(600, memoSize);
    setSpacing(ctx, 0);
    ctx.textAlign = 'left';
    const tx = x + L.cellW * 0.072;
    const ty = y + L.cellH * 0.315;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + L.cellW * 0.02, y, L.cellW * 0.96, L.cellH);
    ctx.clip();
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = Math.max(2, memoSize * 0.28);
    ctx.lineJoin = 'round';
    ctx.strokeText(rec.memo, tx, ty);
    ctx.fillStyle = theme.inkSoft;
    ctx.fillText(rec.memo, tx, ty);
    ctx.restore();
  }

  /* ── 빈 칸 표시(편집 모드에서만) ── */
  if (!preview) {
    for (let d = 1; d <= lastDay; d++) {
      if (days.get(d)) continue;
      const { x, y } = cellOrigin(L, d, year, month);
      const cx = x + L.cellW * 0.5, cy = y + L.cellH * 0.56;
      const r = L.cellW * 0.07;
      ctx.strokeStyle = theme.lineSoft;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = Math.max(1, W * 0.0011);
      ctx.beginPath();
      ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy);
      ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  /* ── 푸터 ── */
  const footer = (settings.footer || 'OOTD CALENDAR').trim();
  if (footer) {
    ctx.font = font(600, L.footSize);
    setSpacing(ctx, L.footSize * 0.18);
    ctx.fillStyle = theme.inkMute;
    ctx.textAlign = 'center';
    ctx.fillText(footer, W / 2, L.gridTop + L.gridH + L.footH * 1.55);
    setSpacing(ctx, 0);
  }

  ctx.restore();
  return L;
}

export function cellOrigin(L, day, year, month) {
  const offset = firstWeekday(year, month);
  const idx = offset + day - 1;
  const col = idx % 7;
  const row = Math.floor(idx / 7);
  return {
    x: L.gridLeft + col * L.cellW,
    y: L.gridTop + row * L.cellH,
    col, row,
  };
}

/* 클릭 좌표 → 날짜 (화면 캔버스 기준) */
export function hitTest(px, py, W, H, model) {
  const rows = weeksInMonth(model.year, model.month);
  const L = layout(W, H, rows);
  if (px < L.gridLeft || px > L.gridLeft + L.gridW) return null;
  if (py < L.gridTop || py > L.gridTop + L.gridH) return null;
  const col = Math.floor((px - L.gridLeft) / L.cellW);
  const row = Math.floor((py - L.gridTop) / L.cellH);
  const offset = firstWeekday(model.year, model.month);
  const idx = row * 7 + col;
  const day = idx - offset + 1;
  if (day < 1 || day > daysInMonth(model.year, model.month)) return null;
  return day;
}

/* PNG 블롭 생성 — 폭 2160, 높이는 그 달 주 수에 맞춤 */
export async function renderPosterBlob(model, W = POSTER_W) {
  const rows = weeksInMonth(model.year, model.month);
  const H = Math.round(posterHeight(W, rows));
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  drawPoster(ctx, W, H, { ...model, hover: null, preview: true });
  return await new Promise(res => c.toBlob(res, 'image/png'));
}
