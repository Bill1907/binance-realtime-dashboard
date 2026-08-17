# SQLite 선택 근거

## 현재 작업 부하에 맞는 이유

서비스는 `BTCUSDT`와 `ETHUSDT` 두 심볼을 단일 호스트에서 수집한다. Binance를 호출하고 쓰는 프로세스는 하나의 Bun collector뿐이며, Next.js는 로컬 POSIX 경로의 데이터를 read-only로 투영한다. 이 형태에서는 SQLite가 별도 DB 서버 없이도 파일 단위 백업·검사와 SQL 조회를 제공하고, 한 writer라는 실제 제약을 명시적으로 드러낸다.

collector는 `journal_mode=WAL`, `synchronous=FULL`, foreign key, 5초 busy timeout, 자동 checkpoint 1,000페이지로 연다. WAL은 한 writer와 동시 reader를 허용하므로 dashboard 조회가 일반적으로 수집을 막지 않는다. reader는 WAL 여부를 확인한 뒤 read-only, `query_only`, 250ms busy timeout으로 열며 쓰기 경로를 갖지 않는다. 원격 URL·네트워크 파일 경로는 지원하지 않는다.

## 일관성, fencing, 수치

collector lease는 epoch/token/owner와 만료 시각으로 소유자를 식별한다. 쓰기 트랜잭션은 먼저 이 lease를 조건부로 갱신한다. 다른 실행자가 새 lease를 얻으면 이전 실행자의 다음 쓰기는 fencing 오류가 되어 오래된 writer가 커밋하지 못한다. 이 방식은 “프로세스가 하나일 것”이라는 희망보다 강하며, 그래도 운영상 collector를 복수 기동하지 않는 것이 원칙이다.

봉, 서비스 상태, 심볼 복구 상태, 이벤트, 지표와 `change_sequence`은 writer 트랜잭션 안에서 함께 변경된다. rollback이면 어느 것도 관측되지 않고, commit이면 SSE와 read-only API가 같은 변경 경계를 볼 수 있다. Next.js는 snapshot 조회도 읽기 트랜잭션으로 수행한다.

가격과 거래량은 SQLite `TEXT` decimal 문자열로 저장하고 계산은 `decimal.js`로 한다. binary float가 누적 합·비율·집계에서 정밀도를 잃는 것을 피하며 API도 decimal 문자열을 유지한다. 시간은 epoch 밀리초 정수로 저장하고 UTC 경계를 사용한다. 정본 live 테이블은 `(symbol, open_time)`의 1분 봉이고, 네이티브 닫힌 `4h`·`1d`·`1w` 이력은 별도 테이블에 둔다.

## 의도적인 한계

SQLite WAL은 단일 호스트의 로컬 파일 시스템을 전제로 하며, 여러 독립 writer의 높은 동시성이나 네트워크 파일 시스템의 분산 잠금 문제를 해결하지 않는다. 긴 reader 트랜잭션은 checkpoint를 지연시켜 WAL 파일을 키울 수 있다. 단일 writer의 busy 재시도는 잠금 충돌을 완화할 뿐 높은 지속 쓰기량을 확장하지 않는다. 데이터베이스 파일, WAL, shared-memory 파일의 백업·복구 정책도 애플리케이션 밖의 운영 책임이다.

이 제약은 현 범위에서 장점이다. 수집 권한, 트랜잭션 경계, 보존 데이터가 한 파일에 있어 장애 조사가 단순하고, DB 서버·복제·자격 증명·네트워크 장애를 추가하지 않는다.

## 전환 신호

다음 중 하나가 요구되면 SQLite를 억지로 수평 확장하지 않고 서버형 저장소와 배포 구조를 설계한다.

- 여러 호스트 또는 여러 독립 collector가 동시에 기록해야 한다.
- 심볼·보존량 증가로 단일 writer 지연, WAL 성장, 복구 시간이 운영 SLA를 넘는다.
- Next.js를 다중 인스턴스로 수평 확장해 로컬 파일을 공유할 수 없다.
- 고가용성, 지역 간 복제, 온라인 백업 검증, 장기 분석 쿼리에 명시적 RPO/RTO가 필요하다.

전환 뒤에도 단일 논리 writer, lease/fencing 또는 동등한 소유권, 원자적 committed-state sequence, decimal 문자열/정확 산술이라는 데이터 계약은 유지한다. 단순히 DB 엔진을 바꾼다고 이러한 불변식이 자동으로 생기지는 않는다.
