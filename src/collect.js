'use strict';

// 다섯 탭 수집 오케스트레이션 (docs/SPEC.md §4, §7~§11, §13).
// 항목은 하나씩 순차 실행하고, 실패한 탭은 이전 데이터 파일을 그대로 둡니다.

const path = require('path');
const api = require('./api');
const kst = require('./kst');
const t = require('./transform');
const store = require('./store');
const { redact } = require('./keys');

const { ENDPOINTS, CollectError, fetchAllPages, dedupe } = api;

const TAB_LABEL = Object.freeze({
  bids: '입찰공고',
  openbids: '제한 없는 2억 미만',
  prespecs: '사전규격',
  orderplans: '발주계획',
  results: '개찰결과',
});

const RECENT_DAYS = 7; // 개찰결과 등 기존 수집 기간
const BID_WINDOW_DAYS = 30; // 입찰공고와 사전규격: 오늘을 포함한 최근 30일 (화면은 일주일 전부터 한 달 전까지를 아래에 둡니다)
const PRESPEC_CHUNK_DAYS = 7; // 사전규격은 7일 구간을 넘지 않게 나눠 요청합니다 (검증된 구간)
const activeDirs = new Set(); // 같은 데이터 폴더에서 동시에 두 번 수집하지 않도록 막습니다.

function makeDataset({ startDate, endDate, totalScanned, items, keywordCount, extra = {} }) {
  return {
    schemaVersion: 1,
    fetchedAt: new Date().toISOString(),
    startDate,
    endDate,
    totalScanned,
    filteredCount: items.length,
    keywordCount,
    ...extra,
    items,
  };
}

/** 입찰공고 원시 자료(일별 조회)를 가져옵니다. 일반 탭과 2억 미만 탭이 함께 씁니다. */
async function fetchBidsRaw(ctx) {
  const days = kst.recentDays(BID_WINDOW_DAYS, ctx.now);
  const rows = [];
  for (const day of days) {
    const { bgn, end } = kst.timeBounds(day, day);
    const page = await fetchAllPages({
      endpoint: ENDPOINTS.bidNotice,
      params: { bidNtceBgnDt: bgn, bidNtceEndDt: end },
      key: ctx.serviceKey,
      fetchImpl: ctx.fetchImpl,
      keyOf: t.bidKey,
      tab: 'bids',
      range: day,
      retryDelaysMs: ctx.retryDelaysMs,
    });
    rows.push(...page.items);
    ctx.onLog(`[${TAB_LABEL.bids}] ${day} 조회 완료: ${page.totalCount}건`);
  }
  return { rows: dedupe(rows, t.bidKey), startDate: days[0], endDate: days[days.length - 1] };
}

function buildGeneralBids(raw, ctx) {
  const items = raw.rows.filter((r) => t.passGeneralBid(r, ctx.keywords)).map(t.toBidItem);
  return makeDataset({
    startDate: raw.startDate,
    endDate: raw.endDate,
    totalScanned: raw.rows.length,
    items,
    keywordCount: ctx.keywords.keywords.length,
    extra: { minBudget: t.GENERAL_MIN_BUDGET },
  });
}

function buildOpenBids(raw) {
  const items = raw.rows.filter(t.passOpenBid).map(t.toBidItem);
  return makeDataset({
    startDate: raw.startDate,
    endDate: raw.endDate,
    totalScanned: raw.rows.length,
    items,
    keywordCount: 0,
    extra: { maxBudget: t.OPEN_MAX_BUDGET },
  });
}

async function fetchPreSpecs(ctx) {
  const days = kst.recentDays(BID_WINDOW_DAYS, ctx.now);
  const rows = [];
  for (let i = 0; i < days.length; i += PRESPEC_CHUNK_DAYS) {
    const part = days.slice(i, i + PRESPEC_CHUNK_DAYS);
    const first = part[0];
    const last = part[part.length - 1];
    const { bgn, end } = kst.timeBounds(first, last);
    const page = await fetchAllPages({
      endpoint: ENDPOINTS.preSpec,
      params: { inqryDiv: '1', inqryBgnDt: bgn, inqryEndDt: end },
      key: ctx.serviceKey,
      fetchImpl: ctx.fetchImpl,
      keyOf: t.preSpecKey,
      tab: 'prespecs',
      range: `${first}~${last}`,
      retryDelaysMs: ctx.retryDelaysMs,
    });
    rows.push(...page.items);
    ctx.onLog(`[${TAB_LABEL.prespecs}] ${first}~${last} 조회 완료: ${page.totalCount}건`);
  }
  return { rows: dedupe(rows, t.preSpecKey), startDate: days[0], endDate: days[days.length - 1] };
}

