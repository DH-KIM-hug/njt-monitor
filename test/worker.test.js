'use strict';

// 갱신 요청 중계(worker/refresh.mjs)를 GitHub 응답을 흉내 내어 확인합니다. 실제 GitHub나 Cloudflare는 부르지 않습니다.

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

/** GitHub API 흉내. 실행 목록과 실행 요청 응답을 정하고, 받은 요청을 기록합니다. */
function fakeGitHub({ runs = [], totalCount, listStatus = 200, dispatchStatus = 204, listThrows = false, dispatchThrows = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body, signal: init.signal };
    calls.push(call);
    if (call.method === 'GET' && /\/actions\/workflows\/pages\.yml\/runs\?/.test(call.url)) {
      if (listThrows) throw new Error(`connect failed ${TOKEN}`);
      if (listStatus !== 200) return new Response('{"message":"Bad credentials"}', { status: listStatus });
      return new Response(JSON.stringify({ total_count: totalCount ?? runs.length, workflow_runs: runs }), { status: 200 });
    }
    if (call.method === 'POST' && call.url.endsWith('/actions/workflows/pages.yml/dispatches')) {
      if (dispatchThrows) throw new Error(`connect failed ${TOKEN}`);
      return new Response(dispatchStatus === 204 ? null : '{"message":"Resource not accessible"}', { status: dispatchStatus });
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

async function call(request, { env = { GH_TOKEN: TOKEN }, github = fakeGitHub(), now = NOW, state = {} } = {}) {
  const { handle } = await load();
  const logs = [];
  const fullState = Object.assign({ lastRequestedAt: 0, inFlightSince: 0, cached: null }, state);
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
    assert.equal(github.posts(), 0);
  }
  // 개발 브랜치 실행도 같은 동시 실행 묶음이라 진행 중이면 기다립니다.
  const dev = fakeGitHub({ runs: [run(2, NOW - 2 * MINUTE, { branch: 'dev', status: 'in_progress', conclusion: null })] });
  assert.equal((await call(refreshRequest(), { github: dev })).res.status, 409);
});

