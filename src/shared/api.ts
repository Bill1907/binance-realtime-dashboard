import { z } from "zod";

import {
  ChartIntervalSchema,
  CollectorPhaseSchema,
  SymbolSchema,
} from "./contracts";

const iso = z.string().datetime({ offset: true });
const decimal = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
  .max(64);
const nullableDecimal = decimal.nullable();
export const ComputedDecimalSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
  .max(205);

export const MarketRegimeSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("CURRENT"),
      regime: z.enum(["NORMAL", "WATCH", "ABNORMAL"]),
      evaluationEnd: iso,
      basisTime: z.null(),
      samples: z.number().int().min(600).max(672),
      warning: z.null(),
      rangePercent: z
        .object({
          current: ComputedDecimalSchema,
          p95: ComputedDecimalSchema,
          exceeded: z.boolean(),
        })
        .strict(),
      quoteVolume: z
        .object({
          current: ComputedDecimalSchema,
          p95: ComputedDecimalSchema,
          exceeded: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      status: z.literal("LAST_VALID"),
      regime: z.enum(["NORMAL", "WATCH", "ABNORMAL"]),
      evaluationEnd: iso,
      basisTime: iso,
      samples: z.number().int().min(600).max(672),
      warning: z.string().min(1).max(1024),
      rangePercent: z
        .object({
          current: ComputedDecimalSchema,
          p95: ComputedDecimalSchema,
          exceeded: z.boolean(),
        })
        .strict(),
      quoteVolume: z
        .object({
          current: ComputedDecimalSchema,
          p95: ComputedDecimalSchema,
          exceeded: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      status: z.literal("INSUFFICIENT_DATA"),
      regime: z.null(),
      evaluationEnd: iso.nullable(),
      basisTime: z.null(),
      samples: z.number().int().min(0).max(672),
      warning: z.string().min(1).max(1024),
      rangePercent: z
        .union([
          z
            .object({
              current: ComputedDecimalSchema,
              p95: z.null(),
              exceeded: z.null(),
            })
            .strict(),
          z
            .object({
              current: z.null(),
              p95: z.null(),
              exceeded: z.null(),
            })
            .strict(),
        ]),
      quoteVolume: z
        .union([
          z
            .object({
              current: ComputedDecimalSchema,
              p95: z.null(),
              exceeded: z.null(),
            })
            .strict(),
          z
            .object({
              current: z.null(),
              p95: z.null(),
              exceeded: z.null(),
            })
            .strict(),
        ]),
    })
    .strict(),
  z
    .object({
      status: z.literal("SUSPENDED"),
      regime: z.null(),
      evaluationEnd: iso.nullable(),
      basisTime: z.null(),
      samples: z.number().int().min(0).max(672),
      warning: z.string().min(1).max(1024),
      rangePercent: z
        .object({
          current: z.null(),
          p95: z.null(),
          exceeded: z.null(),
        })
        .strict(),
      quoteVolume: z
        .object({
          current: z.null(),
          p95: z.null(),
          exceeded: z.null(),
        })
        .strict(),
    })
    .strict(),
]).superRefine((value, context) => {
  if (value.status === "CURRENT" || value.status === "LAST_VALID") {
    const exceedances =
      Number(value.rangePercent.exceeded) +
      Number(value.quoteVolume.exceeded);
    const expectedRegime =
      exceedances === 2
        ? "ABNORMAL"
        : exceedances === 1
          ? "WATCH"
          : "NORMAL";
    if (value.regime !== expectedRegime) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "regime must match the evidence exceedance flags",
      });
    }
  }

  if (value.status === "INSUFFICIENT_DATA") {
    const hasRange = value.rangePercent.current !== null;
    const hasVolume = value.quoteVolume.current !== null;
    if (hasRange !== hasVolume) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "insufficient-data evidence must expose both current values or neither",
      });
    }
    if ((value.evaluationEnd !== null) !== (hasRange && hasVolume)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "insufficient-data evaluation end must match current evidence availability",
      });
    }
    if (hasRange && hasVolume && value.samples >= 600) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "complete evaluation with sufficient baseline cannot be insufficient",
      });
    }
  }
});
export type MarketRegimeDto = z.infer<typeof MarketRegimeSchema>;

export const SystemHealthSchema = z.enum([
  "HEALTHY",
  "STALE",
  "BACKFILLING",
  "RECONNECTING",
  "DEGRADED",
  "ERROR",
  "UNKNOWN",
]);

