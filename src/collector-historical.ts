import type { BinanceClient, HistoricalCandle } from "./collector-binance";
import type { CollectorWriter } from "./collector-writer";
import type { OpenDatabase } from "./db/open";
import {
  BackfillIntervals,
  ChartIntervalMinutes,
  Symbols,
  type BackfillInterval,
  type MarketSymbol,
} from "./shared/contracts";
import { compareDecimals, decimal } from "./shared/decimal";
import { MINUTE_MS } from "./shared/time";
import { chartBucketStart } from "./shared/candle-aggregation";

export const HISTORICAL_CANDLE_COUNT = 1_000;

type ExistingCandle = {
  open: string;
  high: string;
  low: string;
  close: string;
  base_volume: string;
  quote_volume: string;
  trade_count: number;
  close_time: number;
};

function validateCandle(candle: HistoricalCandle): void {
  const duration = ChartIntervalMinutes[candle.interval] * MINUTE_MS;
  if (candle.closeTime !== candle.openTime + duration - 1) {
    throw new Error(`invalid ${candle.interval} candle bounds`);
  }
  if (
    !decimal(candle.open).isPositive() ||
    !decimal(candle.high).isPositive() ||
    !decimal(candle.low).isPositive() ||
    !decimal(candle.close).isPositive() ||
    decimal(candle.baseVolume).isNegative() ||
    decimal(candle.quoteVolume).isNegative()
  ) {
    throw new Error(`invalid ${candle.interval} OHLC or volume`);
  }
  if (
    compareDecimals(candle.low, candle.high) > 0 ||
    compareDecimals(candle.low, candle.open) > 0 ||
    compareDecimals(candle.low, candle.close) > 0 ||
    compareDecimals(candle.open, candle.high) > 0 ||
    compareDecimals(candle.close, candle.high) > 0
  ) {
    throw new Error(`invalid ${candle.interval} OHLC ordering`);
  }
}

function sameCandle(
  existing: ExistingCandle,
  candle: HistoricalCandle,
): boolean {
  return (
    existing.open === candle.open &&
    existing.high === candle.high &&
    existing.low === candle.low &&
    existing.close === candle.close &&
    existing.base_volume === candle.baseVolume &&
    existing.quote_volume === candle.quoteVolume &&
    existing.trade_count === candle.tradeCount &&
    existing.close_time === candle.closeTime
  );
}

function validateClosedSeries(
  candles: HistoricalCandle[],
  interval: BackfillInterval,
  expectedLastOpenTime: number,
): void {
  if (candles.length === 0)
    throw new Error(`empty ${interval} historical kline page`);
  const duration = ChartIntervalMinutes[interval] * MINUTE_MS;
  candles.forEach(validateCandle);
  if (candles.at(-1)!.openTime !== expectedLastOpenTime)
    throw new Error(`incomplete latest closed ${interval} history`);
  for (let index = 1; index < candles.length; index++)
    if (
      candles[index]!.openTime !==
      candles[index - 1]!.openTime + duration
    )
      throw new Error(`non-contiguous ${interval} historical kline page`);
}

export class HistoricalBackfill {
  constructor(
    private readonly database: OpenDatabase,
    private readonly client: BinanceClient,
    private readonly writer: CollectorWriter,
    private readonly signal: AbortSignal,
  ) {}

  private cancelled(): void {
    if (this.signal.aborted) throw new Error("historical backfill aborted");
  }

