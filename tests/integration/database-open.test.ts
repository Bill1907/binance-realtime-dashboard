import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { migrateDatabase } from "../../src/db/migrate";
import { openDatabase } from "../../src/db/open";

const paths: string[] = [];

async function holdExclusiveLock(path: string, durationMs: number) {
  const child = Bun.spawn({
    cmd: [
      Bun.which("bun")!,
      "-e",
      `import { Database } from "bun:sqlite";
       const db = new Database(process.env.DATABASE_PATH);
       db.exec("PRAGMA busy_timeout=5000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
       console.log("locked");
       setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, ${durationMs});`,
    ],
    env: { ...process.env, DATABASE_PATH: path },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const message = new TextDecoder().decode((await reader.read()).value);
  reader.releaseLock();
  if (!message) {
    throw new Error(await new Response(child.stderr).text());
  }
  expect(message).toContain("locked");
  return child;
}

function databasePath() {
  const path = join(
    "/tmp",
    `database-open-${process.pid}-${crypto.randomUUID()}.sqlite`,
  );
  paths.push(path);
  migrateDatabase(path);
  return path;
}

afterEach(() => {
  for (const path of paths.splice(0)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(path + suffix)) rmSync(path + suffix, { force: true });
    }
  }
});

describe("database connection setup", () => {
  test("collector waits for a transient lock before checking WAL mode", async () => {
    const path = databasePath();
    const locker = await holdExclusiveLock(path, 150);

    const database = openDatabase({ mode: "collector", databaseUrl: path });
    expect(database.sqlite.query("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "wal",
    });
    database.close();
    expect(await locker.exited).toBe(0);
  });

  test("reader waits for a short transient lock during setup", async () => {
    const path = databasePath();
    const locker = await holdExclusiveLock(path, 100);

    const database = openDatabase({ mode: "reader", databaseUrl: path });
    expect(database.sqlite.query("SELECT sequence FROM change_sequence").get()).toEqual({
      sequence: 0,
    });
    database.close();
    expect(await locker.exited).toBe(0);
  });
});
