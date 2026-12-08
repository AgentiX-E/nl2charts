/**
 * The pie's twelve-slice ceiling, read as a receipt rather than as a lever.
 *
 * `maxSlices` is an admission condition: past it this layer stops calling the drawing a pie, and a
 * fifteen-slice pie is the thing the cap exists to prevent. Round 303 priced the one rule that would
 * soften it — letting a *named* category through uncapped — at +12 / −2 dev and +7 / −3 test, and
 * refused it. What that price did not say is how much of it is one cell: the corpus's own golds that
 * draw a pie of thirteen to eighteen slices, which the product answers with a bar because the cap
 * refuses the pie and the bar is what is left.
 *
 * This module reads that cell. For every question whose gold draws an arc it reports the number of
 * slices the corpus drew, the mark this product answered, and — by re-running `toChartIR` with the cap
 * raised to that question's own slice count — whether the ceiling is the only thing standing between
 * the product and the corpus's mark. It then runs the same split twice at two caps and reports the
 * exchange, because "eleven questions" is not a price until the questions the cap was protecting are
 * counted beside it.
 *
 * Nothing here changes a constant. The numbers exist so the constant can be argued with.
 */
import { profileRows, toChartIR } from '@agentix-e/nl2charts-chart';
import { mcnemarExact } from '@agentix-e/nl2charts-openui';
import { applyExit, isEntry } from '../entry.js';
import { parseSplitArgs, type SplitArgs } from './args.js';
import { accepts, groupsOf, readTable, type GoldChart, type TableGroup } from './corpus.js';

/** The shipped ceiling, repeated here so the reading prints the number it judged against. */
export const SHIPPED_CAP = 12;

/**
 * The far end of the band the corpus's readable pies occupy.
 *
 * nvBench 2.0's gold arcs run from two slices to 842, and the ones over the cap cluster at 13–18;
 * 842 slices is not a pie under any ceiling a reader could use, so the default second arm tests the
 * band the product could plausibly draw rather than the extreme. `--lift` moves it either way.
 */
export const DEFAULT_LIFT = 18;

/** One question whose gold draws an arc. */
export interface PieCase {
  readonly id: string;
  /** Slices the corpus drew: the distinct values of the field its `theta` or `color` names. */
  readonly slices: number;
  /** What this product answered at the shipped cap; `refused` when it drew nothing. */
  readonly shipped: string;
  /** What it answered with the cap raised to this question's own slice count. */
  readonly lifted: string;
  /** The shipped answer draws what the corpus drew. */
  readonly shippedHit: boolean;
  /** The lifted answer does. */
  readonly liftedHit: boolean;
}

/** What one split says about the cap. */
export interface PieReading {
  /** Questions with an arc gold whose slice count could be read from the table. */
  readonly questions: number;
  /** Questions with an arc gold whose field the table does not carry; not counted, but reported. */
  readonly unreadable: number;
  /** Slices of the widest arc the corpus drew. */
  readonly widest: number;
  /** Questions the shipped cap refuses: their slice count is over it. */
  readonly capped: number;
  /** What the product answered on the capped questions, counted. */
  readonly cappedMarks: Readonly<Record<string, number>>;
  /** Of the capped questions, the ones a cap as wide as their own slices answers with a pie. */
  readonly cappedLifted: number;
  /** Mark hits over the whole split at the shipped cap. */
  readonly shipped: number;
  /** Mark hits over the whole split at the lifted cap. */
  readonly lifted: number;
  /** Questions the lifted cap answers right and the shipped cap does not. */
  readonly gained: number;
  /** Questions the shipped cap answers right and the lifted one does not. */
  readonly lost: number;
  /** McNemar's exact two-sided p over the discordant pairs. */
  readonly p: number;
  /** The cap the second arm ran at. */
  readonly lift: number;
  readonly cases: readonly PieCase[];
}

/**
 * The field an arc slices, from the gold's own encoding.
 *
 * A pie's `color` carries the category and its `theta` the measure; the corpus writes the measure as
 * `{field, aggregate}`, so an aggregated channel is never the slice count. `color` is read first
 * because that is where the corpus puts the category, and `theta` is read only when it names a bare
 * field — a gold that names neither is not evidence about a slice count, and returns `undefined`
 * rather than a guess.
 */
