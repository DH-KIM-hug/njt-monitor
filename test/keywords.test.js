'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadKeywords } = require('../src/keywords');
const { CollectError } = require('../src/api');

const ROOT = path.resolve(__dirname, '..');

function tempFile(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-kw-'));
  const file = path.join(dir, 'keywords.json');
  if (text !== null) fs.writeFileSync(file, text, 'utf8');
  return { file, dir };
}

test('기본 키워드 파일: 포함 611개, 제외 5개 (docs/SPEC.md §12)', () => {
  const kw = loadKeywords(path.join(ROOT, 'config', 'public-keywords.json'));
  assert.equal(kw.keywords.length, 611);
  assert.equal(kw.excludeKeywords.length, 5);
  assert.deepEqual(kw.excludeKeywords, ['구축', '유지보수', '유지관리', '감리', '대행']);
});

test('파일이 없으면 빈 목록이 아니라 설정 오류', () => {
  const { dir } = tempFile(null);
  try {
    assert.throws(
      () => loadKeywords(path.join(dir, 'nope.json')),
      (err) => err instanceof CollectError && err.category === 'config',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('형식이 잘못되었거나 포함 키워드가 비어 있으면 설정 오류', () => {
  const cases = ['{ not json', '[]', '{"keywords": []}', '{"keywords": ["a", 3]}', '{"keywords": "a"}'];
  for (const text of cases) {
    const { file, dir } = tempFile(text);
    try {
      assert.throws(() => loadKeywords(file), (err) => err instanceof CollectError && err.category === 'config', text);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('공백 제거와 중복 제거', () => {
  const { file, dir } = tempFile('{"keywords": [" 전략 ", "전략", "", "AI"], "excludeKeywords": []}');
  try {
    assert.deepEqual(loadKeywords(file), { keywords: ['전략', 'AI'], excludeKeywords: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
