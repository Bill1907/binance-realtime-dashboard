import { z } from "zod";

export const Symbols = ["BTCUSDT", "ETHUSDT"] as const;
export const SymbolSchema = z.enum(Symbols);
export type MarketSymbol = z.infer<typeof SymbolSchema>;

export const CANDLE_PAGE_SIZE = 200;
export const MAX_CANDLE_PAGE_SIZE = 500;
export const MAX_LOADED_CANDLES = 50_000;

export const ChartIntervals = [
  "1m",
  "5m",
  "15m",
  "30m",
  "1h",
  "4h",
  "1d",
  "1w",
] as const;
export const ChartIntervalSchema = z.enum(ChartIntervals);
export type ChartInterval = z.infer<typeof ChartIntervalSchema>;

export const BackfillIntervals = ["4h", "1d", "1w"] as const;
export const BackfillIntervalSchema = z.enum(BackfillIntervals);
export type BackfillInterval = z.infer<typeof BackfillIntervalSchema>;

export const ChartIntervalMinutes: Record<ChartInterval, number> = {
  "1m": 1,
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "4h": 240,
  "1d": 1_440,
  "1w": 10_080,
};

export const CollectorPhaseSchema = z.enum([
  "STARTING",
  "BACKFILLING",
  "CONNECTING",
  "LIVE",
  "DEGRADED",
  "RECONNECTING",
  "ERROR",
  "STOPPED",
]);
export type CollectorPhase = z.infer<typeof CollectorPhaseSchema>;

const decimalText = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
  .max(64);
const epochMs = z.number().int().nonnegative().safe();

export const CandleSchema = z.object({
  symbol: SymbolSchema,
  openTime: epochMs,
  closeTime: epochMs,
  open: decimalText,
  high: decimalText,
  low: decimalText,
  close: decimalText,
  baseVolume: decimalText,
  quoteVolume: decimalText,
  tradeCount: z.number().int().nonnegative(),
  isClosed: z.boolean(),
  source: z.enum(["REST", "WS"]),
  upstreamEventTime: epochMs.nullable(),
  receivedAt: epochMs,
  committedAt: epochMs,
});
export type Candle = z.infer<typeof CandleSchema>;

export const BinanceRestKlineSchema = z
  .tuple([
    epochMs,
    decimalText,
    decimalText,
    decimalText,
    decimalText,
    decimalText,
    epochMs,
    decimalText,
    z.number().int().nonnegative(),
  ])
  .rest(z.unknown());

export const BinanceWsKlineSchema = z.object({
  e: z.literal("kline"),
  E: epochMs,
  s: SymbolSchema,
  k: z.object({
    t: epochMs,
    T: epochMs,
    s: SymbolSchema,
    i: z.literal("1m"),
    o: decimalText,
    c: decimalText,
    h: decimalText,
    l: decimalText,
    v: decimalText,
    q: decimalText,
    n: z.number().int().nonnegative(),
    x: z.boolean(),
  }),
});

export const RuntimeConfigSchema = z.object({
  DATABASE_PATH: z.string().min(1).default("./data/market.sqlite"),
  BINANCE_REST_BASE_URL: z.string().url().default("https://api.binance.com"),
  BINANCE_WS_BASE_URL: z
    .string()
    .url()
    .default("wss://stream.binance.com:9443"),
  SYMBOLS: z
    .string()
    .default(Symbols.join(","))
    .transform((value, context) => {
      const values = value.split(",").map((entry) => entry.trim());
      if (
        values.length !== Symbols.length ||
        !Symbols.every((symbol) => values.includes(symbol))
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "SYMBOLS must be BTCUSDT,ETHUSDT",
        });
        return z.NEVER;
      }
      return Symbols;
    }),
  KLINE_INTERVAL: z.literal("1m").default("1m"),
  INITIAL_BACKFILL_HOURS: z.coerce.number().int().min(1).max(720).default(720),
});

export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

export function loadRuntimeConfig(
  environment: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  return RuntimeConfigSchema.parse(environment);
}
