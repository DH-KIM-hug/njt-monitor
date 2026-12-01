'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { restorePrevious } = require('../scripts/restore-previous');

function serveLive(files) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const prefix = '/njt-monitor/data/';
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith(prefix)) {
        res.writeHead(404);
        return res.end();
      }
      const name = url.pathname.slice(prefix.length);
      if (!Object.prototype.hasOwnProperty.call(files, name)) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(files[name]);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('이번 실행이 만들지 못한 파일만 이전 배포에서 가져온다', async () => {
  const live = await serveLive({
    'bids.json': JSON.stringify({ schemaVersion: 1, items: [{ id: 'old' }] }),
    'status.json': JSON.stringify({ schemaVersion: 1, tabs: {} }),
    'prespecs.json': JSON.stringify({ schemaVersion: 1, items: [{ id: 'stale' }] }),
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-restore-'));
  try {
    // 이번 실행이 만든 사전규격은 덮어쓰면 안 됩니다
    fs.writeFileSync(path.join(dataDir, 'prespecs.json'), JSON.stringify({ items: [{ id: 'fresh' }] }), 'utf8');
    const baseUrl = `http://127.0.0.1:${live.address().port}/njt-monitor/`;
    const result = await restorePrevious({ baseUrl, dataDir });

    assert.ok(result.restored.includes('bids.json'));
    assert.ok(result.restored.includes('status.json'));
    assert.ok(result.skipped.includes('prespecs.json'));
    assert.ok(result.skipped.includes('orderplans.json'), '이전 배포에 없으면 건너뜀');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'bids.json'), 'utf8')).items[0].id, 'old');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'prespecs.json'), 'utf8')).items[0].id, 'fresh');
    assert.equal(fs.existsSync(path.join(dataDir, 'orderplans.json')), false);
    assert.equal(fs.readdirSync(dataDir).some((f) => f.endsWith('.tmp')), false);
  } finally {
    live.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('형식이 깨진 이전 자료는 쓰지 않는다', async () => {
  const live = await serveLive({ 'bids.json': '{not json' });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-restore-'));
  try {
    const baseUrl = `http://127.0.0.1:${live.address().port}/njt-monitor/`;
    const result = await restorePrevious({ baseUrl, dataDir });
    assert.equal(result.restored.includes('bids.json'), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'bids.json')), false);
  } finally {
    live.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('이전 배포 주소가 없으면 아무것도 가져오지 않고 실패하지 않는다', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'njt-restore-'));
  try {
    const result = await restorePrevious({ baseUrl: '', dataDir });
    assert.deepEqual(result.restored, []);
    assert.ok(result.reason);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
