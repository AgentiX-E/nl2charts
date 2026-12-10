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
  + 'the example count its reading was taken at; anything less is the same arm with a different name.';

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
 * Whether `candidate` has earned the default `incumbent` currently holds.
 *
 * The three conditions are ordered by what they cost to check, and the message says which one
 * failed with the numbers that failed it: a decision a reader cannot re-derive is a decision they
 * have to trust.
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
  if (candidate.psjs < incumbent.psjs) {
    return {
      adopt: false,
      deltaEx,
      because: `${headline} but its PSJS reads ${candidate.psjs.toFixed(4)} against ${incumbent.psjs.toFixed(4)}: `
        + 'a statement that fetches the wrong subgraph is not an improvement',
    };
  }
  if (candidate.executable < incumbent.executable) {
    return {
      adopt: false,
      deltaEx,
      because: `${headline} but its executable reads ${candidate.executable.toFixed(4)} against `
        + `${incumbent.executable.toFixed(4)}: a statement that does not run is not an improvement`,
    };
  }
  return {
    adopt: true,
    deltaEx,
    because: `${headline} with PSJS ${candidate.psjs.toFixed(4)} and executable ${percent(candidate.executable)} `
      + `on the same ${candidate.total} questions`,
  };
}

/**
 * The shipped combination for an arm, in the shape `packages/ai/src/graph-recipe.ts` holds.
 *
 * The gate below decides which *arm* runs. A caller does not run an arm — it runs ten switches — so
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
  const artifact = JSON.parse(readFileSync(args.metrics, 'utf8')) as { readings?: unknown };
  const { pooled, blocked } = scan(artifact.readings);
  const atCommit = pooled.filter((entry) => entry.reading.arm === ledger.arm
    && entry.reading.commit === ledger.evidence.commit);
  const current = onDenominator(atCommit, ledger.evidence) ?? atCommit[0];
  if (current === undefined) {
    log(`no reading of ${ledger.arm} at ${ledger.evidence.commit.slice(0, 8)} in the artifact: the ledger quotes a number no file contains`);
    return 1;
  }
  if (!same(current.reading, ledger.evidence)) {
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
  const decision = decidePromotion(found.reading, ledger.evidence);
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
