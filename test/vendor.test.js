'use strict';

// 화면에 실어 보내는 PixiJS 번들을 확인합니다.
// CSP(script-src 'self')에서 막히는 eval 계열 코드가 없어야 하고, 라이선스 파일이 함께 있어야 합니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BUNDLE = path.join(ROOT, 'public', 'vendor', 'bubbles.js');
const LICENSE = path.join(ROOT, 'public', 'vendor', 'LICENSE-pixi.txt');
const SRC_PACKAGE = path.join(ROOT, 'vendor-src', 'package.json');

// 번들에는 pixi.js 원본의 new Function 코드가 남아 있습니다. unsafe-eval 대체 구현이 그 자리를 대신하므로 실행되지 않습니다.
// 실제로 CSP 오류가 없는지는 화면 테스트(test/ui.smoke.test.js)가 콘솔 오류로 확인합니다.
test('PixiJS 번들: eval 호출이 없고, CSP용 대체 구현이 함께 묶여 있으며, 화면 전역 이름을 제공한다', () => {
  const code = fs.readFileSync(BUNDLE, 'utf8');
  assert.equal(/(^|[^.\w$])eval\s*\(/.test(code), false, 'eval 호출이 있으면 CSP에서 막힙니다');
  assert.ok(code.includes('_unsafeEvalCheck'), 'pixi.js/unsafe-eval 대체 구현이 묶여 있어야 합니다');
  assert.ok(code.includes('NJTBubbles'), '화면 스크립트가 쓰는 전역 이름이 있어야 합니다');
  assert.ok(code.length < 800 * 1024, `번들이 너무 큽니다: ${code.length} bytes`);
});

test('PixiJS 라이선스(MIT) 파일이 번들과 함께 있다', () => {
  const text = fs.readFileSync(LICENSE, 'utf8');
  assert.match(text, /MIT License/);
});

test('vendor-src: 라이브러리 버전은 범위가 아니라 정확한 버전으로 고정되어 있다', () => {
  const pkg = JSON.parse(fs.readFileSync(SRC_PACKAGE, 'utf8'));
  assert.equal(pkg.devDependencies['pixi.js'], '8.23.0');
  assert.equal(pkg.devDependencies.esbuild, '0.25.0');
});
