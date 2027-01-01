/**
 * The presentation layer's first reading against somebody else's benchmark.
 *
 * ## What is measured
 *
 * nvBench 2.0 asks for charts over a named table. The gold answer is two to five charts, each with a
 * mark and its encodings, and this reading takes the one part of that answer the presentation layer
 * decides: **the mark**. A question is a hit when the mark the product chooses is the mark one of its
 * gold charts uses.
 *
 * This is a component metric and is labelled as one. It is not comparable with the corpus's F1@3, which
 * scores fields, channels, aggregates and filters as well; a system can pick the right mark and still
 * score zero F1, and this repository's own F1@3 for the same split is a separate reading in
 * `eval/nvbench2`. What a mark-only number can do is answer the one question the adapter exists to
 * answer — whether the server's decision beats the model's — without paying for a model.
 *
 * ## The three arms, and what each one is the ablation of
 *
 * | arm | how the decision is made | what it isolates |
 * | --- | --- | --- |
 * | `adapter` | `compileChart(question, rows)` | the shipped path |
 * | `noRows` | `recommendChart(question, profiles)` | the adapter before round 296, when it passed no row count |
 * | `blind` | `recommendChart('', profiles, { rows })` | the decision without the question's words |
 *
 * `noRows` is the same call the adapter made, so the difference between the first two arms is one
 * argument and nothing else. `blind` differs by the question, so the difference between it and
 * `adapter` is what the cues are worth.
 *
 * ## Why the adapter is called as well as the recommender
 *
 * The reading's subject is `compileChart`, and `recommendChart` is the function it calls. Measuring
 * only the recommender would leave the adapter's own wiring untested; measuring only the adapter would
 * give no shortlist. So both run on every case, and the run **fails** when their first choices differ
 * — that disagreement is the seam this repository keeps having to look for, and a reading produced
 * across it would be a reading of two different decisions.
 *
 * ## Cost
 *
 * Zero. No model is asked anything: the decision is a pure function of the table and the sentence, and
 * the token count is recorded as zero rather than estimated, with the tariff printed beside it so the
 * claim "this step is free" is arithmetic on a price list rather than an assertion.
 */
import { defaultLlmModel } from '../providers.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { profileRows, recommendChart } from '@agentix-e/nl2charts-chart';
import type { ChartChoice } from '@agentix-e/nl2charts-chart';
import { compileChart, costOf, mcnemarExact } from '@agentix-e/nl2charts-openui';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { applyExit, isEntry } from '../entry.js';
import { PRICES } from '../price.js';
import type { ModelPrice } from '../price.js';
import { DEFAULT_CAP, accepts, goldCensus, groupsOf, readTable } from './corpus.js';

export const ARMS = ['adapter', 'noRows', 'blind'] as const;
export type ArmName = (typeof ARMS)[number];

/** One arm's tally over the split. */
export interface ArmReading {
  /** Questions where the arm named a mark. */
  readonly answered: number;
  /** Questions where it named none, which is a refusal and not a miss. */
  readonly refused: number;
  /** Questions whose chosen mark draws what a gold chart draws. */
  readonly hit: number;
  /** Questions with a gold mark inside the arm's three best, whatever it chose first. */
  readonly shortlist: number;
  /** The marks it chose, counted, so a delta can name the mark that moved. */
  readonly marks: Readonly<Record<string, number>>;
}

/** A paired comparison between two arms over the same questions. */
export interface PairReading {
  readonly a: ArmName;
  readonly b: ArmName;
  /** Questions `a` answered right and `b` did not. */
  readonly onlyA: number;
  readonly onlyB: number;
  /** McNemar's exact two-sided p over the discordant pairs. */
  readonly p: number;
}

export interface PresentReading {
  readonly kind: 'present-nvbench2';
  readonly source: string;
  readonly split: string;
  readonly cap: number;
  readonly questions: number;
  /** Questions whose table was longer than the cap, so the profile is of its first rows. */
  readonly truncated: number;
  readonly goldMarks: Readonly<Record<string, number>>;
  readonly arms: Readonly<Record<ArmName, ArmReading>>;
  readonly pairs: readonly PairReading[];
  /** Why an arm refused, counted, because "refused 60" without a reason is not actionable. */
  readonly refusals: Readonly<Record<string, number>>;
  /** The adapter and the recommender must agree on every case; the count is the check. */
  readonly agreement: { readonly cases: number; readonly mismatches: number };
  /** Every case, so a delta can be read instead of re-run. */
  readonly cases: readonly CaseRecord[];
  readonly cost: { readonly calls: number; readonly inputTokens: number; readonly outputTokens: number; readonly yuan: number; readonly tariff: { readonly input: number; readonly output: number } };
}