function arcField(chart: GoldChart): string | undefined {
  const color = chart.channels.color?.[0];
  if (color?.field !== undefined && color.aggregate === undefined) return color.field;
  const theta = chart.channels.theta?.[0];
  if (theta?.field !== undefined && theta.aggregate === undefined) return theta.field;
  return undefined;
}

/** The first arc gold of a question, when it drew one. */
function firstArc(question: { readonly goldCharts: readonly GoldChart[] }): GoldChart | undefined {
  return question.goldCharts.find((chart) => chart.mark === 'arc');
}

/**
 * Read one split at two caps.
 *
 * `options.lift` is the second cap, `DEFAULT_LIFT` unless a caller names another.
 *
 * The table is read once per group and every question is answered at both caps from that one read:
 * the corpus is 134 MB of CSV, and a second pass would be a reading that takes twice as long to say
 * the same thing.
 */
export function pieReading(
  cacheDir: string,
  groups: readonly TableGroup[],
  options: { readonly lift?: number } = {},
): PieReading {
  interface Censused {
    readonly question: TableGroup['questions'][number];
    readonly slices: number;
    readonly shipped: string;
    readonly profiles: ReturnType<typeof profileRows>;
    readonly rows: readonly Readonly<Record<string, unknown>>[];
    readonly columns: readonly string[];
    readonly total: number;
  }
  const censused: Censused[] = [];
  const shippedHits: boolean[] = [];
  const liftedHits: boolean[] = [];
  let unreadable = 0;
  let widest = 0;
  const answered: { question: TableGroup['questions'][number]; rows: readonly Readonly<Record<string, unknown>>[]; columns: readonly string[]; total: number; shipped: string }[] = [];
  for (const group of groups) {
    const table = readTable(cacheDir, group.file, group.types);
    const profiles = profileRows(table.rows, table.columns);
    for (const question of group.questions) {
      const shipped = markOf(question.question, table.rows, table.columns, table.total, undefined);
      answered.push({ question, rows: table.rows, columns: table.columns, total: table.total, shipped });
      const arc = firstArc(question);
      if (arc === undefined) continue;
      // The census is of arc golds; the exchange below is over every question, because a lifted cap
      // can move a question whose gold is a bar just as readily as one whose gold is a pie.
      const field = arcField(arc);
      const found = field === undefined ? undefined : profiles.find((profile) => profile.name === field);
      if (found === undefined) {
        unreadable += 1;
        continue;
      }
      widest = Math.max(widest, found.distinct);
      censused.push({ question, slices: found.distinct, shipped, profiles, rows: table.rows, columns: table.columns, total: table.total });
    }
  }
  const lift = options.lift ?? DEFAULT_LIFT;
  for (const one of answered) {
    shippedHits.push(acceptsAny(one.question.goldMarks, one.shipped));
    liftedHits.push(acceptsAny(one.question.goldMarks, markOf(one.question.question, one.rows, one.columns, one.total, lift)));
  }
  const cappedMarks: Record<string, number> = {};
  let cappedLifted = 0;
  const cases: PieCase[] = censused.map((one) => {
    const lifted = markOf(one.question.question, one.rows, one.columns, one.total, one.slices);
    const shippedHit = acceptsAny(one.question.goldMarks, one.shipped);
    const liftedHit = acceptsAny(one.question.goldMarks, lifted);
    if (one.slices > SHIPPED_CAP) {
      cappedMarks[one.shipped] = (cappedMarks[one.shipped] ?? 0) + 1;
      if (liftedHit) cappedLifted += 1;
    }
    return { id: one.question.id, slices: one.slices, shipped: one.shipped, lifted, shippedHit, liftedHit };
  });
  let gained = 0;
  let lost = 0;
  shippedHits.forEach((hit, index) => {
    if (hit && !liftedHits[index]) lost += 1;
    if (!hit && liftedHits[index]) gained += 1;
  });
  return {
    questions: cases.length,
    unreadable,
    widest,
    capped: cases.filter((one) => one.slices > SHIPPED_CAP).length,
    cappedMarks,
    cappedLifted,
    shipped: shippedHits.filter(Boolean).length,
    lifted: liftedHits.filter(Boolean).length,
    gained,
    lost,
    p: mcnemarExact(gained, lost),
    lift,
    cases,
  };
}

