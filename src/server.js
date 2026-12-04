'use strict';

// 로컬 화면 서버 (desktop 모드). 127.0.0.1 에서만 듣고, 인증키 값은 어떤 응답이나 로그에도 싣지 않습니다.
// 실행: npm start   (--no-open 을 붙이면 브라우저를 자동으로 열지 않습니다)

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { collectAll } = require('./collect');
const { CollectError } = require('./api');
const { loadEnvFile, getApiKey, redact } = require('./keys');
const { loadKeywords } = require('./keywords');
const store = require('./store');

const ROOT = path.resolve(__dirname, '..');
const VERSION = require(path.join(ROOT, 'package.json')).version;
const HOST = '127.0.0.1';
const DEFAULT_PORT = 3000;
const PORT_ATTEMPTS = 20;

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function baseHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res, status, body) {
  baseHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sendText(res, status, message) {
  baseHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(message),
  });
  res.end(message);
}

/** 포트가 비어 있는지 확인합니다. 다른 프로그램을 건드리지 않고 조용히 확인만 합니다. */
function probePort(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

/** startPort 부터 비어 있는 첫 포트를 찾습니다. 모두 사용 중이면 0 (운영체제가 고름). */
async function findFreePort(startPort = DEFAULT_PORT, host = HOST, attempts = PORT_ATTEMPTS) {
  for (let i = 0; i < attempts; i += 1) {
    const port = startPort + i;
    if (port > 65535) break;
    if (await probePort(port, host)) return port;
  }
  return 0;
}

function listenOn(handler, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', (err) => reject(err));
    server.listen(port, HOST, () => resolve(server));
  });
}

/** 기본 포트부터 차례로 시도하고, 이미 쓰는 포트는 건너뜁니다. 기존 프로그램은 종료하지 않습니다. */
async function bindServer(handler, startPort) {
  if (startPort === 0) return listenOn(handler, 0);
  for (let i = 0; i < PORT_ATTEMPTS; i += 1) {
    const port = startPort + i;
    if (port > 65535) break;
    try {
      return await listenOn(handler, port);
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
    }
  }
  return listenOn(handler, 0);
}

/** 기본 브라우저로 주소를 엽니다. 실패해도 서버는 계속 실행합니다. 셸을 거치지 않습니다. */
function openInBrowser(url) {
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 브라우저를 열지 못해도 프로그램은 계속 동작합니다.
  }
}

