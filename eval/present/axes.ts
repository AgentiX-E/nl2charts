/**
 * The axis a bar or a line puts on `x`, priced against the axes the corpus drew.
 *
 * `toChartIR` takes the first dimension of the result set as the axis. On a table whose first column
 * is a key with one value per row that axis has as many values as the table has rows, and the reading
 * is a row of equal bars with the question's subject somewhere in a later column. Round 297 measured
 * that 126 of the 265 bar questions on nvBench 2.0's dev split would take a different axis if the rule
 * preferred a column with at most twelve values, and recorded the result as mixed: three sampled
 * questions, two of them better.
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
import { isEntry } from '../entry.js';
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
    // A table with no category has no axis for either rule to choose: every question on it is a
    // scatter or a refusal, and neither is a question about an axis. Skipping the group is the same
    // reading as skipping a question, and it is what makes the first dimension a certainty below.
    if (dims.length === 0) continue;
    const first = dims[0] as FieldProfile;
    const widest = sliceable(dims);
    const candidateAxis = widest === undefined || widest.name === first.name ? first.name : widest.name;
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
    `axis · shipped dims[0] ${share(reading.shipped)}`,
    `axis · candidate sliceable ${share(reading.candidate)}`,
    `axis · flips ${String(reading.flips.length)} (+${String(better)} / -${String(worse)})`,
  ];
}

/** Where to read. Two flags, and a default for each that a workflow relies on. */
export interface AxisArgs {
  readonly split: string;
  readonly cacheDir: string;
}

/** Parse `--split` and `--cache`; a flag with no value after it falls back to the default. */
export function parseAxisArgs(argv: readonly string[]): AxisArgs {
  const read = (name: string, fallback: string): string => {
    const index = argv.indexOf(name);
    const value = index === -1 ? undefined : argv[index + 1];
    return value ?? fallback;
  };
  return { split: read('--split', 'dev'), cacheDir: read('--cache', 'eval/.cache/nvbench2') };
}

/** Read a split, print the reading. */
export function main(argv: readonly string[]): number {
  const args = parseAxisArgs(argv);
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

const exitCode = cli(process.argv, import.meta.url);
if (exitCode !== undefined) process.exitCode = exitCode;
