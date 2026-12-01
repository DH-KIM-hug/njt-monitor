'use strict';

// 수집 전체 흐름을 가짜 API로 검증합니다. 실제 네트워크는 쓰지 않습니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ENDPOINTS, CollectError } = require('../src/api');
const { collectAll } = require('../src/collect');
const { loadKeywords } = require('../src/keywords');
const { readStatus, readDataset } = require('../src/store');

const KEY = 'TESTKEY+/abc==';
const ENCODED = encodeURIComponent(KEY);
const NOW = new Date('2026-12-01T03:00:00Z'); // 한국시간 2026-12-01 12:00
const KW = { keywords: ['전략', 'AI'], excludeKeywords: ['감리'] };
const DAYS = ['20261125', '20261126', '20261127', '20261128', '20261129', '20261130', '20261201'];

const ok = (items, totalCount) => ({
  response: { header: { resultCode: '00', resultMsg: '정상' }, body: { items, numOfRows: 999, pageNo: 1, totalCount } },
});

function bidItems(day) {
  const general = {
    bidNtceNo: `G${day}`, bidNtceOrd: '00', bidNtceNm: `디지털 전략 수립 용역 ${day}`,
    bsnsDivNm: '용역', cntrctCnclsMthdNm: '일반경쟁', bidwinrDcsnMthdNm: '협상에의한계약',
    bidNtceSttusNm: '공고', asignBdgtAmt: '200000000', bidNtceDate: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)} 09:00:00`,
    bidClseDate: '2026-12-10', bidClseTm: '1800', indstrytyLmtYn: 'N', rgnLmtYn: 'N',
  };
  const open = {
    ...general, bidNtceNo: `O${day}`, bidNtceNm: '일반 조사 용역', asignBdgtAmt: '100000000',
  };
  return [general, open];
}

function resultRows(day) {
  const base = {
    bidNtceNo: `R${day}`, bidNtceOrd: '00', bidNtceNm: `전략 자문 용역 ${day}`, ntceInsttNm: '샘플 기관',
    bssAmt: '180000000', opengDate: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`, opengTm: '1000',
    opengRsltDivNm: '개찰완료',
  };
  return [
    { ...base, opengRank: '1', bidprcCorpNm: '샘플 업체 가', bidprcCorpBizrno: '1234567890', bidprcAmt: '171000000', bidprcRt: '95.0', sucsfYn: 'Y', fnlSucsfCorpNm: '샘플 업체 가', fnlSucsfCorpBizrno: '1234567890', fnlSucsfAmt: '171000000' },
    { ...base, opengRank: '2', bidprcCorpNm: '샘플 업체 나', bidprcCorpBizrno: '', bidprcAmt: '172000000', bidprcRt: '95.5', sucsfYn: 'N' },
    { ...base, opengRank: '', bidprcCorpNm: '샘플 업체 다', bidprcCorpBizrno: '2222222222', bidprcAmt: '173000000', bidprcRt: '96.1', sucsfYn: 'N' },
  ];
}

/**
 * 가짜 API. handlers[endpoint](params) 가 { status, body } 를 돌려줍니다.
 * 모든 요청의 파라미터를 calls에 기록합니다.
 */
