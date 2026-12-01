#!/usr/bin/env node
'use strict';

// 수집 실행 명령. 다섯 탭을 모두 수집합니다 (README §15: npm run fetch는 입찰공고만 실행하던 옛 명령).
//   node scripts/collect.js                    → data/ 폴더에 저장
//   node scripts/collect.js --data 폴더         → 지정한 폴더에 저장
//   node scripts/collect.js --only bids,results → 일부 탭만 수집

const path = require('path');
const { loadEnvFile, getApiKey, redact } = require('../src/keys');
const { loadKeywords } = require('../src/keywords');
const { collectAll } = require('../src/collect');
const { TABS } = require('../src/store');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { data: null, only: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data') out.data = argv[++i];
    else if (arg.startsWith('--data=')) out.data = arg.slice('--data='.length);
    else if (arg === '--only') out.only = argv[++i];
    else if (arg.startsWith('--only=')) out.only = arg.slice('--only='.length);
    else if (arg === '-h' || arg === '--help') out.help = true;
    else throw new Error(`알 수 없는 옵션입니다: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('사용법: node scripts/collect.js [--data 폴더] [--only bids,openbids,prespecs,orderplans,results]');
    return 0;
  }

  loadEnvFile(path.join(ROOT, '.env'));
  const key = getApiKey(process.env.NJT_SERVICE_KEY);
  if (!key) {
    console.error('NJT_SERVICE_KEY가 없어 수집하지 않았습니다. 환경변수 또는 .env 파일에 설정하세요.');
    return 2;
  }

  let tabs;
  if (args.only) {
    tabs = args.only.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = tabs.filter((tab) => !TABS.includes(tab));
    if (unknown.length) throw new Error(`알 수 없는 탭입니다: ${unknown.join(', ')}`);
  }

  const keywords = loadKeywords(process.env.NJT_KEYWORDS_FILE || path.join(ROOT, 'config', 'public-keywords.json'));
  const dataDir = args.data || process.env.NJT_DATA_DIR || path.join(ROOT, 'data');
  const onLog = (line) => console.log(redact(line, key));

  console.log(`수집 시작 (키워드 ${keywords.keywords.length}개, 제외 ${keywords.excludeKeywords.length}개, 수요기관 ${keywords.demandInstitutions.length}개)`);
  const result = await collectAll({ serviceKey: key, keywords, dataDir, onLog, tabs });
  console.log(result.ok ? '모든 항목 수집 완료' : '일부 항목이 실패했습니다. 실패한 항목은 이전 자료를 유지합니다.');
  return result.ok ? 0 : 1;
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    const message = err && err.message ? err.message : '알 수 없는 오류';
    console.error(redact(message, process.env.NJT_SERVICE_KEY || ''));
    process.exitCode = 1;
  },
);
