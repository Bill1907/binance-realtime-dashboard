import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const SUPPORTED_SYMBOLS = ["BTCUSDT", "ETHUSDT"] as const;
export const CANDLE_INTERVAL_MS = 60_000;
export const MAX_PIPELINE_EVENTS = 1_000;

function canonicalNonnegativeDecimal(value: SQLWrapper): SQL {
  return sql`length(${value}) BETWEEN 1 AND 64 AND (${value} = '0' OR ${value} GLOB '0.*' OR ${value} GLOB '[1-9]*') AND ${value} NOT GLOB '*[^0-9.]*' AND ${value} NOT GLOB '*.*.*' AND ${value} NOT GLOB '*.'`;
}

export const candles = sqliteTable(
  "candles",
  {
    symbol: text("symbol").notNull(),
    openTime: integer("open_time").notNull(),
    closeTime: integer("close_time").notNull(),
    open: text("open").notNull(),
    high: text("high").notNull(),
    low: text("low").notNull(),
    close: text("close").notNull(),
    baseVolume: text("base_volume").notNull(),
    quoteVolume: text("quote_volume").notNull(),
    tradeCount: integer("trade_count").notNull(),
    isClosed: integer("is_closed", { mode: "boolean" }).notNull(),
    source: text("source", { enum: ["REST", "WS"] }).notNull(),
    upstreamEventTime: integer("upstream_event_time"),
    receivedAt: integer("received_at").notNull(),
    committedAt: integer("committed_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.symbol, table.openTime] }),
    check("candles_symbol", sql`${table.symbol} IN ('BTCUSDT','ETHUSDT')`),
    check(
      "candles_minute",
      sql`typeof(${table.openTime}) = 'integer' AND typeof(${table.closeTime}) = 'integer' AND ${table.openTime} >= 0 AND ${table.openTime} % 60000 = 0 AND ${table.closeTime} = ${table.openTime} + 59999`,
    ),
    check(
      "candles_integer_storage",
      sql`typeof(${table.tradeCount}) = 'integer' AND typeof(${table.isClosed}) = 'integer' AND (${table.upstreamEventTime} IS NULL OR typeof(${table.upstreamEventTime}) = 'integer') AND typeof(${table.receivedAt}) = 'integer' AND typeof(${table.committedAt}) = 'integer' AND typeof(${table.createdAt}) = 'integer' AND typeof(${table.updatedAt}) = 'integer'`,
    ),
    check("candles_trade_count", sql`${table.tradeCount} >= 0`),
    check("candles_closed", sql`${table.isClosed} IN (0,1)`),
    check("candles_source", sql`${table.source} IN ('REST','WS')`),
    check(
      "candles_decimal_text",
      sql`length(${table.open}) BETWEEN 1 AND 64 AND length(${table.high}) BETWEEN 1 AND 64 AND length(${table.low}) BETWEEN 1 AND 64 AND length(${table.close}) BETWEEN 1 AND 64 AND length(${table.baseVolume}) BETWEEN 1 AND 64 AND length(${table.quoteVolume}) BETWEEN 1 AND 64 AND ${table.open} NOT GLOB '*[^0-9.]*' AND ${table.high} NOT GLOB '*[^0-9.]*' AND ${table.low} NOT GLOB '*[^0-9.]*' AND ${table.close} NOT GLOB '*[^0-9.]*' AND ${table.baseVolume} NOT GLOB '*[^0-9.]*' AND ${table.quoteVolume} NOT GLOB '*[^0-9.]*' AND ${table.open} NOT GLOB '*.*.*' AND ${table.high} NOT GLOB '*.*.*' AND ${table.low} NOT GLOB '*.*.*' AND ${table.close} NOT GLOB '*.*.*' AND ${table.baseVolume} NOT GLOB '*.*.*' AND ${table.quoteVolume} NOT GLOB '*.*.*' AND substr(${table.open},1,1) <> '.' AND substr(${table.high},1,1) <> '.' AND substr(${table.low},1,1) <> '.' AND substr(${table.close},1,1) <> '.' AND substr(${table.baseVolume},1,1) <> '.' AND substr(${table.quoteVolume},1,1) <> '.' AND substr(${table.open},-1,1) <> '.' AND substr(${table.high},-1,1) <> '.' AND substr(${table.low},-1,1) <> '.' AND substr(${table.close},-1,1) <> '.' AND substr(${table.baseVolume},-1,1) <> '.' AND substr(${table.quoteVolume},-1,1) <> '.' AND (substr(${table.open},1,1) <> '0' OR length(${table.open}) = 1 OR substr(${table.open},2,1) = '.') AND (substr(${table.high},1,1) <> '0' OR length(${table.high}) = 1 OR substr(${table.high},2,1) = '.') AND (substr(${table.low},1,1) <> '0' OR length(${table.low}) = 1 OR substr(${table.low},2,1) = '.') AND (substr(${table.close},1,1) <> '0' OR length(${table.close}) = 1 OR substr(${table.close},2,1) = '.') AND (substr(${table.baseVolume},1,1) <> '0' OR length(${table.baseVolume}) = 1 OR substr(${table.baseVolume},2,1) = '.') AND (substr(${table.quoteVolume},1,1) <> '0' OR length(${table.quoteVolume}) = 1 OR substr(${table.quoteVolume},2,1) = '.')`,
    ),
    check(
      "candles_numeric_bounds",
      sql`CAST(${table.open} AS NUMERIC) > 0 AND CAST(${table.high} AS NUMERIC) > 0 AND CAST(${table.low} AS NUMERIC) > 0 AND CAST(${table.close} AS NUMERIC) > 0 AND CAST(${table.baseVolume} AS NUMERIC) >= 0 AND CAST(${table.quoteVolume} AS NUMERIC) >= 0 AND CAST(${table.low} AS NUMERIC) <= CAST(${table.open} AS NUMERIC) AND CAST(${table.low} AS NUMERIC) <= CAST(${table.close} AS NUMERIC) AND CAST(${table.open} AS NUMERIC) <= CAST(${table.high} AS NUMERIC) AND CAST(${table.close} AS NUMERIC) <= CAST(${table.high} AS NUMERIC)`,
    ),
    index("candles_symbol_closed_open_idx").on(
      table.symbol,
      table.isClosed,
      table.openTime,
    ),
  ],
);

export const historicalCandles = sqliteTable(
  "historical_candles",
  {
    symbol: text("symbol").notNull(),
    interval: text("interval", { enum: ["4h", "1d", "1w"] }).notNull(),
    openTime: integer("open_time").notNull(),
    closeTime: integer("close_time").notNull(),
    open: text("open").notNull(),
    high: text("high").notNull(),
    low: text("low").notNull(),
    close: text("close").notNull(),
    baseVolume: text("base_volume").notNull(),
    quoteVolume: text("quote_volume").notNull(),
    tradeCount: integer("trade_count").notNull(),
    receivedAt: integer("received_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.symbol, table.interval, table.openTime] }),
    check(
      "historical_candles_symbol",
      sql`${table.symbol} IN ('BTCUSDT','ETHUSDT')`,
    ),
    check(
      "historical_candles_interval",
      sql`${table.interval} IN ('4h','1d','1w')`,
    ),
    check(
      "historical_candles_open_time",
      sql`typeof(${table.openTime}) = 'integer' AND typeof(${table.closeTime}) = 'integer' AND ${table.openTime} >= 0`,
    ),
    check(
      "historical_candles_integer_storage",
      sql`typeof(${table.tradeCount}) = 'integer' AND typeof(${table.receivedAt}) = 'integer' AND typeof(${table.createdAt}) = 'integer' AND typeof(${table.updatedAt}) = 'integer'`,
    ),
    check("historical_candles_trade_count", sql`${table.tradeCount} >= 0`),
    check(
      "historical_candles_bounds",
      sql`(${table.interval} = '4h' AND ${table.openTime} % 14400000 = 0 AND ${table.closeTime} = ${table.openTime} + 14399999) OR (${table.interval} = '1d' AND ${table.openTime} % 86400000 = 0 AND ${table.closeTime} = ${table.openTime} + 86399999) OR (${table.interval} = '1w' AND (${table.openTime} + 259200000) % 604800000 = 0 AND ${table.closeTime} = ${table.openTime} + 604799999)`,
    ),
    check(
      "historical_candles_decimal_text",
      sql`${canonicalNonnegativeDecimal(table.open)} AND ${canonicalNonnegativeDecimal(table.high)} AND ${canonicalNonnegativeDecimal(table.low)} AND ${canonicalNonnegativeDecimal(table.close)} AND ${canonicalNonnegativeDecimal(table.baseVolume)} AND ${canonicalNonnegativeDecimal(table.quoteVolume)}`,
    ),
    check(
      "historical_candles_numeric_bounds",
      sql`CAST(${table.open} AS NUMERIC) > 0 AND CAST(${table.high} AS NUMERIC) > 0 AND CAST(${table.low} AS NUMERIC) > 0 AND CAST(${table.close} AS NUMERIC) > 0 AND CAST(${table.baseVolume} AS NUMERIC) >= 0 AND CAST(${table.quoteVolume} AS NUMERIC) >= 0 AND CAST(${table.low} AS NUMERIC) <= CAST(${table.open} AS NUMERIC) AND CAST(${table.low} AS NUMERIC) <= CAST(${table.close} AS NUMERIC) AND CAST(${table.open} AS NUMERIC) <= CAST(${table.high} AS NUMERIC) AND CAST(${table.close} AS NUMERIC) <= CAST(${table.high} AS NUMERIC)`,
    ),
    index("historical_candles_symbol_interval_open_idx").on(
      table.symbol,
      table.interval,
      table.openTime,
    ),
  ],
);

export const collectorServiceState = sqliteTable(
  "collector_service_state",
  {
    id: integer("id").primaryKey(),
    phase: text("phase").notNull(),
    phaseSince: integer("phase_since").notNull(),
    transitionSeq: integer("transition_seq").notNull().default(0),
    heartbeatAt: integer("heartbeat_at"),
    pid: integer("pid"),
    wsConnectedSince: integer("ws_connected_since"),
    wsLastMessageAt: integer("ws_last_message_at"),
    reconnectCount: integer("reconnect_count").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    lastErrorAt: integer("last_error_at"),
    leaseOwner: text("lease_owner"),
    leaseToken: text("lease_token"),
    leaseEpoch: integer("lease_epoch").notNull().default(0),
    leaseExpiresAt: integer("lease_expires_at"),
    startedAt: integer("started_at"),
    stoppedAt: integer("stopped_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check(
      "collector_service_error_length",
      sql`${table.lastErrorMessage} IS NULL OR length(${table.lastErrorMessage}) <= 1024`,
    ),
    check("collector_service_singleton", sql`${table.id} = 1`),
    check(
      "collector_service_phase",
      sql`${table.phase} IN ('STARTING','BACKFILLING','CONNECTING','LIVE','DEGRADED','RECONNECTING','ERROR','STOPPED')`,
    ),
  ],
);

export const collectorSymbolState = sqliteTable(
  "collector_symbol_state",
  {
    symbol: text("symbol").primaryKey(),
    backfillStartedAt: integer("backfill_started_at"),
    backfillTargetOpenTime: integer("backfill_target_open_time"),
    backfillReachedOpenTime: integer("backfill_reached_open_time"),
    backfillCompletedAt: integer("backfill_completed_at"),
    recoveryScanCursor: integer("recovery_scan_cursor"),
    recoveredCount: integer("recovered_count").notNull().default(0),
    lastReceivedOpenTime: integer("last_received_open_time"),
    lastCommittedOpenTime: integer("last_committed_open_time"),
    lastClosedOpenTime: integer("last_closed_open_time"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check("collector_symbol", sql`${table.symbol} IN ('BTCUSDT','ETHUSDT')`),
    check("collector_symbol_recovered", sql`${table.recoveredCount} >= 0`),
  ],
);

export const pipelineEvents = sqliteTable(
  "pipeline_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol").references(() => collectorSymbolState.symbol, {
      onDelete: "set null",
    }),
    severity: text("severity", { enum: ["INFO", "WARN", "ERROR"] }).notNull(),
    code: text("code").notNull(),
    message: text("message").notNull(),
    detailsJson: text("details_json"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    check(
      "pipeline_event_symbol",
      sql`${table.symbol} IS NULL OR ${table.symbol} IN ('BTCUSDT','ETHUSDT')`,
    ),
    check(
      "pipeline_event_level",
      sql`${table.severity} IN ('INFO','WARN','ERROR')`,
    ),
    check(
      "pipeline_event_bounds",
      sql`length(${table.message}) <= 1024 AND (${table.detailsJson} IS NULL OR length(${table.detailsJson}) <= 4096)`,
    ),
    index("pipeline_events_created_idx").on(table.createdAt),
  ],
);

export const metricSamples = sqliteTable(
  "metric_samples",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol")
      .notNull()
      .references(() => collectorSymbolState.symbol, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["WS_MESSAGES", "INGESTION_LATENCY_MS"],
    }).notNull(),
    value: integer("value").notNull(),
    observedAt: integer("observed_at").notNull(),
  },
  (table) => [
    check("metric_symbol", sql`${table.symbol} IN ('BTCUSDT','ETHUSDT')`),
    check(
      "metric_kind",
      sql`${table.kind} IN ('WS_MESSAGES','INGESTION_LATENCY_MS')`,
    ),
    check("metric_value", sql`${table.value} >= 0`),
    index("metric_kind_time_idx").on(table.kind, table.observedAt),
  ],
);

export const changeSequence = sqliteTable(
  "change_sequence",
  {
    id: integer("id").primaryKey(),
    sequence: integer("sequence").notNull(),
    committedAt: integer("committed_at").notNull(),
  },
  (table) => [
    check("change_sequence_singleton", sql`${table.id} = 1`),
    check("change_sequence_nonnegative", sql`${table.sequence} >= 0`),
  ],
);

export type Candle = typeof candles.$inferSelect;
export type HistoricalCandle = typeof historicalCandles.$inferSelect;
export type CollectorServiceState = typeof collectorServiceState.$inferSelect;
export type CollectorSymbolState = typeof collectorSymbolState.$inferSelect;
export type PipelineEvent = typeof pipelineEvents.$inferSelect;
export type MetricSample = typeof metricSamples.$inferSelect;
export type ChangeSequence = typeof changeSequence.$inferSelect;
