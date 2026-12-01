'use strict';

// 나라장터 모니터 화면. 로컬 서버(desktop)와 GitHub Pages(static) 두 모드를 같은 코드로 처리합니다.
// 자료의 모든 문자열은 textContent 로만 넣습니다. innerHTML 은 쓰지 않습니다.

const TABS = ['prespecs', 'bids', 'orderplans', 'results', 'openbids'];
const STATE_TEXT = { never: '수집 기록 없음', running: '수집 중', ok: '정상', error: '실패' };
const TAB_LABEL = {
  prespecs: '사전규격',
  bids: '입찰공고',
  orderplans: '발주계획',
  results: '개찰결과',
  openbids: '제한 없는 2억 미만',
};
const PAGE_SIZE = 300;
const DAY_MS = 24 * 60 * 60 * 1000;
const SOON_MS = 3 * DAY_MS;
const POLL_MS = 2000;
const IS_STATIC = document.documentElement.getAttribute('data-mode') === 'static';
const NONE = '없음';

const state = {
  tab: 'prespecs',
  data: {},
  status: null,
  meta: null,
  keywords: null,
  query: '',
  sort: 'budget-desc',
  recent24: false,
  limit: {},
  expanded: new Set(),
  company: null,
  running: false,
  statusKey: '',
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);
const NUM = new Intl.NumberFormat('ko-KR');
const KST_DATETIME = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
const KST_DAY = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
});

/* ───────── 작은 도구 함수 ───────── */

