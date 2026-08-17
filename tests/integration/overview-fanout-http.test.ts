import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { ApiEnvelopeSchema, OverviewDtoSchema } from "../../src/shared/api";

const M = 60_000;
const now = 1_735_689_600_000;
let path = "";
let db: Database;
let realNow: () => number;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function clean() {
  for (const suffix of ["", "-wal", "-shm"])
    if (existsSync(path + suffix)) rmSync(path + suffix, { force: true });
}

function seed(symbol: string) {
  const insert = db.query("INSERT INTO candles (symbol,open_time,close_time,open,high,low,close,base_volume,quote_volume,trade_count,is_closed,source,received_at,committed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  db.transaction(() => {
    for (let bucket = 0; bucket <= 672; bucket++) {
      for (let minute = 0; minute < 15; minute++) {
        const openTime = now - ((bucket + 1) * 15 - minute) * M;
        insert.run(symbol, openTime, openTime + M - 1, "10", "13", "0.5", "12", "2", "24", 3, 1, "REST", now, now, now, now);
      }
    }
  })();
}

beforeEach(async () => {
  realNow = Date.now;
  Date.now = () => now;
  path = join("/tmp", `overview-fanout-${process.pid}-${crypto.randomUUID()}.sqlite`);
  process.env.DATABASE_PATH = path;
  const { migrateDatabase } = await import("../../src/db/migrate");
  migrateDatabase(path);
  db = new Database(path);
  db.query("UPDATE collector_service_state SET phase='LIVE',heartbeat_at=?,ws_connected_since=?,ws_last_message_at=?,updated_at=? WHERE id=1").run(now - 1, now - 120_000, now - 1, now);
  seed("BTCUSDT");
  seed("ETHUSDT");
});

afterEach(() => {
  db?.close();
  clean();
  Date.now = realNow;
  delete process.env.DATABASE_PATH;
});

