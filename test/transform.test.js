'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('../src/transform');

const KW = { keywords: ['전략', 'AI'], excludeKeywords: ['감리'] };

const bidRaw = (over = {}) => ({
  bidNtceNo: 'T20261201001',
  bidNtceOrd: '00',
  bidNtceNm: '디지털 전략 수립 용역',
  bsnsDivNm: '용역',
  cntrctCnclsMthdNm: '일반경쟁',
  bidwinrDcsnMthdNm: '협상에의한계약',
  bidNtceSttusNm: '공고',
  asignBdgtAmt: '200000000',
  presmptPrce: '180000000',
  bidNtceDate: '2026-12-01 09:00:00',
  bidClseDate: '2026-12-10',
  bidClseTm: '1800',
  indstrytyLmtYn: 'N',
  rgnLmtYn: 'N',
  ...over,
});

test('toNumber: 쉼표·원·공백 제거, 숫자 아니면 null', () => {
  assert.equal(t.toNumber('150,000,000원'), 150000000);
  assert.equal(t.toNumber(' 12 '), 12);
  assert.equal(t.toNumber('abc'), null);
  assert.equal(t.toNumber(''), null);
  assert.equal(t.toNumber(null), null);
  assert.equal(t.toNumber(7), 7);
});

test('bizno: 하이픈 제거한 숫자 문자열, 숫자로 바꾸지 않음', () => {
  assert.equal(t.bizno('123-45-67890'), '1234567890');
  assert.equal(t.bizno('0123456789'), '0123456789');
  assert.equal(t.bizno(''), null);
});

test('isYes: Y로 시작하면 참, 없거나 N이면 거짓', () => {
  assert.equal(t.isYes('Y'), true);
  assert.equal(t.isYes('N'), false);
  assert.equal(t.isYes(undefined), false);
});

