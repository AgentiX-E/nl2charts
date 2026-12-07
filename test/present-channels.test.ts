/**
 * The channel reading: what a chart is built from, and which channel holds which part of it.
 *
 * Two charts can put the same field on differently-named channels and still be the same drawing: the
 * corpus follows Vega-Lite, where a pie's slice size is `theta` and its category is `color`, and this
 * product puts the category on `theta` and the size on `y`. Comparing channel *names* across those
 * two conventions would report a pie as wrong twice and send a reader after a bug that is a naming
 * difference. So the reading has two halves: the ingredients (which columns are grouped, which are
 * folded, and how) are compared on every question the mark matched, and the channel names are
 * compared only where both conventions agree on what a name means — the cartesian marks.
 *
 * The tests below pin the three decisions that make the number mean something: a count is anonymous
 * on both sides because the corpus writes it so, a fold is part of a value's identity, and a question
 * whose mark is wrong is not evidence about a channel.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { channelReading, cli, formatChannelReading, ingredientsOf, main } from '../eval/present/channels.js';
import { groupsOf } from '../eval/present/corpus.js';

const ROOT = mkdtempSync(join(tmpdir(), 'present-channels-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** Twenty codes over three regions and a measure: a bar takes `code`, so `region` is a known miss. */
const SALES = Array.from(
  { length: 24 },
  (_, index) => `c${String(index % 20)},${['north', 'south', 'east'][index % 3] ?? 'north'},${String(index + 1)}`,
);
/**
 * Two labels and no measure: the counted path, whose measure column is the product's own.
 *
 * One column, not two. A second column would be a second grouping — this product puts one on the
 * `series` channel and folds by both — and these fixtures exist to read a channel, not to price a
 * chart. The series rule has its own tests in `packages/chart/test/series.test.ts`.
 */
const CODES = Array.from({ length: 24 }, (_, index) => `c${String(index % 20)}`);
/** Two measures and no category: a scatter. */
const SERIES = Array.from({ length: 12 }, (_, index) => `${String(index)},${String(index * 2)}`);

/** One channel of a gold, as the corpus may write it: an encoding, or something else entirely. */
type GoldSpec = Record<string, unknown> | number | null;

/** One gold chart as the corpus writes it: a mark and its encoding, channel by channel. */
type Gold = { mark: string; encoding?: Record<string, GoldSpec> };

/**
 * A cache with one table and the questions a reading needs.
 *
 * The tables and the questions are chosen so the product's own decision is stable: `by code` is a bar
 * over the first dimension with the widest measure unfolded, and the counted table has no measure at
 * all. A fixture that guessed at the recommender would test the guess.
 */
function cacheWith(
  questions: readonly { question: string; gold: readonly Gold[]; file?: string }[],
  tables: Readonly<Record<string, string>> = {},
): string {
  const dir = mkdtempSync(join(ROOT, 'cache-'));
  mkdirSync(join(dir, 'database_csv'), { recursive: true });
  writeFileSync(
    join(dir, 'dev.json'),
    JSON.stringify(
      questions.map((one) => ({
        csv_file: one.file ?? 'sales.csv',
        nl_query: one.question,
        table_schema: '{}',
        steps: '{}',
        gold_answer: JSON.stringify(one.gold),
      })),
    ),
  );
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      types: {
        'sales.csv': { code: 'category', region: 'category', amount: 'quantitative' },
        'codes.csv': { code: 'category' },
        'one.csv': { code: 'category', amount: 'quantitative' },
        'series.csv': { a: 'quantitative', b: 'quantitative' },
        'empty.csv': { code: 'category', region: 'category', amount: 'quantitative' },
      },
    }),
  );
  const bodies: Record<string, string> = {
    'sales.csv': ['code,region,amount', ...SALES].join('\n') + '\n',
    'codes.csv': ['code', ...CODES].join('\n') + '\n',
    'one.csv': ['code,amount', ...SALES.map((line) => line.split(',').filter((_, at) => at !== 1).join(','))].join('\n') + '\n',
    'series.csv': ['a,b', ...SERIES].join('\n') + '\n',
    ...tables,
  };
  for (const [file, body] of Object.entries(bodies)) writeFileSync(join(dir, 'database_csv', file), body);
  return dir;
}

function read(dir: string) {
  return channelReading(dir, groupsOf(dir, 'dev'));
}

