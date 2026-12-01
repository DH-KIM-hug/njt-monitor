'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { createServer, findFreePort } = require('../src/server');

const FAKE_KEY = 'TESTKEY+/abc==';
const FAKE_ENCODED = encodeURIComponent(FAKE_KEY);
const REFRESH_HEADERS = { 'x-njt-request': '1' };

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'njt-server-'));
}

function call(port, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function start(extra = {}) {
  const dataDir = tempDir();
  const app = await createServer({
    port: 0,
    openBrowser: false,
    log: () => {},
    dataDir,
    serviceKey: FAKE_KEY,
    collect: async () => ({ ok: true, tabs: [] }),
    ...extra,
  });
  return { app, dataDir };
}

function cleanup(dataDir) {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

test('API 응답에는 인증키 값이 없고, 키 설정 여부만 알려준다', async () => {
  const { app, dataDir } = await start();
  try {
    const meta = await call(app.port, 'GET', '/api/meta');
    const status = await call(app.port, 'GET', '/api/status');
    assert.equal(meta.status, 200);
    assert.equal(JSON.parse(meta.text).keyConfigured, true);
    for (const body of [meta.text, status.text]) {
      assert.equal(body.includes(FAKE_KEY), false);
      assert.equal(body.includes(FAKE_ENCODED), false);
    }
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('Host 헤더가 127.0.0.1 또는 localhost가 아니면 421', async () => {
  const { app, dataDir } = await start();
  try {
    const res = await call(app.port, 'GET', '/api/meta', { Host: 'evil.example' });
    assert.equal(res.status, 421);
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('상태를 바꾸는 요청은 전용 헤더와 같은 출처가 있어야 한다', async () => {
  const { app, dataDir } = await start();
  try {
    const noHeader = await call(app.port, 'POST', '/api/refresh');
    assert.equal(noHeader.status, 403);
    const foreignOrigin = await call(app.port, 'POST', '/api/refresh', {
      ...REFRESH_HEADERS,
      Origin: 'http://evil.example',
    });
    assert.equal(foreignOrigin.status, 403);
    const getRefresh = await call(app.port, 'GET', '/api/refresh');
    assert.equal(getRefresh.status, 405);
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('새로고침: 시작하면 202, 실행 중 다시 누르면 409', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { app, dataDir } = await start({
    collect: () => gate.then(() => ({ ok: true, tabs: [] })),
  });
  try {
    const first = await call(app.port, 'POST', '/api/refresh', REFRESH_HEADERS);
    assert.equal(first.status, 202);
    const second = await call(app.port, 'POST', '/api/refresh', REFRESH_HEADERS);
    assert.equal(second.status, 409);
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(app.isRunning(), false);
  } finally {
    release();
    await app.close();
    cleanup(dataDir);
  }
});

test('인증키가 없으면 새로고침은 400 설정 오류', async () => {
  const { app, dataDir } = await start({ serviceKey: '' });
  try {
    const res = await call(app.port, 'POST', '/api/refresh', REFRESH_HEADERS);
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.text).error, 'config');
    assert.equal(JSON.parse((await call(app.port, 'GET', '/api/meta')).text).keyConfigured, false);
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('경로 이탈 시도는 public 밖의 파일을 주지 않는다', async () => {
  const { app, dataDir } = await start();
  try {
    for (const urlPath of ['/..%2fpackage.json', '/%2e%2e/package.json', '/%2e%2e%2fpackage.json']) {
      const res = await call(app.port, 'GET', urlPath);
      assert.equal(res.status, 404, urlPath);
      assert.equal(res.text.includes('"njt-monitor"'), false, urlPath);
    }
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('자료 API: 파일이 없으면 404 no-data, 있으면 200, 없는 탭 이름은 404', async () => {
  const { app, dataDir } = await start();
  try {
    const missing = await call(app.port, 'GET', '/api/data/bids');
    assert.equal(missing.status, 404);
    assert.equal(JSON.parse(missing.text).error, 'no-data');

    fs.writeFileSync(path.join(dataDir, 'bids.json'), JSON.stringify({ schemaVersion: 1, items: [] }), 'utf8');
    const present = await call(app.port, 'GET', '/api/data/bids');
    assert.equal(present.status, 200);
    assert.deepEqual(JSON.parse(present.text).items, []);

    const unknown = await call(app.port, 'GET', '/api/data/unknown');
    assert.equal(unknown.status, 404);
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('키워드 API는 기본 설정의 611개와 제외 5개를 돌려준다', async () => {
  const { app, dataDir } = await start();
  try {
    const res = await call(app.port, 'GET', '/api/keywords');
    const body = JSON.parse(res.text);
    assert.equal(body.keywords.length, 611);
    assert.equal(body.excludeKeywords.length, 5);
    assert.deepEqual(body.demandInstitutions, []);
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('경로에 널 문자(%00)가 있어도 서버가 죽지 않고 400을 준다', async () => {
  const { app, dataDir } = await start();
  try {
    const bad = await call(app.port, 'GET', '/%00');
    assert.equal(bad.status, 400);
    const after = await call(app.port, 'GET', '/api/meta');
    assert.equal(after.status, 200, '요청 뒤에도 서버가 계속 응답해야 함');
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('화면 파일과 보안 헤더를 준다', async () => {
  const { app, dataDir } = await start();
  try {
    const res = await call(app.port, 'GET', '/');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.match(res.headers['content-security-policy'], /default-src 'self'/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.text.includes('data-mode="desktop"'));
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('기본 포트가 사용 중이면 다른 포트로 자동 전환하고 기존 프로그램은 건드리지 않는다', async () => {
  const busy = net.createServer();
  await new Promise((resolve) => busy.listen(0, '127.0.0.1', resolve));
  const busyPort = busy.address().port;
  const { app, dataDir } = await start({ port: busyPort });
  try {
    assert.notEqual(app.port, busyPort);
    assert.ok(app.port > 0);
    assert.equal(busy.listening, true, '기존 프로그램이 계속 듣고 있어야 함');
  } finally {
    await app.close();
    await new Promise((resolve) => busy.close(resolve));
    cleanup(dataDir);
  }
});

test('findFreePort는 포트 번호를 돌려준다', async () => {
  const port = await findFreePort(0, '127.0.0.1', 1);
  assert.equal(typeof port, 'number');
});

test('종료 요청은 200을 주고 서버를 닫는다', async () => {
  let shutdownCalled = false;
  const { app, dataDir } = await start({ onShutdown: () => { shutdownCalled = true; } });
  try {
    const res = await call(app.port, 'POST', '/api/shutdown', REFRESH_HEADERS);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).ok, true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(shutdownCalled, true);
    await assert.rejects(call(app.port, 'GET', '/api/meta'));
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});
