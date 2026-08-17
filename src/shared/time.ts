export const MINUTE_MS = 60_000;
export const DAY_MINUTES = 1_440;

export function minuteOpen(timestampMs: number): number {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0)
    throw new Error("timestamp must be a non-negative safe integer");
  return Math.floor(timestampMs / MINUTE_MS) * MINUTE_MS;
}

export function minuteClose(openTime: number): number {
  if (!isMinuteOpen(openTime))
    throw new Error("openTime must be minute-aligned");
  return openTime + MINUTE_MS - 1;
}

export function isMinuteOpen(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value % MINUTE_MS === 0
  );
}

export function latestClosedBoundary(nowMs = Date.now()): number {
  return minuteOpen(nowMs);
}

export function enumerateMinuteOpens(
  fromInclusive: number,
  toExclusive: number,
): number[] {
  if (
    !isMinuteOpen(fromInclusive) ||
    !isMinuteOpen(toExclusive) ||
    toExclusive < fromInclusive
  ) {
    throw new Error("minute range must be aligned and ordered");
  }
  const result: number[] = [];
  for (let value = fromInclusive; value < toExclusive; value += MINUTE_MS)
    result.push(value);
  return result;
}

export type MinuteRange = { from: number; to: number };

export function coalesceMissingMinutes(
  values: readonly number[],
): MinuteRange[] {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const ranges: MinuteRange[] = [];
  for (const value of sorted) {
    if (!isMinuteOpen(value)) throw new Error("missing minute must be aligned");
    const current = ranges.at(-1);
    if (current && current.to === value) current.to += MINUTE_MS;
    else ranges.push({ from: value, to: value + MINUTE_MS });
  }
  return ranges;
}
