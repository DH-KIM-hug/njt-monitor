// 나라장터 모니터 "갱신 요청" 중계 (Cloudflare Worker)
//
// 사이트의 "갱신 요청" 버튼이 이 Worker에 요청하면, Worker가 GitHub Actions의 Pages 워크플로 실행을 요청합니다.
// GitHub 토큰은 Cloudflare 비밀 값(GH_TOKEN)에만 있습니다. 응답과 기록에는 토큰도 GitHub 응답 본문도 넣지 않습니다.
//
// 버튼이 요청한 실행은 워크플로 입력 source=button 으로 요청하고, pages.yml 의 run-name 이 제목을 "갱신 요청 버튼"으로 붙입니다.
// 그래서 버튼 횟수와 정기 실행 횟수를 따로 셀 수 있습니다. 정기 실행(Claude 예약 작업)은 버튼 실행을 빼고 셉니다.
//
// 실행을 요청하기 전에 GitHub 실행 기록(main 브랜치)으로 확인합니다. 취소된 실행은 하루 횟수에 넣지 않습니다.
//   1. 진행 중이거나 대기 중인 main 실행이 있으면 409 busy
//   2. 오늘(한국시간) 버튼 실행이 BUTTON_DAILY_LIMIT 이상이면 429 limit (scope: button)
//   3. 오늘 main 실행 전체가 DAILY_LIMIT 이상이면 429 limit (scope: all)
//   4. 최근 COOLDOWN_MINUTES 분 안에 시작한 main 실행이 있으면 (취소된 실행 포함) 429 recent
//   5. 아니면 실행을 요청하고 202 requested
// 판단과 GitHub 오류는 상황에 맞는 시간 동안 기억해서, 연달아 눌러도 GitHub를 매번 부르지 않습니다.
//
// 경로
//   GET  /health   설정 확인용. { ok, configured }. configured 는 GitHub 토큰이 있고 GitHub가 그 토큰을 거절하지 않았는지입니다.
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
// 실행을 요청한 직후에는 GitHub에 다시 묻지 않고 "진행 중"으로 답합니다. 요청한 실행이 목록에 나타나기까지 걸리는 시간도 덮습니다.
const GUARD_MS = 90 * 1000;
// 요청한 실행이 GitHub 목록에 늦게 나타날 수 있어, 요청 시각과 이만큼 가까운 버튼 실행이 없으면 요청한 시각에 있는 것으로 셉니다.
const LIST_MATCH_MS = 10 * MINUTE_MS;
// 판단을 기억하는 시간. 판단이 바뀔 수 있는 때에 맞춰 GitHub를 덜 부릅니다.
const BUSY_TTL_MS = 30 * 1000; // 진행 중: 곧 끝날 수 있습니다.
const RECENT_TTL_MAX_MS = 5 * MINUTE_MS; // 최근 실행: 다시 요청할 수 있을 때까지, 길어도 5분
const LIMIT_TTL_MAX_MS = 60 * MINUTE_MS; // 하루 한도: 한국시간 자정까지, 길어도 1시간
const ERROR_TTL_MS = MINUTE_MS; // GitHub 오류
const AUTH_ERROR_TTL_MS = 10 * MINUTE_MS; // 토큰 거절(401): 저절로 낫지 않습니다.
const RATE_LIMIT_TTL_MAX_MS = 60 * MINUTE_MS; // 호출 한도 초과: GitHub가 알려 준 시각까지, 길어도 1시간
const HEALTH_TTL_MS = 10 * MINUTE_MS; // /health 의 토큰 확인 결과
// GitHub 호출 하나의 제한 시간과, 처리 중 표시가 남아 있을 수 있는 가장 긴 시간
const FETCH_TIMEOUT_MS = 10 * 1000;
const IN_FLIGHT_MAX_MS = 30 * 1000;
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

