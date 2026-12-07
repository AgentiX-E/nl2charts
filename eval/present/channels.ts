/**
 * What a chart is built from, and which channel holds which part of it.
 *
 * The mark reading says which drawing, the axis reading says which column runs along the bottom, and
 * neither says whether the fourth decision — the one that puts the measure on the value channel, the
 * second category on colour, the size on a pie's angle — agrees with the corpus. That is the largest
 * remaining part of the gap: on nvBench 2.0's dev split the mark matches 86.3% of the time and the
 * finished chart is right far less often than that, and a reading that stops at the axis leaves the
 * difference unattributed.
 *
 * ## Two charts, one drawing
 *
 * The corpus follows Vega-Lite. A pie's slice size is `theta` and its category is `color`; a scatter's
 * third variable is `size`. This product puts a pie's category on `theta` and its size on `y`, and has
 * no size channel at all. A reading that compared channel *names* across those two conventions would
 * score every pie wrong twice, on two channels that are not wrong, and send the next round after a
 * bug that is a spelling. So the reading is taken twice, in the two ways that are each valid:
 *
 *   - **ingredients** — which columns the chart groups by, and which values (with their folds) it
 *     plots — compared on every question whose mark matched. This is convention-free: a pie of counts
 *     by publisher is the same ingredients whichever channel carries the count.
 *   - **channel names** — `x`, `y`, `color`, `theta` compared by name — taken only on the cartesian
 *     marks, where both sides mean the same thing by a name.
 *
 * ## A count is anonymous
 *
 * The corpus writes all 1,477 of its counts without a field (`{"aggregate": "count"}`), because a
 * count is a fact about rows and not about the column it was written beside; this product names its
 * own measure column. Both are the same drawing, so a count reads as the token `count` on either
 * side. A fold is otherwise part of a value's identity: `amount@mean` and `amount@` are two readings
 * of one column, and a chart that folded is not the chart that did not — which is why `values` is
 * reported beside `columns`, the same comparison with the folds dropped. The difference between the
 * two lines is what the fold costs, and it is not a number any share can tell apart on its own.
 */
import { toChartIR } from '@agentix-e/nl2charts-chart';
import type { Encoding, FieldRef } from '@agentix-e/nl2charts-spec';
import { applyExit, isEntry } from '../entry.js';
import { parseSplitArgs } from './args.js';
import { accepts, groupsOf, readTable, type GoldChart, type TableGroup } from './corpus.js';

/** The channels a chart can carry a field on. */
export type Channel = 'x' | 'y' | 'color' | 'theta' | 'series';

/**
 * Every channel, once, in reading order. Used to collect a chart's ingredients.
 *
 * `series` is here and not in `BY_NAME`, and the asymmetry is the whole point of the two readings.
 * This product's second grouping on a bar or a line is the `series` channel — the one the compiler
 * splits into one ECharts series per group, and the one the wide-table path already used — while
 * Vega-Lite, which the corpus follows, spells the same thing `color`. A set of column names cannot
 * tell those two spellings apart, so the ingredients reading compares them as the same fact; a
 * name-by-name reading cannot, so it does not try. Leaving `series` out entirely was the alternative
 * and it would have made this instrument blind to the product's own grouping.
 */
export const CHANNELS: readonly Channel[] = ['x', 'y', 'color', 'theta', 'series'];

/** The channels whose names mean the same thing in both conventions. */
export type ByNameChannel = 'x' | 'y' | 'color';

/**
 * The channels read by name, and why `theta` is not one of them.
 *
 * `theta` is the pie's channel. The corpus puts the slice size there and the category on `color`;
 * this product puts the category there and the size on `y`. A name-by-name reading of a pie is
 * therefore a reading of two conventions, and a channel that *cannot* be hit is not a measurement —
 * it is a line that would sit at zero for reasons that have nothing to do with the product. The pie
 * is in the ingredients reading, where its two spellings agree.
 */
export const BY_NAME: readonly ByNameChannel[] = ['x', 'y', 'color'];

/** The marks whose channel names mean the same thing in both conventions. */
const CARTESIAN = new Set(['bar', 'line', 'rect']);

/** One field on one channel: a column, the fold applied to it, and the type the product knows it by. */
export interface Usage {
  readonly field?: string;
  readonly aggregate?: string;
  readonly type?: string;
}

