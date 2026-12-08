/**
 * The axis a bar or a line puts on `x`, priced against the axes the corpus drew.
 *
 * `toChartIR` takes the column the sentence names as the axis when it names exactly one, and the table's
 * first dimension otherwise. Before round 305 it always took the first dimension, and on a table whose
 * first column is a key with one value per row that axis has as many values as the table has rows — a
 * row of equal bars with the question's subject somewhere in a later column. Round 297 measured that
 * 126 of the 265 bar questions on nvBench 2.0's dev split would take a different axis if the rule
 * preferred a column with at most twelve values, and recorded the result as mixed: three sampled
 * questions, two of them better.
 *
 * The candidate this module still prices is that one — `sliceable`, the widest column small enough to
 * read — because it is the alternative the reading was built for and a rejected candidate's number is
 * the evidence for rejecting it. The shipped rule is read from the encoding the product actually
 * wrote, so this file needs no change when the rule does; the label on its second line says only
 * "shipped" for that reason.
 *
 * Movement is not improvement, and a mark reading cannot see an axis. The corpus can: it ships the
 * fields of every gold chart, so "is this the axis the corpus drew" is answered by the gold. This
 * module reads that for the shipped rule and for the candidate on the same questions, and reports what
 * a flip in either direction would cost.
 *
 * **What it does not price.** A chart agrees with the corpus only when every channel agrees; a
 * question whose axis is right can still be missed on its measure. So this is a conditional reading —
 * of the questions whose mark the product already chose correctly — and it is why a flip is judged by
 * what it costs rather than by a difference of two percentages.
 */
import { profileRows, toChartIR, type FieldProfile } from '@agentix-e/nl2charts-chart';
import type { FieldRef } from '@agentix-e/nl2charts-spec';
import { applyExit, isEntry } from '../entry.js';
import { parseSplitArgs, type SplitArgs } from './args.js';
import { groupsOf, readTable, type TableGroup } from './corpus.js';

/** A mark as the corpus spells it, from a mark as this repository spells it. */
const CORPUS_MARK: Readonly<Record<string, string>> = { scatter: 'point', heatmap: 'rect', pie: 'arc' };

/**
 * The free axis the candidate rule would choose.
 *
 * A column with at most twelve values can be read at a glance; a column with as many values as rows
 * cannot. Widest first, then by name, so the choice does not depend on the order a table happens to
 * enumerate in.
 */
export function sliceable(dims: readonly FieldProfile[]): FieldProfile | undefined {
  return dims
    .filter((profile) => profile.distinct <= 12 && profile.distinct >= 2)
    .sort((left, right) => right.distinct - left.distinct || left.name.localeCompare(right.name))[0];
}

/** One question's axis, the two rules' answers, and whether either is a column the corpus drew. */
export interface AxisCase {
  readonly id: string;
  readonly shipped: string;
  readonly candidate: string;
  readonly gold: readonly string[];
  /** The candidate takes a column the corpus drew where the shipped axis did not. */
  readonly better: boolean;
  /** The candidate leaves a column the corpus drew for one it did not. */
  readonly worse: boolean;
}

/** What the two rules read on one split. */
export interface AxisReading {
  /** Questions whose mark matched a gold, and whose axis both rules could name. */
  readonly questions: number;
  /** Questions whose shipped axis is one a gold of that mark drew. */
  readonly shipped: number;
  /** Questions whose candidate axis is one a gold of that mark drew. */
  readonly candidate: number;
  /** The questions where the two rules disagree; the paired population. */
  readonly flips: readonly AxisCase[];
}

/** The columns a chart can put on an axis at all: a name, a group, never a measurement. */
function dimsOf(profiles: readonly FieldProfile[]): FieldProfile[] {
  return profiles.filter((profile) => profile.type === 'nominal' || profile.type === 'ordinal');
}

