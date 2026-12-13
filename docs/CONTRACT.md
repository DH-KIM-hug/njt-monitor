# 데이터 계약 (수집기 ↔ 화면 ↔ 정적 빌드)

이 문서는 세 부분이 공유하는 JSON 형식을 정의합니다. 수집기(`src/collect.js`)가 쓰고, 로컬 서버(`src/server.js`)와 GitHub Pages 빌드(`scripts/build-pages.js`)가 읽습니다. 화면(`public/`)은 이 형식만 믿고 그립니다.

## 파일 목록

| 파일 | 내용 | 생성 주체 |
|---|---|---|
| `bids.json` | 일반 입찰공고 탭 (`Dataset<BidItem>`) | 수집기 |
| `openbids.json` | 제한 없는 2억 미만 탭 (`Dataset<BidItem>`) | 수집기 |
| `prespecs.json` | 사전규격 탭 (`Dataset<PreSpecItem>`) | 수집기 |
| `orderplans.json` | 발주계획 탭 (`Dataset<OrderPlanItem>`) | 수집기 |
| `results.json` | 개찰결과 탭, 공고별 묶음 (`Dataset<ResultItem>`) | 수집기 |
| `status.json` | 탭별 수집 상태 (`StatusFile`) | 수집기 |
| `keywords.json` | 공용 키워드 (읽기 전용) `{ keywords: string[], excludeKeywords: string[] }` | 설정 파일 복사 |
| `version.json` | 버전과 빌드 시각 (`VersionInfo`) | 빌드 |

파일명은 `docs/SPEC.md` §13의 이름과 같습니다. 로컬 실행에서는 서버가 `/api/...`로 제공하고, 정적 빌드에서는 같은 이름이 `data/` 아래에 놓입니다.

## 공통 규칙

* 모든 날짜·시각 문자열은 **ISO 8601**입니다. 수집기는 API의 한국시간 문자열을 `+09:00` 오프셋을 붙여 해석한 뒤 UTC(`Z`)로 저장합니다. 화면은 `Asia/Seoul` 시간대로 표시합니다.
* 해석할 수 없는 날짜는 `null`입니다. 화면은 `null`을 "알 수 없음"으로 표시하고, 24시간 필터에서는 제외합니다.
* 금액은 숫자(원 단위)이고 해석할 수 없으면 `null`입니다.
* 문자열 필드는 API 값을 그대로 담습니다. 화면은 **모든 문자열을 텍스트로만 렌더링**하고 HTML로 해석하지 않습니다.
* URL 필드는 `http://` 또는 `https://`로 시작할 때만 값이 있고, 그 밖의 스킴(`javascript:` 등)은 `null`입니다.
* 사업자등록번호(`bizno`)는 하이픈을 제거한 숫자 문자열이며 숫자로 바꾸지 않습니다. 없으면 `null`입니다.
* 개인 연락처는 `contact: { name, tel } | null`로만 담습니다. **정적 빌드(GitHub Pages)에서는 `contact`와 `ceoName`을 제거합니다.**

## Dataset<T>

```ts
type Dataset<T> = {
  schemaVersion: 1;
  fetchedAt: string;        // 이번 성공 수집 시각 (ISO, UTC)
  startDate: string;        // 전체 조회 시작일 YYYYMMDD (한국시간)
  endDate: string;          // 전체 조회 종료일 YYYYMMDD (한국시간)
  totalScanned: number;     // 필터 전 건수. 개찰결과는 공고 수(그룹 수)
  filteredCount: number;    // items.length와 같아야 함
  keywordCount: number;     // 적용한 포함 키워드 수 (제한 없는 2억 미만 탭은 0)
  minBudget?: number;       // 일반 탭 150000000
  maxBudget?: number;       // 제한 없는 2억 미만 탭 200000000 (미만)
  rawRows?: number;         // 개찰결과 전용: 원시 투찰 행 수 (공고 수와 별도)
  items: T[];
};
```

## BidItem (bids.json, openbids.json)

