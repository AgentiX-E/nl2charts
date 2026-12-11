/**
 * Two readings of one board, compared question by question.
 *
 * ## Why this is a module and not a script
 *
 * Round 334 dispatched the same arm twice, 478 and 483, and the difference was read with a throwaway
 * probe. That is the wrong shape for a fact this repository now depends on: every arm-to-arm claim on
 * Spider4SPARQL has to carry a paired count, and a claim whose arithmetic lives in a deleted file is
 * a claim nobody can recheck. So the comparison is a reader with a type, a validating loader, and the
 * exact test written out rather than quoted.
 *
 * ## What is compared
 *
 * Not text. Two queries that differ only in a variable name return the same rows, and 265 of the 1,034
 * queries differed in spelling while 41 differed in result — so the unit is the verdict the board's
 * own comparator already produced, one per question. A question whose gold did not run is `unread`
 * in both files and drops out of the pair rather than being scored as two wrong answers, because a
 * comparison cannot say anything about a question neither side could answer.
 *
 * ## The two numbers a delta needs
 *
 * `sigmaPp` is `sqrt(discordant) / compared`, the normal approximation to McNemar's statistic: the
 * variance of the difference between two proportions measured on the same questions comes from the
 * questions that disagree, and from nothing else. `thresholdPp` is twice that, so a delta below it is
 * two draws of one arm. The exact two-sided test is also computed, because with 41 discordant pairs
 * the approximation and the exact answer are both readable and only one of them is an assumption.
 */

/** One question's outcome, as `run.ts --verdicts` writes it. */
export interface PairVerdict {
  readonly index: number;
  readonly kg: string;
  readonly kind: 'correct' | 'wrong' | 'unread';
  /** The comparator's sentence, present for everything but a correct answer. */
  readonly why?: string;
}

/** A file of verdicts: one reading, with the name it was read under. */
export interface VerdictFile {
  readonly label: string;
  /** How many questions the reading covered, so a truncated file cannot pass for a whole board. */
  readonly pairs: number;
  readonly verdicts: readonly PairVerdict[];
}

function isVerdict(value: unknown): value is PairVerdict {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as { index?: unknown; kg?: unknown; kind?: unknown; why?: unknown };
  if (typeof item.index !== 'number' || !Number.isInteger(item.index) || item.index < 0) return false;
  if (typeof item.kg !== 'string') return false;
  if (item.kind !== 'correct' && item.kind !== 'wrong' && item.kind !== 'unread') return false;
  return item.why === undefined || typeof item.why === 'string';
}

/**
 * The verdict file, or `undefined` if the JSON is not one.
 *
 * A duplicate index is refused rather than resolved: two verdicts for one question means the file was
 * concatenated from two runs, and keeping either would pair a question against an answer given under
 * a different prompt.
 */
export function readVerdicts(parsed: unknown): VerdictFile | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const file = parsed as { label?: unknown; pairs?: unknown; verdicts?: unknown };
  if (typeof file.label !== 'string' || file.label.length === 0) return undefined;
  if (typeof file.pairs !== 'number' || !Number.isInteger(file.pairs) || file.pairs < 0) return undefined;
  if (!Array.isArray(file.verdicts) || !file.verdicts.every(isVerdict)) return undefined;
  const seen = new Set<number>();
  for (const verdict of file.verdicts as PairVerdict[]) {
    if (seen.has(verdict.index)) return undefined;
    seen.add(verdict.index);
  }
  return { label: file.label, pairs: file.pairs, verdicts: file.verdicts as PairVerdict[] };
}

/** What two readings say together. */
export interface Paired {
  /** Questions correct in both readings. */
  readonly both: number;
  /** Questions correct only in the left reading. */
  readonly onlyLeft: number;
  /** Questions correct only in the right reading. */
  readonly onlyRight: number;
  /** Questions wrong in both readings. */
  readonly neither: number;
  /** Questions both readings scored: the denominator of every share below. */
  readonly compared: number;
  /** Questions either reading could not score, so no verdict exists to compare. */
  readonly unread: number;
  /** Questions present in one file and not the other. */
  readonly missing: number;
  /** `onlyLeft + onlyRight`: the questions the two readings disagree about. */
  readonly discordant: number;
  /** `discordant / compared`, as a fraction. */
  readonly share: number;
  /** One standard error on the difference, in percentage points. */
  readonly sigmaPp: number;
  /** Twice the standard error: a delta below this is two draws of one arm. */
  readonly thresholdPp: number;
  /** Exact two-sided McNemar p-value over the discordant pairs. */
  readonly p: number;
}

