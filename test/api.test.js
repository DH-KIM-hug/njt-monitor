'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../src/api');

const { CollectError, buildUrl, parseBody, requestPage, fetchAllPages, mapLimit, PAGE_SIZE } = api;
const ENDPOINT = api.ENDPOINTS.bidNotice;
const KEY = 'TESTKEY+/abc==';

const ok = (items, totalCount, extra = {}) => ({
  response: { header: { resultCode: '00', resultMsg: '정상' }, body: { items, numOfRows: 999, pageNo: 1, totalCount, ...extra } },
});

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status });

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(url);
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const NO_WAIT = [0, 0];

test('buildUrl: ServiceKey는 한 번만 인코딩, 필수 파라미터 포함', () => {
  const url = new URL(buildUrl(ENDPOINT, { bidNtceBgnDt: '202612010000' }, 2, KEY));
  assert.equal(url.searchParams.get('ServiceKey'), KEY);
  assert.equal(url.searchParams.get('numOfRows'), String(PAGE_SIZE));
  assert.equal(url.searchParams.get('pageNo'), '2');
  assert.equal(url.searchParams.get('type'), 'json');
  assert.equal(url.searchParams.get('bidNtceBgnDt'), '202612010000');
  assert.ok(url.toString().includes('ServiceKey=TESTKEY%2B%2Fabc%3D%3D'));
  assert.ok(!url.toString().includes('%252B'), '이중 인코딩이 없어야 함');
});

test('parseBody: 정상 배열 응답', () => {
  const r = parseBody(JSON.stringify(ok([{ a: 1 }, { a: 2 }], 2)), 200);
  assert.equal(r.items.length, 2);
  assert.equal(r.totalCount, 2);
  assert.equal(r.emptyWithTotal, false);
});

test('parseBody: items가 단일 객체이거나 { item: [...] } 형태여도 배열로 정규화', () => {
  assert.equal(parseBody(JSON.stringify(ok({ a: 1 }, 1)), 200).items.length, 1);
  assert.equal(parseBody(JSON.stringify(ok({ item: [{ a: 1 }, { a: 2 }] }, 2)), 200).items.length, 2);
  assert.equal(parseBody(JSON.stringify(ok({ item: { a: 1 } }, 1)), 200).items.length, 1);
  assert.equal(parseBody(JSON.stringify(ok({}, 0)), 200).items.length, 0, '빈 객체는 레코드가 아님');
});

test('parseBody: 정상 0건은 items 빈 배열·빈 문자열·생략 모두 허용', () => {
  assert.deepEqual(parseBody(JSON.stringify(ok([], 0)), 200).items, []);
  assert.deepEqual(parseBody(JSON.stringify(ok('', 0)), 200).items, []);
  const omitted = { response: { header: { resultCode: '00', resultMsg: '정상' }, body: { totalCount: 0 } } };
  assert.deepEqual(parseBody(JSON.stringify(omitted), 200).items, []);
});

test('parseBody: 총건수가 양수인데 items가 없으면 실패', () => {
  const omitted = { response: { header: { resultCode: '00', resultMsg: '정상' }, body: { totalCount: 5 } } };
  assert.throws(() => parseBody(JSON.stringify(omitted), 200), (e) => e instanceof CollectError && e.category === 'response');
  assert.throws(() => parseBody(JSON.stringify(ok('', 3)), 200), (e) => e.category === 'response');
});

test('parseBody: 빈 items 배열이 총건수 양수면 emptyWithTotal로 표시 (페이지 단위 판단은 호출자)', () => {
  const r = parseBody(JSON.stringify(ok([], 3)), 200);
  assert.equal(r.emptyWithTotal, true);
});

test('parseBody: ResponseError 키는 빈 정상 목록으로 처리하지 않음', () => {
  const body = { 'nkoneps.com.response.ResponseError': { header: { resultCode: '07', resultMsg: '입력범위값 초과' } } };
  assert.throws(() => parseBody(JSON.stringify(body), 200), (e) => e.category === 'request' && e.code === '07');
  const bare = { 'nkoneps.com.response.ResponseError': {} };
  assert.throws(() => parseBody(JSON.stringify(bare), 200), (e) => e.category === 'response');
});

