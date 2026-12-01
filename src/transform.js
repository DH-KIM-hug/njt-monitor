'use strict';

// 필터 규칙(README §7.2, §8, §9, §10.2, §11.2)과 화면용 항목 모양(docs/CONTRACT.md) 변환.
// 모든 함수는 순수 함수이며 네트워크·파일을 다루지 않습니다.

const { kstToIso } = require('./kst');

const GENERAL_MIN_BUDGET = 150000000;
const OPEN_MAX_BUDGET = 200000000;

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
const orNull = (v) => {
  const s = str(v);
  return s === '' ? null : s;
};

/** 숫자 해석. 쉼표·공백·'원'을 제거하고, 숫자가 아니면 null. */
function toNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/[,\s원%]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

function positiveNumber(v) {
  const n = toNumber(v);
  return n !== null && n > 0 ? n : null;
}

/** 'Y'로 시작하면 참. 값이 없거나 'N'이면 거짓. */
const isYes = (v) => /^Y/i.test(str(v));

/** http(s) URL만 허용. 그 밖의 스킴은 null. */
function safeHttpUrl(v) {
  const s = str(v);
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    return new URL(s).href;
  } catch {
    return null;
  }
}

/** 사업자등록번호: 숫자만 남긴 문자열. 숫자로 바꾸지 않습니다. */
function bizno(v) {
  const digits = str(v).replace(/\D/g, '');
  return digits === '' ? null : digits;
}

function contactOf(name, tel) {
  const n = orNull(name);
  const t = orNull(tel);
  return n || t ? { name: n, tel: t } : null;
}

const joinDateTime = (date, time) => [str(date), str(time)].filter(Boolean).join(' ');

/* ───────── 입찰공고 ───────── */

/** 일반 입찰공고 탭 조건 (README §7.2). */
function bidBudget(raw) {
  return positiveNumber(raw.asignBdgtAmt) ?? positiveNumber(raw.presmptPrce);
}

/** 키워드 판정: 제외 키워드가 하나라도 있으면 제외, 포함 키워드 중 하나라도 있어야 통과. 대소문자 구분. */
function matchKeywords(text, include, exclude) {
  const t = str(text);
  if (exclude.some((k) => t.includes(k))) return false;
  return include.some((k) => t.includes(k));
}

/**
 * 수요기관 조건(운영자 설정, 설정 파일의 demandInstitutions): 목록이 비어 있으면 거르지 않습니다.
 * 목록이 있으면 수요기관 이름이 목록의 이름 중 하나를 포함해야 합니다. 공백과 대소문자는 무시합니다.
 */
function matchInstitution(name, list) {
  const squash = (s) => str(s).replace(/\s+/g, '').toLowerCase();
  const needles = (Array.isArray(list) ? list : []).map(squash).filter(Boolean);
  if (needles.length === 0) return true;
  const target = squash(name);
  if (target === '') return false;
  return needles.some((needle) => target.includes(needle));
}

function passGeneralBid(raw, kw) {
  if (str(raw.bsnsDivNm) !== '용역') return false;
  if (!['일반경쟁', '제한경쟁'].includes(str(raw.cntrctCnclsMthdNm))) return false;
  if (str(raw.bidwinrDcsnMthdNm) !== '협상에의한계약') return false;
  if (str(raw.bidNtceSttusNm) === '취소공고') return false;
  const budget = bidBudget(raw);
  if (budget === null || budget < GENERAL_MIN_BUDGET) return false;
  if (!matchKeywords(raw.bidNtceNm, kw.keywords, kw.excludeKeywords)) return false;
  return matchInstitution(raw.dmndInsttNm, kw.demandInstitutions);
}

/** 제한 없는 2억 미만 탭 (README §8). 키워드와 1.5억 하한은 적용하지 않습니다. */
function passOpenBid(raw) {
  if (str(raw.bsnsDivNm) !== '용역') return false;
  if (str(raw.cntrctCnclsMthdNm) !== '일반경쟁') return false;
  if (str(raw.bidwinrDcsnMthdNm) !== '협상에의한계약') return false;
  if (str(raw.bidNtceSttusNm) === '취소공고') return false;
  const budget = bidBudget(raw);
  if (budget === null || budget <= 0 || budget >= OPEN_MAX_BUDGET) return false;
  if (isYes(raw.indstrytyLmtYn) || isYes(raw.rgnLmtYn)) return false;
  return true;
}

