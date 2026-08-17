import { describe, expect, test } from "bun:test";
import { RecoveryBuffer } from "../../src/collector-buffer";
import { observeSocket, waitForSocketOpen } from "../../src/collector";
import { BinanceClient } from "../../src/collector-binance";
import { startFakeBinance } from "../fixtures/fake-binance";
import type { Candle } from "../../src/shared/contracts";

function candle(openTime: number, eventTime: number): Candle {
  return { symbol:"BTCUSDT",openTime,closeTime:openTime+59_999,open:"10",high:"12",low:"9",close:"11",baseVolume:"1",quoteVolume:"11",tradeCount:1,isClosed:false,source:"WS",upstreamEventTime:eventTime,receivedAt:eventTime,committedAt:eventTime };
}

describe("collector runtime failure boundaries",()=>{
  test("overflow discards the failed generation and a new generation starts empty",()=>{
    const buffer=new RecoveryBuffer(1,1_000); expect(buffer.add(candle(60_000,1))).toBeTrue(); expect(buffer.add(candle(120_000,2))).toBeFalse(); expect(buffer.size).toBe(0); expect(buffer.byteLength).toBe(0); expect(buffer.add(candle(180_000,3))).toBeTrue(); expect(buffer.drainSorted().map(item=>item.openTime)).toEqual([180_000]);
  });
  test("coalesces by candle key and drains in open/event-time order",()=>{
    const buffer=new RecoveryBuffer(); buffer.add(candle(120_000,4)); buffer.add(candle(60_000,3)); buffer.add(candle(60_000,5)); buffer.add(candle(60_000,2)); expect(buffer.drainSorted().map(item=>[item.openTime,item.upstreamEventTime])).toEqual([[60_000,5],[120_000,4]]);
  });
  test("a close before live rejects readiness and resolves the close witness",async()=>{
    class FakeSocket extends EventTarget { readyState=WebSocket.CONNECTING; }
    const socket=new FakeSocket(); const lifecycle=observeSocket(socket as unknown as WebSocket); socket.dispatchEvent(new Event("close"));
    await expect(lifecycle.ready).rejects.toThrow("closed"); await expect(lifecycle.closed).resolves.toBeInstanceOf(Error);
  });
  test("bounds WebSocket opening and REST requests", async () => {
    const signal = new AbortController().signal;
    await expect(
      waitForSocketOpen(new Promise<void>(() => {}), signal, 5),
    ).rejects.toThrow("open timed out");

    const server = startFakeBinance({ responseDelayMs: 100 });
    try {
      const client = new BinanceClient(server.url, "ws://127.0.0.1", 5);
      await expect(
        client.klines("BTCUSDT", 60_000, 119_999, signal),
      ).rejects.toThrow("request timed out");
    } finally {
      server.stop();
    }
  });
});
