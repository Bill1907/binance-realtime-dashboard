import { openDatabase } from "@/src/db/open";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" };
const expectedTables = ["candles", "collector_service_state", "collector_symbol_state", "pipeline_events", "metric_samples", "change_sequence"];

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers });
}

export async function GET(_request: Request, context: { params: Promise<{ kind: string }> }) {
  const { kind } = await context.params;
  if (kind === "live") return response({ data: { status: "live" }, asOf: new Date().toISOString(), sequence: 0 });
  if (kind !== "ready") return response({ error: { code: "not_found", message: "Unknown health check" }, asOf: new Date().toISOString() }, 404);

  let database: ReturnType<typeof openDatabase> | undefined;
  try {
    database = openDatabase({ mode: "reader" });
    const rows = database.sqlite.query(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${expectedTables.map(() => "?").join(",")}) LIMIT ${expectedTables.length}`,
    ).all(...expectedTables) as Array<{ name: string }>;
    if (rows.length !== expectedTables.length) throw new Error("missing schema table");
    const sequence = database.sqlite.query("SELECT sequence FROM change_sequence WHERE id = 1 LIMIT 1").get() as { sequence: number } | null;
    const service = database.sqlite.query("SELECT id FROM collector_service_state WHERE id = 1 LIMIT 1").get();
    const symbolCount = database.sqlite.query("SELECT COUNT(*) count FROM collector_symbol_state WHERE symbol IN ('BTCUSDT','ETHUSDT')").get() as { count: number };
    if (!sequence || !service || symbolCount.count !== 2) throw new Error("missing singleton state");
    return response({ data: { status: "ready" }, asOf: new Date().toISOString(), sequence: sequence.sequence });
  } catch (cause) {
    console.error("api.health.ready.failed", { message: cause instanceof Error ? cause.message.slice(0, 160) : "unknown" });
    return response({ error: { code: "not_ready", message: "Dashboard database is not ready" }, asOf: new Date().toISOString() }, 503);
  } finally {
    database?.close();
  }
}