export interface PresentOptions {
  readonly cacheDir: string;
  readonly split: string;
  readonly limit?: number;
  readonly cap?: number;
}

/** One question as it was answered, kept so a claim about a delta can be checked without a rerun. */
export interface CaseRecord {
  readonly id: string;
  readonly gold: readonly string[];
  readonly chosen: Readonly<Record<ArmName, string | undefined>>;
  readonly hit: Readonly<Record<ArmName, boolean>>;
  /** The refusal code, when the adapter named no mark. */
  readonly refusal?: string;
}

/** What one question produced, before any of it is counted. */
interface CaseResult {
  readonly id: string;
  readonly gold: readonly string[];
  readonly marks: Readonly<Record<ArmName, string | undefined>>;
  readonly shortlists: Readonly<Record<ArmName, readonly string[]>>;
  readonly refusal: string | undefined;
  readonly agrees: boolean;
}

const EMPTY: Readonly<Record<ArmName, ArmReading>> = {
  adapter: { answered: 0, refused: 0, hit: 0, shortlist: 0, marks: {} },
  noRows: { answered: 0, refused: 0, hit: 0, shortlist: 0, marks: {} },
  blind: { answered: 0, refused: 0, hit: 0, shortlist: 0, marks: {} },
};

function freshArms(): Record<ArmName, ArmReading> {
  return { adapter: EMPTY.adapter, noRows: EMPTY.noRows, blind: EMPTY.blind };
}

function topOf(choice: ChartChoice): string | undefined {
  return choice.recommendations[0]?.mark;
}

function shortlistOf(choice: ChartChoice): readonly string[] {
  return choice.recommendations.slice(0, 3).map((recommendation) => recommendation.mark);
}

/** The refusal code of a thrown adapter, named rather than swallowed. */
export function refusalOf(error: unknown): string {
  if (isNl2ChartsError(error)) return error.code;
  return error instanceof Error ? error.message : String(error);
}

/**
 * What the adapter did with a table: a mark, or the reason it named none.
 *
 * A refusal is an answer in this reading rather than a crash — a table no mark can draw is a fact about
 * the table, and counting it as an error would hide the count. The two branches are exclusive by
 * construction: `compileChart` returns or throws.
 */
function compiledOf(
  question: string,
  rows: readonly Readonly<Record<string, unknown>>[],
  columns: readonly string[],
): { readonly mark?: string; readonly code?: string } {
  try {
    return { mark: compileChart({ question, rows, columns }).mark };
  } catch (error) {
    return { code: refusalOf(error) };
  }
}

/**
 * One question, all three arms.
 *
 * The adapter is wrapped because a refusal is an answer in this reading rather than an error: a table
 * no mark can draw is a fact about the table, and counting it as a crash would hide the count.
 */
export function judgeCase(question: string, rows: readonly Readonly<Record<string, unknown>>[], columns: readonly string[], total: number): Omit<CaseResult, 'id' | 'gold'> {
  const profiles = profileRows(rows, columns);
  const adapterChoice = recommendChart(question, profiles, { rows: total });
  const noRowsChoice = recommendChart(question, profiles);
  const blindChoice = recommendChart('', profiles, { rows: total });
  const compiled = compiledOf(question, rows, columns);
  const chosen = topOf(adapterChoice);
  return {
    marks: { adapter: chosen, noRows: topOf(noRowsChoice), blind: topOf(blindChoice) },
    shortlists: { adapter: shortlistOf(adapterChoice), noRows: shortlistOf(noRowsChoice), blind: shortlistOf(blindChoice) },
    // A code is recorded only where no mark was named, which is where the adapter refused. An adapter
    // that throws while the recommender names a mark is a disagreement, and `agrees` says so.
    refusal: chosen === undefined ? compiled.code : undefined,
    agrees: compiled.mark === chosen,
  };
}

/** Rank an arm's answers, given the gold marks of each question. */
function tally(cases: readonly CaseResult[], arm: ArmName): { hits: boolean[]; reading: ArmReading } {
  const hits: boolean[] = [];
  const marks: Record<string, number> = {};
  let answered = 0;
  let shortlist = 0;
  for (const one of cases) {
    const mark = one.marks[arm];
    const hit = one.gold.some((gold) => accepts(gold, mark));
    hits.push(hit);
    if (mark !== undefined) {
      answered += 1;
      marks[mark] = (marks[mark] ?? 0) + 1;
    }
    if (one.shortlists[arm].some((candidate) => one.gold.some((gold) => accepts(gold, candidate)))) {
      shortlist += 1;
    }
  }
  return {
    hits,
    reading: { answered, refused: cases.length - answered, hit: hits.filter(Boolean).length, shortlist, marks },
  };
}

