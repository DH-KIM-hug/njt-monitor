'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildSite } = require('../scripts/build-pages');

const ROOT = path.resolve(__dirname, '..');
const KEY = 'TESTKEY+/abc==';
const ENCODED = encodeURIComponent(KEY);
const NOW = new Date('2026-12-01T02:00:00.000Z');

function makeRaw(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const bidsItem = {
    id: 'B1-00', bidNtceNo: 'B1', bidNtceOrd: '00', name: '샘플 전략 용역',
    contact: { name: '샘플 담당자', tel: '000-0000-0000' }, budget: 200000000,
  };
  const resultsItem = {
    id: 'R1-00', bidNtceNo: 'R1', bidNtceOrd: '00', name: '샘플 결과',
    winner: { corpName: '샘플 업체', bizno: '1234567890' },
    bidders: [{ rank: 1, corpName: '샘플 업체', bizno: '1234567890', ceoName: '샘플 대표', amount: 1 }],
  };
  fs.writeFileSync(path.join(dir, 'bids.json'), JSON.stringify({ schemaVersion: 1, items: [bidsItem] }), 'utf8');
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ schemaVersion: 1, items: [resultsItem] }), 'utf8');
}

function withDirs(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-pages-'));
  try {
    return fn({ base, raw: path.join(base, 'raw'), out: path.join(base, 'site') });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('정적 페이지: 정적 모드 표시, 연락처와 대표자 이름 제거, 키워드와 버전 파일 포함', () => {
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env: {} });

    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.ok(html.includes('data-mode="static"'));
    assert.equal(html.includes('data-mode="desktop"'), false);

    const bids = fs.readFileSync(path.join(out, 'data', 'bids.json'), 'utf8');
    assert.equal(bids.includes('"contact"'), false);
    assert.equal(bids.includes('샘플 담당자'), false);
    assert.ok(bids.includes('샘플 전략 용역'));

    const results = fs.readFileSync(path.join(out, 'data', 'results.json'), 'utf8');
    assert.equal(results.includes('"ceoName"'), false);
    assert.equal(results.includes('샘플 대표'), false);
    assert.ok(results.includes('1234567890'), '사업자번호는 업체 이력을 위해 남김');

    const keywords = JSON.parse(fs.readFileSync(path.join(out, 'data', 'keywords.json'), 'utf8'));
    assert.equal(keywords.keywords.length, 611);

    const version = JSON.parse(fs.readFileSync(path.join(out, 'version.json'), 'utf8'));
    assert.equal(version.mode, 'static');
    assert.equal(version.version, '1.0.0');
    assert.ok(fs.existsSync(path.join(out, '.nojekyll')));
  });
});

test('자료가 없으면 기본 상태 파일로 빈 상태 페이지를 만든다', () => {
  withDirs(({ raw, out }) => {
    buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env: {} });
    const status = JSON.parse(fs.readFileSync(path.join(out, 'data', 'status.json'), 'utf8'));
    for (const tab of Object.keys(status.tabs)) {
      assert.equal(status.tabs[tab].state, 'never', tab);
    }
    assert.equal(fs.existsSync(path.join(out, 'data', 'bids.json')), false);
  });
});

test('설정된 인증키 값이 배포 파일에 들어 있으면 빌드를 실패시키고 키를 출력하지 않는다', () => {
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    const bidsPath = path.join(raw, 'bids.json');
    const bids = JSON.parse(fs.readFileSync(bidsPath, 'utf8'));
    bids.items[0].name = `실수로 들어간 값 ${ENCODED}`;
    fs.writeFileSync(bidsPath, JSON.stringify(bids), 'utf8');

    let message = '';
    try {
      buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env: { NJT_SERVICE_KEY: KEY } });
    } catch (err) {
      message = err.message;
    }
    assert.ok(message.includes('배포 검사 실패'));
    assert.equal(message.includes(KEY), false);
    assert.equal(message.includes(ENCODED), false);
  });
});

test('ServiceKey 문자열이 있으면 빌드를 실패시킨다', () => {
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    const bidsPath = path.join(raw, 'bids.json');
    const bids = JSON.parse(fs.readFileSync(bidsPath, 'utf8'));
    bids.items[0].name = 'ServiceKey=샘플';
    fs.writeFileSync(bidsPath, JSON.stringify(bids), 'utf8');
    assert.throws(
      () => buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env: {} }),
      /배포 검사 실패/,
    );
  });
});

test('출력 폴더가 프로젝트 폴더이거나 그 상위이면 지우지 않고 실패한다', () => {
  withDirs(({ raw }) => {
    makeRaw(raw);
    assert.throws(
      () => buildSite({ rawDir: raw, outDir: ROOT, rootDir: ROOT, now: NOW, env: {} }),
      /프로젝트 폴더/,
    );
    assert.ok(fs.existsSync(path.join(ROOT, 'package.json')), '프로젝트 파일이 남아 있어야 함');
  });
});