describe('the ingredients of a chart', () => {
  it('reads a count as a count and not as the column it happens to be written beside', () => {
    // The corpus writes every count without a field — 1,477 of them on dev — and this product names
    // its own measure column, which is a column of the table rather than a fact about the fold. Two
    // spellings of one drawing agree exactly when the count is anonymous on both sides.
    const both = ingredientsOf(
      [
        { field: 'count', aggregate: 'count' },
        { field: 'code' },
      ],
      { code: 'category' },
    );
    const corpus = ingredientsOf([{ aggregate: 'count' }, { field: 'code' }], { code: 'category' });
    expect(both).toEqual(corpus);
    expect(both).toEqual({ groupings: ['code'], values: ['count'] });
  });

  it('keeps the fold in a value and the column in a grouping', () => {
    const ingredients = ingredientsOf(
      [
        { field: 'amount', aggregate: 'mean' },
        { field: 'amount', type: 'quantitative' },
        { field: 'region' },
      ],
      { amount: 'quantitative', region: 'category' },
    );
    // `amount@mean` and `amount@` are two readings of one column, and a chart that folded is not the
    // chart that did not: the fold is the difference the channel reading is meant to find.
    expect(ingredients.values).toEqual(['amount@', 'amount@mean']);
    expect(ingredients.groupings).toEqual(['region']);
  });
});

