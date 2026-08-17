import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BinanceClient } from "../../src/collector-binance";
import { Recovery, RecoveryAborted } from "../../src/collector-recovery";
import { CollectorState } from "../../src/collector-state";
import { CollectorWriter } from "../../src/collector-writer";
import { migrateDatabase } from "../../src/db/migrate";
import { openDatabase, type OpenDatabase } from "../../src/db/open";
import type { Candle } from "../../src/shared/contracts";
import { startFakeBinance, type FakeBinance, type FakeKline } from "../fixtures/fake-binance";

const MINUTE = 60_000;
const NOW = 1_704_139_200_000;
const resources: Array<{ directory: string; database: OpenDatabase; server: FakeBinance }> = [];
const kline = (openTime: number): FakeKline => [openTime, "100", "101", "99", "100.5", "12.25", openTime + MINUTE - 1, "1225.125", 42, "0", "0", "0"];
const candles = (start: number, count: number) => Array.from({ length: count }, (_, index) => kline(start + index * MINUTE));

function create(rows: readonly FakeKline[], controller = new AbortController()) {
  const directory = mkdtempSync(join(tmpdir(), "binance-recovery-")); const path = join(directory, "market.sqlite");
  process.env.DATABASE_PATH = path; migrateDatabase(path);
  const database = openDatabase({ mode: "collector", databaseUrl: path }); const server = startFakeBinance({ candles: { BTCUSDT: rows, ETHUSDT: rows } });
  const state = new CollectorState(database); state.acquire(); const writer = new CollectorWriter(database, state);
  resources.push({ directory, database, server });
  return { database, server, state, writer, controller, recovery: new Recovery(database, new BinanceClient(server.url, "ws://127.0.0.1"), writer, controller.signal, 20) };
}
async function fixed<T>(work: () => Promise<T>): Promise<T> { const old = Date.now; Date.now = () => NOW; try { return await work(); } finally { Date.now = old; } }
afterEach(() => { for (const item of resources.splice(0)) { item.server.stop(); item.database.close(); rmSync(item.directory, { recursive: true, force: true }); } });