/**
 * A mark as the product answered it, or `refused`.
 *
 * A refusal is a string rather than `undefined` because every caller counts it: the census names the
 * answer, and a count keyed by `undefined` would be a bucket no report can print.
 */
function markOf(
  question: string,
  rows: readonly Readonly<Record<string, unknown>>[],
  columns: readonly string[],
  total: number,
  maxSlices: number | undefined,
): string {
  try {
    return toChartIR(question, rows, {
      columns,
      rows: total,
      ...(maxSlices === undefined ? {} : { maxSlices }),
    }).mark;
  } catch {
    return 'refused';
  }
}

function acceptsAny(golds: readonly string[], mark: string): boolean {
  return golds.some((gold) => accepts(gold, mark));
}

/** The lines a reader needs: the cell, the exchange, and the pair that decides it. */
export function formatPieReading(reading: PieReading): readonly string[] {
  // The pie count on the capped questions is the one number that is not a refusal: it is a pie drawn
  // through a *narrower* column than the gold's, so the mark is right and the content is not. Naming
  // it apart from the refusals keeps "45 over the ceiling, 29 answered" from reading as 29 successes.
  const viaNarrower = reading.cappedMarks.pie ?? 0;
  const refusals = Object.entries(reading.cappedMarks)
    .filter(([mark]) => mark !== 'pie')
    .sort((left, right) => right[1] - left[1])
    .map(([mark, count]) => `${mark} ${String(count)}`)
    .join(', ');
  const details = viaNarrower === 0
    ? refusals || 'none'
    : `pie through a narrower column ${String(viaNarrower)}${refusals === '' ? '' : `, ${refusals}`}`;
  return [
    `pie cap · gold arcs ${String(reading.questions)}${reading.unreadable === 0 ? '' : ` (${String(reading.unreadable)} unreadable)`}`,
    `pie cap · over the ${String(SHIPPED_CAP)}-slice ceiling ${String(reading.capped)}${reading.capped === 0 ? '' : `, slices up to ${String(reading.widest)}`}`,
    `pie cap · on those ${String(reading.capped)}: ${details}, a cap as wide as the gold answers a pie ${String(reading.cappedLifted)} of them`,
    `pie cap · cap ${String(reading.lift)} over the split: ${String(reading.shipped)} -> ${String(reading.lifted)} (+${String(reading.gained)} / -${String(reading.lost)}), McNemar p=${reading.p.toExponential(2)}`,
  ];
}

/** Where to read, in the grammar every presentation reading shares, plus the second cap. */
export interface PieArgs extends SplitArgs {
  readonly lift?: number;
}

/** The reading's own argument parser: the shared one, then `--lift`. */
export function parsePieArgs(argv: readonly string[]): PieArgs {
  const real: string[] = [];
  let lift: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--lift') {
      // A flag with nothing after it is a typo, not a request for `NaN`: the shared parser ignores
      // the same shape, and a reader that threw here would make one missing number an outage.
      const raw = argv[index + 1];
      if (raw === undefined) continue;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 2) throw new Error('--lift takes an integer of at least 2');
      lift = value;
      index += 1;
      continue;
    }
    real.push(flag as string);
  }
  const shared = parseSplitArgs(real);
  return { ...shared, ...(lift === undefined ? {} : { lift }) };
}

/** Read a split, print the reading. */
export function main(argv: readonly string[]): number {
  const args = parsePieArgs(argv);
  const reading = pieReading(args.cacheDir, groupsOf(args.cacheDir, args.split), args.lift === undefined ? {} : { lift: args.lift });
  if (reading.questions === 0) {
    console.error('pie cap: no question had an arc gold whose slice count the table carries');
    return 1;
  }
  for (const line of formatPieReading(reading)) console.log(line);
  return 0;
}

/**
 * The CLI, as a function of whether this module is the one the runtime was asked to run.
 *
 * Named rather than written at module scope for the reason `eval/entry.ts` gives: a branch taken only
 * in a process no test can enter is a branch nothing measures.
 */
export function cli(argv: readonly string[], moduleUrl: string): number | undefined {
  return isEntry(argv[1], moduleUrl) ? main(argv.slice(2)) : undefined;
}

applyExit(cli(process.argv, import.meta.url));
