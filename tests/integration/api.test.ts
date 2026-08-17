import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ApiEnvelopeSchema, OverviewDtoSchema } from "../../src/shared/api";

const M = 60_000, now = 1_735_689_600_000;
let path = "", db: Database, realNow: () => number;
const clean = () => ["", "-wal", "-shm"].forEach(s => { if (existsSync(path + s)) rmSync(path + s, { force: true }); });
function service(phase = "LIVE") { db.query("UPDATE collector_service_state SET phase=?,heartbeat_at=?,ws_connected_since=?,ws_last_message_at=?,updated_at=? WHERE id=1").run(phase, now - 1, now - 120_000, now - 1, now); }
function candle(symbol: string, time: number, closed = true, open = "10", close = "12") { db.query("INSERT INTO candles (symbol,open_time,close_time,open,high,low,close,base_volume,quote_volume,trade_count,is_closed,source,received_at,committed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(symbol,time,time+59999,open,"13","0.5",close,"2","24",3,+closed,"REST",now,now,now,now); }
function window(symbol: string) { for (let i=0;i<1440;i++) candle(symbol,now-(1440-i)*M,true,i ? "12" : "10","12"); }
function regimeHistory(symbol: string, baselineBuckets = 600) {
  db.transaction(() => {
    for (let bucket = 0; bucket <= baselineBuckets; bucket++) {
      for (let minute = 0; minute < 15; minute++) {
        candle(symbol, now - ((bucket + 1) * 15 - minute) * M);
      }
    }
  })();
}
async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) { return new TextDecoder().decode((await reader.read()).value); }

beforeEach(async () => { realNow=Date.now; Date.now=()=>now; path=join("/tmp",`api-${process.pid}-${crypto.randomUUID()}.sqlite`); process.env.DATABASE_PATH=path; const { migrateDatabase }=await import("../../src/db/migrate"); migrateDatabase(path); db=new Database(path); });
afterEach(() => { db?.close(); clean(); Date.now=realNow; delete process.env.DATABASE_PATH; });

describe("canonical read plane", () => {
 test("requires migrated identity and exact singleton rows for readiness", async () => { const { GET }=await import("../../app/api/health/[kind]/route"); const ready=await GET(new Request("http://x"),{params:Promise.resolve({kind:"ready"})}); expect(await ready.json()).toMatchObject({data:{status:"ready"},sequence:0}); db.query("DELETE FROM collector_symbol_state WHERE symbol='ETHUSDT'").run(); expect((await GET(new Request("http://x"),{params:Promise.resolve({kind:"ready"})})).status).toBe(503); });
 test("rejects malformed decimal text and non-integer storage", () => {
  const day = 1_440 * M;
  expect(() =>
    db.query(
      `INSERT INTO historical_candles(
         symbol, interval, open_time, close_time, open, high, low, close,
         base_volume, quote_volume, trade_count, received_at, created_at,
         updated_at
       ) VALUES ('BTCUSDT', '1d', ?, ?, '1oops', '2', '1', '2',
                 '1', '2', 1, ?, ?, ?)`,
    ).run(now - day, now - 1, now, now, now),
  ).toThrow();
  expect(() =>
    db.query(
      `INSERT INTO candles(
         symbol, open_time, close_time, open, high, low, close, base_volume,
         quote_volume, trade_count, is_closed, source, received_at,
         committed_at, created_at, updated_at
       ) VALUES ('BTCUSDT', ?, ?, '1', '2', '1', '2', '1', '2', 1.5, 1,
                 'REST', ?, ?, ?, ?)`,
    ).run(now - M, now - 1, now, now, now, now),
  ).toThrow();
 });
 test("returns canonical candles/events and a single sequence snapshot", async () => { service(); candle("BTCUSDT",now-2*M,true,"1.000","2.500"); candle("BTCUSDT",now-M,true,"2.500","3.000"); candle("BTCUSDT",now,false,"3.000","4.000"); const eventTime=realNow(); for(let i=0;i<3;i++) db.query("INSERT INTO pipeline_events (severity,code,symbol,message,created_at) VALUES ('INFO',?,?,?,?)").run(`event-${i}`,"BTCUSDT",`event ${i}`,eventTime-i); db.query("UPDATE change_sequence SET sequence=42,committed_at=? WHERE id=1").run(now);
 const {GET:candles}=await import("../../app/api/candles/route"); const c=await (await candles(new Request("http://x?symbol=BTCUSDT&interval=1m"))).json() as {sequence:number;data:Array<{open:string;baseVolume:string;quoteVolume:string;tradeCount:string;isClosed:boolean}>}; expect(c).toMatchObject({sequence:42}); expect(c.data.map((x)=>x.open)).toEqual(["1.000","2.500","3.000"]); expect(c.data[2]).toMatchObject({baseVolume:"2",quoteVolume:"24",tradeCount:"3",isClosed:false}); expect(db.query("SELECT count(*) count FROM pipeline_events").get()).toEqual({count:3}); const {GET:events}=await import("../../app/api/events/route"); const e=await (await events(new Request("http://x?limit=2"))).json() as {data:Array<{type:string;severity:string;createdAt:string}>}; expect(e.data.map((x)=>x.type)).toEqual(["event-0","event-1"]); expect(e.data[0]).toMatchObject({severity:"INFO",createdAt:new Date(eventTime).toISOString()}); expect((await events(new Request("http://x?limit=101"))).status).toBe(400); });
 test("validates and aggregates selectable candle intervals", async () => {
  service();
  for (let index = 0; index < 5; index++) {
    candle(
      "BTCUSDT",
      now - (5 - index) * M,
      true,
      index === 0 ? "10" : "12",
      "12",
    );
  }

  const { GET } = await import("../../app/api/candles/route");
  const response = await GET(
    new Request("http://x?symbol=BTCUSDT&interval=5m"),
  );
  const body = (await response.json()) as {
    data: Array<{
      interval: string;
      open: string;
      close: string;
      baseVolume: string;
      quoteVolume: string;
      tradeCount: string;
      isClosed: boolean;
      source: string;
    }>;
  };

  expect(response.status).toBe(200);
  expect(body.data).toEqual([
    expect.objectContaining({
      interval: "5m",
      open: "10",
      close: "12",
      baseVolume: "10",
      quoteVolume: "120",
      tradeCount: "15",
      isClosed: true,
      source: "AGGREGATED",
    }),
  ]);
  expect(
    (await GET(new Request("http://x?symbol=BTCUSDT&interval=2h"))).status,
  ).toBe(400);
 });
 test("serves stored higher timeframe history with live aggregation", async () => {
  service();
  const day = 1_440 * M;
  db.query(
    `INSERT INTO historical_candles(
       symbol, interval, open_time, close_time, open, high, low, close,
       base_volume, quote_volume, trade_count, received_at, created_at,
       updated_at
     ) VALUES ('BTCUSDT', '1d', ?, ?, '100', '120', '90', '110',
               '50', '5500', 200, ?, ?, ?)`,
  ).run(now - day, now - 1, now, now, now);

  const { GET } = await import("../../app/api/candles/route");
  const response = await GET(
    new Request("http://x?symbol=BTCUSDT&interval=1d"),
  );
  const body = (await response.json()) as {
    data: Array<{
      interval: string;
      start: string;
      open: string;
      close: string;
      source: string;
      isClosed: boolean;
    }>;
  };

  expect(response.status).toBe(200);
  expect(body.data).toEqual([
    expect.objectContaining({
      interval: "1d",
      start: new Date(now - day).toISOString(),
      open: "100",
      close: "110",
      source: "REST",
      isClosed: true,
    }),
  ]);
 });
 test("paginates higher timeframe history with an exclusive cursor", async () => {
  service();
  const day = 1_440 * M;
  const insert = db.query(
    `INSERT INTO historical_candles(
       symbol, interval, open_time, close_time, open, high, low, close,
       base_volume, quote_volume, trade_count, received_at, created_at,
       updated_at
     ) VALUES ('BTCUSDT', '1d', ?, ?, '100', '120', '90', '110',
               '50', '5500', 200, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (let index = 401; index >= 1; index--) {
      const openTime = now - index * day;
      insert.run(openTime, openTime + day - 1, now, now, now);
    }
  })();

  const { GET } = await import("../../app/api/candles/route");
  const firstResponse = await GET(
    new Request("http://x?symbol=BTCUSDT&interval=1d&limit=200"),
  );
  const first = (await firstResponse.json()) as {
    data: Array<{ start: string }>;
  };
  const cursor = first.data[0]!.start;
  const secondResponse = await GET(
    new Request(
      `http://x?symbol=BTCUSDT&interval=1d&limit=200&before=${encodeURIComponent(cursor)}`,
    ),
  );
  const second = (await secondResponse.json()) as {
    data: Array<{ start: string }>;
  };
  const thirdResponse = await GET(
    new Request(
      `http://x?symbol=BTCUSDT&interval=1d&limit=200&before=${encodeURIComponent(second.data[0]!.start)}`,
    ),
  );
  const third = (await thirdResponse.json()) as {
    data: Array<{ start: string }>;
  };

  expect(first.data).toHaveLength(200);
  expect(second.data).toHaveLength(200);
  expect(third.data).toHaveLength(1);
  expect(Date.parse(second.data.at(-1)!.start)).toBeLessThan(
    Date.parse(cursor),
  );
  expect(new Set([...first.data, ...second.data, ...third.data].map((item) => item.start)).size).toBe(401);
  expect(
    (
      await GET(
        new Request("http://x?symbol=BTCUSDT&interval=1d&limit=501"),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await GET(
        new Request(
          "http://x?symbol=BTCUSDT&interval=1d&before=2025-01-01T12:00:00.000Z",
        ),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await GET(
        new Request(
          `http://x?symbol=BTCUSDT&interval=1d&before=${encodeURIComponent(new Date(now + day).toISOString())}`,
        ),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await GET(
        new Request(
          `http://x?symbol=BTCUSDT&interval=1d&before=${encodeURIComponent(new Date(now - day).toUTCString())}`,
        ),
      )
    ).status,
  ).toBe(400);
 });
 test("continues paginating intervals derived from deep minute history", async () => {
  service();
  const bucketCount = 410;
  for (let index = bucketCount * 5; index >= 1; index--) {
    candle("BTCUSDT", now - index * M);
  }

  const { GET } = await import("../../app/api/candles/route");
  const first = (await (
    await GET(new Request("http://x?symbol=BTCUSDT&interval=5m&limit=200"))
  ).json()) as { data: Array<{ start: string }> };
  const second = (await (
    await GET(
      new Request(
        `http://x?symbol=BTCUSDT&interval=5m&limit=200&before=${encodeURIComponent(first.data[0]!.start)}`,
      ),
    )
  ).json()) as { data: Array<{ start: string }> };
  const third = (await (
    await GET(
      new Request(
        `http://x?symbol=BTCUSDT&interval=5m&limit=200&before=${encodeURIComponent(second.data[0]!.start)}`,
      ),
    )
  ).json()) as { data: Array<{ start: string }> };

  expect(first.data).toHaveLength(200);
  expect(second.data).toHaveLength(200);
  expect(third.data).toHaveLength(10);
  expect(
    new Set([...first.data, ...second.data, ...third.data].map((item) => item.start)).size,
  ).toBe(bucketCount);
 });
 test("computes exact 1440 summaries and canonical operational metrics", async () => { service(); window("BTCUSDT"); window("ETHUSDT"); for(let i=1;i<=20;i++) db.query("INSERT INTO metric_samples (symbol,kind,value,observed_at) VALUES ('BTCUSDT','INGESTION_LATENCY_MS',?,?)").run(i*10,now-1); db.query("INSERT INTO metric_samples (symbol,kind,value,observed_at) VALUES ('BTCUSDT','WS_MESSAGES',3,?)").run(now-1); const {GET}=await import("../../app/api/overview/route"); const body=await (await GET()).json() as {sequence:number;data:{markets:{BTCUSDT:{summary:unknown}};latency:unknown;messagesPerMinute:number|null}}; expect(body.sequence).toBe(0); expect(body.data.markets.BTCUSDT.summary).toEqual({open:"10",close:"12",high:"13",low:"0.5",changePercent:"20.0000",baseVolume:"2880",quoteVolume:"34560"}); expect(body.data.latency).toEqual({latest:200,p50:100,p95:190,samples:20,insufficient:false}); expect(body.data.messagesPerMinute).toBe(3); });
 test("maps both symbols through the strict market-regime envelope at the 599/600 boundary", async () => {
  service();
  regimeHistory("BTCUSDT");
  regimeHistory("ETHUSDT");
  const plan = db.query("EXPLAIN QUERY PLAN SELECT symbol,open_time,open,high,low,quote_volume,is_closed FROM candles INDEXED BY candles_symbol_closed_open_idx WHERE symbol IN ('BTCUSDT','ETHUSDT') AND is_closed=1 AND open_time>=? AND open_time<? ORDER BY symbol,open_time").all(now - 10_095 * M, now) as Array<{ detail: string }>;
  expect(plan.map((row) => row.detail).join("\n")).toContain("USING INDEX candles_symbol_closed_open_idx");
  const { GET } = await import("../../app/api/overview/route");
  const response = await GET();
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(ApiEnvelopeSchema(OverviewDtoSchema).safeParse(body).success).toBeTrue();
  expect(body.data.markets.BTCUSDT.marketRegime).toMatchObject({ status: "CURRENT", samples: 600, basisTime: null, warning: null });
  expect(body.data.markets.ETHUSDT.marketRegime).toMatchObject({ status: "CURRENT", samples: 600, basisTime: null, warning: null });
  service("RECONNECTING");
  const reconnecting = await (await GET()).json();
  expect(reconnecting.data.markets.BTCUSDT.marketRegime).toMatchObject({ status: "LAST_VALID", basisTime: new Date(now).toISOString() });
  service("ERROR");
  const suspended = await (await GET()).json();
  expect(suspended.data.markets.BTCUSDT.marketRegime).toMatchObject({
    status: "SUSPENDED",
    evaluationEnd: null,
    rangePercent: { current: null, p95: null, exceeded: null },
  });
  service();
  db.transaction(() => {
    db.query("DELETE FROM candles WHERE symbol='BTCUSDT' AND open_time>=? AND open_time<?").run(now - 9_015 * M, now - 9_000 * M);
    db.query("UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1").run(now + 1);
  })();
  const incomplete = await (await GET()).json();
  expect(incomplete.data.markets.BTCUSDT.marketRegime).toMatchObject({
    status: "INSUFFICIENT_DATA",
    samples: 599,
    rangePercent: { p95: null, exceeded: null },
    quoteVolume: { p95: null, exceeded: null },
  });
  expect(incomplete.data.markets.ETHUSDT.marketRegime.status).toBe("CURRENT");
  service("ERROR");
  const unhealthyIncomplete = await (await GET()).json();
  expect(unhealthyIncomplete.data.markets.BTCUSDT.marketRegime.status).toBe("SUSPENDED");
  expect(unhealthyIncomplete.data.markets.ETHUSDT.marketRegime.status).toBe("SUSPENDED");
 });
 test("caches only completed analytics by database sequence, committed time, and evaluation window", async () => {
  service();
  regimeHistory("BTCUSDT");
  regimeHistory("ETHUSDT");
  const { createOverviewGet } = await import("../../app/api/overview/route");
  const counts = { queries: 0, hits: 0, misses: 0, builds: 0, candleQueries: 0, candleHits: 0, candleMisses: 0, candleBuilds: 0 };
  const GET = createOverviewGet({
    onAnalyticsQuery: () => { counts.queries += 1; },
    onAnalyticsCacheHit: () => { counts.hits += 1; },
    onAnalyticsCacheMiss: () => { counts.misses += 1; },
    onAnalyticsBuild: () => { counts.builds += 1; },
    onCandleQuery: () => { counts.candleQueries += 1; },
    onCandleCacheHit: () => { counts.candleHits += 1; },
    onCandleCacheMiss: () => { counts.candleMisses += 1; },
    onCandleBuild: () => { counts.candleBuilds += 1; },
 });
  const firstCached = await (await GET()).json();
  service("ERROR");
  Date.now = () => now + 1_000;
  const freshHealth = await (await GET()).json();
  expect(freshHealth.asOf).not.toBe(firstCached.asOf);
  expect(freshHealth.data.markets.BTCUSDT.freshness).toBeGreaterThan(
    firstCached.data.markets.BTCUSDT.freshness,
  );
  expect(freshHealth.data.markets.BTCUSDT.marketRegime.status).toBe("SUSPENDED");
  expect(counts).toEqual({ queries: 1, hits: 1, misses: 1, builds: 1, candleQueries: 1, candleHits: 1, candleMisses: 1, candleBuilds: 1 });
  db.transaction(() => {
    db.query("UPDATE candles SET close='11' WHERE symbol='BTCUSDT' AND open_time=?").run(now - 15 * M);
    db.query("UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1").run(now + 1);
  })();
  expect((await GET()).status).toBe(200);
  expect(counts).toEqual({ queries: 2, hits: 1, misses: 2, builds: 2, candleQueries: 2, candleHits: 1, candleMisses: 2, candleBuilds: 2 });
  Date.now = () => now + M;
  expect((await GET()).status).toBe(200);
  expect(counts).toEqual({ queries: 2, hits: 2, misses: 2, builds: 2, candleQueries: 3, candleHits: 1, candleMisses: 3, candleBuilds: 3 });
  Date.now = () => now + 900_000;
  expect((await GET()).status).toBe(200);
  expect(counts).toEqual({ queries: 3, hits: 2, misses: 3, builds: 3, candleQueries: 4, candleHits: 1, candleMisses: 4, candleBuilds: 4 });
  db.query("DELETE FROM change_sequence WHERE id=1").run();
  expect((await GET()).status).toBe(503);
  expect(counts).toEqual({ queries: 3, hits: 2, misses: 3, builds: 3, candleQueries: 4, candleHits: 1, candleMisses: 4, candleBuilds: 4 });
 });
 test("replaces the one analytics cache entry when the canonical database identity changes", async () => {
  service();
  regimeHistory("BTCUSDT");
  regimeHistory("ETHUSDT");
  const { createOverviewGet } = await import("../../app/api/overview/route");
  let queries = 0;
  const GET = createOverviewGet({ onAnalyticsQuery: () => { queries += 1; } });
  expect((await GET()).status).toBe(200);
  const firstPath = path;
  const secondPath = join("/tmp", `overview-cache-${process.pid}-${crypto.randomUUID()}.sqlite`);
  const { migrateDatabase } = await import("../../src/db/migrate");
  migrateDatabase(secondPath);
  const firstDb = db;
  const secondDb = new Database(secondPath);
  try {
    db = secondDb;
    path = secondPath;
    service();
    regimeHistory("BTCUSDT");
    regimeHistory("ETHUSDT");
    process.env.DATABASE_PATH = secondPath;
    expect((await GET()).status).toBe(200);
    process.env.DATABASE_PATH = firstPath;
    path = firstPath;
    db = firstDb;
    expect((await GET()).status).toBe(200);
    expect(queries).toBe(3);
  } finally {
    process.env.DATABASE_PATH = firstPath;
    db = firstDb;
    path = firstPath;
    secondDb.close();
    for (const suffix of ["", "-wal", "-shm"])
      if (existsSync(secondPath + suffix)) rmSync(secondPath + suffix, { force: true });
  }
 });
 test("keeps reader snapshots consistent while the sole writer commits in WAL", () => { const reader=new Database(path,{readonly:true}); reader.exec("PRAGMA query_only=ON; BEGIN"); expect(reader.query("SELECT sequence FROM change_sequence WHERE id=1").get()).toEqual({sequence:0}); db.query("UPDATE change_sequence SET sequence=1,committed_at=? WHERE id=1").run(now); expect(reader.query("SELECT sequence FROM change_sequence WHERE id=1").get()).toEqual({sequence:0}); reader.exec("COMMIT"); expect(reader.query("SELECT sequence FROM change_sequence WHERE id=1").get()).toEqual({sequence:1}); reader.close(); });
 test("keeps bounded API reads responsive during a sustained WAL writer transaction", async () => { service(); db.exec("BEGIN IMMEDIATE"); db.query("UPDATE change_sequence SET sequence=9,committed_at=? WHERE id=1").run(now); const {GET}=await import("../../app/api/overview/route"); for(let index=0;index<25;index++){const started=performance.now(); const response=await GET(); expect(response.status).toBe(200); expect(performance.now()-started).toBeLessThan(250);} db.exec("ROLLBACK"); });
 test("serves stopped/degraded state but fails overview when a required singleton is absent", async () => { const {GET}=await import("../../app/api/overview/route"); for(const phase of ["STOPPED","DEGRADED"]) { service(phase); expect((await GET()).status).toBe(200); } db.query("DELETE FROM collector_service_state WHERE id=1").run(); expect((await GET()).status).toBe(503); });
});

describe("SSE stream", () => {
 test("resets malformed/ahead/behind event ids before a snapshot and snapshots equal/missing ids", async () => { const {GET}=await import("../../app/api/stream/route"); db.query("UPDATE change_sequence SET sequence=1,committed_at=? WHERE id=1").run(now); const bootstrap=await GET(new Request("http://x")); const bootReader=bootstrap.body!.getReader(); expect(await frame(bootReader)).toContain("event: snapshot"); await bootReader.cancel(); for(const id of [null,"oops","9","0","1"]) { const request=new Request("http://x",{headers:id?{"last-event-id":id}:{}}); const response=await GET(request); const r=response.body!.getReader(); const first=await frame(r); const reset=id !== null && id !== "1"; if(reset) expect(first).toContain("event: reset"); const snapshot=reset?await frame(r):first; expect(snapshot).toContain("event: snapshot"); await r.cancel(); } });
 test("publishes committed sequence updates after snapshot and cleans up on cancel", async () => { const {GET}=await import("../../app/api/stream/route"); const response=await GET(new Request("http://x")); const reader=response.body!.getReader(); expect(await frame(reader)).toContain("event: snapshot"); db.query("UPDATE change_sequence SET sequence=1,committed_at=? WHERE id=1").run(now); await Bun.sleep(600); expect(await frame(reader)).toContain('event: update'); await reader.cancel(); });
 test("emits a comment heartbeat after the interval", async () => { const {GET}=await import("../../app/api/stream/route"); const response=await GET(new Request("http://x")); const reader=response.body!.getReader(); expect(await frame(reader)).toContain("event: snapshot"); let pending=frame(reader); Date.now=()=>now+16_000; await Bun.sleep(600); let heartbeat=await pending; if(!heartbeat.includes(": heartbeat ")) { pending=frame(reader); await Bun.sleep(600); heartbeat+=await pending; } expect(heartbeat).toContain(": heartbeat "); await reader.cancel(); });
 test("disconnects clients when the committed sequence poll fails", async () => { const {GET}=await import("../../app/api/stream/route"); const response=await GET(new Request("http://x")); const reader=response.body!.getReader(); expect(await frame(reader)).toContain("event: snapshot"); db.query("DELETE FROM change_sequence WHERE id=1").run(); await Bun.sleep(600); await expect(reader.read()).rejects.toThrow("stream unavailable"); });

 test("coalesces blocked updates to the latest committed sequence", async () => { const {GET}=await import("../../app/api/stream/route"); const response=await GET(new Request("http://x")); db.query("UPDATE change_sequence SET sequence=100,committed_at=? WHERE id=1").run(now); await Bun.sleep(550); db.query("UPDATE change_sequence SET sequence=101,committed_at=? WHERE id=1").run(now); await Bun.sleep(550); const reader=response.body!.getReader(); expect(await frame(reader)).toContain("event: snapshot"); const pending=frame(reader); await Bun.sleep(550); expect(await pending).toContain('"sequence":101'); await reader.cancel(); });
 test("enforces the stream client cap with Retry-After", async () => { const {GET}=await import("../../app/api/stream/route"); const responses:Response[]=[]; for(let index=0;index<100;index++) responses.push(await GET(new Request("http://x"))); const rejected=await GET(new Request("http://x")); expect(rejected.status).toBe(503); expect(rejected.headers.get("retry-after")).toBe("5"); await Promise.all(responses.map(response=>response.body!.cancel())); });

 test("covers commits at registration, reset, snapshot, and active bootstrap windows", async () => { const {GET}=await import("../../app/api/stream/route");
  db.query("UPDATE change_sequence SET sequence=110,committed_at=? WHERE id=1").run(now); let response=await GET(new Request("http://x")); let reader=response.body!.getReader(); expect(await frame(reader)).toContain('"sequence":110'); await reader.cancel();
  response=await GET(new Request("http://x")); db.query("UPDATE change_sequence SET sequence=111,committed_at=? WHERE id=1").run(now); reader=response.body!.getReader(); expect(await frame(reader)).toContain('"sequence":110'); let pending=frame(reader); await Bun.sleep(550); expect(await pending).toContain('"sequence":111'); await reader.cancel();
  response=await GET(new Request("http://x",{headers:{"last-event-id":"0"}})); reader=response.body!.getReader(); expect(await frame(reader)).toContain("event: reset"); db.query("UPDATE change_sequence SET sequence=1112,committed_at=? WHERE id=1").run(now); expect(await frame(reader)).toContain('"sequence":111'); pending=frame(reader); await Bun.sleep(550); expect(await pending).toContain('"sequence":1112'); await reader.cancel();
  response=await GET(new Request("http://x")); reader=response.body!.getReader(); expect(await frame(reader)).toContain('"sequence":1112'); db.query("UPDATE change_sequence SET sequence=1113,committed_at=? WHERE id=1").run(now); pending=frame(reader); await Bun.sleep(550); expect(await pending).toContain('"sequence":1113'); await reader.cancel();
 });
 test("cleans up aborts before read, after snapshot, and after activation", async () => { const {GET}=await import("../../app/api/stream/route");
  let controller=new AbortController(); controller.abort(); let response=await GET(new Request("http://x",{signal:controller.signal})); let reader=response.body!.getReader(); await reader.read(); expect((await reader.read()).done).toBeTrue();
  controller=new AbortController(); response=await GET(new Request("http://x",{signal:controller.signal})); controller.abort(); reader=response.body!.getReader(); await reader.read(); expect((await reader.read()).done).toBeTrue();
  controller=new AbortController(); response=await GET(new Request("http://x",{signal:controller.signal})); reader=response.body!.getReader(); expect(await frame(reader)).toContain("event: snapshot"); controller.abort(); expect((await reader.read()).done).toBeTrue();
 });
 test("closes a persistently backpressured stream after five seconds", async () => { const {GET}=await import("../../app/api/stream/route"); const response=await GET(new Request("http://x")); db.query("UPDATE change_sequence SET sequence=2000,committed_at=? WHERE id=1").run(now); await Bun.sleep(550); Date.now=()=>now+6_000; db.query("UPDATE change_sequence SET sequence=2001,committed_at=? WHERE id=1").run(now); await Bun.sleep(550); const reader=response.body!.getReader(); await reader.read(); expect((await reader.read()).done).toBeTrue(); });

});
