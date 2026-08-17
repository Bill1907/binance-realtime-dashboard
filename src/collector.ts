import { loadRuntimeConfig } from "./shared/contracts";
import { openDatabase } from "./db/open";

import { BinanceClient } from "./collector-binance";
import { Recovery } from "./collector-recovery";
import {
  CollectorLeaseLostError,
  CollectorState,
} from "./collector-state";
import { CollectorWriter } from "./collector-writer";
import { RecoveryBuffer } from "./collector-buffer";
import { RecoveryAborted } from "./collector-recovery";
import { HistoricalBackfill } from "./collector-historical";

const SOCKET_OPEN_TIMEOUT_MS = 15_000;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
const log = (
  level: "info" | "warn" | "error",
  event: string,
  details: Record<string, unknown> = {},
) =>
  console[level](
    JSON.stringify({
      ts: new Date().toISOString(),
      component: "collector",
      event,
      ...details,
    }),
  );
export function observeSocket(socket: WebSocket): {
  ready: Promise<void>;
  closed: Promise<Error>;
} {
  const closed = new Promise<Error>((resolve) => {
    socket.addEventListener(
      "close",
      () => resolve(new Error("Binance WebSocket closed")),
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => resolve(new Error("Binance WebSocket errored")),
      { once: true },
    );
  });
  const ready = new Promise<void>((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) resolve();
    else {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "close",
        () => reject(new Error("Binance WebSocket closed")),
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => reject(new Error("Binance WebSocket errored")),
        { once: true },
      );
    }
  });
  return { ready, closed };
}