describe('the channel reading', () => {
  it('separates a wrong channel from a wrong ingredient, and a wrong fold from a wrong column', () => {
    const reading = read(
      cacheWith([
        // The corpus drew the code and the measure as it stands: nothing here is unfolded.
        { question: 'by code', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, y: { field: 'amount' } } }], file: 'one.csv' },
        // The corpus counted; this product draws the measure column. The axis is right, the value is not.
        {
          question: 'by code',
          gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, y: { aggregate: 'count' } } }],
          file: 'one.csv',
        },
        // A share answered as a pie. The corpus draws the slice size on `theta` and the category on
        // `color`; this product draws the category on `theta` and the size on `y`. Same drawing.
        {
          question: 'a pie chart of amount by region',
          gold: [{ mark: 'arc', encoding: { theta: { aggregate: 'count' }, color: { field: 'region' } } }],
        },
      ]),
    );
    expect(reading.questions).toBe(3);
    // Only the first question is the same chart: the second plotted a column where the corpus counted,
    // and the third's ingredients are the region and a count against the region and a measure.
    expect(reading.ingredients).toBe(1);
    expect(reading.groupings).toBe(3);
    // A count names no column, so a chart that plotted one has no column to agree with.
    expect(reading.columns).toBe(1);
    expect(reading.values).toBe(1);
    // The two bars are the questions whose channel names mean the same thing on both sides; the pie's
    // do not, and counting it as a miss on `theta` would be a fact about spelling.
    expect(reading.comparable).toBe(2);
    expect(reading.byName.x).toEqual({ asked: 2, hit: 2 });
    expect(reading.byName.y).toEqual({ asked: 2, hit: 1 });
    expect(reading.byName.color).toEqual({ asked: 0, hit: 0 });
    expect(reading.boxplots).toBe(0);
  });

  it('reads a count it wrote as the count the corpus wrote', () => {
    // The counted path names its own measure column (`count`, typed quantitative), and the corpus
    // writes the same chart with no field at all. If these disagreed the reading would report a
    // hundred-percent miss on every count question in the corpus, which is a reading of a spelling.
    const reading = read(
      cacheWith([
        { question: 'how many by code', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, y: { aggregate: 'count' } } }], file: 'codes.csv' },
      ]),
    );
    expect(reading.questions).toBe(1);
    expect(reading.ingredients).toBe(1);
    expect(reading.values).toBe(1);
    expect(reading.byName.y).toEqual({ asked: 1, hit: 1 });
  });

  it('compares a scatter on its ingredients and not on its channel names', () => {
    // `point` is not a cartesian mark in this reading's sense: the corpus puts a third variable on
    // `size` and this product has no size channel, so a by-name comparison would report the drawing
    // as wrong when the ingredients are exactly right.
    const reading = read(
      cacheWith([
        { question: 'plot a and b', gold: [{ mark: 'point', encoding: { x: { field: 'a' }, y: { field: 'b' } } }], file: 'series.csv' },
      ]),
    );
    expect(reading.questions).toBe(1);
    expect(reading.ingredients).toBe(1);
    expect(reading.comparable).toBe(0);
    expect(reading.byName.x).toEqual({ asked: 0, hit: 0 });
  });

  it('counts a boxplot question rather than scoring its five numbers against one column', () => {
    // The corpus names the observations and lets the renderer derive the five numbers; this product
    // names the five numbers. A set of column names cannot say that two charts agree, so the question
    // is counted apart instead of being read as a miss.
    const reading = read(
      cacheWith([
        {
          question: 'the distribution of amount',
          gold: [{ mark: 'boxplot', encoding: { x: { field: 'code' }, y: { field: 'amount' } } }],
        },
      ]),
    );
    expect(reading.questions).toBe(0);
    expect(reading.boxplots).toBe(1);
  });

  it('reads a channel the corpus wrote as something other than an encoding as naming no field', () => {
    // Vega-Lite allows a shorthand string or a bare value where an encoding object goes. A reading
    // that coerced one into a field would be reading its own guess, and the honest answer is that the
    // channel named nothing — so the question is not asked about `x`.
    const reading = read(
      cacheWith([
        { question: 'by code', gold: [{ mark: 'bar', encoding: { x: 5, y: { field: 'amount' } } }] },
        // `null` is the other spelling of the same absence, and it is read the same way.
        { question: 'by code', gold: [{ mark: 'bar', encoding: { x: null, y: { field: 'amount' } } }] },
      ]),
    );
    expect(reading.questions).toBe(2);
    expect(reading.byName.x).toEqual({ asked: 0, hit: 0 });
    // The channel that did name a field is still read, so the question is not silently dropped.
    expect(reading.byName.y).toEqual({ asked: 2, hit: 2 });
  });

  it('counts an empty encoding as a pairing with no field, rather than as no channel at all', () => {
    // A gold that writes `{"y": {}}` names the channel and no column. That is a chart whose value
    // channel is empty, and the question enters the reading with an empty grouping — the empty string
    // is what it is worth, not something to be filtered away in silence.
    const reading = read(cacheWith([{ question: 'by code', gold: [{ mark: 'bar', encoding: { y: {} } }] }]));
    expect(reading.questions).toBe(1);
    expect(reading.groupings).toBe(0);
    expect(reading.byName.y).toEqual({ asked: 1, hit: 0 });
  });

  it('leaves out a gold that names a mark and no channel', () => {
    // `{"mark": "bar"}` is a statement about the drawing and nothing about its contents: it cannot
    // say whether a channel is right, and a reading that counted it would score an empty chart.
    const reading = read(
      cacheWith([
        { question: 'by code', gold: [{ mark: 'bar', encoding: {} }] },
        // No encoding key at all: the corpus's own spelling of the same statement.
        { question: 'by code', gold: [{ mark: 'bar' }] },
      ]),
    );
    expect(reading.questions).toBe(0);
    expect(reading.boxplots).toBe(0);
  });

  it('skips a table the product refuses, and one it cannot chart at all', () => {
    // An empty result set is an answer the product declines to draw, and a chart that does not exist
    // has no channels to compare. The reading must survive both rather than end the run.
    const reading = read(
      cacheWith(
        [
          {
            question: 'by code',
            gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, y: { field: 'amount' } } }],
            file: 'one.csv',
          },
          { question: 'by code', gold: [{ mark: 'bar', encoding: { x: { field: 'code' } } }], file: 'empty.csv' },
        ],
        { 'empty.csv': 'code,region,amount\n' },
      ),
    );
    expect(reading.questions).toBe(1);
    expect(reading.ingredients).toBe(1);
  });

  it('leaves out a question whose mark the product got wrong', () => {
    // A chart that is not the corpus's chart is not evidence about a channel: the axis reading is
    // conditional for the same reason, and a pie judged on `y` would put a mark's error in a column's
    // ledger.
    const reading = read(
      cacheWith([
        { question: 'by code', gold: [{ mark: 'arc', encoding: { theta: { field: 'code' }, color: { field: 'region' } } }] },
      ]),
    );
    expect(reading.questions).toBe(0);
  });

  it('prints one line per reading and a line for the questions the channel names can be compared on', () => {
    const lines = formatChannelReading({
      questions: 4,
      comparable: 2,
      boxplots: 1,
      ingredients: 1,
      groupings: 3,
      columns: 1,
      values: 2,
      byName: { x: { asked: 2, hit: 2 }, y: { asked: 2, hit: 1 }, color: { asked: 0, hit: 0 } },
    });
    expect(lines).toEqual([
      'channel · questions 4',
      'channel · by-name questions 2',
      'channel · boxplot questions not read 1',
      'channel · ingredients 1/4 (25.0%)',
      'channel · groupings 3/4 (75.0%)',
      'channel · columns 1/4 (25.0%)',
      'channel · values 2/4 (50.0%)',
      'channel · x 2/2 (100.0%)',
      'channel · y 1/2 (50.0%)',
      // A channel no gold named is not a channel read at zero: it is a question not asked.
      'channel · color 0/0',
    ]);
  });

  it('refuses a split with nothing to compare', () => {
    // A tool that printed `0/0` would let a broken run pass for a bad one.
    expect(main(['--split', 'dev', '--cache', cacheWith([{ question: 'by code', gold: [{ mark: 'arc', encoding: {} }] }])])).toBe(1);
  });

  it('prints the reading for a cache it is pointed at', () => {
    const dir = cacheWith([
      { question: 'by code', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, y: { field: 'amount' } } }] },
    ]);
    expect(main(['--cache', dir])).toBe(0);
  });

  it('is a CLI that runs only when it is the entry point', () => {
    const dir = cacheWith([
      { question: 'by code', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, y: { field: 'amount' } } }] },
    ]);
    const self = fileURLToPath(import.meta.url);
    const argv = ['node', self, '--cache', dir];
    expect(cli(argv, 'file:///somewhere/else.ts')).toBeUndefined();
    expect(cli(argv, pathToFileURL(self).href)).toBeTypeOf('number');
  });
});
