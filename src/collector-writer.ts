import { CandleSchema, type Candle } from "./shared/contracts";
import { compareDecimals, decimal } from "./shared/decimal";
import { CANDLE_INTERVAL_MS } from "./db/schema";
import type { OpenDatabase } from "./db/open";
import type { CollectorState } from "./collector-state";

function sameMarketFields(
  row: Record<string, unknown>,
  candle: Candle,
): boolean {
  return (
    row.open === candle.open &&
    row.high === candle.high &&
    row.low === candle.low &&
    row.close === candle.close &&
    row.base_volume === candle.baseVolume &&
    row.quote_volume === candle.quoteVolume &&
    row.trade_count === candle.tradeCount &&
    Boolean(row.is_closed) === candle.isClosed
  );
}
function busy(error: unknown): boolean {
  const text = String(error).toLowerCase();
  return text.includes("busy") || text.includes("locked");
}

export class CollectorWriter {
  constructor(
    private readonly database: OpenDatabase,
    readonly state: CollectorState,
  ) {}
  transaction<T>(work: () => T): T {
    return this.state.transaction(work);
  }

  write(input: Candle): boolean {
    const candle = CandleSchema.parse(input);
    if (
      candle.openTime % CANDLE_INTERVAL_MS ||
      candle.closeTime !== candle.openTime + CANDLE_INTERVAL_MS - 1
    )
      throw new Error("invalid one-minute candle bounds");
    if (
      !decimal(candle.open).isPositive() ||
      !decimal(candle.high).isPositive() ||
      !decimal(candle.low).isPositive() ||
      !decimal(candle.close).isPositive() ||
      decimal(candle.baseVolume).isNegative() ||
      decimal(candle.quoteVolume).isNegative()
    )
      throw new Error("invalid OHLC or volume");
    if (
      compareDecimals(candle.low, candle.high) > 0 ||
      compareDecimals(candle.low, candle.open) > 0 ||
      compareDecimals(candle.low, candle.close) > 0 ||
      compareDecimals(candle.open, candle.high) > 0 ||
      compareDecimals(candle.close, candle.high) > 0
    )
      throw new Error("invalid OHLC ordering");
    let changed = false;
    const attempt = () =>
      this.state.transaction(() => {
        const now = Date.now();
        const old = this.database.sqlite
          .query("SELECT * FROM candles WHERE symbol=? AND open_time=?")
          .get(candle.symbol, candle.openTime) as Record<
          string,
          unknown
        > | null;
        if (
          old &&
          old.source === "REST" &&
          Boolean(old.is_closed) &&
          candle.source === "WS"
        )
          return;
        if (old && Boolean(old.is_closed) && !candle.isClosed) return;
        if (
          old &&
          candle.source === "WS" &&
          Number(old.upstream_event_time ?? 0) >=
            Number(candle.upstreamEventTime ?? 0)
        )
          return;
        if (
          old &&
          candle.source === "REST" &&
          old.source === "REST" &&
          Boolean(old.is_closed) &&
          sameMarketFields(old, candle)
        )
          return;
        if (
          old &&
          candle.source === "REST" &&
          old.source === "REST" &&
          Boolean(old.is_closed) &&
          !sameMarketFields(old, candle)
        )
          throw new Error("conflicting REST closed candle");
        if (
          old &&
          sameMarketFields(old, candle) &&
          old.source === candle.source
        )
          return;
        this.database.sqlite
          .query(
            `INSERT INTO candles(symbol,open_time,close_time,open,high,low,close,base_volume,quote_volume,trade_count,is_closed,source,upstream_event_time,received_at,committed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(symbol,open_time) DO UPDATE SET close_time=excluded.close_time,open=excluded.open,high=excluded.high,low=excluded.low,close=excluded.close,base_volume=excluded.base_volume,quote_volume=excluded.quote_volume,trade_count=excluded.trade_count,is_closed=excluded.is_closed,source=excluded.source,upstream_event_time=excluded.upstream_event_time,received_at=excluded.received_at,committed_at=excluded.committed_at,updated_at=excluded.updated_at`,
          )
          .run(
            candle.symbol,
            candle.openTime,
            candle.closeTime,
            candle.open,
            candle.high,
            candle.low,
            candle.close,
            candle.baseVolume,
            candle.quoteVolume,
            candle.tradeCount,
            candle.isClosed ? 1 : 0,
            candle.source,
            candle.upstreamEventTime,
            candle.receivedAt,
            now,
            old ? Number(old.created_at) : now,
            now,
          );
        this.database.sqlite
          .query(
            `UPDATE collector_symbol_state
                SET last_received_open_time=CASE WHEN last_received_open_time IS NULL OR ? > last_received_open_time THEN ? ELSE last_received_open_time END,
                    last_committed_open_time=CASE WHEN last_committed_open_time IS NULL OR ? > last_committed_open_time THEN ? ELSE last_committed_open_time END,
                    last_closed_open_time=CASE WHEN ?=1 AND (last_closed_open_time IS NULL OR ? > last_closed_open_time) THEN ? ELSE last_closed_open_time END,
                    updated_at=?
              WHERE symbol=?`,
          )
          .run(
            candle.openTime,
            candle.openTime,
            candle.openTime,
            candle.openTime,
            candle.isClosed ? 1 : 0,
            candle.openTime,
            candle.openTime,
            now,
            candle.symbol,
          );
        this.database.sqlite
          .query(
            "UPDATE collector_service_state SET ws_last_message_at=CASE WHEN ?='WS' THEN ? ELSE ws_last_message_at END,heartbeat_at=?,updated_at=? WHERE id=1",
          )
          .run(candle.source, candle.receivedAt, now, now);
        if (
          candle.source === "WS" &&
          candle.isClosed &&
          (!old || !Boolean(old.is_closed))
        )
          this.database.sqlite
            .query(
              "INSERT INTO metric_samples(symbol,kind,value,observed_at) VALUES(?,'INGESTION_LATENCY_MS',?,?)",
            )
            .run(candle.symbol, Math.max(0, now - candle.closeTime), now);
        this.database.sqlite
          .query(
            "DELETE FROM metric_samples WHERE observed_at<? OR id NOT IN (SELECT id FROM metric_samples ORDER BY id DESC LIMIT 5000)",
          )
          .run(now - 7_200_000);
        this.database.sqlite
          .query(
            "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
          )
          .run(now);
        changed = true;
      });
    for (let index = 0; ; index += 1) {
      try {
        attempt();
        return changed;
      } catch (error) {
        if (index >= 4 || !busy(error)) throw error;
        Bun.sleepSync([50, 100, 200, 400, 800][index] ?? 800);
      }
    }
  }

