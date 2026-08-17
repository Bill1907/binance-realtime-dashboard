import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BinanceClient } from "../../src/collector-binance";
import {
  HISTORICAL_CANDLE_COUNT,
  HistoricalBackfill,
} from "../../src/collector-historical";
import { CollectorState } from "../../src/collector-state";
import { CollectorWriter } from "../../src/collector-writer";
import { migrateDatabase } from "../../src/db/migrate";
import { openDatabase } from "../../src/db/open";
import {
  BackfillIntervals,
  ChartIntervalMinutes,
  Symbols,
  type BackfillInterval,
} from "../../src/shared/contracts";
import { MINUTE_MS } from "../../src/shared/time";
import {
  startFakeBinance,
  type FakeKline,
} from "../fixtures/fake-binance";

const NOW = Date.UTC(2026, 7, 17);
const directories: string[] = [];
const servers: Array<ReturnType<typeof startFakeBinance>> = [];

function intervalRows(
  interval: BackfillInterval,
  futureCount = 0,
): FakeKline[] {
  const duration = ChartIntervalMinutes[interval] * MINUTE_MS;
  const start = NOW - HISTORICAL_CANDLE_COUNT * duration;
  return Array.from(
    { length: HISTORICAL_CANDLE_COUNT + futureCount },
    (_, index) => {
    const openTime = start + index * duration;
    return [
      openTime,
      "100",
      "110",
      "90",
      "105",
      "12.5",
      openTime + duration - 1,
      "1280.5",
      42,
      "0",
      "0",
      "0",
    ];
    },
  );
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("higher timeframe historical backfill", () => {
  test("rejects an internally gapped initial native history page", async () => {
    const directory = mkdtempSync(join(tmpdir(), "historical-gap-"));
    directories.push(directory);
    const path = join(directory, "market.sqlite");
    migrateDatabase(path);
    const rows = intervalRows("4h");
    rows.splice(500, 1);
    const server = startFakeBinance({
      historicalCandles: {
        "4h": { BTCUSDT: rows },
      },
    });
    servers.push(server);
    const database = openDatabase({ mode: "collector", databaseUrl: path });
    const state = new CollectorState(database);
    state.acquire();
    const backfill = new HistoricalBackfill(
      database,
      new BinanceClient(server.url, "ws://127.0.0.1"),
      new CollectorWriter(database, state),
      new AbortController().signal,
    );
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
      await expect(backfill.run("BTCUSDT", "4h")).rejects.toThrow(
        "non-contiguous",
      );
    } finally {
      Date.now = realNow;
      state.release();
      database.close();
    }
  });

  test("stores deep closed-candle history per symbol and interval once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "historical-backfill-"));
    directories.push(directory);
    const path = join(directory, "market.sqlite");
    migrateDatabase(path);
    const database = openDatabase({ mode: "collector", databaseUrl: path });
    const server = startFakeBinance({
      historicalCandles: Object.fromEntries(
        BackfillIntervals.map((interval) => [
          interval,
          Object.fromEntries(Symbols.map((symbol) => [symbol, intervalRows(interval)])),
        ]),
      ),
    });
    servers.push(server);

    const state = new CollectorState(database);
    state.acquire();
    const writer = new CollectorWriter(database, state);
    const backfill = new HistoricalBackfill(
      database,
      new BinanceClient(server.url, "ws://127.0.0.1"),
      writer,
      new AbortController().signal,
    );
    const realNow = Date.now;
    Date.now = () => NOW;

    try {
      expect(await backfill.all()).toBe(
        Symbols.length * BackfillIntervals.length * HISTORICAL_CANDLE_COUNT,
      );
      expect(await backfill.all()).toBe(0);
    } finally {
      Date.now = realNow;
    }

    expect(
      database.sqlite
        .query("SELECT COUNT(*) count FROM historical_candles")
        .get(),
    ).toEqual({
      count:
        Symbols.length * BackfillIntervals.length * HISTORICAL_CANDLE_COUNT,
    });
    expect(server.requests).toHaveLength(6);
    expect(
      server.requests.map(({ interval, limit }) => ({ interval, limit })),
    ).toEqual([
      { interval: "4h", limit: "1000" },
      { interval: "1d", limit: "1000" },
      { interval: "1w", limit: "1000" },
      { interval: "4h", limit: "1000" },
      { interval: "1d", limit: "1000" },
      { interval: "1w", limit: "1000" },
    ]);
    expect(
      database.sqlite
        .query(
          "SELECT COUNT(*) count FROM pipeline_events WHERE code='HISTORICAL_BACKFILL_COMPLETED'",
        )
        .get(),
    ).toEqual({ count: 6 });
    expect(
      database.sqlite
        .query("SELECT sequence FROM change_sequence WHERE id=1")
        .get(),
    ).toEqual({ sequence: 6 });

    state.release();
    database.close();
  });

  test("persists every native candle closed while the process remains live", async () => {
    const directory = mkdtempSync(join(tmpdir(), "historical-refresh-"));
    directories.push(directory);
    const path = join(directory, "market.sqlite");
    migrateDatabase(path);
    const gapDuration = 30 * ChartIntervalMinutes["1w"] * MINUTE_MS;
    const futureCounts: Record<BackfillInterval, number> = {
      "4h": gapDuration / (ChartIntervalMinutes["4h"] * MINUTE_MS),
      "1d": gapDuration / (ChartIntervalMinutes["1d"] * MINUTE_MS),
      "1w": 30,
    };
    const server = startFakeBinance({
      historicalCandles: Object.fromEntries(
        BackfillIntervals.map((interval) => [
          interval,
          Object.fromEntries(
            Symbols.map((symbol) => [
              symbol,
              intervalRows(interval, futureCounts[interval]),
            ]),
          ),
        ]),
      ),
    });
    servers.push(server);

    const database = openDatabase({ mode: "collector", databaseUrl: path });
    const state = new CollectorState(database);
    state.acquire();
    const writer = new CollectorWriter(database, state);
    const backfill = new HistoricalBackfill(
      database,
      new BinanceClient(server.url, "ws://127.0.0.1"),
      writer,
      new AbortController().signal,
    );
    const realNow = Date.now;
    try {
      Date.now = () => NOW;
      await backfill.all();
      Date.now = () => NOW + gapDuration;
      for (const symbol of Symbols) {
        for (const interval of BackfillIntervals) {
          expect(await backfill.refreshClosed(symbol, interval)).toBe(
            futureCounts[interval],
          );
        }
      }
    } finally {
      Date.now = realNow;
    }

    for (const interval of BackfillIntervals) {
      expect(
        database.sqlite
          .query(
            "SELECT COUNT(*) count FROM historical_candles WHERE interval=?",
          )
          .get(interval),
      ).toEqual({
        count:
          Symbols.length *
          (HISTORICAL_CANDLE_COUNT + futureCounts[interval]),
      });
    }
    expect(
      server.requests.slice(-8).map(({ interval, limit }) => ({
        interval,
        limit,
      })),
    ).toEqual([
      { interval: "4h", limit: "1000" },
      { interval: "4h", limit: "260" },
      { interval: "1d", limit: String(futureCounts["1d"]) },
      { interval: "1w", limit: "30" },
      { interval: "4h", limit: "1000" },
      { interval: "4h", limit: "260" },
      { interval: "1d", limit: String(futureCounts["1d"]) },
      { interval: "1w", limit: "30" },
    ]);

    state.release();
    database.close();
  });
});
