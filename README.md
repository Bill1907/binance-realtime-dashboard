# Binance 실시간 시장 운영 대시보드

Binance Spot의 `BTCUSDT`, `ETHUSDT` 1분 봉을 수집하고 운영 상태를 보여 주는 Bun/Next.js 기반 2프로세스 대시보드입니다. collector만 Binance에 연결하고 애플리케이션에서 유일하게 데이터를 기록합니다. Next.js는 Drizzle로 관리되는 동일한 SQLite 데이터베이스를 읽어 브라우저 대시보드, JSON API, SSE 스트림을 제공합니다.

## 아키텍처

```mermaid
flowchart LR
  B[Binance REST / WebSocket] --> C[독립 Bun collector]
  C -->|멱등적 캔들 기록| S[(SQLite /data/market.sqlite, WAL)]
  S -->|읽기 쿼리| W[Next.js web]
  W -->|대시보드, API, SSE| U[브라우저]
```

```text
Binance ──> collector ──> SQLite WAL <── Next web <── browser
                 writer       shared         API/SSE
```

collector가 상류 연결, 복구, 쓰기를 모두 소유하므로 collector가 실패하거나 재시작되어도 UI는 마지막으로 커밋된 데이터를 계속 표시할 수 있습니다. 한 대의 호스트에서 collector writer 하나와 Next.js reader들이 같은 파일을 공유하는 구조이므로 SQLite WAL을 선택했습니다. 별도 데이터베이스 서비스 없이도 쓰기 중 읽기가 가능하지만 SQLite는 네트워크 데이터베이스가 아니므로 이 설계는 의도적으로 단일 호스트·단일 writer에 한정됩니다.

SSE는 데이터베이스에 커밋된 데이터가 바뀌었다는 사실만 브라우저에 알립니다. 내구성 있는 메시지 브로커도, Binance로 직접 연결되는 통로도 아닙니다. 실시간 영속 저장의 기준은 두 종목의 1분 봉입니다. `5m`부터 `1h`까지와 운영 지표는 이 데이터를 기반으로 계산하고, 닫힌 `4h`·`1d`·`1w`는 Binance native history를 저장해 현재 형성 bucket의 1분 집계와 병합합니다.

## 로컬 실행

네이티브 실행에는 Bun 1.3.14가 필요합니다. 컨테이너 실행에는 Docker Desktop과 Compose v2가 필요하며, 실제 collector는 Binance 공개 API에 접근할 수 있어야 합니다.

개발 환경에서는 한 명령으로 기본 SQLite 데이터베이스를 생성·마이그레이션한 뒤 Next.js와 collector를 함께 실행합니다.

```bash
bun install --frozen-lockfile
bun run dev
```

명시적인 데이터베이스 경로를 사용하는 운영 형태의 로컬 실행 방법은 다음과 같습니다.

```bash
export DATABASE_PATH="$PWD/data/market.sqlite"
export SYMBOLS=BTCUSDT,ETHUSDT
export KLINE_INTERVAL=1m
bun run db:migrate
bun run start:web
# 같은 환경 변수를 사용해 다른 터미널에서 실행
bun run start:collector
```

`http://localhost:3000`으로 접속합니다. web 프로세스는 다음 API를 제공합니다.

- `GET /api/overview`: 대시보드 상태와 요약 지표
- `GET /api/candles?symbol=BTCUSDT&interval=5m&limit=200`: 종목별 캔들. 응답의 가장 오래된 `start`를 배타적 `before` 커서로 전달하면 이전 페이지를 조회합니다. 지원 인터벌은 `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1d`, `1w`입니다.
- `GET /api/events`: 최근 파이프라인 이벤트
- `GET /api/stream`: SSE 변경 알림
- `GET /api/health/live`: web 프로세스 생존 여부
- `GET /api/health/ready`: 마이그레이션된 데이터베이스 준비 여부

### 최초 실행 시 예상 동작