/** The columns a chart groups by, and the values it plots, both sorted and de-duplicated. */
export interface Ingredients {
  readonly groupings: readonly string[];
  readonly values: readonly string[];
}

/**
 * One usage as a token, and whether it is a grouping or a value.
 *
 * The count is anonymous before anything else is read: `field` is what this product happens to call
 * its counted measure, and carrying that name into a comparison against a corpus that never writes it
 * would be a reading of a spelling.
 */
function tokenOf(usage: Usage, types: Readonly<Record<string, string>>): { kind: 'grouping' | 'value'; token: string } {
  const field = usage.field ?? '';
  if (usage.aggregate === 'count') return { kind: 'value', token: 'count' };
  if (usage.aggregate !== undefined) return { kind: 'value', token: `${field}@${usage.aggregate}` };
  // A field's own type is what the product knows; the corpus's type map is what the corpus published
  // for the same column. A column that is quantitative is a value whether or not it was folded.
  const type = usage.type ?? types[field];
  return type === 'quantitative' ? { kind: 'value', token: `${field}@` } : { kind: 'grouping', token: field };
}

/**
 * The ingredients of a set of usages.
 *
 * Total over its input: a usage with no field and no aggregate contributes the empty grouping, which
 * is what a malformed gold is worth in a reading of 750 questions.
 */
export function ingredientsOf(
  usages: readonly Usage[],
  types: Readonly<Record<string, string>> = {},
): Ingredients {
  const groupings = new Set<string>();
  const values = new Set<string>();
  for (const usage of usages) {
    const { kind, token } = tokenOf(usage, types);
    (kind === 'grouping' ? groupings : values).add(token);
  }
  return { groupings: [...groupings].sort(), values: [...values].sort() };
}

/** A value's column, with its fold dropped: what a count contributes is nothing. */
function columnOf(token: string): string | undefined {
  if (token === 'count') return undefined;
  return token.slice(0, token.indexOf('@'));
}

/** The value columns of an ingredients list, sorted, with the anonymous count contributing none. */
function columnsOf(ingredients: Ingredients): readonly string[] {
  return ingredients.values
    .map(columnOf)
    .filter((column): column is string => column !== undefined && column !== '')
    .sort();
}

/** Whether two ingredients lists name the same chart. */
function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/**
 * The usages a product encoding puts on one channel, with a list flattened to its fields.
 *
 * Exported because the shape census (`./shapes.ts`) has to read a chart exactly the way this reading
 * does, and a second copy of "which channels carry what" is a second answer to a question the two
 * readings have to agree on.
 */
export function usagesOn(encoding: Encoding, channel: Channel): Usage[] {
  const value = encoding[channel] as FieldRef | FieldRef[] | undefined;
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map((ref) => ({
    field: ref.field,
    ...(ref.aggregate === undefined ? {} : { aggregate: ref.aggregate }),
    type: ref.type,
  }));
}

/** The gold usages of one channel, in the same shape. */
function goldOn(chart: GoldChart, channel: Channel): Usage[] {
  return (chart.channels[channel] ?? []).map((usage) => usage);
}

/** One channel's hit rate over the questions whose gold named it. */
export interface Asked {
  readonly asked: number;
  readonly hit: number;
}

/** What one split reads on the channels of its charts. */
export interface ChannelReading {
  /** Questions whose mark matched a gold, and whose golds name at least one channel. */
  readonly questions: number;
  /** Questions whose matched gold is a cartesian mark, where a channel name means one thing. */
  readonly comparable: number;
  /**
   * Questions left out because every gold of theirs is a boxplot.
   *
   * A boxplot is the one mark whose ingredients are nested differently on the two sides: the corpus
   * names the observations and lets the renderer derive the five numbers, this product names the five
   * numbers. The drawing agrees — `derived` boxes are computed from the same column — but a set of
   * column names cannot say so, and counting 84 agreeing charts as 84 misses is how a reading sends a
   * round after a bug that is a vocabulary.
   */
  readonly boxplots: number;
  /** Questions whose ingredients are some gold's ingredients exactly. */
  readonly ingredients: number;
  /** Questions whose grouping set is some gold's grouping set. */
  readonly groupings: number;
  /** Questions whose value columns, with folds dropped, are some gold's. */
  readonly columns: number;
  /** Questions whose values, folds included, are some gold's. */
  readonly values: number;
  /** Per channel, over the comparable questions whose gold named that channel. */
  readonly byName: Readonly<Record<ByNameChannel, Asked>>;
}

