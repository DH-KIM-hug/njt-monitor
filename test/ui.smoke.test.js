'use strict';

// 정적 화면을 헤드리스 브라우저로 확인합니다. playwright 가 없으면 건너뜁니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { applyRefreshOrigin } = require('../scripts/build-pages');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures', 'data');
const DAY_MS = 24 * 60 * 60 * 1000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

// 픽스처의 날짜(ISO 시각, YYYYMMDD)를 같은 간격으로 옮깁니다. 날짜가 고정되어 있으면 며칠 뒤 '최근 일주일'과 '접힌 구역' 경계를 넘어 화면 테스트가 깨집니다.
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const YYYYMMDD = /^\d{8}$/;
function shiftFixtureDates(value, deltaMs, deltaDays) {
  if (Array.isArray(value)) return value.map((v) => shiftFixtureDates(v, deltaMs, deltaDays));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shiftFixtureDates(v, deltaMs, deltaDays)]));
  }
  if (typeof value === 'string' && ISO_Z.test(value)) return new Date(Date.parse(value) + deltaMs).toISOString();
  if (typeof value === 'string' && YYYYMMDD.test(value)) {
    const d = new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8))) + deltaDays * DAY_MS);
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  return value;
}

function buildStaticCopy(dir) {
  fs.cpSync(path.join(ROOT, 'public'), dir, { recursive: true });
  const indexPath = path.join(dir, 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8').replace('data-mode="desktop"', 'data-mode="static"');
  fs.writeFileSync(indexPath, html, 'utf8');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const file of fs.readdirSync(FIXTURES)) {
    fs.copyFileSync(path.join(FIXTURES, file), path.join(dir, 'data', file));
  }
  fs.copyFileSync(path.join(FIXTURES, 'version.json'), path.join(dir, 'version.json'));
  // 입찰공고 자료의 수집 시각을 한 시간 전으로 옮기고, 같은 간격으로 나머지 날짜도 옮깁니다 (원본 픽스처는 바꾸지 않습니다).
  const anchor = Date.parse(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'bids.json'), 'utf8')).fetchedAt);
  const deltaMs = Date.now() - 3600000 - anchor;
  const deltaDays = Math.round(deltaMs / DAY_MS);
  const shiftFile = (file) => {
    const p = file;
    fs.writeFileSync(p, JSON.stringify(shiftFixtureDates(JSON.parse(fs.readFileSync(p, 'utf8')), deltaMs, deltaDays)), 'utf8');
  };
  for (const file of fs.readdirSync(path.join(dir, 'data'))) {
    if (file.endsWith('.json')) shiftFile(path.join(dir, 'data', file));
  }
  shiftFile(path.join(dir, 'version.json'));
}

/**
 * 정적 파일 서버.
 * failOnce: 이 경로들은 다음 요청 한 번만 503 으로 답합니다 (일시적인 배포 오류 흉내).
 * failing: 이 Set 에 있는 경로는 503 으로 답합니다. 시험 중에 빼면 그때부터 정상으로 답합니다.
 * blocked: 이 Set 에 있는 경로는 404 로 답합니다. 시험 중에 빼면 그때부터 정상으로 답합니다.
 * counts: Map 을 넘기면 경로별 요청 수를 셉니다.
 */