기본 `INITIAL_BACKFILL_HOURS=720`은 최근 30일의 1분 봉을 복구합니다. 첫 실행 직후 대시보드가 `BACKFILLING`을 표시하는 것은 정상이며, 이 상태에서도 web과 health API는 사용할 수 있습니다. collector는 진행률과 종목별 복구량을 기록하고 복구가 끝난 뒤에만 `LIVE`로 전환합니다. 빠른 기능 확인만 필요하다면 `INITIAL_BACKFILL_HOURS=24`로 시작할 수 있지만, 최종 운영 기본값은 720시간입니다.

## Docker Compose

```bash
cp .env.example .env
docker compose up --build -d
docker compose ps
curl --fail http://localhost:3000/api/health/live
docker compose logs -f web
docker compose logs -f collector
```

Compose는 `/data`에 마운트되는 `sqlite-data` named volume 하나를 생성합니다. `volume-init`은 해당 볼륨을 만들고 소유권을 설정한 뒤 종료하는 일회성 root 프로세스입니다. 이후 `migrate`가 설정된 비-root UID/GID로 한 번 실행됩니다. 장기 실행 프로세스는 `web`과 `collector`뿐이며, 두 서비스는 같은 이미지를 공유하고 `APP_UID:APP_GID`(기본 `1000:1000`)로 실행됩니다. 두 서비스는 중지되기 전까지 재시작되고 30초의 종료 유예 시간을 가집니다. web만 3000번 포트를 공개하며 collector는 포트를 공개하지 않습니다.

web과 collector는 모두 migration 완료를 기다립니다. 단, web은 collector 준비를 기다리지 않습니다. 따라서 수집이 복구 중이거나 stale 상태여도 UI는 마지막으로 커밋된 상태를 표시할 수 있습니다. web health check는 `/api/health/live`를 호출합니다. collector health check는 SQLite를 read-only로 열어 상태와 최근 heartbeat를 확인하므로 긴 백필 중에도 heartbeat가 진행되면 정상으로 판단하고, `ERROR`, `STOPPED`, 30초 이상 heartbeat 정지는 비정상으로 표시합니다.

일반 종료는 데이터베이스 볼륨을 보존합니다.

```bash
docker compose down
```

기존 볼륨에 migration을 다시 적용하려면 `docker compose run --rm migrate`를 실행합니다.

### collector 재시작 복구 시연

대시보드를 열어 둔 채 collector만 재시작합니다.

```bash
docker compose stop collector
curl --fail http://localhost:3000/api/health/live
docker compose start collector
docker compose logs -f collector
```

collector가 중단되어도 web은 마지막으로 커밋된 SQLite snapshot을 계속 읽습니다. collector가 재시작되면 durable state를 기준으로 누락 구간을 다시 확인한 다음 live 수집으로 복귀하며 web 재시작은 필요하지 않습니다.

### 확인된 Compose 동작

2026-08-17 로컬 Docker 환경에서 다음 시나리오를 직접 확인했습니다.

- 이미지 빌드와 migration 완료
- `/api/health/live`, `/api/health/ready` 성공
- 실제 Binance 백필 완료 후 `LIVE / HEALTHY` 전환
- collector 중단 중에도 web liveness 유지
- collector 재시작 후 durable state 기반 복구 및 `LIVE / HEALTHY` 복귀

기본 3000번 포트가 이미 사용 중인 환경에서는 `WEB_PORT=3001 docker compose up --build -d`처럼 공개 포트만 변경할 수 있습니다.

## 설정

로컬 설정은 `.env.example`을 복사해 사용합니다.

| 변수 | 기본값 | 의미 |
| --- | --- | --- |
| `DATABASE_PATH` | 로컬 `./data/market.sqlite`, Compose `/data/market.sqlite` | SQLite 파일 경로 |
| `BINANCE_REST_BASE_URL` | `https://api.binance.com` | 백필·복구용 REST endpoint |
| `BINANCE_WS_BASE_URL` | `wss://stream.binance.com:9443` | 실시간 kline WebSocket endpoint |
| `SYMBOLS` | `BTCUSDT,ETHUSDT` | 지원해야 하는 고정 종목 |
| `KLINE_INTERVAL` | `1m` | collector의 canonical 인터벌 |
| `INITIAL_BACKFILL_HOURS` | `720` | 최초 실행·복구 lookback, 1–720시간 |
| `APP_UID` / `APP_GID` | `1000` / `1000` | Compose 컨테이너와 파일 소유권 ID |