function buildPreSpecs(raw, ctx) {
  const items = raw.rows.filter((r) => t.passPreSpec(r, ctx.keywords)).map(t.toPreSpecItem);
  return makeDataset({
    startDate: raw.startDate,
    endDate: raw.endDate,
    totalScanned: raw.rows.length,
    items,
    keywordCount: ctx.keywords.keywords.length,
    extra: { minBudget: t.GENERAL_MIN_BUDGET },
  });
}

/**
 * 발주계획: 게시일 범위(오늘-30일 ~ 오늘+90일)를 달력 월로 나눠 요청합니다.
 * 발주 예정월 조건(orderBgnYm, orderEndYm)은 모든 요청에서 같아야 합니다 (docs/SPEC.md §10.1).
 */
async function fetchOrderPlans(ctx) {
  const window = kst.orderPlanWindow(ctx.now);
  const orderBgnYm = window.start.slice(0, 6);
  const orderEndYm = window.end.slice(0, 6);
  const rows = [];
  for (const chunk of kst.splitByMonth(window.start, window.end)) {
    const { bgn, end } = kst.timeBounds(chunk.start, chunk.end);
    const page = await fetchAllPages({
      endpoint: ENDPOINTS.orderPlan,
      params: { inqryDiv: '1', orderBgnYm, orderEndYm, inqryBgnDt: bgn, inqryEndDt: end },
      key: ctx.serviceKey,
      fetchImpl: ctx.fetchImpl,
      keyOf: t.orderPlanKey,
      tab: 'orderplans',
      range: `${chunk.start}~${chunk.end}`,
      retryDelaysMs: ctx.retryDelaysMs,
    });
    rows.push(...page.items);
    ctx.onLog(`[${TAB_LABEL.orderplans}] ${chunk.start}~${chunk.end} 조회 완료: ${page.totalCount}건`);
  }
  return { rows: dedupe(rows, t.orderPlanKey), startDate: window.start, endDate: window.end };
}

function buildOrderPlans(raw, ctx) {
  const items = raw.rows.filter((r) => t.passOrderPlan(r, ctx.keywords)).map(t.toOrderPlanItem);
  return makeDataset({
    startDate: raw.startDate,
    endDate: raw.endDate,
    totalScanned: raw.rows.length,
    items,
    keywordCount: ctx.keywords.keywords.length,
    extra: { minBudget: t.GENERAL_MIN_BUDGET },
  });
}

/** 개찰결과: 하루 단위로만 요청합니다 (docs/SPEC.md §11). */
async function fetchResults(ctx) {
  const days = kst.recentDays(RECENT_DAYS, ctx.now);
  const rows = [];
  for (const day of days) {
    const { bgn, end } = kst.timeBounds(day, day);
    const page = await fetchAllPages({
      endpoint: ENDPOINTS.opening,
      params: { bsnsDivCd: '5', opengBgnDt: bgn, opengEndDt: end },
      key: ctx.serviceKey,
      fetchImpl: ctx.fetchImpl,
      keyOf: t.resultRowKey,
      tab: 'results',
      range: day,
      retryDelaysMs: ctx.retryDelaysMs,
    });
    rows.push(...page.items);
    ctx.onLog(`[${TAB_LABEL.results}] ${day} 조회 완료: 투찰 행 ${page.totalCount}건`);
  }
  return {
    rows: dedupe(rows, t.resultRowKey),
    startDate: days[0],
    endDate: days[days.length - 1],
  };
}

function buildResults(raw, ctx) {
  const groups = t.groupResults(raw.rows);
  const items = groups.filter((g) => t.passResultGroup(g, ctx.keywords)).map(t.toResultItem);
  return makeDataset({
    startDate: raw.startDate,
    endDate: raw.endDate,
    totalScanned: groups.length,
    items,
    keywordCount: ctx.keywords.keywords.length,
    extra: { minBudget: t.GENERAL_MIN_BUDGET, rawRows: raw.rows.length },
  });
}

/* ───────── 탭 상태 기록 ───────── */

function errorRecord(error, serviceKey) {
  return {
    category: error.category,
    code: error.code ?? null,
    message: redact(error.message, serviceKey),
    retryable: Boolean(error.retryable),
    range: error.range ?? null,
  };
}

/** 상태 파일 쓰기가 실패해도 수집 전체를 멈추지 않습니다. 이 탭의 기록만 빠집니다. */
async function safePatch(ctx, tab, patch) {
  try {
    await store.patchTabStatus(ctx.dataDir, tab, patch);
    return true;
  } catch {
    ctx.onLog(`[${TAB_LABEL[tab]}] 상태 파일을 쓰지 못했습니다. 수집은 계속합니다.`);
    return false;
  }
}

async function beginTab(ctx, tab) {
  ctx.onLog(`[${TAB_LABEL[tab]}] 수집 시작`);
  await safePatch(ctx, tab, { state: 'running', lastAttemptAt: new Date().toISOString(), error: null });
}

/**
 * 성공이면 데이터 파일을 교체하고, 실패면 이전 파일을 그대로 둔 채 오류만 기록합니다.
 * 저장 중 오류도 이 탭만 실패로 처리하고, 다음 탭은 계속 수집합니다.
 */