function serve(dir, { failOnce = [], failing = new Set(), blocked = new Set(), counts = null } = {}) {
  const pending = new Set(failOnce);
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      if (counts) counts.set(urlPath, (counts.get(urlPath) || 0) + 1);
      if (pending.delete(urlPath) || failing.has(urlPath)) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (blocked.has(urlPath)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const file = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
      if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('정적 화면: 열려 있는 동안 새 자료가 나오면 새로고침 없이 반영한다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-refresh-'));
  buildStaticCopy(dir);
  // 확인 주기를 1초로 줄여서 테스트합니다 (운영 기본값은 5분)
  const indexPath = path.join(dir, 'index.html');
  fs.writeFileSync(indexPath, fs.readFileSync(indexPath, 'utf8')
    .replace('data-mode="static"', 'data-mode="static" data-refresh-ms="1000"'), 'utf8');
  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#list tbody tr.item-row');

    // 예약 수집이 끝나 상태 파일이 바뀐 상황을 흉내 냅니다
    const statusPath = path.join(dir, 'data', 'status.json');
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    status.updatedAt = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(statusPath, JSON.stringify(status), 'utf8');

    await page.waitForFunction(
      () => document.getElementById('global-status').textContent.includes('새 자료를 반영했습니다'),
      null,
      { timeout: 15000 },
    );
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 2, '목록이 그대로 유지되어야 함');
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('정적 화면: 처음 불러오기에 실패해도 새 자료 확인을 시작해, 다음 확인에서 목록과 키워드를 채운다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-recover-'));
  buildStaticCopy(dir);
  const indexPath = path.join(dir, 'index.html');
  fs.writeFileSync(indexPath, fs.readFileSync(indexPath, 'utf8')
    .replace('data-mode="static"', 'data-mode="static" data-refresh-ms="1000"'), 'utf8');
  // 첫 version.json 요청만 실패합니다. 상태 파일은 시험이 풀어 줄 때까지 막아 두어, 실패한 화면을 확인할 시간을 둡니다.
  const blocked = new Set(['/data/status.json']);
  const server = await serve(dir, { failOnce: ['/version.json'], blocked });
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => document.getElementById('global-status').textContent.includes('자료를 불러오지 못했습니다'));
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 0);

    blocked.delete('/data/status.json');
    await page.waitForFunction(
      () => document.getElementById('global-status').textContent.includes('새 자료를 반영했습니다'),
      null,
      { timeout: 15000 },
    );
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 2, '다음 확인에서 목록을 채워야 함');
    assert.equal((await page.textContent('#keyword-view')).includes('불러오지 못했습니다'), false, '키워드 설정도 다시 가져와야 함');
    assert.match(await page.textContent('#version-line'), /버전/);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('정적 화면: 새 자료 확인 중 못 가져온 파일은 다음 확인에서 다시 가져오고, 바뀐 키워드 설정도 반영한다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-retry-'));
  buildStaticCopy(dir);
  const indexPath = path.join(dir, 'index.html');
  fs.writeFileSync(indexPath, fs.readFileSync(indexPath, 'utf8')
    .replace('data-mode="static"', 'data-mode="static" data-refresh-ms="1000"'), 'utf8');
  const failing = new Set();
  const counts = new Map();
  const server = await serve(dir, { failing, counts });
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#list tbody tr.item-row');
    // 안내 문구가 바뀌는 순서를 기록합니다.
    await page.evaluate(() => {
      const target = document.getElementById('global-status');
      window.__messages = [];
      new MutationObserver(() => window.__messages.push(target.textContent))
        .observe(target, { childList: true, characterData: true, subtree: true });
    });

    // 예약 수집이 끝나 키워드 설정과 상태 파일이 바뀌었고, 사전규격 자료 파일은 시험이 풀어 줄 때까지 실패하는 상황
    const keywordsPath = path.join(dir, 'data', 'keywords.json');
    const keywords = JSON.parse(fs.readFileSync(keywordsPath, 'utf8'));
    keywords.keywords = [...keywords.keywords, '새키워드시험'];
    fs.writeFileSync(keywordsPath, JSON.stringify(keywords), 'utf8');
    failing.add('/data/prespecs.json');
    const before = counts.get('/data/prespecs.json') || 0;
    const statusPath = path.join(dir, 'data', 'status.json');
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    status.updatedAt = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(statusPath, JSON.stringify(status), 'utf8');

    // 실패하는 동안 확인할 때마다 다시 가져와야 하고, 반영했다고 하면 안 됩니다.
    const retried = async () => {
      for (let waited = 0; waited < 15000; waited += 50) {
        if ((counts.get('/data/prespecs.json') || 0) - before >= 2) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };
    assert.ok(await retried(), '실패한 파일을 다음 확인에서 다시 가져와야 함');
    const whileFailing = await page.evaluate(() => window.__messages);
    assert.ok(whileFailing.some((m) => m.includes('자료 1개를 불러오지 못했습니다')), `실패 안내가 보여야 함: ${JSON.stringify(whileFailing)}`);
    assert.equal(whileFailing.some((m) => m.includes('새 자료를 반영했습니다')), false, `실패하는 동안 반영했다고 하지 않음: ${JSON.stringify(whileFailing)}`);

    // 파일이 다시 나오면 다음 확인에서 반영합니다.
    failing.delete('/data/prespecs.json');
    await page.waitForFunction(
      () => document.getElementById('global-status').textContent.includes('새 자료를 반영했습니다'),
      null,
      { timeout: 15000 },
    );
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 2);
    assert.match(await page.textContent('#keyword-view'), /새키워드시험/, '바뀐 키워드 설정을 반영해야 함');
    assert.deepEqual(pageErrors, []);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('정적 화면: 브라우저에 남은 이전 index.html(갱신 요청 버튼 없음)과 새 app.js 를 함께 받아도 오류 없이 동작한다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-oldpage-'));
  buildStaticCopy(dir);
  const indexPath = path.join(dir, 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');
  const withoutButton = html.replace(/\s*<button[^>]*id="request-btn"[^>]*>[^<]*<\/button>/, '');
  assert.notEqual(withoutButton, html, '시험용 페이지에서 버튼을 빼야 함');
  fs.writeFileSync(indexPath, withoutButton, 'utf8');
  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#list tbody tr.item-row');
    // 목록이 나왔다면 버튼 연결(bindEvents) 뒤의 첫 불러오기까지 멈추지 않은 것입니다. 탭도 눌러 확인합니다.
    await page.click('#tab-bids');
    await page.waitForFunction(() => document.getElementById('tab-bids').getAttribute('aria-selected') === 'true');
    assert.deepEqual(pageErrors, []);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('정적 화면: 여러 폭에서 잘리지 않고, 쓰지 않기로 한 표현이 없다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-width-'));
  buildStaticCopy(dir);
  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    for (const width of [320, 360, 390, 640, 768, 1024, 1100, 1280, 1440, 1920]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForSelector('#list tbody tr.item-row');
      for (const tab of ['prespecs', 'bids', 'orderplans', 'results', 'openbids']) {
        await page.click(`#tab-${tab}`);
        await page.waitForSelector('#list tbody tr.item-row');
        const overflow = await page.evaluate(() => {
          const vw = document.documentElement.clientWidth;
          const tabsEl = document.getElementById('tabs');
          const wrap = document.querySelector('.table-wrap');
          return {
            page: document.documentElement.scrollWidth - vw,
            tabs: tabsEl.scrollWidth - tabsEl.clientWidth,
            table: wrap ? wrap.scrollWidth - wrap.clientWidth : 0,
          };
        });
        assert.ok(overflow.page <= 0, `${width}px ${tab}: 페이지가 가로로 ${overflow.page}px 넘침`);
        assert.ok(overflow.tabs <= 0, `${width}px ${tab}: 탭 줄이 ${overflow.tabs}px 잘림`);
        assert.ok(overflow.table <= 0, `${width}px ${tab}: 표가 ${overflow.table}px 잘림`);
      }
      const bodyText = await page.evaluate(() => document.body.innerText);
      assert.equal(/[—·]/.test(bodyText), false, 'em dash와 가운데 점은 쓰지 않음');
      assert.equal(bodyText.includes('저장된 자료'), false, '"저장된 자료" 표시는 없어야 함');
      assert.equal(bodyText.includes('빌드 시각'), false, '"빌드 시각"은 "갱신 시간"으로 표시');
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('정적 화면: 탭, 검색, 24시간 필터, 업체 이력, 모바일 폭, 보안 항목', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-'));
  buildStaticCopy(dir);
  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
    const errors = [];
    const apiCalls = [];
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('request', (req) => { if (new URL(req.url()).pathname.startsWith('/api/')) apiCalls.push(req.url()); });

    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#tab-prespecs[aria-selected="true"]');
    await page.waitForSelector('#list tbody tr.item-row');

    // 정적 모드: 새로고침·종료 버튼은 숨기고 안내를 보여줍니다. 중계 주소가 없으면 갱신 요청 버튼도 숨깁니다.
    assert.equal(await page.isVisible('#refresh-btn'), false);
    assert.equal(await page.isVisible('#request-btn'), false);
    assert.equal(await page.locator('#static-notice').count(), 0, '안내 문구는 제거되어야 함');
    assert.equal(await page.locator('#mode-label').count(), 0, '모드 표시는 제거되어야 함');
    // 글꼴: Pretendard 가 실제로 적용되어야 함 (사이트 안에 포함된 파일을 사용)
    const pretendardLoaded = await page.evaluate(async () => {
      await document.fonts.ready;
      return document.fonts.check('16px Pretendard');
    });
    assert.equal(pretendardLoaded, true, 'Pretendard 글꼴이 적용되어야 함');

    // 다섯 탭
    assert.equal(await page.locator('#tabs [role="tab"]').count(), 5);

    // 사전규격: 2건, 검색으로 1건
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 2);
    await page.fill('#search', '연구');
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 1);
    await page.fill('#search', '');

    // 입찰공고: 24시간 필터의 기대 건수는 자료의 날짜로 계산
    await page.click('#tab-bids');
    await page.waitForSelector('#list tbody tr.item-row');
    const bids = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'bids.json'), 'utf8')).items;
    const now = Date.now();
    const expected24h = bids.filter((item) => {
      const age = now - Date.parse(item.postedAt);
      return age >= -3600000 && age <= DAY_MS;
    }).length;
    assert.equal(await page.locator('#list tbody tr.item-row').count(), bids.length);
    await page.check('#recent24');
    assert.equal(await page.locator('#list tbody tr.item-row').count(), expected24h);
    await page.uncheck('#recent24');

    // 입찰공고 원문 링크: http(s)만 링크가 되고 javascript: 는 글자로만 나옵니다.
    const hrefs = await page.$$eval('a[href]', (anchors) => anchors.map((a) => a.getAttribute('href')));
    assert.ok(hrefs.every((href) => /^https?:\/\//.test(href)), `허용되지 않은 링크: ${hrefs.join(', ')}`);

    // 개찰결과: 참여업체 펼치기와 업체 이력
    await page.click('#tab-results');
    await page.waitForSelector('#list tbody tr.item-row');
    await page.locator('[data-action="toggle"]').first().click();
    await page.waitForSelector('tr.detail-row .bidders');
    assert.equal(await page.locator('tr.detail-row .bidders tbody tr').count(), 3);

    await page.locator('#list [data-action="company"][data-bizno="1234567890"]').first().click();
    await page.waitForSelector('#company:not([hidden])');
    assert.equal(await page.locator('#company tbody tr').count(), 2, '사업자번호가 같은 공고 2건');

    // 사업자번호가 없는 업체는 이 공고 안에서만 보여줍니다.
    await page.locator('#list [data-action="company"][data-bizno=""]').first().click();
    assert.equal(await page.locator('#company tbody tr').count(), 1);

    // 키워드 보기: 추가·삭제 버튼이 없어야 함
    assert.equal(await page.locator('.keywords button').count(), 0);

    // 모바일 폭에서 페이지가 가로로 흔들리지 않음
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(scrollWidth <= 375, `가로 스크롤 폭 ${scrollWidth}px`);

    // 인라인 이벤트 속성 없음, 외부 API 요청 없음, 콘솔 오류 없음
    assert.equal(await page.locator('[onclick],[onload],[onerror],[onmouseover]').count(), 0);
    assert.deepEqual(apiCalls, []);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('표 열: 기관 열은 하나만 보여준다 (사전규격, 입찰공고, 개찰결과는 수요기관, 발주계획은 발주기관)', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-cols-'));
  buildStaticCopy(dir);
  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#list tbody tr.item-row');
    const headers = () => page.$$eval('#list thead th', (ths) => ths.map((th) => th.textContent.trim()));

    assert.deepEqual(await headers(), ['규격명', '수요기관', '예산', '등록일', '의견 등록 마감', '문서']);
    await page.click('#tab-bids');
    await page.waitForSelector('#list tbody tr.item-row');
    assert.deepEqual(await headers(), ['공고명', '수요기관', '예산', '공고일', '마감일', '계약 방식', '첨부']);
    await page.click('#tab-results');
    await page.waitForSelector('#list tbody tr.item-row');
    assert.deepEqual(await headers(), ['공고명', '수요기관', '예산', '개찰', '낙찰 업체', '참여']);
    await page.click('#tab-orderplans');
    await page.waitForSelector('#list tbody tr.item-row');
    assert.deepEqual(await headers(), ['사업명', '발주기관', '발주 예정', '금액', '계약 방식', '게시일']);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('입찰공고와 사전규격: 일주일 전부터 한 달 전까지 자료는 아래에 접고, 검색하면 바로 나온다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-older-'));
  buildStaticCopy(dir);
  const now = Date.now();
  const ago = (days) => new Date(now - days * DAY_MS).toISOString();
  const ahead = (days) => new Date(now + days * DAY_MS).toISOString();

  const bidsPath = path.join(dir, 'data', 'bids.json');
  const bids = JSON.parse(fs.readFileSync(bidsPath, 'utf8'));
  const bidSample = bids.items[0];
  bids.items.push(
    { ...bidSample, id: 'OLD-OPEN-1', name: '옛날 공고 열림 용역', dmndInstt: '기관 가', postedAt: ago(10), deadlineAt: ahead(5) },
    { ...bidSample, id: 'OLD-CLOSED-1', name: '옛날 공고 닫힘 용역', dmndInstt: '기관 가', postedAt: ago(12), deadlineAt: ago(2) },
  );
  bids.items.push({ ...bidSample, id: 'NO-LINK-BID', name: '번호로 묶이는 입찰', dmndInstt: '기관 다', bfSpecRgstNo: 'SPEC-BY-NO', postedAt: ago(3), deadlineAt: ahead(6) });
  fs.writeFileSync(bidsPath, JSON.stringify(bids), 'utf8');

  const specsPath = path.join(dir, 'data', 'prespecs.json');
  const specs = JSON.parse(fs.readFileSync(specsPath, 'utf8'));
  const specSample = specs.items[0];
  specs.items.push(
    { ...specSample, id: 'SPEC-LINKED', name: '옛날 공고 열림 용역', demandInstt: '기관 가', postedAt: ago(9), deadlineAt: ahead(3) },
    { ...specSample, id: 'SPEC-FREE', name: '새로 나온 사전규격 용역', demandInstt: '기관 나', postedAt: ago(8), deadlineAt: ahead(4) },
    { ...specSample, id: 'SPEC-CLOSED', name: '옛날 사전규격 닫힘 용역', demandInstt: '기관 나', postedAt: ago(11), deadlineAt: ago(1) },
  );
  specs.items.push({ ...specSample, id: 'SPEC-BY-NO', name: '다른 이름의 사전규격', demandInstt: '기관 라', postedAt: ago(9), deadlineAt: ahead(2) });
  fs.writeFileSync(specsPath, JSON.stringify(specs), 'utf8');

  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#list tbody tr.item-row');

    // 입찰공고: 열린 옛날 공고는 아래 접힌 구역에, 닫힌 옛날 공고는 어디에도 없습니다.
    await page.click('#tab-bids');
    await page.waitForSelector('#list tbody tr.item-row');
    assert.equal(await page.locator('#list details.older-block').count(), 1);
    const bidOlder = await page.textContent('#list details.older-block');
    assert.ok(bidOlder.includes('옛날 공고 열림 용역'), '열린 옛날 공고가 아래에 있어야 함');
    assert.ok(!bidOlder.includes('옛날 공고 닫힘 용역'), '마감된 옛날 공고는 보이면 안 됨');
    const arrow = await page.evaluate(() => getComputedStyle(document.querySelector('#list details.older-block > summary'), '::before').content);
    assert.ok(arrow !== 'none' && arrow !== 'normal', '접힌 구역에 화살표가 보여야 함 (눌러도 되는지 알 수 있게)');
    const keywordArrow = await page.evaluate(() => getComputedStyle(document.querySelector('.keywords > summary'), '::before').content);
    assert.ok(keywordArrow !== 'none' && keywordArrow !== 'normal', '적용 키워드 보기에도 화살표가 보여야 함');

    // 검색하면 아래 구역은 사라지고, 열린 옛날 공고가 위 표에 바로 나옵니다.
    await page.fill('#search', '옛날 공고 열림');
    await page.waitForFunction(() => !document.querySelector('#list details.older-block'), null, { timeout: 5000 });
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 1);
    await page.fill('#search', '옛날 공고 닫힘');
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 0, '마감된 자료는 검색해도 안 나옴');
    await page.fill('#search', '');

    // 사전규격: 입찰공고로 이미 나온 것은 빼고, 열린 것만 아래에 있습니다.
    await page.click('#tab-prespecs');
    await page.waitForSelector('#list tbody tr.item-row');
    const specOlder = await page.textContent('#list details.older-block');
    assert.ok(specOlder.includes('새로 나온 사전규격 용역'), '입찰공고로 안 나온 사전규격은 아래에 있어야 함');
    assert.ok(!specOlder.includes('옛날 공고 열림 용역'), '입찰공고로 나온 사전규격은 빼야 함');
    assert.ok(!specOlder.includes('옛날 사전규격 닫힘 용역'), '마감된 사전규격은 보이면 안 됨');
    assert.ok(!specOlder.includes('다른 이름의 사전규격'), '입찰공고 응답의 사전규격번호로 연결된 사전규격도 빼야 함');
    await page.fill('#search', '옛날 공고 열림');
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 0, '입찰공고로 나온 사전규격은 검색에도 안 나옴');
    await page.fill('#search', '새로 나온');
    assert.equal(await page.locator('#list tbody tr.item-row').count(), 1, '입찰공고로 안 나온 사전규격은 검색에 바로 나옴');
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('화면 색: 수집 중인 새로고침 단추는 커서를 올려도 파란 그라데이션으로 바뀌지 않고, 키보드 포커스 테두리는 진한 파랑이다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-color-'));
  buildStaticCopy(dir);
  const server = await serve(dir);
  const { port } = server.address();
  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('#list tbody tr.item-row');

    // 키보드로 탭을 누르면 다음 칸(검색창)으로 갑니다. 포커스 테두리는 흰 바탕에서 3:1 이상인 진한 파랑이어야 합니다.
    await page.click('#tab-bids');
    await page.waitForSelector('#list tbody tr.item-row');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'search');
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.activeElement).outlineColor),
      'rgb(29, 78, 216)',
      '포커스 테두리는 진한 파랑이어야 함',
    );

    // 새로고침 단추는 정적 화면에서 숨겨져 있어서, 잠시 보이게 하고 수집 중(비활성) 상태를 흉내 냅니다.
    await page.evaluate(() => {
      const btn = document.getElementById('refresh-btn');
      btn.hidden = false;
      btn.disabled = true;
    });
    const refresh = page.locator('#refresh-btn');
    const box = await refresh.boundingBox();
    const hoverRefresh = async () => {
      await page.mouse.move(0, 0);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    };
    const backgroundImage = () => refresh.evaluate((el) => getComputedStyle(el).backgroundImage);
    await hoverRefresh();
    assert.equal(await backgroundImage(), 'none', '수집 중 단추는 커서를 올려도 그라데이션으로 바뀌지 않아야 함');
    assert.equal(await refresh.evaluate((el) => getComputedStyle(el).color), 'rgb(30, 58, 138)', '비활성 단추의 글자는 연한 파랑 바탕에서 읽혀야 함');
    await page.evaluate(() => {
      document.getElementById('refresh-btn').disabled = false;
    });
    await hoverRefresh();
    assert.match(await backgroundImage(), /linear-gradient/, '활성 단추는 커서를 올리면 그라데이션으로 바뀌어야 함');

    // 입력 칸과 스위치 꺼짐 색은 옅은 바탕에서도 3:1 이상이어야 합니다 (#7c8494)
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.querySelector('.switch-track')).backgroundColor),
      'rgb(124, 132, 148)',
      '스위치 꺼짐 색은 3:1 이상 대비여야 함',
    );
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.getElementById('search')).borderTopColor),
      'rgb(124, 132, 148)',
      '검색창 테두리는 3:1 이상 대비여야 함',
    );
    // 헤더 아래 선은 한 줄이어야 합니다 (그림자로 한 번 더 그리지 않음)
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.querySelector('.site-header')).boxShadow),
      'none',
      '헤더 아래 선은 한 줄이어야 함',
    );
    // 첫 요약 카드 띠는 선택 탭과 다른 종류 색이어야 합니다
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.querySelector('.card[data-kind="count"]'), '::before').backgroundColor),
      'rgb(124, 58, 237)',
      '첫 요약 카드 띠는 종류 색이어야 함',
    );
    // 종료 단추: 비활성일 때 커서를 올려도 글자색이 바뀌지 않아야 합니다
    await page.evaluate(() => {
      const b = document.getElementById('shutdown-btn');
      b.hidden = false;
      b.disabled = true;
    });
    const shutdown = page.locator('#shutdown-btn');
    const shutdownBox = await shutdown.boundingBox();
    await page.mouse.move(0, 0);
    await page.mouse.move(shutdownBox.x + shutdownBox.width / 2, shutdownBox.y + shutdownBox.height / 2);
    assert.equal(
      await shutdown.evaluate((el) => getComputedStyle(el).color),
      'rgb(156, 163, 175)',
      '비활성 종료 단추는 커서를 올려도 흐린 글자색이어야 함',
    );
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('움직임과 포커스: 탭을 누르면 짧게 나타나고, 움직임 줄이기에서는 나타나지 않으며, 첫 로딩은 자리 표시를 보여 주고, 포커스가 사라지지 않는다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-motion-'));
  buildStaticCopy(dir);
  const server = await serve(dir);
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;
  const countPanelMotion = `() => {
    window.__panelMotion = 0;
    const original = Element.prototype.animate;
    Element.prototype.animate = function animate(...args) {
      if (['tab-info', 'summary', 'list'].includes(this.id)) window.__panelMotion += 1;
      return original.apply(this, args);
    };
  }`;
  let browser = null;
  try {
    browser = await chromium.launch();

    // 1. 첫 로딩: 자리 표시가 먼저 보이고, 자료가 오면 사라지며, 바쁨 표시도 함께 사라집니다.
    const slow = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await slow.route('**/data/prespecs.json', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue();
    });
    await slow.goto(url);
    await slow.waitForSelector('#list .skeleton-rows', { timeout: 5000 });
    assert.equal(await slow.getAttribute('#panel', 'aria-busy'), 'true');
    // 자리 표시 카드는 옅은 회색 상자여야 하고, 흰 요약 카드처럼 보이면 안 됩니다.
    assert.equal(
      await slow.$eval('#summary .skeleton', (el) => getComputedStyle(el).backgroundColor),
      'rgb(249, 250, 251)',
      '자리 표시 카드는 옅은 회색이어야 함',
    );
    await slow.waitForSelector('#list tbody tr.item-row', { timeout: 10000 });
    assert.equal(await slow.getAttribute('#panel', 'aria-busy'), null);
    assert.equal(await slow.locator('#list .skeleton-rows').count(), 0);
    await slow.close();

    // 2. 탭을 누르면 패널이 짧게 나타나고, 검색 입력에는 나타나지 않습니다.
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(url);
    await page.waitForSelector('#list tbody tr.item-row');
    await page.evaluate(`(${countPanelMotion})()`);
    await page.click('#tab-bids');
    await page.waitForSelector('#list tbody tr.item-row');
    const afterTab = await page.evaluate(() => window.__panelMotion);
    assert.ok(afterTab >= 1, '탭을 누르면 패널이 나타나야 함');
    await page.fill('#search', '전략');
    assert.equal(await page.evaluate(() => window.__panelMotion), afterTab, '검색 입력에는 움직임이 없어야 함');
    await page.fill('#search', '');

    // 3. 밑줄: 선택된 탭만 펼쳐집니다.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const tabBackground = (sel) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).backgroundColor, sel);
    assert.notEqual(await tabBackground('#tab-bids'), 'rgba(0, 0, 0, 0)', '선택된 탭은 파란 배경으로 보여야 함');
    assert.equal(await tabBackground('#tab-prespecs'), 'rgba(0, 0, 0, 0)', '선택되지 않은 탭은 배경이 없어야 함');

    // 4. 움직임 줄이기 설정: 패널이 나타나지 않습니다.
    const calm = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    await calm.goto(url);
    await calm.waitForSelector('#list tbody tr.item-row');
    await calm.evaluate(`(${countPanelMotion})()`);
    await calm.click('#tab-bids');
    await calm.waitForSelector('#list tbody tr.item-row');
    assert.equal(await calm.evaluate(() => window.__panelMotion), 0, '움직임 줄이기 설정에서는 패널이 움직이지 않아야 함');
    const tabDuration = await calm.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#tab-bids')).transitionDuration));
    assert.ok(tabDuration < 0.001, '움직임 줄이기 설정에서는 밑줄 전환도 꺼져야 함');
    await calm.close();

    // 5. 참여업체를 펼치면 같은 단추에 포커스가 남습니다.
    await page.click('#tab-results');
    await page.waitForSelector('#list tbody tr.item-row');
    const toggle = page.locator('#list [data-action="toggle"]').first();
    const toggleId = await toggle.getAttribute('data-id');
    await toggle.click();
    await page.waitForSelector('tr.detail-row');
    const focused = await page.evaluate(() => ({
      action: document.activeElement.getAttribute('data-action'),
      id: document.activeElement.getAttribute('data-id'),
    }));
    assert.deepEqual(focused, { action: 'toggle', id: toggleId }, '펼친 뒤에도 같은 단추에 포커스가 있어야 함');

    // 6. 업체 이력을 열면 제목으로 포커스를 옮깁니다.
    const companyButton = page.locator('#list [data-action="company"]').first();
    const companyName = await companyButton.getAttribute('data-name');
    await companyButton.click();
    await page.waitForSelector('#company:not([hidden])');
    const onHeading = await page.evaluate(() => document.activeElement.tagName === 'H2' && Boolean(document.activeElement.closest('#company')));
    assert.equal(onHeading, true, '업체 이력 제목에 포커스가 있어야 함');
    // 닫으면 열었던 업체 단추로 돌아갑니다.
    await page.click('#company [data-action="close-company"]');
    const back = await page.evaluate(() => ({
      action: document.activeElement.getAttribute('data-action'),
      name: document.activeElement.getAttribute('data-name'),
    }));
    assert.deepEqual(back, { action: 'company', name: companyName }, '업체 이력을 닫으면 열었던 단추에 포커스가 있어야 함');
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 중계(worker/refresh.mjs)를 Node HTTP 서버에 올립니다. GitHub 응답만 흉내 냅니다. */
async function startRelay(allowedOrigin, scenario) {
  const { handle } = await import(pathToFileURL(path.join(ROOT, 'worker', 'refresh.mjs')).href);
  const dispatches = [];
  const githubFetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'POST') {
      dispatches.push(JSON.parse(init.body));
      return new Response(null, { status: scenario.dispatchStatus || 204 });
    }
    return new Response(JSON.stringify({ workflow_runs: scenario.runs || [] }), { status: 200 });
  };
  const relay = { dispatches, requests: 0, state: null };
  const server = http.createServer(async (req, res) => {
    relay.requests += 1;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = {};
    if (req.headers.origin) headers.Origin = req.headers.origin;
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    const request = new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Buffer.concat(chunks),
    });
    const env = { GH_TOKEN: 'test-token', ALLOWED_ORIGINS: allowedOrigin, BUTTON_DAILY_LIMIT: '4', DAILY_LIMIT: '10', COOLDOWN_MINUTES: '30' };
    const response = await handle(request, env, {
      fetch: githubFetch,
      state: relay.state,
      log: () => {},
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  relay.server = server;
  relay.origin = `http://127.0.0.1:${server.address().port}`;
  relay.reset = () => {
    relay.state = { lastRequestedAt: 0, inFlightSince: 0, cached: null, health: null };
  };
  relay.reset();
  return relay;
}

test('갱신 요청 버튼: 중계 주소가 있으면 보이고, 중계의 판단마다 알맞은 안내를 보여 주며, 포커스를 잃지 않는다', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright 를 찾을 수 없어 화면 확인을 건너뜁니다.');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-ui-request-'));
  buildStaticCopy(dir);
  const site = await serve(dir);
  const siteOrigin = `http://127.0.0.1:${site.address().port}`;
  const scenario = { runs: [], dispatchStatus: 204 };
  const relay = await startRelay(siteOrigin, scenario);
  // 빌드와 같은 함수로 중계 주소와 CSP를 넣고, 시험에서는 버튼 쉬는 시간을 줄입니다.
  const indexPath = path.join(dir, 'index.html');
  fs.writeFileSync(indexPath, applyRefreshOrigin(fs.readFileSync(indexPath, 'utf8'), relay.origin)
    .replace('data-mode="static"', 'data-mode="static" data-request-pause-ms="1000"'), 'utf8');

  let browser = null;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(`${siteOrigin}/`);
    await page.waitForSelector('#list tbody tr.item-row');

    const button = page.locator('#request-btn');
    assert.equal(await button.isVisible(), true, '중계 주소가 있으면 갱신 요청 버튼이 보여야 함');
    assert.equal(await button.textContent(), '갱신 요청');
    assert.equal(await page.isVisible('#refresh-btn'), false);

    const status = () => page.textContent('#global-status');
    const press = async (expected) => {
      await page.waitForFunction(() => document.getElementById('request-btn').getAttribute('aria-disabled') === 'false');
      await page.evaluate(() => { document.getElementById('global-status').textContent = ''; });
      await button.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        (text) => document.getElementById('global-status').textContent.includes(text),
        expected,
        { timeout: 5000 },
      );
      const message = await status();
      assert.equal(/[—·]/.test(message), false, `em dash와 가운데 점은 쓰지 않음: ${message}`);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'request-btn', '누른 뒤에도 버튼에 포커스가 남아야 함');
      return message;
    };

    // 1. 요청됨: 중계가 main 으로 버튼 실행(source=button)을 요청합니다. 응답 뒤에는 잠시 눌러도 다시 요청하지 않습니다.
    await press('갱신을 요청했습니다.');
    assert.deepEqual(relay.dispatches, [{ ref: 'main', inputs: { source: 'button' } }]);
    assert.equal(await button.getAttribute('aria-disabled'), 'true');
    // Playwright 의 보통 클릭은 버튼이 다시 켜질 때까지 기다리므로, 쉬는 동안 바로 누르도록 force 를 씁니다.
    const before = relay.requests;
    await button.click({ force: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(relay.requests, before, '쉬는 동안에는 요청하지 않아야 함');
    // 쉬는 동안 커서를 올려도 파란 그라데이션으로 바뀌지 않습니다.
    await button.hover();
    assert.equal(await button.evaluate((el) => getComputedStyle(el).backgroundImage), 'none');

    // 2. 진행 중
    relay.reset();
    scenario.runs = [{ head_branch: 'main', status: 'in_progress', created_at: new Date(Date.now() - 3 * 60000).toISOString() }];
    await press('지금 갱신이 진행 중입니다.');

    // 3. 30분 안에 실행함
    relay.reset();
    scenario.runs = [{ head_branch: 'main', status: 'completed', created_at: new Date(Date.now() - 10 * 60000).toISOString() }];
    assert.equal(await press('분 뒤에 다시 요청할 수 있습니다.'), '10분 전에 갱신을 실행했습니다. 20분 뒤에 다시 요청할 수 있습니다.');

    // 4. 하루 한도: 버튼 실행 4번, 또는 main 실행 전체 10번
    const doneRun = (title) => ({ head_branch: 'main', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', display_title: title, created_at: new Date(Date.now() - 1000).toISOString() });
    relay.reset();
    scenario.runs = Array.from({ length: 4 }, () => doneRun('갱신 요청 버튼'));
    assert.equal(await press('오늘 버튼으로'), '오늘 버튼으로 요청할 수 있는 갱신(4회)을 모두 썼습니다. 정기 갱신은 그대로 진행되고, 내일 다시 요청할 수 있습니다.');
    relay.reset();
    scenario.runs = Array.from({ length: 10 }, () => doneRun('GitHub Pages'));
    assert.equal(await press('오늘 갱신 횟수'), '오늘 갱신 횟수(10회)를 모두 썼습니다. 내일 다시 요청할 수 있습니다.');

    // 5. GitHub 오류
    relay.reset();
    scenario.runs = [];
    scenario.dispatchStatus = 403;
    await press('갱신을 요청하지 못했습니다.');
    assert.equal(relay.dispatches.length, 2);

    // 6. 중계가 꺼져 있음
    await new Promise((resolve) => relay.server.close(resolve));
    await press('갱신을 요청하지 못했습니다.');

    // 좁은 화면에서도 버튼 때문에 가로로 넘치지 않습니다.
    await page.setViewportSize({ width: 320, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), '320px에서 가로로 넘침');
    assert.equal(await button.isVisible(), true);

    // 연결이 끊긴 마지막 시험의 오류 한 건 말고는 콘솔 오류가 없어야 합니다 (CSP 차단 없음).
    const unexpected = errors.filter((e) => !/Failed to load resource|ERR_CONNECTION_REFUSED|Failed to fetch/.test(e));
    assert.deepEqual(unexpected, []);
    assert.equal(errors.some((e) => /Content Security Policy/.test(e)), false, 'CSP가 중계 요청을 막으면 안 됨');
  } finally {
    if (browser) await browser.close();
    site.close();
    if (relay.server.listening) relay.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