REST와 WebSocket base URL에는 테스트용 가짜 Binance 구현을 지정할 수 있습니다. 인증 정보는 사용하지 않습니다.

## 복구와 멱등성

실시간 캔들은 고정 `1m` 인터벌에서 `(symbol, open_time)`으로 식별됩니다. 캔들 API는 canonical 1분 봉을 UTC 경계에 맞춰 `5m`, `15m`, `30m`, `1h`로 집계합니다. collector는 시작 시 각 종목의 닫힌 Binance native candle을 `4h`, `1d`, 월요일 00:00 UTC 기준 `1w`별로 최대 1,000개 백필합니다. 실행 중 새 native bucket이 닫히면 마지막 저장 시각과 현재 닫힌 경계 사이의 모든 bucket을 추가로 복구하므로 프로세스를 재시작하지 않아도 상위 인터벌 history가 이어집니다. API는 이 native history와 실시간 1분 봉으로 집계한 현재 형성 중인 bucket을 병합합니다.

REST 백필, WebSocket 갱신, 버퍼 메시지, reconnect replay는 모두 동일한 검증·쓰기 경로를 사용합니다. 반복 메시지는 새 행을 만들지 않고 동일한 캔들을 갱신하며, 현재 형성 중인 캔들은 닫힐 때까지 합법적으로 변경될 수 있습니다.

1. collector는 시작 시 single-writer lease를 획득하고 설정된 구간의 REST 백필을 시작합니다.
2. 복구 중에도 WebSocket intake를 열고 candle key별로 메시지를 버퍼링합니다.
3. REST 결과를 transaction으로 기록한 다음, 버퍼 및 현재 WebSocket 캔들을 멱등 writer로 flush합니다.
4. socket 종료나 stale feed를 감지하면 제한된 backoff로 재연결하고 durable state를 기준으로 REST 복구를 다시 수행한 뒤 live 단계로 돌아갑니다.

복구 실패는 `BACKFILL_FAILED` pipeline event로 기록되며 lifecycle은 non-LIVE 상태를 유지한 채 제한된 backoff로 재시도합니다. 연속 연결 주기 실패가 10회이거나 최근 5분 안에 연결 주기가 10회 종료되면 60초 cooldown 동안 `DEGRADED`로 전환합니다. 성공적으로 `LIVE`에 진입하면 연속 실패 횟수는 초기화됩니다. live 메시지가 하나 들어왔다는 이유만으로 복구 완료로 표시하지 않습니다. 대시보드는 커밋된 상태만 읽으므로 커밋되지 않은 upstream event를 durable 데이터로 표시하지 않습니다.

## 차트 history와 화면 백필

차트 백필의 두 책임은 분리되어 있습니다.

1. **collector 백필은 history를 영속화합니다.** collector만 Binance client이자 SQLite writer입니다. 성공적으로 복구를 완료한 뒤 설정된 `INITIAL_BACKFILL_HOURS` 범위의 canonical 1분 구간을 보장하고 이미 수집된 오래된 행은 유지합니다. 기본값 720시간은 30일이며 빠른 확인용 24시간처럼 더 작은 값도 허용합니다. `4h`, `1d`, `1w`는 종목별 최대 1,000개의 닫힌 native candle을 초기 적재하고, 장시간 실행 중 새로 닫힌 bucket도 연속적으로 저장합니다. `INITIAL_BACKFILL_HOURS`를 늘리면 기존 oldest row를 영구 경계로 취급하지 않고 데이터베이스를 과거 방향으로 확장합니다.
2. **화면 백필은 영속 history를 차트에 페이지 단위로 적재합니다.** 브라우저는 Binance에 접속하지 않고 read-only candle API에 이미 커밋된 이전 페이지를 요청합니다.

브라우저나 Next.js route가 Binance를 직접 호출하면 두 번째 upstream client가 생겨 collector lease와 검증 경로를 우회합니다. 재시도도 durable하지 않고 새로고침 전후 결과가 달라질 수 있습니다. upstream 복구를 collector에만 두면 모든 차트 페이지가 운영 대시보드와 동일한 검증 snapshot에서 생성됩니다.

### 커서 페이지네이션

