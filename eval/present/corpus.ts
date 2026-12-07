/**
 * What the presentation layer is measured on: nvBench 2.0's tables, questions and gold marks.
 *
 * ## Why this corpus and not the one in `eval/text2vis`
 *
 * `eval/text2vis` is this repository's own 1,470 rows, and every cue in the recommender was priced
 * against it. A number measured there answers "did the change help on the table it was fitted to",
 * which is the question a changelog asks and not the question a user asks. nvBench 2.0's dev split is
 * 750 questions over 92 tables that nobody in this repository has ever looked at: the questions were
 * written by other people, the tables were normalised by other people, and the gold charts were
 * drawn by other people. It is the first external coordinate the presentation layer has.
 *
 * ## A CSV is a transport, not a schema
 *
 * The corpus ships its tables as CSV and its types as a separate map, and the two do not agree by
 * accident: `authorder` is quantitative because the golds aggregate it, not because it looks like a
 * number, and `round` is quantitative in one table and a label in another. So the parser reads the
 * bytes and the type map types the columns, and neither guesses at the other's job.
 *
 * Quoting is not optional. `"Guangxi , China"` is one field with a comma in it, and a split on commas
 * moves every column after it one place to the left — after which `length_meters` is a place name, the
 * measure disappears, and the reading is about the parser. The parser below is RFC 4180: quoted
 * fields, doubled quotes inside them, embedded newlines, and either line ending.
 *
 * ## The cap, and what it does not hide
 *
 * A table of 183,979 rows profiles the same as its first 5,000 for every question this corpus asks,
 * and holding one of those in memory per question is how a 750-question reading becomes an outage. So
 * a table is read to `DEFAULT_CAP` rows and the *true* row count travels beside them: the count is what
 * three admissions read, and it is the one number a cap would otherwise falsify.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** One result row, as the recommender sees it: values by column name. */
export type Row = Readonly<Record<string, unknown>>;

/** A table as the reading uses it: rows to profile, and the count the rows came from. */
export interface Table {
  readonly rows: readonly Row[];
  readonly columns: readonly string[];
  /** Rows in the file, which is what the recommender's `rows` option means. */
  readonly total: number;
  readonly truncated: boolean;
}

/** One field a gold puts on a channel, as the corpus spells it: a column and, sometimes, a fold. */
export interface GoldUsage {
  readonly field?: string;
  readonly aggregate?: string;
}

/** One gold chart: its mark, and the fields each channel of its encoding names. */
export interface GoldChart {
  readonly mark: string;
  readonly channels: Readonly<Record<string, readonly GoldUsage[]>>;
}

/** One question with the marks its gold charts use, and the axis each of those marks puts on `x`. */
export interface PresentQuestion {
  readonly id: string;
  readonly question: string;
  readonly goldMarks: readonly string[];
  /**
   * Every gold chart, channel by channel.
   *
   * `goldMarks` and `goldAxes` are views of this one parse rather than three readers of the same
   * file: a second reader is a second key space, and a key space is a place for one side to be
   * undefined while the other is not. The whole encoding travels because a mark and an axis are the
   * first two decisions of a chart and its channels are the rest — and a reading of the rest cannot
   * be taken from a file that was parsed for the first two.
   */
  readonly goldCharts: readonly GoldChart[];
  /**
   * The `x` field of every gold, by the mark that names it.
   *
   * A gold with no `x` — a pie, or a malformed chart — contributes its mark and no field, so "the
   * corpus drew no axis here" is distinguishable from "the corpus drew a different one".
   */
  readonly goldAxes: ReadonlyMap<string, readonly string[]>;
}

/** The questions that read one table, so the table is parsed once. */
export interface TableGroup {
  readonly file: string;
  /** The column types the corpus publishes for this file. */
  readonly types: Readonly<Record<string, string>>;
  readonly questions: readonly PresentQuestion[];
}

/** Rows read per table before the cap. See the module comment for why the count still travels. */
export const DEFAULT_CAP = 5000;

/**
 * How a gold mark's name maps to the name this product uses for the same drawing.
 *
 * The corpus names a mark the way Vega-Lite does, which is how it was drawn; the product names it the
 * way the reader reads it. `rect` is a heatmap when the two channels are categories and a bar when
 * only one is — and the corpus's `rect` golds are the two-category ones, because a one-category
 * `rect` is what its authors wrote as `bar`. `point` is a scatter, `arc` is a pie. Four names differ,
 * two agree, and a name this table does not know matches only itself: inventing an equivalence for an
 * unseen mark would be the harness answering the question instead of the product.
 */
export const MARK_EQUIVALENTS: Readonly<Record<string, readonly string[]>> = {
  bar: ['bar'],
  line: ['line'],
  point: ['scatter'],
  rect: ['heatmap'],
  arc: ['pie'],
  boxplot: ['boxplot'],
};