  recordWsMessage(symbol: Candle["symbol"], receivedAt: number): void {
    this.state.transaction(() => {
      const bucket = Math.floor(receivedAt / 5000) * 5000;
      const row = this.database.sqlite
        .query(
          "SELECT id FROM metric_samples WHERE symbol=? AND kind='WS_MESSAGES' AND observed_at=? LIMIT 1",
        )
        .get(symbol, bucket) as { id: number } | null;
      if (row)
        this.database.sqlite
          .query("UPDATE metric_samples SET value=value+1 WHERE id=?")
          .run(row.id);
      else
        this.database.sqlite
          .query(
            "INSERT INTO metric_samples(symbol,kind,value,observed_at) VALUES(?,'WS_MESSAGES',1,?)",
          )
          .run(symbol, bucket);
      this.database.sqlite
        .query(
          "UPDATE collector_service_state SET ws_connected_since=COALESCE(ws_connected_since,?),ws_last_message_at=?,heartbeat_at=?,updated_at=? WHERE id=1",
        )
        .run(receivedAt, receivedAt, receivedAt, receivedAt);
      this.database.sqlite
        .query(
          "DELETE FROM metric_samples WHERE observed_at<? OR id NOT IN (SELECT id FROM metric_samples ORDER BY id DESC LIMIT 5000)",
        )
        .run(receivedAt - 7_200_000);
    });
  }

  recordEvent(
    code: string,
    message: string,
    symbol: Candle["symbol"] | null = null,
    severity: "INFO" | "WARN" | "ERROR" = "INFO",
  ): void {
    const now = Date.now();
    this.state.transaction(() => {
      this.database.sqlite
        .query(
          "INSERT INTO pipeline_events(symbol,severity,code,message,details_json,created_at) VALUES(?,?,?,?,NULL,?)",
        )
        .run(symbol, severity, code, message.slice(0, 1024), now);
      this.database.sqlite
        .query(
          "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
        )
        .run(now);
    });
  }
}