첫 요청은 최신 200개 캔들을 읽습니다. visible logical range가 왼쪽 끝의 30개 bar 이내로 접근하면 현재 렌더링된 가장 오래된 캔들을 배타적 커서로 사용해 이전 페이지를 요청합니다.

```http
GET /api/candles?symbol=BTCUSDT&interval=5m&limit=200
GET /api/candles?symbol=BTCUSDT&interval=5m&limit=200&before=2026-08-16T12:00:00.000Z
```

API는 `before`가 선택한 UTC 인터벌 경계에 정렬되어 있는지 먼저 검증합니다. `1m`부터 `1h`까지는 해당 1분 범위를 읽어 완전한 bucket만 집계합니다. `4h`, `1d`, `1w`는 저장된 native history와 live 1분 봉에서 집계한 현재 형성 bucket을 병합합니다. 커서는 배타적이므로 인접 페이지의 경계 캔들은 중복되지 않습니다.

클라이언트는 이전 페이지 요청을 한 번에 하나만 허용하고 종목이나 인터벌이 바뀌면 무효화된 요청을 abort합니다. 캔들을 `start` 기준으로 병합·정렬하며 최대 50,000개만 유지합니다. 짧은 페이지는 가장 오래된 durable candle에 도달했음을 뜻합니다. 이전 페이지 요청이 실패해도 이미 렌더링된 차트는 유지하고 history 오류만 표시합니다.

### 안정적인 차트 렌더링

오래된 데이터를 불러올 때 차트가 번쩍이거나 사용자가 보던 구간이 이동하면 안 됩니다. Lightweight Charts instance와 series는 한 번만 생성하고 갱신 시 기존 series에 `setData`를 호출합니다. 이전 페이지를 prepend하기 전에 visible logical range와 기존 첫 캔들을 기록하고, 삽입 후 새로 추가된 개수만큼 logical range를 이동해 포인터 아래 시장 구간을 유지합니다.

`fixLeftEdge`, `fixRightEdge`는 데이터 밖으로 끌 수 없게 합니다. 차트 너비와 적재된 캔들 수로 최소 bar spacing을 다시 계산하므로 zoom out 시 캔들이 중앙에 뭉치고 양쪽에 큰 빈 공간이 생기지 않습니다. resize 시에도 동일하게 재계산합니다.

### 선택형 차트 지표

차트 toolbar에서 EMA 20, EMA 50, Bollinger Bands(20기간, 모집단 표준편차 2), RSI 14, 서버 검증 15분 regime window를 독립적으로 켜고 끌 수 있습니다. EMA와 Bollinger는 가격 pane을 공유하고 RSI는 30·70 설명선이 있는 별도 0–100 pane을 사용합니다. 선택값은 browser local storage에 유지합니다.

지표는 선택된 캔들 인터벌의 close와 현재 적재된 모든 캔들을 warm-up 입력으로 사용합니다. warm-up이 부족한 위치에 값을 만들어 넣지 않고 숨깁니다. 따라서 이전 페이지를 추가하면 초기 표시 구간의 지표가 더 정확해질 수 있지만 데이터 소유권은 바뀌지 않으며 Binance에 직접 접속하지 않습니다.

이 기술 지표는 시각적 확인을 위한 선택형 과거 변환일 뿐 매매 신호, 추천, 예측, 주문 또는 영속 분석을 만들지 않습니다. market regime 분류는 서버만 수행합니다. 브라우저는 검증된 current/p95 근거를 비교 막대에 배치하고 정확히 완료된 UTC 15분 평가 구간을 표시할 뿐입니다.

짧은 인터벌은 성공적으로 완료된 `INITIAL_BACKFILL_HOURS` 범위의 1분 복구 구간을 가지며 collector 실행에 따라 계속 증가합니다. 기본 설정은 30일입니다. `4h`, `1d`, `1w`는 저장된 native Binance history를 페이지로 조회합니다. 이 경계는 시작 시간, SQLite 크기, API 작업량, 브라우저 메모리를 제한하면서 운영상 유용한 범위의 반복적인 왼쪽 스크롤을 허용하기 위한 선택입니다.

## 대시보드 지표와 선정 근거