function toBidItem(raw) {
  const no = str(raw.bidNtceNo);
  const ord = str(raw.bidNtceOrd);
  return {
    id: `${no}-${ord}`,
    bidNtceNo: no,
    bidNtceOrd: ord,
    name: str(raw.bidNtceNm),
    ntceInstt: orNull(raw.ntceInsttNm),
    dmndInstt: orNull(raw.dmndInsttNm),
    budget: bidBudget(raw),
    postedAt: kstToIso(raw.bidNtceDate),
    deadlineAt: kstToIso(joinDateTime(raw.bidClseDate, raw.bidClseTm)),
    openAt: kstToIso(joinDateTime(raw.opengDate, raw.opengTm)),
    contractMethod: orNull(raw.cntrctCnclsMthdNm),
    awardMethod: orNull(raw.bidwinrDcsnMthdNm),
    status: orNull(raw.bidNtceSttusNm),
    industryLimit: isYes(raw.indstrytyLmtYn),
    regionLimit: isYes(raw.rgnLmtYn),
    industryName: orNull(raw.bidprcPsblIndstrytyNm),
    url: safeHttpUrl(raw.bidNtceUrl),
    docUrls: [raw.ntceDocFileUrl1, raw.ntceDocFileUrl2, raw.ntceDocFileUrl3]
      .map(safeHttpUrl)
      .filter(Boolean),
    contact: contactOf(raw.ntceInsttOfclNm, raw.ntceInsttOfclTel),
  };
}

function bidKey(raw) {
  const no = str(raw.bidNtceNo);
  return no ? `${no}|${str(raw.bidNtceOrd)}` : JSON.stringify(raw);
}

/* ───────── 사전규격 ───────── */

function passPreSpec(raw, kw) {
  if (str(raw.bsnsDivNm) !== '일반용역') return false;
  const budget = positiveNumber(raw.asignBdgtAmt);
  if (budget === null || budget < GENERAL_MIN_BUDGET) return false;
  if (!matchKeywords(raw.prdctClsfcNoNm, kw.keywords, kw.excludeKeywords)) return false;
  return matchInstitution(raw.rlDminsttNm, kw.demandInstitutions);
}

function toPreSpecItem(raw) {
  return {
    id: str(raw.bfSpecRgstNo),
    name: str(raw.prdctClsfcNoNm),
    orderInstt: orNull(raw.orderInsttNm),
    demandInstt: orNull(raw.rlDminsttNm),
    budget: positiveNumber(raw.asignBdgtAmt),
    postedAt: kstToIso(raw.rcptDt),
    deadlineAt: kstToIso(raw.opninRgstClseDt),
    bizDiv: orNull(raw.bsnsDivNm),
    docUrl: safeHttpUrl(raw.specDocFileUrl1),
    contact: contactOf(raw.ofclNm, raw.ofclTelNo),
  };
}

function preSpecKey(raw) {
  return str(raw.bfSpecRgstNo) || JSON.stringify(raw);
}

/* ───────── 발주계획 ───────── */

/** 사업명 대체 순서: bizNm → prdctClsfcNoNm → dtilPrdctClsfcNoNm (README §10.2). */
function orderPlanName(raw) {
  return str(raw.bizNm) || str(raw.prdctClsfcNoNm) || str(raw.dtilPrdctClsfcNoNm);
}

function orderPlanBudget(raw) {
  return positiveNumber(raw.orderContrctAmt) ?? positiveNumber(raw.sumOrderAmt);
}

function passOrderPlan(raw, kw) {
  const budget = orderPlanBudget(raw);
  if (budget === null || budget < GENERAL_MIN_BUDGET) return false;
  return matchKeywords(orderPlanName(raw), kw.keywords, kw.excludeKeywords);
}

function toOrderPlanItem(raw) {
  const year = str(raw.orderYear);
  const month = str(raw.orderMnth);
  return {
    id: str(raw.orderPlanUntyNo),
    name: orderPlanName(raw),
    orderInstt: orNull(raw.orderInsttNm),
    totalMngInstt: orNull(raw.totlmngInsttNm),
    dept: orNull(raw.deptNm),
    budget: orderPlanBudget(raw),
    contractMethod: orNull(raw.cntrctMthdNm),
    procurementMethod: orNull(raw.prcrmntMethd),
    bizType: orNull(raw.bsnsTyNm),
    bizDiv: orNull(raw.bsnsDivNm),
    orderYm: year && month ? `${year}-${month.padStart(2, '0')}` : null,
    postedAt: kstToIso(raw.nticeDt),
    changedAt: kstToIso(raw.chgDt),
    bidNoList: orNull(raw.bidNtceNoList),
    contact: contactOf(raw.ofclNm, raw.telNo),
  };
}

function orderPlanKey(raw) {
  return str(raw.orderPlanUntyNo) || JSON.stringify(raw);
}

/* ───────── 개찰결과 ───────── */

