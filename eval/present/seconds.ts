/**
 * The second column census: when two grouping sets differ by one column, which column was it?
 *
 * The shape census (`./shapes.ts`) separated "one column fewer" from "the wrong column" and put 137 of
 * nvBench 2.0's 563 read dev questions in the 2x2 cell — the corpus grouped by two columns and so did
 * this product, and the two sets still disagreed. That cell is a size, not a diagnosis: a 2x2 miss can
 * be one column swapped or two columns chosen independently, and a rule designed against the wrong one
 * of those is a rule for a problem the corpus does not have.
 *
 * So this reading takes the cell apart by what the corpus's *differing* column is, in the vocabulary
 * of the rule that chooses it:
 *
 *   - **exact** — the question spells every word of the column's name;
 *   - **suffix** — the question spells every word except a trailing `id`, `code` or `name`, the three
 *     words that say what a column *is* rather than what it is about;
 *   - **unnamed** — neither, and the column was chosen by the corpus's author from words no rule here
 *     can see;
 *   - **undrawable** — the product cannot put the column on a grouping channel at all: the table does
 *     not carry it, it is empty, or it profiles as a measure. No naming rule reaches it, and the
 *     corpus reaches for it anyway.
 *
 * The three named kinds are the three tiers of the rule that now chooses the second column, in its own
 * order, so the census reads the gap in the units the next rule would be written in. The fourth is the
 * one that says a naming rule cannot close the gap, and it is reported apart rather than folded into
 * "unnamed" — "the sentence never said it" and "the product cannot group by it" are different bugs.
 *
 * ## What is counted, and the denominator
 *
 * The denominator is the shape census's: mark matched, a gold named a channel, no boxplot. A miss is
 * read against its *nearest* gold, by the same rule, so the two readings classify the same question
 * the same way. Only the equal-size misses are read here — a set that differs by one column from a set
 * of a different size is a different sentence, and the shape census already says it.
 */
import { mentionsColumn, namesColumn, profileRows, toChartIR } from '@agentix-e/nl2charts-chart';
import type { Encoding } from '@agentix-e/nl2charts-spec';
import { applyExit, isEntry } from '../entry.js';
import { parseSplitArgs } from './args.js';
import { CHANNELS, ingredientsOf, usagesOn } from './channels.js';
import { accepts, groupsOf, readTable, type GoldChart, type TableGroup } from './corpus.js';

/** Questions in one bucket. A miss is never a hit, so there is no second number to carry. */
export interface Bucket {
  readonly questions: number;
}

/** How one split reads, in the two vocabularies a rule can be written in. */
export interface SecondReading {
  /** The questions read: the shape census's denominator. */
  readonly questions: number;
  /** Questions whose nearest gold grouped by the same number of columns and differed by exactly one. */
  readonly apart: number;
  /** Keyed `exact`, `suffix`, `unnamed`, `undrawable` — the corpus's differing column, read four ways. */
  readonly kinds: Readonly<Record<string, Bucket>>;
  /** Keyed `first`, `second`, `third`, `later` — where our differing column sits in the table. */
  readonly ranks: Readonly<Record<string, Bucket>>;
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

/** The grouping set of one gold chart, in the channels the product's own reading uses. */
function goldGroupings(chart: GoldChart, types: Readonly<Record<string, string>>): readonly string[] {
  return ingredientsOf(
    CHANNELS.flatMap((channel) => chart.channels[channel] ?? []),
    types,
  ).groupings;
}

/**
 * Which of the four kinds a corpus column is, given the table it was drawn from.
 *
 * A column the product cannot group by is `undrawable` before it is anything else: whether the sentence
 * named it is not a question about a chart that will never be drawn from it. On nvBench 2.0 this is
 * almost always a gold naming a column its own CSV does not carry — the corpus's type map is the same
 * map this product types the table with, so a column the corpus calls a category never arrives here as
 * a measure. The branch stays for the caller that passes its own types, and the census prints the
 * bucket rather than assuming it is empty.
 */
export function kindOf(
  column: string,
  question: string,
  profiles: readonly { readonly name: string; readonly type: string; readonly distinct: number }[],
): string {
  const profile = profiles.find((candidate) => candidate.name === column);
  if (profile === undefined || profile.distinct === 0 || profile.type === 'quantitative') return 'undrawable';
  if (namesColumn(question, column)) return 'exact';
  if (mentionsColumn(question, column)) return 'suffix';
  return 'unnamed';
}

/** Where a column sits in its table, bucketed so the line stays one line. */
export function rankOf(column: string, columns: readonly string[]): string {
  const index = columns.indexOf(column);
  if (index === 0) return 'first';
  if (index === 1) return 'second';
  if (index === 2) return 'third';
  return 'later';
}

function bump(bucket: Bucket | undefined): Bucket {
  return { questions: (bucket?.questions ?? 0) + 1 };
}

/** The census over a split. */
export function secondReading(cacheDir: string, groups: readonly TableGroup[]): SecondReading {
  const kinds: Record<string, Bucket> = {};
  const ranks: Record<string, Bucket> = {};
  let questions = 0;
  let apart = 0;
  for (const group of groups) {
    const table = readTable(cacheDir, group.file, group.types);
    const profiles = profileRows(table.rows, table.columns);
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
      const ours = ingredientsOf(
        CHANNELS.flatMap((channel) => usagesOn(ir.encoding as Encoding, channel)),
        group.types,
      ).groupings;
      const candidates = golds.map((chart) => goldGroupings(chart, group.types));
      if (candidates.some((candidate) => distance(candidate, ours) === 0)) continue;
      const nearest = candidates.reduce((best, candidate) =>
        distance(candidate, ours) < distance(best, ours) ? candidate : best,
      );
      // One column apiece: the same number of columns on both sides, differing by exactly two names.
      if (nearest.length !== ours.length || distance(nearest, ours) !== 2) continue;
      apart += 1;
      // Equal sizes and a distance of two guarantee exactly one column on each side — the two casts
      // record that invariant instead of carrying a fallback no input can reach.
      const theirs = nearest.find((column) => !ours.includes(column)) as string;
      const mine = ours.find((column) => !nearest.includes(column)) as string;
      const kind = kindOf(theirs, question.question, profiles);
      kinds[kind] = bump(kinds[kind]);
      const rank = rankOf(mine, table.columns);
      ranks[rank] = bump(ranks[rank]);
    }
  }
  return { questions, apart, kinds, ranks };
}

/** A bucket as a line, with its denominator, so the reader never has to add two numbers to check one. */
function line(scope: string, buckets: Readonly<Record<string, Bucket>>, total: number): readonly string[] {
  return Object.keys(buckets)
    .sort()
    .map((key) => {
      const { questions } = buckets[key] as Bucket;
      return `${scope} · ${key} ${String(questions)}/${String(total)} (${((100 * questions) / total).toFixed(1)}%)`;
    });
}

export function formatSecondReading(reading: SecondReading): readonly string[] {
  const out = [
    `second · questions ${String(reading.questions)}`,
    `second · one column apart ${String(reading.apart)}`,
  ];
  if (reading.apart === 0) return out;
  out.push(...line('second · gold column', reading.kinds, reading.apart));
  out.push(...line('second · ours in the table', reading.ranks, reading.apart));
  return out;
}

/** Read a split, print the census. */
export function main(argv: readonly string[]): number {
  const args = parseSplitArgs(argv);
  const reading = secondReading(args.cacheDir, groupsOf(args.cacheDir, args.split));
  if (reading.questions === 0) {
    console.error('second: no question had a mark and a channel to compare');
    return 1;
  }
  for (const text of formatSecondReading(reading)) console.log(text);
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
