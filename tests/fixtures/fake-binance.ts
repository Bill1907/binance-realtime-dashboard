import type { BackfillInterval, MarketSymbol } from "../../src/shared/contracts";

export type FakeKline = readonly [number, string, string, string, string, string, number, string, number, string, string, string];

export interface FakeBinanceOptions {
  candles?: Partial<Record<MarketSymbol, readonly FakeKline[]>>;
  historicalCandles?: Partial<
    Record<BackfillInterval, Partial<Record<MarketSymbol, readonly FakeKline[]>>>
  >;
  failures?: number;
  responseDelayMs?: number;
}

export interface FakeBinance {
  readonly url: string;
  readonly requests: Array<{ symbol: string | null; interval: string | null; startTime: number; endTime: number; limit: string | null }>;
  stop(): void;
}

export function fakeWsPayload(symbol: MarketSymbol, candle: FakeKline, eventTime = candle[6]): string {
  return JSON.stringify({
    data: {
      e: "kline",
      E: eventTime,
      s: symbol,
      k: { t: candle[0], T: candle[6], s: symbol, i: "1m", o: candle[1], h: candle[2], l: candle[3], c: candle[4], v: candle[5], q: candle[7], n: candle[8], x: true },
    },
  });
}

export function startFakeBinance(options: FakeBinanceOptions = {}): FakeBinance {
  const requests: FakeBinance["requests"] = [];
  let failures = options.failures ?? 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/v3/klines") return new Response("not found", { status: 404 });
      if (options.responseDelayMs) await Bun.sleep(options.responseDelayMs);
      const startTime = Number(url.searchParams.get("startTime"));
      const endTime = Number(url.searchParams.get("endTime"));
      requests.push({ symbol: url.searchParams.get("symbol"), interval: url.searchParams.get("interval"), startTime, endTime, limit: url.searchParams.get("limit") });
      if (failures > 0) {
        failures -= 1;
        return new Response("upstream failure", { status: 500 });
      }
      const symbol = url.searchParams.get("symbol") as MarketSymbol;
      const interval = url.searchParams.get("interval");
      const rows = interval === "1m"
        ? options.candles?.[symbol] ?? []
        : options.historicalCandles?.[interval as BackfillInterval]?.[symbol] ?? [];
      return Response.json(rows.filter((row) => row[0] >= startTime && row[0] <= endTime).slice(0, Number(url.searchParams.get("limit") ?? 1000)));
    },
  });
  return { url: server.url.toString(), requests, stop: () => server.stop(true) };
}
