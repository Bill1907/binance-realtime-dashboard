import Decimal from "decimal.js";

const DECIMAL_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
export const COMPUTED_DECIMAL_MAX_LENGTH = 205;

export class ComputedDecimalInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComputedDecimalInvariantError";
  }
}

Decimal.set({
  precision: 80,
  rounding: Decimal.ROUND_HALF_UP,
  toExpNeg: -100,
  toExpPos: 100,
});

const ExactDecimal = Decimal.clone({
  precision: 200,
  rounding: Decimal.ROUND_HALF_UP,
  toExpNeg: -1000,
  toExpPos: 1000,
});

export function assertDecimalText(
  value: unknown,
  field = "decimal",
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !DECIMAL_PATTERN.test(value)
  ) {
    throw new Error(`${field} must be an unsigned canonical decimal string`);
  }
}

export function decimal(value: string): Decimal {
  assertDecimalText(value);
  return new Decimal(value);
}

export function canonicalDecimal(value: string): string {
  const number = decimal(value);
  const fixed = number.toFixed(Math.max(0, number.decimalPlaces()));
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/(?:\.0+|(?:(\.\d*?)0+))$/, "$1").replace(/\.$/, "");
}

export function serializeComputedDecimal(value: Decimal): string {
  if (!value.isFinite() || value.isNegative()) {
    throw new ComputedDecimalInvariantError(
      "computed decimal must be finite and non-negative",
    );
  }

  if (value.isZero()) return "0";

  const fixed = value.toFixed();
  const canonical = fixed.includes(".")
    ? fixed.replace(/(?:\.0+|(?:(\.\d*?)0+))$/, "$1").replace(/\.$/, "")
    : fixed;

  if (canonical.length > COMPUTED_DECIMAL_MAX_LENGTH) {
    throw new ComputedDecimalInvariantError(
      `computed decimal exceeds ${COMPUTED_DECIMAL_MAX_LENGTH} characters`,
    );
  }

  return canonical;
}

export function sumDecimalValues(values: readonly string[]): Decimal {
  const total = values.reduce((sum, value) => {
    assertDecimalText(value);
    return sum.plus(new ExactDecimal(value));
  }, new ExactDecimal(0));
  return new Decimal(total.toFixed());
}

export function sumDecimals(values: readonly string[]): string {
  return serializeComputedDecimal(sumDecimalValues(values));
}

export function compareDecimals(left: string, right: string): number {
  return decimal(left).cmp(decimal(right));
}

export function percentChange(
  open: string,
  close: string,
  places = 4,
): string | null {
  const opening = decimal(open);
  if (opening.isZero()) return null;
  return decimal(close)
    .minus(opening)
    .div(opening)
    .mul(100)
    .toDecimalPlaces(places)
    .toFixed(places);
}
