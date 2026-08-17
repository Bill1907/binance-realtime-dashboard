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
  historyRetentionCapped: boolean;
  loadingOlder: boolean;
  historyError: string | null;
  events: Event[];
  eventsError: string | null;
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
  historyRetentionCapped: false,
  loadingOlder: false,
  historyError: null,
  events: [],
  eventsError: null,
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
  const refreshControllersRef = useRef(new Set<AbortController>());
  const latestSequenceBySelectionRef = useRef(new Map<string, number>());
  const refreshGenerationRef = useRef(0);
  const successGenerationRef = useRef(new Map<string, number>());
  const loadingOlderRef = useRef(false);
  const connectionFailuresRef = useRef(0);
  const streamClosedRef = useRef(false);

  stateRef.current = state;
  selectionRef.current = { symbol, interval };

  const refresh = useCallback(async (options: RefreshOptions = {}) => {
    const controller = options.signal ? null : new AbortController();
    const signal = options.signal ?? controller!.signal;
    const requestGeneration = ++refreshGenerationRef.current;
    const selection = selectionRef.current;
    const candleKey = selectionKey(selection.symbol, selection.interval);
    if (controller) refreshControllersRef.current.add(controller);

    setState((current) => ({
      ...current,
      refreshing: Boolean(options.showIndicator && !current.loading),
      error: null,
    }));

    try {
      const [overviewResult, candlesResult, eventsResult] =
        await Promise.allSettled([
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

      if (
        signal.aborted ||
        selectionKey(selectionRef.current.symbol, selectionRef.current.interval) !==
          candleKey
      ) {
        return;
      }

      const accept = <T extends { sequence: number }>(
        resource: string,
        result: PromiseSettledResult<T>,
      ): T | null => {
        if (result.status === "rejected") return null;
        const key =
          resource === "candles" ? `${candleKey}:candles` : resource;
        const latestSequence =
          latestSequenceBySelectionRef.current.get(key) ?? -1;
        if (result.value.sequence < latestSequence) return null;
        latestSequenceBySelectionRef.current.set(
          key,
          result.value.sequence,
        );
        successGenerationRef.current.set(key, requestGeneration);
        return result.value;
      };
      const overview = accept("overview", overviewResult);
      const candles = accept("candles", candlesResult);
      const events = accept("events", eventsResult);
      const currentFailure = (
        key: string,
        result: PromiseSettledResult<unknown>,
      ): string | null =>
        result.status === "rejected" &&
        requestGeneration >=
          (successGenerationRef.current.get(key) ?? -1)
          ? String(result.reason)
          : null;
      const failures = [
        currentFailure("overview", overviewResult),
        currentFailure(`${candleKey}:candles`, candlesResult),
      ].filter((message): message is string => message !== null);
      const eventsFailure = currentFailure("events", eventsResult);
      if (
        !overview &&
        !candles &&
        !events &&
        failures.length === 0 &&
        !eventsFailure
      )
        return;

      setState((current) => {
        const sameSelection = current.candleKey === candleKey;
        const nextOverview = overview?.data ?? current.overview;
        const heartbeatExpired = heartbeatHasExpired(nextOverview);
        return {
          ...current,
          overview: nextOverview,
          candles: candles
            ? sameSelection
              ? mergeCandles(current.candles, candles.data)
              : candles.data
            : sameSelection
              ? current.candles
              : [],
          candleKey,
          canLoadOlder: candles
            ? sameSelection
              ? current.canLoadOlder
              : candles.data.length === CANDLE_PAGE_SIZE
            : sameSelection && current.canLoadOlder,
          historyRetentionCapped:
            sameSelection && current.historyRetentionCapped,
          loadingOlder: sameSelection ? current.loadingOlder : false,
          historyError: sameSelection ? current.historyError : null,
          events: events?.data ?? current.events,
          eventsError: events
            ? null
            : eventsFailure ?? current.eventsError,
          asOf: overview?.asOf ?? current.asOf,
          loading: false,
          refreshing: false,
          stale:
            heartbeatExpired ||
            (overviewResult.status === "rejected" &&
              current.overview !== null),
          heartbeatExpired,
          error: failures.length > 0 ? failures.join("; ") : null,
        };
      });
    } catch (error) {
      if (
        signal.aborted ||
        selectionKey(selectionRef.current.symbol, selectionRef.current.interval) !==
          selectionKey(selection.symbol, selection.interval)
      ) {
        return;
      }
      const newerSuccess = Math.max(
        successGenerationRef.current.get("overview") ?? -1,
        successGenerationRef.current.get(`${candleKey}:candles`) ?? -1,
      );
      if (requestGeneration < newerSuccess) return;

      setState((current) => ({
        ...current,
        ...(current.candleKey === candleKey
          ? {}
          : {
              candles: [],
              canLoadOlder: false,
              historyRetentionCapped: false,
              loadingOlder: false,
              historyError: null,
            }),
        candleKey,
        loading: false,
        refreshing: false,
        stale: current.overview !== null,
        error:
          error instanceof Error
            ? error.message
            : "Unable to load dashboard data",
      }));
    } finally {
      if (controller) refreshControllersRef.current.delete(controller);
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
        const historyRetentionCapped =
          candles.length === MAX_LOADED_CANDLES &&
          (value.candles.length === MAX_LOADED_CANDLES ||
            page.data.length === CANDLE_PAGE_SIZE);
        return {
          ...value,
          candles,
          canLoadOlder:
            page.data.length === CANDLE_PAGE_SIZE &&
            candles.length > value.candles.length &&
            !historyRetentionCapped,
          historyRetentionCapped,
          loadingOlder: false,
          historyError: null,
        };
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        setState((value) =>
          value.candleKey !== candleKey
            ? value
            : {
                ...value,
                loadingOlder: false,
                historyError:
                  error instanceof Error
                    ? error.message
                    : "Unable to load earlier candles",
              },
        );
      }
    } finally {
      if (olderControllerRef.current === controller) {
        olderControllerRef.current = null;
      }
      loadingOlderRef.current = false;
    }
  }, []);

  useEffect(() => {
    for (const refreshController of refreshControllersRef.current) {
      refreshController.abort();
    }
    olderControllerRef.current?.abort();
    loadingOlderRef.current = false;
    setState((current) => ({
      ...current,
      candleKey: null,
      candles: [],
      canLoadOlder: false,
      historyRetentionCapped: false,
      loadingOlder: false,
      historyError: null,
      loading: true,
      refreshing: false,
      error: null,
    }));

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
    const refreshControllers = refreshControllersRef.current;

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
      for (const refreshController of refreshControllers) {
        refreshController.abort();
      }
    };
  }, [refresh]);

  const selectedCandleKey = selectionKey(symbol, interval);
  const selected = state.candleKey === selectedCandleKey;

  return {
    ...state,
    candles: selected ? state.candles : [],
    canLoadOlder: selected && state.canLoadOlder,
    historyRetentionCapped: selected && state.historyRetentionCapped,
    loadingOlder: selected && state.loadingOlder,
    historyError: selected ? state.historyError : null,
    loading: selected ? state.loading : true,
    refreshing: selected && state.refreshing,
    error: selected ? state.error : null,
    loadOlder,
    refresh: () => refresh({ showIndicator: true }),
  };
}
