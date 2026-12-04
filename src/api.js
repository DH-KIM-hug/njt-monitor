'use strict';

// 공공데이터포털 '개방표준' API 호출·응답 해석·페이지 수집 (docs/SPEC.md §6).
// 이 파일은 인증키 값을 어떤 오류 메시지에도 넣지 않습니다. URL도 넣지 않습니다.

const ENDPOINTS = Object.freeze({
  bidNotice: 'https://apis.data.go.kr/1230000/ao/PubDataOpnStdService/getDataSetOpnStdBidPblancInfo',
  opening: 'https://apis.data.go.kr/1230000/ao/PubDataOpnStdService/getDataSetOpnStdScsbidInfo',
  preSpec: 'https://apis.data.go.kr/1230000/ao/HrcspSsstndrdInfoService/getPublicPrcureThngInfoServc',
  orderPlan: 'https://apis.data.go.kr/1230000/ao/OrderPlanSttusService/getOrderPlanSttusListServc',
});

const PAGE_SIZE = 999;
const MAX_PAGES = 200; // 이 이상이면 비정상 응답으로 보고 중단
const MAX_CONCURRENCY = 5; // 후속 페이지 동시 요청 상한 (docs/SPEC.md §6)
const TIMEOUT_MS = 30000; // docs/SPEC.md §6: 요청 제한시간 30초
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1000, 3000]); // 일시 오류에만 적용

const CATEGORY_TEXT = Object.freeze({
  auth: '인증키 또는 서비스 접근 권한 문제',
  quota: '일일 호출 한도 초과',
  request: '요청 조건 오류 (조회 기간 또는 필수값 확인)',
  transient: '서버 일시 오류',
  network: '네트워크 연결 실패',
  timeout: '응답 시간 초과 (30초)',
  response: '응답 형식을 확인할 수 없음',
  config: '설정 오류',
});

// API 결과 코드 → [범주, 재시도 가능 여부]. 목록에 없는 코드는 response, 재시도 안 함.
const CODE_RULES = Object.freeze({
  '01': ['transient', true],
  '02': ['transient', true],
  '04': ['transient', true],
  '05': ['transient', true],
  '07': ['request', false],
  '08': ['request', false],
  '10': ['request', false],
  '11': ['request', false],
  '12': ['request', false],
  '20': ['auth', false],
  '21': ['auth', false],
  '22': ['quota', false],
  '30': ['auth', false],
  '31': ['auth', false],
  '32': ['auth', false],
  '33': ['auth', false],
});

class CollectError extends Error {
  constructor(message, { category = 'response', code = null, retryable = false, tab = null, range = null } = {}) {
    super(message);
    this.name = 'CollectError';
    this.category = category;
    this.code = code;
    this.retryable = retryable;
    this.tab = tab;
    this.range = range;
  }
}

function apiCodeError(code) {
  const [category, retryable] = CODE_RULES[code] || ['response', false];
  return new CollectError(`${CATEGORY_TEXT[category]} (API 코드 ${code || '없음'})`, {
    category,
    code: code || null,
    retryable,
  });
}

/** 요청 URL 생성. ServiceKey는 디코딩된 값을 넣고, URLSearchParams가 한 번만 인코딩합니다. */
function buildUrl(endpoint, params, pageNo, key) {
  const url = new URL(endpoint);
  url.searchParams.set('ServiceKey', key);
  url.searchParams.set('numOfRows', String(PAGE_SIZE));
  url.searchParams.set('pageNo', String(pageNo));
  url.searchParams.set('type', 'json');
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, String(value));
  }
  return url.toString();
}

