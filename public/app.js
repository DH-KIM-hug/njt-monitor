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
  olderOpen: {},
  request: 'idle', // 갱신 요청 버튼: idle(누를 수 있음), sending(요청 중), paused(잠시 쉼)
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

/** 'YYYYMMDD'(한국 날짜) → 표와 같은 '2026. 11. 25.' 형식 */
function fmtYmdDay(value) {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) return NONE;
  return fmtDay(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T00:00:00+09:00`);
}

/** 'YYYY-MM'(발주 예정월) → '2026. 12.' 형식 */
function fmtYm(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}$/.test(value)
    ? `${value.slice(0, 4)}. ${value.slice(5, 7)}.`
    : text(value);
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

/* ───────── 최근 일주일과 그 이전 자료 (입찰공고, 사전규격, 제한 없는 2억 미만) ───────── */

const RECENT_MS = 7 * DAY_MS;
const OLDER_TABS = new Set(['bids', 'openbids', 'prespecs']);

function isRecentItem(tab, item) {
  const t = timeOf(tab, item);
  return t !== null && Date.now() - t <= RECENT_MS;
}

function isOpenItem(item) {
  const d = deadlineTime(item);
  return d !== null && d >= Date.now();
}

/** 공백과 대소문자를 무시한 비교용 문자열 */
function normText(value) {
  return String(value || '').replace(/\s+/g, '').toLowerCase();
}

/** 입찰공고로 이미 나온 사전규격을 찾기 위한 색인. 사전규격번호가 있으면 번호로, 없으면 규격명과 수요기관이 같은 것으로 짝짓습니다. */
function bidLinkIndex() {
  const specIds = new Set();
  const nameOrgs = new Set();
  const bids = state.data.bids && Array.isArray(state.data.bids.items) ? state.data.bids.items : [];
  for (const bid of bids) {
    if (bid.bfSpecRgstNo) specIds.add(String(bid.bfSpecRgstNo));
    const org = normText(bid.dmndInstt);
    if (org) nameOrgs.add(`${normText(bid.name)}|${org}`);
  }
  return { specIds, nameOrgs };
}

function isLinkedToBid(item, index) {
  if (item.id && index.specIds.has(String(item.id))) return true;
  const org = normText(item.demandInstt);
  return Boolean(org) && index.nameOrgs.has(`${normText(item.name)}|${org}`);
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
  if (OLDER_TABS.has(tab)) {
    // 일주일이 지난 자료는 마감이 지나지 않은 것만 보입니다. 사전규격은 입찰공고로 이미 나온 것을 뺍니다.
    const index = tab === 'prespecs' ? bidLinkIndex() : null;
    items = items.filter((item) => {
      if (isRecentItem(tab, item)) return true;
      if (!isOpenItem(item)) return false;
      return !(index && isLinkedToBid(item, index));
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
    ['수요기관', (x) => text(x.demandInstt)],
    ['예산', (x) => fmtMoney(x.budget)],
    ['등록일', (x) => fmtDay(x.postedAt)],
    ['의견 등록 마감', (x) => fmtDay(x.deadlineAt)],
    ['문서', (x) => linkOrNone(x.docUrl, '열기')],
  ],
  bids: [
    ['공고명', (x) => nameBlock(x.name, x.url, `${x.bidNtceNo}-${x.bidNtceOrd}`)],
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
    ['발주 예정', (x) => fmtYm(x.orderYm)],
    ['금액', (x) => fmtMoney(x.budget)],
    ['계약 방식', (x) => oneLine([x.contractMethod, x.procurementMethod])],
    ['게시일', (x) => fmtDay(x.postedAt)],
  ],
  results: [
    ['공고명', (x) => nameBlock(x.name, null, `${x.bidNtceNo}-${x.bidNtceOrd}`)],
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
    rows.push(el('tr', { className: 'item-row' }, COLUMNS[tab].map(([label, build]) => el('td', { 'data-label': label }, build(item)))));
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
    infoItem('수집 기간', dataset ? `${fmtYmdDay(dataset.startDate)} ~ ${fmtYmdDay(dataset.endDate)}` : NONE),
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

function cardKind(label) {
  if (label.startsWith('마감 임박')) return 'soon';
  if (label.startsWith('최대 예산')) return 'budget';
  if (label.startsWith('적용 키워드')) return 'keywords';
  if (label.startsWith('전체 조회')) return 'total';
  return 'count';
}

function summaryCard(label, value) {
  return el('div', { className: 'card', 'data-kind': cardKind(label) }, [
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

/** 표 한 덩어리와 '더 보기' 단추. 보여 줄 줄 수는 limitKey 마다 따로 셉니다. */
function tableParts(tab, items, limitKey, action) {
  const limit = state.limit[limitKey] || PAGE_SIZE;
  const shown = items.slice(0, limit);
  const parts = [el('div', { className: 'table-wrap' }, buildTable(tab, shown))];
  if (items.length > shown.length) {
    parts.push(el('p', { className: 'more' }, el('button', {
      type: 'button', className: 'btn', 'data-action': action,
    }, `더 보기 (${NUM.format(shown.length)} / ${NUM.format(items.length)}건)`)));
  }
  return parts;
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
  // 검색어가 없으면 최근 일주일은 위 표에, 그 이전 자료는 아래 접힌 구역에 둡니다. 검색하면 모두 위 표에 나옵니다.
  const split = OLDER_TABS.has(tab) && !state.query.trim();
  const recent = split ? visible.filter((item) => isRecentItem(tab, item)) : visible;
  const older = split ? visible.filter((item) => !isRecentItem(tab, item)) : [];
  const parts = recent.length
    ? tableParts(tab, recent, tab, 'more')
    : [el('p', { className: 'empty' }, '최근 일주일 안에 올라온 자료는 없습니다. 아래에서 이전 자료를 볼 수 있습니다.')];
  if (older.length) {
    const note = tab === 'prespecs'
      ? '입찰공고로 이미 나온 사전규격은 뺐습니다. 검색어를 넣으면 이 자료도 위 표에 바로 나옵니다.'
      : '검색어를 넣으면 이 자료도 위 표에 바로 나옵니다.';
    const details = el('details', { className: 'older-block' }, [
      el('summary', {}, `일주일 전부터 한 달 전까지 (${NUM.format(older.length)}건, 마감 안 지난 자료)`),
      el('p', { className: 'muted small' }, note),
      ...tableParts(tab, older, `${tab}:older`, 'more-older'),
    ]);
    details.open = Boolean(state.olderOpen[tab]);
    details.addEventListener('toggle', () => {
      state.olderOpen[tab] = details.open;
    });
    parts.push(details);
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
    el('p', { className: 'muted' }, '키워드 추가와 삭제 요청은 운영자에게 요청하세요.'),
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
  // 갱신 요청 버튼은 비활성일 때도 포커스를 잃지 않도록 disabled 대신 aria-disabled 를 씁니다.
  // 브라우저에 남은 이전 index.html 에는 이 버튼이 없을 수 있어, 없으면 건너뜁니다.
  const request = $('request-btn');
  if (request) {
    request.hidden = !REQUEST_ENDPOINT;
    request.setAttribute('aria-disabled', state.request === 'idle' ? 'false' : 'true');
    request.textContent = state.request === 'sending' ? '요청 중' : '갱신 요청';
  }
  const refresh = $('refresh-btn');
  refresh.disabled = state.running;
  refresh.textContent = state.running ? '수집 중' : '새로고침';
}

function setGlobal(message) {
  $('global-status').textContent = message;
}

function render() {
  renderTabs();
  const visible = visibleItems(state.tab);
  renderTabInfo();
  renderSummary(visible);
  renderCompany();
  renderList(visible);
  renderHeader();
}

/* ───────── 데이터 읽기 ───────── */

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 자료 파일 하나가 실패해도 나머지는 불러옵니다. 실패한 탭은 이전에 보던 자료를 그대로 둡니다. 실패한 파일 수를 돌려줍니다. */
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
  return failures;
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
    const failures = await loadDatasets();
    state.running = Boolean(state.status && state.status.running);
    // 불러오지 못한 자료가 있으면 확인 표시를 비워 둡니다. 정적 페이지는 다음 확인에서 다시 가져옵니다.
    state.statusKey = failures === 0 ? statusKey(state.status) : '';
    if (!IS_STATIC && state.meta && !state.meta.keyConfigured) {
      setGlobal('인증키가 설정되지 않아 자동 수집을 할 수 없습니다.');
    }
    if (!IS_STATIC && state.running) startPolling();
  } catch {
    setGlobal(IS_STATIC
      ? '자료를 불러오지 못했습니다. 잠시 후 다시 열어 보세요.'
      : '프로그램 서버에 연결할 수 없습니다. 프로그램이 실행 중인지 확인하세요.');
  }
  // 정적 페이지는 처음 불러오기에 실패해도 새 자료 확인을 시작합니다. 다음 확인에서 자료가 오면 화면에 반영합니다.
  if (IS_STATIC) startStaticWatch();
  renderKeywords();
  render();
  $('panel').removeAttribute('aria-busy');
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
    if (changed) keepFocus(() => render());
    else renderHeader();
  } catch {
    // 한 번 실패해도 멈춘 상태로 두지 않습니다. 버튼을 풀고, 다시 눌러 확인할 수 있게 합니다.
    stopPolling();
    state.running = false;
    setGlobal('상태를 가져오지 못했습니다. 잠시 후 새로고침을 눌러 다시 확인하세요.');
    keepFocus(() => render());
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
    const meta = await getJson('version.json');
    if (meta) state.meta = meta;
    const keywordsFailed = await reloadKeywords();
    const failures = await loadDatasets();
    state.status = status;
    renderHeader();
    keepFocus(() => render());
    // 못 가져온 파일이 있으면 확인 표시를 그대로 두어, 다음 확인에서 다시 가져옵니다.
    if (failures > 0) return; // 실패 안내는 loadDatasets 가 띄운 것을 그대로 둡니다.
    const checked = `확인 시각 ${fmtDateTime(new Date().toISOString())}`;
    if (keywordsFailed) {
      setGlobal(`새 자료를 반영했습니다. 키워드 설정은 불러오지 못해 잠시 뒤 다시 가져옵니다. (${checked})`);
      return;
    }
    state.statusKey = key;
    setGlobal(`새 자료를 반영했습니다. (${checked})`);
  } catch {
    // 일시적인 네트워크 오류는 다음 주기에 다시 확인합니다.
  }
}

/** 키워드 설정을 다시 가져옵니다 (수집에 쓴 키워드가 바뀌었을 수 있습니다). 실패하면 이전 설정을 그대로 두고 true 를 돌려줍니다. */
async function reloadKeywords() {
  let keywords;
  try {
    keywords = await getJson('data/keywords.json');
  } catch {
    return true;
  }
  if (keywords && JSON.stringify(keywords) !== JSON.stringify(state.keywords)) {
    state.keywords = keywords;
    renderKeywords();
  }
  return false;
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

/* 정적 페이지의 갱신 요청: 누구나 누를 수 있고, 중계(Cloudflare Worker)가 GitHub Actions 실행을 요청합니다.
   중계는 진행 중인 실행, 30분 안의 실행, 하루 횟수를 확인하고 결과를 알려 줍니다 (worker/refresh.mjs). */
const REQUEST_ENDPOINT = (() => {
  if (!IS_STATIC) return null;
  const base = safeUrl(document.documentElement.getAttribute('data-refresh-url'));
  return base ? new URL('/refresh', base).href : null;
})();
// 연달아 누르지 않도록 응답 뒤 잠시 쉽니다. 화면 시험에서는 data-request-pause-ms 로 줄입니다.
const REQUEST_PAUSE_MS = Number(document.documentElement.getAttribute('data-request-pause-ms')) || 30 * 1000;
const REQUEST_FAILED = '갱신을 요청하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';

/** 중계 응답을 안내 문장으로 바꿉니다. 응답의 숫자는 정수일 때만 씁니다. */
function requestMessage(httpStatus, body) {
  const kind = body && typeof body.status === 'string' ? body.status : '';
  const int = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
  if (httpStatus === 202 && kind === 'requested') {
    return '갱신을 요청했습니다. 수집과 배포에 10~15분쯤 걸리고, 끝나면 이 화면에 자동으로 반영됩니다.';
  }
  if (kind === 'busy') return '지금 갱신이 진행 중입니다. 끝나면 이 화면에 자동으로 반영됩니다.';
  if (kind === 'recent') {
    const ago = int(body.minutesAgo);
    const wait = int(body.retryAfterMinutes);
    const when = ago === null ? '조금 전에' : ago === 0 ? '방금' : `${ago}분 전에`;
    return `${when} 갱신을 실행했습니다. ${wait ? `${wait}분 뒤에` : '잠시 뒤'} 다시 요청할 수 있습니다.`;
  }
  if (kind === 'limit') {
    const limit = int(body.limit);
    const times = limit ? `(${limit}회)` : '';
    if (body.scope === 'button') {
      return `오늘 버튼으로 요청할 수 있는 갱신${times}을 모두 썼습니다. 정기 갱신은 그대로 진행되고, 내일 다시 요청할 수 있습니다.`;
    }
    return `오늘 갱신 횟수${times}를 모두 썼습니다. 내일 다시 요청할 수 있습니다.`;
  }
  return REQUEST_FAILED;
}

async function requestRefresh() {
  if (!REQUEST_ENDPOINT || state.request !== 'idle') return;
  state.request = 'sending';
  renderHeader();
  let message = REQUEST_FAILED;
  try {
    const res = await fetch(REQUEST_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    message = requestMessage(res.status, body);
  } catch {
    // 연결 실패: 기본 안내를 씁니다.
  }
  setGlobal(message);
  state.request = 'paused';
  renderHeader();
  setTimeout(() => {
    state.request = 'idle';
    renderHeader();
  }, REQUEST_PAUSE_MS);
}

/* ───────── 움직임: 사용자가 누른 동작에서만 짧게. 움직임 줄이기 설정이면 없이 ───────── */

const REDUCE_MOTION = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

/** 움직임을 넣는 영역. 패널 전체가 아니라 내용만 움직여서, 방금 누른 검색창과 정렬 칸은 흐려지지 않습니다. */
const MOTION_TARGETS = ['tab-info', 'summary', 'list'];

function reduceMotion() {
  return Boolean(REDUCE_MOTION && REDUCE_MOTION.matches);
}

/** 탭, 정렬, 최근 24시간 스위치를 사용자가 바꿨을 때만 씁니다. 새 내용이 짧게 나타납니다. 배경 갱신과 검색 입력에는 쓰지 않습니다. */
function renderWithMotion() {
  render();
  if (reduceMotion()) return;
  for (const id of MOTION_TARGETS) {
    const el = $(id);
    if (!el || typeof el.animate !== 'function') continue;
    if (typeof el.getAnimations === 'function') el.getAnimations().forEach((animation) => animation.cancel());
    el.animate(
      [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 180, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
    );
  }
}

/** 목록 단추를 식별하는 값. 같은 단추는 다시 그린 뒤에도 같은 값을 가집니다. */
function focusKey(el) {
  return ['data-action', 'data-id', 'data-name', 'data-bizno', 'data-group'].map((name) => el.getAttribute(name) || '').join('|');
}

/** 업체 이력 단추를 식별하는 값. 열 때 누른 단추를 찾아 돌려보낼 때 씁니다. */
function companyKey(company) {
  return ['company', '', company.name || '', company.bizno || '', company.groupId || ''].join('|');
}

/** 조건에 맞는 목록 단추에 포커스를 줍니다. */
function focusMatching(match) {
  const next = [...document.querySelectorAll('#list [data-action], #company [data-action]')].find(match);
  if (next) next.focus({ preventScroll: true });
}

/** 업체 이력 제목에 포커스를 줍니다. 열 때는 화면으로 가져오고, 다시 그릴 때는 자리를 지킵니다. */
function focusCompanyTitle(options = {}) {
  const panel = $('company');
  const heading = panel.querySelector('h2');
  if (!heading || panel.hidden) return;
  heading.setAttribute('tabindex', '-1');
  heading.focus(options);
}

/** 다시 그리기 전에 포커스가 있던 단추나 제목을 기억해 두고, 다시 그린 뒤 돌려줍니다. 자동 갱신과 폴링에서도 씁니다. */
function keepFocus(run) {
  const active = document.activeElement;
  let restore = null;
  if (active && active.closest && active.closest('#list, #company') && active.hasAttribute('data-action')) {
    const key = focusKey(active);
    restore = () => focusMatching((el) => focusKey(el) === key);
  } else if (active && active.tagName === 'H2' && active.closest && active.closest('#company')) {
    restore = () => focusCompanyTitle({ preventScroll: true });
  }
  run();
  if (restore) restore();
}

function selectTab(tab) {
  state.tab = tab;
  state.company = null;
  renderWithMotion();
}

function onListClick(event) {
  let opener = null;
  const target = event.target.closest ? event.target.closest('[data-action]') : null;
  if (!target) return;
  const action = target.getAttribute('data-action');
  if (action === 'more') {
    state.limit[state.tab] = (state.limit[state.tab] || PAGE_SIZE) + PAGE_SIZE;
  } else if (action === 'more-older') {
    const key = `${state.tab}:older`;
    state.limit[key] = (state.limit[key] || PAGE_SIZE) + PAGE_SIZE;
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
    opener = state.company;
    state.company = null;
  } else {
    return;
  }
  keepFocus(() => render());
  if (action === 'company') focusCompanyTitle();
  if (opener) focusMatching((el) => focusKey(el) === companyKey(opener));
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
    renderWithMotion();
  });
  $('recent24').addEventListener('change', (event) => {
    state.recent24 = event.target.checked;
    state.limit[state.tab] = PAGE_SIZE;
    renderWithMotion();
  });
  $('list').addEventListener('click', onListClick);
  $('company').addEventListener('click', onListClick);
  const request = $('request-btn');
  if (request) request.addEventListener('click', requestRefresh);
  $('refresh-btn').addEventListener('click', refresh);
  $('shutdown-btn').addEventListener('click', shutdown);
}

bindEvents();
loadAll();
