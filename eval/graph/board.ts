/**
 * The graph board's reading: an artifact in, a claim with its own resolution out.
 *
 * ## Why this exists
 *
 * `eval/graph/run.ts` prints a mean and a spread of `k` samples, and the documents then quote that
 * mean beside claims like "one sigma on this corpus is 1.8". That arithmetic lived in prose for
 * three rounds: nobody could recompute it, and nobody could see that 16.67 and 15.67 on twenty
 * questions are one question apart on a board whose 95% interval is eighteen points wide.
 *
 * So this file reads the artifacts the workflow already uploads — no model is called, nothing is
 * re-run — and turns each one into the three numbers a reader needs beside a rate:
 *
 * 1. **the interval over questions**, because that is what would differ if the board were another
 *    twenty questions drawn from the same population. Repeating the same twenty questions is a
 *    different axis: it measures the endpoint's stability, not the corpus's. Averaging three
 *    samples and computing the interval at `n = 60` would shrink it by a factor of √3 and claim a
 *    precision that no third reading of the *same* questions can buy. The interval here is always
 *    computed at the number of questions.
 * 2. **the per-category census**, with each category's denominator counting a question once however
 *    many samples were read, and its rate averaged across samples. A category is a partition of the
 *    corpus, so its totals must sum to the board's — a census whose parts do not add up is how a
 *    rate on 20 becomes a rate on 17 without anyone noticing.
 * 3. **the price of one question**, from the artifact's own token counts and the one price table in
 *    `eval/price.ts`. An artifact that already carries a bill is believed rather than re-priced: two
 *    pricing paths are two numbers that can disagree.
 *
 * ## What it refuses
 *
 * A second sample whose case list is not the first one's is refused rather than averaged. The
 * artifacts are written by a workflow that always reads the same corpus, so a differing list means
 * the artifact is not what its name says — and averaging it would change the denominator underneath
 * a number that still looks comparable to the one beside it. That is the failure mode this
 * repository has already paid for once (600-question subset beside a 1,532-question split), and the
 * fix is to stop at the door.
 *
 * ## Reproducing
 *
 *     pnpm bench:graph:board --artifact eval/out/graph-cypher-llm.json
 *     pnpm bench:graph:board --artifact a.json --artifact b.json --cases --run 41366778872
 *     pnpm bench:graph:board --artifact a.json --artifact b.json --write eval/graph/metrics.json
 *
 * `--write` is how the registry row gets a number it can resolve: the file it points at is written
 * by this tool from the artifacts, so the document cannot drift from the reading.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { compareArms, mcnemarExact, summarise, wilsonInterval } from '@agentix-e/nl2charts-devkit';
import { applyExit, isEntry } from '../entry.js';
import { GRAPH_BENCH_SUITES, isSuite } from './run.js';
import type { GraphBenchSuite } from './run.js';
import { billOf, formatYuan } from '../price.js';

/** The suites one runner reads, named by the runner so the two lists cannot drift. */
export type GraphSuite = GraphBenchSuite;

/** One case as an artifact records it. */
interface ArtifactCase {
  readonly id: string;
  readonly category: string;
  readonly outcome: string;
}

/** The shape a single reading has, in both artifact versions. */
interface ArtifactSample {
  readonly cases: readonly ArtifactCase[];
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly yuan?: number;
}

/** An artifact, before anything is believed about it. */
interface ArtifactDocument {
  readonly arm?: unknown;
  readonly suite?: unknown;
  readonly model?: unknown;
  /** The commit the runner was built from, written by `graph/run.ts` when the workflow sets it. */
  readonly commit?: unknown;
  readonly cases?: unknown;
  readonly readings?: unknown;
}

/** What one case did across the samples read. */
export interface CaseOutcome {
  readonly id: string;
  /** How many samples scored it wrong; equal to `samples` means every reading missed it. */
  readonly missed: number;
}

