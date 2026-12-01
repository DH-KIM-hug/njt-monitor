'use strict';

// 정적 화면이 쓰는 아이콘 파일과 페이지의 연결을 확인합니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.resolve(__dirname, '..', 'public');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngSize(file) {
  const buf = fs.readFileSync(path.join(PUBLIC, file));
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${file} 는 PNG 여야 함`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('파비콘: 원본 SVG, 32px PNG, 180px 홈 화면 아이콘, 16·32·48px ICO 가 있다', () => {
  const svg = fs.readFileSync(path.join(PUBLIC, 'favicon.svg'), 'utf8');
  assert.match(svg, /<svg[^>]*viewBox="0 0 64 64"/);
  assert.deepEqual(pngSize('favicon-32.png'), { width: 32, height: 32 });
  assert.deepEqual(pngSize('apple-touch-icon.png'), { width: 180, height: 180 });

  const ico = fs.readFileSync(path.join(PUBLIC, 'favicon.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'ICO 머리글의 예약 값');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO 형식(type 1)');
  const count = ico.readUInt16LE(4);
  assert.equal(count, 3);
  const sizes = Array.from({ length: count }, (_, i) => ico[6 + i * 16] || 256).sort((a, b) => a - b);
  assert.deepEqual(sizes, [16, 32, 48]);
});

test('화면: 파비콘 링크가 같은 사이트의 파일을 가리키고, 빈 아이콘을 쓰지 않는다', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  assert.equal(html.includes('href="data:,"'), false, '빈 아이콘 대신 실제 파비콘을 써야 함');
  for (const file of ['favicon.svg', 'favicon-32.png', 'favicon.ico', 'apple-touch-icon.png']) {
    assert.ok(html.includes(`href="${file}"`), `index.html 이 ${file} 을 가리켜야 함`);
    assert.ok(fs.existsSync(path.join(PUBLIC, file)), `${file} 파일이 있어야 함`);
  }
});
