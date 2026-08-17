import type { Candle } from "./shared/contracts";

export class RecoveryBuffer {
  private readonly candles = new Map<string, Candle>();
  private bytes = 0;
  constructor(
    private readonly maxEntries = 10_000,
    private readonly maxBytes = 8 * 1024 * 1024,
  ) {}
  add(candle: Candle): boolean {
    const key = `${candle.symbol}:${candle.openTime}`;
    const previous = this.candles.get(key);
    if (
      previous &&
      (previous.upstreamEventTime ?? 0) >= (candle.upstreamEventTime ?? 0)
    )
      return true;
    if (previous) this.bytes -= JSON.stringify(previous).length;
    this.candles.set(key, candle);
    this.bytes += JSON.stringify(candle).length;
    if (this.candles.size <= this.maxEntries && this.bytes <= this.maxBytes)
      return true;
    this.discard();
    return false;
  }
  discard(): void {
    this.candles.clear();
    this.bytes = 0;
  }
  drainSorted(): Candle[] {
    const result = [...this.candles.values()].sort(
      (left, right) =>
        left.openTime - right.openTime ||
        (left.upstreamEventTime ?? 0) - (right.upstreamEventTime ?? 0),
    );
    this.discard();
    return result;
  }
  get size(): number {
    return this.candles.size;
  }
  get byteLength(): number {
    return this.bytes;
  }
}