```ts
type BidItem = {
  id: string;                 // `${bidNtceNo}-${bidNtceOrd}`
  bfSpecRgstNo?: string | null;   // 사전규격번호 (입찰공고 응답에 있을 때만). 사전규격과 짝짓기에 씀
  bidNtceNo: string;
  bidNtceOrd: string;         // 문자열 유지 (선행 0 보존)
  name: string;               // bidNtceNm
  ntceInstt: string | null;   // ntceInsttNm
  dmndInstt: string | null;   // dmndInsttNm
  budget: number | null;      // asignBdgtAmt, 없거나 0이면 presmptPrce
  postedAt: string | null;    // bidNtceDate
  deadlineAt: string | null;  // bidClseDate + bidClseTm
  openAt: string | null;      // opengDate
  contractMethod: string | null; // cntrctCnclsMthdNm
  awardMethod: string | null;    // bidwinrDcsnMthdNm
  status: string | null;         // bidNtceSttusNm
  industryLimit: boolean;     // indstrytyLmtYn === 'Y'
  regionLimit: boolean;       // rgnLmtYn === 'Y'
  industryName: string | null;   // bidprcPsblIndstrytyNm
  url: string | null;         // bidNtceUrl (http/https만)
  docUrls: string[];          // ntceDocFileUrl1..3 중 유효한 것
  contact: { name: string | null; tel: string | null } | null; // ntceInsttOfclNm/Tel (정적 빌드에서 제거)
};
```

## PreSpecItem (prespecs.json)

```ts
type PreSpecItem = {
  id: string;                 // bfSpecRgstNo
  name: string;               // prdctClsfcNoNm
  orderInstt: string | null;  // orderInsttNm
  demandInstt: string | null; // rlDminsttNm
  budget: number | null;      // asignBdgtAmt
  postedAt: string | null;    // rcptDt (등록일)
  deadlineAt: string | null;  // opninRgstClseDt (의견등록 마감)
  bizDiv: string | null;      // bsnsDivNm
  docUrl: string | null;      // specDocFileUrl1
  contact: { name: string | null; tel: string | null } | null; // ofclNm/ofclTelNo (정적 빌드에서 제거)
};
```

## OrderPlanItem (orderplans.json)

```ts
type OrderPlanItem = {
  id: string;                    // orderPlanUntyNo
  name: string;                  // bizNm → prdctClsfcNoNm → dtilPrdctClsfcNoNm 순서의 첫 값
  orderInstt: string | null;     // orderInsttNm
  totalMngInstt: string | null;  // totlmngInsttNm
  dept: string | null;           // deptNm
  budget: number | null;         // orderContrctAmt, 없거나 0이면 sumOrderAmt
  contractMethod: string | null;     // cntrctMthdNm
  procurementMethod: string | null;  // prcrmntMethd
  bizType: string | null;        // bsnsTyNm
  bizDiv: string | null;         // bsnsDivNm
  orderYm: string | null;        // 'YYYY-MM' (orderYear + orderMnth)
  postedAt: string | null;       // nticeDt
  changedAt: string | null;      // chgDt
  bidNoList: string | null;      // bidNtceNoList
  contact: { name: string | null; tel: string | null } | null; // ofclNm/telNo (정적 빌드에서 제거)
};
```

## ResultItem (results.json) — 한 행이 아니라 공고 한 건

```ts
type ResultItem = {
  id: string;                    // `${bidNtceNo}-${bidNtceOrd}`
  bidNtceNo: string;
  bidNtceOrd: string;
  name: string;                  // bidNtceNm
  ntceInstt: string | null;
  dmndInstt: string | null;
  budget: number | null;         // bssAmt → presmptPrce → rsrvtnPrce 중 처음 유효한 값
  openAt: string | null;         // opengDate + opengTm
  status: string | null;         // opengRsltDivNm (개찰 상태 표시용)
  lowerLimitRate: number | null; // sucsfLwstlmtRt
  winner: {
    corpName: string;
    bizno: string | null;
    amount: number | null;       // fnlSucsfAmt
    rate: number | null;         // fnlSucsfRt
    date: string | null;         // fnlSucsfDate
  } | null;                      // 낙찰 정보가 없으면 null
  bidders: Bidder[];             // 순위 오름차순. 순위가 없는 항목은 뒤쪽. 없는 순위를 1위로 보지 않음
  rawRows: number;               // 이 공고를 이루는 원시 행 수
};

type Bidder = {
  rank: number | null;           // opengRank (없으면 null)
  corpName: string | null;       // bidprcCorpNm
  bizno: string | null;          // bidprcCorpBizrno (숫자 문자열)
  ceoName: string | null;        // bidprcCorpCeoNm (정적 빌드에서 제거)
  amount: number | null;         // bidprcAmt
  rate: number | null;           // bidprcRt (투찰률)
  passed: string | null;         // sucsfYn (낙찰 여부)
  reason: string | null;         // dqlfctnRsn (탈락 사유 등)
  bidDate: string | null;        // bidprcDate
};
```

