'use strict';

// 데이터 파일 저장: 임시 파일에 쓴 뒤 원자적으로 교체합니다 (docs/SPEC.md §13).
// 쓰기 도중 종료돼도 기존 파일이 손상되지 않습니다.

const fs = require('fs');
const path = require('path');

const TAB_FILES = Object.freeze({
  bids: 'bids.json',
  openbids: 'openbids.json',
  prespecs: 'prespecs.json',
  orderplans: 'orderplans.json',
  results: 'results.json',
});
const TABS = Object.freeze(Object.keys(TAB_FILES));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  // Windows에서 백신 등이 잠시 잡고 있으면 교체가 실패할 수 있어 짧게 재시도합니다.
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* 정리 실패는 무시 */ }
        throw err;
      }
      await sleep(150 * (attempt + 1));
    }
  }
}

function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function emptyTabStatus() {
  return {
    state: 'never',
    lastAttemptAt: null,
    lastSuccessAt: null,
    startDate: null,
    endDate: null,
    error: null,
  };
}

function emptyStatus() {
  const tabs = {};
  for (const tab of TABS) tabs[tab] = emptyTabStatus();
  return { schemaVersion: 1, updatedAt: null, tabs };
}

function readStatus(dataDir) {
  const saved = readJsonIfExists(path.join(dataDir, 'status.json'));
  const base = emptyStatus();
  if (!saved || typeof saved !== 'object' || !saved.tabs) return base;
  for (const tab of TABS) {
    if (saved.tabs[tab]) base.tabs[tab] = { ...emptyTabStatus(), ...saved.tabs[tab] };
  }
  base.updatedAt = saved.updatedAt ?? null;
  return base;
}

async function patchTabStatus(dataDir, tab, patch) {
  const status = readStatus(dataDir);
  status.tabs[tab] = { ...status.tabs[tab], ...patch };
  status.updatedAt = new Date().toISOString();
  await writeJsonAtomic(path.join(dataDir, 'status.json'), status);
  return status;
}

function readDataset(dataDir, tab) {
  return readJsonIfExists(path.join(dataDir, TAB_FILES[tab]));
}

module.exports = {
  TAB_FILES,
  TABS,
  writeJsonAtomic,
  readJsonIfExists,
  readStatus,
  patchTabStatus,
  readDataset,
};