/** One arm's board, with every number a reader is entitled to beside the rate. */
export interface ArmBoard {
  readonly suite: GraphSuite;
  readonly arm: string;
  readonly model?: string;
  /** The commit the arm was read at, when the artifact named one. See {@link pairOf}. */
  readonly commit?: string;
  /** How many times the corpus was read. */
  readonly samples: number;
  /** The size of the corpus. The interval is computed at this denominator, never at `samples × it`. */
  readonly questions: number;
  /** Passes per sample, in the order the artifact recorded them. */
  readonly passes: readonly number[];
  /** The mean of {@link passes}: the number a report quotes. */
  readonly mean: number;
  /** The 95% Wilson interval on {@link mean} over {@link questions}. */
  readonly interval: readonly [number, number];
  /** Per category: the rate averaged over samples, and the number of questions it is about. */
  readonly byCategory: Readonly<Record<string, { readonly mean: number; readonly total: number }>>;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** What the samples cost, or `undefined` when nothing in the artifact says. */
  readonly cost?: { readonly total: number; readonly perQuestion: number };
  readonly outcomes: readonly CaseOutcome[];
  /** Per sample, every case and whether it passed: what a paired comparison needs and a rate does not. */
  readonly perSample: readonly (readonly { readonly id: string; readonly passed: boolean }[])[];
  /** Where the numbers came from, so a document can be traced to an artifact. */
  readonly provenance: Readonly<Record<string, string>>;
}

/**
 * The 95% interval a binomial count supports.
 *
 * The arithmetic is `wilsonInterval` from `devkit` and not a second copy of it: this repository has
 * one ruler per question, and a board that re-derived the formula could disagree with every other
 * interval in the tree without either one being wrong. What is here is the shape the reader wants —
 * a tuple — and the "no denominator" answer, which is the same one `devkit` gives.
 */
