import Decimal from "decimal.js";
import { percentChange, serializeComputedDecimal, sumDecimals } from "@/src/shared/decimal";
import { openDatabase, resolveDatabasePath } from "@/src/db/open";
import { Symbols } from "@/src/shared/contracts";
import { DAY_MINUTES, MINUTE_MS, latestClosedBoundary } from "@/src/shared/time";
import {
  analyzeMarketRegime,
  BASELINE_CANDIDATE_COUNT,
  FIFTEEN_MINUTES_MS,
  marketRegimeEvaluationStart,
  type MarketRegimeAnalysis,
  type MarketRegimeAnalysisBySymbol,
} from "@/src/shared/market-regime";
import type { MarketRegimeDto } from "@/src/shared/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" };

type CandleRow = { symbol: string; open_time: number; open: string; high: string; low: string; close: string; base_volume: string; quote_volume: string; is_closed: number; committed_at: number };
type SymbolRow = { symbol: string; backfill_started_at: number | null; backfill_target_open_time: number | null; backfill_reached_open_time: number | null; backfill_completed_at: number | null; recovered_count: number; last_received_open_time: number | null; last_committed_open_time: number | null; last_closed_open_time: number | null; updated_at: number };
type ServiceRow = { phase: string; started_at: number | null; stopped_at: number | null; heartbeat_at: number | null; ws_connected_since: number | null; ws_last_message_at: number | null; reconnect_count: number; last_error_message: string | null; updated_at: number };
type AnalyticsRow = { symbol: "BTCUSDT" | "ETHUSDT"; open_time: number; open: string; high: string; low: string; quote_volume: string; is_closed: number };
type CacheIdentity = { databasePath: string; sequence: number; committedAt: number };
type CachedCandleMarket = {
  latest: { close: string; openTime: number; isClosed: boolean; baseVolume: string; committedAt: number } | null;
  movement: string | null; summary: { open: string; close: string; high: string; low: string; changePercent: string; baseVolume: string; quoteVolume: string } | null;
  closedCount: number; complete: boolean; completeness: number; missing: number; latestClosedOpenTime: number | null; latestClosedPresent: boolean;
};
type CandleProjection = { boundary: number; markets: Record<string, CachedCandleMarket>; missingTotal: number };
type OverviewCacheEntry = {
  identity: CacheIdentity;
  analytics?: { evaluationStart: number; regimes: MarketRegimeAnalysisBySymbol };
  candles?: CandleProjection;
};

export type OverviewObserver = {
  onRequestEntry?: () => void;
  onSnapshotBuild?: () => void;
  onAnalyticsQuery?: () => void;
  onAnalyticsRows?: (count: number) => void;
  onAnalyticsCacheHit?: () => void;
  onAnalyticsCacheMiss?: () => void;
  onAnalyticsBuild?: () => void;
  onCandleCacheHit?: () => void;
  onCandleCacheMiss?: () => void;
  onCandleQuery?: () => void;
  onCandleRows?: (count: number) => void;
  onCandleBuild?: () => void;
  beforeResponse?: (requestId: number, sequence: number) => Promise<void>;
};

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)] ?? null;
}
function iso(value: number | null | undefined): string | null { return value == null ? null : new Date(value).toISOString(); }
function failure() { return Response.json({ error: { code: "database_unavailable", message: "Dashboard data is temporarily unavailable" }, asOf: new Date().toISOString() }, { status: 503, headers }); }

