'use strict';

// 갱신 요청 중계(worker/refresh.mjs)를 GitHub 응답을 흉내 내어 확인합니다. 실제 GitHub나 Cloudflare는 부르지 않습니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const WORKER = pathToFileURL(path.join(__dirname, '..', 'worker', 'refresh.mjs')).href;
const ORIGIN = 'https://dh-kim-hug.github.io';
const TOKEN = 'test-token-value-1234';
const MINUTE = 60 * 1000;
// 한국시간 2026년 12월 14일 15시 00분
const NOW = Date.parse('2026-12-14T06:00:00Z');

const load = () => import(WORKER);

function run(id, createdAt, { branch = 'main', status = 'completed', conclusion = 'success', event = 'workflow_dispatch' } = {}) {
  return { id, head_branch: branch, status, conclusion, event, created_at: new Date(createdAt).toISOString() };
}

/** GitHub API 흉내. 실행 목록과 실행 요청 응답을 정하고, 받은 요청을 기록합니다. */
function fakeGitHub({ runs = [], listStatus = 200, dispatchStatus = 204 } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body };
    calls.push(call);
    if (call.method === 'GET' && /\/actions\/workflows\/pages\.yml\/runs\?/.test(call.url)) {
      if (listStatus !== 200) return new Response('{"message":"Bad credentials"}', { status: listStatus });
      return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs }), { status: 200 });
    }
    if (call.method === 'POST' && call.url.endsWith('/actions/workflows/pages.yml/dispatches')) {
      return new Response(dispatchStatus === 204 ? null : '{"message":"Resource not accessible"}', { status: dispatchStatus });
    }
    return new Response('{}', { status: 404 });
  };
  return { fetch, calls };
}

function refreshRequest({ origin = ORIGIN, type = 'application/json', method = 'POST' } = {}) {
  const headers = {};
  if (origin !== null) headers.Origin = origin;
  if (type !== null) headers['Content-Type'] = type;
  return new Request('https://njt-refresh.example.workers.dev/refresh', {
    method,
    headers,
    body: method === 'POST' ? '{}' : undefined,
  });
}

async function call(request, { env = { GH_TOKEN: TOKEN }, github = fakeGitHub(), now = NOW, state = {} } = {}) {
  const { handle } = await load();
  const logs = [];
  const fullState = Object.assign({ lastRequestedAt: 0, inFlight: false, cached: null }, state);
  const res = await handle(request, env, { fetch: github.fetch, now: () => now, state: fullState, log: (line) => logs.push(line) });
  const text = await res.text();
  return { res, text, body: text ? JSON.parse(text) : null, logs, state: fullState, github };
}

test('중계: /health 는 GitHub를 부르지 않고 토큰 설정 여부만 알려 준다', async () => {
  const github = fakeGitHub();
  const without = await call(new Request('https://x.workers.dev/health'), { env: {}, github });
  assert.equal(without.res.status, 200);
  assert.deepEqual(without.body, { ok: true, configured: false });
  const withToken = await call(new Request('https://x.workers.dev/health'), { github });
  assert.deepEqual(withToken.body, { ok: true, configured: true });
  assert.equal(withToken.text.includes(TOKEN), false);
  assert.equal(github.calls.length, 0);
});

test('중계: 허용한 사이트의 사전 확인(OPTIONS)에만 CORS 허용을 돌려준다', async () => {
  const ok = await call(refreshRequest({ method: 'OPTIONS', type: null }));
  assert.equal(ok.res.status, 204);
  assert.equal(ok.res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(ok.res.headers.get('Access-Control-Allow-Methods'), /POST/);
  assert.match(ok.res.headers.get('Access-Control-Allow-Headers'), /Content-Type/);

  const other = await call(refreshRequest({ method: 'OPTIONS', type: null, origin: 'https://evil.example' }));
  assert.equal(other.res.status, 403);
  assert.equal(other.res.headers.get('Access-Control-Allow-Origin'), null);
});

test('중계: 다른 사이트, Origin 없음, JSON 아닌 요청, 토큰 없음은 GitHub를 부르지 않고 거절한다', async () => {
  const github = fakeGitHub();
  const evil = await call(refreshRequest({ origin: 'https://evil.example' }), { github });
  assert.equal(evil.res.status, 403);
  assert.equal(evil.res.headers.get('Access-Control-Allow-Origin'), null);

  const noOrigin = await call(refreshRequest({ origin: null }), { github });
  assert.equal(noOrigin.res.status, 403);

  const plain = await call(refreshRequest({ type: 'text/plain' }), { github });
  assert.equal(plain.res.status, 415);

  const noToken = await call(refreshRequest(), { env: {}, github });
  assert.equal(noToken.res.status, 503);
  assert.deepEqual(noToken.body, { status: 'not-configured' });

  assert.equal(github.calls.length, 0);
});

test('중계: 없는 경로는 404, /refresh 에 GET 은 405', async () => {
  assert.equal((await call(new Request('https://x.workers.dev/'))).res.status, 404);
  const get = await call(refreshRequest({ method: 'GET', type: null }));
  assert.equal(get.res.status, 405);
});

test('중계: 진행 중이거나 대기 중인 실행이 있으면 409 busy, 실행 요청은 하지 않는다', async () => {
  for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) {
    const github = fakeGitHub({ runs: [run(1, NOW - 5 * MINUTE, { status, conclusion: null })] });
    const out = await call(refreshRequest(), { github });
    assert.equal(out.res.status, 409, status);
    assert.deepEqual(out.body, { status: 'busy' });
    assert.equal(github.calls.filter((c) => c.method === 'POST').length, 0);
  }
  // 개발 브랜치 실행도 같은 동시 실행 묶음이라 진행 중이면 기다립니다.
  const dev = fakeGitHub({ runs: [run(2, NOW - 2 * MINUTE, { branch: 'dev', status: 'in_progress', conclusion: null })] });
  assert.equal((await call(refreshRequest(), { github: dev })).res.status, 409);
});

