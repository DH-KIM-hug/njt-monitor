// 나라장터 모니터 "갱신 요청" 중계 (Cloudflare Worker)
//
// 사이트의 "갱신 요청" 버튼이 이 Worker에 요청하면, Worker가 GitHub Actions의 Pages 워크플로 실행을 요청합니다.
// GitHub 토큰은 Cloudflare 비밀 값(GH_TOKEN)에만 있습니다. 응답과 기록에는 토큰도 GitHub 응답 본문도 넣지 않습니다.
//
// 버튼이 요청한 실행은 워크플로 입력 source=button 으로 요청하고, pages.yml 의 run-name 이 제목을 "갱신 요청 버튼"으로 붙입니다.
// 그래서 버튼 횟수와 정기 실행 횟수를 따로 셀 수 있습니다. 정기 실행(Claude 예약 작업)은 버튼 실행을 빼고 셉니다.
//
// 실행을 요청하기 전에 GitHub 실행 기록으로 확인합니다. 취소된 실행은 하루 횟수에 넣지 않습니다.
//   1. 진행 중이거나 대기 중인 실행이 있으면 (브랜치 상관없이) 409 busy
//   2. 오늘(한국시간) 버튼 실행이 BUTTON_DAILY_LIMIT 이상이면 429 limit (scope: button)
//   3. 오늘 main 실행 전체가 DAILY_LIMIT 이상이면 429 limit (scope: all)
//   4. 최근 COOLDOWN_MINUTES 분 안에 시작한 main 실행이 있으면 429 recent
//   5. 아니면 실행을 요청하고 202 requested
//
// 경로
//   GET  /health   설정 확인용. GitHub를 부르지 않습니다. { ok, configured }
//   POST /refresh  갱신 요청. 허용한 사이트(Origin)에서 JSON 요청으로만 받습니다.

export const BUTTON_RUN_TITLE = '갱신 요청 버튼';
export const BUTTON_SOURCE = 'button';

export const DEFAULTS = Object.freeze({
  REPO: 'DH-KIM-hug/njt-monitor',
  WORKFLOW: 'pages.yml',
  REF: 'main',
  ALLOWED_ORIGINS: 'https://dh-kim-hug.github.io',
  BUTTON_DAILY_LIMIT: 4,
  DAILY_LIMIT: 10,
  COOLDOWN_MINUTES: 30,
});

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'njt-monitor-refresh-relay';
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const KST_OFFSET_MS = 9 * 60 * MINUTE_MS;
// 자정 직전에 시작해 아직 진행 중인 실행도 보려고, 자정과 6시간 전 가운데 이른 시각부터 목록을 읽습니다.
const LOOKBACK_MS = 6 * 60 * MINUTE_MS;
// 방금 실행을 요청했으면 GitHub에 다시 묻지 않고 busy 로 답합니다.
const GUARD_MS = 90 * 1000;
// 요청한 실행이 GitHub 목록에 늦게 나타날 수 있어, 요청 시각과 이만큼 가까운 버튼 실행이 없으면 요청한 시각에 있는 것으로 셉니다.
const LIST_MATCH_MS = 10 * MINUTE_MS;
// 막힘(진행 중, 최근 실행, 하루 한도) 판단은 잠시 기억해서, 연달아 눌러도 GitHub를 매번 부르지 않습니다.
const VERDICT_TTL_MS = 20 * 1000;
// GitHub 호출 하나의 제한 시간과, 처리 중 표시가 남아 있을 수 있는 가장 긴 시간
const FETCH_TIMEOUT_MS = 10 * 1000;
const IN_FLIGHT_MAX_MS = 30 * 1000;
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

// 같은 Worker 인스턴스 안에서만 유지되는 상태입니다. 인스턴스가 여럿이면 각자 따로 가집니다.
const sharedState = { lastRequestedAt: 0, inFlightSince: 0, cached: null };

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** 환경 값(Cloudflare 변수)이 있으면 쓰고, 없으면 기본값을 씁니다. */
export function config(env = {}) {
  const pick = (name) => (typeof env[name] === 'string' && env[name].trim() !== '' ? env[name].trim() : DEFAULTS[name]);
  const repo = pick('REPO');
  const [owner, name, extra] = repo.split('/');
  if (!owner || !name || extra !== undefined || !NAME_PATTERN.test(owner) || !NAME_PATTERN.test(name)) {
    throw new Error('REPO 설정은 "소유자/저장소" 형식이어야 합니다.');
  }
  const workflow = pick('WORKFLOW');
  if (!NAME_PATTERN.test(workflow)) throw new Error('WORKFLOW 설정이 올바르지 않습니다.');
  return {
    repo,
    workflow,
    ref: pick('REF'),
    origins: String(pick('ALLOWED_ORIGINS')).split(',').map((s) => s.trim()).filter(Boolean),
    buttonDailyLimit: positiveInt(env.BUTTON_DAILY_LIMIT, DEFAULTS.BUTTON_DAILY_LIMIT),
    dailyLimit: positiveInt(env.DAILY_LIMIT, DEFAULTS.DAILY_LIMIT),
    cooldownMinutes: positiveInt(env.COOLDOWN_MINUTES, DEFAULTS.COOLDOWN_MINUTES),
  };
}

