import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
const M=60_000, now=1_735_689_600_000; let path="",db:Database,realNow:()=>number;
const clean=()=>["","-wal","-shm"].forEach(s=>{if(existsSync(path+s))rmSync(path+s,{force:true});});
function state(phase:string,heartbeat=now-1,ws=now-1){db.query("UPDATE collector_service_state SET phase=?,heartbeat_at=?,ws_connected_since=?,ws_last_message_at=?,updated_at=? WHERE id=1").run(phase,heartbeat,now-M,ws,now);}
function complete(){for(const symbol of ["BTCUSDT","ETHUSDT"])for(let i=0;i<1440;i++){const t=now-(1440-i)*M;db.query("INSERT INTO candles (symbol,open_time,close_time,open,high,low,close,base_volume,quote_volume,trade_count,is_closed,source,received_at,committed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(symbol,t,t+59999,"1","1","1","1","1","1",1,1,"REST",now,now,now,now);}}
async function health(){const {GET}=await import("../../app/api/overview/route");return ((await (await GET()).json()) as {data:{collector:{health:string}}}).data.collector.health;}
beforeEach(async()=>{realNow=Date.now;Date.now=()=>now;path=join("/tmp",`health-${process.pid}-${crypto.randomUUID()}.sqlite`);process.env.DATABASE_PATH=path;const {migrateDatabase}=await import("../../src/db/migrate");migrateDatabase(path);db=new Database(path);complete();});
afterEach(()=>{db.close();clean();Date.now=realNow;delete process.env.DATABASE_PATH;});
describe("overview phase and freshness boundaries",()=>{
 test("has exact heartbeat and websocket boundaries",async()=>{state("LIVE",now-14_999,now-29_999);expect(await health()).toBe("HEALTHY");state("LIVE",now-15_000,now-1);expect(await health()).toBe("DEGRADED");state("LIVE",now-1,now-30_000);expect(await health()).toBe("STALE");});
 test("makes a missing latest candle degraded",async()=>{state("LIVE");db.query("DELETE FROM candles WHERE symbol='BTCUSDT' AND open_time=?").run(now-M);expect(await health()).toBe("DEGRADED");});
 test("uses phase rather than deprecated symbol status",async()=>{state("BACKFILLING");expect(await health()).toBe("BACKFILLING");state("RECONNECTING");expect(await health()).toBe("RECONNECTING");state("ERROR");expect(await health()).toBe("ERROR");});
});