async function createServer(options = {}) {
  const rootDir = options.rootDir || ROOT;
  const publicDir = path.join(rootDir, 'public');
  const dataDir = path.resolve(options.dataDir || process.env.NJT_DATA_DIR || path.join(rootDir, 'data'));
  const keywordsFile = options.keywordsFile || process.env.NJT_KEYWORDS_FILE
    || path.join(rootDir, 'config', 'public-keywords.json');
  const startPort = Number(options.port ?? process.env.NJT_PORT ?? DEFAULT_PORT);
  const log = options.log || ((line) => console.log(line));
  const collect = options.collect || collectAll;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const serviceKey = getApiKey(options.serviceKey !== undefined ? options.serviceKey : (process.env.NJT_SERVICE_KEY || ''));
  // 키워드 설정이 잘못되면 시작하지 않습니다 (docs/SPEC.md §12: 빈 목록으로 바꾸지 않음).
  const keywords = loadKeywords(keywordsFile);
  const startedAt = new Date().toISOString();
  const state = { running: false, server: null, closed: false };

  const nowValue = () => (typeof options.now === 'function' ? options.now() : options.now || new Date());
  const secretLog = (line) => log(redact(line, serviceKey));

  function currentPort() {
    const address = state.server ? state.server.address() : null;
    return address && typeof address === 'object' ? address.port : null;
  }

  function hostAllowed(hostHeader, port) {
    return hostHeader === `${HOST}:${port}` || hostHeader === `localhost:${port}`;
  }

  /** 상태를 바꾸는 요청은 전용 헤더가 있고, Origin이 있으면 이 서버 주소여야 합니다 (다른 웹페이지의 요청 차단). */
  function trustedPost(req, port) {
    if (req.headers['x-njt-request'] !== '1') return false;
    const origin = req.headers.origin;
    return origin === undefined || origin === `http://${HOST}:${port}` || origin === `http://localhost:${port}`;
  }

  function triggerRefresh() {
    if (state.running) return 'running';
    if (!serviceKey) return 'nokey';
    state.running = true;
    Promise.resolve()
      .then(() => collect({
        serviceKey,
        keywords,
        dataDir,
        fetchImpl,
        now: nowValue(),
        onLog: secretLog,
      }))
      .then((result) => secretLog(result.ok
        ? '수집이 끝났습니다.'
        : '일부 항목이 실패했습니다. 실패한 항목은 이전 자료를 보여줍니다.'))
      .catch((err) => secretLog(err instanceof CollectError
        ? `수집을 진행하지 못했습니다: ${err.message}`
        : '수집 중 예상하지 못한 오류가 발생했습니다.'))
      .finally(() => { state.running = false; });
    return 'started';
  }

  async function closeServer() {
    if (state.closed || !state.server) return;
    state.closed = true;
    await new Promise((resolve) => {
      state.server.close(() => resolve());
      if (typeof state.server.closeAllConnections === 'function') state.server.closeAllConnections();
    });
  }

  function shutdownSoon() {
    setTimeout(() => {
      closeServer().then(() => {
        if (typeof options.onShutdown === 'function') options.onShutdown();
      });
    }, 150);
  }

  function handleApi(req, res, pathname, port) {
    const isGet = req.method === 'GET';
    if (pathname === '/api/meta') {
      if (!isGet) return sendJson(res, 405, { error: 'method-not-allowed' });
      return sendJson(res, 200, {
        name: 'njt-monitor',
        version: VERSION,
        builtAt: startedAt,
        mode: 'desktop',
        keyConfigured: Boolean(serviceKey),
      });
    }
    if (pathname === '/api/status') {
      if (!isGet) return sendJson(res, 405, { error: 'method-not-allowed' });
      return sendJson(res, 200, { ...store.readStatus(dataDir), running: state.running });
    }
    if (pathname === '/api/keywords') {
      if (!isGet) return sendJson(res, 405, { error: 'method-not-allowed' });
      return sendJson(res, 200, keywords);
    }
    const dataMatch = /^\/api\/data\/([a-z]+)$/.exec(pathname);
    if (dataMatch) {
      if (!isGet) return sendJson(res, 405, { error: 'method-not-allowed' });
      if (!store.TABS.includes(dataMatch[1])) return sendJson(res, 404, { error: 'unknown-tab' });
      const dataset = store.readDataset(dataDir, dataMatch[1]);
      if (!dataset) return sendJson(res, 404, { error: 'no-data' });
      return sendJson(res, 200, dataset);
    }
    if (pathname === '/api/refresh' || pathname === '/api/shutdown') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method-not-allowed' });
      if (!trustedPost(req, port)) return sendJson(res, 403, { error: 'forbidden' });
      if (pathname === '/api/refresh') {
        const outcome = triggerRefresh();
        if (outcome === 'running') return sendJson(res, 409, { running: true });
        if (outcome === 'nokey') {
          return sendJson(res, 400, { error: 'config', message: 'NJT_SERVICE_KEY가 설정되지 않았습니다.' });
        }
        return sendJson(res, 202, { started: true });
      }
      sendJson(res, 200, { ok: true });
      shutdownSoon();
      return undefined;
    }
    return sendJson(res, 404, { error: 'not-found' });
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, '허용되지 않는 요청입니다.');
    let relative;
    try {
      relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).replace(/^\/+/, '');
    } catch {
      return sendText(res, 400, '잘못된 요청입니다.');
    }
    // 널 문자가 든 경로는 파일 시스템 호출을 깨뜨리므로 먼저 막습니다.
    if (relative.includes('\0')) return sendText(res, 400, '잘못된 요청입니다.');
    const file = path.resolve(publicDir, relative);
    if (!file.startsWith(publicDir + path.sep)) return sendText(res, 404, '없는 파일입니다.');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return sendText(res, 404, '없는 파일입니다.');
    }
    if (!stat.isFile()) return sendText(res, 404, '없는 파일입니다.');
    baseHeaders(res);
    res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.writeHead(200);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
    return undefined;
  }

  function handler(req, res) {
    const port = currentPort();
    baseHeaders(res);
    if (port === null || !hostAllowed(req.headers.host || '', port)) {
      return sendText(res, 421, '잘못된 요청입니다.');
    }
    let url;
    try {
      url = new URL(req.url || '/', `http://${HOST}:${port}`);
    } catch {
      return sendText(res, 400, '잘못된 요청입니다.');
    }
    if (url.pathname.startsWith('/api/')) return handleApi(req, res, url.pathname, port);
    return serveStatic(req, res, url.pathname);
  }

  state.server = await bindServer(handler, startPort);
  const port = state.server.address().port;
  const url = `http://${HOST}:${port}/`;
  log(`나라장터 모니터가 ${url} 에서 실행 중입니다.`);
  if (options.openBrowser !== false) openInBrowser(url);

  return {
    url,
    port,
    refresh: () => triggerRefresh(),
    close: closeServer,
    isRunning: () => state.running,
  };
}

async function main(argv) {
  loadEnvFile(path.join(ROOT, '.env'));
  const openBrowser = !argv.includes('--no-open') && process.env.NJT_NO_OPEN !== '1';
  let app = null;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (app) await app.close();
    process.exit(0);
  };

  try {
    app = await createServer({ openBrowser, onShutdown: stop });
  } catch (err) {
    console.error(err instanceof CollectError ? err.message : '프로그램을 시작하지 못했습니다. 설정을 확인하세요.');
    process.exitCode = 1;
    return;
  }

  console.log('종료: 이 창에서 Ctrl+C를 누르거나 화면의 종료 버튼을 누르세요.');
  const outcome = app.refresh();
  if (outcome === 'nokey') {
    console.log('인증키가 없어 자동 수집을 하지 않습니다. 저장된 자료를 보여줍니다.');
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createServer, findFreePort, openInBrowser };

if (require.main === module) {
  main(process.argv.slice(2)).catch(() => {
    console.error('프로그램을 시작하지 못했습니다.');
    process.exitCode = 1;
  });
}
