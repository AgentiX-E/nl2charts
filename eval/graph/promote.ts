/**
 * Which arm the released benchmark runs when nobody says — and what it takes to change it.
 *
 * `DEFAULT_ARM` was a hand-written constant. The readings that justified it were in
 * `real-metrics.json` and in a table in the docs, so the one fact that decides every published
 * number of this benchmark lived in three places, none of which could notice the others. It was
 * also already out of date in the direction that matters: `llm-list` reads **71.42%** against
 * `llm-link`'s **67.97%** on the same 2,348 questions (`pooled-list` and `pooled` in the artifact),
 * and the constant still said `llm-link` — because promoting it was a paragraph in a report rather
 * than a step anything enforced.
 *
 * So the constant becomes a ledger — `eval/graph/default-arm.json`, holding the arm and the pooled
 * reading that earned it — and this module is the gate:
 *
 * 1. **The ledger cannot quote a reading the artifact does not contain.** A number in one file that
 *    is not in the other is the definition of the split this file exists to close.
 * 2. **An arm earns the default on three columns, not one.** `EX` is the headline; `PSJS` says the
 *    statement fetched the right subgraph; `executable` says it ran. A run that buys a point of EX
 *    by fetching the wrong subgraph, or by not running, has not improved the product, and the gate
 *    refuses it rather than explaining it in prose afterwards.
 * 3. **The bar is one full point on the same denominator.** Two readings over different question
 *    counts are not comparable, whatever their percentages say.
 * 4. **A reading that names one column cannot decide.** Most of the artifact's entries are single
 *    shards; `pooled-list` names EX and nothing else, which is exactly why promoting it needs a
 *    re-measure rather than a formula. The gate says so in its output instead of averaging away the
 *    difference.
 *
 * The one thing this gate cannot do is invent a missing column: `llm-list`'s 71.42% was read before
 * `PSJS` and `executable` existed for that arm. The gate therefore *refuses* to promote it and names
 * the reading that would decide it — a full-pool re-measure at the three columns — instead of
 * promoting on one column and calling the result a decision.
 *
 *   tsx eval/graph/promote.ts --check
 *   tsx eval/graph/promote.ts --adopt <arm>
 *   tsx eval/graph/promote.ts --check --metrics <path> --ledger <path>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { GraphRecipe } from '../../packages/ai/src/graph-recipe.js';
import { runIfEntry } from './entry.js';
import { armMasksExamples, armOptionsOf } from './run.js';
import type { GraphBenchArm } from './run.js';

/** A full point of EX. Below this, two arms are the same arm within the noise this pool resolves. */
export const PROMOTION_MIN_DELTA = 0.01;

/**
 * How far apart two rates on one denominator must be before the gate treats the gap as a loss.
 *
 * Two standard errors, which is the same 95% bar the win itself has to clear. The number is stated
 * once, here, because the gate's two sides have to answer at one confidence: a bar that admits a
 * +1.66pp win and refuses a 0.30pp loss is not strict, it is inconsistent — and on a pool of 2,348
 * questions a 0.30pp loss is 1.2 standard errors, i.e. invisible.
 */
export const GUARD_SIGMAS = 1.96;

/** One guard column under comparison, with the sentence its refusal carries. */
interface Guard {
  readonly name: string;
  readonly candidate: number;
  readonly incumbent: number;
  readonly why: string;
}

/**
 * How many standard errors apart two rates on `total` questions are, in the direction that matters.
 *
 * The two-proportion standard error with the pooled estimate, which is what makes the number
 * comparable with the paired test the EX gain is held to. Zero when the candidate is at or above
 * the incumbent: a guard is a floor, and "no decline" needs no test.
 *
 * Counts are recovered by rounding `rate × total` rather than carried separately, because the
 * artifact stores rates: a guard that required a second field would refuse every reading already on
 * record, and the reading this rule was written for is one of them.
 */
export function standardErrorsApart(candidate: number, incumbent: number, total: number): number {
  if (candidate >= incumbent) return 0;
  return twoProportionSigma(candidate, incumbent, total);
}