/**
 * Read both rules on the same questions.
 *
 * Only questions the product already marks correctly are counted: an axis reading taken over a chart
 * with the wrong mark is a comparison between a bar and a boxplot, and no axis makes it right.
 */
export function axisReading(cacheDir: string, groups: readonly TableGroup[]): AxisReading {
  const flips: AxisCase[] = [];
  let questions = 0;
  let shipped = 0;
  let candidate = 0;
  for (const group of groups) {
    const table = readTable(cacheDir, group.file, group.types);
    const profiles = profileRows(table.rows, table.columns);
    const dims = dimsOf(profiles);
    // The product's own first dimension, which is a temporal column as readily as a nominal one: a bar
    // of years is a bar. The candidate below speaks a narrower vocabulary, and a table it cannot speak
    // about keeps the shipped axis rather than dropping out of the population — a question the product
    // answered is a question this reading has an opinion about, even when the candidate has none.
    const first = profiles.find((profile) => profile.type !== 'quantitative' && profile.distinct > 0);
    // A table with nothing but measurements has no axis for either rule to choose: every question on
    // it is a scatter, and a scatter is not a question about an axis.
    if (first === undefined) continue;
    const widest = sliceable(dims);
    const candidateAxis = widest?.name ?? first.name;
    for (const question of group.questions) {
      let ir;
      try {
        ir = toChartIR(question.question, table.rows, { columns: table.columns });
      } catch {
        continue;
      }
      const mark = CORPUS_MARK[ir.mark] ?? ir.mark;
      if (mark !== 'bar' && mark !== 'line') continue;
      const axes = question.goldAxes.get(mark);
      if (axes === undefined || axes.length === 0) continue;
      const ourAxis = (ir.encoding.x as FieldRef).field;
      questions += 1;
      const shippedOk = axes.includes(ourAxis);
      const candidateOk = axes.includes(candidateAxis);
      if (shippedOk) shipped += 1;
      if (candidateOk) candidate += 1;
      if (candidateAxis !== ourAxis) {
        flips.push({
          id: question.id,
          shipped: ourAxis,
          candidate: candidateAxis,
          gold: axes,
          better: candidateOk && !shippedOk,
          worse: shippedOk && !candidateOk,
        });
      }
    }
  }
  return { questions, shipped, candidate, flips };
}

/** The lines a reader needs: two rules, one paired population, and the exchange it makes. */
export function formatAxisReading(reading: AxisReading): readonly string[] {
  const share = (count: number): string => `${String(count)}/${String(reading.questions)} (${((100 * count) / reading.questions).toFixed(1)}%)`;
  const better = reading.flips.filter((flip) => flip.better).length;
  const worse = reading.flips.filter((flip) => flip.worse).length;
  return [
    `axis · questions ${String(reading.questions)}`,
    `axis · shipped ${share(reading.shipped)}`,
    `axis · candidate sliceable ${share(reading.candidate)}`,
    `axis · flips ${String(reading.flips.length)} (+${String(better)} / -${String(worse)})`,
  ];
}

/** Where to read, in the grammar every presentation reading shares. */
export type AxisArgs = SplitArgs;

/** Read a split, print the reading. */
export function main(argv: readonly string[]): number {
  const args = parseSplitArgs(argv);
  const reading = axisReading(args.cacheDir, groupsOf(args.cacheDir, args.split));
  if (reading.questions === 0) {
    console.error('axis: no question had a mark and an axis to compare');
    return 1;
  }
  for (const line of formatAxisReading(reading)) console.log(line);
  return 0;
}

/**
 * The CLI, as a function of whether this module is the one the runtime was asked to run.
 *
 * The condition is named rather than written at module scope for the reason `eval/entry.ts` gives: a
 * branch taken only in a process no test can enter is a branch nothing measures.
 */
export function cli(argv: readonly string[], moduleUrl: string): number | undefined {
  return isEntry(argv[1], moduleUrl) ? main(argv.slice(2)) : undefined;
}

applyExit(cli(process.argv, import.meta.url));
