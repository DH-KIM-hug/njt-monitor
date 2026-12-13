# 갱신 요청 버튼 (Cloudflare 중계)

사이트(https://dh-kim-hug.github.io/njt-monitor/) 위쪽의 **갱신 요청** 버튼을 누르면, 누구나 자료 갱신을 요청할 수 있습니다. 버튼은 아래 설정을 마친 뒤에만 나타납니다.

## 어떻게 동작하나

1. 사이트의 버튼이 Cloudflare Workers에 올린 작은 중계 프로그램(`worker/refresh.mjs`, 이름 `njt-refresh`)에 요청합니다.
2. 중계가 GitHub에 이 저장소의 GitHub Pages 워크플로 실행 기록을 묻고, 아래 순서로 판단합니다.

| 상황 | 화면 안내 |
|---|---|
| 진행 중이거나 대기 중인 실행이 있음 | 지금 갱신이 진행 중입니다. 끝나면 이 화면에 자동으로 반영됩니다. |
| 오늘(한국시간) 버튼 실행이 4번 있음 | 오늘 버튼으로 요청할 수 있는 갱신(4회)을 모두 썼습니다. 정기 갱신은 그대로 진행되고, 내일 다시 요청할 수 있습니다. |
| 오늘 main 실행이 모두 10번 있음 | 오늘 갱신 횟수(10회)를 모두 썼습니다. 내일 다시 요청할 수 있습니다. |
| 30분 안에 시작한 main 실행이 있음 | N분 전에 갱신을 실행했습니다. M분 뒤에 다시 요청할 수 있습니다. |
| 그 밖 | 갱신을 요청했습니다. 수집과 배포에 10~15분쯤 걸리고, 끝나면 이 화면에 자동으로 반영됩니다. |
| 중계나 GitHub 오류 | 갱신을 요청하지 못했습니다. 잠시 뒤 다시 시도해 주세요. |

3. 실행을 요청하면 평소 갱신과 똑같이 수집하고 배포합니다. 사이트는 열려 있는 동안 5분마다 새 자료를 확인하므로, 배포가 끝나면 새로고침하지 않아도 바뀝니다.

### 횟수는 어떻게 세나

버튼이 요청한 실행은 GitHub 실행 기록에 **갱신 요청 버튼**이라는 제목으로 남습니다. 그래서 버튼 횟수와 정기 갱신 횟수를 따로 셉니다.

- **버튼:** 하루(한국시간) 4번까지입니다. 오늘 main 실행이 모두 10번이 되면 4번 전이라도 멈춥니다.
- **정기 갱신(Claude 예약 작업, 하루 4번):** 버튼 실행을 빼고 셉니다(상한 8번). 그래서 누가 버튼을 4번 다 써도 정기 갱신은 건너뛰지 않습니다. 다만 30분 안에 다른 실행이 있었으면 이미 새 자료이므로 그 회차는 건너뜁니다.
- **취소된 실행은 세지 않습니다.** 새 실행이 시작되면 진행 중이던 실행은 취소되는데, 대개 수집 전에 멈춥니다. 30분 간격 확인에는 취소된 실행도 넣습니다.
- **호출량:** 수집 한 번에 공공데이터 API를 약 240번 부릅니다. 보통 하루는 정기 4번과 버튼 최대 4번, 모두 8번이라 약 1,920번입니다. main 푸시나 수동 실행이 있으면 더 늘어납니다. 2026년 12월 1일에는 하루 11번 수집이 한도 오류 없이 끝났습니다.

### 안전장치

- GitHub 토큰은 Cloudflare의 비밀 값에만 있습니다. 사이트 파일, 화면, 응답, 기록에는 들어가지 않습니다. 사이트 빌드는 GitHub 토큰 모양(`github_pat_`나 `ghp_` 뒤에 긴 영문과 숫자)이 배포 파일에 있으면 멈춥니다. 배포 스크립트도 토큰을 명령줄 인자나 파일에 쓰지 않습니다.
- 중계는 이 사이트(`https://dh-kim-hug.github.io`)에서 온 요청만 받습니다. 다른 웹사이트가 방문자의 브라우저로 이 버튼을 대신 누르게 할 수는 없습니다.
- 주소를 아는 사람이 프로그램으로 직접 요청을 보낼 수는 있습니다. 그래도 버튼 실행은 하루 4번과 30분 간격을 넘지 못하고, 정기 갱신을 막지도 못합니다.
- 연달아 눌러도 GitHub에 매번 묻지 않도록, 중계가 판단을 20초 동안 기억하고 요청 직후 90초 동안은 다시 묻지 않습니다. 요청한 실행이 GitHub 목록에 늦게 나타나도 요청한 시각의 실행으로 세고, GitHub가 답하지 않은 요청(서버 오류나 연결 끊김)도 요청한 것으로 셉니다. 화면의 버튼도 누른 뒤 30초 동안 쉽니다.
- 남는 위험: Cloudflare는 요청을 여러 서버에서 나눠 처리하므로, 서로 다른 서버에 몇 초 안에 동시에 들어온 요청은 실행을 두 번 만들 수 있습니다. 이때 먼저 만든 실행은 다음 실행이 시작되면서 취소되어 대개 수집 전에 멈추고, 하루 횟수에도 들어가지 않습니다.

### 비용

Cloudflare Workers 무료 플랜으로 충분합니다. 무료 플랜은 하루 10만 요청, 요청 한 번에 CPU 10ms까지입니다. 버튼을 한 번 누르면 중계 요청 1~2번(브라우저의 사전 확인 포함)과 GitHub API 호출 1~2번이 생깁니다. 무료 한도를 넘으면 그날 남은 요청이 거절될 뿐이고, 유료 플랜으로 바꾸지 않는 한 요금은 나가지 않습니다.

## 처음 설정 (저장소 관리자, 한 번만)

준비물: Cloudflare 계정, 이 저장소의 관리자 권한. 토큰 값은 채팅이나 파일에 붙여 넣지 말고, 아래 4단계의 GitHub 시크릿 입력란에만 넣습니다.

### 1. Cloudflare API 토큰 만들기

1. https://dash.cloudflare.com 에 로그인합니다.
2. 오른쪽 위 사람 아이콘 → **My Profile** → **API Tokens** → **Create Token**을 누릅니다.
3. 맨 아래 **Custom token**의 **Get started**를 누릅니다.
4. 이름은 아무것이나 정합니다(예: `njt-monitor 중계 배포`).
5. **Permissions**에 한 줄만 둡니다: **Account** / **Workers Scripts** / **Edit**.
6. **Account Resources**: **Include** / 내 계정.
7. **Continue to summary** → **Create Token**. 토큰은 이 화면에서 한 번만 보이므로 바로 복사해 4단계에서 씁니다.

### 2. 계정 ID와 workers.dev 하위 도메인 확인

1. 대시보드 왼쪽 메뉴에서 **Workers & Pages**(화면에 따라 **Compute (Workers)**)를 엽니다.
2. 처음 쓰는 계정이면 workers.dev 하위 도메인을 만들라는 안내가 나옵니다. 안내대로 만듭니다. 이 이름은 중계 주소(`https://njt-refresh.<하위 도메인>.workers.dev`)에 들어가 **공개 사이트에 보입니다.** 이메일 아이디처럼 개인을 알 수 있는 이름은 피하세요. 이미 있는 이름도 같은 화면에서 바꿀 수 있습니다.
3. 같은 화면 오른쪽의 **Account ID**를 복사합니다. 브라우저 주소창의 `dash.cloudflare.com/` 뒤 32자리 값과 같습니다.

### 3. GitHub 토큰 만들기 (이 저장소의 실행 요청 권한만)

1. GitHub 오른쪽 위 프로필 → **Settings** → 왼쪽 맨 아래 **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. 이름은 아무것이나 정합니다(예: `njt-monitor 갱신 요청`). **Expiration**은 원하는 기간으로 정합니다. 만료되면 버튼이 "요청하지 못했습니다"를 보여 주니, 만료일을 달력에 적어 두세요.
3. **Repository access**: **Only select repositories** → `DH-KIM-hug/njt-monitor`.
4. **Permissions** → **Repository permissions** → **Actions**: **Read and write**. 다른 권한은 주지 않습니다(Metadata 읽기는 자동으로 붙습니다).
5. **Generate token**을 누르고 복사합니다.

### 4. 저장소 시크릿 세 개 넣기

GitHub 저장소 → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**에서 하나씩 넣습니다. 값만 붙여 넣고 앞뒤에 공백이나 줄바꿈을 넣지 않습니다. 형식이 맞지 않으면 5단계 실행이 어느 시크릿인지 알려 줍니다.

| 이름 | 값 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 1단계의 Cloudflare 토큰 |
| `CLOUDFLARE_ACCOUNT_ID` | 2단계의 계정 ID (32자리 영문 소문자와 숫자) |
| `NJT_DISPATCH_TOKEN` | 3단계의 GitHub 토큰 |

### 5. 중계 올리기

1. 저장소 → **Actions** → **갱신 요청 중계 배포** → **Run workflow** → 브랜치 main → **Run workflow**.
2. 1~2분 뒤 실행이 초록색으로 끝나면, 실행 요약에 중계 주소가 나옵니다.
3. 다음 GitHub Pages 실행(정기 실행이나 수동 실행)부터 사이트에 **갱신 요청** 버튼이 나타납니다.

실패하면 실행 기록의 빨간 단계에 원인과 확인할 점이 나옵니다. 토큰 값은 기록에 나오지 않습니다.

## 운영

- **버튼이 나타나는 조건.** GitHub Pages 실행마다 중계가 응답하고 GitHub 토큰이 들어 있는지 확인합니다. 확인에 실패하면 그 배포에서는 버튼만 빼고 나머지는 그대로 배포합니다.
- **하루 횟수와 간격 바꾸기.** `worker/refresh.mjs`의 `DEFAULTS`(`BUTTON_DAILY_LIMIT` 버튼 하루 횟수, `DAILY_LIMIT` 전체 하루 횟수, `COOLDOWN_MINUTES` 간격)를 고쳐 main에 올리면 중계 배포가 자동으로 다시 실행됩니다. Cloudflare 대시보드에서 변수를 따로 넣으면 다음 배포 때 지워지므로 코드에서 바꿉니다. 정기 갱신의 상한(버튼을 뺀 8번)은 Claude 예약 작업의 지시문에 있습니다.
- **GitHub 토큰이 만료되거나 바꿀 때.** 3단계로 새 토큰을 만들어 `NJT_DISPATCH_TOKEN`을 바꾸고, 5단계(중계 올리기)를 다시 실행합니다.
- **버튼 끄기.** 바로 막으려면 Cloudflare 대시보드에서 `njt-refresh` Worker를 지우거나 GitHub 토큰을 폐기합니다. 다음 GitHub Pages 실행부터 버튼이 사라집니다. 다시 켜지지 않게 하려면 저장소 시크릿 `CLOUDFLARE_API_TOKEN`도 지웁니다.
- **기록 보기.** Cloudflare 대시보드 → Workers & Pages → `njt-refresh` → Logs에서 실시간 기록을 켜 두면, 버튼을 누를 때마다 "갱신 실행을 요청했습니다."나 "GitHub 실행 요청 실패 (HTTP 403)" 같은 한 줄 기록이 보입니다.
- **버튼 실행 찾기.** 저장소 → Actions → GitHub Pages 목록에서 제목이 **갱신 요청 버튼**인 실행이 버튼으로 생긴 것입니다.

## 중계 주소 (개발자용)

| 메서드와 경로 | 응답 |
|---|---|
| `GET /health` | `{ ok: true, configured: boolean }`. GitHub를 부르지 않습니다. `configured`는 GitHub 토큰이 들어 있는지입니다. |
| `OPTIONS /refresh` | 허용한 사이트면 204와 CORS 허용 헤더, 아니면 403 |
| `POST /refresh` | 허용한 사이트에서 `Content-Type: application/json`으로만 받습니다. 202 `{status:"requested"}`, 409 `{status:"busy"}`, 429 `{status:"recent", minutesAgo, retryAfterMinutes}`(`Retry-After` 헤더 포함), 429 `{status:"limit", scope:"button" 또는 "all", limit}`, 502 `{status:"error"}`, 503 `{status:"not-configured"}`, 403 `{status:"forbidden"}`, 415 `{status:"bad-request"}` |

- 중계는 실행을 `{"ref":"main","inputs":{"source":"button"}}`으로 요청하고, `pages.yml`의 `run-name`이 그 실행의 제목을 `갱신 요청 버튼`으로 붙입니다. 이 제목은 중계의 `BUTTON_RUN_TITLE`과 같아야 하며 `test/worker.test.js`가 확인합니다.
- 실행 목록은 한 번에 100개까지 읽습니다. 그보다 많으면 횟수를 다 셀 수 없으므로 요청하지 않고 `limit`(`scope:"all"`)로 답합니다.
- 중계 배포는 `.github/workflows/refresh-worker.yml`이 wrangler 없이 Cloudflare API로 합니다. 사이트 빌드는 `NJT_REFRESH_URL`(중계 출처)을 받아 `<html data-refresh-url>`에 넣고, CSP `connect-src`에 그 출처를 더합니다(`scripts/build-pages.js`).
