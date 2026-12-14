'use strict';

// 갱신 요청 중계(worker/refresh.mjs)를 GitHub 응답을 흉내 내어 확인합니다. 실제 GitHub나 Cloudflare는 부르지 않습니다.
// 판단 규칙 시험은 횟수와 간격을 LIMITS 로 정해 두고 확인합니다. 그래서 DEFAULTS 의 숫자를 바꿔도 이 시험은 깨지지 않습니다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const WORKER = pathToFileURL(path.join(ROOT, 'worker', 'refresh.mjs')).href;
const ORIGIN = 'https://dh-kim-hug.github.io';
const TOKEN = 'test-token-value-1234';
const MINUTE = 60 * 1000;
const BUTTON_TITLE = '갱신 요청 버튼';
const LIMITS = { BUTTON_DAILY_LIMIT: '4', DAILY_LIMIT: '10', COOLDOWN_MINUTES: '30' };
const ENV = { GH_TOKEN: TOKEN, ...LIMITS };
const API = 'https://api.github.com/repos/DH-KIM-hug/njt-monitor/actions/workflows/pages.yml';
// 한국시간 2026년 12월 14일 15시 00분
const NOW = Date.parse('2026-12-14T06:00:00Z');
// 한국시간 12월 14일 0시
const DAY_START = Date.parse('2026-12-13T15:00:00Z');
// 한국시간 오늘 h시 정각
const kst = (h) => DAY_START + h * 60 * MINUTE;

const load = () => import(WORKER);

function run(id, createdAt, { branch = 'main', status = 'completed', conclusion = 'success', event = 'workflow_dispatch', title = 'GitHub Pages' } = {}) {
  return { id, head_branch: branch, status, conclusion, event, display_title: title, created_at: new Date(createdAt).toISOString() };
}
const buttonRun = (id, createdAt, options = {}) => run(id, createdAt, { ...options, title: BUTTON_TITLE });

/** GitHub API 흉내. 실행 목록, 실행 요청, 워크플로 조회 응답을 정하고, 받은 요청을 기록합니다. */
function fakeGitHub({
  runs = [], totalCount, listStatus = 200, listHeaders = {}, dispatchStatus = 204, dispatchHeaders = {},
  workflowStatus = 200, workflowHeaders = {}, workflowBody = null, listThrows = false, dispatchThrows = false, workflowThrows = false,
} = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body, signal: init.signal };
    calls.push(call);
    if (call.method === 'GET' && call.url.startsWith(`${API}/runs?`)) {
      if (listThrows) throw new Error(`connect failed ${TOKEN}`);
      if (listStatus !== 200) return new Response('{"message":"Bad credentials"}', { status: listStatus, headers: listHeaders });
      return new Response(JSON.stringify({ total_count: totalCount ?? runs.length, workflow_runs: runs }), { status: 200 });
    }
    if (call.method === 'POST' && call.url === `${API}/dispatches`) {
      if (dispatchThrows) throw new Error(`connect failed ${TOKEN}`);
      return new Response(dispatchStatus === 204 ? null : '{"message":"Resource not accessible"}', { status: dispatchStatus, headers: dispatchHeaders });
    }
    if (call.method === 'GET' && call.url === API) {
      if (workflowThrows) throw new Error(`connect failed ${TOKEN}`);
      const body = workflowBody ?? (workflowStatus === 200 ? '{"id":1,"state":"active"}' : '{"message":"Bad credentials"}');
      return new Response(body, { status: workflowStatus, headers: workflowHeaders });
    }
    return new Response('{}', { status: 404 });
  };
  return { fetch, calls, posts: () => calls.filter((c) => c.method === 'POST').length };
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
const healthRequest = () => new Request('https://njt-refresh.example.workers.dev/health');

async function call(request, { env = ENV, github = fakeGitHub(), now = NOW, state = {} } = {}) {
  const { handle } = await load();
  const logs = [];
  const fullState = Object.assign({ lastRequestedAt: 0, inFlightSince: 0, cached: null, health: null }, state);
  const res = await handle(request, env, { fetch: github.fetch, now: () => now, state: fullState, log: (line) => logs.push(line) });
  const text = await res.text();
  return { res, text, body: text ? JSON.parse(text) : null, logs, state: fullState, github };
}

test('중계: 기본 횟수와 간격은 양의 정수이고, 버튼 한도는 전체 한도보다 크지 않다', async () => {
  const { DEFAULTS } = await load();
  for (const key of ['BUTTON_DAILY_LIMIT', 'DAILY_LIMIT', 'COOLDOWN_MINUTES']) {
    assert.ok(Number.isInteger(DEFAULTS[key]) && DEFAULTS[key] > 0, key);
  }
  assert.ok(DEFAULTS.BUTTON_DAILY_LIMIT <= DEFAULTS.DAILY_LIMIT);
});