export function wilson(successes: number, total: number): readonly [number, number] {
  const { low, high } = wilsonInterval(successes, total);
  return [low, high];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The samples an artifact holds, in the order it holds them. */
function samplesOf(document: ArtifactDocument): readonly ArtifactSample[] {
  if (Array.isArray(document.readings)) {
    const readings: ArtifactSample[] = [];
    for (const reading of document.readings) {
      if (!isRecord(reading) || !Array.isArray(reading.cases)) throw new Error('a reading has no cases');
      readings.push(reading as unknown as ArtifactSample);
    }
    return readings;
  }
  // The registry holds runs from before the arms were sampled, and their artifacts are one reading
  // written flat. Reading only the newer shape would make every older number unreadable, which is
  // how a tool ends up measuring nothing but its own last run.
  if (Array.isArray(document.cases)) return [document as unknown as ArtifactSample];
  throw new Error('the artifact has no readings and no cases');
}

/** A thrown value as a line a reader can act on. Both answers are reachable: a parser throws an
 * `Error`, and a callback a caller supplies can throw anything. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read one artifact into the claim it supports. */
export function readArm(path: string, provenance: Readonly<Record<string, string>> = {}): ArmBoard {
  const document = JSON.parse(readFileSync(path, 'utf8')) as ArtifactDocument;
  if (typeof document.arm !== 'string' || document.arm === '') throw new Error(`${path} names no arm`);
  if (!isSuite(document.suite)) {
    throw new Error(`${path} names no suite: ${String(document.suite)} (expected one of ${GRAPH_BENCH_SUITES.join(', ')})`);
  }
  const samples = samplesOf(document);
  const first = samples[0] as ArtifactSample;
  const questions = first.cases.length;
  const passes: number[] = [];
  const perSample: { id: string; passed: boolean }[][] = [];
  const outcomes = new Map<string, number>();
  const totals = new Map<string, number>();
  const categoryPasses = new Map<string, number>();
  // The corpus is the first sample's case list, and every sample is the same corpus by construction
  // (a different one is refused above). Counting it once is what keeps a category's denominator the
  // number of questions rather than the number of calls.
  for (const one of first.cases) totals.set(one.category, (totals.get(one.category) ?? 0) + 1);
  let promptTokens = 0;
  let completionTokens = 0;
  let yuan = 0;
  let billed = 0;

  samples.forEach((sample, index) => {
    if (sample.cases.length !== questions) {
      throw new Error(
        `sample ${String(index)} names ${String(sample.cases.length)} questions where sample 0 named `
        + `${String(questions)} questions; the corpus under this arm changed between samples`,
      );
    }
    let passed = 0;
    const oneSample: { id: string; passed: boolean }[] = [];
    for (const one of sample.cases) {
      const ok = one.outcome === 'passed';
      oneSample.push({ id: one.id, passed: ok });
      if (ok) {
        passed += 1;
        categoryPasses.set(one.category, (categoryPasses.get(one.category) ?? 0) + 1);
      } else {
        outcomes.set(one.id, (outcomes.get(one.id) ?? 0) + 1);
      }
    }
    perSample.push(oneSample);
    passes.push(passed);
    promptTokens += sample.promptTokens ?? 0;
    completionTokens += sample.completionTokens ?? 0;
    if (sample.yuan !== undefined) {
      billed += 1;
      yuan += sample.yuan;
    }
  });

  const model = typeof document.model === 'string' ? document.model : undefined;
  // The commit travels with the row for the same reason the run does: a reading is a triple of
  // corpus, model and code, and until this field existed the registry could pair a row written
  // before a prompt repair with one written after it and call the difference a lever.
  const commit = typeof document.commit === 'string' && document.commit !== '' ? document.commit : undefined;
  // A bill on every sample is a price; a bill on some of them is a lower bound, and a lower bound
  // reported as a price is the error this branch exists to avoid. The fallback prices the summed
  // tokens, which is the same reading taken from the table instead of from the artifact.
  let charged: number | undefined;
  if (billed === samples.length) charged = yuan;
  else if (model !== undefined) charged = billOf(model, { promptTokens, completionTokens });
  const mean = passes.reduce((sum, one) => sum + one, 0) / samples.length;
  const byCategory: Record<string, { mean: number; total: number }> = {};
  for (const [category, total] of totals) {
    byCategory[category] = { mean: (categoryPasses.get(category) ?? 0) / (total * samples.length), total };
  }
  return {
    suite: document.suite,
    arm: document.arm,
    ...(model === undefined ? {} : { model }),
    ...(commit === undefined ? {} : { commit }),
    samples: samples.length,
    questions,
    passes,
    mean,
    interval: wilson(mean, questions),
    byCategory,
    promptTokens,
    completionTokens,
    ...(charged === undefined
      ? {}
      : { cost: { total: charged, perQuestion: charged / samples.length / questions } }),
    outcomes: [...outcomes].map(([id, missed]) => ({ id, missed })),
    perSample,
    provenance: {
      artifact: basename(path),
      ...provenance,
      ...(commit === undefined ? {} : { commit }),
    },
  };
}

/** One arm measured against another on the same questions, with the paired test on the flips. */
export interface PairReading {
  readonly suite: GraphSuite;
  readonly first: string;
  readonly second: string;
  readonly questions: number;
  readonly samples: number;
  readonly perSample: readonly { readonly onlyFirst: number; readonly onlySecond: number; readonly p: number }[];
  readonly onlyFirst: number;
  readonly onlySecond: number;
  /** Exact McNemar on the pooled flips. See {@link formatPair} for what pooling costs. */
  readonly pooledP: number;
}

/**
 * Two arms on the same questions, paired question by question.
 *
 * This is the test the intervals cannot replace. A marginal interval is a statement about one arm
 * against all possible corpora; two arms read the *same* twenty questions have a paired comparison,
 * and pairing removes the between-question variance that makes those intervals thirty points wide.
 * The two arms must be the same corpus in the same order of reads, so a mismatch is refused rather
 * than aligned by guess: an arm measured on seventeen of the twenty questions is not the same claim.
 */
export function pairOf(first: ArmBoard, second: ArmBoard): PairReading {
  if (first.suite !== second.suite) {
    throw new Error(`${first.arm} is ${first.suite} and ${second.arm} is ${second.suite}`);
  }
  if (first.questions !== second.questions) {
    throw new Error(
      `${first.arm} measured ${String(first.questions)} questions and ${second.arm} measured `
      + `${String(second.questions)}; a paired comparison needs the same corpus`,
    );
  }
  // A pair claims the two arms differ by one thing. Two commits differ by everything landed between
  // them, and the registry held a pair like that for two rounds: a pre-fix row for the baseline and a
  // post-fix row for the arm, reading +7/−0 on the second graph and explained as the rewrite
  // transferring — when half of the flip was the repair. Both rows must name a commit for the check
  // to run; a row written before the field existed is not refused, because refusing it would discard
  // every reading already held, and the honest statement about such a pair is that its code identity
  // is asserted by the document rather than proven by the file.
  const leftCommit = first.commit;
  const rightCommit = second.commit;
  if (leftCommit !== undefined && rightCommit !== undefined && leftCommit !== rightCommit) {
    throw new Error(
      `${first.arm} was read at ${leftCommit.slice(0, 8)} and ${second.arm} at ${rightCommit.slice(0, 8)}; `
      + 'a paired comparison needs one commit, because two commits differ by more than the arm',
    );
  }
  if (first.samples !== second.samples) {
    throw new Error(
      `${first.arm} read ${String(first.samples)} samples and ${second.arm} read `
      + `${String(second.samples)}; pair them sample by sample or not at all`,
    );
  }
  const perSample: { onlyFirst: number; onlySecond: number; p: number }[] = [];
  let onlyFirst = 0;
  let onlySecond = 0;
  for (const [index, cases] of first.perSample.entries()) {
    const other = second.perSample[index] as readonly { id: string; passed: boolean }[];
    // `compareArms` refuses an arm whose case list does not line up, which is the check that makes
    // this pair a pair rather than two numbers in the same units.
    const comparison = compareArms(summarise(first.arm, cases), summarise(second.arm, other));
    perSample.push({
      onlyFirst: comparison.onlyFirst,
      onlySecond: comparison.onlySecond,
      p: mcnemarExact(comparison.onlyFirst, comparison.onlySecond),
    });
    onlyFirst += comparison.onlyFirst;
    onlySecond += comparison.onlySecond;
  }
  return {
    suite: first.suite,
    first: first.arm,
    second: second.arm,
    questions: first.questions,
    samples: first.samples,
    perSample,
    onlyFirst,
    onlySecond,
    pooledP: mcnemarExact(onlyFirst, onlySecond),
  };
}

function pText(p: number): string {
  return p >= 0.001 ? p.toFixed(3) : p.toExponential(2);
}

/**
 * One line for the pair.
 *
 * The pooled p is printed with the fact that pooling it is not free: three reads of the same twenty
 * questions are three correlated observations, so `+10 / −0 pooled` is not a sample of sixty
 * independent questions and the p beside it is optimistic. The per-sample triples are what the
 * reader should believe; the pooled line exists because a reader will add them up anyway.
 */
export function formatPair(reading: PairReading): string {
  // `+` is the second arm's gain and `−` the first arm's: the arrow names the direction, and a pair
  // printed the other way round is a gain that reads as a loss.
  const each = reading.perSample
    .map((one) => `+${String(one.onlySecond)}/−${String(one.onlyFirst)} (p=${pText(one.p)})`)
    .join(', ');
  return `pair ${reading.suite}:${reading.first} → ${reading.second}  ${each} · pooled +${String(reading.onlySecond)}/`
    + `−${String(reading.onlyFirst)} over ${String(reading.samples)} read${reading.samples === 1 ? '' : 's'} of the same `
    + `${String(reading.questions)} questions (p=${pText(reading.pooledP)}, correlated)`;
}

/** A count that stays readable when it is a mean over samples rather than a whole number. */
function countText(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function percentText(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/** One line: the rate, its interval, the census and the price. */
export function formatArm(board: ArmBoard): string {
  const read = `${String(board.samples)} sample${board.samples === 1 ? '' : 's'}`;
  const [low, high] = board.interval;
  const census = Object.keys(board.byCategory)
    .sort()
    .map((category) => {
      const one = board.byCategory[category] as { mean: number; total: number };
      return `${category} ${countText(one.mean * one.total)}/${String(one.total)}`;
    })
    .join(', ');
  const price = board.cost === undefined
    ? 'unpriced'
    : `${formatYuan(board.cost.total / board.samples)}/sample, ${formatYuan(board.cost.perQuestion)}/question`;
  return `${board.suite} · ${board.arm}  ${read} · ${countText(board.mean)}/${String(board.questions)} `
    + `(${percentText(board.mean / board.questions)}) [95% CI ${percentText(low)}–${percentText(high)}] `
    + `· ${census} · ${price}`;
}

/** The misses, split by whether every sample missed them or only some did. */
export function formatOutcomes(board: ArmBoard): string[] {
  const always = board.outcomes.filter((one) => one.missed >= board.samples).map((one) => one.id);
  const sometimes = board.outcomes
    .filter((one) => one.missed < board.samples)
    .map((one) => `${one.id} (${String(one.missed)}/${String(board.samples)})`);
  if (always.length === 0 && sometimes.length === 0) return [`  ${board.arm}: no misses in any sample`];
  const lines = [`  ${board.arm}: every sample missed ${always.length === 0 ? 'nothing' : always.join(', ')}`];
  if (sometimes.length > 0) lines.push(`  ${board.arm}: some samples missed ${sometimes.join(', ')}`);
  return lines;
}

/** The document `--write` produces: what a registry row resolves against. */
export function toMetrics(
  boards: readonly ArmBoard[],
  runs: readonly string[] = [],
  pairs: readonly PairReading[] = [],
): unknown {
  const bySuite = new Map<string, ArmBoard[]>();
  for (const board of boards) {
    const arms = bySuite.get(board.suite) ?? [];
    arms.push(board);
    bySuite.set(board.suite, arms);
  }
  return {
    instrument: 'eval/graph/board.ts',
    // Recorded once for the file rather than per arm: the artifacts in one file are read from
    // several dispatches, and a per-arm copy of the same id is a field that can disagree with itself.
    ...(runs.length === 0 ? {} : { runs }),
    ...(pairs.length === 0
      ? {}
      : {
        pairs: pairs.map((pair) => ({
          first: pair.first,
          second: pair.second,
          perSample: pair.perSample.map((one) => ({
            onlyFirst: one.onlyFirst,
            onlySecond: one.onlySecond,
            p: Number(one.p.toFixed(6)),
          })),
          pooled: { onlyFirst: pair.onlyFirst, onlySecond: pair.onlySecond, p: Number(pair.pooledP.toFixed(6)) },
        })),
      }),
    boards: [...bySuite].map(([name, arms]) => ({
      name,
      questions: (arms[0] as ArmBoard).questions,
      arms: arms.map((arm) => ({
        name: arm.arm,
        ...(arm.model === undefined ? {} : { model: arm.model }),
        samples: arm.samples,
        pass: {
          passes: arm.passes,
          mean: Number(arm.mean.toFixed(4)),
          percent: Number(((arm.mean / arm.questions) * 100).toFixed(2)),
          interval: [Number(arm.interval[0].toFixed(4)), Number(arm.interval[1].toFixed(4))],
        },
        byCategory: Object.fromEntries(
          Object.entries(arm.byCategory).map(([category, one]) => [
            category,
            { mean: Number(one.mean.toFixed(4)), total: one.total },
          ]),
        ),
        tokens: { prompt: arm.promptTokens, completion: arm.completionTokens },
        ...(arm.cost === undefined
          ? {}
          : {
            yuan: {
              perSample: Number((arm.cost.total / arm.samples).toFixed(6)),
              perQuestion: Number(arm.cost.perQuestion.toFixed(6)),
            },
          }),
        provenance: arm.provenance,
      })),
    })),
  };
}

/** One artifact on the command line, and the dispatch it was downloaded from when a caller says. */
export interface ArtifactArg {
  readonly path: string;
  /** The workflow run id, spelled `path@run` on the command line. See {@link parseBoardArgs}. */
  readonly run?: string;
}

/** What a `--flag value` command line said. */
export interface BoardArgs {
  /**
   * The artifacts to read, each optionally carrying the dispatch that uploaded it.
   *
   * The run is part of the argument rather than a separate flag because a `--run` list is a property
   * of the *file* this tool writes and not of a row: with one list and thirty dispatches, a row's
   * provenance names a file name thirty runs all uploaded, and the reader's actual question — which
   * run bought this number — has no answer. `path@run` puts the answer on the row.
   */
  readonly artifacts: readonly ArtifactArg[];
  /** The dispatches the artifacts came from. More than one, because one file can hold several. */
  readonly runs: readonly string[];
  readonly write?: string;
  readonly cases: boolean;
  /** `first,second` arm names, in the order a reader would read them. */
  readonly pairs: readonly (readonly [string, string])[];
}

/**
 * Split `path@run` into its two halves.
 *
 * The separator is the last `@`, so a path that happens to contain one still names its file; a
 * trailing `@` is refused rather than read as a path with no run, because a caller who wrote the
 * separator meant to name a dispatch and silently dropping it is how a row ends up with no
 * provenance in a file that claims to have one.
 */
function artifactArg(value: string): ArtifactArg {
  const at = value.lastIndexOf('@');
  if (at === -1) return { path: value };
  const run = value.slice(at + 1);
  if (run === '') throw new Error(`--artifact ${value} has an @ with no run id behind it`);
  return { path: value.slice(0, at), run };
}

export function parseBoardArgs(argv: readonly string[]): BoardArgs {
  const artifacts: ArtifactArg[] = [];
  const runs: string[] = [];
  let write: string | undefined;
  let cases = false;
  const pairs: (readonly [string, string])[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (flag === '--cases') {
      cases = true;
      continue;
    }
    if (flag === '--pair') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error('--pair takes two arm names, first,second');
      const [left, right] = value.split(',');
      if (left === undefined || right === undefined || left === '' || right === '') {
        throw new Error('--pair takes two arm names, first,second');
      }
      pairs.push([left, right]);
      index += 1;
      continue;
    }
    if (flag === '--artifact' || flag === '--run' || flag === '--write') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${flag} takes ${flag === '--run' ? 'an id' : 'a path'}`);
      if (flag === '--artifact') artifacts.push(artifactArg(value));
      else if (flag === '--run') runs.push(value);
      else write = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument ${flag}`);
  }
  return { artifacts, runs, ...(write === undefined ? {} : { write }), cases, pairs };
}

/**
 * The board an arm name means, or the sentence that says why it means nothing.
 *
 * Arm names are unique within a suite and not across them: both corpora have an arm called `llm`,
 * so a bare name identifies two boards and a `find` would silently pick the first one — which is how
 * a SPARQL comparison gets answered with Cypher numbers. `suite:arm` disambiguates, and a bare name
 * that appears twice is refused rather than guessed.
 */
export function resolveArm(boards: readonly ArmBoard[], spec: string): ArmBoard | string {
  const separator = spec.indexOf(':');
  const suite = separator === -1 ? undefined : spec.slice(0, separator);
  const arm = separator === -1 ? spec : spec.slice(separator + 1);
  const matching = boards.filter((one) => one.arm === arm && (suite === undefined || one.suite === suite));
  if (matching.length === 1) return matching[0] as ArmBoard;
  if (matching.length === 0) return `--pair names ${spec}, and no artifact in this run carries it`;
  return `--pair ${spec} names ${matching.map((one) => one.suite).join(' and ')}, so it is ambiguous: `
    + `write ${matching.map((one) => `${one.suite}:${one.arm}`).join(' or ')}`;
}

/** Run the reading. Exits non-zero on an artifact it cannot read, and prints why. */
export async function main(argv: readonly string[] = [], log: (line: string) => void = (line) => console.log(line)): Promise<number> {
  const parsed = parseBoardArgs(argv);
  const boards: ArmBoard[] = [];
  for (const path of parsed.artifacts) {
    try {
      boards.push(readArm(path.path, path.run === undefined ? {} : { run: path.run }));
    } catch (error) {
      log(`graph board: ${messageOf(error)}`);
      return 1;
    }
  }
  for (const board of boards) {
    log(formatArm(board));
    if (parsed.cases) for (const line of formatOutcomes(board)) log(line);
  }
  const pairs: PairReading[] = [];
  for (const [first, second] of parsed.pairs) {
    const left = resolveArm(boards, first);
    const right = resolveArm(boards, second);
    if (typeof left === 'string' || typeof right === 'string') {
      log(`graph board: ${typeof left === 'string' ? left : String(right)}`);
      return 1;
    }
    try {
      const reading = pairOf(left, right);
      pairs.push(reading);
      log(formatPair(reading));
    } catch (error) {
      log(`graph board: ${messageOf(error)}`);
      return 1;
    }
  }
  if (parsed.write !== undefined) {
    writeFileSync(parsed.write, `${JSON.stringify(toMetrics(boards, parsed.runs, pairs), null, 2)}\n`);
  }
  return 0;
}

/** The workflow's way in: run only when this module is the entry point. */
export async function cli(argv1: string | undefined, moduleUrl: string, argv: readonly string[] = process.argv.slice(2)): Promise<number | undefined> {
  if (!isEntry(argv1, moduleUrl)) return undefined;
  return main(argv);
}

void cli(process.argv[1], import.meta.url).then(applyExit);