test("serves 100 independently scheduled loopback overview requests with bounded analytics reads", async () => {
  const { createOverviewGet } = await import("../../app/api/overview/route");
  const counts = { entries: 0, builds: 0, queries: 0, rows: 0, hits: 0, misses: 0, analyticsBuilds: 0, candleQueries: 0, candleRows: 0, candleHits: 0, candleMisses: 0, candleBuilds: 0 };
  const handler = createOverviewGet({
    onRequestEntry: () => { counts.entries += 1; },
    onSnapshotBuild: () => { counts.builds += 1; },
    onAnalyticsQuery: () => { counts.queries += 1; },
    onAnalyticsRows: (rows) => { counts.rows += rows; },
    onAnalyticsCacheHit: () => { counts.hits += 1; },
    onAnalyticsCacheMiss: () => { counts.misses += 1; },
    onAnalyticsBuild: () => { counts.analyticsBuilds += 1; },
    onCandleQuery: () => { counts.candleQueries += 1; },
    onCandleRows: (rows) => { counts.candleRows += rows; },
    onCandleCacheHit: () => { counts.candleHits += 1; },
    onCandleCacheMiss: () => { counts.candleMisses += 1; },
    onCandleBuild: () => { counts.candleBuilds += 1; },
  });
  const server = Bun.serve({ port: 0, fetch: () => handler() });
  try {
    const workload = await new Promise<{ elapsed: number; results: Array<{ status: number; elapsed: number; body: unknown }> }>((resolve, reject) => {
      const worker = new Worker(new URL("../fixtures/overview-load-client.ts", import.meta.url), {
        workerData: { url: `http://127.0.0.1:${server.port}/api/overview`, requests: 100 },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    const elapsed = workload.results.map((result) => result.elapsed).sort((left, right) => left - right);
    expect(workload.elapsed).toBeLessThanOrEqual(5_000);
    expect(elapsed[Math.ceil(elapsed.length * 0.95) - 1]!).toBeLessThanOrEqual(500);
    expect(workload.results).toHaveLength(100);
    for (const result of workload.results) {
      expect(result.status).toBe(200);
      expect(ApiEnvelopeSchema(OverviewDtoSchema).safeParse(result.body).success).toBeTrue();
    }
    expect(counts).toEqual({ entries: 100, builds: 100, queries: 1, rows: 20_190, hits: 99, misses: 1, analyticsBuilds: 1, candleQueries: 1, candleRows: 2_880, candleHits: 99, candleMisses: 1, candleBuilds: 1 });
  } finally {
    server.stop(true);
  }
});


test("bounds 100 clients receiving ten notifications while real HTTP responses are pending", async () => {
  const { createOverviewGet } = await import("../../app/api/overview/route");
  const counts = {
    entries: 0, builds: 0, queries: 0, rows: 0, hits: 0, misses: 0,
    analyticsBuilds: 0, candleQueries: 0, candleRows: 0, candleHits: 0,
    candleMisses: 0, candleBuilds: 0, responseReady: 0,
  };
  const releaseFirstWave = deferred();
  const firstWaveReady = deferred();
  const firstSequences: number[] = [];
  const handler = createOverviewGet({
    onRequestEntry: () => { counts.entries += 1; },
    onSnapshotBuild: () => { counts.builds += 1; },
    onAnalyticsQuery: () => { counts.queries += 1; },
    onAnalyticsRows: (rows) => { counts.rows += rows; },
    onAnalyticsCacheHit: () => { counts.hits += 1; },
    onAnalyticsCacheMiss: () => { counts.misses += 1; },
    onAnalyticsBuild: () => { counts.analyticsBuilds += 1; },
    onCandleQuery: () => { counts.candleQueries += 1; },
    onCandleRows: (rows) => { counts.candleRows += rows; },
    onCandleCacheHit: () => { counts.candleHits += 1; },
    onCandleCacheMiss: () => { counts.candleMisses += 1; },
    onCandleBuild: () => { counts.candleBuilds += 1; },
    beforeResponse: async (requestId, sequence) => {
      if (requestId > 100) return;
      firstSequences.push(sequence);
      counts.responseReady += 1;
      if (counts.responseReady === 100) firstWaveReady.resolve();
      await releaseFirstWave.promise;
    },
  });
  const server = Bun.serve({ port: 0, fetch: () => handler() });
  try {
    const workloadPromise = new Promise<{
      mode: "rapid";
      elapsed: number;
      scheduledIn: number;
      histories: Array<Array<{ status: number; body: unknown }>>;
    }>((resolve, reject) => {
      const worker = new Worker(
        new URL("../fixtures/overview-load-client.ts", import.meta.url),
        {
          workerData: {
            mode: "rapid",
            url: `http://127.0.0.1:${server.port}/api/overview`,
            clients: 100,
            notifications: 10,
          },
        },
      );
      worker.once("message", resolve);
      worker.once("error", reject);
    });

    await firstWaveReady.promise;
    const initialSequence = firstSequences[0]!;
    expect(firstSequences.every((sequence) => sequence === initialSequence)).toBeTrue();
    db.transaction(() => {
      db.query(
        "UPDATE candles SET quote_volume='48' WHERE symbol='BTCUSDT' AND open_time=?",
      ).run(now - M);
      db.query(
        "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
      ).run(now + 1);
    })();

    const releasedAt = performance.now();
    releaseFirstWave.resolve();
    const workload = await workloadPromise;
    expect(workload.scheduledIn).toBeLessThanOrEqual(500);
    expect(performance.now() - releasedAt).toBeLessThanOrEqual(5_000);
    expect(workload.histories).toHaveLength(100);
    for (const history of workload.histories) {
      expect(history).toHaveLength(2);
      const parsed = history.map((result) => {
        expect(result.status).toBe(200);
        const envelope = ApiEnvelopeSchema(OverviewDtoSchema).parse(result.body);
        return envelope.sequence;
      });
      expect(parsed).toEqual([initialSequence, initialSequence + 1]);
    }
    expect(counts).toEqual({
      entries: 200, builds: 200, queries: 2, rows: 40_380, hits: 198,
      misses: 2, analyticsBuilds: 2, candleQueries: 2, candleRows: 5_760,
      candleHits: 198, candleMisses: 2, candleBuilds: 2, responseReady: 100,
    });
  } finally {
    releaseFirstWave.resolve();
    server.stop(true);
  }
});
