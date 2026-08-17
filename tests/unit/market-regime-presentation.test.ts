import { describe, expect, test } from "bun:test";

import type { MarketRegimeDto } from "../../src/shared/api";
import {
  resolveMarketRegimePresentation,
  type MarketRegimePresentationContext,
} from "../../src/shared/market-regime-presentation";

const evaluationEnd = "2026-08-17T12:15:00.000Z";
const snapshotAsOf = "2026-08-17T12:16:00.000Z";

const context: MarketRegimePresentationContext = {
  declaredHealth: "HEALTHY",
  effectiveHealth: "HEALTHY",
  stale: false,
  hasRefreshError: false,
  stream: "connected",
  heartbeatExpired: false,
  snapshotAsOf,
};

const current: MarketRegimeDto = {
  status: "CURRENT",
  regime: "NORMAL",
  evaluationEnd,
  basisTime: null,
  samples: 672,
  warning: null,
  rangePercent: { current: "1.2", p95: "2.4", exceeded: false },
  quoteVolume: { current: "100", p95: "200", exceeded: false },
};

const lastValid: MarketRegimeDto = {
  ...current,
  status: "LAST_VALID",
  basisTime: "2026-08-17T12:00:00.000Z",
  warning: "Server retained the last valid evaluation.",
};

const insufficient: MarketRegimeDto = {
  status: "INSUFFICIENT_DATA",
  regime: null,
  evaluationEnd: evaluationEnd,
  basisTime: null,
  samples: 599,
  warning: "Need more complete windows.",
  rangePercent: { current: "1.2", p95: null, exceeded: null },
  quoteVolume: { current: "100", p95: null, exceeded: null },
};

const suspended: MarketRegimeDto = {
  status: "SUSPENDED",
  regime: null,
  evaluationEnd: null,
  basisTime: null,
  samples: 0,
  warning: "Server suspended evaluation.",
  rangePercent: { current: null, p95: null, exceeded: null },
  quoteVolume: { current: null, p95: null, exceeded: null },
};

describe("resolveMarketRegimePresentation", () => {
  test("never promotes a server status", () => {
    const statuses: MarketRegimeDto[] = [current, lastValid, insufficient, suspended];
    const rank = { SUSPENDED: 0, INSUFFICIENT_DATA: 1, LAST_VALID: 2, CURRENT: 3 };

    for (const serverRegime of statuses) {
      for (const effectiveHealth of [
        "HEALTHY",
        "STALE",
        "BACKFILLING",
        "RECONNECTING",
        "DEGRADED",
        "ERROR",
        "UNKNOWN",
      ] as const) {
        const result = resolveMarketRegimePresentation(serverRegime, {
          ...context,
          effectiveHealth,
        });
        expect(rank[result.status]).toBeLessThanOrEqual(rank[serverRegime.status]);
      }
    }
  });

  test("demotes a cached healthy CURRENT snapshot to LAST_VALID with its as-of warning", () => {
    const result = resolveMarketRegimePresentation(current, {
      ...context,
      stale: true,
    });

    expect(result).toMatchObject({
      status: "LAST_VALID",
      basisTime: evaluationEnd,
      warning: `Cached snapshot as of ${snapshotAsOf}.`,
    });
    expect(result.rangePercent).toEqual(current.rangePercent);
    expect(result.quoteVolume).toEqual(current.quoteVolume);
  });

  test("demotes a cached eligible BACKFILLING CURRENT snapshot", () => {
    expect(
      resolveMarketRegimePresentation(current, {
        ...context,
        declaredHealth: "BACKFILLING",
        hasRefreshError: true,
      }).status,
    ).toBe("LAST_VALID");
  });

  test("demotes CURRENT while SSE reconnects or disconnects", () => {
    for (const stream of ["reconnecting", "disconnected"] as const) {
      expect(
        resolveMarketRegimePresentation(current, { ...context, stream }).status,
      ).toBe("LAST_VALID");
    }
  });

  test("suspends interpretive evidence for heartbeat expiry and hard health", () => {
    for (const patch of [
      { heartbeatExpired: true },
      { declaredHealth: "DEGRADED" as const },
      { effectiveHealth: "ERROR" as const },
      { effectiveHealth: "UNKNOWN" as const },
    ]) {
      const result = resolveMarketRegimePresentation(current, { ...context, ...patch });
      expect(result).toMatchObject({
        status: "SUSPENDED",
        regime: null,
        basisTime: null,
        rangePercent: { current: null, p95: null, exceeded: null },
        quoteVolume: { current: null, p95: null, exceeded: null },
      });
    }
  });

  test("preserves unavailable states only while local health is not hard-failed", () => {
    expect(resolveMarketRegimePresentation(insufficient, context)).toBe(insufficient);
    expect(resolveMarketRegimePresentation(suspended, context)).toBe(suspended);

    const result = resolveMarketRegimePresentation(insufficient, {
      ...context,
      effectiveHealth: "DEGRADED",
    });
    expect(result).toMatchObject({
      status: "SUSPENDED",
      regime: null,
      samples: 599,
      rangePercent: { current: null, p95: null, exceeded: null },
      quoteVolume: { current: null, p95: null, exceeded: null },
    });
  });

  test("keeps server LAST_VALID evidence and merges cached warning deterministically", () => {
    const result = resolveMarketRegimePresentation(lastValid, {
      ...context,
      stream: "reconnecting",
    });

    expect(result.status).toBe("LAST_VALID");
    expect(result.warning).toBe(
      `Server retained the last valid evaluation. Cached snapshot as of ${snapshotAsOf}.`,
    );
  });
});
