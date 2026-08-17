import { describe, expect, test } from "bun:test";

import {
  aggregateMinuteCandles,
  chartBucketStart,
  type MinuteCandleRow,
} from "../../src/shared/candle-aggregation";
import {
  ChartIntervalSchema,
  ChartIntervals,
} from "../../src/shared/contracts";

const MINUTE_MS = 60_000;

function row(
  openTime: number,
  overrides: Partial<MinuteCandleRow> = {},
): MinuteCandleRow {
  return {
    symbol: "BTCUSDT",
    open_time: openTime,
    close_time: openTime + MINUTE_MS - 1,
    open: "10",
    high: "12",
    low: "9",
    close: "11",
    base_volume: "1.25",
    quote_volume: "13.75",
    trade_count: 2,
    is_closed: 1,
    source: "REST",
    ...overrides,
  };
}

describe("chart interval contract", () => {
  test("supports every dashboard interval", () => {
    expect(ChartIntervals).toEqual([
      "1m",
      "5m",
      "15m",
      "30m",
      "1h",
      "4h",
      "1d",
      "1w",
    ]);

    for (const interval of ChartIntervals) {
      expect(ChartIntervalSchema.parse(interval)).toBe(interval);
    }
    expect(ChartIntervalSchema.safeParse("2h").success).toBeFalse();
  });

  test("aligns daily buckets to UTC midnight and weekly buckets to Monday", () => {
    const wednesday = Date.UTC(2025, 0, 8, 12, 34);

    expect(chartBucketStart(wednesday, "1d")).toBe(
      Date.UTC(2025, 0, 8),
    );
    expect(chartBucketStart(wednesday, "1w")).toBe(
      Date.UTC(2025, 0, 6),
    );
  });
});

describe("minute candle aggregation", () => {
  test("aggregates complete OHLCV buckets without floating-point loss", () => {
    const start = Date.UTC(2025, 0, 1);
    const rows = [
      row(start, { open: "10", high: "12", low: "9", close: "11" }),
      row(start + MINUTE_MS, {
        open: "11",
        high: "15",
        low: "10",
        close: "14",
      }),
      row(start + 2 * MINUTE_MS, {
        open: "14",
        high: "14.5",
        low: "8",
        close: "9",
      }),
      row(start + 3 * MINUTE_MS, {
        open: "9",
        high: "13",
        low: "8.5",
        close: "12",
      }),
      row(start + 4 * MINUTE_MS, {
        open: "12",
        high: "14",
        low: "11",
        close: "13",
      }),
    ];

    expect(aggregateMinuteCandles(rows, "5m", start + 5 * MINUTE_MS)).toEqual([
      {
        symbol: "BTCUSDT",
        interval: "5m",
        start: new Date(start).toISOString(),
        end: new Date(start + 5 * MINUTE_MS - 1).toISOString(),
        open: "10",
        high: "15",
        low: "8",
        close: "13",
        baseVolume: "6.25",
        quoteVolume: "68.75",
        tradeCount: "10",
        isClosed: true,
        source: "AGGREGATED",
      },
    ]);
  });

  test("omits incomplete historical buckets but returns the forming bucket", () => {
    const start = Date.UTC(2025, 0, 1);
    const currentBucket = start + 5 * MINUTE_MS;
    const rows = [
      row(start),
      row(start + MINUTE_MS),
      row(currentBucket, { source: "WS" }),
      row(currentBucket + MINUTE_MS, { is_closed: 0, source: "WS" }),
    ];

    const candles = aggregateMinuteCandles(
      rows,
      "5m",
      currentBucket + 2 * MINUTE_MS,
    );

    expect(candles).toHaveLength(1);
    expect(candles[0]).toMatchObject({
      interval: "5m",
      start: new Date(currentBucket).toISOString(),
      isClosed: false,
      source: "AGGREGATED",
      baseVolume: "2.5",
    });
  });

  test("preserves one-minute provenance and values", () => {
    const start = Date.UTC(2025, 0, 1);
    const candles = aggregateMinuteCandles(
      [
        row(start, {
          open: "10.000",
          base_volume: "1.250",
          source: "WS",
        }),
      ],
      "1m",
      start + MINUTE_MS,
    );

    expect(candles[0]).toMatchObject({
      interval: "1m",
      open: "10.000",
      baseVolume: "1.250",
      source: "WS",
      isClosed: true,
    });
  });
});
