import type { CandleDto } from "./api";
import {
  ChartIntervalMinutes,
  type ChartInterval,
  type MarketSymbol,
} from "./contracts";
import { compareDecimals, sumDecimals } from "./decimal";
import { MINUTE_MS, minuteOpen } from "./time";

const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_ALIGNMENT_OFFSET_MS = 3 * DAY_MS;
const MAX_CHART_CANDLES = 1_441;
const MAX_RAW_MINUTES = 100_000;

export type MinuteCandleRow = {
  symbol: MarketSymbol;
  open_time: number;
  close_time: number;
  open: string;
  high: string;
  low: string;
  close: string;
  base_volume: string;
  quote_volume: string;
  trade_count: number;
  is_closed: number;
  source: "REST" | "WS";
};

function intervalMilliseconds(interval: ChartInterval): number {
  return ChartIntervalMinutes[interval] * MINUTE_MS;
}

export function chartBucketStart(
  timestamp: number,
  interval: ChartInterval,
): number {
  const duration = intervalMilliseconds(interval);

  if (interval === "1w") {
    return (
      Math.floor((timestamp + WEEK_ALIGNMENT_OFFSET_MS) / duration) * duration -
      WEEK_ALIGNMENT_OFFSET_MS
    );
  }

  return Math.floor(timestamp / duration) * duration;
}

export function chartWindowStart(now: number, interval: ChartInterval): number {
  const currentBucket = chartBucketStart(now, interval);
  const requestedMinutes = ChartIntervalMinutes[interval] * 1_440;
  const boundedMinutes = Math.min(requestedMinutes, MAX_RAW_MINUTES);
  return currentBucket - boundedMinutes * MINUTE_MS;
}

function isCompleteBucket(
  rows: MinuteCandleRow[],
  bucketStart: number,
  expectedMinutes: number,
): boolean {
  if (rows.length !== expectedMinutes || rows.some((row) => !row.is_closed)) {
    return false;
  }

  return rows.every(
    (row, index) => row.open_time === bucketStart + index * MINUTE_MS,
  );
}

function highest(values: string[]): string {
  return values.reduce((result, value) =>
    compareDecimals(value, result) > 0 ? value : result,
  );
}

function lowest(values: string[]): string {
  return values.reduce((result, value) =>
    compareDecimals(value, result) < 0 ? value : result,
  );
}

function aggregateBucket(
  rows: MinuteCandleRow[],
  interval: ChartInterval,
  bucketStart: number,
  currentMinute: number,
): CandleDto | null {
  const expectedMinutes = ChartIntervalMinutes[interval];
  const duration = intervalMilliseconds(interval);
  const bucketEnd = bucketStart + duration;
  const complete = isCompleteBucket(rows, bucketStart, expectedMinutes);
  const isCurrentBucket = bucketEnd > currentMinute;

  if (!complete && !isCurrentBucket) return null;

  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last) return null;

  return {
    symbol: first.symbol,
    interval,
    start: new Date(bucketStart).toISOString(),
    end: new Date(bucketEnd - 1).toISOString(),
    open: first.open,
    high: highest(rows.map((row) => row.high)),
    low: lowest(rows.map((row) => row.low)),
    close: last.close,
    baseVolume:
      interval === "1m"
        ? first.base_volume
        : sumDecimals(rows.map((row) => row.base_volume)),
    quoteVolume:
      interval === "1m"
        ? first.quote_volume
        : sumDecimals(rows.map((row) => row.quote_volume)),
    tradeCount: rows
      .reduce((total, row) => total + BigInt(row.trade_count), 0n)
      .toString(),
    isClosed: complete && bucketEnd <= currentMinute,
    source: interval === "1m" ? first.source : "AGGREGATED",
  };
}

export function aggregateMinuteCandles(
  rows: MinuteCandleRow[],
  interval: ChartInterval,
  now: number,
): CandleDto[] {
  const sortedRows = [...rows].sort(
    (left, right) => left.open_time - right.open_time,
  );
  const buckets = new Map<number, MinuteCandleRow[]>();

  for (const row of sortedRows) {
    const bucketStart = chartBucketStart(row.open_time, interval);
    const bucket = buckets.get(bucketStart);
    if (bucket) bucket.push(row);
    else buckets.set(bucketStart, [row]);
  }

  const currentMinute = minuteOpen(now);
  const candles: CandleDto[] = [];

  for (const [bucketStart, bucketRows] of buckets) {
    const candle = aggregateBucket(
      bucketRows,
      interval,
      bucketStart,
      currentMinute,
    );
    if (candle) candles.push(candle);
  }

  return candles.slice(-MAX_CHART_CANDLES);
}