// 같은 Worker 인스턴스 안에서만 유지되는 상태입니다. 인스턴스가 여럿이면 각자 따로 가집니다.
const sharedState = { lastRequestedAt: 0, inFlightSince: 0, cached: null, health: null };

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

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
  // GitHub 실행 기록의 head_branch 는 "main" 처럼 이름만 씁니다. "refs/heads/main" 으로 적어도 이름만 남깁니다.
  const ref = String(pick('REF')).replace(/^refs\/heads\//, '');
  if (!BRANCH_PATTERN.test(ref) || ref.startsWith('refs/') || ref.includes('..')) {
    throw new Error('REF 설정은 브랜치 이름(예: main)이어야 합니다.');
  }
  return {
    repo,
    workflow,
    ref,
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

/** 버튼이 요청한 실행인지: 수동 요청(workflow_dispatch)이면서 제목이 버튼 제목인 실행입니다. */
export function isButtonRun(run) {
  return Boolean(run) && run.event === 'workflow_dispatch' && run.display_title === BUTTON_RUN_TITLE;
}

/**
 * 실행 목록으로 지금 요청해도 되는지 정합니다. cfg.ref(main) 브랜치 실행만 봅니다.
 * 다른 브랜치 실행은 배포하지 않고 동시 실행 묶음도 따로라서 상관없습니다.
 * lastRequestedAt: 이 인스턴스가 마지막으로 실행을 요청한 시각(결과를 모르는 요청 포함). 목록에 아직 없으면 그 시각의 버튼 실행으로 셉니다.
 */
export function decide(runs, nowMs, cfg, lastRequestedAt = 0) {
  const main = runs.filter((run) => run && run.head_branch === cfg.ref);
  if (main.some((run) => run.status !== 'completed')) return { status: 'busy' };
  const cooldownMs = cfg.cooldownMinutes * MINUTE_MS;
  const known = main
    .map((run) => ({ at: Date.parse(run.created_at), button: isButtonRun(run), counted: run.conclusion !== 'cancelled' }))
    .filter((run) => Number.isFinite(run.at));
  // 목록에 없는 요청은 대기 시간 동안만 셉니다. 그 요청 때문에 한도에 걸렸다면 changesAt 에 판단이 바뀔 수 있습니다.
  let changesAt = null;
  if (lastRequestedAt && nowMs - lastRequestedAt < cooldownMs
    && !known.some((run) => run.button && Math.abs(run.at - lastRequestedAt) < LIST_MATCH_MS)) {
    known.push({ at: lastRequestedAt, button: true, counted: true });
    changesAt = lastRequestedAt + cooldownMs;
  }
  const limit = (scope, n) => (changesAt ? { status: 'limit', scope, limit: n, changesAt } : { status: 'limit', scope, limit: n });
  const today = known.filter((run) => run.counted && run.at >= kstDayStart(nowMs));
  if (today.filter((run) => run.button).length >= cfg.buttonDailyLimit) return limit('button', cfg.buttonDailyLimit);
  if (today.length >= cfg.dailyLimit) return limit('all', cfg.dailyLimit);
  const latest = known.length ? Math.max(...known.map((run) => run.at)) : null;
  if (latest !== null && nowMs - latest < cooldownMs) return { status: 'recent', latestMs: latest };
  return { status: 'ok' };
}

/** 막힘 판단을 얼마나 기억할지 정합니다. 판단이 바뀔 수 있는 때까지만 기억합니다. */
function verdictTtl(verdict, nowMs, cfg) {
  if (verdict.status === 'busy') return BUSY_TTL_MS;
  if (verdict.status === 'recent') {
    return clamp(verdict.latestMs + cfg.cooldownMinutes * MINUTE_MS - nowMs, 1000, RECENT_TTL_MAX_MS);
  }
  // 하루 한도: 한국시간 자정까지. 목록에 없는 요청을 세서 걸렸다면 그 요청을 더 세지 않게 되는 때까지. 길어도 1시간.
  const until = Math.min(kstDayStart(nowMs) + DAY_MS, verdict.changesAt || Infinity);
  return clamp(until - nowMs, 1000, LIMIT_TTL_MAX_MS);
}

/** 기록에 남길 짧은 이유 */
function describe(verdict, nowMs) {
  if (verdict.status === 'busy') return '진행 중인 실행이 있음';
  if (verdict.status === 'recent') return `최근 실행이 있음 (${Math.max(0, Math.floor((nowMs - verdict.latestMs) / MINUTE_MS))}분 전)`;
  if (verdict.status === 'limit') return verdict.scope === 'button' ? `오늘 버튼 실행 ${verdict.limit}번을 다 씀` : `오늘 main 실행 ${verdict.limit}번을 다 씀`;
  if (verdict.status === 'error') return 'GitHub 오류 뒤 잠시 쉬는 중';
  return verdict.status;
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

/** GitHub 호출 한도에 걸렸는지 (429, 또는 403 과 함께 한도 헤더가 옴) */
function rateLimited(res) {
  return res.status === 429
    || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after') !== null));
}

/**
 * 한도 헤더 없이 오는 2차 호출 한도 응답(403)은 본문의 message 로만 알아볼 수 있습니다 (/health 용).
 * 본문은 이 확인에만 쓰고 기록하거나 돌려주지 않습니다.
 */
async function mentionsRateLimit(res) {
  if (res.status !== 403) return false;
  try {
    return /rate limit|abuse/i.test(await res.text());
  } catch {
    return false;
  }
}

/** GitHub 오류 응답 뒤 다시 부르기까지 기다릴 시간 */
function retryDelay(res, nowMs) {
  if (res.status === 401) return AUTH_ERROR_TTL_MS;
  if (!rateLimited(res)) return ERROR_TTL_MS;
  const retryAfter = Number(res.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return clamp(retryAfter * 1000, ERROR_TTL_MS, RATE_LIMIT_TTL_MAX_MS);
  const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
  if (Number.isFinite(reset) && reset > 0) return clamp(reset - nowMs, ERROR_TTL_MS, RATE_LIMIT_TTL_MAX_MS);
  return ERROR_TTL_MS;
}

class GitHubError extends Error {
  /**
   * unknownOutcome: 실행 요청이 GitHub에 닿았는지 알 수 없음 (서버 오류, 연결 오류, 시간 초과)
   * retryMs: 다시 부르기까지 기다릴 시간
   */
  constructor(step, detail, { unknownOutcome = false, retryMs = ERROR_TTL_MS } = {}) {
    super(`GitHub ${step} 실패 (${detail})`);
    this.unknownOutcome = unknownOutcome;
    this.retryMs = retryMs;
  }
}

/** main 실행 목록을 한 쪽(최대 100개) 읽습니다. 목록이 더 있으면 complete=false 로 알려 줍니다. */
async function listRuns(cfg, token, nowMs, fetchImpl) {
  const since = new Date(Math.min(kstDayStart(nowMs), nowMs - LOOKBACK_MS)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const url = new URL(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/runs`);
  url.searchParams.set('branch', cfg.ref);
  url.searchParams.set('created', `>=${since}`);
  url.searchParams.set('per_page', '100');
  url.searchParams.set('exclude_pull_requests', 'true');
  let res;
  try {
    res = await fetchImpl(url.toString(), { headers: githubHeaders(token), signal: timeoutSignal(FETCH_TIMEOUT_MS) });
  } catch {
    throw new GitHubError('실행 목록 읽기', '연결 오류');
  }
  if (!res.ok) throw new GitHubError('실행 목록 읽기', `HTTP ${res.status}`, { retryMs: retryDelay(res, nowMs) });
  const body = await res.json();
  const runs = Array.isArray(body && body.workflow_runs) ? body.workflow_runs : [];
  const total = body && Number.isInteger(body.total_count) ? body.total_count : runs.length;
  return { runs, complete: total <= runs.length };
}

async function dispatch(cfg, token, nowMs, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`, {
      method: 'POST',
      headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: cfg.ref, inputs: { source: BUTTON_SOURCE } }),
      signal: timeoutSignal(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new GitHubError('실행 요청', '연결 오류', { unknownOutcome: true });
  }
  if (res.status !== 204 && res.status !== 200) {
    throw new GitHubError('실행 요청', `HTTP ${res.status}`, { unknownOutcome: res.status >= 500, retryMs: retryDelay(res, nowMs) });
  }
}

/**
 * GitHub가 중계의 토큰을 거절하지 않는지 확인합니다 (/health 용). 결과는 잠시 기억합니다.
 * 토큰이 없거나, GitHub가 거절하면(401, 404, 호출 한도가 아닌 403) false. 연결 오류, 서버 오류, 호출 한도처럼
 * 알 수 없을 때는 true 로 두어, 잠깐의 오류로 버튼을 숨기지 않습니다.
 * 공개 저장소는 이 읽기를 토큰 권한과 상관없이 허용하므로, 실행 요청 권한까지는 확인하지 못합니다 (그 권한은 중계를 올릴 때 확인합니다).
 */
async function tokenUsable(env, state, nowMs, fetchImpl) {
  if (!env.GH_TOKEN) return false;
  let cfg;
  try {
    cfg = config(env);
  } catch {
    return false;
  }
  if (state.health && nowMs < state.health.until) return state.health.ok;
  let ok = true;
  let ttl = ERROR_TTL_MS;
  try {
    const res = await fetchImpl(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}`, {
      headers: githubHeaders(env.GH_TOKEN),
      signal: timeoutSignal(FETCH_TIMEOUT_MS),
    });
    if (res.ok) {
      ttl = HEALTH_TTL_MS;
    } else if ([401, 403, 404].includes(res.status) && !rateLimited(res) && !(await mentionsRateLimit(res))) {
      ok = false;
      ttl = HEALTH_TTL_MS;
    }
  } catch {
    // 연결 오류나 시간 초과: 알 수 없으므로 켜 둡니다.
  }
  state.health = { until: nowMs + ttl, ok };
  return ok;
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
  if (verdict.status === 'error') return json(502, { status: 'error' }, cors);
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
    return json(200, { ok: true, configured: await tokenUsable(env, state, now(), fetchImpl) });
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
  if (state.inFlightSince && nowMs - state.inFlightSince < IN_FLIGHT_MAX_MS) {
    log('요청하지 않음: 바로 앞 요청을 처리하는 중');
    return json(409, { status: 'busy' }, cors);
  }
  if (state.cached && nowMs < state.cached.until) {
    log(`요청하지 않음: ${describe(state.cached.verdict, nowMs)}`);
    return verdictResponse(state.cached.verdict, nowMs, cfg, cors);
  }

  state.inFlightSince = nowMs;
  try {
    const listing = await listRuns(cfg, env.GH_TOKEN, nowMs, fetchImpl);
    // 목록이 한 쪽을 넘으면 오늘 횟수를 다 셀 수 없으므로 요청하지 않습니다.
    const verdict = listing.complete
      ? decide(listing.runs, nowMs, cfg, state.lastRequestedAt)
      : { status: 'limit', scope: 'all', limit: cfg.dailyLimit };
    if (verdict.status !== 'ok') {
      state.cached = { until: nowMs + verdictTtl(verdict, nowMs, cfg), verdict };
      log(`요청하지 않음: ${describe(verdict, nowMs)}`);
      return verdictResponse(verdict, nowMs, cfg, cors);
    }
    await dispatch(cfg, env.GH_TOKEN, nowMs, fetchImpl);
    state.lastRequestedAt = nowMs;
    // 요청한 실행이 목록에 나타나기 전에 다시 요청하지 않도록, 잠시 "진행 중"으로 답합니다.
    state.cached = { until: nowMs + GUARD_MS, verdict: { status: 'busy' } };
    log('갱신 실행을 요청했습니다.');
    return json(202, { status: 'requested' }, cors);
  } catch (err) {
    const known = err instanceof GitHubError;
    // 요청이 GitHub에 닿았는지 모르면 닿은 것으로 보고, 이 인스턴스는 대기 시간 동안 다시 요청하지 않습니다.
    if (known && err.unknownOutcome) state.lastRequestedAt = nowMs;
    // 오류도 기억해서, 오류가 이어지는 동안 GitHub를 연달아 부르지 않습니다. 호출 한도 초과면 GitHub가 알려 준 시각까지 쉽니다.
    const wait = Math.max(known ? err.retryMs : ERROR_TTL_MS, known && err.unknownOutcome ? GUARD_MS : 0);
    state.cached = { until: nowMs + wait, verdict: { status: 'error' } };
    // 단계와 HTTP 상태만 남깁니다. 토큰과 GitHub 응답 본문은 기록하지 않습니다.
    log(known ? err.message : 'GitHub 응답을 읽지 못했습니다.');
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
