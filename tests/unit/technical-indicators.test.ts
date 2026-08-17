import { describe, expect, test } from "bun:test";

import {
  calculateBollingerBands,
  calculateEma,
  calculateRsi,
} from "../../src/shared/technical-indicators";

describe("calculateEma", () => {
  test("uses an SMA seed and preserves warm-up positions", () => {
    const values = [3, 5, 2, 8, 7];
    const result = calculateEma(values, 3);

    expect(result).toHaveLength(values.length);
    expect(result.slice(0, 2)).toEqual([null, null]);
    expect(result[2]).toBeCloseTo(10 / 3);
    expect(result[3]).toBeCloseTo(17 / 3);
    expect(result[4]).toBeCloseTo(19 / 3);
  });

  test("does not mutate its input", () => {
    const values = [1, 2, 3, 4];
    calculateEma(values, 2);
    expect(values).toEqual([1, 2, 3, 4]);
  });
});

describe("calculateBollingerBands", () => {
  test("uses population standard deviation after its warm-up", () => {
    const values = [1, 2, 3, 4];
    const bands = calculateBollingerBands(values, 3);
    const deviation = Math.sqrt(2 / 3);

    expect(bands.middle).toHaveLength(values.length);
    expect(bands.upper).toHaveLength(values.length);
    expect(bands.lower).toHaveLength(values.length);
    expect(bands.middle.slice(0, 2)).toEqual([null, null]);
    expect(bands.upper.slice(0, 2)).toEqual([null, null]);
    expect(bands.lower.slice(0, 2)).toEqual([null, null]);
    expect(bands.middle[2]).toBeCloseTo(2);
    expect(bands.upper[2]).toBeCloseTo(2 + 2 * deviation);
    expect(bands.lower[2]).toBeCloseTo(2 - 2 * deviation);
    expect(bands.middle[3]).toBeCloseTo(3);
    expect(bands.upper[3]).toBeCloseTo(3 + 2 * deviation);
    expect(bands.lower[3]).toBeCloseTo(3 - 2 * deviation);
  });

  test("accepts a custom multiplier without mutating its input", () => {
    const values = [1, 2, 3];
    const bands = calculateBollingerBands(values, 3, 1);

    expect(bands.upper[2]).toBeCloseTo(2 + Math.sqrt(2 / 3));
    expect(bands.lower[2]).toBeCloseTo(2 - Math.sqrt(2 / 3));
    expect(values).toEqual([1, 2, 3]);
  });
});

describe("calculateRsi", () => {
  test("leaves positions through period - 1 as warm-up values", () => {
    const result = calculateRsi([1, 2, 3, 4], 3);

    expect(result).toHaveLength(4);
    expect(result.slice(0, 3)).toEqual([null, null, null]);
    expect(result[3]).toBeCloseTo(100);
  });

  test("returns defined values for constant, rising, and falling series", () => {
    const constant = [5, 5, 5, 5];

    expect(calculateRsi(constant, 3)[3]).toBeCloseTo(50);
    expect(calculateRsi([1, 2, 3, 4, 5], 3)[4]).toBeCloseTo(100);
    expect(calculateRsi([5, 4, 3, 2, 1], 3)[4]).toBeCloseTo(0);
    expect(constant).toEqual([5, 5, 5, 5]);
  });
});

describe("technical indicator validation", () => {
  test("rejects invalid periods, multipliers, and values", () => {
    for (const period of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => calculateEma([1, 2], period)).toThrow(RangeError);
      expect(() => calculateBollingerBands([1, 2], period)).toThrow(RangeError);
      expect(() => calculateRsi([1, 2], period)).toThrow(RangeError);
    }

    for (const multiplier of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => calculateBollingerBands([1, 2], 2, multiplier)).toThrow(RangeError);
    }

    for (const values of [[1, Number.NaN], [1, Number.POSITIVE_INFINITY]]) {
      expect(() => calculateEma(values, 2)).toThrow(RangeError);
      expect(() => calculateBollingerBands(values, 2)).toThrow(RangeError);
      expect(() => calculateRsi(values, 2)).toThrow(RangeError);
    }
  });
});
