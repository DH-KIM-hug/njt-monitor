'use strict';

// 정적 화면을 헤드리스 브라우저로 확인합니다. playwright 가 없으면 건너뜁니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures', 'data');
const DAY_MS = 24 * 60 * 60 * 1000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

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
}

function serve(dir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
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

    // 정적 모드: 새로고침·종료 버튼은 숨기고 안내를 보여줍니다.
    assert.equal(await page.isVisible('#refresh-btn'), false);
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
    const bids = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'bids.json'), 'utf8')).items;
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
