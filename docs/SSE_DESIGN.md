# SSE 설계

## 목적과 선택

SSE는 가격 틱을 전달하는 채널이 아니라 **커밋된 SQLite 상태가 바뀌었음**을 알리는 invalidation 채널이다. 클라이언트는 알림을 받으면 `/api/overview`와 필요한 `/api/candles`를 다시 읽는다. 이로써 화면은 collector가 쓰고 트랜잭션을 완료한 상태만 표시한다.

현재 서버→브라우저 단방향 요구에는 SSE가 적합하다. 표준 `EventSource` 재연결과 HTTP 인프라 호환성을 얻고, WebSocket의 양방향 세션·프로토콜·권한 상태를 만들지 않는다. 짧은 polling은 변경이 없을 때도 DB와 HTTP를 반복하며, broker는 두 심볼·단일 호스트에서 별도 내구성·운영 장애 지점을 추가한다. SSE도 broker가 아니며 이벤트 재생이나 시장 데이터 전송에 사용하지 않는다.

## 시퀀스와 재조회 모델

collector는 실제 candle 변경, collector 상태 변경, 파이프라인 이벤트, 백필 상태 변경을 해당 SQLite 트랜잭션에서 `change_sequence.sequence` 증가와 함께 커밋한다. 스트림 서버는 500ms마다 이 단일 시퀀스를 read-only로 확인한다.

연결 시 서버는 하나의 읽기 트랜잭션에서 시퀀스와 collector·심볼 상태 snapshot을 읽고 `snapshot` 이벤트를 보낸다. 이후 더 큰 시퀀스는 `update` 이벤트의 SSE `id`와 payload `sequence`로 보낸다. 클라이언트는 순번을 데이터 자체로 취급하지 않고 변경 힌트로만 취급해, snapshot 또는 update 뒤 canonical API를 재조회한다. 여러 커밋은 하나의 더 큰 시퀀스로 합쳐져도 안전하다.

`Last-Event-ID`는 숫자여야 하며 현재 snapshot 시퀀스와 정확히 같을 때만 연속으로 취급한다. 없거나 유효하지 않거나 과거·미래 값이면 서버는 필요 시 `reset` 이유를 보낸 뒤 canonical snapshot을 보낸다. 스트림은 이벤트 로그를 보관하지 않으므로 끊긴 구간을 SSE id로 복구하려 하지 않는다.

bootstrap 중 관측된 더 큰 시퀀스는 따로 보관해 snapshot 전후의 경합을 막고, 활성화 직후 update로 보낸다. 따라서 snapshot은 시작점이고 API 재조회는 권위 있는 상태 확인이다.

## 재연결, 느린 소비자, 실패

SSE 연결은 브라우저가 재연결할 수 있고, 서버는 15초 heartbeat comment로 프록시·중간 장비의 유휴 종료를 줄인다. 마지막 클라이언트가 떠나면 공유 poller도 멈춘다. DB 읽기 실패나 bootstrap 실패는 스트림을 오류로 닫아 클라이언트가 재연결·재조회하도록 한다.

클라이언트당 스트림 큐의 여유가 없으면 전송 대신 가장 큰 pending sequence만 보관한다. 막힘이 5초 지속되면 연결을 닫는다. 이는 메모리에 무제한 이벤트를 쌓거나 오래된 상태를 느린 탭에 전달하는 것보다 낫다. 서버는 최대 100 연결을 허용하며 초과 시 `503`과 `Retry-After: 5`를 반환한다.

## 현재 한계와 확장 기준

SSE는 단일 Next.js 프로세스 안의 연결 집합과 poller를 사용한다. 따라서 재시작, 배포, 네트워크 단절, 다중 인스턴스 간에 연결 상태나 이벤트 이력을 공유하지 않는다. 500ms는 알림 지연의 목표가 아니라 현재 부하에서 허용한 폴링 간격이다. 각 변경의 payload도 포함하지 않으므로 고빈도 틱 피드나 정확히 한 번 전달 보장은 제공하지 않는다.

여러 Next 인스턴스, 수백 개 이상의 장기 연결, 더 낮은 invalidation 지연, 또는 재생 가능한 이벤트가 필요해질 때는 공유 pub/sub 또는 durable event log를 도입한다. 그때도 producer는 collector의 커밋 후에만 발행하고, 소비자는 재조회 가능한 데이터베이스를 권위로 유지한다.
