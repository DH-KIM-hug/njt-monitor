'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getApiKey, loadEnvFile, redact } = require('../src/keys');

const DECODED = 'TESTKEY+/abc==';
const ENCODED = 'TESTKEY%2B%2Fabc%3D%3D';

test('getApiKey: 디코딩된 값은 그대로, 인코딩된 값은 디코딩', () => {
  assert.equal(getApiKey(DECODED), DECODED);
  assert.equal(getApiKey(ENCODED), DECODED);
  assert.equal(getApiKey(`  ${DECODED}  `), DECODED);
});

test('getApiKey: 빈 값과 잘못된 인코딩은 null', () => {
  assert.equal(getApiKey(''), null);
  assert.equal(getApiKey('   '), null);
  assert.equal(getApiKey(undefined), null);
  assert.equal(getApiKey('bad%zz'), null);
});

test('redact: 디코딩·인코딩 두 형식을 모두 가린다', () => {
  const text = `failed for ${DECODED} and ${ENCODED}`;
  const out = redact(text, DECODED);
  assert.equal(out.includes(DECODED), false);
  assert.equal(out.includes(ENCODED), false);
});

test('redact: 키가 없으면 원문 그대로', () => {
  assert.equal(redact('hello', ''), 'hello');
  assert.equal(redact(null, DECODED), '');
});

test('loadEnvFile: 주석·따옴표 처리, 이미 있는 환경변수는 덮어쓰지 않음', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-env-'));
  try {
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, '# 주석\nNJT_SERVICE_KEY="TESTKEY+/abc=="\nNJT_PORT=3100\n\nBROKEN_LINE\n', 'utf8');
    const env = { NJT_PORT: '4000' };
    assert.equal(loadEnvFile(file, env), true);
    assert.equal(env.NJT_SERVICE_KEY, 'TESTKEY+/abc==');
    assert.equal(env.NJT_PORT, '4000');
    assert.equal(loadEnvFile(path.join(dir, 'missing.env'), env), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
