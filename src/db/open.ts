import { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { resolve } from "node:path";

import * as schema from "./schema";

export const CURRENT_SCHEMA_VERSION = 3;
export const CURRENT_MIGRATION_HASH =
  "3aaa9004f73807a638a554b6897583db661add6664a44624dc83fbc7c7a8e300";
export type DatabaseMode = "collector" | "reader";

export interface OpenDatabaseOptions {
  mode: DatabaseMode;
  databaseUrl?: string;
  verifySchemaVersion?: boolean;
}

export interface OpenDatabase {
  sqlite: Database;
  db: BunSQLiteDatabase<typeof schema>;
  close: () => void;
}

/**
 * SQLite is deliberately local-only: collector and Next must share a POSIX
 * filesystem path. Network URLs and Windows paths are unsupported.
 */
export function resolveDatabasePath(
  databaseUrl = process.env.DATABASE_PATH ?? "./data/market.sqlite",
): string {
  let path = databaseUrl.trim();
  if (path.length === 0) {
    throw new Error("DATABASE_PATH must name a local POSIX SQLite file.");
  }

  if (path.startsWith("file:")) {
    path = path.slice("file:".length);
    if (path.startsWith("//")) {
      const url = new URL(`file:${path}`);
      if (url.hostname !== "" && url.hostname !== "localhost") {
        throw new Error(
          "DATABASE_PATH must name a local POSIX SQLite file, not a remote file host.",
        );
      }
      path = decodeURIComponent(url.pathname);
    }
  } else if (path.includes("://")) {
    throw new Error(
      "DATABASE_PATH must name a local POSIX SQLite file; network database URLs are unsupported.",
    );
  }

  if (path.length === 0 || path.includes("\\")) {
    throw new Error("DATABASE_PATH must name a local POSIX SQLite file.");
  }

  return resolve(path);
}

export function assertSchemaVersion(sqlite: Database): void {
  const row = sqlite.query("PRAGMA user_version").get() as {
    user_version: number;
  } | null;
  const actual = row?.user_version ?? 0;
  if (actual !== CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `SQLite schema version ${actual} is not supported (expected ${CURRENT_SCHEMA_VERSION}). Run bun run db:migrate.`,
    );
  }
  const migration = sqlite
    .query(
      "SELECT hash FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1",
    )
    .get() as { hash: string } | null;
  if (!migration || migration.hash !== CURRENT_MIGRATION_HASH)
    throw new Error(
      "SQLite migration identity does not match this release. Run bun run db:migrate on the intended database.",
    );
}

export function openDatabase(options: OpenDatabaseOptions): OpenDatabase {
  const path = resolveDatabasePath(options.databaseUrl);
  const sqlite = new Database(
    path,
    options.mode === "reader" ? { readonly: true } : undefined,
  );

  try {
    // Configure the busy handler before any pragma or schema read. In
    // particular, journal_mode needs a lock even when WAL is already active,
    // so concurrent startup/read traffic must not fail before the handler is
    // installed.
    sqlite.exec(
      options.mode === "collector"
        ? "PRAGMA busy_timeout = 5000"
        : "PRAGMA busy_timeout = 250",
    );

    if (options.mode === "collector") {
      const journalMode = sqlite.query("PRAGMA journal_mode").get() as {
        journal_mode: string;
      } | null;
      if (journalMode?.journal_mode.toLowerCase() !== "wal") {
        sqlite.exec("PRAGMA journal_mode = WAL");
      }
      sqlite.exec("PRAGMA synchronous = FULL");
      sqlite.exec("PRAGMA foreign_keys = ON");
      sqlite.exec("PRAGMA wal_autocheckpoint = 1000");
    } else {
      const journalMode = sqlite.query("PRAGMA journal_mode").get() as {
        journal_mode: string;
      } | null;
      if (journalMode?.journal_mode.toLowerCase() !== "wal") {
        throw new Error(
          `SQLite database at ${path} is not in WAL mode; start and migrate the collector first.`,
        );
      }
      sqlite.exec("PRAGMA foreign_keys = ON");
      sqlite.exec("PRAGMA query_only = ON");
    }

    if (options.verifySchemaVersion !== false) {
      assertSchemaVersion(sqlite);
    }
    const db = drizzle({ client: sqlite, schema });
    return { sqlite, db, close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