export const CandleDtoSchema = z
  .object({
    symbol: SymbolSchema,
    interval: ChartIntervalSchema,
    start: iso,
    end: iso,
    open: decimal,
    high: decimal,
    low: decimal,
    close: decimal,
    baseVolume: ComputedDecimalSchema,
    quoteVolume: ComputedDecimalSchema,
    tradeCount: decimal,
    isClosed: z.boolean(),
    source: z.enum(["REST", "WS", "AGGREGATED"]),
  })
  .strict();

export const EventDtoSchema = z
  .object({
    id: z.number().int().positive(),
    createdAt: iso,
    type: z.string().min(1),
    severity: z.enum(["INFO", "WARN", "ERROR"]),
    symbol: SymbolSchema.nullable(),
    message: z.string().max(1024),
  })
  .strict();

const SummarySchema = z
  .object({
    open: decimal,
    close: decimal,
    high: decimal,
    low: decimal,
    changePercent: z.string().regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/),
    baseVolume: ComputedDecimalSchema,
    quoteVolume: ComputedDecimalSchema,
  })
  .strict();

const BackfillSchema = z
  .object({
    status: z.enum(["BACKFILLING", "IDLE"]),
    startedAt: iso.nullable(),
    targetOpenTime: iso.nullable(),
    reachedOpenTime: iso.nullable(),
    completedAt: iso.nullable(),
    recovered: z.number().int().nonnegative(),
  })
  .strict();

export const MarketDtoSchema = z
  .object({
    phase: CollectorPhaseSchema.nullable(),
    latest: z
      .object({
        close: decimal,
        openTime: iso,
        isClosed: z.boolean(),
      })
      .strict()
      .nullable(),
    lastPrice: nullableDecimal,
    movement: z
      .string()
      .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/)
      .nullable(),
    volume: nullableDecimal,
    summary: SummarySchema.nullable(),
    closedCount: z.number().int().min(0).max(1440),
    complete: z.boolean(),
    completeness: z.number().min(0).max(100),
    missing: z.number().int().min(0).max(1440),
    freshness: z.number().nonnegative().nullable(),
    latestClosedOpenTime: iso.nullable(),
    error: z.string().max(1024).nullable(),
    backfill: BackfillSchema.nullable(),
    marketRegime: MarketRegimeSchema,
  })
  .strict();

export const OverviewDtoSchema = z
  .object({
    collector: z
      .object({
        phase: CollectorPhaseSchema.nullable(),
        health: SystemHealthSchema,
        heartbeatAt: iso.nullable(),
        ws: z
          .object({
            status: z.string().nullable(),
            connectedSince: iso.nullable(),
            lastMessage: iso.nullable(),
            reconnectCount: z.number().int().nonnegative().nullable(),
          })
          .strict(),
        backfill: z
          .object({
            status: z.enum(["BACKFILLING", "IDLE"]),
            progress: z.number().min(0).max(100).nullable(),
            recovered: z.number().int().nonnegative(),
          })
          .strict(),
        lastError: z.string().max(1024).nullable(),
      })
      .strict(),
    markets: z
      .object({
        BTCUSDT: MarketDtoSchema,
        ETHUSDT: MarketDtoSchema,
      })
      .strict(),
    missing: z.number().int().min(0).max(2880),
    health: z.object({ status: SystemHealthSchema }).strict(),
    messagesPerMinute: z.number().int().nonnegative().nullable(),
    latency: z
      .object({
        latest: z.number().nonnegative().nullable(),
        p50: z.number().nonnegative().nullable(),
        p95: z.number().nonnegative().nullable(),
        samples: z.number().int().nonnegative(),
        insufficient: z.boolean(),
      })
      .strict(),
    events: z.array(EventDtoSchema).max(50),
  })
  .strict();

export const ApiEnvelopeSchema = <T extends z.ZodTypeAny>(data: T) =>
  z
    .object({
      data,
      asOf: iso,
      sequence: z.number().int().nonnegative(),
    })
    .strict();

export type SystemHealth = z.infer<typeof SystemHealthSchema>;
export type CandleDto = z.infer<typeof CandleDtoSchema>;
export type EventDto = z.infer<typeof EventDtoSchema>;
export type MarketDto = z.infer<typeof MarketDtoSchema>;
export type OverviewDto = z.infer<typeof OverviewDtoSchema>;
export type ApiEnvelope<T> = { data: T; asOf: string; sequence: number };