/**
 * The exact two-sided McNemar p-value for `b` against `c` discordant pairs.
 *
 * Under the null hypothesis each discordant question is a fair coin, so the count that landed one way
 * is `Binomial(b + c, 1/2)` and the two-sided p is twice the smaller tail, capped at one. The sum is
 * accumulated in log space and exponentiated once: `2^-n` underflows a double above n ≈ 1,074, and a
 * p-value that prints as zero because the arithmetic ran out of exponent is a wrong number wearing the
 * right one's clothes.
 */
export function exactMcNemar(b: number, c: number): number {
  return Math.exp(Math.min(0, logMcNemar(b, c)));
}

/**
 * The same p-value as a logarithm.
 *
 * A p-value is a probability, and a probability below about `1e-308` is not a double. `exactMcNemar`
 * returns zero there, which is the correct representable answer to "is this below any threshold" —
 * but it is not the number, and a reader comparing two astronomically unlikely counts would be
 * comparing two zeros. The log keeps the magnitude: `logMcNemar(0, 1200)` is `-1201·ln2`, a finite
 * sentence about a hypothesis rather than an underflow.
 */
export function logMcNemar(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 0;
  const tail = Math.min(b, c);
  const logs: number[] = [];
  for (let i = 0; i <= tail; i += 1) {
    logs.push(logChoose(n, i) - n * Math.LN2);
  }
  const top = Math.max(...logs);
  let sum = 0;
  for (const value of logs) sum += Math.exp(value - top);
  return Math.min(0, top + Math.log(sum) + Math.LN2);
}

/** `ln C(n, k)`, by summing the ratio rather than the factorials: 1,034! is not a number. */
function logChoose(n: number, k: number): number {
  const small = Math.min(k, n - k);
  let total = 0;
  for (let i = 0; i < small; i += 1) total += Math.log(n - i) - Math.log(i + 1);
  return total;
}

/** Two readings, paired on the questions both of them scored. */
export function pairedOf(left: VerdictFile, right: VerdictFile): Paired {
  const byIndex = new Map(left.verdicts.map((verdict) => [verdict.index, verdict]));
  let both = 0;
  let onlyLeft = 0;
  let onlyRight = 0;
  let neither = 0;
  let unread = 0;
  let missing = 0;
  const seen = new Set<number>();
  for (const said of right.verdicts) {
    seen.add(said.index);
    const other = byIndex.get(said.index);
    if (other === undefined) {
      missing += 1;
      continue;
    }
    if (other.kind === 'unread' || said.kind === 'unread') {
      unread += 1;
      continue;
    }
    const wasRight = other.kind === 'correct';
    const isRight = said.kind === 'correct';
    if (wasRight && isRight) both += 1;
    else if (wasRight) onlyLeft += 1;
    else if (isRight) onlyRight += 1;
    else neither += 1;
  }
  for (const index of byIndex.keys()) if (!seen.has(index)) missing += 1;
  const compared = both + onlyLeft + onlyRight + neither;
  const discordant = onlyLeft + onlyRight;
  const sigma = compared === 0 ? 0 : (Math.sqrt(discordant) / compared) * 100;
  return {
    both,
    onlyLeft,
    onlyRight,
    neither,
    compared,
    unread,
    missing,
    discordant,
    share: compared === 0 ? 0 : discordant / compared,
    sigmaPp: sigma,
    thresholdPp: sigma * 2,
    p: exactMcNemar(onlyLeft, onlyRight),
  };
}

/** The pair as log lines, one fact each, in the order a reader needs them. */
export function describePaired(paired: Paired, left: string, right: string): readonly string[] {
  const percent = (value: number): string => `${(value * 100).toFixed(2)}%`;
  const net = paired.onlyRight - paired.onlyLeft;
  const lines = [
    `paired: ${String(paired.compared)} questions both readings scored`
      + ` (${String(paired.unread)} unread on one side, ${String(paired.missing)} in one file only)`,
    `paired: ${String(paired.both)} both, ${String(paired.onlyLeft)} only ${left}, `
      + `${String(paired.onlyRight)} only ${right}, ${String(paired.neither)} neither`,
    `paired: discordant ${String(paired.discordant)} of ${String(paired.compared)} = `
      + `${percent(paired.share)}, net ${net >= 0 ? '+' : ''}${String(net)} for ${right}; `
      + `one sigma ${paired.sigmaPp.toFixed(2)}pp, so a delta below ${paired.thresholdPp.toFixed(2)}pp `
      + 'is two draws of one arm',
    `paired: exact McNemar p = ${formatP(paired.p)} over ${String(paired.discordant)} discordant pairs`,
  ];
  return lines;
}

/**
 * A p-value as a log line spells it.
 *
 * Three decimals is the resolution a reader needs for the decision this p-value feeds — everywhere
 * above 0.001 the threshold is visible — and below it the honest spelling is an inequality, because
 * `0.000` reads as "exactly zero" and no measurement is.
 */
function formatP(p: number): string {
  return p < 0.001 ? '< 0.001' : p.toFixed(3);
}