overview는 최근 24시간의 닫힌 1분 봉을 사용하며, 예상되는 1,440개가 모두 존재할 때만 24시간 요약을 생성합니다.

| 지표 | 판단하려는 질문 | 계산·출처와 선정 근거 | 누락·stale의 의미 | 표시 방식 |
| --- | --- | --- | --- | --- |
| 시스템 상태 | 지금 시장 근거를 해석해도 되는가? | collector heartbeat, WebSocket 활동, 최근 닫힌 분의 완전성, collector phase, 복구·오류 상태를 `HEALTHY`, `STALE`, `BACKFILLING`, `RECONNECTING`, `DEGRADED`, `ERROR`, `UNKNOWN`으로 결합합니다. | 심각한 비정상 상태에서는 시장 해석을 중단합니다. stale·reconnecting 상태는 마지막 유효 근거임을 명시합니다. | 모든 market card 앞의 최상단 status banner |
| 최근 가격·변동 | 가장 최근 커밋 가격과 1분 방향은 무엇인가? | latest close와 `(latest close - previous close) / previous close × 100`을 사용합니다. | 이전 close가 없거나 0이면 변화율을 제공하지 않습니다. stale이면 현재 가격으로 해석할 수 없습니다. | API에서는 정확한 decimal, UI에서만 반올림 |
| 24시간 요약 | 완전한 최근 하루 동안 무엇이 일어났는가? | 1,440개 닫힌 1분 봉의 첫 open, 마지막 close, 최대 high, 최소 low, base·quote volume 합계입니다. | 닫힌 분 하나라도 누락되면 부분 집계로 오해하지 않도록 요약을 숨깁니다. | 정확한 decimal과 읽기용 UI 반올림 |
| 완전성·누락·freshness | 운영 snapshot이 완전하고 최신인가? | 1,440개 대비 닫힌 분 개수와 최근 커밋 캔들 이후 경과 시간입니다. | missing은 coverage 부족을, stale freshness는 실시간으로 해석할 수 없음을 뜻합니다. | 개수, 백분율, 경과 시간 |
| WebSocket·백필·이벤트 | 수집과 복구가 정상인가? | 연결 상태, 마지막 메시지, 재연결 횟수, 백필 진행·복구량, 구조화된 event history입니다. | reconnecting·disconnected·recovery 상태로 신뢰 저하 원인을 시장 움직임과 분리합니다. | 상태 텍스트와 timestamp |
| latency·throughput | 파이프라인이 유입 속도를 따라가는가? | 최근 닫힌 캔들 처리 latency, p50, p95와 분당 메시지 수입니다. | sample이 부족하면 percentile 해석을 숨깁니다. | 밀리초와 정수 rate |
| 15분 market regime | 현재 가격 범위와 USDT 거래 활동이 최근 완전 구간보다 이례적인가? | 각 완전한 15분 bucket에서 range=`(maximum high − minimum low) / first open × 100`, USDT activity=`quote_volume` 15개의 정확한 합입니다. 최근 7일 672개 후보에 nearest-rank p95를 적용하고 최소 600개 sample을 요구합니다. 동률은 초과가 아닙니다. 둘 다 미초과면 `NORMAL`, 하나만 초과하면 `WATCH`, 둘 다 초과하면 `ABNORMAL`입니다. | `INSUFFICIENT_DATA`는 판단을 내리지 않습니다. `LAST_VALID`는 보존된 서버 근거입니다. `SUSPENDED`는 health 회복 전까지 regime과 근거값·flag를 제거합니다. | status, current/p95 range·quote volume, sample 수, 평가 구간, 경고 |

range는 방향을 예측하는 척하지 않고 실제 관측된 가격 움직임을 측정하므로 선택했습니다. USDT quote volume은 BTC와 ETH의 활동을 같은 quote currency 단위로 비교할 수 있어 선택했습니다. `ABNORMAL`에 두 값의 p95 초과를 모두 요구해 한 번의 가격 또는 거래량 spike가 광범위한 시장 regime으로 과장될 가능성을 낮추고, 하나만 초과한 경우는 `WATCH`로 유지합니다.