test('중계: /health 는 토큰이 있고 GitHub가 그 토큰을 거절하지 않을 때만 configured 를 켠다', async () => {
  const none = fakeGitHub();
  const without = await call(healthRequest(), { env: {}, github: none });
  assert.equal(without.res.status, 200);
  assert.deepEqual(without.body, { ok: true, configured: false });
  assert.equal(none.calls.length, 0, '토큰이 없으면 GitHub를 부르지 않음');

  const good = fakeGitHub();
  const ok = await call(healthRequest(), { github: good });
  assert.deepEqual(ok.body, { ok: true, configured: true });
  assert.equal(good.calls.length, 1);
  assert.equal(good.calls[0].url, API);
  assert.equal(good.calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(ok.text.includes(TOKEN), false);
  // 확인 결과는 10분 동안 기억합니다.
  await call(healthRequest(), { github: good, state: ok.state, now: NOW + 9 * MINUTE });
  assert.equal(good.calls.length, 1);
  await call(healthRequest(), { github: good, state: ok.state, now: NOW + 10 * MINUTE + 1000 });
  assert.equal(good.calls.length, 2);

  // 폐기했거나 만료된 토큰(401), 권한 없음(403), 저장소나 워크플로를 찾을 수 없음(404): 버튼을 끄고 10분 동안 기억합니다.
  for (const status of [401, 403, 404]) {
    const github = fakeGitHub({ workflowStatus: status });
    const out = await call(healthRequest(), { github });
    assert.deepEqual(out.body, { ok: true, configured: false }, String(status));
    const held = await call(healthRequest(), { github, state: out.state, now: NOW + 9 * MINUTE });
    assert.deepEqual(held.body, { ok: true, configured: false });
    assert.equal(github.calls.length, 1, `${status}: 10분 동안은 다시 묻지 않음`);
    await call(healthRequest(), { github, state: out.state, now: NOW + 10 * MINUTE + 1000 });
    assert.equal(github.calls.length, 2);
  }
  // 알 수 없을 때(서버 오류, 호출 한도, 연결 오류)는 잠깐의 문제로 버튼을 숨기지 않습니다. 1분 동안 기억하고 그 뒤 다시 확인합니다.
  // 2차 호출 한도는 한도 헤더 없이 403 과 본문의 message 로만 올 수 있습니다.
  const secondary = '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."}';
  for (const options of [
    { workflowStatus: 500 },
    { workflowStatus: 403, workflowHeaders: { 'x-ratelimit-remaining': '0' } },
    { workflowStatus: 403, workflowHeaders: { 'x-ratelimit-remaining': '4321' }, workflowBody: secondary },
    { workflowStatus: 429 },
    { workflowThrows: true },
  ]) {
    const github = fakeGitHub(options);
    const out = await call(healthRequest(), { github });
    assert.deepEqual(out.body, { ok: true, configured: true }, JSON.stringify(options));
    assert.equal(out.text.includes('secondary'), false, 'GitHub 응답 본문을 돌려주지 않음');
    await call(healthRequest(), { github, state: out.state, now: NOW + 59 * 1000 });
    assert.equal(github.calls.length, 1, `${JSON.stringify(options)}: 1분 동안은 다시 묻지 않음`);
    await call(healthRequest(), { github, state: out.state, now: NOW + MINUTE + 1000 });
    assert.equal(github.calls.length, 2);
  }
  // 저장소 설정이 이상하면 GitHub를 부르지 않고 끕니다.
  const bad = fakeGitHub();
  assert.deepEqual((await call(healthRequest(), { env: { GH_TOKEN: TOKEN, REPO: 'a/b/c' }, github: bad })).body, { ok: true, configured: false });
  assert.equal(bad.calls.length, 0);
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

test('중계: 진행 중이거나 대기 중인 main 실행이 있으면 409 busy, 개발 브랜치 실행은 상관없다', async () => {
  for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) {
    const github = fakeGitHub({ runs: [run(1, NOW - 5 * MINUTE, { status, conclusion: null })] });
    const out = await call(refreshRequest(), { github });
    assert.equal(out.res.status, 409, status);
    assert.deepEqual(out.body, { status: 'busy' });
    assert.deepEqual(out.logs, ['요청하지 않음: 진행 중인 실행이 있음']);
    assert.equal(github.posts(), 0);
  }
  // 개발 브랜치 실행은 배포하지 않고 동시 실행 묶음도 따로라서, 진행 중이어도 요청합니다.
  const dev = fakeGitHub({ runs: [run(2, NOW - 2 * MINUTE, { branch: 'dev', status: 'in_progress', conclusion: null })] });
  assert.equal((await call(refreshRequest(), { github: dev })).res.status, 202);
});

test('중계: 30분 안에 시작한 main 실행이 있으면 (취소된 실행도) 429 recent 와 남은 시간을 알려 준다', async () => {
  const github = fakeGitHub({ runs: [run(1, NOW - 10 * MINUTE)] });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 429);
  assert.deepEqual(out.body, { status: 'recent', minutesAgo: 10, retryAfterMinutes: 20 });
  assert.equal(out.res.headers.get('Retry-After'), '1200');
  assert.equal(out.res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.deepEqual(out.logs, ['요청하지 않음: 최근 실행이 있음 (10분 전)']);
  assert.equal(github.posts(), 0);

  const cancelled = await call(refreshRequest(), { github: fakeGitHub({ runs: [run(2, NOW - 3 * MINUTE, { conclusion: 'cancelled' })] }) });
  assert.deepEqual(cancelled.body, { status: 'recent', minutesAgo: 3, retryAfterMinutes: 27 });
});

test('중계: 오늘(한국시간) 버튼 실행이 4번이면 429 limit(button), 정기 실행은 버튼 횟수에 넣지 않는다', async () => {
  const buttons = [1, 2, 3, 4].map((h) => buttonRun(100 + h, kst(h)));
  const full = await call(refreshRequest(), { github: fakeGitHub({ runs: buttons }) });
  assert.equal(full.res.status, 429);
  assert.deepEqual(full.body, { status: 'limit', scope: 'button', limit: 4 });
  assert.deepEqual(full.logs, ['요청하지 않음: 오늘 버튼 실행 4번을 다 씀']);

  // 버튼 3번 + 정기 실행 4번 = 7번: 버튼 한도도 전체 한도도 남아 있습니다.
  const scheduled = [9, 10, 11, 12].map((h) => run(200 + h, kst(h) + 17 * MINUTE));
  const github = fakeGitHub({ runs: [...buttons.slice(0, 3), ...scheduled] });
  const allowed = await call(refreshRequest(), { github });
  assert.equal(allowed.res.status, 202);
  assert.deepEqual(allowed.body, { status: 'requested' });
});

test('중계: 버튼 실행은 수동 요청이면서 제목이 버튼 제목인 실행만이다 (같은 제목의 커밋 푸시는 아님)', async () => {
  const { isButtonRun } = await load();
  assert.equal(isButtonRun(buttonRun(1, kst(1))), true);
  assert.equal(isButtonRun(buttonRun(2, kst(1), { event: 'push' })), false);
  assert.equal(isButtonRun(run(3, kst(1))), false);
  assert.equal(isButtonRun(null), false);

  const runs = [...[1, 2, 3].map((h) => buttonRun(100 + h, kst(h))), buttonRun(104, kst(4), { event: 'push' })];
  assert.equal((await call(refreshRequest(), { github: fakeGitHub({ runs }) })).res.status, 202);
});

test('중계: 취소된 실행, 어제 실행, 개발 브랜치 실행은 하루 횟수에 넣지 않는다', async () => {
  const runs = [
    ...[1, 2, 3].map((h) => buttonRun(100 + h, kst(h))),
    buttonRun(104, kst(4), { conclusion: 'cancelled' }),
    buttonRun(105, DAY_START - MINUTE), // 한국시간 어제 23시 59분
    buttonRun(106, kst(5), { branch: 'dev' }),
  ];
  const github = fakeGitHub({ runs });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 202);
  assert.equal(github.posts(), 1);
});

test('중계: 오늘 main 실행이 모두 10번이면 버튼 횟수가 남아도 429 limit(all)', async () => {
  const others = Array.from({ length: 10 }, (_, i) => run(300 + i, kst(i + 1), { event: i % 2 ? 'push' : 'workflow_dispatch', title: `커밋 ${i}` }));
  const all = await call(refreshRequest(), { github: fakeGitHub({ runs: others }) });
  assert.equal(all.res.status, 429);
  assert.deepEqual(all.body, { status: 'limit', scope: 'all', limit: 10 });

  const mixed = [...[1, 2].map((h) => buttonRun(400 + h, kst(h))), ...others.slice(2)];
  assert.deepEqual((await call(refreshRequest(), { github: fakeGitHub({ runs: mixed }) })).body, { status: 'limit', scope: 'all', limit: 10 });
});

test('중계: 하루 한도와 대기 시간은 변수로 바꿀 수 있고, 이상한 값은 기본값을 쓴다', async () => {
  const env = { GH_TOKEN: TOKEN, BUTTON_DAILY_LIMIT: '1', DAILY_LIMIT: '2', COOLDOWN_MINUTES: '5' };
  const oneButton = [buttonRun(1, NOW - 60 * MINUTE)];
  assert.deepEqual((await call(refreshRequest(), { env, github: fakeGitHub({ runs: oneButton }) })).body, { status: 'limit', scope: 'button', limit: 1 });
  const twoRuns = [run(2, NOW - 60 * MINUTE), run(3, NOW - 120 * MINUTE)];
  assert.deepEqual((await call(refreshRequest(), { env, github: fakeGitHub({ runs: twoRuns }) })).body, { status: 'limit', scope: 'all', limit: 2 });
  const recent = await call(refreshRequest(), { env, github: fakeGitHub({ runs: [run(4, NOW - 3 * MINUTE)] }) });
  assert.deepEqual(recent.body, { status: 'recent', minutesAgo: 3, retryAfterMinutes: 2 });

  const { config, DEFAULTS } = await load();
  const odd = config({ BUTTON_DAILY_LIMIT: '0', DAILY_LIMIT: '-1', COOLDOWN_MINUTES: '1.5' });
  assert.equal(odd.buttonDailyLimit, DEFAULTS.BUTTON_DAILY_LIMIT);
  assert.equal(odd.dailyLimit, DEFAULTS.DAILY_LIMIT);
  assert.equal(odd.cooldownMinutes, DEFAULTS.COOLDOWN_MINUTES);
});

test('중계: 브랜치 설정은 "refs/heads/main" 으로 적어도 main 으로 맞추고, 이상한 값은 거절한다', async () => {
  const { config } = await load();
  assert.equal(config({ REF: 'refs/heads/main' }).ref, 'main');
  assert.equal(config({ REF: 'release/2026' }).ref, 'release/2026');
  for (const ref of ['refs/tags/v1', 'a..b', '/main', 'main/', 'ma in', 'main;rm']) {
    assert.throws(() => config({ REF: ref }), /REF/, ref);
  }
  // 정규화하지 않으면 head_branch 와 맞지 않아 모든 한도가 풀립니다. 정규화하면 한도가 그대로 걸립니다.
  const env = { ...ENV, REF: 'refs/heads/main' };
  const buttons = [1, 2, 3, 4].map((h) => buttonRun(100 + h, kst(h)));
  assert.deepEqual((await call(refreshRequest(), { env, github: fakeGitHub({ runs: buttons }) })).body, { status: 'limit', scope: 'button', limit: 4 });
  const github = fakeGitHub();
  await call(refreshRequest(), { env, github });
  assert.equal(JSON.parse(github.calls[1].body).ref, 'main');
  assert.equal(new URL(github.calls[0].url).searchParams.get('branch'), 'main');
});

test('중계: 조건을 통과하면 main 으로 source=button 실행을 요청하고 202 requested 를 돌려준다', async () => {
  const github = fakeGitHub({ runs: [run(1, NOW - 3 * 60 * MINUTE)] });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 202);
  assert.deepEqual(out.body, { status: 'requested' });
  assert.equal(out.res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.deepEqual(out.logs, ['갱신 실행을 요청했습니다.']);
  assert.equal(out.state.lastRequestedAt, NOW);
  assert.equal(out.state.inFlightSince, 0);

  const [list, dispatch] = github.calls;
  const listUrl = new URL(list.url);
  assert.equal(listUrl.origin + listUrl.pathname, `${API}/runs`);
  assert.equal(listUrl.searchParams.get('branch'), 'main');
  // 한국시간 0시(UTC 전날 15시)와 6시간 전 가운데 이른 시각부터 읽습니다.
  assert.equal(listUrl.searchParams.get('created'), '>=2026-12-13T15:00:00Z');
  assert.equal(listUrl.searchParams.get('per_page'), '100');
  assert.equal(listUrl.searchParams.get('exclude_pull_requests'), 'true');

  assert.equal(dispatch.method, 'POST');
  assert.equal(dispatch.url, `${API}/dispatches`);
  assert.deepEqual(JSON.parse(dispatch.body), { ref: 'main', inputs: { source: 'button' } });
  for (const c of github.calls) {
    assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(c.headers['User-Agent'], 'GitHub API는 User-Agent가 필요함');
    assert.equal(c.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.ok(c.signal instanceof AbortSignal, 'GitHub 호출에는 제한 시간이 있어야 함');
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

test('중계: 실행을 요청한 뒤 90초 동안은 GitHub를 부르지 않고 busy, 그 뒤 목록에 없으면 요청한 시각의 실행으로 센다', async () => {
  const github = fakeGitHub();
  const first = await call(refreshRequest(), { github });
  assert.equal(first.res.status, 202);
  const second = await call(refreshRequest(), { github, state: first.state, now: NOW + 30 * 1000 });
  assert.equal(second.res.status, 409);
  assert.deepEqual(second.logs, ['요청하지 않음: 진행 중인 실행이 있음']);
  assert.equal(github.calls.length, 2, '두 번째 요청은 GitHub를 부르지 않음');
  const edge = await call(refreshRequest(), { github, state: first.state, now: NOW + 89 * 1000 });
  assert.equal(edge.res.status, 409);
  assert.equal(github.calls.length, 2, '89초에도 GitHub를 부르지 않음');
  // 90초 뒤에도 목록에 실행이 없으면(늦게 나타남) 최근 실행으로 답하고 다시 요청하지 않습니다.
  const third = await call(refreshRequest(), { github, state: second.state, now: NOW + 91 * 1000 });
  assert.deepEqual(third.body, { status: 'recent', minutesAgo: 1, retryAfterMinutes: 29 });
  assert.equal(github.posts(), 1);
});

test('중계: 막힘 판단은 바뀔 수 있을 때까지만 기억한다 (진행 중 30초, 최근 실행은 길어도 5분, 하루 한도는 자정까지 길어도 1시간)', async () => {
  // 진행 중: 30초
  const busy = fakeGitHub({ runs: [run(1, NOW - 2 * MINUTE, { status: 'in_progress', conclusion: null })] });
  const b1 = await call(refreshRequest(), { github: busy });
  await call(refreshRequest(), { github: busy, state: b1.state, now: NOW + 29 * 1000 });
  assert.equal(busy.calls.length, 1);
  await call(refreshRequest(), { github: busy, state: b1.state, now: NOW + 31 * 1000 });
  assert.equal(busy.calls.length, 2);

  // 최근 실행(10분 전): 5분 동안 기억하고, 그동안 남은 시간은 지금 시각으로 다시 계산합니다.
  const recent = fakeGitHub({ runs: [run(2, NOW - 10 * MINUTE)] });
  const r1 = await call(refreshRequest(), { github: recent });
  const r2 = await call(refreshRequest(), { github: recent, state: r1.state, now: NOW + 4 * MINUTE });
  assert.deepEqual(r2.body, { status: 'recent', minutesAgo: 14, retryAfterMinutes: 16 });
  assert.equal(recent.calls.length, 1, '기억한 판단을 다시 씀');
  await call(refreshRequest(), { github: recent, state: r1.state, now: NOW + 5 * MINUTE + 1000 });
  assert.equal(recent.calls.length, 2, '5분이 지나면 다시 확인함');

  // 최근 실행(28분 전): 다시 요청할 수 있는 2분 뒤까지만 기억합니다.
  const nearly = fakeGitHub({ runs: [run(3, NOW - 28 * MINUTE)] });
  const n1 = await call(refreshRequest(), { github: nearly });
  assert.equal(n1.body.status, 'recent');
  const n2 = await call(refreshRequest(), { github: nearly, state: n1.state, now: NOW + 2 * MINUTE + 1000 });
  assert.equal(n2.res.status, 202);

  // 하루 한도: 1시간 기억
  const buttons = [1, 2, 3, 4].map((h) => buttonRun(100 + h, kst(h)));
  const limit = fakeGitHub({ runs: buttons });
  const l1 = await call(refreshRequest(), { github: limit });
  await call(refreshRequest(), { github: limit, state: l1.state, now: NOW + 59 * MINUTE });
  assert.equal(limit.calls.length, 1);
  await call(refreshRequest(), { github: limit, state: l1.state, now: NOW + 61 * MINUTE });
  assert.equal(limit.calls.length, 2);

  // 하루 한도: 한국시간 23시 50분이면 자정까지만 기억합니다.
  const late = kst(23) + 50 * MINUTE;
  const lateRuns = [1, 2, 3, 4].map((h) => buttonRun(100 + h, kst(h)));
  const midnight = fakeGitHub({ runs: lateRuns });
  const m1 = await call(refreshRequest(), { github: midnight, now: late });
  assert.equal(m1.body.status, 'limit');
  const m2 = await call(refreshRequest(), { github: midnight, state: m1.state, now: kst(24) + 1000 });
  assert.equal(midnight.calls.length > 1, true, '자정이 지나면 다시 확인함');
  assert.equal(m2.res.status, 202, '자정이 지나면 어제 실행은 세지 않음');
});

test('중계: 요청한 실행이 아직 목록에 없어도 요청한 시각의 버튼 실행으로 센다', async () => {
  // 5분 전에 요청했지만 GitHub 목록에는 아직 없음: 최근 실행으로 봅니다.
  const lagging = fakeGitHub();
  const out = await call(refreshRequest(), { github: lagging, state: { lastRequestedAt: NOW - 5 * MINUTE } });
  assert.deepEqual(out.body, { status: 'recent', minutesAgo: 5, retryAfterMinutes: 25 });
  assert.equal(lagging.posts(), 0);

  // 버튼 실행 3번 + 목록에 없는 요청 1번 = 4번: 버튼 한도에 닿습니다.
  const three = [1, 2, 3].map((h) => buttonRun(100 + h, kst(h)));
  const limited = await call(refreshRequest(), { github: fakeGitHub({ runs: three }), state: { lastRequestedAt: NOW - 5 * MINUTE } });
  assert.deepEqual(limited.body, { status: 'limit', scope: 'button', limit: 4 });

  // 목록에 그 요청의 실행이 나타나면 두 번 세지 않습니다 (버튼 3번이므로 한도가 아니라 최근 실행).
  const listed = [...three.slice(0, 2), buttonRun(103, NOW - 10 * MINUTE)];
  const matched = await call(refreshRequest(), { github: fakeGitHub({ runs: listed }), state: { lastRequestedAt: NOW - 10 * MINUTE - 20 * 1000 } });
  assert.deepEqual(matched.body, { status: 'recent', minutesAgo: 10, retryAfterMinutes: 20 });

  // 대기 시간이 지난 요청은 따로 세지 않습니다. 버튼 3번에 40분 전 요청까지 세면 4번이 되어 한도에 걸립니다.
  const old = fakeGitHub({ runs: three });
  assert.equal((await call(refreshRequest(), { github: old, state: { lastRequestedAt: NOW - 40 * MINUTE } })).res.status, 202);
});

test('중계: 목록에 없는 요청 때문에 걸린 하루 한도는, 그 요청을 더 세지 않게 되는 때(대기 시간 끝)까지만 기억한다', async () => {
  const three = [1, 2, 3].map((h) => buttonRun(100 + h, kst(h)));
  // 실행 요청이 서버 오류(502)로 끝났고, 실제로는 실행이 생기지 않았습니다. 결과를 모르므로 요청한 것으로 셉니다.
  const github = fakeGitHub({ runs: three, dispatchStatus: 502 });
  const failed = await call(refreshRequest(), { github });
  assert.equal(failed.res.status, 502);
  // 버튼 3번 + 목록에 없는 요청 1번 = 4번: 하루 한도
  const limited = await call(refreshRequest(), { github, state: failed.state, now: NOW + 2 * MINUTE });
  assert.deepEqual(limited.body, { status: 'limit', scope: 'button', limit: 4 });
  const calls = github.calls.length;
  // 그 요청의 대기 시간(30분)이 끝나기 전에는 기억한 판단으로 답합니다.
  const held = await call(refreshRequest(), { github, state: limited.state, now: NOW + 29 * MINUTE });
  assert.deepEqual(held.body, { status: 'limit', scope: 'button', limit: 4 });
  assert.equal(github.calls.length, calls);
  // 대기 시간이 끝나면 다시 확인하고, 목록에 없는 그 요청은 더 세지 않으므로 요청합니다 (자정이나 1시간까지 기다리지 않음).
  const later = fakeGitHub({ runs: three });
  const after = await call(refreshRequest(), { github: later, state: limited.state, now: NOW + 30 * MINUTE + 1000 });
  assert.equal(after.res.status, 202);
});

test('중계: GitHub 오류는 502 error 로 알리고, 응답과 기록에 토큰과 GitHub 본문을 넣지 않는다', async () => {
  const listFail = await call(refreshRequest(), { github: fakeGitHub({ listStatus: 401 }) });
  assert.equal(listFail.res.status, 502);
  assert.deepEqual(listFail.body, { status: 'error' });
  assert.deepEqual(listFail.logs, ['GitHub 실행 목록 읽기 실패 (HTTP 401)']);

  const dispatchFail = await call(refreshRequest(), { github: fakeGitHub({ dispatchStatus: 403 }) });
  assert.equal(dispatchFail.res.status, 502);
  assert.deepEqual(dispatchFail.logs, ['GitHub 실행 요청 실패 (HTTP 403)']);
  assert.equal(dispatchFail.state.lastRequestedAt, 0, '거절(4xx)이면 실행이 생기지 않았으므로 요청한 것으로 세지 않음');

  const network = await call(refreshRequest(), { github: fakeGitHub({ listThrows: true }) });
  assert.equal(network.res.status, 502);
  assert.deepEqual(network.logs, ['GitHub 실행 목록 읽기 실패 (연결 오류)']);
  assert.equal(network.state.lastRequestedAt, 0, '목록을 못 읽었으면 실행은 생기지 않음');

  for (const out of [listFail, dispatchFail, network]) {
    const everything = out.text + out.logs.join('\n');
    assert.equal(everything.includes(TOKEN), false);
    assert.equal(everything.includes('Bad credentials'), false);
    assert.equal(everything.includes('Resource not accessible'), false);
  }
});

test('중계: GitHub 오류도 기억해서 연달아 부르지 않는다 (보통 1분, 토큰 거절 10분, 호출 한도는 GitHub가 알려 준 시각까지)', async () => {
  // 실행 요청이 거절됨(예: 워크플로를 꺼 둠): 1분 동안은 GitHub를 다시 부르지 않습니다.
  const rejected = fakeGitHub({ dispatchStatus: 422 });
  const a = await call(refreshRequest(), { github: rejected });
  assert.equal(a.res.status, 502);
  const b = await call(refreshRequest(), { github: rejected, state: a.state, now: NOW + 59 * 1000 });
  assert.deepEqual(b.body, { status: 'error' });
  assert.deepEqual(b.logs, ['요청하지 않음: GitHub 오류 뒤 잠시 쉬는 중']);
  assert.equal(rejected.calls.length, 2);
  await call(refreshRequest(), { github: rejected, state: a.state, now: NOW + 61 * 1000 });
  assert.equal(rejected.calls.length, 4, '1분 뒤에는 다시 확인함');

  // 토큰 거절(401): 10분
  const revoked = fakeGitHub({ listStatus: 401 });
  const r = await call(refreshRequest(), { github: revoked });
  await call(refreshRequest(), { github: revoked, state: r.state, now: NOW + 9 * MINUTE });
  assert.equal(revoked.calls.length, 1);
  await call(refreshRequest(), { github: revoked, state: r.state, now: NOW + 10 * MINUTE + 1000 });
  assert.equal(revoked.calls.length, 2);

  // 호출 한도(403 + x-ratelimit-remaining: 0): x-ratelimit-reset 시각까지
  const reset = String(Math.floor(NOW / 1000) + 20 * 60);
  const primary = fakeGitHub({ listStatus: 403, listHeaders: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } });
  const p = await call(refreshRequest(), { github: primary });
  await call(refreshRequest(), { github: primary, state: p.state, now: NOW + 19 * MINUTE });
  assert.equal(primary.calls.length, 1);
  await call(refreshRequest(), { github: primary, state: p.state, now: NOW + 20 * MINUTE + 1000 });
  assert.equal(primary.calls.length, 2);

  // 429 + Retry-After 120초: 2분. 지나치게 긴 Retry-After 는 1시간으로 줄입니다.
  const secondary = fakeGitHub({ listStatus: 429, listHeaders: { 'retry-after': '120' } });
  const s = await call(refreshRequest(), { github: secondary });
  await call(refreshRequest(), { github: secondary, state: s.state, now: NOW + 119 * 1000 });
  assert.equal(secondary.calls.length, 1);
  await call(refreshRequest(), { github: secondary, state: s.state, now: NOW + 121 * 1000 });
  assert.equal(secondary.calls.length, 2);
  const huge = fakeGitHub({ dispatchStatus: 403, dispatchHeaders: { 'retry-after': '999999' } });
  const h = await call(refreshRequest(), { github: huge });
  await call(refreshRequest(), { github: huge, state: h.state, now: NOW + 59 * MINUTE });
  assert.equal(huge.calls.length, 2);
  await call(refreshRequest(), { github: huge, state: h.state, now: NOW + 60 * MINUTE + 1000 });
  assert.equal(huge.calls.length, 4);
});

test('중계: 실행 요청의 결과를 모르면(서버 오류, 연결 오류) 요청한 것으로 보고 막아 둔다', async () => {
  for (const [options, log] of [
    [{ dispatchStatus: 502 }, 'GitHub 실행 요청 실패 (HTTP 502)'],
    [{ dispatchThrows: true }, 'GitHub 실행 요청 실패 (연결 오류)'],
  ]) {
    const github = fakeGitHub(options);
    const failed = await call(refreshRequest(), { github });
    assert.equal(failed.res.status, 502);
    assert.deepEqual(failed.logs, [log]);
    assert.equal(failed.logs.join('\n').includes(TOKEN), false);
    assert.equal(failed.state.lastRequestedAt, NOW);
    assert.equal(failed.state.inFlightSince, 0);

    // 곧바로 다시 누르면 GitHub를 부르지 않고 같은 오류를 알립니다 (90초).
    const again = await call(refreshRequest(), { github, state: failed.state, now: NOW + 80 * 1000 });
    assert.equal(again.res.status, 502);
    assert.equal(github.calls.length, 2);

    // 몇 분 뒤에도 목록에 실행이 없으면 요청한 시각의 실행으로 보고 최근 실행으로 답합니다.
    const later = await call(refreshRequest(), { github: fakeGitHub(), state: failed.state, now: NOW + 3 * MINUTE });
    assert.deepEqual(later.body, { status: 'recent', minutesAgo: 3, retryAfterMinutes: 27 });
  }
});

test('중계: 처리 중 표시는 30초가 지나면 무시한다 (처리가 중간에 끊겨도 계속 막히지 않음)', async () => {
  const busyGitHub = fakeGitHub();
  const busy = await call(refreshRequest(), { github: busyGitHub, state: { inFlightSince: NOW - 10 * 1000 } });
  assert.equal(busy.res.status, 409);
  assert.deepEqual(busy.logs, ['요청하지 않음: 바로 앞 요청을 처리하는 중']);
  assert.equal(busyGitHub.calls.length, 0);

  const stale = fakeGitHub();
  const out = await call(refreshRequest(), { github: stale, state: { inFlightSince: NOW - 31 * 1000 } });
  assert.equal(out.res.status, 202);
  assert.equal(out.state.inFlightSince, 0);
});

test('중계: 실행 목록이 한 쪽(100개)을 넘으면 횟수를 다 셀 수 없어 요청하지 않는다', async () => {
  const github = fakeGitHub({ runs: [run(1, kst(1))], totalCount: 150 });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 429);
  assert.deepEqual(out.body, { status: 'limit', scope: 'all', limit: 10 });
  assert.equal(github.posts(), 0);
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

test('중계: 기본 진입점은 처리를 ctx.waitUntil 에 맡겨, 요청한 쪽이 연결을 끊어도 끝까지 마친다', async () => {
  const worker = (await load()).default;
  const waited = [];
  // GitHub를 부르지 않는 경로로 확인합니다.
  const res = await worker.fetch(new Request('https://x.workers.dev/nothing'), { GH_TOKEN: TOKEN }, { waitUntil: (p) => waited.push(p) });
  assert.equal(res.status, 404);
  assert.equal(waited.length, 1);
  assert.equal(await waited[0], undefined);
  // ctx 가 없어도 동작합니다.
  assert.equal((await worker.fetch(new Request('https://x.workers.dev/health'), {})).status, 200);
});

test('중계: pages.yml 이 source=button 실행에 버튼 제목을 붙이고, 브랜치마다 동시 실행을 따로 묶는다', async () => {
  const { BUTTON_RUN_TITLE, BUTTON_SOURCE } = await load();
  assert.equal(BUTTON_RUN_TITLE, BUTTON_TITLE);
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
  const runName = yml.match(/^run-name:\s*(.+)$/m);
  assert.ok(runName, 'pages.yml 에 run-name 이 있어야 함');
  assert.ok(runName[1].includes(`inputs.source == '${BUTTON_SOURCE}'`), 'run-name 이 source 입력을 봐야 함');
  assert.ok(runName[1].includes(`'${BUTTON_RUN_TITLE}'`), 'run-name 에 버튼 제목이 있어야 함');
  const dispatch = yml.slice(yml.indexOf('workflow_dispatch:'));
  assert.match(dispatch, /inputs:\s*\n\s+source:[\s\S]*?options:\s*\n(\s+-\s*\S+\s*\n)*?\s+-\s*button\s*\n/, 'source 입력에 button 선택지가 있어야 함');
  // 개발 브랜치 실행이 main 의 수집과 배포를 취소하지 않도록, 동시 실행 묶음에 브랜치를 넣어야 합니다.
  assert.match(yml, /^concurrency:\s*\n(\s*#.*\n)*\s+group:\s*pages-\$\{\{\s*github\.ref\s*\}\}\s*$/m);
});