/** Whether a product mark draws the same chart as a gold mark. */
export function accepts(goldMark: string, mark: string | undefined): boolean {
  if (mark === undefined) return false;
  return (MARK_EQUIVALENTS[goldMark] ?? [goldMark]).includes(mark);
}

/**
 * The rows of a CSV, as fields.
 *
 * Total by construction: a file that ends mid-quote yields the field it had, because a reading that
 * throws on one malformed table of 92 is a reading of the other 91.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  // A file that does not end in a newline still ends in a field, and a row of one empty field is not
  // a row: `''` parses to no rows at all, which is what an empty table is.
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** A parsed CSV, typed by the corpus's map and capped, with the true row count kept. */
export function typedTable(
  fields: readonly (readonly string[])[],
  types: Readonly<Record<string, string>>,
  cap: number = DEFAULT_CAP,
): Table {
  const columns = fields[0] ?? [];
  const body = fields.slice(1);
  const kept = body.slice(0, cap);
  const rows = kept.map((cells) => {
    const row: Record<string, unknown> = {};
    columns.forEach((name, index) => {
      const cell = cells[index] ?? '';
      // A quantitative column that holds a non-number yields `NaN`, which the profiler counts as a
      // present non-number rather than as a null — the difference between "the corpus typed this
      // column as a measure" and "this cell has no value", and neither is a reason to invent one.
      row[name] = types[name] === 'quantitative' ? (cell === '' ? null : Number(cell)) : cell;
    });
    return row;
  });
  return { rows, columns, total: body.length, truncated: body.length > kept.length };
}

/** A table read from a corpus directory. */
export function readTable(
  cacheDir: string,
  file: string,
  types: Readonly<Record<string, string>>,
  cap: number = DEFAULT_CAP,
): Table {
  return typedTable(parseCsv(readFileSync(join(cacheDir, 'database_csv', file), 'utf8')), types, cap);
}

/** One row of the corpus's own split file, as far as the reading reads it. */
interface SplitRow {
  readonly csv_file: string;
  readonly nl_query: string;
  readonly gold_answer: string;
}

/**
 * The questions of a split, grouped by table.
 *
 * Grouping is not tidiness: a table of 40 MB parsed once per question is 750 parses of the same file,
 * and the run that does that is the run that gets killed before it writes a number.
 */
export function groupsOf(cacheDir: string, split: string, limit?: number): TableGroup[] {
  const all = JSON.parse(readFileSync(join(cacheDir, `${split}.json`), 'utf8')) as SplitRow[];
  const selected = limit === undefined ? all : all.slice(0, limit);
  const types = (
    JSON.parse(readFileSync(join(cacheDir, 'metadata.json'), 'utf8')) as {
      types: Record<string, Record<string, string>>;
    }
  ).types;
  const groups = new Map<string, TableGroup & { questions: PresentQuestion[] }>();
  selected.forEach((row, index) => {
    const charts = JSON.parse(row.gold_answer) as { mark: string; encoding?: Record<string, unknown> }[];
    const goldCharts: GoldChart[] = charts.map((chart) => {
      const channels: Record<string, GoldUsage[]> = {};
      for (const [channel, spec] of Object.entries(chart.encoding ?? {})) {
        // A channel the corpus writes as something other than an encoding — a bare number, a list in
        // Vega-Lite's array form — names no field, and a reading that guessed at it would be reading
        // its own guess.
        if (typeof spec !== 'object' || spec === null) continue;
        const { field, aggregate } = spec as { field?: unknown; aggregate?: unknown };
        const usages = channels[channel] ?? [];
        usages.push({
          ...(typeof field === 'string' ? { field } : {}),
          ...(typeof aggregate === 'string' ? { aggregate } : {}),
        });
        channels[channel] = usages;
      }
      return { mark: chart.mark, channels };
    });
    const goldMarks = [...new Set(goldCharts.map((chart) => chart.mark))];
    const axes = new Map<string, string[]>();
    for (const chart of goldCharts) {
      const fields = axes.get(chart.mark) ?? [];
      for (const usage of chart.channels['x'] ?? []) {
        if (usage.field !== undefined && !fields.includes(usage.field)) fields.push(usage.field);
      }
      axes.set(chart.mark, fields);
    }
    const group = groups.get(row.csv_file) ?? {
      file: row.csv_file,
      types: types[row.csv_file] ?? {},
      questions: [],
    };
    group.questions.push({
      id: `${split}:${String(index)}`,
      question: row.nl_query,
      goldMarks,
      goldCharts,
      goldAxes: axes,
    });
    groups.set(row.csv_file, group);
  });
  return [...groups.values()];
}

/**
 * The gold marks of a set of questions, counted per name.
 *
 * The denominator of every share in the reading, reported beside the shares because a mark that appears
 * twice and one that appears two hundred times are not the same fact about a corpus.
 */
export function goldCensus(groups: readonly TableGroup[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const group of groups) {
    for (const question of group.questions) {
      for (const mark of question.goldMarks) counts[mark] = (counts[mark] ?? 0) + 1;
    }
  }
  return counts;
}
