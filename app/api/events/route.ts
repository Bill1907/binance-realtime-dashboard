import { openDatabase } from "@/src/db/open";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" };

function error(code: string, message: string, status: number) {
  return Response.json({ error: { code, message }, asOf: new Date().toISOString() }, { status, headers });
}

export async function GET(request: Request) {
  const rawLimit = new URL(request.url).searchParams.get("limit");
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return error("invalid_limit", "limit must be an integer from 1 to 100", 400);

  let database: ReturnType<typeof openDatabase> | undefined;
  try {
    database = openDatabase({ mode: "reader" });
    const snapshot = database.sqlite.transaction(() => {
      const sequence = database!.sqlite.query("SELECT sequence FROM change_sequence WHERE id = 1").get() as { sequence: number } | null;
      if (!sequence) throw new Error("missing change sequence");
      const rows = database!.sqlite.query(
      "SELECT id, created_at, severity, code, symbol, message FROM pipeline_events ORDER BY created_at DESC, id DESC LIMIT ?",
      ).all(limit) as Array<{ id: number; created_at: number; severity: string; code: string; symbol: string | null; message: string }>;
      return { rows, sequence: sequence.sequence };
    })();
    return Response.json({ data: snapshot.rows.map((row) => ({ id: row.id, createdAt: new Date(row.created_at).toISOString(), type: row.code, severity: row.severity, symbol: row.symbol, message: row.message })), asOf: new Date().toISOString(), sequence: snapshot.sequence }, { headers });
  } catch (cause) {
    console.error("api.events.failed", { message: cause instanceof Error ? cause.message.slice(0, 160) : "unknown" });
    return error("database_unavailable", "Dashboard data is temporarily unavailable", 503);
  } finally {
    database?.close();
  }
}