test('중계: 30분 안에 시작한 main 실행이 있으면 429 recent 와 남은 시간을 알려 준다', async () => {
  const github = fakeGitHub({ runs: [run(1, NOW - 10 * MINUTE)] });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 429);
  assert.deepEqual(out.body, { status: 'recent', minutesAgo: 10, retryAfterMinutes: 20 });
  assert.equal(out.res.headers.get('Retry-After'), '1200');
  assert.equal(out.res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(github.calls.filter((c) => c.method === 'POST').length, 0);
});

test('중계: 오늘(한국시간) main 실행이 8번이면 429 limit, 어제 실행과 개발 브랜치 실행은 세지 않는다', async () => {
  const dayStart = Date.parse('2026-12-13T15:00:00Z'); // 한국시간 12월 14일 0시
  const today = Array.from({ length: 8 }, (_, i) => run(100 + i, dayStart + (i + 1) * 30 * MINUTE));
  const full = await call(refreshRequest(), { github: fakeGitHub({ runs: today }) });
  assert.equal(full.res.status, 429);
  assert.deepEqual(full.body, { status: 'limit', limit: 8 });

  const yesterdayAndDev = [
    ...today.slice(0, 7),
    run(200, dayStart - MINUTE), // 한국시간 어제 23시 59분
    run(201, dayStart + 60 * MINUTE, { branch: 'dev' }),
  ];
  const github = fakeGitHub({ runs: yesterdayAndDev });
  const allowed = await call(refreshRequest(), { github });
  assert.equal(allowed.res.status, 202);
  assert.deepEqual(allowed.body, { status: 'requested' });
});

test('중계: 하루 한도와 대기 시간은 Cloudflare 변수로 바꿀 수 있다', async () => {
  const env = { GH_TOKEN: TOKEN, DAILY_LIMIT: '2', COOLDOWN_MINUTES: '5' };
  const runs = [run(1, NOW - 60 * MINUTE), run(2, NOW - 120 * MINUTE)];
  assert.deepEqual((await call(refreshRequest(), { env, github: fakeGitHub({ runs }) })).body, { status: 'limit', limit: 2 });
  const recent = await call(refreshRequest(), { env, github: fakeGitHub({ runs: [run(3, NOW - 3 * MINUTE)] }) });
  assert.deepEqual(recent.body, { status: 'recent', minutesAgo: 3, retryAfterMinutes: 2 });
});

test('중계: 조건을 통과하면 main 으로 실행을 요청하고 202 requested 를 돌려준다', async () => {
  const github = fakeGitHub({ runs: [run(1, NOW - 3 * 60 * MINUTE)] });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 202);
  assert.deepEqual(out.body, { status: 'requested' });
  assert.equal(out.res.headers.get('Access-Control-Allow-Origin'), ORIGIN);

  const [list, dispatch] = github.calls;
  const listUrl = new URL(list.url);
  assert.equal(listUrl.origin + listUrl.pathname, 'https://api.github.com/repos/DH-KIM-hug/njt-monitor/actions/workflows/pages.yml/runs');
  // 한국시간 0시(UTC 전날 15시)와 6시간 전 가운데 이른 시각부터 읽습니다.
  assert.equal(listUrl.searchParams.get('created'), '>=2026-12-13T15:00:00Z');
  assert.equal(listUrl.searchParams.get('per_page'), '100');

  assert.equal(dispatch.method, 'POST');
  assert.equal(dispatch.url, 'https://api.github.com/repos/DH-KIM-hug/njt-monitor/actions/workflows/pages.yml/dispatches');
  assert.deepEqual(JSON.parse(dispatch.body), { ref: 'main' });
  for (const c of github.calls) {
    assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(c.headers['User-Agent'], 'GitHub API는 User-Agent가 필요함');
    assert.equal(c.headers['X-GitHub-Api-Version'], '2022-11-28');
  }
  assert.equal(out.text.includes(TOKEN), false);
});

