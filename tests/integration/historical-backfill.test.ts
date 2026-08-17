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

function intervalRows(interval: BackfillInterval): FakeKline[] {
  const duration = ChartIntervalMinutes[interval] * MINUTE_MS;
  const start = NOW - HISTORICAL_CANDLE_COUNT * duration;
  return Array.from({ length: HISTORICAL_CANDLE_COUNT }, (_, index) => {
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
  });
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("higher timeframe historical backfill", () => {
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
});
