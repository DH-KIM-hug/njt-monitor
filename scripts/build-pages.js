#!/usr/bin/env node
'use strict';

// GitHub Pages 용 정적 페이지를 만듭니다 (docs/CONTRACT.md '정적 빌드').
//   node scripts/build-pages.js --raw .cache/data --out _site
// 연락처(contact)와 대표자 이름(ceoName)은 배포본에서 뺍니다.
// 배포 전에 인증키 흔적이 남아 있는지 검사하고, 발견하면 빌드를 실패시킵니다.
// NJT_REFRESH_URL(갱신 요청 중계 주소)이 있으면 화면에 "갱신 요청" 버튼을 켜고, CSP connect-src 에 그 출처를 더합니다.

const fs = require('fs');
const path = require('path');
const store = require('../src/store');
const { getApiKey, loadEnvFile } = require('../src/keys');

const ROOT = path.resolve(__dirname, '..');
const PERSONAL_FIELDS = new Set(['contact', 'ceoName']);
const TEXT_EXTENSIONS = new Set(['.html', '.js', '.css', '.json', '.txt', '.svg', '.md', '']);

/** 연락처와 대표자 이름을 모든 깊이에서 제거합니다. 나머지 값은 그대로 둡니다. */
function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (PERSONAL_FIELDS.has(key)) continue;
      out[key] = sanitize(child);
    }
    return out;
  }
  return value;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function defaultStatus(now) {
  const tabs = {};
  for (const tab of store.TABS) {
    tabs[tab] = { state: 'never', lastAttemptAt: null, lastSuccessAt: null, startDate: null, endDate: null, error: null };
  }
  return { schemaVersion: 1, updatedAt: now.toISOString(), tabs };
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * 배포 파일에 있으면 안 되는 문자열(또는 정규식) 목록. 인증키 값은 실행 환경에서만 알 수 있으므로 따로 추가합니다.
 * GitHub 토큰은 실제 토큰 모양(접두어 뒤에 긴 영숫자)만 찾습니다. 공고 내용에 접두어만 우연히 들어가도 빌드가 멈추지 않게 합니다.
 */
function forbiddenTexts(serviceKey, otherSecrets = []) {
  const rules = [
    ['ServiceKey', 'ServiceKey 문자열'],
    ['apis.data.go.kr', '공공데이터 API 주소'],
    ['NJT_SERVICE_KEY=', '환경변수 설정 문자열'],
    ['"contact"', '연락처 필드'],
    ['"ceoName"', '대표자 이름 필드'],
    [/\bgithub_pat_[A-Za-z0-9_]{22,}/, 'GitHub 토큰 형식'],
    [/\bgh[pousr]_[A-Za-z0-9]{36}\b/, 'GitHub 토큰 형식'],
  ];
  if (serviceKey) {
    rules.push([serviceKey, '설정된 인증키 값']);
    rules.push([encodeURIComponent(serviceKey), '설정된 인증키 값(인코딩 형태)']);
  }
  for (const secret of otherSecrets) {
    if (typeof secret === 'string' && secret.trim().length >= 8) rules.push([secret.trim(), '설정된 토큰 값']);
  }
  return rules;
}

function scanOutput(outDir, serviceKey, otherSecrets = []) {
  const rules = forbiddenTexts(serviceKey, otherSecrets);
  for (const file of walk(outDir)) {
    if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const [needle, label] of rules) {
      // 파일 이름과 규칙 이름만 알려줍니다. 찾은 내용은 출력하지 않습니다.
      if (needle instanceof RegExp ? needle.test(text) : text.includes(needle)) {
        throw new Error(`배포 검사 실패: ${path.relative(outDir, file)} 에 ${label}이(가) 있어 빌드를 중단했습니다.`);
      }
    }
  }
}

const CSP_CONNECT = "connect-src 'self'";
const STATIC_MARKER = 'data-mode="static"';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * 갱신 요청 중계 주소를 검사해 출처(예: https://njt-refresh.이름.workers.dev)만 돌려줍니다. 비어 있으면 null.
 * https 주소만 받습니다. 내 PC 시험용으로 http://127.0.0.1 과 http://localhost 는 허용합니다.
 */
function refreshOrigin(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('NJT_REFRESH_URL 이 올바른 주소가 아닙니다.');
  }
  const local = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('NJT_REFRESH_URL 은 https 주소여야 합니다.');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('NJT_REFRESH_URL 에는 경로, 계정 정보, 질의 문자열을 넣지 않습니다.');
  }
  if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(url.origin)) throw new Error('NJT_REFRESH_URL 의 호스트 이름이 올바르지 않습니다.');
  return url.origin;
}

