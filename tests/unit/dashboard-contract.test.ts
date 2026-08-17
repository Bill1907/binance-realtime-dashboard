import { describe, expect, test } from "bun:test";

async function read(path: string) {
  return Bun.file(path).text();
}

describe("operations dashboard contract without browser dependencies", () => {
  test("renders canonical operational DTO fields through the dashboard adapter", async () => {
    const hook = await read("app/hooks/use-dashboard.ts");

    expect(hook).toContain("CandleDto as Candle");
    expect(hook).toContain("EventDto as Event");
    expect(hook).toContain("OverviewDto as Overview");
    expect(hook).toContain("OverviewDtoSchema");
    expect(hook).toContain("ApiEnvelopeSchema");
    expect(hook).toContain('"/api/overview"');
    expect(hook).toContain(
      "`/api/candles?symbol=${selection.symbol}&interval=${selection.interval}&limit=${CANDLE_PAGE_SIZE}`",
    );
    expect(hook).toContain('"/api/events"');
    expect(hook).toContain('new EventSource("/api/stream")');
  });

  test("exposes accessible operations controls and a v5 candlestick plus volume chart", async () => {
    const [dashboard, chart] = await Promise.all([
      read("app/components/operations-dashboard.tsx"),
      read("app/components/market-chart.tsx"),
    ]);
    const client = `${dashboard}\n${chart}`;

    expect(client).not.toMatch(/binance\.com|https?:\/\//i);
    expect(client).not.toMatch(/\b(strategy|pnl|profit\s*and\s*loss)\b/i);
    for (const label of [
      "MARKET DATA OPERATIONS",
      "Freshness",
      "Completeness",
      "WebSocket",
      "Backfill",
      "Recent operational events",
    ]) {
      expect(dashboard).toContain(label);
    }
    expect(dashboard).toContain("const symbols: readonly SymbolName[] = Symbols;");
    expect(dashboard).toContain('aria-label="Select market"');
    expect(dashboard).toContain('aria-label="Select candle interval"');
    expect(dashboard).toContain("ChartIntervals.map((interval)");
    expect(dashboard).toContain("aria-pressed={selected === symbol}");
    expect(dashboard).toContain("aria-pressed={selected === interval}");
    expect(dashboard).toContain(
      'role={dashboard.error ? "alert" : "status"}',
    );
    expect(chart).toContain("CandlestickSeries");
    expect(chart).toContain("HistogramSeries");
    expect(chart).toContain("chart.addSeries(CandlestickSeries");
    expect(chart).toContain("chart.addSeries(HistogramSeries");
    expect(chart).toContain("Number(candle.baseVolume)");
    expect(chart).toContain('role="status"');
  });

  test("places server-validated market regimes between trust summary and detail", async () => {
    const dashboard = await read("app/components/operations-dashboard.tsx");
    const summary = dashboard.indexOf("<OperationalSummary");
    const regimes = dashboard.indexOf("<MarketRegimeSection");
    const detail = dashboard.indexOf('<section className="market-grid">');

    expect(summary).toBeGreaterThan(-1);
    expect(regimes).toBeGreaterThan(summary);
    expect(detail).toBeGreaterThan(regimes);
    expect(dashboard).toContain("15-minute market regime");
    expect(dashboard).toContain("symbols.map((symbol)");
    expect(dashboard).toContain("regimeNarrative");
    expect(dashboard).toContain("RegimeComparison");
    expect(dashboard).toContain("RegimeMatrix");
    expect(dashboard).toContain("15m price range");
    expect(dashboard).toContain("15m USDT activity");
    expect(dashboard).toContain("rangePercent.exceeded");
    expect(dashboard).toContain("quoteVolume.exceeded");
    expect(dashboard).toContain("market-regime-warning");
    expect(dashboard).toContain('role="status"');
    expect(dashboard).toContain("resolveMarketRegimePresentation");
    expect(dashboard).toContain('regime?.status === "CURRENT"');
    expect(dashboard).toContain("const regimeTone");
  });

  test("renders server classifications without client trading signals", async () => {
    const dashboard = await read("app/components/operations-dashboard.tsx");

    expect(dashboard).not.toMatch(
      /percentile|nearestRank|\.sort\(|binance|\b(?:buy|sell)\b|prediction|forecast|recommendation/i,
    );
    expect(dashboard).not.toMatch(/(?:Number|parseFloat)\([^)]*(?:rangePercent|quoteVolume)|(?:rangePercent|quoteVolume)\.(?:current|p95)\.(?:plus|minus|mul|div|cmp)/);
    expect(dashboard).toContain("rangePercent.p95");
    expect(dashboard).toContain("quoteVolume.p95");
  });

  test("provides persistent technical indicator toggles and chart layers", async () => {
    const [dashboard, chart] = await Promise.all([
      read("app/components/operations-dashboard.tsx"),
      read("app/components/market-chart.tsx"),
    ]);

    for (const label of ["EMA 20", "EMA 50", "Bollinger 20, 2σ", "RSI 14", "15m regime"]) {
      expect(dashboard).toContain(label);
    }
    expect(dashboard).toContain('aria-label="Select chart indicators"');
    expect(dashboard).toContain("INDICATOR_STORAGE_KEY");
    expect(dashboard).toContain("window.localStorage");
    expect(chart).toContain("calculateEma");
    expect(chart).toContain("calculateBollingerBands");
    expect(chart).toContain("calculateRsi");
    expect(chart).toContain("LineSeries");
    expect(chart).toContain("chart.addSeries(");
    expect(chart).toContain("visible: false");
    expect(chart).toContain("rsiSeriesRef.current?.applyOptions");
    expect(chart).not.toContain("chart.removePane(1)");
    expect(chart).toContain("regime-window-overlay");
    expect(chart).toContain("regime-chart-callout");
  });

  test("keeps the chart instance mounted while live data changes", async () => {
    const chart = await read("app/components/market-chart.tsx");

    expect(chart).toContain("const chartRef = useRef<IChartApi | null>(null)");
    expect(chart).toContain("candleSeries.setData(data)");
    expect(chart).toContain("volumeSeries.setData(");
    expect(chart).toContain("subscribeVisibleLogicalRangeChange");
    expect(chart).toContain("fixLeftEdge: true");
    expect(chart).toContain("fixRightEdge: true");
    expect(chart).toContain("minBarSpacing: minimumBarSpacing(chart, data.length)");
    expect(chart).toContain("chart.timeScale().width() / candleCount");
    expect(chart).toContain("to: data.length - 1");
    expect(chart).toContain("visibleRange.from + offset");
    expect(chart).toContain("previousIndexByTime");
    expect(chart).toContain("Load earlier history");
    expect(chart).not.toMatch(/chart\.remove\(\);\s*\n\s*}, \[data/);
  });

  test("does not show the foreground refresh indicator for stream updates", async () => {
    const hook = await read("app/hooks/use-dashboard.ts");

    expect(hook).toContain("const handleUpdate = () => {");
    expect(hook).toContain("streamRefreshRef.current!.request()");
    expect(hook).toContain("createTrailingRefreshCoordinator");
    expect(hook).toContain("refresh: () => refresh({ showIndicator: true })");
    expect(hook).toContain("&before=${encodeURIComponent(before)}");
    expect(hook).toContain("loadOlder,");
  });
});
