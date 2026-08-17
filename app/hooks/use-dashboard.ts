"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import {
  ApiEnvelopeSchema,
  CandleDtoSchema,
  EventDtoSchema,
  OverviewDtoSchema,
} from "@/src/shared/api";
import type {
  CandleDto as Candle,
  EventDto as Event,
  MarketDto as Market,
  OverviewDto as Overview,
  SystemHealth as Health,
} from "@/src/shared/api";
import { createTrailingRefreshCoordinator } from "@/src/shared/refresh-coordinator";
import {
  CANDLE_PAGE_SIZE,
  MAX_CANDLE_PAGE_SIZE,
  MAX_LOADED_CANDLES,
  type ChartInterval,
  type MarketSymbol as SymbolName,
} from "@/src/shared/contracts";

export type {
  Candle,
  ChartInterval,
  Event,
  Health,
  Market,
  Overview,
  SymbolName,
};

type StreamStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

type DashboardState = {
  overview: Overview | null;
  candles: Candle[];
  candleKey: string | null;
  canLoadOlder: boolean;
  loadingOlder: boolean;
  historyError: string | null;
  events: Event[];
  asOf: string | null;
  loading: boolean;
  refreshing: boolean;
  stream: StreamStatus;
  error: string | null;
  stale: boolean;
  heartbeatExpired: boolean;
};

type RefreshOptions = {
  signal?: AbortSignal;
  showIndicator?: boolean;
};

const initialState: DashboardState = {
  overview: null,
  candles: [],
  candleKey: null,
  canLoadOlder: false,
  loadingOlder: false,
  historyError: null,
  events: [],
  asOf: null,
  loading: true,
  refreshing: false,
  stream: "connecting",
  error: null,
  stale: false,
  heartbeatExpired: false,
};

const HEARTBEAT_TIMEOUT_MS = 15_000;
const CandlePageSchema = z
  .array(CandleDtoSchema)
  .max(MAX_CANDLE_PAGE_SIZE);
const EventListSchema = z.array(EventDtoSchema).max(100);

async function getValidated<T extends z.ZodTypeAny>(
  path: string,
  signal: AbortSignal,
  schema: T,
): Promise<z.infer<T>> {
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`${path} returned ${response.status}`);
  }

  const result = schema.safeParse(await response.json());
  if (!result.success) {
    const reason = result.error.issues[0]?.message ?? "invalid payload";
    throw new Error(`Dashboard contract error: ${path} ${reason}`);
  }

  return result.data;
}

function heartbeatHasExpired(overview: Overview | null): boolean {
  const heartbeat = overview?.collector.heartbeatAt;
  if (!heartbeat) return overview !== null;
  return Date.now() - Date.parse(heartbeat) >= HEARTBEAT_TIMEOUT_MS;
}

function mergeCandles(existing: Candle[], incoming: Candle[]): Candle[] {
  const candles = new Map(existing.map((candle) => [candle.start, candle]));
  for (const candle of incoming) candles.set(candle.start, candle);

  return [...candles.values()]
    .sort((left, right) => Date.parse(left.start) - Date.parse(right.start))
    .slice(-MAX_LOADED_CANDLES);
}

function selectionKey(symbol: SymbolName, interval: ChartInterval): string {
  return `${symbol}:${interval}`;
}