/** DOM 요소 생성. 값은 항상 텍스트 노드로 들어가므로 HTML로 해석되지 않습니다. */
function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'text') node.textContent = String(value);
      else if (key === 'className') node.className = String(value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of [].concat(children === undefined ? [] : children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** http(s) 주소만 통과시킵니다. javascript: 등 다른 스킴은 null. */
function safeUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function externalLink(url, label) {
  return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label);
}

/** 값이 없으면 '없음'. */
function text(value) {
  return value === null || value === undefined || value === '' ? NONE : String(value);
}

/** 여러 값을 한 줄로 이어 붙입니다. 모두 비어 있으면 '없음'. */
function oneLine(values) {
  const parts = values.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
  return parts.length ? parts.join(', ') : NONE;
}

function fmtMoney(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${NUM.format(value)}원` : NONE;
}

function fmtRate(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}%` : NONE;
}

function fmtDateTime(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? '알 수 없음' : KST_DATETIME.format(new Date(t));
}

function fmtDay(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? '알 수 없음' : KST_DAY.format(new Date(t));
}

/** 'YYYYMMDD' → 'YYYY-MM-DD' */
function fmtYmd(value) {
  return typeof value === 'string' && /^\d{8}$/.test(value)
    ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
    : NONE;
}

function passedText(value) {
  if (value === 'Y') return '낙찰';
  if (value === 'N') return '미낙찰';
  return text(value);
}

/* ───────── 항목 접근 ───────── */

function dateOf(tab, item) {
  return tab === 'results' ? item.openAt : item.postedAt;
}

function timeOf(tab, item) {
  const t = Date.parse(dateOf(tab, item) || '');
  return Number.isNaN(t) ? null : t;
}

function deadlineTime(item) {
  const t = Date.parse(item.deadlineAt || '');
  return Number.isNaN(t) ? null : t;
}

function searchFields(tab, item) {
  switch (tab) {
    case 'prespecs':
      return [item.name, item.orderInstt, item.demandInstt];
    case 'orderplans':
      return [item.name, item.orderInstt, item.totalMngInstt];
    case 'results':
      return [item.name, item.ntceInstt, item.dmndInstt, ...(item.bidders || []).map((b) => b.corpName)];
    default:
      return [item.name, item.ntceInstt, item.dmndInstt];
  }
}

function sortValue(tab, item, sort) {
  if (sort.startsWith('budget')) return typeof item.budget === 'number' ? item.budget : null;
  if (sort.startsWith('deadline')) return deadlineTime(item);
  return timeOf(tab, item);
}

/** 값이 없는 항목은 방향과 상관없이 항상 뒤로 보냅니다. */
function sortItems(items, tab, sort) {
  const sign = sort === 'budget-asc' || sort === 'deadline-asc' ? 1 : -1;
  return items.slice().sort((a, b) => {
    const va = sortValue(tab, a, sort);
    const vb = sortValue(tab, b, sort);
    if (va === null && vb === null) return 0;
    if (va === null) return 1;
    if (vb === null) return -1;
    return (va - vb) * sign;
  });
}

function visibleItems(tab) {
  const dataset = state.data[tab];
  if (!dataset || !Array.isArray(dataset.items)) return [];
  const query = state.query.trim().toLowerCase();
  const now = Date.now();
  let items = dataset.items;
  if (query) {
    items = items.filter((item) => searchFields(tab, item).some((field) => String(field || '').toLowerCase().includes(query)));
  }
  if (state.recent24) {
    items = items.filter((item) => {
      const t = timeOf(tab, item);
      if (t === null) return false;
      const age = now - t;
      return age >= -60 * 60 * 1000 && age <= DAY_MS;
    });
  }
  return sortItems(items, tab, state.sort);
}

function isDeadlineSoon(item) {
  const d = deadlineTime(item);
  const now = Date.now();
  return d !== null && d >= now && d - now <= SOON_MS;
}

/* ───────── 셀 만들기 ───────── */

function nameBlock(name, url, sub) {
  const label = name || '(이름 없음)';
  const safe = safeUrl(url);
  return el('div', {}, [
    el('div', { className: 'name' }, safe ? externalLink(safe, label) : label),
    sub ? el('div', { className: 'sub' }, sub) : null,
  ]);
}

function linkOrNone(url, label) {
  const safe = safeUrl(url);
  return safe ? externalLink(safe, label) : NONE;
}

/** 첨부 링크는 한 줄에 나란히 둡니다. */
function docsCell(urls) {
  const safe = (urls || []).map(safeUrl).filter(Boolean);
  if (safe.length === 0) return NONE;
  return el('span', { className: 'links' }, safe.map((url, index) => externalLink(url, `첨부 ${index + 1}`)));
}

function deadlineCell(item) {
  return el('span', { className: 'nowrap' }, [
    fmtDay(item.deadlineAt),
    isDeadlineSoon(item) ? el('span', { className: 'badge' }, '임박') : null,
  ]);
}

function companyButton(name, bizno, groupId) {
  return el('button', {
    type: 'button',
    className: 'linkbtn',
    'data-action': 'company',
    'data-name': name || '',
    'data-bizno': bizno || '',
    'data-group': groupId,
  }, name || '(업체명 없음)');
}

function winnerCell(item) {
  if (!item.winner) {
    return el('span', { className: 'muted' }, item.status ? `낙찰자 없음, ${item.status}` : '낙찰 정보 없음');
  }
  return el('div', {}, [
    companyButton(item.winner.corpName, item.winner.bizno, item.id),
    el('div', { className: 'sub' }, `${fmtMoney(item.winner.amount)} (낙찰률 ${fmtRate(item.winner.rate)})`),
  ]);
}

function participantsCell(item) {
  const expanded = state.expanded.has(item.id);
  return el('button', {
    type: 'button',
    className: 'linkbtn',
    'data-action': 'toggle',
    'data-id': item.id,
    'aria-expanded': String(expanded),
  }, `${item.bidders.length}곳 ${expanded ? '접기' : '보기'}`);
}

function biddersTable(item) {
  if (!item.bidders || item.bidders.length === 0) {
    return el('p', { className: 'muted' }, '참여업체 정보가 없습니다.');
  }
  const head = el('thead', {}, el('tr', {}, ['순위', '업체명', '투찰금액', '투찰률', '낙찰 여부', '비고']
    .map((label) => el('th', { scope: 'col', 'data-label': label }, label))));
  const rows = item.bidders.map((bidder) => el('tr', {}, [
    el('td', { 'data-label': '순위' }, bidder.rank === null || bidder.rank === undefined ? NONE : String(bidder.rank)),
    el('td', { 'data-label': '업체명' }, bidder.corpName ? companyButton(bidder.corpName, bidder.bizno, item.id) : NONE),
    el('td', { 'data-label': '투찰금액' }, fmtMoney(bidder.amount)),
    el('td', { 'data-label': '투찰률' }, fmtRate(bidder.rate)),
    el('td', { 'data-label': '낙찰 여부' }, passedText(bidder.passed)),
    el('td', { 'data-label': '비고' }, text(bidder.reason)),
  ]));
  return el('table', { className: 'grid bidders' }, [head, el('tbody', {}, rows)]);
}

/* ───────── 탭별 열 정의 ───────── */

const COLUMNS = {
  prespecs: [
    ['규격명', (x) => nameBlock(x.name, null, x.id)],
    ['발주기관', (x) => text(x.orderInstt)],
    ['수요기관', (x) => text(x.demandInstt)],
    ['예산', (x) => fmtMoney(x.budget)],
    ['등록일', (x) => fmtDay(x.postedAt)],
    ['의견 등록 마감', (x) => fmtDay(x.deadlineAt)],
    ['문서', (x) => linkOrNone(x.docUrl, '열기')],
  ],
  bids: [
    ['공고명', (x) => nameBlock(x.name, x.url, `${x.bidNtceNo}-${x.bidNtceOrd}`)],
    ['공고기관', (x) => text(x.ntceInstt)],
    ['수요기관', (x) => text(x.dmndInstt)],
    ['예산', (x) => fmtMoney(x.budget)],
    ['공고일', (x) => fmtDay(x.postedAt)],
    ['마감일', (x) => deadlineCell(x)],
    ['계약 방식', (x) => oneLine([x.contractMethod, x.awardMethod])],
    ['첨부', (x) => docsCell(x.docUrls)],
  ],
  orderplans: [
    ['사업명', (x) => nameBlock(x.name, null, x.id)],
    ['발주기관', (x) => text(x.orderInstt)],
    ['총괄기관', (x) => text(x.totalMngInstt)],
    ['발주 예정', (x) => text(x.orderYm)],
    ['금액', (x) => fmtMoney(x.budget)],
    ['계약 방식', (x) => oneLine([x.contractMethod, x.procurementMethod])],
    ['게시일', (x) => fmtDay(x.postedAt)],
  ],
  results: [
    ['공고명', (x) => nameBlock(x.name, null, `${x.bidNtceNo}-${x.bidNtceOrd}`)],
    ['공고기관', (x) => text(x.ntceInstt)],
    ['수요기관', (x) => text(x.dmndInstt)],
    ['예산', (x) => fmtMoney(x.budget)],
    ['개찰', (x) => fmtDateTime(x.openAt)],
    ['낙찰 업체', (x) => winnerCell(x)],
    ['참여', (x) => participantsCell(x)],
  ],
};
COLUMNS.openbids = COLUMNS.bids;

function buildRows(tab, items) {
  const rows = [];
  for (const item of items) {
    rows.push(el('tr', { className: 'item-row', 'data-key': item.id }, COLUMNS[tab].map(([label, build]) => el('td', { 'data-label': label }, build(item)))));
    if (tab === 'results' && state.expanded.has(item.id)) {
      rows.push(el('tr', { className: 'detail-row' }, el('td', { colspan: COLUMNS.results.length }, biddersTable(item))));
    }
  }
  return rows;
}

function buildTable(tab, items) {
  const head = el('thead', {}, el('tr', {}, COLUMNS[tab].map(([label]) => el('th', { scope: 'col', 'data-label': label }, label))));
  return el('table', { className: 'grid' }, [head, el('tbody', {}, buildRows(tab, items))]);
}

/* ───────── 화면 조각 ───────── */

function renderTabs() {
  for (const tab of TABS) {
    const button = $(`tab-${tab}`);
    const selected = tab === state.tab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  $('panel').setAttribute('aria-labelledby', `tab-${state.tab}`);
}

function infoItem(label, value) {
  return el('div', { className: 'info-item' }, [
    el('div', { className: 'info-label' }, label),
    el('div', { className: 'info-value' }, value),
  ]);
}

function renderTabInfo() {
  const tab = state.tab;
  const dataset = state.data[tab];
  const tabStatus = state.status && state.status.tabs ? state.status.tabs[tab] : null;
  const stateKey = tabStatus ? tabStatus.state : 'never';
  const bar = el('div', { className: 'info-bar' }, [
    infoItem('수집 기간', dataset ? `${fmtYmd(dataset.startDate)} ~ ${fmtYmd(dataset.endDate)}` : NONE),
    infoItem('마지막 성공', dataset ? fmtDateTime(dataset.fetchedAt) : NONE),
    infoItem('상태', el('span', { className: `state-badge state-${stateKey}` }, STATE_TEXT[stateKey] || NONE)),
  ]);
  const extra = [];
  if (tab === 'results' && dataset && typeof dataset.rawRows === 'number') {
    extra.push(el('p', { className: 'muted small' }, `투찰 행 ${NUM.format(dataset.rawRows)}건 (공고 수와 다릅니다)`));
  }
  if (tabStatus && tabStatus.error) {
    const note = dataset ? '이전 자료를 표시합니다.' : '아직 자료가 없습니다.';
    extra.push(el('p', { className: 'alert', role: 'alert' }, `${tabStatus.error.message} ${note}`));
  }
  if (!dataset) extra.push(el('p', { className: 'muted' }, '아직 수집된 자료가 없습니다.'));
  $('tab-info').replaceChildren(bar, ...extra);
}

function summaryCard(label, value) {
  return el('div', { className: 'card' }, [
    el('div', { className: 'card-label' }, label),
    el('div', { className: 'card-value' }, value),
  ]);
}

function renderSummary(visible) {
  const tab = state.tab;
  const dataset = state.data[tab];
  const budgets = visible.map((item) => item.budget).filter((b) => typeof b === 'number');
  const soon = tab === 'results' || tab === 'orderplans' ? null : visible.filter(isDeadlineSoon).length;
  const cards = [
    summaryCard('조건 맞는 건수', `${NUM.format(visible.length)}건`),
    summaryCard(tab === 'results' ? '전체 조회 공고 수' : '전체 조회 건수',
      dataset ? `${NUM.format(dataset.totalScanned)}건` : NONE),
    summaryCard('최대 예산', budgets.length ? fmtMoney(Math.max(...budgets)) : NONE),
    soon === null ? null : summaryCard('마감 임박 (72시간 이내)', `${NUM.format(soon)}건`),
    summaryCard('적용 키워드 수', tab === 'openbids'
      ? '적용 안 함'
      : (dataset ? `${NUM.format(dataset.keywordCount)}개` : NONE)),
  ];
  const shown = cards.filter(Boolean);
  $('summary').dataset.count = String(shown.length);
  $('summary').replaceChildren(...shown);
}

function renderList(visible) {
  const tab = state.tab;
  const container = $('list');
  if (!state.data[tab]) {
    container.replaceChildren(el('p', { className: 'empty' }, '아직 수집된 자료가 없습니다.'));
    return;
  }
  if (visible.length === 0) {
    container.replaceChildren(el('p', { className: 'empty' }, '조건에 맞는 자료가 없습니다.'));
    return;
  }
  const limit = state.limit[tab] || PAGE_SIZE;
  const shown = visible.slice(0, limit);
  const parts = [el('div', { className: 'table-wrap' }, buildTable(tab, shown))];
  if (visible.length > shown.length) {
    parts.push(el('p', { className: 'more' }, el('button', {
      type: 'button', className: 'btn', 'data-action': 'more',
    }, `더 보기 (${NUM.format(shown.length)} / ${NUM.format(visible.length)}건)`)));
  }
  container.replaceChildren(...parts);
}

/** 업체 이력: 사업자번호가 같은 공고를 묶습니다. 사업자번호가 없으면 이 공고 안에서만 보여줍니다. */
function renderCompany() {
  const panel = $('company');
  const company = state.company;
  if (!company || state.tab !== 'results' || !state.data.results) {
    panel.hidden = true;
    panel.replaceChildren();
    return;
  }
  const matches = [];
  for (const item of state.data.results.items) {
    if (company.bizno) {
      const bidder = item.bidders.find((b) => b.bizno === company.bizno) || null;
      const won = Boolean(item.winner && item.winner.bizno === company.bizno);
      if (bidder || won) matches.push({ item, bidder, won });
    } else if (item.id === company.groupId) {
      const bidder = item.bidders.find((b) => b.corpName === company.name) || null;
      const won = Boolean(item.winner && !item.winner.bizno && item.winner.corpName === company.name);
      if (bidder || won) matches.push({ item, bidder, won });
    }
  }
  const head = el('thead', {}, el('tr', {}, ['공고명', '개찰', '순위', '투찰금액', '투찰률', '결과']
    .map((label) => el('th', { scope: 'col', 'data-label': label }, label))));
  const rows = matches.map(({ item, bidder, won }) => el('tr', {}, [
    el('td', { 'data-label': '공고명' }, nameBlock(item.name, null, `${item.bidNtceNo}-${item.bidNtceOrd}`)),
    el('td', { 'data-label': '개찰' }, fmtDay(item.openAt)),
    el('td', { 'data-label': '순위' }, bidder && bidder.rank !== null && bidder.rank !== undefined ? String(bidder.rank) : NONE),
    el('td', { 'data-label': '투찰금액' }, bidder ? fmtMoney(bidder.amount) : NONE),
    el('td', { 'data-label': '투찰률' }, bidder ? fmtRate(bidder.rate) : NONE),
    el('td', { 'data-label': '결과' }, won ? '낙찰' : (bidder ? passedText(bidder.passed) : NONE)),
  ]));
  const body = matches.length
    ? el('table', { className: 'grid' }, [head, el('tbody', {}, rows)])
    : el('p', { className: 'muted' }, '표시할 이력이 없습니다.');
  const note = company.bizno
    ? `사업자번호가 같은 공고 ${matches.length}건을 현재 수집 기간 안에서 보여줍니다.`
    : '사업자번호가 없어 이 공고에서만 확인합니다. 이름이 같아도 다른 업체일 수 있어 다른 공고와 합치지 않습니다.';
  panel.hidden = false;
  panel.replaceChildren(
    el('h2', {}, `업체 이력: ${company.name || '(업체명 없음)'}`),
    el('p', { className: 'sub' }, note),
    body,
    el('p', {}, el('button', { type: 'button', className: 'btn', 'data-action': 'close-company' }, '닫기')),
  );
}

function renderKeywords() {
  const view = $('keyword-view');
  if (!state.keywords) {
    view.replaceChildren(el('p', { className: 'muted' }, '키워드 설정을 불러오지 못했습니다.'));
    return;
  }
  view.replaceChildren(
    el('h3', {}, `포함 키워드 (${NUM.format(state.keywords.keywords.length)}개)`),
    el('ul', { className: 'chips' }, state.keywords.keywords.map((word) => el('li', {}, word))),
    el('h3', {}, `제외 키워드 (${NUM.format(state.keywords.excludeKeywords.length)}개)`),
    el('ul', { className: 'chips' }, state.keywords.excludeKeywords.map((word) => el('li', {}, word))),
    el('h3', {}, `수요기관 (${NUM.format((state.keywords.demandInstitutions || []).length)}개)`),
    (state.keywords.demandInstitutions || []).length
      ? el('ul', { className: 'chips' }, state.keywords.demandInstitutions.map((name) => el('li', {}, name)))
      : el('p', { className: 'muted' }, '수요기관으로는 거르지 않습니다. 모든 수요기관이 통과합니다.'),
    el('p', { className: 'muted' }, '수요기관 조건은 입찰공고, 사전규격, 개찰결과에 적용합니다. 발주계획과 제한 없는 2억 미만 탭에는 적용하지 않습니다.'),
    el('p', { className: 'muted' }, '키워드와 수요기관의 추가, 삭제 요청은 운영자에게 요청하세요.'),
  );
}

function renderHeader() {
  const meta = state.meta;
  $('version-line').replaceChildren(...(meta ? [
    el('span', {}, `버전 ${meta.version}`),
    el('span', {}, `갱신 시간 ${fmtDateTime(meta.builtAt)}`),
  ] : []));
  $('refresh-btn').hidden = IS_STATIC;
  $('shutdown-btn').hidden = IS_STATIC;
  const refresh = $('refresh-btn');
  refresh.disabled = state.running;
  refresh.textContent = state.running ? '수집 중' : '새로고침';
}

function setGlobal(message) {
  $('global-status').textContent = message;
}

/* ───────── 버블 띠 (PixiJS): 지금 보는 자료를 예산 크기의 원으로 보여 줍니다. 표가 본문이고, 띠는 보조입니다. ───────── */

let bandState = 'loading'; // loading | ready | off
let bandReady = null;
let bandSignature = '';
let focusTimer = null;

function clampTo(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function loadBubbleScript() {
  return new Promise((resolve, reject) => {
    if (window.NJTBubbles) {
      resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = 'vendor/bubbles.js';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('bubbles'));
    document.head.appendChild(script);
  });
}

/** 띠는 자료가 처음 보일 때 불러옵니다. 실패하면 띠만 숨기고 표는 그대로 둡니다. */
function ensureBand() {
  if (!bandReady) {
    bandReady = loadBubbleScript()
      .then(() => window.NJTBubbles.mount($('band'), { onHover: showBandTip, onSelect: focusRow }))
      .then((api) => {
        bandState = 'ready';
        $('band').dataset.state = 'ready';
        return api;
      })
      .catch(() => {
        bandState = 'off';
        $('band').dataset.state = 'off';
        $('band-wrap').hidden = true;
        return null;
      });
  }
  return bandReady;
}

/** 원 하나에 필요한 값입니다. 표의 열과 같은 자료를 씁니다. */
function bandItems(visible) {
  const seen = new Set();
  const items = [];
  for (const item of visible) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const soon = isDeadlineSoon(item);
    let deadline = '';
    if (deadlineTime(item) !== null) {
      deadline = `${soon ? '마감 임박, ' : '마감 '}${fmtDateTime(item.deadlineAt)}`;
    }
    items.push({
      id: item.id,
      value: typeof item.budget === 'number' && item.budget > 0 ? item.budget : 0,
      urgent: soon,
      label: item.name || '(이름 없음)',
      budgetText: `예산 ${fmtMoney(item.budget)}`,
      deadlineText: deadline,
    });
  }
  return items;
}

function bandLegend(total, placed) {
  const count = placed === total
    ? `조건에 맞는 ${NUM.format(total)}건을 모두 그렸습니다.`
    : `조건에 맞는 ${NUM.format(total)}건 중 예산이 큰 ${NUM.format(placed)}건을 그렸습니다.`;
  return `원이 클수록 예산이 큽니다. 주황색은 마감 3일 이내입니다. 원을 누르면 표에서 그 항목을 찾습니다. ${count}`;
}

function renderBand(visible) {
  const wrap = $('band-wrap');
  if (bandState === 'off') {
    wrap.hidden = true;
    return;
  }
  const items = bandItems(visible);
  wrap.hidden = items.length === 0;
  if (items.length === 0) return;
  const signature = JSON.stringify(items.map((item) => [item.id, item.value, item.urgent]));
  ensureBand().then((api) => {
    if (!api) return;
    if (signature !== bandSignature) {
      $('band').dataset.count = String(api.setItems(items));
      bandSignature = signature;
    }
    $('band-legend').textContent = bandLegend(items.length, Number($('band').dataset.count) || 0);
  });
}

/** 원에 마우스를 올리면 설명 말풍선을 보여 줍니다. 말풍선은 띠 안에 머물도록 위치를 맞춥니다. */
function showBandTip(hit) {
  const tip = $('band-tip');
  if (!hit) {
    tip.hidden = true;
    return;
  }
  const data = hit.data;
  tip.replaceChildren(
    el('div', { className: 'band-tip-title' }, data.label),
    el('div', { className: 'band-tip-line' }, data.budgetText),
    data.deadlineText ? el('div', { className: 'band-tip-line' }, data.deadlineText) : null,
  );
  tip.hidden = false;
  const host = $('band');
  const left = clampTo(hit.x - tip.offsetWidth / 2, 4, host.clientWidth - tip.offsetWidth - 4);
  let top = hit.y - hit.r - tip.offsetHeight - 8;
  if (top < 4) top = hit.y + hit.r + 8;
  top = clampTo(top, 0, host.clientHeight - tip.offsetHeight);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

/** 띠에서 누른 항목을 표에서 찾아 잠시 강조합니다. 표 밖의 항목이면 그 쪽 자료를 더 보여 줍니다. */
function focusRow(id) {
  const tab = state.tab;
  showBandTip(null);
  const index = visibleItems(tab).findIndex((item) => item.id === id);
  if (index < 0) return;
  const limit = state.limit[tab] || PAGE_SIZE;
  if (index >= limit) {
    state.limit[tab] = (Math.floor(index / PAGE_SIZE) + 1) * PAGE_SIZE;
    render();
  }
  const row = document.querySelector(`#list tr.item-row[data-key="${CSS.escape(String(id))}"]`);
  if (!row) return;
  for (const old of document.querySelectorAll('#list tr.is-focus')) old.classList.remove('is-focus');
  row.classList.add('is-focus');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  row.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => row.classList.remove('is-focus'), 2200);
}

function render() {
  renderTabs();
  const visible = visibleItems(state.tab);
  renderTabInfo();
  renderSummary(visible);
  renderCompany();
  renderList(visible);
  renderBand(visible);
  renderHeader();
}

/* ───────── 데이터 읽기 ───────── */

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 자료 파일 하나가 실패해도 나머지는 불러옵니다. 실패한 탭은 이전에 보던 자료를 그대로 둡니다. */
async function loadDatasets() {
  const results = await Promise.all(TABS.map(async (tab) => {
    const url = IS_STATIC ? `data/${tab}.json` : `/api/data/${tab}`;
    try {
      return { tab, ok: true, value: await getJson(url) };
    } catch {
      return { tab, ok: false };
    }
  }));
  let failures = 0;
  for (const result of results) {
    if (result.ok) state.data[result.tab] = result.value;
    else failures += 1;
  }
  if (failures > 0) setGlobal(`자료 ${failures}개를 불러오지 못했습니다. 이전에 보던 자료를 그대로 표시합니다.`);
}

function statusKey(status) {
  if (!status || !status.tabs) return '';
  return JSON.stringify([
    status.updatedAt,
    Boolean(status.running),
    TABS.map((tab) => [status.tabs[tab] && status.tabs[tab].lastSuccessAt, status.tabs[tab] && status.tabs[tab].state]),
  ]);
}

async function loadAll() {
  try {
    if (IS_STATIC) {
      state.meta = await getJson('version.json');
      state.status = await getJson('data/status.json');
      state.keywords = await getJson('data/keywords.json');
    } else {
      state.meta = await getJson('/api/meta');
      state.status = await getJson('/api/status');
      state.keywords = await getJson('/api/keywords');
    }
    await loadDatasets();
    state.running = Boolean(state.status && state.status.running);
    state.statusKey = statusKey(state.status);
    if (!IS_STATIC && state.meta && !state.meta.keyConfigured) {
      setGlobal('인증키가 설정되지 않아 자동 수집을 할 수 없습니다.');
    }
    if (!IS_STATIC && state.running) startPolling();
    if (IS_STATIC) startStaticWatch();
  } catch {
    setGlobal(IS_STATIC
      ? '자료를 불러오지 못했습니다. 잠시 후 다시 열어 보세요.'
      : '프로그램 서버에 연결할 수 없습니다. 프로그램이 실행 중인지 확인하세요.');
  }
  renderKeywords();
  render();
}

/** 실행 중에 바뀐 상태를 한 번 확인합니다 (데스크톱). */
async function pollStatusOnce() {
  try {
    const status = await getJson('/api/status');
    state.status = status;
    state.running = Boolean(status.running);
    const key = statusKey(status);
    const changed = key !== state.statusKey;
    state.statusKey = key;
    if (changed) await loadDatasets();
    if (!state.running) {
      stopPolling();
      if (changed) setGlobal(resultMessage());
    }
    render();
  } catch {
    // 한 번 실패해도 멈춘 상태로 두지 않습니다. 버튼을 풀고, 다시 눌러 확인할 수 있게 합니다.
    stopPolling();
    state.running = false;
    setGlobal('상태를 가져오지 못했습니다. 잠시 후 새로고침을 눌러 다시 확인하세요.');
    render();
  }
}

/** 실패한 탭을 이름으로 알립니다. 실패가 하나라도 있으면 '최신 자료를 반영했습니다'라고 하지 않습니다. */
function resultMessage() {
  if (!state.status || !state.status.tabs) return '최신 자료를 반영했습니다.';
  const failed = TABS.filter((tab) => state.status.tabs[tab] && state.status.tabs[tab].state === 'error');
  if (failed.length === 0) return '최신 자료를 반영했습니다.';
  return `일부 항목이 실패했습니다 (${failed.map((tab) => TAB_LABEL[tab]).join(', ')}). 실패한 항목은 이전 자료를 보여줍니다.`;
}

/* 정적 페이지: 열려 있는 동안 주기적으로 새 자료를 확인합니다. 예약 수집 후 페이지를 새로 고치지 않아도 반영됩니다. */
const STATIC_REFRESH_MS = Number(document.documentElement.getAttribute('data-refresh-ms')) || 5 * 60 * 1000;
let staticTimer = null;

function startStaticWatch() {
  if (staticTimer) return;
  staticTimer = setInterval(checkStaticUpdate, STATIC_REFRESH_MS);
}

async function checkStaticUpdate() {
  try {
    const status = await getJson('data/status.json');
    if (!status) return;
    const key = statusKey(status);
    if (key === state.statusKey) return;
    state.statusKey = key;
    state.status = status;
    const meta = await getJson('version.json');
    if (meta) state.meta = meta;
    await loadDatasets();
    renderHeader();
    render();
    setGlobal(`새 자료를 반영했습니다. (확인 시각 ${fmtDateTime(new Date().toISOString())})`);
  } catch {
    // 일시적인 네트워크 오류는 다음 주기에 다시 확인합니다.
  }
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(pollStatusOnce, POLL_MS);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

/* ───────── 사용자 동작 ───────── */

async function refresh() {
  if (IS_STATIC) return;
  try {
    const res = await fetch('/api/refresh', { method: 'POST', headers: { 'X-NJT-Request': '1' } });
    if (res.status === 409) {
      setGlobal('이미 수집 중입니다.');
    } else if (res.status === 400) {
      setGlobal('인증키 설정이 필요합니다. 관리자에게 문의하세요.');
      return;
    } else if (!res.ok) {
      setGlobal('수집을 시작하지 못했습니다.');
      return;
    } else {
      setGlobal('수집을 시작했습니다. 끝나면 자료를 자동으로 바꿉니다.');
    }
    state.running = true;
    render();
    startPolling();
    await pollStatusOnce();
  } catch {
    setGlobal('서버에 연결할 수 없습니다. 프로그램이 실행 중인지 확인하세요.');
  }
}

async function shutdown() {
  if (IS_STATIC) return;
  if (!window.confirm('프로그램을 종료합니다. 다시 쓰려면 프로그램을 다시 실행하세요. 계속할까요?')) return;
  try {
    await fetch('/api/shutdown', { method: 'POST', headers: { 'X-NJT-Request': '1' } });
  } catch {
    // 응답 전에 연결이 끊겨도 종료 요청은 전달된 것으로 봅니다.
  }
  stopPolling();
  $('refresh-btn').disabled = true;
  $('shutdown-btn').disabled = true;
  setGlobal('프로그램이 종료되었습니다. 이 창을 닫아도 됩니다.');
}

function selectTab(tab) {
  state.tab = tab;
  state.company = null;
  render();
}

function onListClick(event) {
  const target = event.target.closest ? event.target.closest('[data-action]') : null;
  if (!target) return;
  const action = target.getAttribute('data-action');
  if (action === 'more') {
    state.limit[state.tab] = (state.limit[state.tab] || PAGE_SIZE) + PAGE_SIZE;
  } else if (action === 'toggle') {
    const id = target.getAttribute('data-id');
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
  } else if (action === 'company') {
    state.company = {
      bizno: target.getAttribute('data-bizno') || null,
      name: target.getAttribute('data-name') || '',
      groupId: target.getAttribute('data-group'),
    };
  } else if (action === 'close-company') {
    state.company = null;
  } else {
    return;
  }
  render();
}

function bindEvents() {
  for (const tab of TABS) {
    $(`tab-${tab}`).addEventListener('click', () => selectTab(tab));
  }
  $('tabs').addEventListener('keydown', (event) => {
    const index = TABS.indexOf(state.tab);
    let next = null;
    if (event.key === 'ArrowRight') next = TABS[(index + 1) % TABS.length];
    if (event.key === 'ArrowLeft') next = TABS[(index - 1 + TABS.length) % TABS.length];
    if (event.key === 'Home') next = TABS[0];
    if (event.key === 'End') next = TABS[TABS.length - 1];
    if (!next) return;
    event.preventDefault();
    selectTab(next);
    $(`tab-${next}`).focus();
  });
  $('search').addEventListener('input', (event) => {
    state.query = event.target.value;
    state.limit[state.tab] = PAGE_SIZE;
    render();
  });
  $('sort').addEventListener('change', (event) => {
    state.sort = event.target.value;
    render();
  });
  $('recent24').addEventListener('change', (event) => {
    state.recent24 = event.target.checked;
    state.limit[state.tab] = PAGE_SIZE;
    render();
  });
  $('list').addEventListener('click', onListClick);
  $('company').addEventListener('click', onListClick);
  $('refresh-btn').addEventListener('click', refresh);
  $('shutdown-btn').addEventListener('click', shutdown);
}

bindEvents();
loadAll();