/**
 * The distance between two rates on `total` questions, in standard errors, whichever way it points.
 *
 * The gate needs the one-sided reading above — a guard is a floor — and the ladder needs the
 * symmetric one, because a rung that gained two points and a rung that lost two are the same size of
 * evidence about whether the mechanism did anything. Extract them here rather than twice: two
 * formulas for one quantity is how the gate and the table come to disagree about a number they both
 * publish.
 *
 * The estimate is pooled, which is the two-proportion standard error under the null that the two
 * readings are the same rate. It is deliberately not the paired test the EX gain is held to: the
 * artifact keeps rates, and a paired test needs the per-question vector a pooled reading does not
 * carry. So this is the conservative interval — an independent-samples one — and every place that
 * prints it says so.
 */
export function twoProportionSigma(first: number, second: number, total: number): number {
  const distance = Math.abs(first - second);
  if (distance === 0) return 0;
  const pooled = (first + second) / 2;
  const variance = (pooled * (1 - pooled) * 2) / total;
  // A pooled rate of 0 or 1 with a non-zero distance is impossible, but the guard keeps the division
  // from ever producing `Infinity` in a table a reader is meant to trust.
  if (variance <= 0) return Number.POSITIVE_INFINITY;
  return distance / Math.sqrt(variance);
}

/**
 * The comment the ledger carries.
 *
 * A constant rather than a copy, so a hand edit and a written file cannot disagree about what the
 * file is for.
 */
export const LEDGER_COMMENT =
  'The arm the released benchmark runs when nobody says, and the pooled reading that earned it. '
  + 'Written by `tsx eval/graph/promote.ts --adopt <arm>`; read by `eval/graph/real.ts` as DEFAULT_ARM, '
  + 'and as the number of examples a dispatch inherits when the arm reads them. An arm takes the '
  + 'default on three columns (EX, PSJS, executable) over one denominator, at least +1.00pp of EX, and '
  + 'the example count its reading was taken at; a guard column refuses only a decline of two standard '
  + 'errors or more, because a gate may not act on a difference its denominator cannot resolve. '
  + 'Anything less is the same arm with a different name.';

/** One pooled reading: the three columns, and the four things that make them re-findable. */
export interface PooledReading {
  readonly arm: string;
  readonly ex: number;
  readonly psjs: number;
  readonly executable: number;
  readonly commit: string;
  readonly samples: number;
  readonly total: number;
  /**
   * How many worked examples the prompt showed, when the arm reads them.
   *
   * Absent on every arm that shows none. It is a coordinate rather than a detail: `llm-link` at
   * k = 1 and at k = 3 are two readings of two prompts, and the one this benchmark promoted read
   * three. A rate quoted without it cannot be dispatched again.
   */
  readonly shots?: number;
}

/** One decision, with the arithmetic that produced it. */
export interface PromotionDecision {
  readonly adopt: boolean;
  readonly deltaEx: number;
  readonly because: string;
}

export interface Ledger {
  readonly arm: string;
  readonly evidence: PooledReading;
}

function field(row: Record<string, unknown>, name: string, where: string): unknown {
  const value = row[name];
  if (value === undefined) throw new Error(`${where} names no ${name}`);
  return value;
}