  async run(symbol: MarketSymbol, interval: BackfillInterval): Promise<number> {
    this.cancelled();
    const candles = await this.client.historicalKlines(
      symbol,
      interval,
      HISTORICAL_CANDLE_COUNT,
      this.signal,
    );
    this.cancelled();
    const duration = ChartIntervalMinutes[interval] * MINUTE_MS;
    const expectedOpenTime = chartBucketStart(Date.now(), interval) - duration;
    validateClosedSeries(candles, interval, expectedOpenTime);

    let inserted = 0;
    this.writer.transaction(() => {
      const select = this.database.sqlite.query(
        `SELECT open, high, low, close, base_volume, quote_volume,
                trade_count, close_time
           FROM historical_candles
          WHERE symbol = ? AND interval = ? AND open_time = ?`,
      );
      const insert = this.database.sqlite.query(
        `INSERT INTO historical_candles(
           symbol, interval, open_time, close_time, open, high, low, close,
           base_volume, quote_volume, trade_count, received_at, created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const candle of candles) {
        const existing = select.get(
          candle.symbol,
          candle.interval,
          candle.openTime,
        ) as ExistingCandle | null;
        if (existing) {
          if (!sameCandle(existing, candle)) {
            throw new Error(
              `conflicting REST ${candle.interval} candle at ${candle.openTime}`,
            );
          }
          continue;
        }

        insert.run(
          candle.symbol,
          candle.interval,
          candle.openTime,
          candle.closeTime,
          candle.open,
          candle.high,
          candle.low,
          candle.close,
          candle.baseVolume,
          candle.quoteVolume,
          candle.tradeCount,
          candle.receivedAt,
          candle.receivedAt,
          candle.receivedAt,
        );
        inserted += 1;
      }

      const now = Date.now();
      this.database.sqlite
        .query(
          `INSERT INTO pipeline_events(
             created_at, severity, code, symbol, message, details_json
           ) VALUES (?, 'INFO', 'HISTORICAL_BACKFILL_COMPLETED', ?, ?, NULL)`,
        )
        .run(
          now,
          symbol,
          `${symbol} ${interval} historical backfill stored=${inserted} total=${candles.length}`,
        );
      this.database.sqlite
        .query(
          "UPDATE change_sequence SET sequence = sequence + 1, committed_at = ? WHERE id = 1",
        )
        .run(now);
    });

    return inserted;
  }

  async refreshClosed(
    symbol: MarketSymbol,
    interval: BackfillInterval,
  ): Promise<number> {
    this.cancelled();
    const duration = ChartIntervalMinutes[interval] * MINUTE_MS;
    const expectedOpenTime = chartBucketStart(Date.now(), interval) - duration;
    const existing = this.database.sqlite
      .query(
        `SELECT open_time FROM historical_candles
          WHERE symbol=? AND interval=?
          ORDER BY open_time DESC LIMIT 1`,
      )
      .get(symbol, interval) as { open_time: number } | null;
    if (existing !== null && existing.open_time >= expectedOpenTime) return 0;

    let nextOpenTime =
      existing === null
        ? expectedOpenTime - (HISTORICAL_CANDLE_COUNT - 1) * duration
        : existing.open_time + duration;
    let inserted = 0;
    while (nextOpenTime <= expectedOpenTime) {
      const count = Math.min(
        HISTORICAL_CANDLE_COUNT,
        Math.floor((expectedOpenTime - nextOpenTime) / duration) + 1,
      );
      const expectedPageEnd = nextOpenTime + (count - 1) * duration;
      const candles = await this.client.historicalKlines(
        symbol,
        interval,
        count,
        this.signal,
        nextOpenTime,
      );
      this.cancelled();
      if (
        candles.length !== count ||
        candles[0]?.openTime !== nextOpenTime
      )
        throw new Error(`missing ${interval} historical kline page`);
      validateClosedSeries(candles, interval, expectedPageEnd);
      inserted += this.store(candles);
      nextOpenTime = expectedPageEnd + duration;
    }
    return inserted;
  }

  private store(candles: HistoricalCandle[]): number {
    if (candles.length === 0) return 0;
    candles.forEach(validateCandle);

    let inserted = 0;
    this.writer.transaction(() => {
      const select = this.database.sqlite.query(
        `SELECT open, high, low, close, base_volume, quote_volume,
                trade_count, close_time
           FROM historical_candles
          WHERE symbol = ? AND interval = ? AND open_time = ?`,
      );
      const insert = this.database.sqlite.query(
        `INSERT INTO historical_candles(
           symbol, interval, open_time, close_time, open, high, low, close,
           base_volume, quote_volume, trade_count, received_at, created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const candle of candles) {
        const existing = select.get(
          candle.symbol,
          candle.interval,
          candle.openTime,
        ) as ExistingCandle | null;
        if (existing) {
          if (!sameCandle(existing, candle))
            throw new Error(
              `conflicting REST ${candle.interval} candle at ${candle.openTime}`,
            );
          continue;
        }
        insert.run(
          candle.symbol, candle.interval, candle.openTime, candle.closeTime,
          candle.open, candle.high, candle.low, candle.close,
          candle.baseVolume, candle.quoteVolume, candle.tradeCount,
          candle.receivedAt, candle.receivedAt, candle.receivedAt,
        );
        inserted += 1;
      }
      if (inserted > 0) {
        const now = Date.now();
        this.database.sqlite
          .query(
            "UPDATE change_sequence SET sequence = sequence + 1, committed_at = ? WHERE id = 1",
          )
          .run(now);
      }
    });
    return inserted;
  }

  private complete = false;

  async all(): Promise<number> {
    if (this.complete) return 0;
    let inserted = 0;
    for (const symbol of Symbols)
      for (const interval of BackfillIntervals)
        inserted += await this.run(symbol, interval);
    this.complete = true;
    return inserted;
  }
}