/** items 필드를 배열로 정규화합니다. 단일 객체, { item: [...] }, 빈 문자열 모두 처리. */
function extractItems(rawItems, totalCount) {
  if (rawItems === undefined || rawItems === null || rawItems === '') {
    if (totalCount === 0) return [];
    throw new CollectError(`${CATEGORY_TEXT.response} (총건수 ${totalCount}인데 items가 없음)`);
  }
  let list;
  if (Array.isArray(rawItems)) {
    list = rawItems;
  } else if (typeof rawItems === 'object') {
    list = 'item' in rawItems
      ? (Array.isArray(rawItems.item) ? rawItems.item : [rawItems.item])
      : [rawItems];
  } else {
    throw new CollectError(`${CATEGORY_TEXT.response} (items 형식 오류)`);
  }
  return list.filter((x) => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length > 0);
}

/**
 * 응답 본문과 HTTP 상태를 해석합니다. 정상이면 { items, totalCount, emptyWithTotal }.
 * 오류는 모두 CollectError로 던집니다.
 */
function parseBody(text, httpStatus) {
  if (httpStatus === 401 || httpStatus === 403) {
    throw new CollectError(`${CATEGORY_TEXT.auth} (HTTP ${httpStatus})`, { category: 'auth', code: `HTTP${httpStatus}` });
  }
  if (httpStatus === 429) {
    throw new CollectError(`${CATEGORY_TEXT.quota} (HTTP 429)`, { category: 'quota', code: 'HTTP429' });
  }
  if (httpStatus >= 500) {
    throw new CollectError(`${CATEGORY_TEXT.transient} (HTTP ${httpStatus})`, {
      category: 'transient', code: `HTTP${httpStatus}`, retryable: true,
    });
  }
  if (httpStatus >= 400) {
    throw new CollectError(`${CATEGORY_TEXT.request} (HTTP ${httpStatus})`, { category: 'request', code: `HTTP${httpStatus}` });
  }

  const trimmed = String(text ?? '').trim();
  if (!trimmed) throw new CollectError(`${CATEGORY_TEXT.response} (빈 응답)`);

  if (trimmed.startsWith('<')) {
    const reason = /<returnReasonCode>\s*([^<\s]+)\s*<\/returnReasonCode>/.exec(trimmed);
    if (reason) throw apiCodeError(reason[1]);
    throw new CollectError(`${CATEGORY_TEXT.response} (XML 응답)`);
  }

  let json;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new CollectError(`${CATEGORY_TEXT.response} (JSON 파싱 실패)`);
  }

  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new CollectError(`${CATEGORY_TEXT.response} (JSON 형식 오류)`);
  }
  const roots = Object.keys(json);
  if (roots.length !== 1) throw new CollectError(`${CATEGORY_TEXT.response} (최상위 키 구조)`);
  if (roots[0] !== 'response') {
    // 예: nkoneps.com.response.ResponseError. 정상 0건으로 처리하지 않습니다 (docs/SPEC.md §6.1).
    const inner = json[roots[0]] || {};
    const code = inner?.header?.resultCode ?? inner?.returnReasonCode ?? null;
    if (code !== null && String(code) !== '00') throw apiCodeError(String(code));
    throw new CollectError(`${CATEGORY_TEXT.response} (오류 응답 구조)`);
  }

  const header = json.response?.header;
  const body = json.response?.body;
  if (!header || typeof header !== 'object' || !body || typeof body !== 'object') {
    throw new CollectError(`${CATEGORY_TEXT.response} (헤더 또는 본문 없음)`);
  }

  const code = String(header.resultCode ?? '').trim();
  if (code !== '00') throw apiCodeError(code);

  const rawTotal = body.totalCount;
  if (rawTotal === undefined || rawTotal === null || rawTotal === '') {
    throw new CollectError(`${CATEGORY_TEXT.response} (총건수 없음)`);
  }
  const totalCount = Number(rawTotal);
  if (!Number.isInteger(totalCount) || totalCount < 0) {
    throw new CollectError(`${CATEGORY_TEXT.response} (총건수 값 오류)`);
  }

  const items = extractItems(body.items, totalCount);
  return { items, totalCount, emptyWithTotal: items.length === 0 && totalCount > 0 };
}