/**
 * Read the channels on one split.
 *
 * Only questions the product already marks correctly are counted, for the axis reading's reason: a bar
 * compared with a pie's channels is a comparison between two drawings, and no channel makes it right.
 */
export function channelReading(cacheDir: string, groups: readonly TableGroup[]): ChannelReading {
  const byName: Record<ByNameChannel, { asked: number; hit: number }> = {
    x: { asked: 0, hit: 0 },
    y: { asked: 0, hit: 0 },
    color: { asked: 0, hit: 0 },
  };
  let questions = 0;
  let comparable = 0;
  let boxplots = 0;
  let ingredients = 0;
  let groupings = 0;
  let columns = 0;
  let values = 0;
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
      // A question whose every gold is a boxplot is not read here; see `boxplots`. It is counted
      // rather than dropped so the denominator of every other line is a number the reader can check.
      if (golds.length === 0) {
        if (matched.length > 0) boxplots += 1;
        continue;
      }
      // A gold that names no channel is a mark and nothing else: it says the drawing and not what is
      // in it, and it is left out rather than counted as an empty chart to be matched.
      if (!golds.some((chart) => Object.keys(chart.channels).length > 0)) continue;
      questions += 1;
      const ours = ingredientsOf(
        CHANNELS.flatMap((channel) => usagesOn(ir.encoding, channel)),
        group.types,
      );
      const goldIngredients = golds.map((chart) =>
        ingredientsOf(
          CHANNELS.flatMap((channel) => goldOn(chart, channel)),
          group.types,
        ),
      );
      if (goldIngredients.some((gold) => sameList(gold.groupings, ours.groupings) && sameList(gold.values, ours.values))) {
        ingredients += 1;
      }
      if (goldIngredients.some((gold) => sameList(gold.groupings, ours.groupings))) groupings += 1;
      const oursColumns = columnsOf(ours);
      if (goldIngredients.some((gold) => sameList(columnsOf(gold), oursColumns))) columns += 1;
      if (goldIngredients.some((gold) => sameList(gold.values, ours.values))) values += 1;
      const cartesian = golds.filter((chart) => CARTESIAN.has(chart.mark));
      if (cartesian.length === 0) continue;
      comparable += 1;
      for (const channel of BY_NAME) {
        const asked = cartesian.filter((chart) => goldOn(chart, channel).length > 0);
        if (asked.length === 0) continue;
        byName[channel].asked += 1;
        const ourTokens = usagesOn(ir.encoding, channel).map((usage) => tokenOf(usage, group.types).token).sort();
        const hit = asked.some((chart) =>
          sameList(
            goldOn(chart, channel)
              .map((usage) => tokenOf(usage, group.types).token)
              .sort(),
            ourTokens,
          ),
        );
        if (hit) byName[channel].hit += 1;
      }
    }
  }
  return { questions, comparable, boxplots, ingredients, groupings, columns, values, byName };
}

/** A share, or the bare counts when the question was never asked. */
function share(count: number, asked: number): string {
  if (asked === 0) return '0/0';
  return `${String(count)}/${String(asked)} (${((100 * count) / asked).toFixed(1)}%)`;
}

/** The lines a reader needs: what the chart is made of, then where each part of it went. */
export function formatChannelReading(reading: ChannelReading): readonly string[] {
  const total = reading.questions;
  return [
    `channel · questions ${String(total)}`,
    `channel · by-name questions ${String(reading.comparable)}`,
    `channel · boxplot questions not read ${String(reading.boxplots)}`,
    `channel · ingredients ${share(reading.ingredients, total)}`,
    `channel · groupings ${share(reading.groupings, total)}`,
    `channel · columns ${share(reading.columns, total)}`,
    `channel · values ${share(reading.values, total)}`,
    ...BY_NAME.map((channel) => {
      const { asked, hit } = reading.byName[channel];
      return `channel · ${channel} ${share(hit, asked)}`;
    }),
  ];
}

/** Read a split, print the reading. */
export function main(argv: readonly string[]): number {
  const args = parseSplitArgs(argv);
  const reading = channelReading(args.cacheDir, groupsOf(args.cacheDir, args.split));
  if (reading.questions === 0) {
    console.error('channel: no question had a mark and a channel to compare');
    return 1;
  }
  for (const line of formatChannelReading(reading)) console.log(line);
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
