export type BollingerBands = {
  middle: Array<number | null>;
  upper: Array<number | null>;
  lower: Array<number | null>;
};

function validateValues(values: readonly number[]): void {
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new RangeError("Indicator values must be finite numbers");
    }
  }
}

function validatePeriod(period: number): void {
  if (!Number.isInteger(period) || period <= 0) {
    throw new RangeError("Indicator period must be a positive integer");
  }
}

export function calculateEma(
  values: readonly number[],
  period: number,
): Array<number | null> {
  validatePeriod(period);
  validateValues(values);

  const ema = Array<number | null>(values.length).fill(null);
  if (values.length < period) {
    return ema;
  }

  let sum = 0;
  for (let index = 0; index < period; index += 1) {
    sum += values[index]!;
  }

  let previous = sum / period;
  ema[period - 1] = previous;
  const alpha = 2 / (period + 1);

  for (let index = period; index < values.length; index += 1) {
    previous = (values[index]! - previous) * alpha + previous;
    ema[index] = previous;
  }

  return ema;
}

export function calculateBollingerBands(
  values: readonly number[],
  period: number,
  standardDeviations = 2,
): BollingerBands {
  validatePeriod(period);
  validateValues(values);
  if (!Number.isFinite(standardDeviations) || standardDeviations < 0) {
    throw new RangeError("Bollinger standard deviations must be finite and nonnegative");
  }

  const middle = Array<number | null>(values.length).fill(null);
  const upper = Array<number | null>(values.length).fill(null);
  const lower = Array<number | null>(values.length).fill(null);

  for (let end = period - 1; end < values.length; end += 1) {
    const start = end - period + 1;
    let sum = 0;
    for (let index = start; index <= end; index += 1) {
      sum += values[index]!;
    }

    const mean = sum / period;
    let squaredDifferenceSum = 0;
    for (let index = start; index <= end; index += 1) {
      const difference = values[index]! - mean;
      squaredDifferenceSum += difference * difference;
    }

    const standardDeviation = Math.sqrt(squaredDifferenceSum / period);
    middle[end] = mean;
    upper[end] = mean + standardDeviations * standardDeviation;
    lower[end] = mean - standardDeviations * standardDeviation;
  }

  return { middle, upper, lower };
}

export function calculateRsi(
  values: readonly number[],
  period: number,
): Array<number | null> {
  validatePeriod(period);
  validateValues(values);

  const rsi = Array<number | null>(values.length).fill(null);
  if (values.length <= period) {
    return rsi;
  }

  let gainSum = 0;
  let lossSum = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index]! - values[index - 1]!;
    if (change > 0) {
      gainSum += change;
    } else {
      lossSum -= change;
    }
  }

  let averageGain = gainSum / period;
  let averageLoss = lossSum / period;
  rsi[period] = rsiFromAverages(averageGain, averageLoss);

  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index]! - values[index - 1]!;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    averageGain = (averageGain * (period - 1) + gain) / period;
    averageLoss = (averageLoss * (period - 1) + loss) / period;
    rsi[index] = rsiFromAverages(averageGain, averageLoss);
  }

  return rsi;
}

function rsiFromAverages(averageGain: number, averageLoss: number): number {
  if (averageGain === 0 && averageLoss === 0) {
    return 50;
  }
  if (averageLoss === 0) {
    return 100;
  }
  if (averageGain === 0) {
    return 0;
  }

  return 100 - 100 / (1 + averageGain / averageLoss);
}
