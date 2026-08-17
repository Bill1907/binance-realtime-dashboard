import { openDatabase } from "@/src/db/open";
import type { CandleDto } from "@/src/shared/api";
import {
  aggregateMinuteCandles,
  chartBucketStart,
  type MinuteCandleRow,
} from "@/src/shared/candle-aggregation";
import {
  BackfillIntervals,
  CANDLE_PAGE_SIZE,
  ChartIntervalMinutes,
  ChartIntervalSchema,
  ChartIntervals,
  MAX_CANDLE_PAGE_SIZE,
  SymbolSchema,
  type BackfillInterval,
  type ChartInterval,
  type MarketSymbol,
} from "@/src/shared/contracts";
import { MINUTE_MS, minuteOpen } from "@/src/shared/time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
};
const historicalIntervals = new Set<string>(BackfillIntervals);

type HistoricalCandleRow = {
  symbol: MarketSymbol;
  interval: BackfillInterval;
  open_time: number;
  close_time: number;
  open: string;
  high: string;
  low: string;
  close: string;
  base_volume: string;
  quote_volume: string;
  trade_count: number;
};

function error(code: string, message: string, status: number) {
  return Response.json(
    { error: { code, message }, asOf: new Date().toISOString() },
    { status, headers },
  );
}

function parseLimit(value: string | null): number | null {
  if (value === null) return CANDLE_PAGE_SIZE;
  if (!/^\d+$/.test(value)) return null;

  const limit = Number(value);
  return limit >= 1 && limit <= MAX_CANDLE_PAGE_SIZE ? limit : null;
}

function parseBefore(value: string | null): number | null | undefined {
  if (value === null) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isSafeInteger(timestamp) &&
    timestamp >= 0 &&
    new Date(timestamp).toISOString() === value
    ? timestamp
    : null;
}

function isHistoricalInterval(
  interval: ChartInterval,
): interval is BackfillInterval {
  return historicalIntervals.has(interval);
}

function mapHistoricalCandle(row: HistoricalCandleRow): CandleDto {
  return {
    symbol: row.symbol,
    interval: row.interval,
    start: new Date(row.open_time).toISOString(),
    end: new Date(row.close_time).toISOString(),
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    baseVolume: row.base_volume,
    quoteVolume: row.quote_volume,
    tradeCount: String(row.trade_count),
    isClosed: true,
    source: "REST",
  };
}

function mergeCandles(
  historical: HistoricalCandleRow[],
  aggregated: CandleDto[],
  limit: number,
): CandleDto[] {
  const candles = new Map<string, CandleDto>();
  for (const row of historical) {
    const candle = mapHistoricalCandle(row);
    candles.set(candle.start, candle);
  }
  for (const candle of aggregated) {
    candles.set(candle.start, candle);
  }
  return [...candles.values()]
    .sort((left, right) => Date.parse(left.start) - Date.parse(right.start))
    .slice(-limit);
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const symbol = SymbolSchema.safeParse(params.get("symbol"));
  if (!symbol.success) {
    return error(
      "invalid_symbol",
      "symbol must be BTCUSDT or ETHUSDT",
      400,
    );
  }

  const interval = ChartIntervalSchema.safeParse(
    params.get("interval") ?? "1m",
  );
  if (!interval.success) {
    return error(
      "invalid_interval",
      `interval must be one of ${ChartIntervals.join(", ")}`,
      400,
    );
  }

  const limit = parseLimit(params.get("limit"));
  if (limit === null) {
    return error(
      "invalid_limit",
      `limit must be an integer between 1 and ${MAX_CANDLE_PAGE_SIZE}`,
      400,
    );
  }

  const before = parseBefore(params.get("before"));
  if (before === null) {
    return error("invalid_cursor", "before must be an ISO timestamp", 400);
  }
  if (
    before !== undefined &&
    chartBucketStart(before, interval.data) !== before
  ) {
    return error(
      "invalid_cursor",
      "before must match the selected interval boundary",
      400,
    );
  }
  const now = Date.now();
  if (
    before !== undefined &&
    before > chartBucketStart(now, interval.data)
  ) {
    return error(
      "invalid_cursor",
      "before cannot be later than the current interval boundary",
      400,
    );
  }

  let database: ReturnType<typeof openDatabase> | undefined;
  try {
    database = openDatabase({ mode: "reader" });
    const currentMinute = minuteOpen(now);
    const currentBucket = chartBucketStart(now, interval.data);
    const duration = ChartIntervalMinutes[interval.data] * MINUTE_MS;
    const historical = isHistoricalInterval(interval.data);

    const snapshot = database.sqlite.transaction(() => {
      const sequence = database!.sqlite
        .query("SELECT sequence FROM change_sequence WHERE id = 1")
        .get() as { sequence: number } | null;
      if (!sequence) throw new Error("missing change sequence");

      let minuteRows: MinuteCandleRow[] = [];
      if (!historical || before === undefined) {
        const upperExclusive = before ?? currentMinute + MINUTE_MS;
        const reference = before ?? currentBucket;
        const start = historical
          ? currentBucket
          : reference - limit * duration;

        minuteRows = database!.sqlite
          .query(
            `SELECT symbol, open_time, close_time, open, high, low, close,
                    base_volume, quote_volume, trade_count, is_closed, source
               FROM candles
              WHERE symbol = ? AND open_time >= ? AND open_time < ?
              ORDER BY open_time ASC
              LIMIT 100001`,
          )
          .all(symbol.data, start, upperExclusive) as MinuteCandleRow[];
      }

      const historicalRows = historical
        ? (database!.sqlite
            .query(
              `SELECT symbol, interval, open_time, close_time, open, high, low,
                      close, base_volume, quote_volume, trade_count
                 FROM historical_candles
                WHERE symbol = ? AND interval = ? AND open_time < ?
                ORDER BY open_time DESC
                LIMIT ?`,
            )
            .all(
              symbol.data,
              interval.data,
              before ?? currentBucket,
              limit,
            ) as HistoricalCandleRow[]).reverse()
        : [];

      return {
        minuteRows,
        historicalRows,
        sequence: sequence.sequence,
      };
    })();

    const aggregated = aggregateMinuteCandles(
      snapshot.minuteRows,
      interval.data,
      now,
    );
    const data = mergeCandles(snapshot.historicalRows, aggregated, limit);

    return Response.json(
      {
        data,
        asOf: new Date(now).toISOString(),
        sequence: snapshot.sequence,
      },
      { headers },
    );
  } catch (cause) {
    console.error("api.candles.failed", {
      message:
        cause instanceof Error ? cause.message.slice(0, 160) : "unknown",
    });
    return error(
      "database_unavailable",
      "Dashboard data is temporarily unavailable",
      503,
    );
  } finally {
    database?.close();
  }
}