export async function waitForSocketOpen(
  ready: Promise<void>,
  signal: AbortSignal,
  timeoutMs = SOCKET_OPEN_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Binance WebSocket open timed out")),
      timeoutMs,
    );
    signal.addEventListener(
      "abort",
      () => {
        if (timer !== null) clearTimeout(timer);
        reject(new RecoveryAborted());
      },
      { once: true },
    );
  });
  try {
    await Promise.race([ready, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export class CandleCollector {
  private readonly aborter = new AbortController();
  private socket: WebSocket | null = null;
  private generation = 0;
  private stopping = false;
  private recovering = false;
  private overflowed = false;
  private readonly buffer = new RecoveryBuffer();
  private lastMessage = Date.now();
  private readonly state: CollectorState;
  private readonly writer: CollectorWriter;
  private readonly client: BinanceClient;
  private cycleAborter: AbortController | null = null;
  private initialHistoricalComplete = false;
  constructor() {
    const config = loadRuntimeConfig();
    const database = openDatabase({
      mode: "collector",
      databaseUrl: config.DATABASE_PATH,
    });
    this.client = new BinanceClient(
      config.BINANCE_REST_BASE_URL,
      config.BINANCE_WS_BASE_URL,
    );
    this.state = new CollectorState(database);
    this.writer = new CollectorWriter(database, this.state);
  }
  async start() {
    this.state.acquire();
    this.state.transition("STARTING", "collector started");
    this.state.transition("BACKFILLING");
    const heartbeat = setInterval(() => {
      try {
        this.state.heartbeat();
      } catch (error) {
        log("error", "lease_lost", { error: String(error) });
        void this.stop();
      }
    }, 5_000);
    const stale = setInterval(() => {
      if (!this.recovering && Date.now() - this.lastMessage >= 30_000) {
        log("warn", "ws_stale");
        this.socket?.close();
      }
    }, 5_000);
    try {
      await this.connectLoop();
    } finally {
      clearInterval(heartbeat);
      clearInterval(stale);
    }
  }
  private async connectLoop() {
    let attempts = 0;
    let retryAfter = 0;
    const window: number[] = [];
    while (!this.aborter.signal.aborted) {
      const cycleAborter = new AbortController();
      this.cycleAborter = cycleAborter;
      const cycleSignal = AbortSignal.any([
        this.aborter.signal,
        cycleAborter.signal,
      ]);
      let socket: WebSocket | null = null;
      let recoveryWork: Promise<unknown> | null = null;
      try {
        if (this.state.phase !== "BACKFILLING") {
          this.state.noteReconnect();
          this.state.transition("RECONNECTING");
          this.state.transition("BACKFILLING");
        }
        this.recovering = true;
        this.overflowed = false;
        const gen = ++this.generation;
        const recovery = new Recovery(
          this.state.database,
          this.client,
          this.writer,
          cycleSignal,
          loadRuntimeConfig().INITIAL_BACKFILL_HOURS,
        );
        const historicalBackfill = new HistoricalBackfill(
          this.state.database,
          this.client,
          this.writer,
          cycleSignal,
        );
        socket = this.recoverySocket(
          gen,
          cycleSignal,
          historicalBackfill,
        );
        this.socket = socket;
        const { ready, closed } = observeSocket(socket);
        await waitForSocketOpen(ready, cycleSignal);
        recoveryWork = Promise.all([
          recovery.all(),
          this.initialHistoricalComplete
            ? Promise.resolve(0)
            : historicalBackfill.all(),
        ]);
        await Promise.race([
          recoveryWork,
          closed.then((error) => Promise.reject(error)),
        ]);
        if (socket.readyState !== WebSocket.OPEN)
          throw new Error("Binance WebSocket closed during recovery");
        if (this.aborter.signal.aborted) throw new RecoveryAborted();
        if (this.overflowed) throw new Error("WS recovery buffer overflow");
        this.state.transition("CONNECTING");
        this.recovering = false;
        recoveryWork = Promise.all(
          (["BTCUSDT", "ETHUSDT"] as const).flatMap((symbol) =>
            (["4h", "1d", "1w"] as const).map((interval) =>
              historicalBackfill.refreshClosed(symbol, interval),
            ),
          ),
        );
        await Promise.race([
          recoveryWork,
          closed.then((error) => Promise.reject(error)),
        ]);
        this.flushBuffer();
        this.state.transition("LIVE");
        this.initialHistoricalComplete = true;
        attempts = 0;
        retryAfter = 0;
        await closed;
        if (this.aborter.signal.aborted) break;
      } catch (error) {
        this.recovering = false;
        this.discardBuffer();
        if (error instanceof RecoveryAborted || this.aborter.signal.aborted)
          break;
        const candidateRetryAfter =
          typeof error === "object" &&
          error !== null &&
          "retryAfter" in error &&
          typeof error.retryAfter === "number"
            ? error.retryAfter
            : 0;
        retryAfter =
          Number.isFinite(candidateRetryAfter) && candidateRetryAfter >= 0
            ? candidateRetryAfter
            : 0;
        log("warn", "collector_cycle_failed", {
          error: String(error).slice(0, 1024),
        });
      } finally {
        cycleAborter.abort();
        socket?.close();
        if (recoveryWork) await Promise.allSettled([recoveryWork]);
        if (this.cycleAborter === cycleAborter) this.cycleAborter = null;
      }
      const now = Date.now();
      window.push(now);
      while (window.length > 0 && window[0]! < now - 300_000) window.shift();
      if (++attempts >= 10 || window.length >= 10) {
        this.state.transition(
          "DEGRADED",
          "reconnect budget exhausted; cooling down",
        );
        await sleep(60_000, this.aborter.signal);
        attempts = 0;
        window.length = 0;
        continue;
      }
      const delay = Math.max(
        retryAfter,
        Math.floor(
          Math.random() * Math.min(30_000, 500 * 2 ** Math.min(attempts, 6)),
        ),
      );
      await sleep(delay, this.aborter.signal);
    }
  }
  private recoverySocket(
    generation: number,
    signal: AbortSignal,
    historicalBackfill: HistoricalBackfill,
  ): WebSocket {
    return this.client.connect(
      signal,
      async (candle) => {
        if (
          generation !== this.generation ||
          signal.aborted ||
          this.aborter.signal.aborted
        )
          return;
        this.lastMessage = Date.now();
        try {
          if (this.recovering) {
            if (!this.buffer.add(candle)) {
              this.overflowed = true;
              this.state.transition("DEGRADED", "WS recovery buffer overflow");
              this.writer.recordEvent(
                "WS_BUFFER_OVERFLOW",
                "WS recovery buffer overflow",
                candle.symbol,
                "WARN",
              );
              this.socket?.close();
              return;
            }
            this.writer.recordWsMessage(candle.symbol, candle.receivedAt);
            return;
          }
          this.writer.write(candle);
          this.writer.recordWsMessage(candle.symbol, candle.receivedAt);
          if (candle.isClosed)
            for (const interval of ["4h", "1d", "1w"] as const)
              await historicalBackfill.refreshClosed(candle.symbol, interval);
        } catch (error) {
          this.socket?.close();
          throw error;
        }
      },
      (error) => {
        log("warn", "ws_message_rejected", {
          error: error.message.slice(0, 1024),
        });
        this.socket?.close();
      },
    );
  }
  private discardBuffer() {
    this.buffer.discard();
  }
  private flushBuffer() {
    for (const candle of this.buffer.drainSorted()) this.writer.write(candle);
  }
  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.aborter.abort();
    this.cycleAborter?.abort();
    this.socket?.close(1000, "shutdown");
    const deadline = Date.now() + 10_000;
    while (this.recovering && Date.now() < deadline) await Bun.sleep(25);
    try {
      if (this.state.lease) {
        try {
          try {
            this.state.transition("STOPPED", "collector stopped");
            this.state.database.sqlite.exec("PRAGMA wal_checkpoint(PASSIVE)");
          } catch (error) {
            if (!(error instanceof CollectorLeaseLostError)) throw error;
          }
        } finally {
          this.state.release();
        }
      }
    } finally {
      this.state.database.close();
    }
  }
}

if (import.meta.main) {
  const collector = new CandleCollector();
  const stop = () => void collector.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  collector.start().catch((error) => {
    log("error", "fatal", { error: String(error) });
    void collector.stop();
  });
}