test('index.html에 데스크톱 모드 표시가 없으면 빌드를 실패시킨다', () => {
  withDirs(({ base, raw, out }) => {
    makeRaw(raw);
    const publicCopy = path.join(base, 'public');
    fs.cpSync(path.join(ROOT, 'public'), publicCopy, { recursive: true });
    fs.writeFileSync(path.join(publicCopy, 'index.html'), '<!doctype html><html></html>', 'utf8');
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(base, 'package.json'));
    fs.mkdirSync(path.join(base, 'config'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'config', 'public-keywords.json'), path.join(base, 'config', 'public-keywords.json'));
    assert.throws(
      () => buildSite({ rawDir: raw, outDir: out, rootDir: base, now: NOW, env: {} }),
      /data-mode="desktop"/,
    );
  });
});

test('중계 주소가 있으면 갱신 요청 주소를 넣고 CSP connect-src 에 그 출처만 더한다', () => {
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    const result = buildSite({
      rawDir: raw, outDir: out, rootDir: ROOT, now: NOW,
      env: { NJT_REFRESH_URL: 'https://njt-refresh.example.workers.dev/' },
    });
    assert.equal(result.refreshOrigin, 'https://njt-refresh.example.workers.dev');
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.ok(html.includes('data-mode="static" data-refresh-url="https://njt-refresh.example.workers.dev"'));
    assert.ok(html.includes("connect-src 'self' https://njt-refresh.example.workers.dev;"));
    assert.equal(html.split('data-refresh-url=').length - 1, 1);
  });
});

test('중계 주소가 없으면 버튼 주소를 넣지 않고 CSP도 그대로 둔다', () => {
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    const result = buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env: { NJT_REFRESH_URL: '' } });
    assert.equal(result.refreshOrigin, null);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.equal(html.includes('data-refresh-url'), false);
    assert.ok(html.includes("connect-src 'self';"));
  });
});

test('중계 주소가 https 출처가 아니면 출력 폴더를 지우기 전에 빌드를 멈춘다', () => {
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'keep.txt'), '이전 결과', 'utf8');
    for (const value of [
      'http://njt-refresh.example.workers.dev',
      'https://njt-refresh.example.workers.dev/refresh',
      'https://user:pw@njt-refresh.example.workers.dev',
      'https://njt-refresh.example.workers.dev/?a=1',
      'https://njt-refresh.example.workers.dev/#x',
      'javascript:alert(1)',
      '"><script>alert(1)</script>',
      '주소 아님',
    ]) {
      assert.throws(
        () => buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env: { NJT_REFRESH_URL: value } }),
        /NJT_REFRESH_URL/,
        value,
      );
    }
    assert.ok(fs.existsSync(path.join(out, 'keep.txt')), '검사에 실패하면 이전 결과를 지우지 않음');
  });
});

/** 공고 이름에 text 를 넣고 빌드해 오류 메시지를 돌려줍니다. 성공하면 빈 문자열. */
function buildWithBidName(text, env = {}) {
  let message = '';
  withDirs(({ raw, out }) => {
    makeRaw(raw);
    const bidsPath = path.join(raw, 'bids.json');
    const bids = JSON.parse(fs.readFileSync(bidsPath, 'utf8'));
    bids.items[0].name = text;
    fs.writeFileSync(bidsPath, JSON.stringify(bids), 'utf8');
    try {
      buildSite({ rawDir: raw, outDir: out, rootDir: ROOT, now: NOW, env });
    } catch (err) {
      message = err.message;
    }
  });
  return message;
}

test('GitHub 토큰 모양이나 설정된 토큰 값이 배포 파일에 있으면 빌드를 실패시킨다', () => {
  // 가짜 토큰은 실행할 때 만듭니다. 저장소에 토큰 모양 문자열을 두지 않기 위해서입니다.
  const finePat = 'github_pat_' + '1A'.repeat(11) + '_' + 'b9'.repeat(29) + 'c';
  const classicPat = 'gh' + 'p_' + 'Z7'.repeat(18);
  for (const [text, env] of [
    [`토큰 ${finePat} 노출`, {}],
    [`토큰 "${classicPat}" 노출`, {}],
    ['실수로 들어간 cf-token-sample-value', { CLOUDFLARE_API_TOKEN: 'cf-token-sample-value' }],
  ]) {
    const message = buildWithBidName(text, env);
    assert.ok(message.includes('배포 검사 실패'), text.slice(0, 20));
    for (const secret of [finePat, classicPat, 'cf-token-sample-value']) {
      assert.equal(message.includes(secret), false, '찾은 값은 출력하지 않음');
    }
  }
});

test('토큰 접두어만 들어간 공고 이름은 빌드를 멈추지 않는다', () => {
  for (const text of ['ghp_샘플 장비 구매', 'github_pat_ 설명서', 'xghp_' + 'a'.repeat(36) + '1']) {
    assert.equal(buildWithBidName(text), '', text.slice(0, 20));
  }
});
