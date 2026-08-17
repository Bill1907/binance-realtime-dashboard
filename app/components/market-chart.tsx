"use client";

import { useEffect, useMemo, useRef } from "react";
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type Logical,
  type LogicalRange,
  type UTCTimestamp,
} from "lightweight-charts";

import type { MarketRegimeDto } from "@/src/shared/api";
import type { ChartInterval } from "@/src/shared/contracts";
import {
  calculateBollingerBands,
  calculateEma,
  calculateRsi,
} from "@/src/shared/technical-indicators";
import type { Candle } from "../hooks/use-dashboard";

const LOAD_THRESHOLD_BARS = 30;
const INITIAL_VISIBLE_BARS = 100;
const PRICE_CHART_HEIGHT = 330;
const RSI_CHART_HEIGHT = 440;

export type IndicatorVisibility = {
  ema20: boolean;
  ema50: boolean;
  bollinger: boolean;
  rsi: boolean;
  regime: boolean;
};

type ChartPoint = {
  time: UTCTimestamp;
  end: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

type MarketChartProps = {
  candles: Candle[];
  symbol: string;
  interval: ChartInterval;
  source: string;
  stale: boolean;
  loading: boolean;
  canLoadOlder: boolean;
  historyRetentionCapped: boolean;
  loadingOlder: boolean;
  historyError: string | null;
  indicators: IndicatorVisibility;
  marketRegime: MarketRegimeDto | null;
  onLoadOlder: () => void;
};

type LineSeries = ISeriesApi<"Line">;

function minimumBarSpacing(chart: IChartApi, candleCount: number): number {
  if (candleCount === 0) return 0.5;
  return Math.max(0.5, chart.timeScale().width() / candleCount);
}

function normalizeCandles(candles: Candle[]): ChartPoint[] {
  return candles.map((candle) => ({
    time: Math.floor(Date.parse(candle.start) / 1_000) as UTCTimestamp,
    end: Math.floor(Date.parse(candle.end) / 1_000) as UTCTimestamp,
    open: Number(candle.open),
    high: Number(candle.high),
    low: Number(candle.low),
    close: Number(candle.close),
    volume: Number(candle.baseVolume),
  }));
}

function lineData(points: ChartPoint[], values: Array<number | null>) {
  return values.flatMap((value, index) =>
    value == null ? [] : [{ time: points[index]!.time, value }],
  );
}

function latestValue(values: Array<number | null>): number | null {
  for (let index = values.length - 1; index >= 0; index--) {
    if (values[index] != null) return values[index]!;
  }
  return null;
}

function formatIndicatorValue(value: number | null): string {
  return value == null ? "warming up" : value.toFixed(2);
}

function coordinateAtTimestamp(
  chart: IChartApi,
  points: ChartPoint[],
  timestamp: number,
): number | null {
  let index = points.findIndex(
    (point) => timestamp >= point.time && timestamp <= point.end + 1,
  );
  const lastPoint = points.at(-1);
  if (index < 0 && lastPoint && timestamp === lastPoint.end + 1) {
    index = points.length - 1;
  }
  if (index < 0) return null;

  const center = chart.timeScale().logicalToCoordinate(index as Logical);
  if (center == null) return null;
  const adjacent =
    chart.timeScale().logicalToCoordinate((index + 1) as Logical) ??
    chart.timeScale().logicalToCoordinate((index - 1) as Logical);
  if (adjacent == null) return center;
  const pitch = Math.abs(adjacent - center);
  const point = points[index]!;
  const duration = point.end + 1 - point.time;
  const fraction = duration > 0 ? (timestamp - point.time) / duration : 0.5;
  return center - pitch / 2 + Math.max(0, Math.min(1, fraction)) * pitch;
}

function positionRegimeOverlay(
  chart: IChartApi,
  overlay: HTMLDivElement | null,
  points: ChartPoint[],
  regime: MarketRegimeDto | null,
): void {
  if (
    !overlay ||
    !regime?.evaluationEnd ||
    !regime.regime ||
    (regime.status !== "CURRENT" && regime.status !== "LAST_VALID")
  ) {
    if (overlay) overlay.hidden = true;
    return;
  }

  const evaluationEnd = Date.parse(regime.evaluationEnd) / 1_000;
  const evaluationStart = evaluationEnd - 15 * 60;
  const left = coordinateAtTimestamp(chart, points, evaluationStart);
  const right = coordinateAtTimestamp(chart, points, evaluationEnd);
  if (left == null || right == null) {
    overlay.hidden = true;
    return;
  }

  overlay.hidden = false;
  overlay.style.left = `${Math.min(left, right)}px`;
  overlay.style.width = `${Math.max(3, Math.abs(right - left))}px`;
}

function regimeExplanation(regime: MarketRegimeDto): string {
  if (regime.regime === "ABNORMAL") {
    return "Price range and USDT activity both exceeded their recent 7-day p95.";
  }
  if (regime.rangePercent.exceeded) {
    return "Price range exceeded its recent 7-day p95; USDT activity remained within range.";
  }
  if (regime.quoteVolume.exceeded) {
    return "USDT activity exceeded its recent 7-day p95; price range remained within range.";
  }
  return "Price range and USDT activity both remained within their recent 7-day ranges.";
}

export function MarketChart({
  candles,
  symbol,
  interval,
  source,
  stale,
  loading,
  canLoadOlder,
  historyRetentionCapped,
  loadingOlder,
  historyError,
  indicators,
  marketRegime,
  onLoadOlder,
}: MarketChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const regimeOverlayRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ema20SeriesRef = useRef<LineSeries | null>(null);
  const ema50SeriesRef = useRef<LineSeries | null>(null);
  const bollingerMiddleRef = useRef<LineSeries | null>(null);
  const bollingerUpperRef = useRef<LineSeries | null>(null);
  const bollingerLowerRef = useRef<LineSeries | null>(null);
  const rsiSeriesRef = useRef<LineSeries | null>(null);
  const fittedSelectionRef = useRef<string | null>(null);
  const previousDataRef = useRef<ChartPoint[]>([]);
  const currentDataRef = useRef<ChartPoint[]>([]);
  const currentRegimeRef = useRef(marketRegime);
  const loadOlderRef = useRef(onLoadOlder);
  const canLoadOlderRef = useRef(canLoadOlder);
  const data = useMemo(() => normalizeCandles(candles), [candles]);
  const indicatorData = useMemo(() => {
    const closes = data.map((point) => point.close);
    return {
      ema20: calculateEma(closes, 20),
      ema50: calculateEma(closes, 50),
      bollinger: calculateBollingerBands(closes, 20, 2),
      rsi: calculateRsi(closes, 14),
    };
  }, [data]);

  useEffect(() => {
    currentDataRef.current = data;
    currentRegimeRef.current = indicators.regime ? marketRegime : null;
  }, [data, indicators.regime, marketRegime]);

  useEffect(() => {
    loadOlderRef.current = onLoadOlder;
    canLoadOlderRef.current = canLoadOlder;
  }, [onLoadOlder, canLoadOlder]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      width: container.clientWidth,
      height: PRICE_CHART_HEIGHT,
      layout: {
        background: { type: ColorType.Solid, color: "#111821" },
        textColor: "#aebdca",
        panes: {
          separatorColor: "#2a3a49",
          separatorHoverColor: "#61c9d566",
        },
      },
      grid: {
        vertLines: { color: "#1b2935" },
        horzLines: { color: "#1b2935" },
      },
      rightPriceScale: { borderColor: "#2a3a49" },
      timeScale: {
        borderColor: "#2a3a49",
        timeVisible: true,
        fixLeftEdge: true,
        fixRightEdge: true,
      },
      crosshair: {
        vertLine: { labelBackgroundColor: "#294257" },
        horzLine: { labelBackgroundColor: "#294257" },
      },
    });
    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#45c49a",
      downColor: "#ed6a5e",
      borderVisible: false,
      wickUpColor: "#45c49a",
      wickDownColor: "#ed6a5e",
    });
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
    });
    const lineDefaults = {
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      lineWidth: 2 as const,
    };
    ema20SeriesRef.current = chart.addSeries(LineSeries, {
      ...lineDefaults,
      color: "#61c9d5",
      title: "EMA 20",
    });
    ema50SeriesRef.current = chart.addSeries(LineSeries, {
      ...lineDefaults,
      color: "#e8b95d",
      title: "EMA 50",
    });
    bollingerMiddleRef.current = chart.addSeries(LineSeries, {
      ...lineDefaults,
      color: "#9c8bea",
      lineStyle: LineStyle.Dashed,
      lineWidth: 1,
      title: "BB 20",
    });
    bollingerUpperRef.current = chart.addSeries(LineSeries, {
      ...lineDefaults,
      color: "#8e7bd466",
      lineWidth: 1,
      title: "BB upper",
    });
    bollingerLowerRef.current = chart.addSeries(LineSeries, {
      ...lineDefaults,
      color: "#8e7bd466",
      lineWidth: 1,
      title: "BB lower",
    });
    const rsiSeries = chart.addSeries(
      LineSeries,
      {
        color: "#d590e8",
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: true,
        crosshairMarkerVisible: true,
        title: "RSI 14",
        visible: false,
        autoscaleInfoProvider: () => ({
          priceRange: { minValue: 0, maxValue: 100 },
        }),
      },
      1,
    );
    rsiSeries.createPriceLine({
      price: 70,
      color: "#ed6a5e88",
      lineStyle: LineStyle.Dashed,
      lineWidth: 1,
      axisLabelVisible: true,
      title: "70",
    });
    rsiSeries.createPriceLine({
      price: 30,
      color: "#45c49a88",
      lineStyle: LineStyle.Dashed,
      lineWidth: 1,
      axisLabelVisible: true,
      title: "30",
    });
    rsiSeriesRef.current = rsiSeries;
    chart.panes()[1]?.setHeight(0);

    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.78, bottom: 0 },
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;

    const updateRegimeOverlay = () => {
      positionRegimeOverlay(
        chart,
        regimeOverlayRef.current,
        currentDataRef.current,
        currentRegimeRef.current,
      );
    };
    const handleVisibleRange = (range: LogicalRange | null) => {
      updateRegimeOverlay();
      if (
        range &&
        range.from < LOAD_THRESHOLD_BARS &&
        canLoadOlderRef.current
      ) {
        loadOlderRef.current();
      }
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(handleVisibleRange);

    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        chart.applyOptions({ width: Math.floor(entry.contentRect.width) });
        chart.timeScale().applyOptions({
          minBarSpacing: minimumBarSpacing(
            chart,
            previousDataRef.current.length,
          ),
        });
        updateRegimeOverlay();
      }
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleVisibleRange);
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      ema20SeriesRef.current = null;
      ema50SeriesRef.current = null;
      bollingerMiddleRef.current = null;
      bollingerUpperRef.current = null;
      bollingerLowerRef.current = null;
      rsiSeriesRef.current = null;
      previousDataRef.current = [];
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    if (!chart || !candleSeries || !volumeSeries) return;

    const previousData = previousDataRef.current;
    const visibleRange = chart.timeScale().getVisibleLogicalRange();
    const previousFirstTime = previousData[0]?.time;

    chart.timeScale().applyOptions({
      minBarSpacing: minimumBarSpacing(chart, data.length),
    });
    candleSeries.setData(data);
    volumeSeries.setData(
      data.map((point) => ({
        time: point.time,
        value: point.volume,
        color: point.close >= point.open ? "#277b6499" : "#9c424099",
      })),
    );
    ema20SeriesRef.current?.setData(
      indicators.ema20 ? lineData(data, indicatorData.ema20) : [],
    );
    ema50SeriesRef.current?.setData(
      indicators.ema50 ? lineData(data, indicatorData.ema50) : [],
    );
    bollingerMiddleRef.current?.setData(
      indicators.bollinger
        ? lineData(data, indicatorData.bollinger.middle)
        : [],
    );
    bollingerUpperRef.current?.setData(
      indicators.bollinger
        ? lineData(data, indicatorData.bollinger.upper)
        : [],
    );
    bollingerLowerRef.current?.setData(
      indicators.bollinger
        ? lineData(data, indicatorData.bollinger.lower)
        : [],
    );

    rsiSeriesRef.current?.applyOptions({ visible: indicators.rsi });
    chart.panes()[1]?.setHeight(indicators.rsi ? 100 : 0);
    rsiSeriesRef.current?.setData(
      indicators.rsi ? lineData(data, indicatorData.rsi) : [],
    );
    chart.applyOptions({
      height: indicators.rsi ? RSI_CHART_HEIGHT : PRICE_CHART_HEIGHT,
    });

    const selection = `${symbol}:${interval}`;
    if (data.length > 0 && fittedSelectionRef.current !== selection) {
      if (data.length > INITIAL_VISIBLE_BARS) {
        chart.timeScale().setVisibleLogicalRange({
          from: data.length - INITIAL_VISIBLE_BARS,
          to: data.length - 1,
        });
      } else {
        chart.timeScale().fitContent();
      }
      fittedSelectionRef.current = selection;
    } else if (visibleRange && previousFirstTime !== undefined) {
      const previousIndexByTime = new Map(
        previousData.map((point, index) => [point.time, index]),
      );
      const sharedIndex = data.findIndex((point) =>
        previousIndexByTime.has(point.time),
      );
      if (sharedIndex >= 0) {
        const offset =
          sharedIndex -
          previousIndexByTime.get(data[sharedIndex]!.time)!;
        chart.timeScale().setVisibleLogicalRange({
          from: visibleRange.from + offset,
          to: visibleRange.to + offset,
        });
      }
    }

    previousDataRef.current = data;
    positionRegimeOverlay(
      chart,
      regimeOverlayRef.current,
      data,
      indicators.regime ? marketRegime : null,
    );
  }, [data, indicatorData, indicators, interval, marketRegime, symbol]);

  const summaryId = `chart-summary-${symbol}`;
  const accessibleCandles = candles.slice(-20);
  const historyStatus = loading
    ? "Loading candles…"
    : loadingOlder
    ? "Loading earlier candles…"
    : historyError
      ? `Earlier candles unavailable: ${historyError}`
      : canLoadOlder
        ? "Scroll left to load earlier candles."
        : historyRetentionCapped
          ? "50,000-candle client retention limit reached."
        : "Oldest available candle reached.";
  const displayedRegime =
    indicators.regime &&
    marketRegime?.evaluationEnd &&
    marketRegime.regime &&
    (marketRegime.status === "CURRENT" || marketRegime.status === "LAST_VALID")
      ? marketRegime
      : null;
  const activeIndicators = [
    indicators.ema20
      ? `EMA 20 ${formatIndicatorValue(latestValue(indicatorData.ema20))}`
      : null,
    indicators.ema50
      ? `EMA 50 ${formatIndicatorValue(latestValue(indicatorData.ema50))}`
      : null,
    indicators.bollinger
      ? `BB mid ${formatIndicatorValue(latestValue(indicatorData.bollinger.middle))}`
      : null,
    indicators.rsi
      ? `RSI 14 ${formatIndicatorValue(latestValue(indicatorData.rsi))}`
      : null,
  ].filter(Boolean);

  return (
    <div className={`chart-wrap ${indicators.rsi ? "with-rsi" : ""}`}>
      <div
        ref={containerRef}
        title={`Source: ${source}`}
        aria-label={`${symbol} ${interval} candlestick, volume, and selected indicator chart`}
        aria-describedby={summaryId}
      />
      <div
        ref={regimeOverlayRef}
        className={`regime-window-overlay regime-${displayedRegime?.regime?.toLowerCase() ?? "normal"}`}
        title={displayedRegime ? regimeExplanation(displayedRegime) : undefined}
        hidden={!displayedRegime}
        aria-hidden="true"
      />
      {displayedRegime ? (
        <div className={`regime-chart-callout regime-${displayedRegime.regime!.toLowerCase()}`}>
          <strong>15m {displayedRegime.regime}</strong>
          <span>{regimeExplanation(displayedRegime)}</span>
        </div>
      ) : null}
      {activeIndicators.length ? (
        <div className="indicator-legend" aria-label="Latest technical indicator values">
          {activeIndicators.map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>
      ) : null}
      {data.length === 0 && !loading && (
        <div className="chart-empty chart-empty-overlay" role="status">
          No valid {interval} candles are available for {symbol}.
          <span>Source: {source}</span>
        </div>
      )}
      {stale && (
        <span className="chart-stale" aria-label="Chart data may be stale">
          STALE DATA
        </span>
      )}
      <p className="chart-source">
        Source: {source} · {candles.length} candles · {historyStatus}
      </p>
      {(canLoadOlder || loadingOlder || historyError) && (
        <button type="button" onClick={onLoadOlder} disabled={loadingOlder}>
          {historyError
            ? "Retry earlier history"
            : loadingOlder
              ? "Loading earlier history…"
              : "Load earlier history"}
        </button>
      )}
      <div id={summaryId} className="sr-only">
        <p>{`${symbol} latest ${accessibleCandles.length} ${interval} candles.`}</p>
        <p aria-live="polite">{historyStatus}</p>
        {activeIndicators.length ? (
          <p>{`Selected indicators: ${activeIndicators.join(", ")}.`}</p>
        ) : null}
        {displayedRegime ? (
          <p>{`Completed 15-minute regime ${displayedRegime.regime}. ${regimeExplanation(displayedRegime)}`}</p>
        ) : null}
        <table>
          <caption>{`${symbol} ${interval} candle and volume data`}</caption>
          <thead>
            <tr>
              <th>Open time</th>
              <th>Open</th>
              <th>High</th>
              <th>Low</th>
              <th>Close</th>
              <th>Base volume</th>
            </tr>
          </thead>
          <tbody>
            {accessibleCandles.map((candle) => (
              <tr key={candle.start}>
                <td>{candle.start}</td>
                <td>{candle.open}</td>
                <td>{candle.high}</td>
                <td>{candle.low}</td>
                <td>{candle.close}</td>
                <td>{candle.baseVolume}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