업체 이력은 `bizno`가 있을 때만 여러 공고를 묶습니다. `bizno`가 없으면 이름만으로 합치지 않고, 해당 공고 안에서만 보여줍니다.

## StatusFile (status.json)

```ts
type StatusFile = {
  schemaVersion: 1;
  updatedAt: string;             // ISO
  tabs: {
    bids: TabStatus; openbids: TabStatus; prespecs: TabStatus;
    orderplans: TabStatus; results: TabStatus;
  };
};

type TabStatus = {
  state: 'never' | 'running' | 'ok' | 'error';
  lastAttemptAt: string | null;  // ISO
  lastSuccessAt: string | null;  // ISO, 마지막 성공 수집 시각 (데이터 파일의 fetchedAt과 같음)
  startDate: string | null;      // 마지막 성공 수집의 조회 시작일 YYYYMMDD
  endDate: string | null;
  error: null | {
    category: 'auth' | 'quota' | 'request' | 'transient' | 'network' | 'timeout' | 'response' | 'config';
    code: string | null;         // API 결과 코드 또는 HTTP 상태 (인증키 값은 없음)
    message: string;             // 한국어 안내 (URL·인증키 없음)
    retryable: boolean;
    range: string | null;        // 실패한 조회 구간 (예: "20261125~20261125")
  };
};
```

실패한 탭은 이전 데이터 파일을 **그대로 둡니다.** 그래서 `status.error`가 있어도 `Dataset`은 마지막 성공분을 보여줄 수 있습니다. 화면은 두 정보를 구분해서 보여줍니다.

## VersionInfo (version.json, GET /api/meta)

```ts
type VersionInfo = {
  name: 'njt-monitor';
  version: string;               // package.json의 version
  builtAt: string;               // ISO. 정적 빌드 시각 또는 서버 시작 시각
  mode: 'desktop' | 'static';
};
```

## 로컬 서버 API (desktop 모드)

| 메서드·경로 | 응답 |
|---|---|
| `GET /` | 화면 (`public/index.html`, `data-mode="desktop"`) |
| `GET /api/meta` | `VersionInfo` + `keyConfigured: boolean` (키 값은 절대 반환하지 않음) |
| `GET /api/status` | `StatusFile` + `running: boolean` |
| `GET /api/data/:name` | `:name` ∈ `bids`, `openbids`, `prespecs`, `orderplans`, `results`. 파일이 없으면 404 `{ error: "no-data" }` |
| `GET /api/keywords` | `{ keywords, excludeKeywords }` (읽기 전용) |
| `POST /api/refresh` | 수집 시작. 이미 실행 중이면 409 `{ running: true }`, 시작되면 202 `{ started: true }` |
| `POST /api/shutdown` | 응답 후 서버 종료 |

서버는 `127.0.0.1`에서만 듣고, `Host` 헤더가 `127.0.0.1` 또는 `localhost`가 아니면 거부합니다.

## 정적 빌드 (GitHub Pages, static 모드)

`_site/` 구조는 다음과 같습니다.

```text
index.html          (<html data-mode="static">)
app.js
styles.css
data/bids.json
data/openbids.json
data/prespecs.json
data/orderplans.json
data/results.json
data/status.json
data/keywords.json
version.json
.nojekyll
```

static 모드의 화면은 `/api/...`를 호출하지 않고 `data/...` 상대 경로만 읽습니다. 새로고침 버튼은 숨깁니다.

빌드할 때 `NJT_REFRESH_URL`(갱신 요청 중계의 https 출처)이 있으면 `<html data-mode="static" data-refresh-url="…">`로 넣고, CSP `connect-src`에 그 출처를 더합니다. 화면은 이 값이 있을 때만 **갱신 요청** 버튼을 보여 주고 `POST {출처}/refresh`를 부릅니다. 중계의 응답 형식은 `docs/REFRESH-BUTTON.md`에 있습니다.