/** 원시 투찰 행 한 줄의 중복 판정 키. 같은 행이 페이지 경계에서 두 번 오는 경우를 제거합니다. */
function resultRowKey(raw) {
  return [
    str(raw.bidNtceNo), str(raw.bidNtceOrd), str(raw.opengRank),
    str(raw.bidprcCorpBizrno), str(raw.bidprcAmt), str(raw.bidprcCorpNm),
  ].join('|');
}

/** 행들을 공고 단위로 묶습니다. 공고번호가 없는 행은 버립니다. */
function groupResults(rows) {
  const groups = new Map();
  for (const row of rows) {
    const no = str(row.bidNtceNo);
    if (!no) continue;
    const ord = str(row.bidNtceOrd);
    const key = `${no}\u0001${ord}`;
    if (!groups.has(key)) groups.set(key, { no, ord, rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()];
}

function firstStr(rows, field) {
  for (const row of rows) {
    const s = str(row[field]);
    if (s) return s;
  }
  return '';
}

/** 예산: bssAmt → presmptPrce → rsrvtnPrce 순서로 처음 유효한 값 (README §11.2). */
function groupBudget(rows) {
  for (const field of ['bssAmt', 'presmptPrce', 'rsrvtnPrce']) {
    for (const row of rows) {
      const n = positiveNumber(row[field]);
      if (n !== null) return n;
    }
  }
  return null;
}

function passResultGroup(group, kw) {
  const budget = groupBudget(group.rows);
  if (budget === null || budget < GENERAL_MIN_BUDGET) return false;
  if (!matchKeywords(firstStr(group.rows, 'bidNtceNm'), kw.keywords, kw.excludeKeywords)) return false;
  return matchInstitution(firstStr(group.rows, 'dmndInsttNm'), kw.demandInstitutions);
}

function toResultItem(group) {
  const rows = group.rows;
  const winnerRow = rows.find((row) => str(row.fnlSucsfCorpNm));
  const winner = winnerRow
    ? {
      corpName: str(winnerRow.fnlSucsfCorpNm),
      bizno: bizno(winnerRow.fnlSucsfCorpBizrno),
      amount: toNumber(winnerRow.fnlSucsfAmt),
      rate: toNumber(winnerRow.fnlSucsfRt),
      date: kstToIso(winnerRow.fnlSucsfDate),
    }
    : null;

  const bidders = [];
  const seen = new Set();
  for (const row of rows) {
    const corp = str(row.bidprcCorpNm);
    const amount = toNumber(row.bidprcAmt);
    if (!corp && amount === null) continue;
    const rankNumber = toNumber(row.opengRank);
    const bidder = {
      rank: rankNumber !== null && rankNumber > 0 ? rankNumber : null,
      corpName: corp || null,
      bizno: bizno(row.bidprcCorpBizrno),
      ceoName: orNull(row.bidprcCorpCeoNm),
      amount,
      rate: toNumber(row.bidprcRt),
      passed: orNull(row.sucsfYn),
      reason: orNull(row.dqlfctnRsn),
      bidDate: kstToIso(row.bidprcDate),
    };
    const dedupeKey = resultRowKey(row);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    bidders.push(bidder);
  }
  // 순위 오름차순. 순위가 없는 항목은 뒤쪽에 두고, 1위로 취급하지 않습니다.
  bidders.sort((a, b) => {
    if (a.rank === null && b.rank === null) return 0;
    if (a.rank === null) return 1;
    if (b.rank === null) return -1;
    return a.rank - b.rank;
  });

  return {
    id: `${group.no}-${group.ord}`,
    bidNtceNo: group.no,
    bidNtceOrd: group.ord,
    name: firstStr(rows, 'bidNtceNm'),
    ntceInstt: orNull(firstStr(rows, 'ntceInsttNm')),
    dmndInstt: orNull(firstStr(rows, 'dmndInsttNm')),
    budget: groupBudget(rows),
    openAt: kstToIso(joinDateTime(firstStr(rows, 'opengDate'), firstStr(rows, 'opengTm'))),
    status: orNull(firstStr(rows, 'opengRsltDivNm')),
    lowerLimitRate: toNumber(firstStr(rows, 'sucsfLwstlmtRt')),
    winner,
    bidders,
    rawRows: rows.length,
  };
}

module.exports = {
  GENERAL_MIN_BUDGET,
  OPEN_MAX_BUDGET,
  toNumber,
  positiveNumber,
  isYes,
  safeHttpUrl,
  bizno,
  matchKeywords,
  matchInstitution,
  passGeneralBid,
  passOpenBid,
  toBidItem,
  bidKey,
  passPreSpec,
  toPreSpecItem,
  preSpecKey,
  passOrderPlan,
  toOrderPlanItem,
  orderPlanKey,
  resultRowKey,
  groupResults,
  passResultGroup,
  toResultItem,
};