market regime 계약은 15분 닫힌 window, 7일·672 window baseline, 최소 600 sample, nearest-rank p95, strict `>`로 결정적입니다. 분류와 정확한 decimal 근거는 서버 API가 소유합니다. UI는 값을 표시하고 label만 반올림하며 분류를 다시 계산하지 않습니다. 클라이언트 trust gate는 신뢰를 낮출 수만 있습니다. heartbeat 만료나 `DEGRADED`, `ERROR`, `UNKNOWN`은 해석을 중단하고, stale·reconnecting·disconnected cache는 `CURRENT`를 `LAST_VALID`로 낮추고 snapshot 시각을 표시합니다. 모든 지표는 운영 설명이며 투자 신호, 예측, 추천이 아닙니다.

read plane은 불변 candle projection과 health-neutral regime analysis를 위한 process-local 단일 entry cache를 유지합니다. cache identity는 canonical database path, 커밋된 change sequence와 commit timestamp입니다. 24시간 projection은 정확한 minute boundary를, regime analysis는 evaluation window를 추가 key로 사용합니다. 각 요청은 여전히 새로운 read transaction을 열고 health, freshness, backfill, events, latency, message rate, `sequence`, `asOf`를 다시 계산합니다. 전체 응답, health state, raw candle array, stale fallback은 cache하지 않습니다.

## 오류 처리와 운영

collector는 timestamp, component, event, 관련 error field를 포함한 구조화 JSON 로그를 기록합니다. 데이터베이스에도 pipeline event를 보관해 UI에 표시합니다. API route는 잘못된 입력, 데이터베이스 접근 불가, readiness 불가를 구조화 JSON error로 반환하며 데이터베이스 경로나 upstream credential을 노출하지 않습니다. liveness와 readiness를 분리해 web 프로세스가 살아 있지만 migration 또는 데이터베이스 준비가 실패한 상황을 구분합니다.

### 운영 확장 기준

현재 구조는 두 종목을 단일 호스트에서 안정적으로 운영하는 범위에 맞췄습니다. 요구량이 커질 때의 전환 기준은 다음과 같습니다.

- **보존 정책:** canonical 1분 봉은 현재 삭제하지 않고 누적합니다. 디스크 사용량과 조회 latency가 운영 한계를 넘으면 보존 기간·archive 기준을 먼저 정의한 뒤 partitioning 또는 시계열 저장소를 검토합니다.
- **공유 DB·다중 호스트:** web 또는 writer를 여러 호스트에 배치해야 할 때 collector 단일 소유권과 lease fencing을 유지하면서 관리형 PostgreSQL 등 공유 데이터베이스로 이동합니다.
- **브로커:** 내구성 있는 replay나 독립 consumer가 실제로 필요할 때만 도입합니다. 현재 SSE는 커밋 변경 알림이므로 broker 역할을 하지 않습니다.
- **알림:** 현재 장애는 구조화 로그, health API, dashboard event로 확인합니다. 무인 운영이 요구되면 `DEGRADED`, 장시간 `STALE`, 반복 backfill 실패를 외부 alert manager에 연결합니다.
- **Binance 제한:** 장기 장애나 rate limit은 외부 실패 요인입니다. bounded retry와 durable gap recovery를 유지하고, 종목 수가 늘면 API weight budget과 예상 recovery 시간을 운영 지표로 추가해야 합니다.
- **고가용성:** 현재 HA collector failover, multi-host SQLite, durable SSE replay, raw trade·order book warehouse는 제공하지 않습니다. 측정된 요구가 생기기 전까지 Kafka, Redis, TimescaleDB 등을 선제 도입하지 않습니다.

## 저장소 구성

| 경로 | 역할 |
| --- | --- |
| `src/collector.ts` | collector lifecycle과 종료 처리 |
| `src/collector-binance.ts` | Binance REST·WebSocket client |
| `src/collector-recovery.ts`, `src/collector-writer.ts`, `src/collector-state.ts` | 복구, 쓰기, 영속 collector state |
| `src/db/` | SQLite open, schema, migration runner |
| `drizzle/` | 생성된 Drizzle migration artifact |
| `src/shared/` | 공유 contract, decimal, 시간·집계·지표 계산 |
| `app/` | Next.js dashboard와 route handler |
| `tests/` | fake input을 사용한 unit·integration·dashboard contract test |
| `Dockerfile`, `compose.yaml` | 컨테이너 role과 로컬 배포 |

