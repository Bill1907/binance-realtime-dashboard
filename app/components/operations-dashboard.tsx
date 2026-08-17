"use client";

import Decimal from "decimal.js";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useState,
} from "react";

import type { MarketRegimeDto } from "@/src/shared/api";
import {
  ChartIntervals,
  Symbols,
  type ChartInterval,
} from "@/src/shared/contracts";
import {
  resolveMarketRegimePresentation,
  type MarketRegimePresentationContext,
} from "@/src/shared/market-regime-presentation";
import {
  type Event,
  type Health,
  type Overview,
  type SymbolName,
  useDashboard,
} from "../hooks/use-dashboard";
import {
  MarketChart,
  type IndicatorVisibility,
} from "./market-chart";

const symbols: readonly SymbolName[] = Symbols;

type Dashboard = ReturnType<typeof useDashboard>;

function formatValue(value: string | number | null | undefined) {
  return value == null ? "Unknown" : String(value);
}

function formatDate(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Unknown";

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(Date.parse(value));
}

function formatFreshness(milliseconds: number | null) {
  if (milliseconds == null) return "Unknown";
  if (milliseconds < 1_000) return "<1s";
  if (milliseconds < 60_000) return `${Math.floor(milliseconds / 1_000)}s`;
  return `${Math.floor(milliseconds / 60_000)}m`;
}

function formatRoundedDecimal(
  value: string | number | null,
  unavailable: string,
): string {
  if (value == null) return unavailable;
  return new Decimal(value).toDecimalPlaces(2).toFixed();
}

function formatPercent(value: string | number | null) {
  const formatted = formatRoundedDecimal(value, "Unknown");
  return formatted === "Unknown" ? formatted : `${formatted}%`;
}