function makeApi(overrides = {}) {
  const calls = [];
  const handlers = {
    [ENDPOINTS.bidNotice]: (p) => {
      const day = p.bidNtceBgnDt.slice(0, 8);
      const forced = overrides.bids && overrides.bids(day, calls.length);
      if (forced) return forced;
      return { status: 200, body: ok(bidItems(day), 2) };
    },
    [ENDPOINTS.preSpec]: () => ({
      status: 200,
      body: ok([
        { bfSpecRgstNo: 'S1', prdctClsfcNoNm: '전략 연구 용역', bsnsDivNm: '일반용역', asignBdgtAmt: '160000000', rcptDt: '2026-12-01 10:00:00' },
        { bfSpecRgstNo: 'S2', prdctClsfcNoNm: '전략 연구 용역', bsnsDivNm: '일반용역', asignBdgtAmt: '100000000', rcptDt: '2026-12-01 10:00:00' },
      ], 2),
    }),
    [ENDPOINTS.orderPlan]: (p) => {
      if (p.inqryBgnDt.startsWith('20270201')) {
        // 미래 월 정상 0건: items 속성 없음
        return { status: 200, body: { response: { header: { resultCode: '00', resultMsg: '정상' }, body: { totalCount: 0 } } } };
      }
      return {
        status: 200,
        body: ok([{ orderPlanUntyNo: `OP${p.inqryBgnDt.slice(0, 8)}`, bizNm: '경영전략 수립', orderContrctAmt: '300000000', orderYear: '2026', orderMnth: '12' }], 1),
      };
    },
    [ENDPOINTS.opening]: (p) => {
      const day = p.opengBgnDt.slice(0, 8);
      const forced = overrides.results && overrides.results(day);
      if (forced) return forced;
      return { status: 200, body: ok(resultRows(day), 3) };
    },
  };
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const endpoint = u.origin + u.pathname;
    const params = Object.fromEntries(u.searchParams.entries());
    calls.push({ endpoint, params });
    const handler = handlers[endpoint];
    if (!handler) throw new Error(`알 수 없는 주소: ${endpoint}`);
    const r = handler(params);
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? '');
    return new Response(text, { status: r.status ?? 200 });
  };
  return { fetchImpl, calls };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'njt-collect-'));
}

function run(dataDir, fetchImpl, extra = {}) {
  const logs = [];
  const promise = collectAll({
    serviceKey: KEY,
    keywords: KW,
    dataDir,
    fetchImpl,
    now: NOW,
    retryDelaysMs: [0, 0],
    onLog: (line) => logs.push(line),
    ...extra,
  });
  return { promise, logs };
}