## 검증

```bash
bun install --frozen-lockfile
export DATABASE_PATH="$PWD/data/test.sqlite"
bun run db:migrate
bun run typecheck
bun run lint
bun test
bun run build
```

CI는 Bun 1.3.14와 frozen lockfile을 사용하고 임시 SQLite 데이터베이스를 migration한 뒤 typecheck, lint, test, build를 실행합니다. 테스트는 결정적인 fake input과 upstream을 사용하므로 실제 Binance 연결이 필요하지 않습니다.

2026-08-17 확인 결과는 다음과 같습니다.

- TypeScript와 ESLint 통과
- Bun test: 16개 파일, 95개 test, 1,140개 assertion 통과
- Next.js production build 통과
- loopback HTTP overview 부하 gate: 독립적으로 예약된 100개 요청에서 오류 0건, 총 5초 이내, p95 500ms 이하를 요구
- Docker Compose와 실제 Binance 수집·재시작 복구 smoke scenario 통과

테스트 중 출력되는 일부 readiness·singleton 오류 로그는 실패 응답 계약을 검증하는 negative test의 의도된 출력이며 test failure가 아닙니다. 실제 Binance 수집은 외부 네트워크와 Binance 상태에 의존하므로 결정적인 CI gate로 두지 않습니다.

현재 UI 자동 검증은 계산 unit test, API integration test, source-level dashboard contract test로 구성되어 있습니다. 실제 브라우저 smoke 확인은 수행했지만 Playwright 기반 E2E는 CI에 포함하지 않았습니다. 따라서 브라우저 interaction 회귀 방지는 향후 우선 보강 대상입니다.

## 빠른 평가 순서

1. `bun install --frozen-lockfile && bun run dev` 또는 Compose로 실행합니다.
2. `/api/health/live`와 `/api/health/ready`를 확인합니다.
3. `BACKFILLING` 진행률이 증가하고 완료 후 `LIVE / HEALTHY`가 되는지 확인합니다.
4. BTC·ETH, 인터벌, 선택형 indicator를 전환합니다.
5. 차트 왼쪽으로 이동해 SQLite에 커밋된 이전 page가 추가되는지 확인합니다.
6. collector만 중단해 web이 마지막 snapshot을 유지하는지 확인하고, 재시작 후 gap recovery와 `LIVE` 복귀를 확인합니다.

## 설계 결정 문서

구현의 핵심 선택과 근거는 주제별 문서로 분리했습니다.

- [백필 설계](docs/BACKFILL_DESIGN.md): 최초 실행, 재시작 gap 복구, REST/WebSocket 인계, 멱등성과 상위 인터벌 history
- [운영 지표 선정 근거](docs/METRICS_RATIONALE.md): 시스템 신뢰 지표, 24시간 완전성, 시장 regime과 선택형 기술 지표
- [SSE 선택 근거](docs/SSE_DESIGN.md): polling·WebSocket·broker 대신 committed-state invalidation으로 SSE를 사용한 이유
- [SQLite 선택 근거](docs/SQLITE_DECISION.md): single-writer, WAL, transaction, lease fencing과 확장 전환 조건
- [AI 활용 기록](docs/AI_USAGE.md): AI가 기여한 범위와 사람이 검증·통제한 방식

## 설계상 trade-off

이 구현은 단순하고 점검 가능한 단일 호스트 운영을 우선합니다. HA failover, 다중 호스트 데이터베이스 접근, durable SSE replay, 광범위한 market universe, raw-trade analytics, 범용 historical warehouse는 현재 범위가 아닙니다. 다중 writer나 공유 접근이 실제 요구가 되면 collector ownership boundary를 유지하면서 적합한 관리형 데이터베이스로 이동합니다. broker와 전문 시계열 저장소도 독립 consumer, replay, 보존·query volume이 필요성을 입증할 때 도입합니다.

AI가 생성한 설명은 검증 증거로 사용하지 않았으며, 위 문서의 사실은 코드·테스트·실행 결과를 기준으로 유지합니다.