function buildCandleProjection(rows: CandleRow[], boundary: number): CandleProjection {
  const start = boundary - DAY_MINUTES * MINUTE_MS;
  const allBySymbol = new Map<string, CandleRow[]>();
  for (const row of rows) {
    const existing = allBySymbol.get(row.symbol);
    if (existing) existing.push(row); else allBySymbol.set(row.symbol, [row]);
  }
  let missingTotal = 0;
  const markets = Object.fromEntries(Symbols.map((symbol) => {
    const marketRows = allBySymbol.get(symbol) ?? [];
    const closed = marketRows.filter((row) => row.is_closed === 1 && row.open_time < boundary);
    const forming = marketRows.find((row) => row.open_time === boundary && row.is_closed === 0) ?? null;
    const opens = new Set(closed.map((row) => row.open_time));
    const missing = Math.max(0, DAY_MINUTES - opens.size);
    missingTotal += missing;
    const complete = missing === 0 && closed.length === DAY_MINUTES && closed.every((row, index) => row.open_time === start + index * MINUTE_MS);
    const latest = forming ?? closed.at(-1) ?? null;
    const first = closed[0]; const last = closed.at(-1);
    const summary = complete && first && last ? {
      open: first.open, close: last.close,
      high: closed.reduce((value, row) => Decimal.max(value, row.high), new Decimal(first.high)).toString(),
      low: closed.reduce((value, row) => Decimal.min(value, row.low), new Decimal(first.low)).toString(),
      changePercent: percentChange(first.open, last.close)!, baseVolume: sumDecimals(closed.map((row) => row.base_volume)), quoteVolume: sumDecimals(closed.map((row) => row.quote_volume)),
    } : null;
    const previous = latest ? [...closed].reverse().find((row) => row.open_time < latest.open_time) ?? null : null;
    return [symbol, {
      latest: latest ? { close: latest.close, openTime: latest.open_time, isClosed: latest.is_closed === 1, baseVolume: latest.base_volume, committedAt: latest.committed_at } : null,
      movement: latest && previous ? percentChange(previous.close, latest.close) : null,
      summary, closedCount: closed.length, complete, completeness: (1 - missing / DAY_MINUTES) * 100, missing,
      latestClosedOpenTime: last?.open_time ?? null,
      latestClosedPresent: closed.some((row) => row.open_time === boundary - MINUTE_MS),
    }];
  })) as Record<string, CachedCandleMarket>;
  return { boundary, markets, missingTotal };
}

function insufficientRegime(analysis: MarketRegimeAnalysis): MarketRegimeDto {
  const evaluationEnd = analysis.evaluation
    ? iso(analysis.evaluationStart + FIFTEEN_MINUTES_MS)
    : null;
  const rangeCurrent = analysis.evaluation
    ? serializeComputedDecimal(analysis.evaluation.rangePercent)
    : null;
  const volumeCurrent = analysis.evaluation
    ? serializeComputedDecimal(analysis.evaluation.quoteVolume)
    : null;
  return {
    status: "INSUFFICIENT_DATA",
    regime: null,
    evaluationEnd,
    basisTime: null,
    samples: analysis.baselineSamples,
    warning: analysis.evaluation ? "Fewer than 600 complete baseline samples are available" : "The latest 15-minute evaluation is incomplete",
    rangePercent: { current: rangeCurrent, p95: null, exceeded: null },
    quoteVolume: { current: volumeCurrent, p95: null, exceeded: null },
  };
}

function marketRegimeDto(analysis: MarketRegimeAnalysis, health: string): MarketRegimeDto {
  if (health === "DEGRADED" || health === "ERROR" || health === "UNKNOWN") {
    return {
      status: "SUSPENDED",
      regime: null,
      evaluationEnd: null,
      basisTime: null,
      samples: analysis.baselineSamples,
      warning: `Market-regime interpretation is suspended while system health is ${health}`,
      rangePercent: { current: null, p95: null, exceeded: null },
      quoteVolume: { current: null, p95: null, exceeded: null },
    };
  }
  if (!analysis.evaluation || analysis.baselineSamples < 600 || !analysis.regime || !analysis.rangeP95 || !analysis.quoteVolumeP95 || analysis.rangeExceedsP95 === null || analysis.quoteVolumeExceedsP95 === null) {
    return insufficientRegime(analysis);
  }
  const evaluationEnd = iso(analysis.evaluationStart + FIFTEEN_MINUTES_MS)!;
  const evidence = {
    rangePercent: {
      current: serializeComputedDecimal(analysis.evaluation.rangePercent),
      p95: serializeComputedDecimal(analysis.rangeP95),
      exceeded: analysis.rangeExceedsP95,
    },
    quoteVolume: {
      current: serializeComputedDecimal(analysis.evaluation.quoteVolume),
      p95: serializeComputedDecimal(analysis.quoteVolumeP95),
      exceeded: analysis.quoteVolumeExceedsP95,
    },
  };
  if (health === "STALE" || health === "RECONNECTING") {
    return {
      status: "LAST_VALID",
      regime: analysis.regime,
      evaluationEnd,
      basisTime: evaluationEnd,
      samples: analysis.baselineSamples,
      warning: `Market-regime evaluation is retained while system health is ${health}`,
      ...evidence,
    };
  }
  return {
    status: "CURRENT",
    regime: analysis.regime,
    evaluationEnd,
    basisTime: null,
    samples: analysis.baselineSamples,
    warning: null,
    ...evidence,
  };
}

