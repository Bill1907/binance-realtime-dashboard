import { describe, expect, test } from "bun:test";

import { canonicalDecimal, compareDecimals, percentChange, sumDecimals } from "../../src/shared/decimal";
import { DAY_MINUTES, MINUTE_MS, coalesceMissingMinutes, enumerateMinuteOpens, isMinuteOpen, latestClosedBoundary, minuteClose, minuteOpen } from "../../src/shared/time";

describe("minute time contract", () => {
  test("aligns boundaries and enumerates exactly one day of opens", () => {
    const start = 1_704_067_200_000;
    expect(minuteOpen(start + 59_999)).toBe(start);
    expect(minuteClose(start)).toBe(start + 59_999);
    expect(latestClosedBoundary(start + 12_345)).toBe(start);
    expect(isMinuteOpen(start)).toBe(true);
    expect(isMinuteOpen(start + 1)).toBe(false);
    const opens = enumerateMinuteOpens(start, start + DAY_MINUTES * MINUTE_MS);
    expect(opens).toHaveLength(1_440);
    expect(opens[0]).toBe(start);
    expect(opens.at(-1)).toBe(start + 1_439 * MINUTE_MS);
  });

  test("coalesces unordered duplicate missing opens into exclusive ranges", () => {
    const base = 1_704_067_200_000;
    expect(coalesceMissingMinutes([base + 3 * MINUTE_MS, base, base + MINUTE_MS, base + 3 * MINUTE_MS])).toEqual([
      { from: base, to: base + 2 * MINUTE_MS },
      { from: base + 3 * MINUTE_MS, to: base + 4 * MINUTE_MS },
    ]);
    expect(() => enumerateMinuteOpens(base + 1, base + MINUTE_MS)).toThrow("aligned");
  });
});

describe("decimal contract", () => {
  test("keeps precision beyond Number and canonicalizes arithmetic", () => {
    expect(sumDecimals(["9007199254740993.000000000000000001", "0.000000000000000009"])).toBe("9007199254740993.00000000000000001");
    expect(compareDecimals("9007199254740993", "9007199254740992")).toBe(1);
    expect(canonicalDecimal("123.45000")).toBe("123.45");
  });

  test("handles percent zero and rejects noncanonical decimal text", () => {
    expect(percentChange("0", "12")).toBeNull();
    expect(percentChange("100", "101.23456")).toBe("1.2346");
    for (const value of ["-1", "+1", "01", "1.", ".1", "1e3", "", " 1"]) {
      expect(() => canonicalDecimal(value)).toThrow("canonical decimal");
    }
  });
});
