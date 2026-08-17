import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  openDatabase,
  resolveDatabasePath,
  CURRENT_SCHEMA_VERSION,
} from "./open";
import {
  changeSequence,
  collectorServiceState,
  collectorSymbolState,
  MAX_PIPELINE_EVENTS,
  SUPPORTED_SYMBOLS,
} from "./schema";

const MIGRATIONS_FOLDER = resolve(import.meta.dir, "../../drizzle");

export function migrateDatabase(databaseUrl?: string): void {
  const databasePath = resolveDatabasePath(databaseUrl);
  mkdirSync(dirname(databasePath), { recursive: true });

  const database = openDatabase({
    mode: "collector",
    databaseUrl: databasePath,
    verifySchemaVersion: false,
  });

  try {
    migrate(database.db, { migrationsFolder: MIGRATIONS_FOLDER });
    database.sqlite.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);

    const now = Date.now();
    database.db
      .insert(collectorServiceState)
      .values({
        id: 1,
        phase: "STOPPED",
        phaseSince: now,
        transitionSeq: 0,
        reconnectCount: 0,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
    database.db
      .insert(collectorSymbolState)
      .values(
        SUPPORTED_SYMBOLS.map((symbol) => ({
          symbol,
          recoveredCount: 0,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing()
      .run();
    database.db
      .insert(changeSequence)
      .values({ id: 1, sequence: 0, committedAt: now })
      .onConflictDoNothing()
      .run();

    database.sqlite.exec(`
      CREATE TRIGGER IF NOT EXISTS trim_pipeline_events
      AFTER INSERT ON pipeline_events
      BEGIN
        DELETE FROM pipeline_events
        WHERE created_at < (unixepoch() * 1000 - 604800000) OR id NOT IN (
          SELECT id FROM pipeline_events ORDER BY id DESC LIMIT ${MAX_PIPELINE_EVENTS}
        );
      END;
    `);
  } finally {
    database.close();
  }
}

if (import.meta.main) {
  try {
    migrateDatabase();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