test('parseBody: 결과 코드별 범주와 재시도 가능 여부', () => {
  const cases = [
    ['07', 'request', false], ['08', 'request', false], ['22', 'quota', false],
    ['30', 'auth', false], ['31', 'auth', false], ['01', 'transient', true], ['05', 'transient', true],
    ['99', 'response', false], ['zz', 'response', false],
  ];
  for (const [code, category, retryable] of cases) {
    const body = { response: { header: { resultCode: code, resultMsg: 'x' }, body: { totalCount: 0 } } };
    assert.throws(
      () => parseBody(JSON.stringify(body), 200),
      (e) => e.category === category && e.retryable === retryable && e.code === code,
      code,
    );
  }
});

test('parseBody: HTTP 상태별 범주', () => {
  assert.throws(() => parseBody('', 403), (e) => e.category === 'auth' && !e.retryable);
  assert.throws(() => parseBody('', 429), (e) => e.category === 'quota' && !e.retryable);
  assert.throws(() => parseBody('', 503), (e) => e.category === 'transient' && e.retryable);
  assert.throws(() => parseBody('', 400), (e) => e.category === 'request' && !e.retryable);
});

test('parseBody: JSON 본문이 null이거나 배열이면 네트워크가 아니라 응답 형식 오류', () => {
  assert.throws(() => parseBody('null', 200), (e) => e.category === 'response' && e.retryable === false);
  assert.throws(() => parseBody('[1,2]', 200), (e) => e.category === 'response');
});

test('parseBody: XML 오류 응답의 returnReasonCode를 읽음, 잘못된 JSON과 빈 응답은 response', () => {
  const xml = '<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>';
  assert.throws(() => parseBody(xml, 200), (e) => e.category === 'auth' && e.code === '30');
  assert.throws(() => parseBody('{oops', 200), (e) => e.category === 'response');
  assert.throws(() => parseBody('   ', 200), (e) => e.category === 'response');
});

test('parseBody: 총건수가 없거나 숫자가 아니면 response 오류', () => {
  const noTotal = { response: { header: { resultCode: '00', resultMsg: 'x' }, body: { items: [] } } };
  assert.throws(() => parseBody(JSON.stringify(noTotal), 200), (e) => e.category === 'response');
  assert.throws(() => parseBody(JSON.stringify(ok([], 'many')), 200), (e) => e.category === 'response');
});

test('requestPage: 일시 오류는 재시도 후 성공', async () => {
  const fetchImpl = fakeFetch((url, init, n) => (n < 3 ? new Response('', { status: 503 }) : json(ok([{ a: 1 }], 1))));
  const r = await requestPage({ endpoint: ENDPOINT, params: {}, pageNo: 1, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT });
  assert.equal(r.items.length, 1);
  assert.equal(fetchImpl.calls.length, 3);
});

test('requestPage: 인증 실패는 재시도하지 않음', async () => {
  const fetchImpl = fakeFetch(() => new Response('', { status: 403 }));
  await assert.rejects(
    requestPage({ endpoint: ENDPOINT, params: {}, pageNo: 1, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT }),
    (e) => e.category === 'auth',
  );
  assert.equal(fetchImpl.calls.length, 1);
});

test('requestPage: 제한시간 초과는 재시도 후 timeout 범주', async () => {
  const fetchImpl = fakeFetch(() => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    throw err;
  });
  await assert.rejects(
    requestPage({ endpoint: ENDPOINT, params: {}, pageNo: 1, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT }),
    (e) => e.category === 'timeout' && e.retryable,
  );
  assert.equal(fetchImpl.calls.length, 3, '최초 1회 + 재시도 2회');
});

test('requestPage: 네트워크 오류 메시지에 URL이나 인증키가 들어가지 않음', async () => {
  const fetchImpl = fakeFetch(() => {
    const err = new TypeError(`fetch failed for ${ENDPOINT}?ServiceKey=${encodeURIComponent(KEY)}`);
    err.cause = { code: 'ENOTFOUND' };
    throw err;
  });
  await assert.rejects(
    requestPage({ endpoint: ENDPOINT, params: {}, pageNo: 1, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT }),
    (e) => {
      assert.equal(e.category, 'network');
      assert.equal(e.message.includes(KEY), false);
      assert.equal(e.message.includes('ServiceKey'), false);
      assert.equal(e.message.includes('apis.data.go.kr'), false);
      assert.ok(e.message.includes('ENOTFOUND'));
      return true;
    },
  );
});

