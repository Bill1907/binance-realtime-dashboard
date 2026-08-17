# AI 활용 개발 기록

## 활용 범위

AI는 요구사항 정리, 아키텍처 검토, 경계가 명확한 구현 단위, 테스트 아이디어 생성, 최종 반대 관점 검토에 사용했습니다. 저장소 소유자가 범위와 설계 선택을 최종 결정했고 결과물의 검증, 공개, 라이선스, 제출 책임을 가집니다.

## 활용 방식

| 활동 | AI가 기여한 부분 | 사람과 엔지니어링 통제 |
| --- | --- | --- |
| 계획 | frontend-only feed, Bun API service, 최종 2프로세스 설계를 비교했습니다. | 과제 요구사항을 최우선 기준으로 삼아 Next.js는 read/API/SSE/UI를, 독립 Bun 프로세스는 Binance 연결과 write를 소유하도록 결정했습니다. |
| 아키텍처 검토 | 재시작 시 복구 권한, SQLite 동시성, decimal 정확성, 복구 overlap, SSE 등록 race를 반대 관점에서 검토했습니다. | 명시된 acceptance criteria에 연결되는 지적만 반영했습니다. 범위를 불필요하게 키우는 multi-interval cache와 공개 Bun API는 제거했습니다. |
| 구현 | schema, collector, Next.js, dashboard, 배포, test 영역을 서로 겹치지 않게 나누어 작업했습니다. | 파일 소유 경계를 정하고 공통 contract를 통합한 뒤 저장소 전체 검증을 수행했습니다. |
| 검증 | gap, 멱등성, lifecycle, API, failure, UI test 아이디어와 frozen source 검토를 지원했습니다. | AI의 설명을 증거로 취급하지 않았습니다. command 결과, database 확인, API 응답, Docker·browser artifact를 근거로 사용했습니다. |

## 검토를 통해 확정한 핵심 결정

- raw trade나 aggregate trade 대신 Binance **1분 kline**을 영속화했습니다. 이 단위는 복구, 완전성, 차트 요구사항을 직접 지원하면서 저장량을 줄입니다.
- SQLite row를 복구의 최종 기준으로 사용합니다. process memory와 WebSocket buffer는 handoff를 빠르게 할 뿐 완전성을 증명하지 않습니다.
- upstream 가격과 거래량을 decimal text로 보존합니다. 계산에는 `decimal.js`를 사용하고 binary floating point는 표시 단계에서만 제한적으로 사용합니다.
- single application writer, WAL, 짧은 read-only Next.js query, fenced collector lease를 사용합니다. 이 구조는 의도적으로 단일 호스트에 한정됩니다.
- SSE는 커밋된 상태의 invalidation 신호로 사용합니다. payload 없는 monotonic sequence와 canonical refetch로 broker나 일반화된 replay system 없이 일관성을 유지합니다.
- collector 장애가 Next.js web을 함께 중단시키지 않도록 마지막 커밋 데이터를 stale·degraded 상태로 명시해 표시합니다.

## 반영하지 않은 AI 제안

다음 제안은 현재 요구사항을 충족하는 데 필요하지 않거나 복잡도만 높인다고 판단해 반영하지 않았습니다.

- PostgreSQL 호환 계층, dual write, Redis, Kafka, microservice, 수평 확장 collector
- 공개 Bun HTTP API와 proxy-only Next.js
- 여섯 인터벌 visible-range demand scheduling, retention cache, strategy, PnL, backtesting
- 운영 판단과 무관한 장식성 dashboard 기능
- 생성된 코드나 설명 자체를 검증 증거로 간주하는 방식

## 검증 결과

2026-08-17 기준 다음 검증을 수행했습니다.

- Bun 1.3.14 typecheck와 ESLint
- 16개 파일의 95개 test와 1,140개 assertion
- Next.js production build
- Drizzle migration과 SQLite WAL·integrity 동작
- 결정적인 fake Binance 기반 실패·gap·재연결·멱등성 scenario
- API와 SSE integration test
- 100개 독립 overview HTTP 요청 부하 gate
- Docker Compose image build, migration, health endpoint
- 실제 Binance 백필 후 `LIVE / HEALTHY` 전환
- collector 중단 중 web liveness 유지와 재시작 복구
- 수동 browser smoke와 화면 artifact 확인

AI가 테스트 통과를 주장한 것을 검증으로 취급하지 않고 실제 명령 결과를 기준으로 기록했습니다. 실제 Binance 동작은 네트워크와 외부 서비스 상태에 의존하므로 결정적인 CI gate가 아니라 별도 smoke test로 구분합니다.

## 알려진 검증 범위

현재 UI 자동 검증은 indicator 계산 unit test, API integration test, source-level dashboard contract test를 포함합니다. 실제 browser smoke는 수행했지만 Playwright 기반 interaction E2E는 CI에 포함하지 않았습니다. 종목·인터벌 전환, SSE 화면 갱신, 이전 page loading의 브라우저 회귀 검증은 우선적인 확장 항목입니다.

public repository 생성, license 선택, 원격 CI 실행, 최종 과제 제출은 저장소 소유자가 수행해야 합니다.