describe("Recovery uses real migrated SQLite state", () => {
  test("paginates empty range, skips complete range, fills only a gap, and is idempotent", async () => {
    const start = NOW - 20 * 60 * MINUTE; const fixture = create(candles(start, 1_200));
    await fixed(async () => expect(await fixture.recovery.run("BTCUSDT")).toBe(1_200));
    expect(fixture.server.requests.map(({ startTime, endTime }) => [startTime, endTime])).toEqual([[start, start + 1_000 * MINUTE - 1], [start + 1_000 * MINUTE, NOW - 1]]);
    expect(fixture.database.sqlite.query("SELECT COUNT(*) count FROM candles WHERE symbol='BTCUSDT'").get()).toEqual({ count: 1_200 });
    fixture.server.requests.splice(0); await fixed(async () => expect(await fixture.recovery.run("BTCUSDT")).toBe(0)); expect(fixture.server.requests).toHaveLength(0);
    const gap = start + 733 * MINUTE; fixture.database.sqlite.query("DELETE FROM candles WHERE symbol='BTCUSDT' AND open_time=?").run(gap);
    await fixed(async () => expect(await fixture.recovery.run("BTCUSDT")).toBe(1));
    expect(fixture.server.requests).toHaveLength(1); expect(fixture.server.requests[0]?.startTime).toBe(gap);
    expect(fixture.database.sqlite.query("SELECT COUNT(*) count FROM candles WHERE symbol='BTCUSDT'").get()).toEqual({ count: 1_200 });
    expect(fixture.database.sqlite.query("SELECT backfill_completed_at,backfill_reached_open_time,recovered_count FROM collector_symbol_state WHERE symbol='BTCUSDT'").get()).toEqual({ backfill_completed_at: NOW, backfill_reached_open_time: NOW - MINUTE, recovered_count: 1 });
  });

  test("abort before scan and mid-pagination never completes or reaches target", async () => {
    const start = NOW - 20 * 60 * MINUTE; const before = new AbortController(); before.abort(); const fixture = create(candles(start, 1_200), before);
    await fixed(async () => expect(fixture.recovery.run("BTCUSDT")).rejects.toBeInstanceOf(RecoveryAborted));
    expect(fixture.server.requests).toHaveLength(0);
    expect(fixture.database.sqlite.query("SELECT backfill_started_at,backfill_completed_at,backfill_reached_open_time FROM collector_symbol_state WHERE symbol='BTCUSDT'").get()).toEqual({ backfill_started_at: null, backfill_completed_at: null, backfill_reached_open_time: null });

    const midController = new AbortController(); const mid = create(candles(start, 1_200), midController);
    const client = new BinanceClient(mid.server.url, "ws://127.0.0.1"); let calls = 0;
    const recovery = new Recovery(mid.database, { klines: async (...args: Parameters<BinanceClient["klines"]>) => { const page = await client.klines(...args); if (++calls === 1) midController.abort(); return page; } } as BinanceClient, mid.writer, midController.signal, 20);
    await fixed(async () => expect(recovery.run("BTCUSDT")).rejects.toBeInstanceOf(RecoveryAborted));
    expect(mid.database.sqlite.query("SELECT backfill_completed_at,backfill_reached_open_time FROM collector_symbol_state WHERE symbol='BTCUSDT'").get()).toEqual({ backfill_completed_at: null, backfill_reached_open_time: null });
    expect(mid.database.sqlite.query("SELECT COUNT(*) count FROM pipeline_events WHERE code='BACKFILL_COMPLETED'").get()).toEqual({ count: 0 });
  });

  test("writer enforces REST authority and ordering", () => {
    const fixture = create([]); const open = NOW - MINUTE;
    const candle = (source: "REST" | "WS", closed: boolean, event: number | null, close = "100.5"): Candle => ({ symbol: "BTCUSDT", openTime: open, closeTime: open + MINUTE - 1, open: "100", high: "101", low: "99", close, baseVolume: "1", quoteVolume: "100", tradeCount: 1, isClosed: closed, source, upstreamEventTime: event, receivedAt: NOW, committedAt: NOW });
    expect(fixture.writer.write(candle("REST", true, null))).toBe(true);
    expect(fixture.writer.write(candle("WS", false, NOW))).toBe(false);
    expect(fixture.writer.write(candle("WS", true, NOW - 1))).toBe(false);
    expect(() => fixture.writer.write(candle("REST", true, null, "100.6"))).toThrow("conflicting REST");
    expect(fixture.database.sqlite.query("SELECT source,is_closed,close FROM candles WHERE symbol='BTCUSDT' AND open_time=?").get(open)).toEqual({ source: "REST", is_closed: 1, close: "100.5" });
  });

  test("takeover during recovery fences stale mutations and cannot complete", async () => {
    const start = NOW - 20 * 60 * MINUTE; const fixture = create(candles(start, 1_200));
    const client = new BinanceClient(fixture.server.url, "ws://127.0.0.1");
    const recovery = new Recovery(fixture.database, { klines: async (...args: Parameters<BinanceClient["klines"]>) => {
      const page = await client.klines(...args);
      fixture.database.sqlite.query("UPDATE collector_service_state SET lease_expires_at=? WHERE id=1").run(NOW - 1);
      new CollectorState(fixture.database).acquire();
      return page;
    } } as BinanceClient, fixture.writer, fixture.controller.signal, 20);
    await fixed(async () => expect(recovery.run("BTCUSDT")).rejects.toThrow("fenced"));
    expect(fixture.database.sqlite.query("SELECT COUNT(*) count FROM candles WHERE symbol='BTCUSDT'").get()).toEqual({ count: 0 });
    expect(fixture.database.sqlite.query("SELECT backfill_completed_at,backfill_reached_open_time FROM collector_symbol_state WHERE symbol='BTCUSDT'").get()).toEqual({ backfill_completed_at: null, backfill_reached_open_time: null });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) count FROM pipeline_events WHERE code='BACKFILL_COMPLETED'").get()).toEqual({ count: 0 });
  });

  test("repairs an internal gap older than the configured lookback", async () => {
    const start=NOW-30*60*MINUTE; const rows=candles(start,1_800); const fixture=create(rows); const insert=fixture.database.sqlite.query("INSERT INTO candles(symbol,open_time,close_time,open,high,low,close,base_volume,quote_volume,trade_count,is_closed,source,received_at,committed_at,created_at,updated_at) VALUES('BTCUSDT',?,?,?,?,?,?,?,?,?,1,'REST',?,?,?,?)");
    fixture.database.sqlite.transaction(()=>{for(const row of rows)insert.run(row[0],row[6],row[1],row[2],row[3],row[4],row[5],row[7],row[8],NOW,NOW,NOW,NOW);})();
    const oldGap=NOW-25*60*MINUTE; fixture.database.sqlite.query("DELETE FROM candles WHERE symbol='BTCUSDT' AND open_time=?").run(oldGap);
    await fixed(async()=>expect(await fixture.recovery.run("BTCUSDT")).toBe(1)); expect(fixture.server.requests).toHaveLength(1); expect(fixture.server.requests[0]?.startTime).toBe(oldGap);
  });

  test("extends existing history when the configured lookback grows", async () => {
    const start = NOW - 30 * 60 * MINUTE;
    const rows = candles(start, 1_800);
    const fixture = create(rows);
    const insert = fixture.database.sqlite.query(
      "INSERT INTO candles(symbol,open_time,close_time,open,high,low,close,base_volume,quote_volume,trade_count,is_closed,source,received_at,committed_at,created_at,updated_at) VALUES('BTCUSDT',?,?,?,?,?,?,?,?,?,1,'REST',?,?,?,?)",
    );
    fixture.database.sqlite.transaction(() => {
      for (const row of rows.slice(600)) {
        insert.run(
          row[0], row[6], row[1], row[2], row[3], row[4], row[5], row[7],
          row[8], NOW, NOW, NOW, NOW,
        );
      }
    })();
    const recovery = new Recovery(
      fixture.database,
      new BinanceClient(fixture.server.url, "ws://127.0.0.1"),
      fixture.writer,
      fixture.controller.signal,
      30,
    );

    await fixed(async () => expect(await recovery.run("BTCUSDT")).toBe(600));
    expect(fixture.server.requests).toHaveLength(1);
    expect(fixture.server.requests[0]?.startTime).toBe(start);
    expect(
      fixture.database.sqlite
        .query("SELECT COUNT(*) count FROM candles WHERE symbol='BTCUSDT'")
        .get(),
    ).toEqual({ count: 1_800 });
  });

  test("includes a minute that closes while recovery is scanning", async () => {
    const start=NOW-20*60*MINUTE; const fixture=create(candles(start,1_201)); const client=new BinanceClient(fixture.server.url,"ws://127.0.0.1"); let clock=NOW; let calls=0; const old=Date.now; Date.now=()=>clock;
    try { const recovery=new Recovery(fixture.database,{klines:async(...args:Parameters<BinanceClient["klines"]>)=>{const page=await client.klines(...args);if(++calls===1){clock=NOW+MINUTE;fixture.database.sqlite.query("UPDATE collector_service_state SET lease_expires_at=? WHERE id=1").run(clock+15_000);}return page;}} as BinanceClient,fixture.writer,fixture.controller.signal,20); expect(await recovery.run("BTCUSDT")).toBe(1_201); } finally { Date.now=old; }
    expect(fixture.database.sqlite.query("SELECT backfill_target_open_time,backfill_reached_open_time FROM collector_symbol_state WHERE symbol='BTCUSDT'").get()).toEqual({backfill_target_open_time:NOW,backfill_reached_open_time:NOW});
  });

  test("does not finish all-symbol recovery until both reach one stable boundary", async () => {
    const start=NOW-20*60*MINUTE; const fixture=create(candles(start,1_201)); const client=new BinanceClient(fixture.server.url,"ws://127.0.0.1"); let clock=NOW; let advanced=false; const old=Date.now; Date.now=()=>clock;
    try { const recovery=new Recovery(fixture.database,{klines:async(symbol,...args: [number, number, AbortSignal])=>{const page=await client.klines(symbol,...args);if(symbol==="ETHUSDT"&&!advanced){advanced=true;clock=NOW+MINUTE;fixture.database.sqlite.query("UPDATE collector_service_state SET lease_expires_at=? WHERE id=1").run(clock+15_000);}return page;}} as BinanceClient,fixture.writer,fixture.controller.signal,20); await recovery.all(); } finally { Date.now=old; }
    expect(fixture.database.sqlite.query("SELECT symbol,backfill_reached_open_time reached FROM collector_symbol_state ORDER BY symbol").all()).toEqual([{symbol:"BTCUSDT",reached:NOW},{symbol:"ETHUSDT",reached:NOW}]);
  });

});
