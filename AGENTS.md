<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Project engineering rules

## Runtime and verification

- Use Bun 1.3.14. Prefer `bun install`, `bun run`, and `bun test`; tests may use `bun:test`, `bun:sqlite`, and `Bun.file`.
- `bun run dev` migrates the local database before starting Next.js and the collector.
- For behavioral changes, run the focused test first, then `bun test`, `bun run lint`, `bun run typecheck`, and `bun run build` before delivery.
- Do not suppress collector, SQLite, SSE, React, or build errors to make a check pass.

## Process and data ownership

- The Bun collector is the only Binance client and the only application process allowed to write SQLite data.
- Next.js routes are read-only projections over committed SQLite state. The browser and Next.js routes must never fetch Binance data directly.
- SQLite runs in WAL mode with one collector writer and concurrent Next.js readers. Preserve lease fencing, transaction boundaries, and committed `change_sequence` updates.
- SSE announces that committed data changed. It is not a durable event store and must not carry uncommitted Binance payloads directly to the chart.

## Candle and backfill invariants

- Canonical live storage remains 1-minute candles keyed by `(symbol, open_time)`. REST recovery and WebSocket updates must pass through the existing validation and idempotent writer path.
- Supported chart intervals are `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1d`, and `1w`.
- Aggregate `5m` through `1h` from canonical 1-minute rows. Use UTC boundaries; weekly candles start Monday at 00:00 UTC.
- Store native closed history for `4h`, `1d`, and `1w`; merge it with the current forming bucket aggregated from live 1-minute rows.
- The configured 1-minute recovery window must extend an existing database backwards when increased. An existing oldest row is not a permanent recovery boundary.
- Keep collector backfill separate from screen backfill: the collector makes history durable, while the browser pages only data already committed to SQLite.

## Candle API pagination

- `/api/candles` uses an interval-aligned, exclusive `before` cursor and a bounded `limit`.
- Adjacent pages must not duplicate the boundary candle. Validate symbols, intervals, limits, and cursor alignment before opening the database.
- Preserve decimal text and aggregate volume with decimal arithmetic rather than binary floating point.
- Incomplete historical aggregate buckets must not be presented as complete candles. The current forming bucket may be returned with `isClosed: false`.

## React chart behavior

- Create the Lightweight Charts instance and series once. Live refreshes and history pages update existing series with `setData`; they must not remove and recreate the chart.
- Load an older page when the visible logical range approaches the left edge. Allow only one older-page request at a time and abort obsolete requests when symbol or interval changes.
- Merge candles by `start`, sort chronologically, and keep the configured client retention bound.
- When prepending candles, shift the previous logical range by the number inserted so the viewed market period does not jump.
- Keep both time-scale edges fixed and recalculate minimum bar spacing from chart width and loaded candle count. Dragging or zooming must not create large empty regions beside the series.
- Background SSE refreshes must preserve already loaded history and must not flash a foreground refresh banner.

## Database migrations

- Change `src/db/schema.ts` first and generate migrations with `bun run db:generate`.
- Keep generated SQL, Drizzle metadata, `CURRENT_SCHEMA_VERSION`, and `CURRENT_MIGRATION_HASH` synchronized. The migration hash is the SHA-256 of the latest SQL migration file.
- Verify both a fresh migration and migration of the intended local database. Never edit or delete user database contents to make a migration pass.