test('중계: 30분 안에 시작한 main 실행이 있으면 (취소된 실행도) 429 recent 와 남은 시간을 알려 준다', async () => {
  const github = fakeGitHub({ runs: [run(1, NOW - 10 * MINUTE)] });
  const out = await call(refreshRequest(), { github });
  assert.equal(out.res.status, 429);
  assert.deepEqual(out.body, { status: 'recent', minutesAgo: 10, retryAfterMinutes: 20 });
  assert.equal(out.res.headers.get('Retry-After'), '1200');
  assert.equal(out.res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(github.posts(), 0);

  const cancelled = await call(refreshRequest(), { github: fakeGitHub({ runs: [run(2, NOW - 3 * MINUTE, { conclusion: 'cancelled' })] }) });
  assert.deepEqual(cancelled.body, { status: 'recent', minutesAgo: 3, retryAfterMinutes: 27 });
});

test('중계: 오늘(한국시간) 버튼 실행이 4번이면 429 limit(button), 정기 실행은 버튼 횟수에 넣지 않는다', async () => {
  const buttons = [1, 2, 3, 4].map((h) => buttonRun(100 + h, kst(h)));
  const full = await call(refreshRequest(), { github: fakeGitHub({ runs: buttons }) });
  assert.equal(full.res.status, 429);
  assert.deepEqual(full.body, { status: 'limit', scope: 'button', limit: 4 });

  // 버튼 3번 + 정기 실행 4번 = 7번: 버튼 한도도 전체 한도도 남아 있습니다.
  const scheduled = [9, 10, 11, 12].map((h) => run(200 + h, kst(h) + 17 * MINUTE));
  const github = fakeGitHub({ runs: [...buttons.slice(0, 3), ...scheduled] });
  const allowed = await call(refreshRequest(), { github });
  assert.equal(allowed.res.status, 202);
  assert.deepEqual(allowed.body, { status: 'requested' });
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

test('중계: 하루 한도와 대기 시간은 Cloudflare 변수로 바꿀 수 있고, 이상한 값은 기본값을 쓴다', async () => {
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
  assert.equal(listUrl.origin + listUrl.pathname, 'https://api.github.com/repos/DH-KIM-hug/njt-monitor/actions/workflows/pages.yml/runs');
  // 한국시간 0시(UTC 전날 15시)와 6시간 전 가운데 이른 시각부터 읽습니다.
  assert.equal(listUrl.searchParams.get('created'), '>=2026-12-13T15:00:00Z');
  assert.equal(listUrl.searchParams.get('per_page'), '100');
  assert.equal(listUrl.searchParams.get('exclude_pull_requests'), 'true');

  assert.equal(dispatch.method, 'POST');
  assert.equal(dispatch.url, 'https://api.github.com/repos/DH-KIM-hug/njt-monitor/actions/workflows/pages.yml/dispatches');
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

  // 대기 시간이 지난 요청은 따로 세지 않습니다.
  const old = fakeGitHub();
  assert.equal((await call(refreshRequest(), { github: old, state: { lastRequestedAt: NOW - 40 * MINUTE } })).res.status, 202);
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
  // 거절(4xx)이면 실행이 생기지 않았으므로 막아 두지 않습니다. 바로 다시 누르면 GitHub에 다시 확인합니다.
  assert.equal(dispatchFail.state.lastRequestedAt, 0);
  const retry = await call(refreshRequest(), { github, state: dispatchFail.state, now: NOW + 5 * 1000 });
  assert.equal(retry.res.status, 502);
  assert.equal(github.calls.length, 4);

  const network = await call(refreshRequest(), { github: fakeGitHub({ listThrows: true }) });
  assert.equal(network.res.status, 502);
  assert.deepEqual(network.logs, ['GitHub 실행 목록 읽기 실패 (연결 오류)']);
  assert.equal(network.state.lastRequestedAt, 0, '목록을 못 읽었으면 실행은 생기지 않음');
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

    // 곧바로 다시 누르면 GitHub를 부르지 않고 busy
    const again = await call(refreshRequest(), { github, state: failed.state, now: NOW + 30 * 1000 });
    assert.equal(again.res.status, 409);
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
  const res = await worker.fetch(new Request('https://x.workers.dev/health'), { GH_TOKEN: TOKEN }, { waitUntil: (p) => waited.push(p) });
  assert.equal(res.status, 200);
  assert.equal(waited.length, 1);
  assert.equal(await waited[0], undefined);
  // ctx 가 없어도 동작합니다.
  assert.equal((await worker.fetch(new Request('https://x.workers.dev/health'), {})).status, 200);
});

test('중계: pages.yml 이 source=button 실행에 버튼 제목을 붙이도록 맞춰져 있다', async () => {
  const { BUTTON_RUN_TITLE, BUTTON_SOURCE } = await load();
  assert.equal(BUTTON_RUN_TITLE, BUTTON_TITLE);
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages.yml'), 'utf8');
  const runName = yml.match(/^run-name:\s*(.+)$/m);
  assert.ok(runName, 'pages.yml 에 run-name 이 있어야 함');
  assert.ok(runName[1].includes(`inputs.source == '${BUTTON_SOURCE}'`), 'run-name 이 source 입력을 봐야 함');
  assert.ok(runName[1].includes(`'${BUTTON_RUN_TITLE}'`), 'run-name 에 버튼 제목이 있어야 함');
  const dispatch = yml.slice(yml.indexOf('workflow_dispatch:'));
  assert.match(dispatch, /inputs:\s*\n\s+source:[\s\S]*?options:\s*\n(\s+-\s*\S+\s*\n)*?\s+-\s*button\s*\n/, 'source 입력에 button 선택지가 있어야 함');
});
