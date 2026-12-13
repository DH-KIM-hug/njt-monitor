// 나라장터 모니터 "갱신 요청" 중계 (Cloudflare Worker)
//
// 사이트의 "갱신 요청" 버튼이 이 Worker에 요청하면, Worker가 GitHub Actions의 Pages 워크플로 실행을 요청합니다.
// GitHub 토큰은 Cloudflare 비밀 값(GH_TOKEN)에만 있습니다. 응답과 기록에는 토큰도 GitHub 응답 본문도 넣지 않습니다.
//
// 공공데이터 인증키의 하루 호출 한도를 지키려고, 실행을 요청하기 전에 정기 실행과 같은 규칙으로 확인합니다.
//   1. 진행 중이거나 대기 중인 실행이 있으면 409 busy
//   2. 오늘(한국시간) main 실행이 하루 한도(DAILY_LIMIT) 이상이면 429 limit
//   3. 최근 COOLDOWN_MINUTES 분 안에 시작한 main 실행이 있으면 429 recent
//   4. 아니면 실행을 요청하고 202 requested
//
// 경로
//   GET  /health   설정 확인용. GitHub를 부르지 않습니다. { ok, configured }
//   POST /refresh  갱신 요청. 허용한 사이트(Origin)에서 JSON 요청으로만 받습니다.

export const DEFAULTS = Object.freeze({
  REPO: 'DH-KIM-hug/njt-monitor',
  WORKFLOW: 'pages.yml',
  REF: 'main',
  ALLOWED_ORIGINS: 'https://dh-kim-hug.github.io',
  DAILY_LIMIT: 8,
  COOLDOWN_MINUTES: 30,
});

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'njt-monitor-refresh-relay';
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const KST_OFFSET_MS = 9 * 60 * MINUTE_MS;
// 자정 직전에 시작해 아직 진행 중인 실행도 보려고, 자정과 6시간 전 가운데 이른 시각부터 목록을 읽습니다.
const LOOKBACK_MS = 6 * 60 * MINUTE_MS;
// 방금 실행을 요청했으면 GitHub 목록에 나타나기 전이라도 다시 요청하지 않습니다.
const GUARD_MS = 90 * 1000;
// 막힘(진행 중, 최근 실행, 하루 한도) 판단은 잠시 기억해서, 연달아 눌러도 GitHub를 매번 부르지 않습니다.
const VERDICT_TTL_MS = 20 * 1000;
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

const sharedState = { lastRequestedAt: 0, inFlight: false, cached: null };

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
    dailyLimit: positiveInt(env.DAILY_LIMIT, DEFAULTS.DAILY_LIMIT),
    cooldownMinutes: positiveInt(env.COOLDOWN_MINUTES, DEFAULTS.COOLDOWN_MINUTES),
  };
}

/** 한국시간 오늘 0시를 UTC 밀리초로 돌려줍니다. 공공데이터 호출 한도도 한국시간 0시에 다시 셉니다. */
export function kstDayStart(nowMs) {
  const local = nowMs + KST_OFFSET_MS;
  return local - (((local % DAY_MS) + DAY_MS) % DAY_MS) - KST_OFFSET_MS;
}

/** 실행 목록으로 지금 요청해도 되는지 정합니다. */
export function decide(runs, nowMs, cfg) {
  if (runs.some((run) => run && run.status !== 'completed')) return { status: 'busy' };
  const mainTimes = runs
    .filter((run) => run && run.head_branch === cfg.ref)
    .map((run) => Date.parse(run.created_at))
    .filter(Number.isFinite);
  const dayStart = kstDayStart(nowMs);
  if (mainTimes.filter((t) => t >= dayStart).length >= cfg.dailyLimit) {
    return { status: 'limit', limit: cfg.dailyLimit };
  }
  const latest = mainTimes.length ? Math.max(...mainTimes) : null;
  if (latest !== null && nowMs - latest < cfg.cooldownMinutes * MINUTE_MS) {
    return { status: 'recent', latestMs: latest };
  }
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

class GitHubError extends Error {
  constructor(step, httpStatus) {
    super(`GitHub ${step} 실패 (HTTP ${httpStatus})`);
    this.step = step;
    this.httpStatus = httpStatus;
  }
}

async function listRuns(cfg, token, nowMs, fetchImpl) {
  const since = new Date(Math.min(kstDayStart(nowMs), nowMs - LOOKBACK_MS)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const url = new URL(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/runs`);
  url.searchParams.set('created', `>=${since}`);
  url.searchParams.set('per_page', '100');
  url.searchParams.set('exclude_pull_requests', 'true');
  const res = await fetchImpl(url.toString(), { headers: githubHeaders(token) });
  if (!res.ok) throw new GitHubError('실행 목록 읽기', res.status);
  const body = await res.json();
  return Array.isArray(body && body.workflow_runs) ? body.workflow_runs : [];
}

async function dispatch(cfg, token, fetchImpl) {
  const res = await fetchImpl(`${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`, {
    method: 'POST',
    headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: cfg.ref }),
  });
  if (res.status !== 204 && res.status !== 200) throw new GitHubError('실행 요청', res.status);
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
  if (verdict.status === 'limit') return json(429, { status: 'limit', limit: verdict.limit }, cors);
  const minutesAgo = Math.max(0, Math.floor((nowMs - verdict.latestMs) / MINUTE_MS));
  const retryAfterMinutes = Math.max(1, Math.ceil((verdict.latestMs + cfg.cooldownMinutes * MINUTE_MS - nowMs) / MINUTE_MS));
  return json(429, { status: 'recent', minutesAgo, retryAfterMinutes }, { ...cors, 'Retry-After': String(retryAfterMinutes * 60) });
}

/**
 * 요청 하나를 처리합니다. 시험에서는 deps 로 fetch, 현재 시각, 상태 저장소를 바꿔 넣습니다.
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
  if (state.inFlight || nowMs - state.lastRequestedAt < GUARD_MS) return json(409, { status: 'busy' }, cors);
  if (state.cached && nowMs < state.cached.until) return verdictResponse(state.cached.verdict, nowMs, cfg, cors);

  state.inFlight = true;
  try {
    const verdict = decide(await listRuns(cfg, env.GH_TOKEN, nowMs, fetchImpl), nowMs, cfg);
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
    // 단계와 HTTP 상태만 남깁니다. 토큰과 GitHub 응답 본문은 기록하지 않습니다.
    log(err instanceof GitHubError ? err.message : 'GitHub 요청 중 연결 오류가 났습니다.');
    return json(502, { status: 'error' }, cors);
  } finally {
    state.inFlight = false;
  }
}

export default {
  async fetch(request, env) {
    return handle(request, env);
  },
};
