import type { OpenDatabase } from "./db/open";

export type Phase =
  | "STARTING"
  | "BACKFILLING"
  | "CONNECTING"
  | "LIVE"
  | "DEGRADED"
  | "RECONNECTING"
  | "ERROR"
  | "STOPPED";
const legal: Record<Phase, readonly Phase[]> = {
  STARTING: ["BACKFILLING", "CONNECTING", "ERROR", "STOPPED"],
  BACKFILLING: ["CONNECTING", "DEGRADED", "ERROR", "STOPPED"],
  CONNECTING: [
    "BACKFILLING",
    "LIVE",
    "RECONNECTING",
    "DEGRADED",
    "ERROR",
    "STOPPED",
  ],
  LIVE: ["RECONNECTING", "DEGRADED", "ERROR", "STOPPED"],
  DEGRADED: [
    "BACKFILLING",
    "CONNECTING",
    "RECONNECTING",
    "LIVE",
    "ERROR",
    "STOPPED",
  ],
  RECONNECTING: ["BACKFILLING", "CONNECTING", "DEGRADED", "ERROR", "STOPPED"],
  ERROR: ["STOPPED"],
  STOPPED: ["STARTING"],
};
export interface Lease {
  epoch: number;
  token: string;
  owner: string;
}

export class CollectorLeaseLostError extends Error {
  constructor() {
    super("collector lease was fenced");
    this.name = "CollectorLeaseLostError";
  }
}

export class CollectorState {
  phase: Phase;
  lease: Lease | null = null;
  constructor(readonly database: OpenDatabase) {
    const row = database.sqlite
      .query("SELECT phase FROM collector_service_state WHERE id=1")
      .get() as { phase: Phase } | null;
    if (!row || !legal[row.phase])
      throw new Error("collector service singleton is missing or invalid");
    this.phase = row.phase;
  }

  acquire(): Lease {
    const now = Date.now(),
      token = crypto.randomUUID(),
      owner = `${process.pid}:${crypto.randomUUID()}`;
    const lease = this.database.sqlite.transaction(() => {
      const row = this.database.sqlite
        .query(
          "SELECT lease_epoch,lease_token,lease_expires_at FROM collector_service_state WHERE id=1",
        )
        .get() as {
        lease_epoch: number;
        lease_token: string | null;
        lease_expires_at: number | null;
      } | null;
      if (!row) throw new Error("collector service singleton is missing");
      if (row.lease_token && (row.lease_expires_at ?? 0) > now)
        throw new Error("collector lease is held by another owner");
      const epoch = row.lease_epoch + 1;
      const changed = this.database.sqlite
        .query(
          "UPDATE collector_service_state SET lease_owner=?,lease_token=?,lease_epoch=?,lease_expires_at=?,pid=?,updated_at=? WHERE id=1 AND (lease_token IS NULL OR lease_expires_at<=?)",
        )
        .run(owner, token, epoch, now + 15_000, process.pid, now, now);
      if (changed.changes !== 1)
        throw new Error("collector lease acquisition lost a race");
      return { epoch, token, owner };
    })();
    this.lease = lease;
    this.phase = "STOPPED";
    return lease;
  }

  assertLease(): Lease {
    const lease = this.lease;
    if (!lease) throw new Error("collector lease not acquired");
    const row = this.database.sqlite
      .query(
        "SELECT lease_epoch,lease_token,lease_owner FROM collector_service_state WHERE id=1",
      )
      .get() as {
      lease_epoch: number;
      lease_token: string | null;
      lease_owner: string | null;
    } | null;
    if (
      !row ||
      row.lease_epoch !== lease.epoch ||
      row.lease_token !== lease.token ||
      row.lease_owner !== lease.owner
    )
      throw new CollectorLeaseLostError();
    return lease;
  }

  transaction<T>(work: () => T): T {
    const lease = this.assertLease();
    return this.database.sqlite.transaction(() => {
      const now = Date.now();
      const refreshed = this.database.sqlite
        .query(
          "UPDATE collector_service_state SET lease_expires_at=?,heartbeat_at=?,updated_at=? WHERE id=1 AND lease_epoch=? AND lease_token=? AND lease_owner=?",
        )
        .run(
          now + 15_000,
          now,
          now,
          lease.epoch,
          lease.token,
          lease.owner,
        );
      if (refreshed.changes !== 1)
        throw new CollectorLeaseLostError();
      return work();
    })();
  }

  heartbeat(): void {
    this.transaction(() => undefined);
  }
  release(): void {
    const lease = this.lease;
    if (lease)
      this.database.sqlite
        .query(
          "UPDATE collector_service_state SET lease_owner=NULL,lease_token=NULL,lease_expires_at=NULL,pid=NULL,updated_at=? WHERE id=1 AND lease_epoch=? AND lease_token=? AND lease_owner=?",
        )
        .run(Date.now(), lease.epoch, lease.token, lease.owner);
    this.lease = null;
  }
  noteReconnect(): void {
    this.transaction(() => {
      this.database.sqlite
        .query(
          "UPDATE collector_service_state SET reconnect_count=reconnect_count+1,ws_connected_since=NULL,updated_at=? WHERE id=1",
        )
        .run(Date.now());
    });
  }

  transition(next: Phase, message?: string): void {
    if (next !== this.phase && !legal[this.phase].includes(next))
      throw new Error(`illegal collector transition ${this.phase} -> ${next}`);
    const now = Date.now();
    this.transaction(() => {
      this.database.sqlite
        .query(
          `UPDATE collector_service_state SET phase=?,phase_since=?,transition_seq=transition_seq+1,heartbeat_at=?,started_at=CASE WHEN ?='STARTING' THEN ? ELSE started_at END,stopped_at=CASE WHEN ?='STOPPED' THEN ? ELSE NULL END,last_error_code=CASE WHEN ?='ERROR' THEN 'COLLECTOR_ERROR' ELSE NULL END,last_error_message=CASE WHEN ?='ERROR' THEN ? ELSE NULL END,last_error_at=CASE WHEN ?='ERROR' THEN ? ELSE NULL END,updated_at=? WHERE id=1`,
        )
        .run(
          next,
          now,
          now,
          next,
          now,
          next,
          now,
          next,
          next,
          message?.slice(0, 1024) ?? "collector error",
          next,
          now,
          now,
        );
      this.database.sqlite
        .query(
          "INSERT INTO pipeline_events(symbol,severity,code,message,details_json,created_at) VALUES(NULL,?,?,?,?,?)",
        )
        .run(
          next === "ERROR" ? "ERROR" : "INFO",
          "COLLECTOR_STATE",
          message ?? next,
          null,
          now,
        );
      this.database.sqlite
        .query(
          "UPDATE change_sequence SET sequence=sequence+1,committed_at=? WHERE id=1",
        )
        .run(now);
    });
    this.phase = next;
  }
}
