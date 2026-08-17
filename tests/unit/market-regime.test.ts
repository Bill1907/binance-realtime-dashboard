import { describe, expect, test } from "bun:test";
import Decimal from "decimal.js";

import {
  COMPUTED_DECIMAL_MAX_LENGTH,
  ComputedDecimalInvariantError,
  serializeComputedDecimal,
  sumDecimals,
} from "../../src/shared/decimal";
import {
  analyzeMarketRegime,
  BASELINE_CANDIDATE_COUNT,
  FIFTEEN_MINUTES_MS,
  marketRegimeEvaluationStart,
  MIN_BASELINE_SAMPLES,
  nearestRank,
  type MarketRegimeMinuteRow,
} from "../../src/shared/market-regime";

const end = 1_800_000_000_000;
const now = end + FIFTEEN_MINUTES_MS;

function bucket(
  symbol: "BTCUSDT" | "ETHUSDT",
  start: number,
  values: Partial<Pick<MarketRegimeMinuteRow, "open" | "high" | "low" | "quote_volume">> = {},
): MarketRegimeMinuteRow[] {
  return Array.from({ length: 15 }, (_, index) => ({
    symbol,
    open_time: start + index * 60_000,
    open: values.open ?? "100",
    high: values.high ?? "101",
    low: values.low ?? "99",
    quote_volume: values.quote_volume ?? "10",
    is_closed: true,
  }));
}

function baseline(symbol: "BTCUSDT" | "ETHUSDT", count = BASELINE_CANDIDATE_COUNT) {
  return Array.from({ length: count }, (_, index) =>
    bucket(symbol, end - (index + 1) * FIFTEEN_MINUTES_MS),
  ).flat();
}