test('safeHttpUrl: http(s)만 허용', () => {
  assert.equal(t.safeHttpUrl('https://example.org/a'), 'https://example.org/a');
  assert.equal(t.safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(t.safeHttpUrl('data:text/html,x'), null);
  assert.equal(t.safeHttpUrl('ftp://example.org'), null);
});

test('일반 입찰 필터: 통과 조건', () => {
  assert.equal(t.passGeneralBid(bidRaw(), KW), true);
});

test('일반 입찰 필터: 각 조건 위반은 제외', () => {
  assert.equal(t.passGeneralBid(bidRaw({ bsnsDivNm: '물품' }), KW), false);
  assert.equal(t.passGeneralBid(bidRaw({ cntrctCnclsMthdNm: '수의계약' }), KW), false);
  assert.equal(t.passGeneralBid(bidRaw({ cntrctCnclsMthdNm: '제한경쟁' }), KW), true, '제한경쟁도 허용');
  assert.equal(t.passGeneralBid(bidRaw({ bidwinrDcsnMthdNm: '최저가' }), KW), false);
  assert.equal(t.passGeneralBid(bidRaw({ bidNtceSttusNm: '취소공고' }), KW), false);
  assert.equal(t.passGeneralBid(bidRaw({ asignBdgtAmt: '149999999', presmptPrce: '0' }), KW), false);
});

test('일반 입찰 필터: 예산은 asignBdgtAmt 우선, 없거나 0이면 presmptPrce', () => {
  assert.equal(t.passGeneralBid(bidRaw({ asignBdgtAmt: '0', presmptPrce: '150000000' }), KW), true);
  assert.equal(t.passGeneralBid(bidRaw({ asignBdgtAmt: '', presmptPrce: '150000000' }), KW), true);
  assert.equal(t.toBidItem(bidRaw({ asignBdgtAmt: '0', presmptPrce: '150000000' })).budget, 150000000);
});

test('키워드: 포함 중 하나라도, 제외는 하나라도 있으면 제외, 대소문자 구분', () => {
  assert.equal(t.passGeneralBid(bidRaw({ bidNtceNm: '단순 용역' }), KW), false, '포함 키워드 없음');
  assert.equal(t.passGeneralBid(bidRaw({ bidNtceNm: 'AI 전략 감리 용역' }), KW), false, '제외 키워드 우선');
  assert.equal(t.passGeneralBid(bidRaw({ bidNtceNm: 'ai 도입 용역' }), KW), false, '소문자 ai는 AI와 다름');
  assert.equal(t.passGeneralBid(bidRaw({ bidNtceNm: 'AI 도입 용역' }), KW), true);
});

test('2억 미만 탭: 일반경쟁만, 2억 미만, 업종·지역 제한 없음, 키워드 미적용', () => {
  const ok = bidRaw({ cntrctCnclsMthdNm: '일반경쟁', asignBdgtAmt: '199999999', bidNtceNm: '키워드 없는 용역' });
  assert.equal(t.passOpenBid(ok), true);
  assert.equal(t.passOpenBid(bidRaw({ cntrctCnclsMthdNm: '제한경쟁', asignBdgtAmt: '100000000' })), false);
  assert.equal(t.passOpenBid(bidRaw({ asignBdgtAmt: '200000000' })), false, '2억 이상 제외');
  assert.equal(t.passOpenBid(bidRaw({ asignBdgtAmt: '0', presmptPrce: '0' })), false, '0원 이하 제외');
  assert.equal(t.passOpenBid(bidRaw({ asignBdgtAmt: '100000000', indstrytyLmtYn: 'Y' })), false);
  assert.equal(t.passOpenBid(bidRaw({ asignBdgtAmt: '100000000', rgnLmtYn: 'Y' })), false);
  assert.equal(t.passOpenBid(bidRaw({ asignBdgtAmt: '100000000', indstrytyLmtYn: undefined, rgnLmtYn: undefined })), true);
  assert.equal(t.passOpenBid(bidRaw({ asignBdgtAmt: '100000000', bidNtceSttusNm: '취소공고' })), false);
});

test('입찰 항목 변환: 연락처와 URL 처리, 날짜는 KST→ISO', () => {
  const item = t.toBidItem(bidRaw({
    bidNtceUrl: 'javascript:alert(1)',
    ntceDocFileUrl1: 'https://example.org/doc1.hwp',
    ntceDocFileUrl2: 'ftp://nope',
    ntceInsttOfclNm: '샘플 담당자',
    ntceInsttOfclTel: '000-0000-0000',
  }));
  assert.equal(item.id, 'T20261201001-00');
  assert.equal(item.url, null, 'javascript: 링크는 버림');
  assert.deepEqual(item.docUrls, ['https://example.org/doc1.hwp']);
  assert.deepEqual(item.contact, { name: '샘플 담당자', tel: '000-0000-0000' });
  assert.equal(item.postedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(item.deadlineAt, '2026-12-10T09:00:00.000Z');
  assert.equal(item.industryLimit, false);
});

test('사전규격 필터: 일반용역, 1.5억 이상, 키워드는 prdctClsfcNoNm에 적용', () => {
  const raw = { bfSpecRgstNo: 'B1', prdctClsfcNoNm: '전략 연구', bsnsDivNm: '일반용역', asignBdgtAmt: '160000000' };
  assert.equal(t.passPreSpec(raw, KW), true);
  assert.equal(t.passPreSpec({ ...raw, bsnsDivNm: '물품' }, KW), false);
  assert.equal(t.passPreSpec({ ...raw, asignBdgtAmt: '149999999' }, KW), false);
  assert.equal(t.passPreSpec({ ...raw, prdctClsfcNoNm: '감리 전략' }, KW), false);
});

test('발주계획: 사업명 대체 순서, 예산은 orderContrctAmt → sumOrderAmt', () => {
  const raw = {
    orderPlanUntyNo: 'OP1', bizNm: '', prdctClsfcNoNm: '경영전략 수립', dtilPrdctClsfcNoNm: 'x',
    orderContrctAmt: '0', sumOrderAmt: '300000000', orderYear: '2026', orderMnth: '12',
  };
  const item = t.toOrderPlanItem(raw);
  assert.equal(item.name, '경영전략 수립');
  assert.equal(item.budget, 300000000);
  assert.equal(item.orderYm, '2026-12');
  assert.equal(t.passOrderPlan(raw, KW), true);
  assert.equal(t.passOrderPlan({ ...raw, bizNm: '감리 전략' }, KW), false, '사업명에 제외 키워드');
});

test('개찰결과: 행을 공고 단위로 묶고, 순위 정렬, 순위 없음은 뒤쪽, 중복 행 제거', () => {
  const base = { bidNtceNo: 'R1', bidNtceOrd: '01', bidNtceNm: '전략 자문 용역', ntceInsttNm: '샘플 기관', bssAmt: '', presmptPrce: '180000000', opengDate: '2026-12-01', opengTm: '1000', opengRsltDivNm: '개찰완료', sucsfLwstlmtRt: '87.745' };
  const rows = [
    { ...base, opengRank: '2', bidprcCorpNm: '샘플 업체 나', bidprcCorpBizrno: '222-22-22222', bidprcAmt: '170000000', bidprcRt: '94.4', sucsfYn: 'N', dqlfctnRsn: '', bidprcDate: '2026-12-01 10:01:00' },
    { ...base, opengRank: '1', bidprcCorpNm: '샘플 업체 가', bidprcCorpBizrno: '1234567890', bidprcAmt: '171000000', bidprcRt: '95.0', sucsfYn: 'Y', bidprcDate: '2026-12-01 10:00:00', fnlSucsfCorpNm: '샘플 업체 가', fnlSucsfCorpBizrno: '123-45-67890', fnlSucsfAmt: '171000000', fnlSucsfRt: '95.0', fnlSucsfDate: '2026-12-01' },
    { ...base, opengRank: '', bidprcCorpNm: '샘플 업체 다', bidprcCorpBizrno: '', bidprcAmt: '175000000', bidprcRt: '97.2', sucsfYn: 'N' },
    { ...base, opengRank: '1', bidprcCorpNm: '샘플 업체 가', bidprcCorpBizrno: '1234567890', bidprcAmt: '171000000', bidprcRt: '95.0', sucsfYn: 'Y', bidprcDate: '2026-12-01 10:00:00' },
  ];
  const groups = t.groupResults(rows);
  assert.equal(groups.length, 1);
  const item = t.toResultItem(groups[0]);
  assert.equal(item.id, 'R1-01');
  assert.equal(item.rawRows, 4);
  assert.equal(item.budget, 180000000, 'bssAmt가 비어 있으면 presmptPrce');
  assert.equal(item.openAt, '2026-12-01T01:00:00.000Z');
  assert.deepEqual(item.bidders.map((b) => b.corpName), ['샘플 업체 가', '샘플 업체 나', '샘플 업체 다']);
  assert.equal(item.bidders[2].rank, null, '순위 없음은 1위로 취급하지 않음');
  assert.equal(item.winner.corpName, '샘플 업체 가');
  assert.equal(item.winner.bizno, '1234567890');
});

test('개찰결과: 공고번호 없는 행은 버리고, 낙찰 정보가 없으면 winner는 null', () => {
  const rows = [
    { bidNtceNo: '', bidNtceOrd: '00', bidNtceNm: '없음' },
    { bidNtceNo: 'R2', bidNtceOrd: '00', bidNtceNm: '전략 용역', presmptPrce: '160000000', bidprcCorpNm: '샘플 업체 라', bidprcAmt: '150000000' },
  ];
  const groups = t.groupResults(rows);
  assert.equal(groups.length, 1);
  const item = t.toResultItem(groups[0]);
  assert.equal(item.winner, null);
  assert.equal(item.bidders[0].bizno, null, '사업자번호 없음은 null');
});

test('개찰결과 필터: 예산은 bssAmt → presmptPrce → rsrvtnPrce 순서', () => {
  const groupOf = (over) => ({ no: 'G', ord: '00', rows: [{ bidNtceNm: '전략 용역', ...over }] });
  assert.equal(t.passResultGroup(groupOf({ bssAmt: '150000000' }), KW), true);
  assert.equal(t.passResultGroup(groupOf({ bssAmt: '149999999', presmptPrce: '200000000' }), KW), false);
  assert.equal(t.passResultGroup(groupOf({ rsrvtnPrce: '160000000' }), KW), true);
  assert.equal(t.passResultGroup(groupOf({ bssAmt: '160000000', bidNtceNm: '단순 용역' }), KW), false);
});

/* ───────── 수요기관 조건 (운영자 설정) ───────── */

const KW_INST = { keywords: ['전략', 'AI'], excludeKeywords: ['감리'], demandInstitutions: ['한국전력공사', '국토교통부'] };

test('수요기관 조건: 목록이 비어 있으면 어떤 수요기관도 거르지 않는다', () => {
  assert.equal(t.matchInstitution('아무 기관', []), true);
  assert.equal(t.matchInstitution('', undefined), true);
  assert.equal(t.matchInstitution('', ['  ']), true, '공백뿐인 이름은 조건으로 치지 않음');
  assert.equal(t.passGeneralBid(bidRaw({ dmndInsttNm: '아무 기관' }), KW), true);
});

test('수요기관 조건: 목록 이름을 포함하면 통과하고, 공백과 대소문자는 무시한다', () => {
  assert.equal(t.matchInstitution('한국전력공사 본사', ['한국전력공사']), true);
  assert.equal(t.matchInstitution('한국 전력 공사', ['한국전력공사']), true);
  assert.equal(t.matchInstitution('KISA 본원', ['kisa']), true);
  assert.equal(t.matchInstitution('경기도청', ['한국전력공사', '국토교통부']), false);
});

test('수요기관 조건: 수요기관 이름이 없으면 목록이 있을 때 제외한다', () => {
  assert.equal(t.matchInstitution('', ['한국전력공사']), false);
  assert.equal(t.matchInstitution(null, ['한국전력공사']), false);
});

test('수요기관 조건: 일반 입찰, 사전규격, 개찰결과에 적용하고 2억 미만 탭에는 적용하지 않는다', () => {
  assert.equal(t.passGeneralBid(bidRaw({ dmndInsttNm: '경기도청' }), KW_INST), false);
  assert.equal(t.passGeneralBid(bidRaw({ dmndInsttNm: '한국전력공사 본사' }), KW_INST), true);

  const spec = { bsnsDivNm: '일반용역', asignBdgtAmt: '200000000', prdctClsfcNoNm: '전략 수립', rlDminsttNm: '경기도청' };
  assert.equal(t.passPreSpec(spec, KW_INST), false);
  assert.equal(t.passPreSpec({ ...spec, rlDminsttNm: '국토교통부 항공' }, KW_INST), true);

  const group = { rows: [{ bidNtceNm: '전략 과제', bssAmt: '200000000', dmndInsttNm: '경기도청' }] };
  assert.equal(t.passResultGroup(group, KW_INST), false);
  assert.equal(t.passResultGroup({ rows: [{ ...group.rows[0], dmndInsttNm: '한국전력공사' }] }, KW_INST), true);

  // 2억 미만 탭은 키워드와 수요기관 조건을 쓰지 않습니다 (README §8)
  assert.equal(t.passOpenBid(bidRaw({ dmndInsttNm: '경기도청', asignBdgtAmt: '100000000' })), true);
});