export function useDashboard(symbol: SymbolName, interval: ChartInterval) {
  const [state, setState] = useState(initialState);
  const stateRef = useRef(state);
  const selectionRef = useRef({ symbol, interval });
  const sourceRef = useRef<EventSource | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const olderControllerRef = useRef<AbortController | null>(null);
  const loadingOlderRef = useRef(false);
  const connectionFailuresRef = useRef(0);
  const latestRequestRef = useRef(0);
  const streamClosedRef = useRef(false);

  stateRef.current = state;
  selectionRef.current = { symbol, interval };

  const refresh = useCallback(async (options: RefreshOptions = {}) => {
    const controller = options.signal ? null : new AbortController();
    const signal = options.signal ?? controller!.signal;
    const requestId = ++latestRequestRef.current;

    setState((current) => ({
      ...current,
      refreshing: Boolean(options.showIndicator && !current.loading),
      error: null,
    }));

    try {
      const selection = selectionRef.current;
      const candleKey = selectionKey(selection.symbol, selection.interval);
      const [overview, candles, events] = await Promise.all([
        getValidated(
          "/api/overview",
          signal,
          ApiEnvelopeSchema(OverviewDtoSchema),
        ),
        getValidated(
          `/api/candles?symbol=${selection.symbol}&interval=${selection.interval}&limit=${CANDLE_PAGE_SIZE}`,
          signal,
          ApiEnvelopeSchema(CandlePageSchema),
        ),
        getValidated(
          "/api/events",
          signal,
          ApiEnvelopeSchema(EventListSchema),
        ),
      ]);

      if (signal.aborted || requestId !== latestRequestRef.current) return;

      setState((current) => {
        const sameSelection = current.candleKey === candleKey;
        return {
          ...current,
          overview: overview.data,
          candles: sameSelection
            ? mergeCandles(current.candles, candles.data)
            : candles.data,
          candleKey,
          canLoadOlder: sameSelection
            ? current.canLoadOlder
            : candles.data.length === CANDLE_PAGE_SIZE,
          loadingOlder: false,
          historyError: null,
          events: events.data,
          asOf: overview.asOf,
          loading: false,
          refreshing: false,
          stale: false,
          heartbeatExpired: false,
          error: null,
        };
      });
    } catch (error) {
      if (signal.aborted || requestId !== latestRequestRef.current) return;

      setState((current) => ({
        ...current,
        loading: false,
        refreshing: false,
        stale: current.overview !== null,
        error:
          error instanceof Error
            ? error.message
            : "Unable to load dashboard data",
      }));
    }
  }, []);

  const streamRefreshRef = useRef<
    ReturnType<typeof createTrailingRefreshCoordinator> | null
  >(null);
  if (!streamRefreshRef.current) {
    streamRefreshRef.current = createTrailingRefreshCoordinator(() =>
      refresh(),
    );
  }

  const loadOlder = useCallback(async () => {
    const selection = selectionRef.current;
    const candleKey = selectionKey(selection.symbol, selection.interval);
    const current = stateRef.current;
    if (
      loadingOlderRef.current ||
      current.candleKey !== candleKey ||
      !current.canLoadOlder ||
      current.candles.length === 0
    ) {
      return;
    }

    const before = current.candles[0]!.start;
    const controller = new AbortController();
    olderControllerRef.current?.abort();
    olderControllerRef.current = controller;
    loadingOlderRef.current = true;
    setState((value) => ({
      ...value,
      loadingOlder: true,
      historyError: null,
    }));

    try {
      const path =
        `/api/candles?symbol=${selection.symbol}` +
        `&interval=${selection.interval}` +
        `&before=${encodeURIComponent(before)}` +
        `&limit=${CANDLE_PAGE_SIZE}`;
      const page = await getValidated(
        path,
        controller.signal,
        ApiEnvelopeSchema(CandlePageSchema),
      );

      if (
        controller.signal.aborted ||
        selectionKey(
          selectionRef.current.symbol,
          selectionRef.current.interval,
        ) !== candleKey
      ) {
        return;
      }

      setState((value) => {
        if (value.candleKey !== candleKey) return value;
        const candles = mergeCandles(value.candles, page.data);
        return {
          ...value,
          candles,
          canLoadOlder:
            page.data.length === CANDLE_PAGE_SIZE &&
            candles.length > value.candles.length,
          loadingOlder: false,
          historyError: null,
        };
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        setState((value) => ({
          ...value,
          loadingOlder: false,
          historyError:
            error instanceof Error
              ? error.message
              : "Unable to load earlier candles",
        }));
      }
    } finally {
      if (olderControllerRef.current === controller) {
        olderControllerRef.current = null;
      }
      loadingOlderRef.current = false;
    }
  }, []);

  useEffect(() => {
    olderControllerRef.current?.abort();
    loadingOlderRef.current = false;

    const controller = new AbortController();
    void refresh({ signal: controller.signal });
    return () => controller.abort();
  }, [symbol, interval, refresh]);

  useEffect(() => {
    const timer = setInterval(() => {
      setState((current) => {
        if (!heartbeatHasExpired(current.overview)) return current;
        return { ...current, stale: true, heartbeatExpired: true };
      });
    }, 1_000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    streamClosedRef.current = false;

    const clearRetryTimer = () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    };

    const connect = () => {
      if (streamClosedRef.current || sourceRef.current) return;

      setState((current) => ({
        ...current,
        stream: connectionFailuresRef.current
          ? "reconnecting"
          : "connecting",
      }));

      const source = new EventSource("/api/stream");
      sourceRef.current = source;

      source.onopen = () => {
        connectionFailuresRef.current = 0;
        setState((current) => ({ ...current, stream: "connected" }));
      };

      const handleUpdate = () => {
        void streamRefreshRef.current!.request();
      };
      source.addEventListener("snapshot", handleUpdate);
      source.addEventListener("update", handleUpdate);
      source.addEventListener("reset", handleUpdate);
      source.onmessage = handleUpdate;

      source.onerror = () => {
        source.close();
        sourceRef.current = null;
        if (streamClosedRef.current) return;

        connectionFailuresRef.current += 1;
        setState((current) => ({
          ...current,
          stream: "reconnecting",
          stale: true,
        }));

        const maximumDelay = Math.min(
          30_000,
          1_000 * 2 ** Math.min(connectionFailuresRef.current, 5),
        );
        retryTimerRef.current = setTimeout(
          connect,
          Math.floor(Math.random() * maximumDelay),
        );
      };
    };

    connect();

    return () => {
      streamClosedRef.current = true;
      clearRetryTimer();
      sourceRef.current?.close();
      sourceRef.current = null;
      olderControllerRef.current?.abort();
    };
  }, [refresh]);

  const selectedCandleKey = selectionKey(symbol, interval);
  const selected = state.candleKey === selectedCandleKey;

  return {
    ...state,
    candles: selected ? state.candles : [],
    canLoadOlder: selected && state.canLoadOlder,
    loadingOlder: selected && state.loadingOlder,
    historyError: selected ? state.historyError : null,
    loadOlder,
    refresh: () => refresh({ showIndicator: true }),
  };
}