describe("market regime analytics", () => {
  test("serializes computed decimals without applying the source-value cap", () => {
    expect(serializeComputedDecimal(new Decimal("0.000"))).toBe("0");
    expect(serializeComputedDecimal(new Decimal("12.34000"))).toBe("12.34");
    expect(serializeComputedDecimal(new Decimal("1".repeat(COMPUTED_DECIMAL_MAX_LENGTH)))).toHaveLength(COMPUTED_DECIMAL_MAX_LENGTH);
    expect(() => serializeComputedDecimal(new Decimal("1".repeat(COMPUTED_DECIMAL_MAX_LENGTH + 1)))).toThrow(ComputedDecimalInvariantError);
    expect(() => serializeComputedDecimal(new Decimal(-1))).toThrow(ComputedDecimalInvariantError);
    expect(() => serializeComputedDecimal(new Decimal(Infinity))).toThrow(ComputedDecimalInvariantError);
    const smallestLegalRange = new Decimal(1)
      .div(new Decimal("9".repeat(64)))
      .mul(100);
    expect(serializeComputedDecimal(smallestLegalRange).length).toBeLessThanOrEqual(
      COMPUTED_DECIMAL_MAX_LENGTH,
    );
  });

  test("preserves exact sums across the full accepted source range", () => {
    const largest = "9".repeat(64);
    expect(sumDecimals(Array.from({ length: 15 }, () => largest))).toBe(
      (BigInt(largest) * 15n).toString(),
    );
    const fractional = `0.${"0".repeat(61)}1`;
    expect(sumDecimals([largest, fractional])).toBe(`${largest}.${"0".repeat(61)}1`);
  });

  test("selects the latest completed UTC quarter-hour and rejects invalid selectors", () => {
    expect(marketRegimeEvaluationStart(end + 1)).toBe(end - FIFTEEN_MINUTES_MS);
    expect(marketRegimeEvaluationStart(end + FIFTEEN_MINUTES_MS)).toBe(end);
    expect(() => marketRegimeEvaluationStart(-1)).toThrow(RangeError);
    expect(() => marketRegimeEvaluationStart(1.5)).toThrow(RangeError);
  });

  test("uses ascending one-based nearest rank without mutating values", () => {
    const values = [new Decimal(4), new Decimal(1), new Decimal(3), new Decimal(2)];
    expect(nearestRank(values, 0.95).toString()).toBe("4");
    expect(nearestRank(values, 0.5).toString()).toBe("2");
    expect(values.map(String)).toEqual(["4", "1", "3", "2"]);
    expect(() => nearestRank([], 0.95)).toThrow(RangeError);
  });

  test("requires closed, unique, minute-aligned rows and accepts unordered complete buckets", () => {
    const rows = [...baseline("BTCUSDT", MIN_BASELINE_SAMPLES), ...bucket("BTCUSDT", end)].reverse();
    expect(analyzeMarketRegime(rows, now).BTCUSDT.baselineSamples).toBe(MIN_BASELINE_SAMPLES);
    expect(analyzeMarketRegime(rows, now).BTCUSDT.evaluation).not.toBeNull();

    for (const mutate of [
      (candidate: MarketRegimeMinuteRow[]) => candidate.slice(1),
      (candidate: MarketRegimeMinuteRow[]) => [...candidate, candidate[0]!],
      (candidate: MarketRegimeMinuteRow[]) => candidate.map((row, index) => index === 0 ? { ...row, is_closed: false } : row),
      (candidate: MarketRegimeMinuteRow[]) => candidate.map((row, index) => index === 0 ? { ...row, open_time: row.open_time + 1 } : row),
    ]) {
      const invalid = [...baseline("BTCUSDT", MIN_BASELINE_SAMPLES), ...mutate(bucket("BTCUSDT", end))];
      expect(analyzeMarketRegime(invalid, now).BTCUSDT.evaluation).toBeNull();
    }
  });

  test("uses first open, interior extrema, and exact quote-volume sum", () => {
    const evaluation = bucket("BTCUSDT", end, {
      open: "200",
      high: "201",
      low: "199",
      quote_volume: "0.1",
    });
    evaluation[7] = { ...evaluation[7]!, high: "240", low: "160", quote_volume: "0.2" };
    const result = analyzeMarketRegime([...baseline("BTCUSDT", MIN_BASELINE_SAMPLES), ...evaluation], now).BTCUSDT.evaluation!;
    expect(result.rangePercent.toString()).toBe("40");
    expect(result.quoteVolume.toString()).toBe("1.6");
  });

  test("uses only the 672 fixed baseline slots and enforces the 600 sample floor", () => {
    expect(analyzeMarketRegime([...baseline("BTCUSDT", 599), ...bucket("BTCUSDT", end)], now).BTCUSDT.regime).toBeNull();
    expect(analyzeMarketRegime([...baseline("BTCUSDT", 600), ...bucket("BTCUSDT", end)], now).BTCUSDT.baselineSamples).toBe(600);
    expect(analyzeMarketRegime([...baseline("BTCUSDT"), ...bucket("BTCUSDT", end)], now).BTCUSDT.baselineSamples).toBe(672);
  });

  test("uses strict threshold comparison for all regime combinations and isolates symbols", () => {
    const stable = baseline("BTCUSDT", MIN_BASELINE_SAMPLES);
    const normal = analyzeMarketRegime([...stable, ...bucket("BTCUSDT", end)], now).BTCUSDT;
    const rangeWatch = analyzeMarketRegime([...stable, ...bucket("BTCUSDT", end, { high: "102", low: "98" })], now).BTCUSDT;
    const volumeWatch = analyzeMarketRegime([...stable, ...bucket("BTCUSDT", end, { quote_volume: "11" })], now).BTCUSDT;
    const abnormal = analyzeMarketRegime([...stable, ...bucket("BTCUSDT", end, { high: "102", low: "98", quote_volume: "11" })], now).BTCUSDT;
    expect([normal.regime, rangeWatch.regime, volumeWatch.regime, abnormal.regime]).toEqual(["NORMAL", "WATCH", "WATCH", "ABNORMAL"]);
    expect(normal.rangeExceedsP95).toBeFalse();
    expect(analyzeMarketRegime([...stable, ...bucket("ETHUSDT", end)], now).ETHUSDT.baselineSamples).toBe(0);
  });

  test("does not mutate input rows", () => {
    const rows = [...baseline("BTCUSDT", MIN_BASELINE_SAMPLES), ...bucket("BTCUSDT", end)];
    const before = JSON.stringify(rows);
    analyzeMarketRegime(rows, now);
    expect(JSON.stringify(rows)).toBe(before);
  });
});