function statusTone(value: string) {
  if (["HEALTHY", "CONNECTED", "CURRENT", "NORMAL"].includes(value)) {
    return "good";
  }
  if (
    [
      "ERROR",
      "DEGRADED",
      "STALE",
      "DISCONNECTED",
      "SUSPENDED",
      "ABNORMAL",
    ].includes(value)
  ) {
    return "bad";
  }
  return "warn";
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Value({ label, value }: { label: string; value: ReactNode }) {
  return (
    <dl className="value">
      <dt>{label}</dt>
      <dd>
        <strong>{value}</strong>
      </dd>
    </dl>
  );
}

function resolveHealth(dashboard: Dashboard): Health {
  const declaredHealth = dashboard.overview?.health.status ?? "UNKNOWN";

  if (["ERROR", "DEGRADED", "UNKNOWN"].includes(declaredHealth)) {
    return declaredHealth;
  }
  if (dashboard.heartbeatExpired) return "DEGRADED";
  if (dashboard.stream === "reconnecting") return "RECONNECTING";
  if (dashboard.stale && ["HEALTHY", "BACKFILLING"].includes(declaredHealth)) {
    return "STALE";
  }
  return declaredHealth;
}

function resolveStateLabel(dashboard: Dashboard, health: Health) {
  if (dashboard.error) {
    return dashboard.stale ? "CACHED / ERROR" : "ERROR";
  }
  if (dashboard.refreshing) return "REFRESHING";
  if (dashboard.stream === "reconnecting") return "RECONNECTING";
  return health;
}

function DashboardHeader({ dashboard }: { dashboard: Dashboard }) {
  const health = resolveHealth(dashboard);
  const stateLabel = resolveStateLabel(dashboard, health);

  return (
    <header className="console-header">
      <div>
        <p className="eyebrow">MARKET DATA OPERATIONS</p>
        <h1>Operations console</h1>
        <p className="muted">
          BTCUSDT and ETHUSDT collector telemetry with selectable UTC candle
          aggregation.
        </p>
      </div>
      <div className="header-status" aria-live="polite">
        <span className={`status ${statusTone(health)}`}>SYSTEM {health}</span>
        <span>
          {stateLabel} · Last update: {formatDate(dashboard.asOf)}
        </span>
      </div>
    </header>
  );
}

function DashboardNotice({ dashboard }: { dashboard: Dashboard }) {
  const visible =
    dashboard.loading ||
    dashboard.error ||
    dashboard.stale ||
    dashboard.refreshing;
  if (!visible) return null;

  let message = "Refreshing canonical operations data…";
  if (dashboard.loading) {
    message = "Loading canonical operations data…";
  } else if (dashboard.error) {
    const prefix = dashboard.stale ? "Cached data is stale. " : "";
    message = `${prefix}${dashboard.error}`;
  } else if (dashboard.stale) {
    message =
      "Data is stale; awaiting a fresh collector heartbeat or canonical refresh.";
  }

  return (
    <div
      className={`notice ${dashboard.error ? "error" : ""}`}
      role={dashboard.error ? "alert" : "status"}
    >
      {message}
    </div>
  );
}

function OperationalSummary({ overview }: { overview: Overview | null }) {
  return (
    <section className="summary-grid" aria-label="Operational status">
      <Card title="Freshness">
        {symbols.map((symbol) => (
          <Value
            key={symbol}
            label={symbol}
            value={formatFreshness(
              overview?.markets[symbol].freshness ?? null,
            )}
          />
        ))}
      </Card>

      <Card title="Completeness">
        <Value label="Total missing" value={formatValue(overview?.missing)} />
        {symbols.map((symbol) => {
          const market = overview?.markets[symbol];
          return (
            <Value
              key={symbol}
              label={symbol}
              value={
                market
                  ? `${market.missing} missing · ${formatPercent(market.completeness)}`
                  : "Unknown"
              }
            />
          );
        })}
      </Card>

      <Card title="WebSocket">
        <Value
          label="Connection"
          value={
            <span
              className={`semantic ${statusTone(
                overview?.collector.ws.status ?? "UNKNOWN",
              )}`}
            >
              {formatValue(overview?.collector.ws.status)}
            </span>
          }
        />
        <Value
          label="Connected since"
          value={formatDate(overview?.collector.ws.connectedSince ?? null)}
        />
        <Value
          label="Last message / reconnects"
          value={`${formatDate(
            overview?.collector.ws.lastMessage ?? null,
          )} / ${formatValue(overview?.collector.ws.reconnectCount)}`}
        />
      </Card>

      <Card title="Backfill">
        <Value
          label="Status"
          value={formatValue(overview?.collector.backfill.status)}
        />
        <Value
          label="Progress"
          value={formatPercent(overview?.collector.backfill.progress ?? null)}
        />
        <Value
          label="Recovered"
          value={formatValue(overview?.collector.backfill.recovered)}
        />
      </Card>
    </section>
  );
}

function marketRegimeContext(
  dashboard: Dashboard,
): MarketRegimePresentationContext {
  return {
    declaredHealth: dashboard.overview?.health.status ?? "UNKNOWN",
    effectiveHealth: resolveHealth(dashboard),
    stale: dashboard.stale,
    hasRefreshError: Boolean(dashboard.error),
    stream: dashboard.stream,
    heartbeatExpired: dashboard.heartbeatExpired,
    snapshotAsOf: dashboard.asOf,
  };
}

function presentedMarketRegime(
  dashboard: Dashboard,
  symbol: SymbolName,
): MarketRegimeDto | null {
  if (!dashboard.overview) return null;
  return resolveMarketRegimePresentation(
    dashboard.overview.markets[symbol].marketRegime,
    marketRegimeContext(dashboard),
  );
}

function formatCompactMetric(value: string | null): string {
  if (value == null) return "Unavailable";
  const number = new Decimal(value);
  for (const [divisor, suffix] of [
    ["1000000000", "B"],
    ["1000000", "M"],
    ["1000", "K"],
  ] as const) {
    if (number.abs().greaterThanOrEqualTo(divisor)) {
      return `${number.div(divisor).toDecimalPlaces(2).toFixed()}${suffix}`;
    }
  }
  return number.toDecimalPlaces(2).toFixed();
}

function regimeNarrative(regime: MarketRegimeDto | null): {
  title: string;
  explanation: string;
} {
  if (!regime) {
    return { title: "Waiting for evidence", explanation: "Canonical market evidence has not loaded yet." };
  }
  if (regime.status === "SUSPENDED") {
    return { title: "Interpretation suspended", explanation: regime.warning ?? "System health must recover before interpretation resumes." };
  }
  if (regime.status === "INSUFFICIENT_DATA") {
    return { title: "Comparison data unavailable", explanation: regime.warning ?? "More complete 15-minute buckets are required." };
  }
  if (regime.regime === "ABNORMAL") {
    return {
      title: "Range and activity expanded",
      explanation: "Price range and USDT activity both exceeded their recent 7-day p95.",
    };
  }
  if (regime.rangePercent.exceeded) {
    return {
      title: "Price range expanded",
      explanation: "Price range exceeded p95 while USDT activity remained within its recent range.",
    };
  }
  if (regime.quoteVolume.exceeded) {
    return {
      title: "Trading activity expanded",
      explanation: "USDT activity exceeded p95 while price range remained within its recent range.",
    };
  }
  return {
    title: "Usual recent range",
    explanation: "Price range and USDT activity both remained within their recent 7-day ranges.",
  };
}

function comparisonPositions(current: string, p95: string): CSSProperties {
  const currentValue = new Decimal(current);
  const p95Value = new Decimal(p95);
  const scale = Decimal.max(currentValue, p95Value).mul("1.12");
  const position = (value: Decimal) =>
    scale.isZero()
      ? 0
      : value.div(scale).mul(100).clamp(0, 100).toDecimalPlaces(2).toNumber();
  return {
    "--current-position": `${position(currentValue)}%`,
    "--threshold-position": `${position(p95Value)}%`,
  } as CSSProperties;
}

function RegimeComparison({
  label,
  current,
  p95,
  exceeded,
  format,
}: {
  label: string;
  current: string | null;
  p95: string | null;
  exceeded: boolean | null;
  format: (value: string | null) => string;
}) {
  if (current == null || p95 == null || exceeded == null) {
    return (
      <section className="regime-comparison unavailable">
        <div className="regime-comparison-heading">
          <strong>{label}</strong>
          <span>Not evaluated</span>
        </div>
        <div className="regime-comparison-track" aria-hidden="true" />
      </section>
    );
  }

  return (
    <section className={`regime-comparison ${exceeded ? "exceeded" : "within"}`}>
      <div className="regime-comparison-heading">
        <strong>{label}</strong>
        <span>
          {format(current)} <small>/ p95 {format(p95)}</small>
        </span>
      </div>
      <div
        className="regime-comparison-track"
        style={comparisonPositions(current, p95)}
        aria-label={`${label}: current ${format(current)}, p95 ${format(p95)}, ${exceeded ? "above" : "within"} threshold`}
      >
        <span className="regime-current-fill" />
        <span className="regime-current-marker" />
        <span className="regime-threshold-marker">p95</span>
      </div>
      <p>{exceeded ? "Above recent 7-day p95" : "Within recent 7-day range"}</p>
    </section>
  );
}

function RegimeMatrix({ regime }: { regime: MarketRegimeDto }) {
  const selected = regime.regime
    ? `${regime.rangePercent.exceeded ? "range-high" : "range-within"}-${regime.quoteVolume.exceeded ? "volume-high" : "volume-within"}`
    : null;
  const cells = [
    ["range-within-volume-within", "NORMAL", "Both within"],
    ["range-within-volume-high", "WATCH", "Activity above"],
    ["range-high-volume-within", "WATCH", "Range above"],
    ["range-high-volume-high", "ABNORMAL", "Both above"],
  ] as const;

  return (
    <div className="regime-matrix" aria-label="Range and volume classification matrix">
      {cells.map(([id, status, label]) => (
        <div key={id} className={selected === id ? "selected" : ""}>
          <strong>{status}</strong>
          <span>{label}</span>
        </div>
      ))}
    </div>
  );
}

function MarketRegimeSection({ dashboard }: { dashboard: Dashboard }) {
  const effectiveHealth = resolveHealth(dashboard);

  return (
    <section className="market-regime-section" aria-labelledby="market-regime-title">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">SERVER-VALIDATED EVIDENCE</p>
          <h2 id="market-regime-title">15-minute market regime</h2>
          <p className="muted regime-method">
            Latest completed UTC 15-minute bucket · prior 7 days · nearest-rank p95
          </p>
        </div>
        <span className={`semantic ${statusTone(effectiveHealth)}`}>
          System {effectiveHealth}
        </span>
      </div>
      <div className="market-regime-grid">
        {symbols.map((symbol) => {
          const regime = presentedMarketRegime(dashboard, symbol);
          const interpretive =
            regime?.status === "CURRENT" || regime?.status === "LAST_VALID";
          const regimeTone =
            regime?.status === "CURRENT"
              ? statusTone(regime.regime ?? "UNKNOWN")
              : statusTone(regime?.status ?? "UNKNOWN");
          const narrative = regimeNarrative(regime);

          return (
            <article key={symbol} className={`regime-card ${regimeTone}`} aria-label={`${symbol} market regime`}>
              <header className="regime-card-header">
                <div>
                  <p className="eyebrow">{symbol}</p>
                  <h3>{narrative.title}</h3>
                </div>
                <span className={`status ${regimeTone}`}>
                  {regime ? `${regime.status} · ${regime.regime ?? "NO JUDGMENT"}` : "UNKNOWN"}
                </span>
              </header>
              <p className="regime-explanation">{narrative.explanation}</p>
              <RegimeComparison
                label="15m price range"
                current={regime?.rangePercent.current ?? null}
                p95={interpretive ? regime.rangePercent.p95 : null}
                exceeded={interpretive ? regime.rangePercent.exceeded : null}
                format={formatPercent}
              />
              <RegimeComparison
                label="15m USDT activity"
                current={regime?.quoteVolume.current ?? null}
                p95={interpretive ? regime.quoteVolume.p95 : null}
                exceeded={interpretive ? regime.quoteVolume.exceeded : null}
                format={formatCompactMetric}
              />
              {regime ? <RegimeMatrix regime={regime} /> : null}
              <dl className="regime-meta">
                <div><dt>Samples</dt><dd>{formatValue(regime?.samples)}</dd></div>
                <div><dt>Evaluation</dt><dd>{formatDate(regime?.evaluationEnd ?? null)}</dd></div>
                {regime?.basisTime ? <div><dt>Last-valid basis</dt><dd>{formatDate(regime.basisTime)}</dd></div> : null}
                <div><dt>Snapshot as-of</dt><dd>{formatDate(dashboard.asOf)}</dd></div>
              </dl>
              {regime?.warning ? (
                <p className={`market-regime-warning ${statusTone(regime.status)}`} role="status">
                  {regime.warning}
                </p>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function SymbolPicker({
  selected,
  onSelect,
}: {
  selected: SymbolName;
  onSelect: (symbol: SymbolName) => void;
}) {
  return (
    <div className="symbol-picker" aria-label="Select market">
      {symbols.map((symbol) => (
        <button
          key={symbol}
          type="button"
          aria-pressed={selected === symbol}
          onClick={() => onSelect(symbol)}
        >
          {symbol === "BTCUSDT" ? "BTC" : "ETH"}
        </button>
      ))}
    </div>
  );
}

function IntervalPicker({
  selected,
  onSelect,
}: {
  selected: ChartInterval;
  onSelect: (interval: ChartInterval) => void;
}) {
  return (
    <div className="interval-picker" aria-label="Select candle interval">
      {ChartIntervals.map((interval) => (
        <button
          key={interval}
          type="button"
          aria-pressed={selected === interval}
          onClick={() => onSelect(interval)}
        >
          {interval}
        </button>
      ))}
    </div>
  );
}

const indicatorLabels: Array<[keyof IndicatorVisibility, string]> = [
  ["ema20", "EMA 20"],
  ["ema50", "EMA 50"],
  ["bollinger", "Bollinger 20, 2σ"],
  ["rsi", "RSI 14"],
  ["regime", "15m regime"],
];

function IndicatorPicker({
  selected,
  onToggle,
}: {
  selected: IndicatorVisibility;
  onToggle: (indicator: keyof IndicatorVisibility) => void;
}) {
  return (
    <div className="indicator-picker" aria-label="Select chart indicators">
      {indicatorLabels.map(([indicator, label]) => (
        <button
          key={indicator}
          type="button"
          aria-pressed={selected[indicator]}
          onClick={() => onToggle(indicator)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function MarketStats({ overview }: { overview: Overview | null }) {
  return (
    <aside className="market-stats" aria-label="Market metrics">
      {symbols.map((symbol) => {
        const market = overview?.markets[symbol];
        return (
          <Card key={symbol} title={`${symbol} 24h summary`}>
            {market?.summary ? (
              <>
                <Value
                  label="Open / high"
                  value={`${market.summary.open} / ${market.summary.high}`}
                />
                <Value
                  label="Low / close"
                  value={`${market.summary.low} / ${market.summary.close}`}
                />
                <Value
                  label="Change"
                  value={formatPercent(market.summary.changePercent)}
                />
                <Value
                  label="Base / quote volume"
                  value={`${market.summary.baseVolume} / ${market.summary.quoteVolume}`}
                />
              </>
            ) : (
              <p className="empty">
                Insufficient {Math.max(0, 1440 - (market?.missing ?? 1440))}
                /1440 closed 1m candles.
              </p>
            )}
          </Card>
        );
      })}

      <Card title="Latency">
        <Value
          label="Latest"
          value={
            overview?.latency.latest == null
              ? "Unknown"
              : `${overview.latency.latest} ms`
          }
        />
        <Value
          label="p50 / p95"
          value={
            overview?.latency.p50 == null || overview.latency.p95 == null
              ? "Unknown"
              : `${overview.latency.p50} / ${overview.latency.p95} ms`
          }
        />
        <p className="muted">
          {overview?.latency.insufficient
            ? `Insufficient ${overview.latency.samples} samples.`
            : `${overview?.latency.samples ?? "Unknown"} samples.`}
        </p>
      </Card>

      <Card title="Throughput">
        <Value
          label="Rolling messages / min"
          value={formatValue(overview?.messagesPerMinute)}
        />
      </Card>
    </aside>
  );
}

function BackfillDetail({ overview }: { overview: Overview | null }) {
  return (
    <section
      className="backfill-detail card"
      aria-label="Per-symbol backfill detail"
    >
      {symbols.map((symbol) => {
        const backfill = overview?.markets[symbol].backfill;
        return (
          <div key={symbol}>
            <h2>{symbol} backfill</h2>
            <Value
              label="Status / recovered"
              value={
                backfill
                  ? `${backfill.status} / ${backfill.recovered}`
                  : "Unknown"
              }
            />
            <Value
              label="Started / target"
              value={
                backfill
                  ? `${formatDate(backfill.startedAt)} / ${formatDate(
                      backfill.targetOpenTime,
                    )}`
                  : "Unknown"
              }
            />
            <Value
              label="Reached / completed"
              value={
                backfill
                  ? `${formatDate(backfill.reachedOpenTime)} / ${formatDate(
                      backfill.completedAt,
                    )}`
                  : "Unknown"
              }
            />
          </div>
        );
      })}
    </section>
  );
}

function EventTimeline({
  events,
  stream,
  error,
}: {
  events: Event[];
  stream: Dashboard["stream"];
  error: string | null;
}) {
  return (
    <section className="timeline card" aria-labelledby="events-title">
      <div className="panel-heading">
        <h2 id="events-title">Recent operational events</h2>
        <span className={`semantic ${statusTone(stream.toUpperCase())}`}>
          Stream {stream}
        </span>
      </div>
      {error ? (
        <p className="empty" role="status">
          Event timeline refresh failed; showing the last available events.
        </p>
      ) : null}
      {events.length ? (
        <ol>
          {events.slice(0, 10).map((event) => (
            <li key={event.id}>
              <time>{formatDate(event.createdAt)}</time>
              <div>
                <strong>
                  {event.type}
                  {event.symbol ? ` · ${event.symbol}` : ""}
                </strong>
                <p>{event.message}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="empty">No recent structured events are available.</p>
      )}
    </section>
  );
}

const defaultIndicators: IndicatorVisibility = {
  ema20: false,
  ema50: false,
  bollinger: false,
  rsi: false,
  regime: true,
};
const INDICATOR_STORAGE_KEY = "operations-dashboard:chart-indicators";

export function OperationsDashboard() {
  const [symbol, setSymbol] = useState<SymbolName>("BTCUSDT");
  const [interval, setInterval] = useState<ChartInterval>("1m");
  const [indicators, setIndicators] =
    useState<IndicatorVisibility>(defaultIndicators);
  const [indicatorSettingsLoaded, setIndicatorSettingsLoaded] = useState(false);
  const dashboard = useDashboard(symbol, interval);
  const selectedRegime = presentedMarketRegime(dashboard, symbol);

  useEffect(() => {
    let loaded = defaultIndicators;
    try {
      const saved = window.localStorage.getItem(INDICATOR_STORAGE_KEY);
      if (saved) {
        const candidate = JSON.parse(saved) as Partial<IndicatorVisibility>;
        loaded = Object.fromEntries(
          Object.entries(defaultIndicators).map(([key, value]) => [
            key,
            typeof candidate[key as keyof IndicatorVisibility] === "boolean"
              ? candidate[key as keyof IndicatorVisibility]
              : value,
          ]),
        ) as IndicatorVisibility;
      }
    } catch {
      loaded = defaultIndicators;
    }

    const timer = window.setTimeout(() => {
      setIndicators(loaded);
      setIndicatorSettingsLoaded(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!indicatorSettingsLoaded) return;
    try {
      window.localStorage.setItem(
        INDICATOR_STORAGE_KEY,
        JSON.stringify(indicators),
      );
    } catch {
      // Persisting display preferences is optional.
    }
  }, [indicatorSettingsLoaded, indicators]);

  const toggleIndicator = (indicator: keyof IndicatorVisibility) => {
    setIndicators((current) => ({ ...current, [indicator]: !current[indicator] }));
  };

  return (
    <main className="console-shell">
      <DashboardHeader dashboard={dashboard} />
      <DashboardNotice dashboard={dashboard} />
      <OperationalSummary overview={dashboard.overview} />
      <MarketRegimeSection dashboard={dashboard} />

      <section className="market-grid">
        <section className="chart-panel" aria-labelledby="market-chart-title">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">{interval} CANDLES</p>
              <h2 id="market-chart-title">{symbol}</h2>
            </div>
            <div className="chart-controls">
              <IntervalPicker selected={interval} onSelect={setInterval} />
              <SymbolPicker selected={symbol} onSelect={setSymbol} />
            </div>
          </div>
          <div className="indicator-toolbar">
            <span>Display overlays</span>
            <IndicatorPicker selected={indicators} onToggle={toggleIndicator} />
          </div>
          <MarketChart
            candles={dashboard.candles}
            symbol={symbol}
            interval={interval}
            source={dashboard.candles.at(-1)?.source ?? "Unavailable"}
            stale={dashboard.stale}
            loading={dashboard.loading}
            canLoadOlder={dashboard.canLoadOlder}
            historyRetentionCapped={dashboard.historyRetentionCapped}
            loadingOlder={dashboard.loadingOlder}
            historyError={dashboard.historyError}
            indicators={indicators}
            marketRegime={selectedRegime}
            onLoadOlder={dashboard.loadOlder}
          />
        </section>
        <MarketStats overview={dashboard.overview} />
      </section>

      <BackfillDetail overview={dashboard.overview} />
      <EventTimeline
        events={dashboard.events}
        stream={dashboard.stream}
        error={dashboard.eventsError}
      />
    </main>
  );
}
