FROM oven/bun:1.3.14 AS base
WORKDIR /app

FROM base AS dependencies
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM dependencies AS build
COPY . .
RUN bun run build

FROM base AS runtime
ARG APP_UID=1000
ARG APP_GID=1000
WORKDIR /app
ENV NODE_ENV=production \
    DATABASE_PATH=/data/market.sqlite
RUN mkdir -p /data && chown ${APP_UID}:${APP_GID} /data
COPY --from=build --chown=${APP_UID}:${APP_GID} /app ./
USER ${APP_UID}:${APP_GID}

FROM runtime AS web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/api/health/live').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["bun", "run", "start:web"]

FROM runtime AS collector
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 CMD ["bun", "-e", "import { Database } from 'bun:sqlite'; const database = new Database(process.env.DATABASE_PATH!, { readonly: true }); const state = database.query('SELECT phase, heartbeat_at FROM collector_service_state WHERE id = 1').get() as { phase: string; heartbeat_at: number | null } | null; database.close(); const age = state && typeof state.heartbeat_at === 'number' ? Date.now() - state.heartbeat_at : NaN; process.exit(state && !['ERROR', 'STOPPED'].includes(state.phase) && age >= 0 && age <= 30_000 ? 0 : 1);"]
CMD ["bun", "run", "start:collector"]

FROM runtime AS migrate
CMD ["bun", "run", "db:migrate"]