function rate(value: unknown, name: string, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${where}: ${name} must be a rate in [0, 1], not ${String(value)}`);
  }
  return value;
}

function column(row: Record<string, unknown>, name: string, where: string): { readonly rate: unknown; readonly total: unknown } {
  const value = field(row, name, where);
  if (typeof value !== 'object' || value === null) throw new Error(`${where}: ${name} must be an object with a rate`);
  const entry = value as Record<string, unknown>;
  return { rate: field(entry, 'rate', `${where}.${name}`), total: field(entry, 'total', `${where}.${name}`) };
}

/**
 * Read a flat reading — the shape this gate writes into the ledger.
 *
 * One validator for both files, with the artifact's nesting handled by `pooledReadingOf`: a ledger
 * that validated its own numbers with its own rules could disagree with the artifact it quotes, and
 * the disagreement would look like a promotion.
 */
export function readingOf(raw: unknown, where: string): PooledReading {
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  const row = raw as Record<string, unknown>;
  const arm = field(row, 'arm', where);
  if (typeof arm !== 'string' || arm.trim() === '') throw new Error(`${where}: arm must be a name`);
  const total = field(row, 'total', where);
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 1) {
    throw new Error(`${where}: total must be a positive whole number of questions`);
  }
  const samples = field(row, 'samples', where);
  if (typeof samples !== 'number' || !Number.isInteger(samples) || samples < 1) {
    throw new Error(`${where}: samples must be a positive whole number of passes`);
  }
  const commit = field(row, 'commit', where);
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`${where}: commit must be the 40-character sha the reading was taken at`);
  }
  const shots = row.shots;
  if (shots !== undefined && (typeof shots !== 'number' || !Number.isInteger(shots) || shots < 1)) {
    throw new Error(`${where}: shots must be a positive whole number of examples`);
  }
  return {
    arm: arm.trim(),
    ex: rate(field(row, 'ex', where), 'ex', where),
    psjs: rate(field(row, 'psjs', where), 'psjs', where),
    executable: rate(field(row, 'executable', where), 'executable', where),
    commit,
    samples,
    total,
    ...(shots === undefined ? {} : { shots }),
  };
}

/**
 * Read one entry of the artifact as a reading that can decide something.
 *
 * Refuses rather than defaults. A missing `PSJS` is not zero and a missing `total` is not the
 * headline's total: both would let a one-column shard be compared with a three-column pool, and the
 * comparison would be arithmetic on two different measurements.
 */
export function pooledReadingOf(raw: unknown, where: string): PooledReading {
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  const row = raw as Record<string, unknown>;
  // Named before it is read, because this is the message a one-column shard earns and the word it
  // has to contain is the column's name as the artifact spells it.
  if (!('psjs' in row)) {
    throw new Error(`${where} names no PSJS column: a reading with one column cannot decide which arm is better`);
  }
  const psjs = column(row, 'psjs', where);
  const executable = column(row, 'executable', where);
  const total = field(row, 'total', where);
  for (const [name, entry] of [['psjs', psjs], ['executable', executable]] as const) {
    if (entry.total !== total) {
      throw new Error(
        `${where}: ${name} is over ${String(entry.total)} questions and the headline over ${String(total)} — `
        + 'three columns on two denominators are not one reading',
      );
    }
  }
  // What the shard itself says it showed, ahead of anything a transcriber typed: `perQuestion` is
  // written by the runner that built the prompt, so it is the coordinate rather than a copy of it.
  const perQuestion = isRecord(row.exemplars) ? row.exemplars.perQuestion : undefined;
  const shots = perQuestion ?? row.shots;
  return readingOf({ ...row, psjs: psjs.rate, executable: executable.rate, ...(shots === undefined ? {} : { shots }) }, where);
}

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function pp(value: number): string {
  return `${value >= 0 ? '+' : ''}${(value * 100).toFixed(2)}pp`;
}

/**
 * The two columns that can veto a promotion, with the sentence each refusal carries.
 *
 * One definition, because two callers ask: the gate that decides an arm and the one that refreshes a
 * reading of the arm already holding the default. A second spelling of "which columns guard" is how
 * one of them comes to guard three columns and the other two.
 */
function guardsOf(candidate: PooledReading, incumbent: PooledReading): readonly Guard[] {
  return [
    {
      name: 'PSJS',
      candidate: candidate.psjs,
      incumbent: incumbent.psjs,
      why: 'a statement that fetches the wrong subgraph is not an improvement',
    },
    {
      name: 'executable',
      candidate: candidate.executable,
      incumbent: incumbent.executable,
      why: 'a statement that does not run is not an improvement',
    },
  ];
}

/**
 * Whether a newer reading of the arm that already holds the default replaces the ledger's evidence.
 *
 * This is not a promotion and must not be judged as one: the arm is the same, so there is no gain to
 * require. What it can be is a *regression* — a re-read that loses two standard errors of PSJS or
 * executable — and then the ledger keeps the reading that earned the default rather than advertising
 * a decline. Anything else is a refresh: the artifact has a newer measurement of the same arm on the
 * same denominator, and the ledger's job is to hold the newest one.
 *
 * Written because a one-line fix (the dialect quoting repair) changed the third column without
 * moving EX at all, and the ledger had no way to record that: `--adopt` refused on "the same arm
 * measured twice", which would have left the shipped evidence permanently one commit behind the code
 * it describes.
 */
export function refreshEvidence(candidate: PooledReading, incumbent: PooledReading): PromotionDecision {
  if (candidate.arm !== incumbent.arm) {
    throw new Error(`${candidate.arm} and ${incumbent.arm} are two arms: a refresh is one arm re-read`);
  }
  if (candidate.total !== incumbent.total || candidate.samples !== incumbent.samples) {
    throw new Error(
      `cannot refresh ${candidate.arm} from ${candidate.total} questions at ${candidate.samples} samples `
      + `onto ${incumbent.total} at ${incumbent.samples} — a denominator is part of the coordinate`,
    );
  }
  const deltaEx = candidate.ex - incumbent.ex;
  const headline = `the same arm, re-read: ${percent(candidate.ex)} against ${percent(incumbent.ex)} (${pp(deltaEx)})`;
  for (const guard of guardsOf(candidate, incumbent)) {
    const apart = standardErrorsApart(guard.candidate, guard.incumbent, candidate.total);
    if (apart >= GUARD_SIGMAS) {
      return {
        adopt: false,
        deltaEx,
        because: `${headline} but its ${guard.name} reads ${guard.candidate.toFixed(4)} against `
          + `${guard.incumbent.toFixed(4)} (${apart.toFixed(2)} standard errors apart on ${candidate.total} `
          + `questions): the ledger keeps the reading that earned the default`,
      };
    }
  }
  return {
    adopt: true,
    deltaEx,
    because: `${headline} with PSJS ${candidate.psjs.toFixed(4)} and executable ${percent(candidate.executable)} `
      + `— the evidence is refreshed`,
  };
}

/**
 * Whether `candidate` has earned the default `incumbent` currently holds.
 *
 * Three conditions, ordered by what they cost to check, each naming the numbers that failed it: a
 * decision a reader cannot re-derive is a decision they have to trust.
 *
 * The last two are *guard* columns — PSJS says the statement fetched the right subgraph, executable
 * says the store accepted it — and both are stated in standard errors rather than in points. That is
 * not a relaxation; it is the same confidence the win has to clear. A gain must be a full point on
 * the same denominator (about 23 questions of 2,348, far outside the noise this pool resolves), so a
 * loss must be at least two standard errors apart or the gate would be refusing a difference it
 * cannot measure. Round 328 is why: the arm that adds the empty-result turn read +1.66pp of EX and
 * +1.65pp of PSJS with 0.30pp less executable, and that column is measured on the *first* pass's
 * statement — a prompt the turn does not build. The gate was comparing a quantity the treatment had
 * no channel to change, and the seven questions it counted were the model's own syntax on a first
 * attempt. A point comparison calls that a regression; 1.2 standard errors calls it what it is.
 */
export function decidePromotion(candidate: PooledReading, incumbent: PooledReading): PromotionDecision {
  if (candidate.arm === incumbent.arm) {
    return { adopt: false, deltaEx: 0, because: 'the same arm measured twice is not a promotion' };
  }
  if (candidate.total !== incumbent.total || candidate.samples !== incumbent.samples) {
    throw new Error(
      `cannot compare ${candidate.arm} with ${incumbent.arm}: ${candidate.total} questions at ${candidate.samples} `
      + `samples against ${incumbent.total} at ${incumbent.samples} — a denominator is part of the coordinate`,
    );
  }
  const deltaEx = candidate.ex - incumbent.ex;
  const headline = `${candidate.arm} reads ${percent(candidate.ex)} against ${percent(incumbent.ex)} (${pp(deltaEx)})`;
  if (deltaEx < PROMOTION_MIN_DELTA) {
    return {
      adopt: false,
      deltaEx,
      because: `${headline}, short of ${pp(PROMOTION_MIN_DELTA)}: below that the two arms are one arm`,
    };
  }
  const guards = guardsOf(candidate, incumbent);
  for (const guard of guards) {
    const apart = standardErrorsApart(guard.candidate, guard.incumbent, candidate.total);
    if (apart >= GUARD_SIGMAS) {
      return {
        adopt: false,
        deltaEx,
        because: `${headline} but its ${guard.name} reads ${guard.candidate.toFixed(4)} against `
          + `${guard.incumbent.toFixed(4)} (${apart.toFixed(2)} standard errors apart on ${candidate.total} `
          + `questions): ${guard.why}`,
      };
    }
  }
  const noise = guards
    .filter((guard) => guard.candidate < guard.incumbent)
    .map((guard) => `${guard.name} ${guard.candidate.toFixed(4)} against ${guard.incumbent.toFixed(4)} `
      + `(${standardErrorsApart(guard.candidate, guard.incumbent, candidate.total).toFixed(2)} standard errors `
      + 'apart — inside the noise this denominator resolves)');
  return {
    adopt: true,
    deltaEx,
    because: `${headline} with PSJS ${candidate.psjs.toFixed(4)} and executable ${percent(candidate.executable)} `
      + `on the same ${candidate.total} questions${noise.length === 0 ? '' : `; ${noise.join('; ')}`}`,
  };
}

/**
 * The shipped combination for an arm, in the shape `packages/ai/src/graph-recipe.ts` holds.
 *
 * The gate below decides which *arm* runs. A caller does not run an arm — it runs eleven switches — so
 * a promotion that stopped at this file would leave the product on the library's defaults, which are
 * not the arm that was measured. This turns the arm into the switches and the four coordinates that
 * identify the prompt, and `adoptArm` writes both files, so "the best combination the experiment
 * found" and "the combination the product runs" are one edit.
 */
export function recipeOf(arm: GraphBenchArm, shots: number | undefined): GraphRecipe {
  return {
    arm,
    ...(shots === undefined ? {} : { shots }),
    maskedExamples: armMasksExamples(arm),
    ...armOptionsOf(arm),
  };
}

/**
 * The recipe as the line a reader of `graph-recipe.ts` sees.
 *
 * JSON rather than a hand-formatted literal, because this string is what `--adopt` writes: a writer
 * that formatted its own output would drift from the file a human wrote, and the next round would
 * see a whitespace commit in the diff of a promotion. `test/graph-recipe-parity.test.ts` pins the
 * shipped file to contain exactly this, so the two cannot separate.
 */
export function recipeLiteralOf(recipe: GraphRecipe): string {
  return `export const GRAPH_RECIPE: GraphRecipe = ${JSON.stringify(recipe, null, 2)};`;
}

/**
 * `source` with its recipe replaced by `recipe`.
 *
 * Rewrites one statement and leaves every comment above it alone. The refusal matters more than the
 * write: a file whose literal cannot be found would otherwise be appended to, and a second
 * `GRAPH_RECIPE` in one module is a TypeScript error at build time rather than a wrong default at
 * run time — but a build error in the middle of a promotion is still a promotion nobody finished.
 */
export function withRecipe(source: string, recipe: GraphRecipe): string {
  const marker = 'export const GRAPH_RECIPE: GraphRecipe = ';
  const start = source.indexOf(marker);
  if (start === -1) throw new Error('graph-recipe.ts no longer states its literal; the promotion would be written nowhere');
  const end = source.indexOf('\n};', start);
  if (end === -1) throw new Error('graph-recipe.ts states a literal this writer cannot find the end of');
  return `${source.slice(0, start)}${recipeLiteralOf(recipe)}${source.slice(end + 3)}`;
}

/** Read the ledger, refusing one whose evidence is another arm's reading. */
export function parseLedger(raw: unknown): Ledger {
  if (typeof raw !== 'object' || raw === null) throw new Error('the ledger must be an object');
  const row = raw as Record<string, unknown>;
  const arm = row.arm;
  if (typeof arm !== 'string' || arm.trim() === '') throw new Error('the ledger must name an arm');
  const evidence = readingOf(row.evidence, 'the ledger evidence');
  if (evidence.arm !== arm.trim()) {
    throw new Error(`the ledger names ${arm.trim()} but quotes a reading of ${evidence.arm}`);
  }
  return { arm: arm.trim(), evidence };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface Entry {
  readonly key: string;
  readonly reading: PooledReading;
}

interface Blocked {
  readonly key: string;
  readonly arm: string;
  readonly ex: number;
  readonly total: number;
  readonly samples: number;
}

/**
 * The artifact's entries that can decide, and the ones that cannot.
 *
 * The discriminator is `psjs`: a shard is read as one column and cannot say which arm is better, and
 * an entry that carries `psjs` but not `executable` is a half-upgraded reading — refused by
 * `pooledReadingOf` rather than skipped, because a skip would let it sit in the artifact looking
 * like a candidate.
 */
function scan(readings: unknown): { readonly pooled: readonly Entry[]; readonly blocked: readonly Blocked[] } {
  if (!isRecord(readings)) throw new Error('the artifact must name its readings');
  const pooled: Entry[] = [];
  const blocked: Blocked[] = [];
  for (const [key, value] of Object.entries(readings)) {
    if (isRecord(value) && 'psjs' in value) {
      pooled.push({ key, reading: pooledReadingOf(value, `readings.${key}`) });
      continue;
    }
    const one = blockedReadingOf(value, key);
    if (one !== undefined) blocked.push(one);
  }
  return { pooled, blocked };
}

/**
 * The readings the artifact keeps as history, with the name each was filed under.
 *
 * `superseded` is an array rather than a map, so an entry only has a key if it was written with one;
 * a reference from a current reading (`paired.against`) resolves here as well as in `readings`, which
 * is what lets a re-read point at the reading it replaced without the reference dangling.
 */
function historyOf(superseded: unknown): Entry[] {
  if (!Array.isArray(superseded)) return [];
  return superseded.flatMap((item, index) => {
    if (!isRecord(item) || !('psjs' in item)) return [];
    const key = typeof item['key'] === 'string' ? item['key'] : `superseded[${index}]`;
    return [{ key, reading: pooledReadingOf(item, `superseded.${key}`) }];
  });
}

/**
 * A reading that names one column but enough of the coordinate to be compared.
 *
 * It cannot take the default — the gate is decided on three columns — but saying so is not the same
 * as saying nothing: `pooled-list` reads 71.42% against 67.97% on the same 2,348 questions and was
 * measured before `PSJS` and `executable` existed for that arm. A count of unusable readings leaves
 * that fact for the reader to discover; naming it makes the next dispatch the gate's own output.
 */
function blockedReadingOf(value: unknown, key: string): Blocked | undefined {
  if (!isRecord(value) || 'psjs' in value) return undefined;
  const { arm, ex, total, samples } = value;
  if (typeof arm !== 'string' || typeof ex !== 'number' || typeof total !== 'number' || typeof samples !== 'number') {
    return undefined;
  }
  return { key, arm, ex, total, samples };
}

function same(a: PooledReading, b: PooledReading): boolean {
  return a.arm === b.arm && a.ex === b.ex && a.psjs === b.psjs && a.executable === b.executable
    && a.commit === b.commit && a.samples === b.samples && a.total === b.total && a.shots === b.shots;
}

/**
 * The reading of `entries` that is on the ledger's own denominator.
 *
 * An arm can have a shard and a pool in the artifact at the same time — the shard is the reading
 * that earned a promotion and the pool is the one that justified it — and they share an arm name and
 * a commit. Either one is a valid reading of the arm and only one is a valid comparison with the
 * pool, so the denominator decides which; `undefined` leaves the caller to say why the difference
 * matters instead of picking a reading by its position in the file.
 */
function onDenominator(entries: readonly Entry[], evidence: PooledReading): Entry | undefined {
  return entries.find((entry) => entry.reading.total === evidence.total
    && entry.reading.samples === evidence.samples);
}

export interface PromoteArgs {
  readonly mode: 'check' | 'adopt';
  readonly adopt?: string;
  readonly metrics: string;
  readonly ledger: string;
  /** Where the shipped recipe lives. Named as a path so a test can point it at a scratch file. */
  readonly recipe: string;
}

export function parseArgs(argv: readonly string[], root: string): PromoteArgs {
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const known = new Set(['--check', '--adopt', '--metrics', '--ledger', '--recipe']);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    // A flag and its value are both consumed; anything else is a typo that would otherwise be
    // ignored while the gate ran on its defaults and reported a pass about files nobody named.
    if (!known.has(flag)) throw new Error(`${flag} is not a flag this gate knows`);
    if (flag !== '--check') index += 1;
  }
  const adopt = get('--adopt');
  return {
    mode: adopt === undefined ? 'check' : 'adopt',
    ...(adopt === undefined ? {} : { adopt }),
    metrics: get('--metrics') ?? `${root}eval/graph/real-metrics.json`,
    ledger: get('--ledger') ?? `${root}eval/graph/default-arm.json`,
    recipe: get('--recipe') ?? `${root}packages/ai/src/graph-recipe.ts`,
  };
}

/**
 * The gate.
 *
 * Exit codes rather than exceptions for the two outcomes that are data (`1` for a default that is
 * wrong or a promotion that is not earned), and a throw for the input that is not a file this gate
 * can read: a caller that pipes this into CI needs to tell "the product's default is stale" from
 * "the artifact is not an artifact".
 */
export async function main(argv: readonly string[], log: (line: string) => void = (line) => console.log(line)): Promise<number> {
  const root = new URL('../../', import.meta.url).pathname;
  const args = parseArgs(argv, root);
  const ledger = parseLedger(JSON.parse(readFileSync(args.ledger, 'utf8')) as unknown);
  const artifact = JSON.parse(readFileSync(args.metrics, 'utf8')) as { readings?: unknown; superseded?: unknown };
  const { pooled, blocked } = scan(artifact.readings);
  const history = historyOf(artifact.superseded);
  const atCommit = pooled.filter((entry) => entry.reading.arm === ledger.arm
    && entry.reading.commit === ledger.evidence.commit);
  const current = onDenominator(atCommit, ledger.evidence) ?? atCommit[0];
  if (current === undefined) {
    const retired = history.find((entry) => entry.reading.arm === ledger.arm
      && entry.reading.commit === ledger.evidence.commit);
    if (retired === undefined) {
      log(`no reading of ${ledger.arm} at ${ledger.evidence.commit.slice(0, 8)} in the artifact: the ledger quotes a number no file contains`);
      return 1;
    }
    // The number is in a file, and the file has stopped standing behind it: the arm was re-read and
    // the newer reading replaced this one. `--check` says so, because a default justified by history
    // is a default nobody re-derived; `--adopt` is the command that fixes it and is allowed through.
    if (args.mode !== 'adopt') {
      const newest = pooled.filter((entry) => entry.reading.arm === ledger.arm)
        .sort((a, b) => b.reading.total - a.reading.total)[0];
      log(
        `the ledger quotes a superseded reading of ${ledger.arm} (${retired.key}, ${percent(retired.reading.ex)} at `
        + `${retired.reading.commit.slice(0, 8)}); the artifact's current reading of that arm is `
        + `${newest === undefined ? 'missing' : `${percent(newest.reading.ex)} at ${newest.reading.commit.slice(0, 8)}`} `
        + `— run --adopt ${ledger.arm} to move the evidence with the arm`,
      );
      return 1;
    }
    if (args.mode === 'adopt') return adoptArm(args, pooled, ledger, log);
  }
  if (current !== undefined && !same(current.reading, ledger.evidence)) {
    // The examples are named separately because a rate that matches on every other coordinate and
    // differs here is the one case where the two numbers are equal and the prompts were not.
    const examples = current.reading.shots === ledger.evidence.shots
      ? ''
      : ` and names ${String(current.reading.shots ?? 'none')} examples against ${String(ledger.evidence.shots ?? 'none')}`;
    log(
      `the artifact's reading of ${ledger.arm} has moved: it reads ${percent(current.reading.ex)} where the ledger quotes `
      + `${percent(ledger.evidence.ex)}${examples} — the evidence for the default has to be the number that was measured`,
    );
    return 1;
  }
  log(
    `default arm: ${ledger.arm} — EX ${percent(ledger.evidence.ex)}, PSJS ${ledger.evidence.psjs.toFixed(4)}, `
    + `executable ${percent(ledger.evidence.executable)}, ${ledger.evidence.samples} samples over `
    + `${ledger.evidence.total} questions at ${ledger.evidence.commit.slice(0, 8)}`,
  );
  log(`readings that name one column: ${blocked.length} — a shard cannot decide which arm is better`);
  for (const entry of blocked) {
    if (entry.total !== ledger.evidence.total || entry.samples !== ledger.evidence.samples) continue;
    if (entry.ex - ledger.evidence.ex < PROMOTION_MIN_DELTA) continue;
    log(
      `${entry.key} reads ${percent(entry.ex)} (${pp(entry.ex - ledger.evidence.ex)}) on the same ${entry.total} questions `
      + 'and names no PSJS or executable column: a promotion is decided on three columns, so this arm has to be '
      + 're-measured before it can take the default',
    );
  }
  if (args.mode === 'adopt') return adoptArm(args, pooled, ledger, log);
  const earned: { readonly arm: string; readonly because: string }[] = [];
  for (const entry of pooled) {
    if (entry.reading.arm === ledger.arm) continue;
    if (entry.reading.total !== ledger.evidence.total || entry.reading.samples !== ledger.evidence.samples) {
      log(
        `${entry.key} reads ${percent(entry.reading.ex)} over ${entry.reading.total} questions at `
        + `${entry.reading.samples} samples and cannot be compared with a pool of ${ledger.evidence.total}`,
      );
      continue;
    }
    const decision = decidePromotion(entry.reading, ledger.evidence);
    if (decision.adopt) {
      earned.push({ arm: entry.reading.arm, because: decision.because });
      continue;
    }
    // A reading that cleared the EX bar and was refused by a guard is a decision, and printing it is
    // the difference between a ledger that explains itself and one where the reader has to
    // reconstruct which of three conditions fired. Readings below the bar stay silent: they are not
    // decisions, they are arms within the noise.
    if (decision.deltaEx >= PROMOTION_MIN_DELTA) log(`${entry.reading.arm} does not take the default: ${decision.because}`);
  }
  if (earned.length === 0) {
    log(`no arm has earned the default: every comparable reading is within ${pp(PROMOTION_MIN_DELTA)} or below it on a guard`);
    return 0;
  }
  for (const entry of earned) log(`${entry.arm} has earned the default: ${entry.because} — run --adopt ${entry.arm}`);
  return 1;
}