export function createOverviewGet(observer?: OverviewObserver) {
  let cache: OverviewCacheEntry | undefined;
  let requestEntries = 0;
  return async function GET() {
  const requestId = ++requestEntries;
  observer?.onRequestEntry?.();
  let database: ReturnType<typeof openDatabase> | undefined;
  try {
    const databasePath = resolveDatabasePath();
    database = openDatabase({ mode: "reader", databaseUrl: databasePath });
    const now = Date.now();
    const boundary = latestClosedBoundary(now);
    const evaluationStart = marketRegimeEvaluationStart(now);
    const analyticsStart = evaluationStart - BASELINE_CANDIDATE_COUNT * FIFTEEN_MINUTES_MS;
    const analyticsEnd = evaluationStart + FIFTEEN_MINUTES_MS;
    observer?.onSnapshotBuild?.();
    const snapshot = database.sqlite.transaction(() => {
      const sequenceRow = database!.sqlite.query("SELECT sequence,committed_at FROM change_sequence WHERE id=1").get() as { sequence: number; committed_at: number } | null;
      if (!sequenceRow) throw new Error("missing change sequence");
      const sequence = sequenceRow.sequence;
      const identity = { databasePath, sequence, committedAt: sequenceRow.committed_at };
      const sameIdentity = cache !== undefined &&
        cache.identity.databasePath === identity.databasePath &&
        cache.identity.sequence === identity.sequence &&
        cache.identity.committedAt === identity.committedAt;
      const cachedEntry = sameIdentity ? cache : undefined;
      const service = database!.sqlite.query("SELECT phase,started_at,stopped_at,heartbeat_at,ws_connected_since,ws_last_message_at,reconnect_count,last_error_message,updated_at FROM collector_service_state WHERE id=1").get() as ServiceRow | null;
      const states = database!.sqlite.query("SELECT symbol,backfill_started_at,backfill_target_open_time,backfill_reached_open_time,backfill_completed_at,recovered_count,last_received_open_time,last_committed_open_time,last_closed_open_time,updated_at FROM collector_symbol_state ORDER BY symbol").all() as SymbolRow[];
      const cachedCandles = cachedEntry?.candles?.boundary === boundary ? cachedEntry.candles : undefined;
      if (cachedCandles) observer?.onCandleCacheHit?.();
      else observer?.onCandleCacheMiss?.();
      let candles: CandleRow[] | undefined;
      if (!cachedCandles) {
        observer?.onCandleQuery?.();
        candles = database!.sqlite.query("SELECT symbol,open_time,open,high,low,close,base_volume,quote_volume,is_closed,committed_at FROM candles WHERE open_time>=? AND open_time<=? AND symbol IN ('BTCUSDT','ETHUSDT') ORDER BY symbol,open_time").all(boundary - DAY_MINUTES * MINUTE_MS, boundary) as CandleRow[];
        observer?.onCandleRows?.(candles.length);
      }
      const cachedRegimes = cachedEntry?.analytics?.evaluationStart === evaluationStart
        ? cachedEntry.analytics.regimes
        : undefined;
      if (cachedRegimes) observer?.onAnalyticsCacheHit?.();
      else observer?.onAnalyticsCacheMiss?.();
      let analytics: AnalyticsRow[] | undefined;
      if (!cachedRegimes) {
        observer?.onAnalyticsQuery?.();
        analytics = database!.sqlite.query("SELECT symbol,open_time,open,high,low,quote_volume,is_closed FROM candles INDEXED BY candles_symbol_closed_open_idx WHERE symbol IN ('BTCUSDT','ETHUSDT') AND is_closed=1 AND open_time>=? AND open_time<? ORDER BY symbol,open_time").all(analyticsStart, analyticsEnd) as AnalyticsRow[];
        observer?.onAnalyticsRows?.(analytics.length);
      }
      const events = database!.sqlite.query("SELECT id,created_at,severity,code,symbol,message FROM pipeline_events ORDER BY created_at DESC,id DESC LIMIT 50").all() as Array<{ id: number; created_at: number; severity: string; code: string; symbol: string | null; message: string }>;
      const latency = database!.sqlite.query("SELECT value,observed_at FROM metric_samples WHERE kind='INGESTION_LATENCY_MS' AND observed_at>? ORDER BY observed_at DESC,id DESC LIMIT 200").all(now - 7_200_000) as Array<{ value: number; observed_at: number }>;
      const messages = database!.sqlite.query("SELECT COALESCE(sum(value),0) count FROM metric_samples WHERE kind='WS_MESSAGES' AND observed_at>? AND observed_at<=?").get(now - 60_000, now) as { count: number };
      return { sequence, identity, service, states, cachedCandles, candles, cachedRegimes, analytics, events, latency, messages: messages.count };
    })();
    let candleProjection = snapshot.cachedCandles;
    let regimes = snapshot.cachedRegimes;
    let builtCandles: CandleProjection | undefined;
    let builtAnalytics: { evaluationStart: number; regimes: MarketRegimeAnalysisBySymbol } | undefined;
    if (!candleProjection) {
      observer?.onCandleBuild?.();
      builtCandles = buildCandleProjection(snapshot.candles!, boundary);
      candleProjection = builtCandles;
    }
    if (!regimes) {
      observer?.onAnalyticsBuild?.();
      regimes = analyzeMarketRegime(snapshot.analytics!, now);
      if (regimes.BTCUSDT.evaluationStart !== evaluationStart || regimes.ETHUSDT.evaluationStart !== evaluationStart) {
        throw new Error("market regime evaluation window mismatch");
      }
      builtAnalytics = { evaluationStart, regimes };
    }
    const stateBySymbol = new Map(snapshot.states.map((row) => [row.symbol, row]));
    if (!snapshot.service || snapshot.states.length !== Symbols.length) throw new Error("missing required singleton state");
    const markets = Object.fromEntries(Symbols.map((symbol) => {
      const cached = candleProjection.markets[symbol]!;
      const state = stateBySymbol.get(symbol);
      return [symbol, {
        phase: snapshot.service!.phase,
        latest: cached.latest ? { close: cached.latest.close, openTime: iso(cached.latest.openTime), isClosed: cached.latest.isClosed } : null,
        lastPrice: cached.latest?.close ?? null,
        movement: cached.movement, volume: cached.latest?.baseVolume ?? null, summary: cached.summary,
        closedCount: cached.closedCount, complete: cached.complete, completeness: cached.completeness, missing: cached.missing,
        freshness: cached.latest ? Math.max(0, now - cached.latest.committedAt) : null,
        latestClosedOpenTime: iso(cached.latestClosedOpenTime),
        error: snapshot.service!.last_error_message ?? null,
        backfill: state ? { status: state.backfill_started_at != null && state.backfill_completed_at == null ? "BACKFILLING" : "IDLE", startedAt: iso(state.backfill_started_at), targetOpenTime: iso(state.backfill_target_open_time), reachedOpenTime: iso(state.backfill_reached_open_time), completedAt: iso(state.backfill_completed_at), recovered: state.recovered_count } : null,
      }];
    }));

    const service = snapshot.service;
    const phase = service?.phase ?? null;
    const heartbeatAge = service?.heartbeat_at == null ? null : now - service.heartbeat_at;
    const wsAge = service?.ws_last_message_at == null ? null : now - service.ws_last_message_at;
    const latestClosedRequired = boundary - MINUTE_MS;
    const symbolsFresh = Symbols.every((symbol) => {
      const market = candleProjection.markets[symbol]!;
      return market.latestClosedPresent && market.latestClosedOpenTime === latestClosedRequired;
    });
    let systemHealth = "UNKNOWN";
    if (phase === "ERROR") systemHealth = "ERROR";
    else if (heartbeatAge === null || heartbeatAge >= 15_000 || phase === "DEGRADED" || phase === "STOPPED" || (phase === "LIVE" && candleProjection.missingTotal > 0)) systemHealth = "DEGRADED";
    else if (phase === "CONNECTING" || phase === "RECONNECTING") systemHealth = "RECONNECTING";
    else if (phase === "STARTING" || phase === "BACKFILLING") systemHealth = "BACKFILLING";
    else if (phase === "LIVE" && ((wsAge ?? Infinity) >= 30_000 || !symbolsFresh)) systemHealth = "STALE";
    else if (phase === "LIVE" && candleProjection.missingTotal === 0 && symbolsFresh) systemHealth = "HEALTHY";

    const marketsWithRegime = Object.fromEntries(
      Symbols.map((symbol) => [
        symbol,
        { ...markets[symbol]!, marketRegime: marketRegimeDto(regimes[symbol], systemHealth) },
      ]),
    );

    const newestLatency = snapshot.latency.find((sample) => Number.isFinite(Number(sample.value)));
    const latencyValues = snapshot.latency.map((sample) => Number(sample.value)).filter(Number.isFinite).sort((a, b) => a - b);
    const recovered = snapshot.states.reduce((sum, state) => sum + state.recovered_count, 0);
    const activeBackfill = snapshot.states.some((state) => state.backfill_started_at != null && state.backfill_completed_at == null);
    const reached = snapshot.states.filter((state) => state.backfill_target_open_time != null).map((state) => state.backfill_reached_open_time === state.backfill_target_open_time);
    const progress = reached.length === 0 ? null : reached.filter(Boolean).length / reached.length * 100;
    const collector = {
      phase,
      health: systemHealth,
      heartbeatAt: iso(service?.heartbeat_at),
      ws: { status: phase === "LIVE" ? "CONNECTED" : phase, connectedSince: iso(service?.ws_connected_since), lastMessage: iso(service?.ws_last_message_at), reconnectCount: service?.reconnect_count ?? null },
      backfill: { status: activeBackfill ? "BACKFILLING" : "IDLE", progress, recovered },
      lastError: service?.last_error_message ?? null,
    };
    const data = {
      collector,
      markets: marketsWithRegime,
      missing: candleProjection.missingTotal,
      health: { status: systemHealth },
      messagesPerMinute: service?.ws_connected_since != null && now - service.ws_connected_since >= 60_000 ? snapshot.messages : snapshot.messages || null,
      latency: { latest: newestLatency ? Number(newestLatency.value) : null, p50: percentile(latencyValues, 0.5), p95: percentile(latencyValues, 0.95), samples: latencyValues.length, insufficient: latencyValues.length < 20 },
      events: snapshot.events.map((event) => ({ id: event.id, type: event.code, severity: event.severity, symbol: event.symbol, message: event.message, createdAt: iso(event.created_at) })),
    };
    if (builtCandles || builtAnalytics) {
      const previous =
        cache?.identity.databasePath === snapshot.identity.databasePath &&
        cache.identity.sequence === snapshot.identity.sequence &&
        cache.identity.committedAt === snapshot.identity.committedAt
          ? cache
          : undefined;
      const analyticsPart = builtAnalytics ?? previous?.analytics;
      const candlePart = builtCandles ?? previous?.candles;
      cache = {
        identity: snapshot.identity,
        ...(analyticsPart ? { analytics: analyticsPart } : {}),
        ...(candlePart ? { candles: candlePart } : {}),
      };
    }
    await observer?.beforeResponse?.(requestId, snapshot.sequence);
    return Response.json({ data, asOf: new Date(now).toISOString(), sequence: snapshot.sequence }, { headers });
  } catch (cause) {
    console.error("api.overview.failed", { message: cause instanceof Error ? cause.message.slice(0, 160) : "unknown" });
    return failure();
  } finally { database?.close(); }
  };
}

export const GET = createOverviewGet();