/** 한국시간 오늘 0시를 UTC 밀리초로 돌려줍니다. 공공데이터 호출 한도도 한국시간 0시에 다시 셉니다. */
export function kstDayStart(nowMs) {
  const local = nowMs + KST_OFFSET_MS;
  return local - (((local % DAY_MS) + DAY_MS) % DAY_MS) - KST_OFFSET_MS;
}

/**
 * 실행 목록으로 지금 요청해도 되는지 정합니다.
 * lastRequestedAt: 이 인스턴스가 마지막으로 실행을 요청한 시각(결과를 모르는 요청 포함). 목록에 아직 없으면 그 시각의 버튼 실행으로 셉니다.
 */
export function decide(runs, nowMs, cfg, lastRequestedAt = 0) {
  if (runs.some((run) => run && run.status !== 'completed')) return { status: 'busy' };
  const cooldownMs = cfg.cooldownMinutes * MINUTE_MS;
  const main = runs
    .filter((run) => run && run.head_branch === cfg.ref)
    .map((run) => ({
      at: Date.parse(run.created_at),
      button: run.display_title === BUTTON_RUN_TITLE,
      counted: run.conclusion !== 'cancelled',
    }))
    .filter((run) => Number.isFinite(run.at));
  if (lastRequestedAt && nowMs - lastRequestedAt < cooldownMs
    && !main.some((run) => run.button && Math.abs(run.at - lastRequestedAt) < LIST_MATCH_MS)) {
    main.push({ at: lastRequestedAt, button: true, counted: true });
  }
  const today = main.filter((run) => run.counted && run.at >= kstDayStart(nowMs));
  if (today.filter((run) => run.button).length >= cfg.buttonDailyLimit) {
    return { status: 'limit', scope: 'button', limit: cfg.buttonDailyLimit };
  }
  if (today.length >= cfg.dailyLimit) return { status: 'limit', scope: 'all', limit: cfg.dailyLimit };
  const latest = main.length ? Math.max(...main.map((run) => run.at)) : null;
  if (latest !== null && nowMs - latest < cooldownMs) return { status: 'recent', latestMs: latest };
  return { status: 'ok' };
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  };
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

class GitHubError extends Error {
  /** unknownOutcome: 실행 요청이 GitHub에 닿았는지 알 수 없음 (서버 오류, 연결 오류, 시간 초과) */
  constructor(step, detail, unknownOutcome = false) {
    super(`GitHub ${step} 실패 (${detail})`);
    this.unknownOutcome = unknownOutcome;
  }
}

