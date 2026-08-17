import type { MarketRegimeDto, SystemHealth } from "./api";

export type MarketRegimePresentationContext = {
  declaredHealth: SystemHealth;
  effectiveHealth: SystemHealth;
  stale: boolean;
  hasRefreshError: boolean;
  stream: "connecting" | "connected" | "reconnecting" | "disconnected";
  heartbeatExpired: boolean;
  snapshotAsOf: string | null;
};

const HARD_HEALTH = new Set<SystemHealth>([
  "DEGRADED",
  "ERROR",
  "UNKNOWN",
]);

function mergeWarnings(...warnings: Array<string | null>): string {
  return [...new Set(warnings.filter((warning): warning is string => Boolean(warning)))].join(" ");
}

function cachedSnapshotWarning(snapshotAsOf: string | null): string {
  return `Cached snapshot as of ${snapshotAsOf ?? "an unknown time"}.`;
}

function suspended(regime: MarketRegimeDto, warning: string): MarketRegimeDto {
  return {
    status: "SUSPENDED",
    regime: null,
    evaluationEnd: regime.evaluationEnd,
    basisTime: null,
    samples: regime.samples,
    warning,
    rangePercent: { current: null, p95: null, exceeded: null },
    quoteVolume: { current: null, p95: null, exceeded: null },
  };
}

/**
 * Applies client trust gates to server-computed evidence. This function never
 * calculates, upgrades, or changes a regime; it can only retain or demote it.
 */
export function resolveMarketRegimePresentation(
  serverRegime: MarketRegimeDto,
  context: MarketRegimePresentationContext,
): MarketRegimeDto {
  if (serverRegime.status === "SUSPENDED") {
    return serverRegime;
  }

  const hardSuspension =
    context.heartbeatExpired ||
    HARD_HEALTH.has(context.declaredHealth) ||
    HARD_HEALTH.has(context.effectiveHealth);
  if (hardSuspension) {
    return suspended(
      serverRegime,
      mergeWarnings(
        serverRegime.warning,
        "Market-regime interpretation is suspended until system health recovers.",
      ),
    );
  }

  if (serverRegime.status === "INSUFFICIENT_DATA") {
    return serverRegime;
  }

  const softDeterioration =
    context.effectiveHealth === "STALE" ||
    context.effectiveHealth === "RECONNECTING" ||
    context.stream === "reconnecting" ||
    context.stream === "disconnected" ||
    ((context.stale || context.hasRefreshError) &&
      (context.declaredHealth === "HEALTHY" ||
        context.declaredHealth === "BACKFILLING"));

  if (serverRegime.status === "CURRENT" && softDeterioration) {
    return {
      ...serverRegime,
      status: "LAST_VALID",
      basisTime: serverRegime.evaluationEnd,
      warning: cachedSnapshotWarning(context.snapshotAsOf),
    };
  }

  if (serverRegime.status === "LAST_VALID") {
    return {
      ...serverRegime,
      warning: mergeWarnings(
        serverRegime.warning,
        softDeterioration ? cachedSnapshotWarning(context.snapshotAsOf) : null,
      ),
    };
  }

  return serverRegime;
}