test('전체 수집: 다섯 탭 저장, 필터 결과와 상태 기록', async () => {
  const dir = tempDir();
  try {
    const api = makeApi();
    const { promise, logs } = run(dir, api.fetchImpl);
    const result = await promise;
    assert.equal(result.ok, true);
    assert.equal(result.tabs.length, 5);

    const bids = readDataset(dir, 'bids');
    assert.equal(bids.filteredCount, 30, '일반 조건 통과: 날짜 30개');
    assert.ok(bids.items.every((i) => i.id.startsWith('G') && i.budget === 200000000));
    assert.equal(bids.startDate, '20261102');
    assert.equal(bids.endDate, '20261201');
    assert.equal(bids.keywordCount, 2);
    assert.equal(bids.minBudget, 150000000);
    assert.equal(bids.totalScanned, 60, '일 2건 × 30일');
    assert.equal(bids.schemaVersion, 1);
    assert.ok(!Number.isNaN(Date.parse(bids.fetchedAt)));

    const open = readDataset(dir, 'openbids');
    assert.equal(open.filteredCount, 30);
    assert.ok(open.items.every((i) => i.id.startsWith('O') && i.budget === 100000000));
    assert.equal(open.keywordCount, 0);
    assert.equal(open.maxBudget, 200000000);

    const pre = readDataset(dir, 'prespecs');
    assert.deepEqual(pre.items.map((i) => i.id), ['S1']);
    assert.equal(pre.totalScanned, 2);

    const plans = readDataset(dir, 'orderplans');
    // 게시일 월 구간 5개 중 2027-02 구간은 정상 0건(items 생략)이므로 4건
    assert.equal(plans.filteredCount, 4, '구간 5개 중 미래 월 0건 1개를 제외한 4건');
    assert.ok(plans.items.every((i) => i.orderYm === '2026-12' && i.budget === 300000000));

    const results = readDataset(dir, 'results');
    assert.equal(results.filteredCount, 7, '공고 기준 7건');
    assert.equal(results.totalScanned, 7);
    assert.equal(results.rawRows, 21, '원시 투찰 행은 별도 표시');
    assert.equal(results.items[0].bidders.length, 3);
    assert.equal(results.items[0].winner.corpName, '샘플 업체 가');

    const status = readStatus(dir);
    for (const tab of ['bids', 'openbids', 'prespecs', 'orderplans', 'results']) {
      assert.equal(status.tabs[tab].state, 'ok', tab);
      assert.equal(status.tabs[tab].error, null, tab);
      assert.ok(status.tabs[tab].lastSuccessAt, tab);
    }
    assert.equal(status.tabs.bids.startDate, '20261102');

    assert.ok(logs.length > 0);
    assert.ok(logs.every((line) => !line.includes(KEY) && !line.includes(ENCODED)), '로그에 인증키가 없어야 함');
    assert.ok(fs.readdirSync(dir).every((f) => !f.endsWith('.tmp')), '임시 파일이 남지 않아야 함');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('요청 파라미터: 인증키는 디코딩 값으로 전달, 발주계획 발주 예정월은 매 요청 동일, 개찰결과는 하루 단위', async () => {
  const dir = tempDir();
  try {
    const api = makeApi();
    await run(dir, api.fetchImpl).promise;
    assert.ok(api.calls.every((c) => c.params.ServiceKey === KEY));
    assert.ok(api.calls.every((c) => c.params.numOfRows === '999' && c.params.type === 'json'));

    const plan = api.calls.filter((c) => c.endpoint === ENDPOINTS.orderPlan);
    assert.equal(plan.length, 5);
    assert.ok(plan.every((c) => c.params.orderBgnYm === '202611' && c.params.orderEndYm === '202703'));
    assert.deepEqual(plan.map((c) => c.params.inqryBgnDt.slice(0, 8)), ['20261101', '20261201', '20270101', '20270201', '20270301']);

    const results = api.calls.filter((c) => c.endpoint === ENDPOINTS.opening);
    assert.equal(results.length, 7);
    assert.ok(results.every((c) => c.params.bsnsDivCd === '5' && c.params.opengBgnDt.slice(0, 8) === c.params.opengEndDt.slice(0, 8)));

    const bids = api.calls.filter((c) => c.endpoint === ENDPOINTS.bidNotice);
    assert.equal(bids.length, 30, '입찰공고는 하루씩 30번');
    assert.ok(bids.every((c) => c.params.bidNtceBgnDt.endsWith('0000') && c.params.bidNtceEndDt.endsWith('2359')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('실패한 탭은 이전 데이터 파일을 그대로 두고 오류만 기록', async () => {
  const dir = tempDir();
  try {
    await run(dir, makeApi().fetchImpl).promise;
    const beforeBids = fs.readFileSync(path.join(dir, 'bids.json'), 'utf8');
    const beforeOpen = fs.readFileSync(path.join(dir, 'openbids.json'), 'utf8');

    const failing = makeApi({ bids: (day) => (day === '20261128' ? { status: 403, body: '' } : null) });
    const { promise, logs } = run(dir, failing.fetchImpl);
    const result = await promise;
    assert.equal(result.ok, false);

    assert.equal(fs.readFileSync(path.join(dir, 'bids.json'), 'utf8'), beforeBids, '입찰공고 이전 파일 유지');
    assert.equal(fs.readFileSync(path.join(dir, 'openbids.json'), 'utf8'), beforeOpen, '2억 미만 이전 파일 유지');

    const status = readStatus(dir);
    assert.equal(status.tabs.bids.state, 'error');
    assert.equal(status.tabs.bids.error.category, 'auth');
    assert.equal(status.tabs.bids.error.range, '20261128');
    assert.equal(status.tabs.bids.error.retryable, false);
    assert.ok(status.tabs.bids.lastSuccessAt, '마지막 성공 시각은 남아 있어야 함');
    assert.equal(status.tabs.openbids.state, 'error');
    assert.equal(status.tabs.prespecs.state, 'ok', '다른 탭은 계속 수집');

    assert.ok(logs.every((line) => !line.includes(KEY) && !line.includes(ENCODED)));
    assert.ok(!status.tabs.bids.error.message.includes(KEY));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('일시 오류(503)는 재시도해서 성공하면 정상 저장', async () => {
  const dir = tempDir();
  try {
    let failedOnce = false;
    const api = makeApi({
      bids: (day) => {
        if (day === '20261130' && !failedOnce) {
          failedOnce = true;
          return { status: 503, body: '' };
        }
        return null;
      },
    });
    const result = await run(dir, api.fetchImpl).promise;
    assert.equal(result.ok, true);
    assert.equal(readDataset(dir, 'bids').filteredCount, 30, '30일 × 일반 조건 1건');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('인증키가 없으면 설정 오류로 시작하지 않음', async () => {
  const dir = tempDir();
  try {
    await assert.rejects(
      collectAll({ serviceKey: '', keywords: KW, dataDir: dir, fetchImpl: makeApi().fetchImpl, now: NOW }),
      (e) => e instanceof CollectError && e.category === 'config',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('같은 폴더에서 동시에 두 번 실행하지 않음 (BUSY)', async () => {
  const dir = tempDir();
  try {
    const api = makeApi();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slowFetch = async (url, init) => {
      await gate;
      return api.fetchImpl(url, init);
    };
    const first = run(dir, slowFetch).promise;
    await assert.rejects(
      collectAll({ serviceKey: KEY, keywords: KW, dataDir: dir, fetchImpl: api.fetchImpl, now: NOW }),
      (e) => e.code === 'BUSY',
    );
    release();
    assert.equal((await first).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('일부 탭만 지정하면 그 탭만 수집', async () => {
  const dir = tempDir();
  try {
    const api = makeApi();
    const result = await run(dir, api.fetchImpl, { tabs: ['prespecs'] }).promise;
    assert.equal(result.tabs.length, 1);
    assert.ok(fs.existsSync(path.join(dir, 'prespecs.json')));
    assert.equal(fs.existsSync(path.join(dir, 'bids.json')), false);
    assert.equal(readStatus(dir).tabs.bids.state, 'never');
    assert.equal(api.calls.some((c) => c.endpoint === ENDPOINTS.bidNotice), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('기본 키워드 설정으로도 실행 가능 (설정 파일 검증 포함)', async () => {
  const dir = tempDir();
  try {
    const keywords = loadKeywords(path.resolve(__dirname, '..', 'config', 'public-keywords.json'));
    const api = makeApi();
    const result = await collectAll({
      serviceKey: KEY, keywords, dataDir: dir, fetchImpl: api.fetchImpl, now: NOW, retryDelaysMs: [0, 0],
    });
    assert.equal(result.ok, true);
    assert.equal(readDataset(dir, 'bids').keywordCount, 611);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('사전규격: 30일을 7일 구간으로 나눠 요청하고, 구간이 겹치는 자료는 한 번만 남긴다', async () => {
  const dir = tempDir();
  try {
    const api = makeApi();
    await run(dir, api.fetchImpl).promise;
    const pre = api.calls.filter((c) => c.endpoint === ENDPOINTS.preSpec);
    assert.equal(pre.length, 5, '30일은 7일씩 5구간');
    const toMs = (ymd) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)));
    for (const c of pre) {
      const days = (toMs(c.params.inqryEndDt.slice(0, 8)) - toMs(c.params.inqryBgnDt.slice(0, 8))) / (24 * 60 * 60 * 1000) + 1;
      assert.ok(days <= 7, `구간은 7일을 넘지 않아야 함: ${days}`);
    }
    assert.equal(pre[0].params.inqryBgnDt.slice(0, 8), '20261102');
    assert.equal(pre[pre.length - 1].params.inqryEndDt.slice(0, 8), '20261201');
    assert.deepEqual(readDataset(dir, 'prespecs').items.map((i) => i.id), ['S1'], '구간이 겹쳐도 같은 사전규격은 한 번만');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