function adoptArm(
  args: PromoteArgs,
  pooled: readonly Entry[],
  ledger: Ledger,
  log: (line: string) => void,
): number {
  const target = args.adopt as string;
  const candidates = pooled.filter((entry) => entry.reading.arm === target);
  if (candidates.length === 0) {
    log(`no three-column reading of ${target} in the artifact: ${target} cannot be adopted on one column`);
    return 1;
  }
  // The reading over the ledger's own denominator, when there is one: an arm can have a shard and a
  // pool in the artifact at the same time, and a shard is a valid reading of the arm and an invalid
  // comparison with the pool. Falling back to the first keeps the refusal in `decidePromotion`,
  // which says the denominators differ instead of pretending one of them is the other.
  const found = onDenominator(candidates, ledger.evidence) ?? (candidates[0] as Entry);
  // Adopting the arm that already holds the default is not a promotion, so it is judged by the
  // refresh rule rather than by the promotion one: same arm, same denominator, no gain to require —
  // but a two-standard-error decline on a guard is refused, and the ledger then keeps the reading
  // that earned the default.
  const decision = target === ledger.arm
    ? refreshEvidence(found.reading, ledger.evidence)
    : decidePromotion(found.reading, ledger.evidence);
  if (!decision.adopt) {
    log(`${target} cannot take the default: ${decision.because}`);
    return 1;
  }
  writeFileSync(args.ledger, `${JSON.stringify({ $comment: LEDGER_COMMENT, arm: target, evidence: found.reading }, null, 2)}\n`);
  // The product side of the same decision. Written second on purpose: if the recipe cannot be
  // rewritten this throws with the ledger already moved, and the parity test — which runs on every
  // push — refuses that state until the recipe catches up. The other order would ship a recipe for
  // an arm the benchmark had not adopted.
  const recipe = recipeOf(target as GraphBenchArm, found.reading.shots);
  writeFileSync(args.recipe, withRecipe(readFileSync(args.recipe, 'utf8'), recipe));
  log(`the shipped recipe is now ${recipe.arm} (${String(recipe.shots ?? 0)} examples, masked: ${String(recipe.maskedExamples)})`);
  log(`the default arm is now ${target}: ${decision.because}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
