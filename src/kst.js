'use strict';

// 한국시간(KST, UTC+9, 일광절약시간 없음) 기준 날짜 계산.
// API의 날짜 문자열은 모두 한국시간으로 해석합니다.

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATETIME_RE = /^(\d{4})[-/.]?(\d{2})[-/.]?(\d{2})(?:[\sT]*(\d{2}):?(\d{2})(?::?(\d{2}))?)?$/;

const pad = (n, width = 2) => String(n).padStart(width, '0');
const keyOf = (p) => p.y * 10000 + p.m * 100 + p.d;

/** 주어진 시각의 한국시간 달력 날짜 { y, m, d } (m은 1부터). */
function kstParts(now = new Date()) {
  const shifted = new Date(now.getTime() + KST_OFFSET_MS);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

function addDays(parts, days) {
  const shifted = new Date(Date.UTC(parts.y, parts.m - 1, parts.d) + days * DAY_MS);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

/** { y, m, d } → 'YYYYMMDD' */
function toYmd(parts) {
  return `${pad(parts.y, 4)}${pad(parts.m)}${pad(parts.d)}`;
}

/** 'YYYYMMDD' → { y, m, d }. 형식이 틀리면 RangeError. */
function parseYmd(value) {
  const s = String(value);
  if (!/^\d{8}$/.test(s)) throw new RangeError(`YYYYMMDD 형식이 아닙니다: ${s}`);
  return { y: Number(s.slice(0, 4)), m: Number(s.slice(4, 6)), d: Number(s.slice(6, 8)) };
}

/** 오늘(한국시간)을 포함한 최근 n일의 'YYYYMMDD' 목록. 오래된 날짜부터. */
function recentDays(n, now = new Date()) {
  const today = kstParts(now);
  const days = [];
  for (let i = n - 1; i >= 0; i -= 1) days.push(toYmd(addDays(today, -i)));
  return days;
}

/** 조회 구간 경계: 시작일 0000 ~ 종료일 2359 (API 파라미터 형식). */
function timeBounds(startYmd, endYmd) {
  return { bgn: `${startYmd}0000`, end: `${endYmd}2359` };
}

/**
 * 게시일 범위를 달력 월 경계로 나눕니다. 양 끝 날짜 포함.
 * 예: 20261101~20270301 → 11/01~11/30, 12/01~12/31, 01/01~01/31, 02/01~02/28, 03/01~03/01
 */
function splitByMonth(startYmd, endYmd) {
  const end = parseYmd(endYmd);
  const endKey = keyOf(end);
  let cur = parseYmd(startYmd);
  if (keyOf(cur) > endKey) throw new RangeError('시작일이 종료일보다 늦습니다.');
  const chunks = [];
  while (keyOf(cur) <= endKey) {
    const lastDay = new Date(Date.UTC(cur.y, cur.m, 0)).getUTCDate();
    const monthEnd = { y: cur.y, m: cur.m, d: lastDay };
    const chunkEnd = keyOf(monthEnd) > endKey ? end : monthEnd;
    chunks.push({ start: toYmd(cur), end: toYmd(chunkEnd) });
    const next = new Date(Date.UTC(cur.y, cur.m, 1));
    cur = { y: next.getUTCFullYear(), m: next.getUTCMonth() + 1, d: 1 };
  }
  return chunks;
}

/** 발주계획 게시일 기본 범위: 오늘 - 30일 ~ 오늘 + 90일 (docs/SPEC.md §10.1). */
function orderPlanWindow(now = new Date()) {
  const today = kstParts(now);
  return { start: toYmd(addDays(today, -30)), end: toYmd(addDays(today, 90)) };
}

/**
 * 한국시간 날짜/시각 문자열 → ISO(UTC) 문자열. 해석 불가면 null.
 * 허용 형식: YYYYMMDD, YYYYMMDDHHmm, YYYY-MM-DD, YYYY-MM-DD HH:mm(:ss), YYYY/MM/DD HHmm 등.
 */
function kstToIso(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const m = DATETIME_RE.exec(text);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = m[4] === undefined ? 0 : Number(m[4]);
  const mi = m[5] === undefined ? 0 : Number(m[5]);
  const se = m[6] === undefined ? 0 : Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  const utc = Date.UTC(y, mo - 1, d, h, mi, se) - KST_OFFSET_MS;
  const check = new Date(utc + KST_OFFSET_MS);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) return null;
  return new Date(utc).toISOString();
}

module.exports = {
  KST_OFFSET_MS,
  kstParts,
  addDays,
  toYmd,
  parseYmd,
  recentDays,
  timeBounds,
  splitByMonth,
  orderPlanWindow,
  kstToIso,
};
