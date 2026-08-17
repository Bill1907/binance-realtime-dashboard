import { describe, expect, test } from "bun:test";
import {
  ApiEnvelopeSchema,
  ComputedDecimalSchema,
  EventDtoSchema,
  MarketDtoSchema,
  OverviewDtoSchema,
} from "../../src/shared/api";

const iso = "2026-08-16T00:00:00.000Z";
const backfill = { status: "IDLE", startedAt: null, targetOpenTime: null, reachedOpenTime: null, completedAt: null, recovered: 0 };
const evidence = { current: "1.25", p95: "1", exceeded: true };
const current = { status: "CURRENT", regime: "ABNORMAL", evaluationEnd: iso, basisTime: null, samples: 600, warning: null, rangePercent: evidence, quoteVolume: evidence };
const lastValid = { ...current, status: "LAST_VALID", basisTime: iso, warning: "collector unavailable" };
const insufficientComplete = { status: "INSUFFICIENT_DATA", regime: null, evaluationEnd: iso, basisTime: null, samples: 599, warning: "baseline incomplete", rangePercent: { current: "1", p95: null, exceeded: null }, quoteVolume: { current: "2", p95: null, exceeded: null } };
const insufficientForming = { ...insufficientComplete, evaluationEnd: null, samples: 0, rangePercent: { current: null, p95: null, exceeded: null }, quoteVolume: { current: null, p95: null, exceeded: null } };
const suspended = { status: "SUSPENDED", regime: null, evaluationEnd: null, basisTime: null, samples: 672, warning: "analytics suspended", rangePercent: { current: null, p95: null, exceeded: null }, quoteVolume: { current: null, p95: null, exceeded: null } };
const market = { phase: "LIVE", latest: null, lastPrice: null, movement: null, volume: null, summary: null, closedCount: 0, complete: false, completeness: 0, missing: 1440, freshness: null, latestClosedOpenTime: null, error: null, backfill, marketRegime: current };
const overview = { collector: { phase: "LIVE", health: "HEALTHY", heartbeatAt: iso, ws: { status: "CONNECTED", connectedSince: null, lastMessage: null, reconnectCount: 0 }, backfill: { status: "IDLE", progress: null, recovered: 0 }, lastError: null }, markets: { BTCUSDT: market, ETHUSDT: market }, missing: 2880, health: { status: "HEALTHY" }, messagesPerMinute: null, latency: { latest: null, p50: null, p95: null, samples: 0, insufficient: true }, events: [] };

describe("canonical dashboard runtime contract", () => {
  test("accepts the exact ISO-string envelope and rejects extra aliases", () => {
    expect(ApiEnvelopeSchema(OverviewDtoSchema).safeParse({ data: overview, asOf: iso, sequence: 1 }).success).toBeTrue();
    expect(ApiEnvelopeSchema(OverviewDtoSchema).safeParse({ data: { ...overview, symbols: {} }, asOf: iso, sequence: 1 }).success).toBeFalse();
  });

  test("accepts every coherent market-regime status through market and overview schemas", () => {
    const incompleteWithCompleteBaseline = { ...insufficientForming, samples: 672 };
    for (const marketRegime of [current, lastValid, insufficientComplete, insufficientForming, incompleteWithCompleteBaseline, suspended]) {
      const candidate = { ...market, marketRegime };
      expect(MarketDtoSchema.safeParse(candidate).success).toBeTrue();
      expect(OverviewDtoSchema.safeParse({ ...overview, markets: { BTCUSDT: candidate, ETHUSDT: candidate } }).success).toBeTrue();
    }
  });

  test("rejects impossible discriminated-union combinations", () => {
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...current, warning: "stale" } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...current, regime: "WATCH" } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...lastValid, basisTime: null } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...insufficientComplete, samples: 600 } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...insufficientComplete, rangePercent: evidence } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...insufficientComplete, quoteVolume: { current: null, p95: null, exceeded: null } } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...insufficientComplete, evaluationEnd: null } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...insufficientForming, evaluationEnd: iso } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, marketRegime: { ...suspended, quoteVolume: { current: "1", p95: null, exceeded: null } } }).success).toBeFalse();
    expect(OverviewDtoSchema.safeParse({ ...overview, markets: { BTCUSDT: { ...market, marketRegime: { ...current, samples: 599 } }, ETHUSDT: market } }).success).toBeFalse();
  });

  test("uses computed decimal evidence rather than the source decimal cap", () => {
    expect(ComputedDecimalSchema.safeParse("1".repeat(205)).success).toBeTrue();
    expect(ComputedDecimalSchema.safeParse("1".repeat(206)).success).toBeFalse();
    expect(ComputedDecimalSchema.safeParse("1e2").success).toBeFalse();
    expect(MarketDtoSchema.safeParse({
      ...market,
      summary: {
        open: "1", close: "1", high: "1", low: "1",
        changePercent: "0",
        baseVolume: "1".repeat(65),
        quoteVolume: "1".repeat(65),
      },
    }).success).toBeTrue();
  });

  test("rejects malformed phase, severity, summary, and backfill date", () => {
    expect(MarketDtoSchema.safeParse({ ...market, phase: "READY" }).success).toBeFalse();
    expect(EventDtoSchema.safeParse({ id: 1, createdAt: iso, type: "X", severity: "NOTICE", symbol: null, message: "x" }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, summary: { open: "1", close: "1", high: "1", low: "1", changePercent: "NaN", baseVolume: "1", quoteVolume: "1" } }).success).toBeFalse();
    expect(MarketDtoSchema.safeParse({ ...market, backfill: { ...backfill, startedAt: "not-a-date" } }).success).toBeFalse();
  });
});