/** 실행 목록을 한 쪽(최대 100개) 읽습니다. 목록이 더 있으면 complete=false 로 알려 줍니다. */
async function listRuns(cfg, token, nowMs, fetchImpl) {
  const since = new Date(Math.min(kstDayStart(nowMs), nowMs - LOOKBACK_MS)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const url = new URL(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/runs`);
  url.searchParams.set('created', `>=${since}`);
  url.searchParams.set('per_page', '100');
  url.searchParams.set('exclude_pull_requests', 'true');
  let res;
  try {
    res = await fetchImpl(url.toString(), { headers: githubHeaders(token), signal: timeoutSignal(FETCH_TIMEOUT_MS) });
  } catch {
    throw new GitHubError('실행 목록 읽기', '연결 오류');
  }
  if (!res.ok) throw new GitHubError('실행 목록 읽기', `HTTP ${res.status}`);
  const body = await res.json();
  const runs = Array.isArray(body && body.workflow_runs) ? body.workflow_runs : [];
  const total = body && Number.isInteger(body.total_count) ? body.total_count : runs.length;
  return { runs, complete: total <= runs.length };
}

async function dispatch(cfg, token, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`, {
      method: 'POST',
      headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: cfg.ref, inputs: { source: BUTTON_SOURCE } }),
      signal: timeoutSignal(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new GitHubError('실행 요청', '연결 오류', true);
  }
  if (res.status !== 204 && res.status !== 200) throw new GitHubError('실행 요청', `HTTP ${res.status}`, res.status >= 500);
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** 막힘 판단을 응답으로 바꿉니다. 최근 실행은 지금 시각으로 남은 시간을 다시 계산합니다. */
function verdictResponse(verdict, nowMs, cfg, cors) {
  if (verdict.status === 'busy') return json(409, { status: 'busy' }, cors);
  if (verdict.status === 'limit') return json(429, { status: 'limit', scope: verdict.scope, limit: verdict.limit }, cors);
  const minutesAgo = Math.max(0, Math.floor((nowMs - verdict.latestMs) / MINUTE_MS));
  const retryAfterMinutes = Math.max(1, Math.ceil((verdict.latestMs + cfg.cooldownMinutes * MINUTE_MS - nowMs) / MINUTE_MS));
  return json(429, { status: 'recent', minutesAgo, retryAfterMinutes }, { ...cors, 'Retry-After': String(retryAfterMinutes * 60) });
}

/**
 * 요청 하나를 처리합니다. 시험에서는 deps 로 fetch, 현재 시각, 상태 저장소, 기록 함수를 바꿔 넣습니다.
 * @param {Request} request
 * @param {Record<string, string>} env  GH_TOKEN(비밀 값)과 선택 설정
 * @param {{ fetch?: typeof fetch, now?: () => number, state?: object, log?: (line: string) => void }} deps
 */
export async function handle(request, env = {}, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const now = deps.now || Date.now;
  const state = deps.state || sharedState;
  const log = deps.log || ((line) => console.log(line));

  const url = new URL(request.url);
  if (url.pathname === '/health') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, { status: 'method-not-allowed' }, { Allow: 'GET' });
    return json(200, { ok: true, configured: Boolean(env.GH_TOKEN) });
  }
  if (url.pathname !== '/refresh') return json(404, { status: 'not-found' });

  let cfg;
  try {
    cfg = config(env);
  } catch (err) {
    log(`설정 오류: ${err.message}`);
    return json(500, { status: 'error' });
  }
  const origin = request.headers.get('Origin');
  const allowed = origin !== null && cfg.origins.includes(origin);
  const cors = allowed ? corsHeaders(origin) : {};

  if (request.method === 'OPTIONS') {
    return allowed ? new Response(null, { status: 204, headers: cors }) : json(403, { status: 'forbidden' });
  }
  if (request.method !== 'POST') return json(405, { status: 'method-not-allowed' }, { ...cors, Allow: 'POST, OPTIONS' });
  if (!allowed) return json(403, { status: 'forbidden' });
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!type.startsWith('application/json')) return json(415, { status: 'bad-request' }, cors);
  if (!env.GH_TOKEN) return json(503, { status: 'not-configured' }, cors);

  const nowMs = now();
  // 처리 중 표시는 IN_FLIGHT_MAX_MS 가 지나면 무시합니다. 처리가 중간에 끊겨 표시가 남아도 계속 막히지 않게 합니다.
  if (state.inFlightSince && nowMs - state.inFlightSince < IN_FLIGHT_MAX_MS) return json(409, { status: 'busy' }, cors);
  if (nowMs - state.lastRequestedAt < GUARD_MS) return json(409, { status: 'busy' }, cors);
  if (state.cached && nowMs < state.cached.until) return verdictResponse(state.cached.verdict, nowMs, cfg, cors);

  state.inFlightSince = nowMs;
  try {
    const listing = await listRuns(cfg, env.GH_TOKEN, nowMs, fetchImpl);
    // 목록이 한 쪽을 넘으면 오늘 횟수를 다 셀 수 없으므로 요청하지 않습니다.
    const verdict = listing.complete
      ? decide(listing.runs, nowMs, cfg, state.lastRequestedAt)
      : { status: 'limit', scope: 'all', limit: cfg.dailyLimit };
    if (verdict.status !== 'ok') {
      state.cached = { until: nowMs + VERDICT_TTL_MS, verdict };
      return verdictResponse(verdict, nowMs, cfg, cors);
    }
    state.cached = null;
    await dispatch(cfg, env.GH_TOKEN, fetchImpl);
    state.lastRequestedAt = nowMs;
    log('갱신 실행을 요청했습니다.');
    return json(202, { status: 'requested' }, cors);
  } catch (err) {
    // 요청이 GitHub에 닿았는지 모르면 닿은 것으로 보고, 이 인스턴스는 대기 시간 동안 다시 요청하지 않습니다.
    if (err instanceof GitHubError && err.unknownOutcome) state.lastRequestedAt = nowMs;
    // 단계와 HTTP 상태만 남깁니다. 토큰과 GitHub 응답 본문은 기록하지 않습니다.
    log(err instanceof GitHubError ? err.message : 'GitHub 응답을 읽지 못했습니다.');
    return json(502, { status: 'error' }, cors);
  } finally {
    state.inFlightSince = 0;
  }
}

export default {
  fetch(request, env, ctx) {
    const work = handle(request, env);
    // 요청한 사람이 연결을 끊어도 처리를 끝까지 마치게 합니다 (Cloudflare는 끊긴 요청의 작업을 취소합니다).
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work.then(() => undefined, () => undefined));
    return work;
  },
};
