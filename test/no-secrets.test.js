'use strict';

// 저장소 작업 트리 어디에도 인증키가 남지 않았는지 확인합니다.
// 검사 문자열은 실행 중에 조립해서, 이 파일 자체에는 키 조각이 들어가지 않게 합니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SKIP_ANYWHERE = new Set(['.git', 'node_modules']);
const SKIP_AT_ROOT = new Set(['.cache', '_site', 'data']); // 수집 결과 폴더(개인 자료 포함 가능)는 저장소 밖에서만 생성
const FRAGMENTS = [
  ['jrmh', 'URIS', 'KI9eaQuzI3c6'].join(''),
  ['jrmh', 'URIS', 'KI9eaQuzI3c6'].join('').toLowerCase(),
];

function walk(dir, out = [], atRoot = true) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_ANYWHERE.has(entry.name)) continue;
    if (atRoot && SKIP_AT_ROOT.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out, false);
    else out.push(full);
  }
  return out;
}

test('작업 트리에 인증키 조각이 없다', () => {
  const offenders = [];
  for (const file of walk(ROOT)) {
    const buffer = fs.readFileSync(file);
    const text = buffer.toString('latin1');
    for (const fragment of FRAGMENTS) {
      if (text.includes(fragment)) offenders.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, [], '인증키가 들어간 파일이 있습니다');
});

test('.env 파일은 저장소에 없고, .gitignore가 .env를 막고 있다', () => {
  assert.equal(fs.existsSync(path.join(ROOT, '.env')), false);
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(/^\.env$/m.test(ignore));
});