function toCollectError(err) {
  if (err instanceof CollectError) return err;
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return new CollectError(CATEGORY_TEXT.timeout, { category: 'timeout', code: 'TIMEOUT', retryable: true });
  }
  // fetch 실패 메시지에는 URL이 들어갈 수 있으므로 원문 대신 연결 오류 코드만 씁니다.
  const detail = err && err.cause && typeof err.cause.code === 'string' ? err.cause.code : 'FETCH';
  return new CollectError(`${CATEGORY_TEXT.network} (${detail})`, { category: 'network', code: 'NETWORK', retryable: true });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 한 페이지 요청. 일시 오류만 제한적으로 재시도합니다. */
async function requestPage({ endpoint, params, pageNo, key, fetchImpl, tab, range, retryDelaysMs }) {
  const url = buildUrl(endpoint, params, pageNo, key);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json, text/xml;q=0.9' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      return parseBody(text, res.status);
    } catch (err) {
      const error = toCollectError(err);
      error.tab = tab;
      error.range = range;
      if (!error.retryable || attempt >= retryDelaysMs.length) throw error;
      await sleep(retryDelaysMs[attempt]);
    }
  }
}

/** 제한된 동시성으로 목록을 처리합니다. 한 건이 실패하면 새 작업을 시작하지 않고 그 오류를 던집니다. */
async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let next = 0;
  let failure = null;
  async function worker() {
    while (failure === null && next < list.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(list[index], index);
      } catch (err) {
        failure = failure || err;
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  if (failure) throw failure;
  return results;
}

function dedupe(items, keyOf) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 한 조회 조건의 전체 페이지를 수집합니다.
 * 1페이지에서 총건수를 확인하고, 나머지 페이지는 최대 5개씩 요청합니다.
 * 수집 중 건수가 조금 바뀌어도 허용하며, 키 기준으로 중복을 제거합니다.
 */
async function fetchAllPages({
  endpoint, params, key, fetchImpl, keyOf, tab, range,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS, onPage = () => {},
}) {
  const common = { endpoint, params, key, fetchImpl, tab, range, retryDelaysMs };
  const first = await requestPage({ ...common, pageNo: 1 });
  if (first.emptyWithTotal) {
    throw new CollectError(`${CATEGORY_TEXT.response} (총건수 ${first.totalCount}인데 items가 없음)`, { tab, range });
  }
  const total = first.totalCount;
  onPage(1, Math.max(1, Math.ceil(total / PAGE_SIZE)), total);
  if (total === 0) return { items: [], totalCount: 0, pages: 1 };

  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages > MAX_PAGES) {
    throw new CollectError(`조회 결과가 처리 한도를 넘었습니다 (${total}건)`, { category: 'response', tab, range });
  }
  const pageNos = Array.from({ length: pages - 1 }, (_, i) => i + 2);
  const rest = await mapLimit(pageNos, MAX_CONCURRENCY, async (pageNo) => {
    const page = await requestPage({ ...common, pageNo });
    // 총건수 안쪽의 페이지가 비어 있으면 실패입니다 (docs/SPEC.md §6.1). 총건수 밖이면 정상 끝입니다.
    if (page.emptyWithTotal && (pageNo - 1) * PAGE_SIZE < page.totalCount) {
      throw new CollectError(`${CATEGORY_TEXT.response} (${pageNo}페이지 items 없음, 총건수 ${page.totalCount})`, {
        tab, range,
      });
    }
    onPage(pageNo, pages, total);
    return page;
  });

  const all = [...first.items];
  for (const page of rest) all.push(...page.items);
  return { items: dedupe(all, keyOf), totalCount: total, pages };
}

module.exports = {
  ENDPOINTS,
  PAGE_SIZE,
  MAX_CONCURRENCY,
  CollectError,
  CATEGORY_TEXT,
  buildUrl,
  parseBody,
  requestPage,
  fetchAllPages,
  mapLimit,
  dedupe,
};
