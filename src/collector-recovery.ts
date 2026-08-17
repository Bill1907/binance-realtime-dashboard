import { CANDLE_INTERVAL_MS, SUPPORTED_SYMBOLS } from "./db/schema";
import type { OpenDatabase } from "./db/open";
import type { BinanceClient } from "./collector-binance";
import type { CollectorWriter } from "./collector-writer";
import type { MarketSymbol } from "./shared/contracts";
import { coalesceMissingMinutes, latestClosedBoundary } from "./shared/time";

export class RecoveryAborted extends Error {
  constructor() {
    super("recovery aborted");
    this.name = "RecoveryAborted";
  }
}
export class Recovery {
  constructor(
    private readonly database: OpenDatabase,
    private readonly client: BinanceClient,
    private readonly writer: CollectorWriter,
    private readonly signal: AbortSignal,
    private readonly hours: number,
  ) {}
  private cancelled() {
    if (this.signal.aborted) throw new RecoveryAborted();
  }
  private mutate(work: () => void) {
    this.writer.transaction(work);
  }

  async run(symbol: MarketSymbol): Promise<number> {
    this.cancelled();
    let boundary = latestClosedBoundary();
    let target = boundary - CANDLE_INTERVAL_MS;
    const row = this.database.sqlite
      .query(
        "SELECT MIN(c.open_time) first,s.recovery_scan_cursor cursor,s.backfill_completed_at completed FROM collector_symbol_state s LEFT JOIN candles c ON c.symbol=s.symbol AND c.is_closed=1 WHERE s.symbol=?",
      )
      .get(symbol) as {
      first: number | null;
      cursor: number | null;
      completed: number | null;
    };
    const initialStart = boundary - this.hours * 3_600_000;
    const durableStart =
      row.first === null ? initialStart : Math.min(row.first, initialStart);
    const scanStart =
      row.completed === null &&
      row.cursor !== null &&
      row.cursor >= durableStart &&
      row.cursor <= target
        ? row.cursor
        : durableStart;
    let recovered = 0;
    const started = Date.now();
    this.mutate(() => {
      this.database.sqlite
        .query(
          "UPDATE collector_symbol_state SET backfill_started_at=?,backfill_target_open_time=?,backfill_reached_open_time=NULL,backfill_completed_at=NULL,recovery_scan_cursor=?,recovered_count=0,updated_at=? WHERE symbol=?",
        )
        .run(started, target, scanStart, started, symbol);
      this.database.sqlite
        .query(
          "INSERT INTO pipeline_events(created_at,severity,code,symbol,message,details_json) VALUES(?,?,?,?,?,NULL)",
        )
        .run(
          started,
          "INFO",
          row.first === null
            ? "INITIAL_BACKFILL_STARTED"
            : "RECOVERY_BACKFILL_STARTED",
          symbol,
          `${symbol} recovery started`,
        );
      this.database.sqlite
        .query(
          "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
        )
        .run(started);
    });
    try {
      let cursor = scanStart;
      while (true) {
        for (
          let chunkStart = cursor;
          chunkStart <= target;
          chunkStart += 10_000 * CANDLE_INTERVAL_MS
        ) {
          this.cancelled();
          const chunkEnd = Math.min(
            target,
            chunkStart + 9_999 * CANDLE_INTERVAL_MS,
          );
          const rows = this.database.sqlite
            .query(
              "SELECT open_time FROM candles WHERE symbol=? AND is_closed=1 AND open_time BETWEEN ? AND ?",
            )
            .all(symbol, chunkStart, chunkEnd) as Array<{ open_time: number }>;
          const present = new Set(rows.map((item) => item.open_time));
          const missing: number[] = [];
          for (let at = chunkStart; at <= chunkEnd; at += CANDLE_INTERVAL_MS)
            if (!present.has(at)) missing.push(at);
          for (const range of coalesceMissingMinutes(missing))
            recovered += await this.fill(
              symbol,
              range.from,
              range.to - CANDLE_INTERVAL_MS,
            );
          this.cancelled();
          cursor = chunkEnd + CANDLE_INTERVAL_MS;
          this.mutate(() =>
            this.database.sqlite
              .query(
                "UPDATE collector_symbol_state SET recovery_scan_cursor=?,backfill_reached_open_time=?,recovered_count=?,updated_at=? WHERE symbol=?",
              )
              .run(cursor, chunkEnd, recovered, Date.now(), symbol),
          );
        }
        this.cancelled();
        boundary = latestClosedBoundary();
        const newerTarget = boundary - CANDLE_INTERVAL_MS;
        if (newerTarget <= target) break;
        target = newerTarget;
        this.mutate(() =>
          this.database.sqlite
            .query(
              "UPDATE collector_symbol_state SET backfill_target_open_time=?,updated_at=? WHERE symbol=?",
            )
            .run(target, Date.now(), symbol),
        );
      }
      this.cancelled();
      this.mutate(() => {
        const done = Date.now();
        this.database.sqlite
          .query(
            "UPDATE collector_symbol_state SET backfill_completed_at=?,backfill_reached_open_time=?,recovered_count=?,updated_at=? WHERE symbol=?",
          )
          .run(done, target, recovered, done, symbol);
        this.database.sqlite
          .query(
            "INSERT INTO pipeline_events(created_at,severity,code,symbol,message,details_json) VALUES(?,?,?,?,?,NULL)",
          )
          .run(
            done,
            "INFO",
            "BACKFILL_COMPLETED",
            symbol,
            `${symbol} recovered=${recovered}`,
          );
        this.database.sqlite
          .query(
            "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
          )
          .run(done);
      });
      return recovered;
    } catch (error) {
      if (error instanceof RecoveryAborted || this.signal.aborted)
        throw new RecoveryAborted();
      const message = String(error).slice(0, 1024);
      this.mutate(() => {
        const failed = Date.now();
        this.database.sqlite
          .query(
            "UPDATE collector_symbol_state SET updated_at=? WHERE symbol=?",
          )
          .run(failed, symbol);
        this.database.sqlite
          .query(
            "INSERT INTO pipeline_events(created_at,severity,code,symbol,message,details_json) VALUES(?,?,?,?,?,NULL)",
          )
          .run(failed, "ERROR", "BACKFILL_FAILED", symbol, message);
        this.database.sqlite
          .query(
            "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
          )
          .run(failed);
      });
      throw error;
    }
  }
  private async fill(symbol: MarketSymbol, from: number, to: number) {
    let recovered = 0;
    for (let start = from; start <= to; ) {
      this.cancelled();
      const end = Math.min(to, start + 999 * CANDLE_INTERVAL_MS);
      const page = await this.client.klines(
        symbol,
        start,
        end + CANDLE_INTERVAL_MS - 1,
        this.signal,
      );
      this.cancelled();
      if (page.length !== Math.floor((end - start) / CANDLE_INTERVAL_MS) + 1)
        throw new Error(`sparse Binance kline page for ${symbol} at ${start}`);
      for (let index = 0; index < page.length; index++) {
        const candle = page[index]!;
        if (candle.openTime !== start + index * CANDLE_INTERVAL_MS)
          throw new Error("Binance kline page has missing or unordered minute");
        if (this.writer.write(candle)) recovered++;
      }
      start = end + CANDLE_INTERVAL_MS;
    }
    return recovered;
  }
  async all() {
    while (true) {
      for (const symbol of SUPPORTED_SYMBOLS) {
        this.cancelled();
        await this.run(symbol);
      }
      this.cancelled();
      const target = latestClosedBoundary() - CANDLE_INTERVAL_MS;
      const rows = this.database.sqlite
        .query(
          "SELECT symbol,backfill_reached_open_time reached FROM collector_symbol_state WHERE symbol IN ('BTCUSDT','ETHUSDT')",
        )
        .all() as Array<{ symbol: string; reached: number | null }>;
      if (
        rows.length === SUPPORTED_SYMBOLS.length &&
        rows.every((row) => row.reached !== null && row.reached >= target)
      )
        return;
    }
  }
}
