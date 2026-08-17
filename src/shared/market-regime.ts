import Decimal from "decimal.js";

import { decimal, sumDecimalValues } from "./decimal";
import { Symbols, type MarketSymbol } from "./contracts";

export const FIFTEEN_MINUTES_MS = 900_000;
export const BASELINE_CANDIDATE_COUNT = 672;
export const MIN_BASELINE_SAMPLES = 600;
const MINUTE_MS = 60_000;

export type MarketRegimeMinuteRow = {
  symbol: MarketSymbol;
  open_time: number;
  open: string;
  high: string;
  low: string;
  quote_volume: string;
  is_closed: boolean | number;
};

export type MarketRegimeBucket = {
  start: number;
  rangePercent: Decimal;
  quoteVolume: Decimal;
};

export type MarketRegime = "NORMAL" | "WATCH" | "ABNORMAL";

export type MarketRegimeAnalysis = {
  evaluationStart: number;
  evaluation: MarketRegimeBucket | null;
  baselineSamples: number;
  rangeP95: Decimal | null;
  quoteVolumeP95: Decimal | null;
  rangeExceedsP95: boolean | null;
  quoteVolumeExceedsP95: boolean | null;
  regime: MarketRegime | null;
};

export type MarketRegimeAnalysisBySymbol = Record<
  MarketSymbol,
  MarketRegimeAnalysis
>;

export function marketRegimeEvaluationStart(nowMs: number): number {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new RangeError("nowMs must be a non-negative safe integer");
  }

  return Math.floor(nowMs / FIFTEEN_MINUTES_MS) * FIFTEEN_MINUTES_MS - FIFTEEN_MINUTES_MS;
}

export function nearestRank(values: readonly Decimal[], percentile = 0.95): Decimal {
  if (!Number.isFinite(percentile) || percentile <= 0 || percentile > 1) {
    throw new RangeError("percentile must be greater than zero and at most one");
  }
  if (values.length === 0) {
    throw new RangeError("nearest rank requires at least one value");
  }

  const sorted = [...values].sort((left, right) => left.cmp(right));
  return sorted[Math.ceil(percentile * sorted.length) - 1]!;
}

function isClosed(row: MarketRegimeMinuteRow): boolean {
  return row.is_closed === true || row.is_closed === 1;
}

function aggregateCompleteBucket(
  rows: readonly MarketRegimeMinuteRow[],
  start: number,
): MarketRegimeBucket | null {
  if (rows.length !== 15) return null;

  const expectedTimes = new Set<number>();
  for (let minute = 0; minute < 15; minute += 1) {
    expectedTimes.add(start + minute * MINUTE_MS);
  }

  const byTime = new Map<number, MarketRegimeMinuteRow>();
  for (const row of rows) {
    if (!isClosed(row) || row.open_time % MINUTE_MS !== 0 || !expectedTimes.has(row.open_time) || byTime.has(row.open_time)) {
      return null;
    }
    byTime.set(row.open_time, row);
  }
  if (byTime.size !== 15) return null;

  const ordered = [...byTime.values()].sort(
    (left, right) => left.open_time - right.open_time,
  );
  const first = ordered[0]!;
  const open = decimal(first.open);
  if (open.isZero()) return null;

  let high = decimal(first.high);
  let low = decimal(first.low);
  for (const row of ordered) {
    const rowHigh = decimal(row.high);
    const rowLow = decimal(row.low);
    if (rowHigh.greaterThan(high)) high = rowHigh;
    if (rowLow.lessThan(low)) low = rowLow;
  }

  return {
    start,
    rangePercent: high.minus(low).div(open).mul(100),
    quoteVolume: sumDecimalValues(
      ordered.map((row) => row.quote_volume),
    ),
  };
}

function analyzeSymbol(
  rows: readonly MarketRegimeMinuteRow[],
  evaluationStart: number,
): MarketRegimeAnalysis {
  const buckets = new Map<number, MarketRegimeMinuteRow[]>();
  const earliest = evaluationStart - BASELINE_CANDIDATE_COUNT * FIFTEEN_MINUTES_MS;

  for (const row of rows) {
    if (row.open_time < earliest || row.open_time >= evaluationStart + FIFTEEN_MINUTES_MS) continue;
    const bucketStart = Math.floor(row.open_time / FIFTEEN_MINUTES_MS) * FIFTEEN_MINUTES_MS;
    const bucket = buckets.get(bucketStart);
    if (bucket) bucket.push(row);
    else buckets.set(bucketStart, [row]);
  }

  const evaluation = aggregateCompleteBucket(
    buckets.get(evaluationStart) ?? [],
    evaluationStart,
  );
  const baseline: MarketRegimeBucket[] = [];
  for (let index = 1; index <= BASELINE_CANDIDATE_COUNT; index += 1) {
    const start = evaluationStart - index * FIFTEEN_MINUTES_MS;
    const bucket = aggregateCompleteBucket(buckets.get(start) ?? [], start);
    if (bucket) baseline.push(bucket);
  }

  if (!evaluation || baseline.length < MIN_BASELINE_SAMPLES) {
    return {
      evaluationStart,
      evaluation,
      baselineSamples: baseline.length,
      rangeP95: null,
      quoteVolumeP95: null,
      rangeExceedsP95: null,
      quoteVolumeExceedsP95: null,
      regime: null,
    };
  }

  const rangeP95 = nearestRank(baseline.map((bucket) => bucket.rangePercent));
  const quoteVolumeP95 = nearestRank(baseline.map((bucket) => bucket.quoteVolume));
  const rangeExceedsP95 = evaluation.rangePercent.greaterThan(rangeP95);
  const quoteVolumeExceedsP95 = evaluation.quoteVolume.greaterThan(quoteVolumeP95);

  return {
    evaluationStart,
    evaluation,
    baselineSamples: baseline.length,
    rangeP95,
    quoteVolumeP95,
    rangeExceedsP95,
    quoteVolumeExceedsP95,
    regime:
      rangeExceedsP95 && quoteVolumeExceedsP95
        ? "ABNORMAL"
        : rangeExceedsP95 || quoteVolumeExceedsP95
          ? "WATCH"
          : "NORMAL",
  };
}

export function analyzeMarketRegime(
  rows: readonly MarketRegimeMinuteRow[],
  nowMs: number,
): MarketRegimeAnalysisBySymbol {
  const evaluationStart = marketRegimeEvaluationStart(nowMs);
  return Object.fromEntries(
    Symbols.map((symbol) => [
      symbol,
      analyzeSymbol(
        rows.filter((row) => row.symbol === symbol),
        evaluationStart,
      ),
    ]),
  ) as MarketRegimeAnalysisBySymbol;
}
