'use strict';

// 저장소 작업 트리 어디에도 인증키가 남지 않았는지 확인합니다.
// 키 앞부분은 이 파일에 적지 않고 해시만 둡니다. 그래서 검사 자체가 키 조각을 퍼뜨리지 않습니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SKIP_ANYWHERE = new Set(['.git', 'node_modules']);
const SKIP_AT_ROOT = new Set(['.cache', '_site', 'data']); // 수집 결과 폴더(개인 자료 포함 가능)는 저장소 밖에서만 생성
const PREFIX_LENGTH = 12;
const PREFIX_SHA256 = '1ad10e05dfac6b6d1b376f56333ea0bd212b45c4685b027bce45a9127bbe31a7';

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

/** 본문의 모든 12글자 구간을 해시와 비교합니다. 'j'로 시작하는 구간만 계산해서 빠르게 끝냅니다. */
function containsPrefix(text) {
  for (let i = 0; i + PREFIX_LENGTH <= text.length; i += 1) {
    if (text[i] !== 'j') continue;
    const digest = crypto.createHash('sha256').update(text.slice(i, i + PREFIX_LENGTH)).digest('hex');
    if (digest === PREFIX_SHA256) return true;
  }
  return false;
}

test('작업 트리에 인증키 앞부분이 없다', () => {
  const offenders = [];
  for (const file of walk(ROOT)) {
    const text = fs.readFileSync(file).toString('latin1');
    if (containsPrefix(text)) offenders.push(path.relative(ROOT, file));
  }
  assert.deepEqual(offenders, [], '인증키가 들어간 파일이 있습니다');
});

test('.env 파일은 저장소에 없고, .gitignore가 .env를 막고 있다', () => {
  assert.equal(fs.existsSync(path.join(ROOT, '.env')), false);
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(/^\.env$/m.test(ignore));
});
