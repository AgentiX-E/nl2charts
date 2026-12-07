/**
 * The shape census: how far off a chart is, not only whether it is wrong.
 *
 * The channel reading says a question's ingredients match the corpus 40.3% of the time; it does not
 * say *how* the other 59.7% differ, and the two ways a grouping set can be wrong are not the same
 * problem. A chart that groups by one column where the corpus grouped by two is missing a position to
 * put a column in; a chart that groups by one column where the corpus grouped by one *different*
 * column chose the wrong column. The first is a channel that does not exist, the second a decision
 * that went the other way, and a counter that only compares the sets cannot tell them apart — round
 * 301 read 126 missed questions as "the wrong column" when they were "no second column", and designed
 * a rule for the wrong one of those. The census exists so that mistake is not made twice.
 *
 * ## The nearest corpus chart
 *
 * A question can carry several gold charts, and they need not agree. The hit rule is the channel
 * reading's — any of them matching exactly is a hit — and a *miss* is classified by the gold whose
 * grouping set is nearest to ours (smallest symmetric difference; the first one on a tie). The shape
 * therefore says "the corpus's closest chart grouped by two columns where this product grouped by
 * one", which is the sentence a rule can be designed against. Classifying a miss by an arbitrary gold
 * would be a different sentence, and for a question with two golds it would be a coin flip.
 *
 * A boxplot is left out for the reason the channel reading leaves it out: its columns are folded into
 * the five numbers of a box, so its "groupings" are not the same kind of thing as a bar's. Leaving it
 * in would make the count of questions here differ from the count there, and two readings of one
 * corpus that disagree about the denominator are two readings nobody can compare.
 */
import { toChartIR } from '@agentix-e/nl2charts-chart';
import type { Encoding } from '@agentix-e/nl2charts-spec';
import { applyExit, isEntry } from '../entry.js';
import { parseSplitArgs } from './args.js';
import { CHANNELS, ingredientsOf, usagesOn } from './channels.js';
import { accepts, groupsOf, readTable, type GoldChart, type TableGroup } from './corpus.js';

/** One cell of the census: the questions that landed in this shape, and how many of them matched. */
export interface ShapeCell {
  readonly questions: number;
  readonly hit: number;
}

export interface ShapeReading {
  /** The questions read: mark matched, a gold named a channel, no boxplot. */
  readonly questions: number;
  /** Keyed `gold<count>xours<count>` — the grouping-set sizes of the nearest gold and of this product. */
  readonly shapes: Readonly<Record<string, ShapeCell>>;
  /** The same cells keyed by mark, then by shape. */
  readonly marks: Readonly<Record<string, Readonly<Record<string, ShapeCell>>>>;
}

/** How many columns two grouping sets disagree about. Zero means the same set. */
function distance(left: readonly string[], right: readonly string[]): number {
  const mine = new Set(left);
  const theirs = new Set(right);
  let apart = 0;
  for (const item of mine) if (!theirs.has(item)) apart += 1;
  for (const item of theirs) if (!mine.has(item)) apart += 1;
  return apart;
}

/** The grouping set of every gold chart of a question, in the gold's own order. */
function goldGroupings(chart: GoldChart, types: Readonly<Record<string, string>>): readonly string[] {
  return ingredientsOf(
    CHANNELS.flatMap((channel) => chart.channels[channel] ?? []),
    types,
  ).groupings;
}

function add(cell: ShapeCell | undefined, hit: boolean): ShapeCell {
  return { questions: (cell?.questions ?? 0) + 1, hit: (cell?.hit ?? 0) + (hit ? 1 : 0) };
}

/**
 * The census over a split.
 *
 * Total over its input in the same way the channel reading is: a question whose chart throws, whose
 * mark no gold accepts, or whose golds name no channel is not read here and not counted, so this
 * denominator can be checked against that one.
 */
export function shapeReading(cacheDir: string, groups: readonly TableGroup[]): ShapeReading {
  const shapes: Record<string, ShapeCell> = {};
  const marks: Record<string, Record<string, ShapeCell>> = {};
  let questions = 0;
  for (const group of groups) {
    const table = readTable(cacheDir, group.file, group.types);
    for (const question of group.questions) {
      let ir;
      try {
        ir = toChartIR(question.question, table.rows, { columns: table.columns });
      } catch {
        continue;
      }
      const matched = question.goldCharts.filter((chart) => accepts(chart.mark, ir.mark));
      const golds = matched.filter((chart) => chart.mark !== 'boxplot');
      if (golds.length === 0) continue;
      if (!golds.some((chart) => Object.keys(chart.channels).length > 0)) continue;
      questions += 1;
      const ours = ingredientsOf(CHANNELS.flatMap((channel) => usagesOn(ir.encoding as Encoding, channel)), group.types)
        .groupings;
      const candidates = golds.map((chart) => goldGroupings(chart, group.types));
      const nearest = candidates.reduce((best, candidate) =>
        distance(candidate, ours) < distance(best, ours) ? candidate : best,
      );
      const hit = candidates.some((candidate) => distance(candidate, ours) === 0);
      const key = `gold${String(nearest.length)}xours${String(ours.length)}`;
      shapes[key] = add(shapes[key], hit);
      const byMark = marks[ir.mark] ?? {};
      byMark[key] = add(byMark[key], hit);
      marks[ir.mark] = byMark;
    }
  }
  return { questions, shapes, marks };
}

/** A cell as a line, with the total so a reader never has to add two numbers to check one. */
function line(scope: string, shapes: Readonly<Record<string, ShapeCell>>): readonly string[] {
  const cells = Object.keys(shapes)
    .sort()
    .map((key) => [key, shapes[key] as ShapeCell] as const);
  const total = cells.reduce((sum, [, cell]) => sum + cell.questions, 0);
  return cells.map(
    ([key, cell]) =>
      `${scope} · ${key} ${String(cell.questions)}/${String(total)} (${((100 * cell.questions) / total).toFixed(1)}%) ${String(cell.hit)} hit`,
  );
}

export function formatShapeReading(reading: ShapeReading): readonly string[] {
  const out = [`shape · questions ${String(reading.questions)}`];
  out.push(...line('shape · all', reading.shapes));
  for (const mark of Object.keys(reading.marks).sort()) {
    out.push(...line(`shape · ${mark}`, reading.marks[mark] as Record<string, ShapeCell>));
  }
  return out;
}

/** Read a split, print the census. */
export function main(argv: readonly string[]): number {
  const args = parseSplitArgs(argv);
  const reading = shapeReading(args.cacheDir, groupsOf(args.cacheDir, args.split));
  if (reading.questions === 0) {
    console.error('shape: no question had a mark and a channel to compare');
    return 1;
  }
  for (const text of formatShapeReading(reading)) console.log(text);
  return 0;
}

/**
 * The CLI, as a function of whether this module is the one the runtime was asked to run. See
 * `eval/entry.ts` for why the guard is a function rather than a branch at module scope.
 */
export function cli(argv: readonly string[], moduleUrl: string): number | undefined {
  return isEntry(argv[1], moduleUrl) ? main(argv.slice(2)) : undefined;
}

applyExit(cli(process.argv, import.meta.url));