/** 정적 화면 HTML에 중계 주소를 넣습니다. 화면이 그 주소로만 요청할 수 있게 CSP connect-src 에 출처를 더합니다. */
function applyRefreshOrigin(html, origin) {
  if (!origin) return html;
  for (const marker of [CSP_CONNECT, STATIC_MARKER]) {
    const count = html.split(marker).length - 1;
    if (count !== 1) throw new Error(`index.html 에 ${marker} 가 정확히 한 번 있어야 합니다 (현재 ${count}번).`);
  }
  return html
    .replace(CSP_CONNECT, `${CSP_CONNECT} ${origin}`)
    .replace(STATIC_MARKER, `${STATIC_MARKER} data-refresh-url="${origin}"`);
}

function buildSite({
  rawDir = path.join(ROOT, '.cache', 'data'),
  outDir = path.join(ROOT, '_site'),
  rootDir = ROOT,
  now = new Date(),
  env = process.env,
} = {}) {
  const publicDir = path.join(rootDir, 'public');
  if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
    throw new Error('public/index.html 이 없어 정적 페이지를 만들 수 없습니다.');
  }
  // 중계 주소는 출력 폴더를 지우기 전에 검사합니다.
  const origin = refreshOrigin(env.NJT_REFRESH_URL);

  // 출력 폴더가 프로젝트 폴더이거나 그 상위이면 지우면 안 되므로 먼저 거부합니다.
  const resolvedOut = path.resolve(outDir);
  const resolvedRoot = path.resolve(rootDir);
  if (resolvedRoot === resolvedOut || resolvedRoot.startsWith(resolvedOut + path.sep)) {
    throw new Error('출력 폴더가 프로젝트 폴더를 포함하고 있어 지울 수 없습니다. 다른 폴더를 지정하세요.');
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.cpSync(publicDir, outDir, { recursive: true });

  // 정적 모드 표시: 데스크톱 모드 표시가 정확히 한 번 있어야 바꿀 수 있습니다.
  const indexPath = path.join(outDir, 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');
  const marker = 'data-mode="desktop"';
  const occurrences = html.split(marker).length - 1;
  if (occurrences !== 1) {
    throw new Error(`index.html 에 ${marker} 가 정확히 한 번 있어야 합니다 (현재 ${occurrences}번).`);
  }
  fs.writeFileSync(indexPath, applyRefreshOrigin(html.replace(marker, STATIC_MARKER), origin), 'utf8');

  // 자료 파일: 있는 것만 복사합니다. 없는 탭은 화면이 '아직 자료 없음'으로 표시합니다.
  const dataOut = path.join(outDir, 'data');
  const copied = [];
  for (const file of Object.values(store.TAB_FILES)) {
    const source = path.join(rawDir, file);
    if (!fs.existsSync(source)) continue;
    writeJson(path.join(dataOut, file), sanitize(readJson(source)));
    copied.push(file);
  }

  const rawStatus = path.join(rawDir, 'status.json');
  const status = fs.existsSync(rawStatus) ? sanitize(readJson(rawStatus)) : defaultStatus(now);
  writeJson(path.join(dataOut, 'status.json'), status);

  fs.copyFileSync(path.join(rootDir, 'config', 'public-keywords.json'), path.join(dataOut, 'keywords.json'));
  writeJson(path.join(outDir, 'version.json'), {
    name: 'njt-monitor',
    version: readJson(path.join(rootDir, 'package.json')).version,
    builtAt: now.toISOString(),
    mode: 'static',
  });
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');

  scanOutput(outDir, getApiKey(env.NJT_SERVICE_KEY || ''), [env.NJT_DISPATCH_TOKEN, env.CLOUDFLARE_API_TOKEN]);
  return { outDir, copied, refreshOrigin: origin };
}

function parseArgs(argv) {
  const out = { raw: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--raw') out.raw = argv[++i];
    else if (arg.startsWith('--raw=')) out.raw = arg.slice('--raw='.length);
    else if (arg === '--out') out.out = argv[++i];
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length);
    else throw new Error(`알 수 없는 옵션입니다: ${arg}`);
  }
  return out;
}

function main(argv) {
  loadEnvFile(path.join(ROOT, '.env'));
  const args = parseArgs(argv);
  const result = buildSite({
    rawDir: path.resolve(args.raw || path.join(ROOT, '.cache', 'data')),
    outDir: path.resolve(args.out || path.join(ROOT, '_site')),
    now: new Date(),
    env: process.env,
  });
  console.log(`정적 페이지를 만들었습니다: ${result.outDir}`);
  console.log(`자료 파일: ${result.copied.length ? result.copied.join(', ') : '없음 (수집 전 상태로 표시됩니다)'}`);
  console.log(result.refreshOrigin ? `갱신 요청 버튼: 켬 (${result.refreshOrigin})` : '갱신 요청 버튼: 끔 (중계 주소 없음)');
}

module.exports = { buildSite, sanitize, refreshOrigin, applyRefreshOrigin };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
