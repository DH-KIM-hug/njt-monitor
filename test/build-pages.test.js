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