async function finishTab(ctx, tab, failure, build) {
  let dataset = null;
  let error = failure;
  if (!error) {
    try {
      dataset = build();
      await store.writeJsonAtomic(path.join(ctx.dataDir, store.TAB_FILES[tab]), dataset);
    } catch (err) {
      error = err;
    }
  }
  if (!error) {
    const saved = await safePatch(ctx, tab, {
      state: 'ok',
      lastSuccessAt: dataset.fetchedAt,
      startDate: dataset.startDate,
      endDate: dataset.endDate,
      error: null,
    });
    if (saved) {
      ctx.onLog(`[${TAB_LABEL[tab]}] 저장 완료: ${dataset.filteredCount}건 (조회 ${dataset.totalScanned}건)`);
      return { tab, ok: true, count: dataset.filteredCount };
    }
    error = new CollectError('상태 기록에 실패했습니다.', { category: 'response' });
  }

  // 여기서 만드는 메시지에는 파일 경로나 내부 오류 문구를 넣지 않습니다.
  const internal = !(error instanceof CollectError);
  const typed = internal
    ? new CollectError('저장 또는 내부 처리 중 오류가 발생했습니다.', { category: 'response' })
    : error;
  if (internal) {
    ctx.onLog(`[${TAB_LABEL[tab]}] 내부 오류(${(error && (error.code || error.name)) || 'Error'})`);
  }
  const record = errorRecord(typed, ctx.serviceKey);
  await safePatch(ctx, tab, { state: 'error', error: record });
  ctx.onLog(`[${TAB_LABEL[tab]}] 실패: ${record.message}. 이전 자료를 유지합니다.`);
  return { tab, ok: false, error: record };
}

/* ───────── 전체 실행 ───────── */

async function runCollection(opts) {
  const ctx = {
    serviceKey: opts.serviceKey,
    keywords: opts.keywords,
    dataDir: opts.dataDir,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
    retryDelaysMs: opts.retryDelaysMs,
    onLog: opts.onLog,
  };
  const wanted = new Set(opts.tabs || store.TABS);
  const results = [];

  if (wanted.has('bids') || wanted.has('openbids')) {
    if (wanted.has('bids')) await beginTab(ctx, 'bids');
    if (wanted.has('openbids')) await beginTab(ctx, 'openbids');
    let raw = null;
    let failure = null;
    try {
      raw = await fetchBidsRaw(ctx);
    } catch (err) {
      failure = err;
    }
    if (wanted.has('bids')) results.push(await finishTab(ctx, 'bids', failure, () => buildGeneralBids(raw, ctx)));
    if (wanted.has('openbids')) results.push(await finishTab(ctx, 'openbids', failure, () => buildOpenBids(raw)));
  }

  const steps = [
    ['prespecs', fetchPreSpecs, buildPreSpecs],
    ['orderplans', fetchOrderPlans, buildOrderPlans],
    ['results', fetchResults, buildResults],
  ];
  for (const [tab, fetchFn, buildFn] of steps) {
    if (!wanted.has(tab)) continue;
    await beginTab(ctx, tab);
    let raw = null;
    let failure = null;
    try {
      raw = await fetchFn(ctx);
    } catch (err) {
      failure = err;
    }
    results.push(await finishTab(ctx, tab, failure, () => buildFn(raw, ctx)));
  }

  return { ok: results.every((r) => r.ok), tabs: results };
}

/**
 * 전체 수집을 실행합니다. 같은 데이터 폴더에서 이미 실행 중이면 BUSY 오류를 던집니다.
 * @returns {Promise<{ ok: boolean, tabs: Array<{tab: string, ok: boolean, count?: number, error?: object}> }>}
 */
async function collectAll({
  serviceKey,
  keywords,
  dataDir,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  retryDelaysMs,
  onLog = () => {},
  tabs,
}) {
  if (!serviceKey) {
    throw new CollectError('인증키가 설정되지 않았습니다. NJT_SERVICE_KEY를 확인하세요.', { category: 'config' });
  }
  if (typeof fetchImpl !== 'function') {
    throw new CollectError('이 실행 환경에서 HTTP 요청을 사용할 수 없습니다 (Node.js 20 이상 필요).', { category: 'config' });
  }
  const dir = path.resolve(dataDir);
  if (activeDirs.has(dir)) {
    throw new CollectError('이미 수집이 진행 중입니다.', { category: 'config', code: 'BUSY' });
  }
  activeDirs.add(dir);
  try {
    return await runCollection({
      serviceKey, keywords, dataDir: dir, fetchImpl, now, retryDelaysMs, onLog, tabs,
    });
  } finally {
    activeDirs.delete(dir);
  }
}

module.exports = { collectAll, TAB_LABEL, RECENT_DAYS, BID_WINDOW_DAYS };
