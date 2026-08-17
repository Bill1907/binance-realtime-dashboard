import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CollectorState } from "../../src/collector-state";
import { migrateDatabase } from "../../src/db/migrate";
import { openDatabase, type OpenDatabase } from "../../src/db/open";

const resources: Array<{ directory: string; database: OpenDatabase }> = [];
function database(): OpenDatabase {
  const directory = mkdtempSync(join(tmpdir(), "binance-state-"));
  const path = join(directory, "market.sqlite");
  process.env.DATABASE_PATH = path;
  migrateDatabase(path);
  const value = openDatabase({ mode: "collector", databaseUrl: path });
  resources.push({ directory, database: value });
  return value;
}
afterEach(() => { for (const { directory, database } of resources.splice(0)) { database.close(); rmSync(directory, { recursive: true, force: true }); } });

describe("integrated collector service lease", () => {
  test("persists legal transitions, events, and committed sequence", () => {
    const db = database(); const state = new CollectorState(db); state.acquire();
    state.transition("STARTING", "boot"); state.transition("BACKFILLING", "history");
    expect(() => state.transition("LIVE")).toThrow("illegal collector transition");
    state.transition("CONNECTING"); state.transition("LIVE");
    expect(db.sqlite.query("SELECT phase,transition_seq,last_error_code FROM collector_service_state WHERE id=1").get()).toEqual({ phase: "LIVE", transition_seq: 4, last_error_code: null });
    expect(db.sqlite.query("SELECT severity,code,message FROM pipeline_events ORDER BY id").all()).toEqual([
      { severity: "INFO", code: "COLLECTOR_STATE", message: "boot" }, { severity: "INFO", code: "COLLECTOR_STATE", message: "history" },
      { severity: "INFO", code: "COLLECTOR_STATE", message: "CONNECTING" }, { severity: "INFO", code: "COLLECTOR_STATE", message: "LIVE" },
    ]);
    expect(db.sqlite.query("SELECT sequence,committed_at FROM change_sequence WHERE id=1").get()).toMatchObject({ sequence: 4 });
  });

  test("rejects second owner and fences stale work after expiry takeover", () => {
    const db = database(); const first = new CollectorState(db); const firstLease = first.acquire(); const second = new CollectorState(db);
    expect(() => second.acquire()).toThrow("held by another owner");
    db.sqlite.query("UPDATE collector_service_state SET lease_expires_at=? WHERE id=1").run(Date.now() - 1);
    const secondLease = second.acquire();
    expect(secondLease.epoch).toBe(firstLease.epoch + 1);
    expect(() => first.transaction(() => db.sqlite.exec("UPDATE collector_symbol_state SET recovered_count=99 WHERE symbol='BTCUSDT'"))).toThrow("fenced");
    expect(db.sqlite.query("SELECT recovered_count FROM collector_symbol_state WHERE symbol='BTCUSDT'").get()).toEqual({ recovered_count: 0 });
    second.release();
    expect(db.sqlite.query("SELECT lease_token,lease_owner,lease_expires_at FROM collector_service_state WHERE id=1").get()).toEqual({ lease_token: null, lease_owner: null, lease_expires_at: null });
  });

  test("renews an expired lease when no other owner took it over", () => {
    const db = database(); const state = new CollectorState(db); const lease = state.acquire();
    db.sqlite.query("UPDATE collector_service_state SET lease_expires_at=? WHERE id=1").run(Date.now() - 1);
    expect(() => state.heartbeat()).not.toThrow();
    expect(db.sqlite.query("SELECT lease_epoch,lease_token,lease_owner,lease_expires_at FROM collector_service_state WHERE id=1").get()).toMatchObject({
      lease_epoch: lease.epoch,
      lease_token: lease.token,
      lease_owner: lease.owner,
    });
    const row = db.sqlite.query("SELECT lease_expires_at FROM collector_service_state WHERE id=1").get() as { lease_expires_at: number };
    expect(row.lease_expires_at).toBeGreaterThan(Date.now());
  });
});