test('fetchAllPages: 2500건은 3페이지, 중복 키는 한 번만', async () => {
  const pages = { 1: 999, 2: 999, 3: 502 };
  const fetchImpl = fakeFetch((url) => {
    const p = Number(new URL(url).searchParams.get('pageNo'));
    const items = Array.from({ length: pages[p] }, (_, i) => ({ id: `${p}-${i}` }));
    if (p === 3) items.push({ id: '1-0' }); // 페이지 경계에서 겹친 중복
    return json(ok(items, 2500));
  });
  const r = await fetchAllPages({
    endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT,
    keyOf: (item) => item.id,
  });
  assert.equal(r.pages, 3);
  assert.equal(r.items.length, 999 + 999 + 502);
  assert.equal(fetchImpl.calls.length, 3);
});

test('fetchAllPages: 후속 페이지 동시 요청은 최대 5개', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url) => {
    const p = Number(new URL(url).searchParams.get('pageNo'));
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return json(ok([{ id: `p${p}` }], 999 * 8)); // 8페이지
  };
  const r = await fetchAllPages({
    endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT, keyOf: (x) => x.id,
  });
  assert.equal(r.pages, 8);
  assert.equal(maxInFlight, 5);
});

test('fetchAllPages: 총건수 0이면 요청 1회로 끝남', async () => {
  const fetchImpl = fakeFetch(() => json(ok([], 0)));
  const r = await fetchAllPages({ endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT, keyOf: (x) => x });
  assert.deepEqual(r.items, []);
  assert.equal(fetchImpl.calls.length, 1);
});

test('fetchAllPages: 1페이지가 총건수 양수인데 items 없으면 실패', async () => {
  const fetchImpl = fakeFetch(() => json(ok([], 4)));
  await assert.rejects(
    fetchAllPages({ endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT, keyOf: (x) => x }),
    (e) => e.category === 'response',
  );
});

test('fetchAllPages: 총건수 안쪽의 후속 페이지가 비어 있으면 실패 (docs/SPEC.md §6.1)', async () => {
  const fetchImpl = fakeFetch((url) => {
    const p = Number(new URL(url).searchParams.get('pageNo'));
    return json(ok(p === 2 ? [] : [{ id: `p${p}` }], 1500));
  });
  await assert.rejects(
    fetchAllPages({ endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT, keyOf: (x) => x.id }),
    (e) => e.category === 'response',
  );
});

test('fetchAllPages: 총건수 밖의 후속 페이지가 비어 있으면 정상 끝으로 본다', async () => {
  const fetchImpl = fakeFetch((url) => {
    const p = Number(new URL(url).searchParams.get('pageNo'));
    if (p === 1) return json(ok(Array.from({ length: 999 }, (_, i) => ({ id: `a${i}` })), 1000));
    return json(ok([], 500)); // 실제 총건수가 줄어 2페이지가 범위 밖이 됨
  });
  const r = await fetchAllPages({ endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT, keyOf: (x) => x.id });
  assert.equal(r.items.length, 999);
});

test('fetchAllPages: 처리 한도를 넘는 건수는 요청을 시작하지 않고 중단', async () => {
  const fetchImpl = fakeFetch(() => json(ok([{ id: 'a' }], 999 * 300)));
  await assert.rejects(
    fetchAllPages({ endpoint: ENDPOINT, params: {}, key: KEY, fetchImpl, retryDelaysMs: NO_WAIT, keyOf: (x) => x.id }),
    (e) => e.category === 'response',
  );
  assert.equal(fetchImpl.calls.length, 1);
});

test('mapLimit: 실패하면 새 작업을 시작하지 않음', async () => {
  const started = [];
  await assert.rejects(
    mapLimit([1, 2, 3, 4, 5, 6], 2, async (x) => {
      started.push(x);
      if (x === 2) throw new CollectError('boom');
      await new Promise((resolve) => setTimeout(resolve, 5));
      return x;
    }),
    /boom/,
  );
  assert.ok(started.length < 6);
});

test('CollectError: 기본값과 속성', () => {
  const e = new CollectError('x', { category: 'quota', code: '22', tab: 'bids', range: '20261201' });
  assert.equal(e.category, 'quota');
  assert.equal(e.code, '22');
  assert.equal(e.retryable, false);
  assert.equal(e.range, '20261201');
  assert.equal(new CollectError('y').category, 'response');
});
