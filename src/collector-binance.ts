import { chartBucketStart } from "./shared/candle-aggregation";
import {
  BinanceRestKlineSchema,
  BinanceWsKlineSchema,
  ChartIntervalMinutes,
  type BackfillInterval,
  type Candle,
  type MarketSymbol,
} from "./shared/contracts";
import { MINUTE_MS } from "./shared/time";

const MAX_BODY_BYTES = 2_000_000;
const MAX_KLINES = 1_000;
const REST_REQUEST_TIMEOUT_MS = 15_000;

type RestKline = ReturnType<typeof BinanceRestKlineSchema.parse>;

export type HistoricalCandle = {
  symbol: MarketSymbol;
  interval: BackfillInterval;
  openTime: number;
  closeTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  baseVolume: string;
  quoteVolume: string;
  tradeCount: number;
  receivedAt: number;
};

export class BinanceClient {
  constructor(
    private readonly restUrl: string,
    private readonly wsUrl: string,
    private readonly requestTimeoutMs = REST_REQUEST_TIMEOUT_MS,
  ) {}

  private async requestKlines(
    symbol: MarketSymbol,
    interval: "1m" | BackfillInterval,
    startTime: number,
    endTime: number,
    limit: number,
    signal: AbortSignal,
  ): Promise<RestKline[]> {
    const url = new URL("/api/v3/klines", this.restUrl);
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("startTime", String(startTime));
    url.searchParams.set("endTime", String(endTime));
    url.searchParams.set("limit", String(limit));

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.requestTimeoutMs);
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      if (!response.ok) {
        const retry = response.headers.get("retry-after");
        const retryAfter = retry === null ? 0 : Number(retry) * 1_000;
        throw Object.assign(new Error(`Binance REST ${response.status}`), {
          retryAfter:
            Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : 0,
        });
      }

      const contentLength = Number(response.headers.get("content-length") ?? 0);
      if (contentLength > MAX_BODY_BYTES) {
        throw new Error("Binance REST response too large");
      }

      const text = await response.text();
      if (text.length > MAX_BODY_BYTES) {
        throw new Error("Binance REST response too large");
      }

      const rows: unknown = JSON.parse(text);
      if (!Array.isArray(rows) || rows.length > limit) {
        throw new Error("invalid Binance kline response");
      }
      return rows.map((row) => BinanceRestKlineSchema.parse(row));
    } catch (error) {
      if (timeout.signal.aborted && !signal.aborted)
        throw new Error("Binance REST request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async klines(
    symbol: MarketSymbol,
    startTime: number,
    endTime: number,
    signal: AbortSignal,
  ): Promise<Candle[]> {
    const rows = await this.requestKlines(
      symbol,
      "1m",
      startTime,
      endTime,
      MAX_KLINES,
      signal,
    );
    const receivedAt = Date.now();

    return rows.map((value) => ({
      symbol,
      openTime: value[0],
      open: value[1],
      high: value[2],
      low: value[3],
      close: value[4],
      baseVolume: value[5],
      closeTime: value[6],
      quoteVolume: value[7],
      tradeCount: value[8],
      isClosed: true,
      source: "REST",
      upstreamEventTime: null,
      receivedAt,
      committedAt: receivedAt,
    }));
  }

  async historicalKlines(
    symbol: MarketSymbol,
    interval: BackfillInterval,
    count: number,
    signal: AbortSignal,
    fromOpenTime?: number,
  ): Promise<HistoricalCandle[]> {
    if (!Number.isInteger(count) || count < 1 || count > MAX_KLINES) {
      throw new Error(
        `historical kline count must be between 1 and ${MAX_KLINES}`,
      );
    }

    const duration = ChartIntervalMinutes[interval] * MINUTE_MS;
    const currentBucket = chartBucketStart(Date.now(), interval);
    const startTime = fromOpenTime ?? currentBucket - count * duration;
    const endTime = Math.min(
      currentBucket - 1,
      startTime + count * duration - 1,
    );
    const rows = await this.requestKlines(
      symbol,
      interval,
      startTime,
      endTime,
      count,
      signal,
    );
    const receivedAt = Date.now();

    return rows.map((value) => {
      if (
        value[0] < startTime ||
        value[0] >= currentBucket ||
        value[6] !== value[0] + duration - 1
      ) {
        throw new Error(`invalid ${interval} Binance kline bounds`);
      }

      return {
        symbol,
        interval,
        openTime: value[0],
        open: value[1],
        high: value[2],
        low: value[3],
        close: value[4],
        baseVolume: value[5],
        closeTime: value[6],
        quoteVolume: value[7],
        tradeCount: value[8],
        receivedAt,
      };
    });
  }

  connect(
    signal: AbortSignal,
    onCandle: (candle: Candle) => void | Promise<void>,
    onError: (error: Error) => void,
  ): WebSocket {
    const url = new URL("/stream", this.wsUrl);
    url.searchParams.set("streams", "btcusdt@kline_1m/ethusdt@kline_1m");
    const socket = new WebSocket(url);

    socket.addEventListener("message", async (event) => {
      try {
        const text =
          typeof event.data === "string"
            ? event.data
            : await (event.data as Blob).text();
        if (text.length > 65_536) {
          throw new Error("Binance WS payload too large");
        }

        const raw = JSON.parse(text);
        const wire = BinanceWsKlineSchema.parse(raw.data ?? raw);
        const now = Date.now();
        await onCandle({
          symbol: wire.s,
          openTime: wire.k.t,
          closeTime: wire.k.T,
          open: wire.k.o,
          high: wire.k.h,
          low: wire.k.l,
          close: wire.k.c,
          baseVolume: wire.k.v,
          quoteVolume: wire.k.q,
          tradeCount: wire.k.n,
          isClosed: wire.k.x,
          source: "WS",
          upstreamEventTime: wire.E,
          receivedAt: now,
          committedAt: now,
        });
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.addEventListener("error", () => {
      onError(new Error("Binance WebSocket error"));
      try {
        socket.close();
      } catch {}
    });
    signal.addEventListener("abort", () => socket.close(1000, "shutdown"), {
      once: true,
    });
    return socket;
  }
}