/** The paired reading of two arms over the same cases. */
function pairOf(a: ArmName, b: ArmName, left: readonly boolean[], right: readonly boolean[]): PairReading {
  let onlyA = 0;
  let onlyB = 0;
  left.forEach((hit, index) => {
    // `Boolean` rather than `right[index] === true`: the two arrays are built from the same cases, and
    // an index comparison that can be `undefined` is a branch about the harness rather than the data.
    const other = Boolean(right[index]);
    if (hit && !other) onlyA += 1;
    if (!hit && other) onlyB += 1;
  });
  return { a, b, onlyA, onlyB, p: mcnemarExact(onlyA, onlyB) };
}

/** Run the whole split. */
export function runPresent(options: PresentOptions): PresentReading {
  const cap = options.cap ?? DEFAULT_CAP;
  const groups = groupsOf(options.cacheDir, options.split, options.limit);
  const arms = freshArms();
  const cases: CaseResult[] = [];
  const refusals: Record<string, number> = {};
  let truncated = 0;
  for (const group of groups) {
    const table = readTable(options.cacheDir, group.file, group.types, cap);
    if (table.truncated) truncated += group.questions.length;
    for (const question of group.questions) {
      const judged = judgeCase(question.question, table.rows, table.columns, table.total);
      if (judged.refusal !== undefined) refusals[judged.refusal] = (refusals[judged.refusal] ?? 0) + 1;
      cases.push({ id: question.id, gold: question.goldMarks, ...judged });
    }
  }
  const hits: Record<ArmName, boolean[]> = { adapter: [], noRows: [], blind: [] };
  for (const arm of ARMS) {
    const tallied = tally(cases, arm);
    arms[arm] = tallied.reading;
    hits[arm] = tallied.hits;
  }
  const tariff = tariffOf(PRICES, defaultLlmModel());
  return {
    kind: 'present-nvbench2',
    source: 'HKUSTDial/nvBench-2.0: dev/test questions, gold charts and database_csv',
    split: options.split,
    cap,
    questions: cases.length,
    truncated,
    goldMarks: goldCensus(groups),
    arms,
    pairs: [pairOf('adapter', 'noRows', hits.adapter, hits.noRows), pairOf('adapter', 'blind', hits.adapter, hits.blind)],
    refusals,
    agreement: { cases: cases.length, mismatches: cases.filter((one) => !one.agrees).length },
    cases: cases.map((one) => ({
      id: one.id,
      gold: one.gold,
      chosen: one.marks,
      hit: {
        adapter: one.gold.some((gold) => accepts(gold, one.marks.adapter)),
        noRows: one.gold.some((gold) => accepts(gold, one.marks.noRows)),
        blind: one.gold.some((gold) => accepts(gold, one.marks.blind)),
      },
      ...(one.refusal === undefined ? {} : { refusal: one.refusal }),
    })),
    cost: {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      yuan: costOf({ inputTokens: 0, outputTokens: 0, calls: 0 }, { inputPerMTok: tariff.input, outputPerMTok: tariff.output }),
      tariff,
    },
  };
}

/** A share, printed to one decimal and never as `NaN`. */
export function share(part: number, whole: number): string {
  return whole === 0 ? '—' : `${((part / whole) * 100).toFixed(1)}%`;
}

/**
 * The price list's row for a model, as the two numbers `costOf` wants.
 *
 * A model the list does not price yields zero rather than `undefined`, because the number it feeds is
 * the tariff the reading *would* be billed at and the reading bought nothing: zero tokens cost zero at
 * any price. Reporting `NaN` for an unpriced model would be the arithmetic equivalent of a guess.
 */
export function tariffOf(
  prices: Readonly<Record<string, ModelPrice>>,
  model: string,
): { readonly input: number; readonly output: number } {
  const price = prices[model];
  return { input: price?.input ?? 0, output: price?.output ?? 0 };
}

/**
 * Refuse to publish a reading the adapter and the recommender disagree about.
 *
 * The two are one decision reached twice, so a disagreement means the number describes neither: part
 * of the split answered by the adapter, part by the function beside it. It is a throw rather than a
 * flag on purpose — a flag is a value a caller can ignore, and the caller here is a workflow that
 * uploads an artifact.
 */
