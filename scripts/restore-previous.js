#!/usr/bin/env node
'use strict';

// 이번 실행에서 만들지 못한 자료 파일을 이전에 배포된 페이지에서 가져옵니다.
// 예약 실행이 일부 탭만 실패해도 페이지가 빈 상태로 바뀌지 않게 하는 단계입니다.
//   PAGES_BASE_URL=https://owner.github.io/repo/ node scripts/restore-previous.js --data .cache/data
// 이번 실행이 만든 파일은 덮어쓰지 않습니다. 가져오지 못해도 빌드는 계속됩니다.

const fs = require('fs');
const path = require('path');
const store = require('../src/store');

const FILES = [...Object.values(store.TAB_FILES), 'status.json'];
const TIMEOUT_MS = 20000;

async function restorePrevious({ baseUrl, dataDir, fetchImpl = globalThis.fetch }) {
  const restored = [];
  const skipped = [];
  if (!baseUrl) return { restored, skipped: [...FILES], reason: '이전 배포 주소가 없습니다' };
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  fs.mkdirSync(dataDir, { recursive: true });

  for (const file of FILES) {
    const target = path.join(dataDir, file);
    if (fs.existsSync(target)) {
      skipped.push(file); // 이번 실행 결과를 그대로 둡니다
      continue;
    }
    try {
      const res = await fetchImpl(`${base}data/${file}`, {
        cache: 'no-store',
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        skipped.push(file);
        continue;
      }
      const text = await res.text();
      JSON.parse(text); // 형식이 깨진 파일은 쓰지 않습니다
      const temp = `${target}.tmp`;
      fs.writeFileSync(temp, text, 'utf8');
      fs.renameSync(temp, target);
      restored.push(file);
    } catch {
      skipped.push(file);
    }
  }
  return { restored, skipped };
}

function parseDataDir(argv) {
  const index = argv.indexOf('--data');
  const value = index >= 0 ? argv[index + 1] : null;
  return path.resolve(value || path.join(__dirname, '..', '.cache', 'data'));
}

module.exports = { restorePrevious };

if (require.main === module) {
  restorePrevious({ baseUrl: process.env.PAGES_BASE_URL || '', dataDir: parseDataDir(process.argv.slice(2)) })
    .then((result) => {
      console.log(`이전 배포에서 가져온 파일: ${result.restored.join(', ') || '없음'}`);
      console.log(`가져오지 않은 파일: ${result.skipped.join(', ') || '없음'}`);
      if (result.reason) console.log(`참고: ${result.reason}`);
    })
    .catch(() => {
      console.log('이전 배포 자료를 가져오지 못했습니다. 이번 실행 결과만 배포합니다.');
    });
}