test('중계: 한국시간 새벽에는 6시간 전부터 읽어 자정 전에 시작한 실행도 본다', async () => {
  const early = Date.parse('2026-12-13T16:00:00Z'); // 한국시간 12월 14일 1시
  const github = fakeGitHub({ runs: [run(1, Date.parse('2026-12-13T14:50:00Z'), { status: 'in_progress', conclusion: null })] });
  const out = await call(refreshRequest(), { github, now: early });
  assert.equal(out.res.status, 409);
  assert.equal(new URL(github.calls[0].url).searchParams.get('created'), '>=2026-12-13T10:00:00Z');
});

test('중계: 방금 요청했으면 GitHub를 다시 부르지 않고 busy, 막힘 판단은 잠시 기억한다', async () => {
  const github = fakeGitHub();
  const first = await call(refreshRequest(), { github });
  assert.equal(first.res.status, 202);
  const second = await call(refreshRequest(), { github, state: first.state, now: NOW + 30 * 1000 });
  assert.equal(second.res.status, 409);
  assert.equal(github.calls.length, 2, '두 번째 요청은 GitHub를 부르지 않음');

  const recentGitHub = fakeGitHub({ runs: [run(1, NOW - 10 * MINUTE)] });
  const a = await call(refreshRequest(), { github: recentGitHub });
  const b = await call(refreshRequest(), { github: recentGitHub, state: a.state, now: NOW + 10 * 1000 });
  assert.equal(b.res.status, 429);
  assert.equal(b.body.status, 'recent');
  assert.equal(recentGitHub.calls.length, 1, '기억한 판단을 다시 씀');
  const c = await call(refreshRequest(), { github: recentGitHub, state: a.state, now: NOW + 60 * 1000 });
  assert.equal(c.body.status, 'recent');
  assert.equal(recentGitHub.calls.length, 2, '기억 시간이 지나면 다시 확인함');
});

test('중계: GitHub 오류는 502 error 로 알리고, 응답과 기록에 토큰과 GitHub 본문을 넣지 않는다', async () => {
  const listFail = await call(refreshRequest(), { github: fakeGitHub({ listStatus: 401 }) });
  assert.equal(listFail.res.status, 502);
  assert.deepEqual(listFail.body, { status: 'error' });
  assert.deepEqual(listFail.logs, ['GitHub 실행 목록 읽기 실패 (HTTP 401)']);

  const github = fakeGitHub({ dispatchStatus: 403 });
  const dispatchFail = await call(refreshRequest(), { github });
  assert.equal(dispatchFail.res.status, 502);
  assert.deepEqual(dispatchFail.logs, ['GitHub 실행 요청 실패 (HTTP 403)']);
  for (const out of [listFail, dispatchFail]) {
    const everything = out.text + out.logs.join('\n');
    assert.equal(everything.includes(TOKEN), false);
    assert.equal(everything.includes('Bad credentials'), false);
    assert.equal(everything.includes('Resource not accessible'), false);
  }
  // 실행 요청이 실패하면 막아 두지 않습니다. 바로 다시 누르면 GitHub에 다시 확인합니다.
  const retry = await call(refreshRequest(), { github, state: dispatchFail.state, now: NOW + 5 * 1000 });
  assert.equal(retry.res.status, 502);
  assert.equal(github.calls.length, 4);

  const network = await call(refreshRequest(), { github: { fetch: async () => { throw new Error(`connect failed ${TOKEN}`); }, calls: [] } });
  assert.equal(network.res.status, 502);
  assert.equal(network.logs.join('\n').includes(TOKEN), false);
});

test('중계: 한국시간 0시 계산', async () => {
  const { kstDayStart } = await load();
  assert.equal(new Date(kstDayStart(Date.parse('2026-12-14T00:30:00Z'))).toISOString(), '2026-12-13T15:00:00.000Z');
  assert.equal(new Date(kstDayStart(Date.parse('2026-12-13T15:00:00Z'))).toISOString(), '2026-12-13T15:00:00.000Z');
  assert.equal(new Date(kstDayStart(Date.parse('2026-12-13T14:59:59Z'))).toISOString(), '2026-12-12T15:00:00.000Z');
});

test('중계: 저장소 설정이 이상하면 GitHub를 부르지 않는다', async () => {
  const github = fakeGitHub();
  const out = await call(refreshRequest(), { env: { GH_TOKEN: TOKEN, REPO: 'a/b/../c' }, github });
  assert.equal(out.res.status, 500);
  assert.equal(github.calls.length, 0);
});