export function assertAgreement(reading: PresentReading): void {
  if (reading.agreement.mismatches > 0) {
    throw new Error(
      `the adapter and the recommender disagree on ${String(reading.agreement.mismatches)} of ${String(reading.agreement.cases)} cases`,
    );
  }
}

/** The reading, as lines a log can keep. */
export function formatReading(reading: PresentReading): string[] {
  const lines = [
    `${reading.split}: ${String(reading.questions)} questions over ${String(Object.keys(reading.goldMarks).length)} gold marks, cap ${String(reading.cap)} rows (${String(reading.truncated)} truncated)`,
    'arm      hit            shortlist      refused   marks',
  ];
  for (const arm of ARMS) {
    const one = reading.arms[arm];
    const marks = Object.entries(one.marks)
      .sort((left, right) => right[1] - left[1])
      .map(([mark, count]) => `${mark}:${String(count)}`)
      .join(' ');
    lines.push(
      `${arm.padEnd(8)} ${String(one.hit).padStart(3)}/${String(reading.questions)} ${share(one.hit, reading.questions).padStart(6)}   ${String(one.shortlist).padStart(3)} ${share(one.shortlist, reading.questions).padStart(6)}   ${String(one.refused).padStart(4)}     ${marks}`,
    );
  }
  for (const pair of reading.pairs) {
    lines.push(`${pair.a} vs ${pair.b}: +${String(pair.onlyA)} / -${String(pair.onlyB)}, McNemar p=${pair.p.toExponential(2)}`);
  }
  lines.push(
    `refusals: ${Object.entries(reading.refusals)
      .map(([reason, count]) => `${reason}×${String(count)}`)
      .join(', ') || 'none'}`,
  );
  lines.push(`adapter/recommender agreement: ${String(reading.agreement.cases - reading.agreement.mismatches)}/${String(reading.agreement.cases)}`);
  lines.push(`cost: ${String(reading.cost.calls)} calls, ${String(reading.cost.inputTokens)} input + ${String(reading.cost.outputTokens)} output tokens, ${reading.cost.yuan.toFixed(4)} CNY`);
  return lines;
}

export interface PresentArgs {
  readonly split: string;
  readonly limit?: number;
  readonly cap: number;
  readonly out?: string;
  readonly cacheDir: string;
}

export function parsePresentArgs(argv: readonly string[]): PresentArgs {
  const parsed: { split: string; limit?: number; cap: number; out?: string; cacheDir: string } = {
    split: 'dev',
    cap: DEFAULT_CAP,
    cacheDir: 'eval/.cache/nvbench2',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--split') {
      if (value !== 'dev' && value !== 'test') throw new Error('--split takes dev or test');
      parsed.split = value;
      index += 1;
    } else if (flag === '--limit') {
      const limit = Number(value);
      if (!Number.isInteger(limit) || limit <= 0) throw new Error('--limit takes a positive integer');
      parsed.limit = limit;
      index += 1;
    } else if (flag === '--cap') {
      const cap = Number(value);
      if (!Number.isInteger(cap) || cap <= 0) throw new Error('--cap takes a positive integer');
      parsed.cap = cap;
      index += 1;
    } else if (flag === '--out') {
      if (value === undefined) throw new Error('--out needs a path');
      parsed.out = value;
      index += 1;
    } else if (flag === '--cache') {
      if (value === undefined) throw new Error('--cache needs a directory');
      parsed.cacheDir = value;
      index += 1;
    } else {
      throw new Error(`unknown argument ${String(flag)}`);
    }
  }
  return parsed;
}

/** The tool: read, measure, write, print. */
export function main(argv: readonly string[]): number {
  const args = parsePresentArgs(argv);
  const reading = runPresent({ cacheDir: args.cacheDir, split: args.split, cap: args.cap, ...(args.limit === undefined ? {} : { limit: args.limit }) });
  for (const line of formatReading(reading)) console.log(line);
  assertAgreement(reading);
  if (args.out !== undefined) {
    const out = resolve(args.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(reading, null, 2)}\n`);
    console.log(`wrote ${out}`);
  }
  return 0;
}

/**
 * The CLI, as a function of whether this module is the one the runtime was asked to run.
 *
 * The condition is named rather than written at module scope for the reason `eval/entry.ts` gives: a
 * branch taken only in a process no test can enter is a branch nothing measures. Here both answers are
 * a call a test can make.
 */
export function cli(argv: readonly string[], moduleUrl: string): number | undefined {
  return isEntry(argv[1], moduleUrl) ? main(argv.slice(2)) : undefined;
}

applyExit(cli(process.argv, import.meta.url));
