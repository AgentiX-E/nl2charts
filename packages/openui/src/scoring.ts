/**
 * The scoring rules the adapter's value is measured with.
 *
 * These live in the adapter package rather than only in the harness for one reason: a host that
 * claims "the model's mark preference does not help" has to be able to recompute that claim from
 * its own traffic. The rules are therefore stated once, here, and cross-checked against the
 * harness's implementation in this package's tests — two implementations that agree on the same
 * inputs are one implementation with a witness, while a second uncross-checked copy is a second
 * opinion about what a reading means.
 *
 * Every function is total: no exceptions, no `NaN` escaping as a score. A scoring function that
 * throws on an empty input turns a measurement into an outage.
 */

/** One result row, as the engine returned it: values in column order. */
export type Row = readonly unknown[];

function keyOf(row: Row): string {
  return JSON.stringify(row);
}

/**
 * BIRD's set equality: row order and duplicate rows are ignored, column order is not.
 *
 * Duplicates are counted rather than collapsed, because a result set that returns a row twice is
 * not the same answer as one that returns it once — and a multiset difference is exactly what
 * `count(*)` versus `count(distinct)` questions turn on.
 */
export function exactSetMatch(expected: readonly Row[], actual: readonly Row[]): boolean {
  if (expected.length !== actual.length) return false;
  const counts = new Map<string, number>();
  for (const row of expected) counts.set(keyOf(row), (counts.get(keyOf(row)) ?? 0) + 1);
  for (const row of actual) {
    const remaining = (counts.get(keyOf(row)) ?? 0) - 1;
    if (remaining < 0) return false;
    counts.set(keyOf(row), remaining);
  }
  return true;
}

/**
 * F1 of the expected rows against the first `k` predicted rows.
 *
 * `k` is applied to the prediction, never to the expectation: truncating the answer key would
 * make a smaller k easier to score well on.
 */
export function f1AtK(expected: readonly Row[], predicted: readonly Row[], k: number): number {
  if (expected.length === 0 || k <= 0) return 0;
  const top = predicted.slice(0, k).map(keyOf);
  const wanted = new Set(expected.map(keyOf));
  const hits = top.filter((key) => wanted.has(key)).length;
  if (hits === 0) return 0;
  const precision = hits / top.length;
  const recall = hits / wanted.size;
  return (2 * precision * recall) / (precision + recall);
}

/** `n choose k`, exact, so a p-value is not a floating-point approximation of itself. */
function binomial(n: number, k: number): number {
  let result = 1;
  for (let index = 0; index < k; index += 1) {
    result = (result * (n - index)) / (index + 1);
  }
  return result;
}

/**
 * McNemar's exact two-sided p over the two discordant counts.
 *
 * Only the disagreements carry information: the pairs both arms got right, or both wrong, say
 * nothing about which arm is better. The exact form is used rather than the chi-square
 * approximation because the discordant counts in these comparisons are routinely below ten.
 */
export function mcnemarExact(onlyA: number, onlyB: number): number {
  const discordant = onlyA + onlyB;
  if (discordant === 0) return 1;
  const smaller = Math.min(onlyA, onlyB);
  let tail = 0;
  for (let index = 0; index <= smaller; index += 1) {
    tail += binomial(discordant, index);
  }
  return Math.min(1, (2 * tail) / 2 ** discordant);
}

export interface Interval {
  readonly low: number;
  readonly high: number;
}

export interface PairedBootstrap {
  readonly delta: number;
  readonly low: number;
  readonly high: number;
  readonly rounds: number;
}

export interface BootstrapOptions {
  readonly rounds?: number;
  readonly seed?: number;
  readonly alpha?: number;
}

/** A 32-bit LCG: the same seed must produce the same interval on two machines, or it is not evidence. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * A paired bootstrap over per-case differences.
 *
 * `pairs` are `[treatment, control]` outcomes; the delta is treatment minus control, so a
 * positive delta means the treatment won. Resampling is over *cases*, not over outcomes twice:
 * a paired comparison's variance comes from the cases, and resampling each arm independently
 * would answer an unpaired question.
 */
export function pairedBootstrap(pairs: readonly (readonly [number, number])[], options: BootstrapOptions = {}): PairedBootstrap {
  const rounds = options.rounds ?? 2000;
  const alpha = options.alpha ?? 0.05;
  const random = lcg(options.seed ?? 7);
  const deltas = pairs.map(([treatment, control]) => treatment - control);
  if (deltas.length === 0) return { delta: 0, low: 0, high: 0, rounds: 0 };
  const observed = deltas.reduce((total, value) => total + value, 0) / deltas.length;
  const means: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    let total = 0;
    for (let index = 0; index < deltas.length; index += 1) {
      total += deltas[Math.floor(random() * deltas.length)] as number;
    }
    means.push(total / deltas.length);
  }
  means.sort((left, right) => left - right);
  const lower = means[Math.floor((alpha / 2) * means.length)] as number;
  const upper = means[Math.min(means.length - 1, Math.ceil((1 - alpha / 2) * means.length) - 1)] as number;
  return { delta: observed, low: lower, high: upper, rounds };
}

export type Verdict = 'no-measurable-difference' | 'improved' | 'regressed';

/**
 * What an interval licenses you to say.
 *
 * Three outcomes, and the middle one is the honest name for "the data does not separate these
 * arms". A verdict that only had two values would force every underpowered run into a claim.
 */
export function aaVerdict(interval: Interval): Verdict {
  if (interval.low > 0) return 'improved';
  if (interval.high < 0) return 'regressed';
  return 'no-measurable-difference';
}
