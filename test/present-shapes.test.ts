/**
 * The shape census: the difference between "the wrong column" and "no column at all".
 *
 * A grouping set can disagree with the corpus in two ways that need two different fixes, and the
 * counter both readings share cannot tell them apart: `groupings` is one number whether the chart
 * grouped by the wrong column or by one column fewer. Round 301 read 126 missed questions as the
 * former and designed a rule for it; they were the latter, and the rule that shipped added a channel
 * instead. This census is the reading that would have said so, and the tests below pin the three
 * decisions that make it mean something: a miss is classified by its *nearest* gold, a hit is any
 * exact match, and a question whose mark the corpus does not accept is not evidence about a grouping.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { groupsOf } from '../eval/present/corpus.js';
import { cli, formatShapeReading, main, shapeReading } from '../eval/present/shapes.js';

const ROOT = mkdtempSync(join(tmpdir(), 'present-shapes-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

type Gold = { mark: string; encoding?: Record<string, unknown> };

/** A cache with one table and the questions a census needs. */
function cacheWith(questions: readonly { question: string; gold: readonly Gold[]; file?: string }[]): string {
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
        'single.csv': { code: 'category', amount: 'quantitative' },
        'both.csv': { code: 'category', region: 'category', amount: 'quantitative' },
        'wide.csv': { code: 'category', region: 'category', amount: 'quantitative' },
        'empty.csv': { code: 'category', amount: 'quantitative' },
        'three.csv': { code: 'category', region: 'category', channel: 'category', amount: 'quantitative' },
      },
    }),
  );
  const cells = ['north', 'south'];
  const both = ['code,region,amount'];
  for (let index = 0; index < 6; index += 1) {
    both.push(`c${String(index % 3)},${cells[index % 2] ?? 'north'},${String(index + 1)}`);
  }
  // Twenty-five regions: past `maxSeries`, so the product draws no series and groups by one column.
  const wide = ['code,region,amount'];
  for (let index = 0; index < 25; index += 1) wide.push(`c${String(index % 3)},r${String(index)},${String(index + 1)}`);
  const bodies: Record<string, string> = {
    'single.csv': ['code,amount', 'c0,1', 'c1,2', 'c2,3', 'c0,4', 'c1,5', 'c2,6'].join('\n') + '\n',
    'both.csv': both.join('\n') + '\n',
    'wide.csv': wide.join('\n') + '\n',
    'empty.csv': 'code,amount\n',
    'three.csv': ['code,region,channel,amount', 'c0,north,web,1', 'c1,north,store,2', 'c2,south,web,3', 'c0,south,store,4'].join('\n') + '\n',
  };
  for (const [file, body] of Object.entries(bodies)) writeFileSync(join(dir, 'database_csv', file), body);
  return dir;
}

function read(dir: string) {
  return shapeReading(dir, groupsOf(dir, 'dev'));
}

const BY_CODE: Gold = { mark: 'bar', encoding: { x: { field: 'code' }, y: { field: 'amount' } } };
const ONE: { file: string } = { file: 'single.csv' };
const TWO: { file: string } = { file: 'both.csv' };
const WIDE: { file: string } = { file: 'wide.csv' };
const BY_BOTH: Gold = {
  mark: 'bar',
  encoding: { x: { field: 'code' }, y: { field: 'amount' }, color: { field: 'region' } },
};

describe('the shape census', () => {
  it('puts an exact match in the cell its two counts name', () => {
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [BY_CODE], ...ONE }]));
    expect(reading.questions).toBe(1);
    expect(reading.shapes).toEqual({ gold1xours1: { questions: 1, hit: 1 } });
  });

  it('says whether a miss is a missing column or a different one', () => {
    // The corpus grouped by two columns and this product grouped by one: `code` is right and there is
    // nowhere to put `region`. That is a channel that does not exist, not a column chosen wrongly.
    // Twenty-five regions is past the series cap: the product groups by `code` alone, and the corpus
    // grouped by `code` and `region`. One column right, and no position for the second.
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [BY_BOTH], ...WIDE }]));
    expect(reading.shapes).toEqual({ gold2xours1: { questions: 1, hit: 0 } });
  });

  it('keeps the first gold when it is already the nearest', () => {
    // The other order of the same two golds: a reduction that reads `candidate` on a tie would pick
    // the second one here, and the census would classify a hit as a two-column miss.
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [BY_CODE, BY_BOTH], ...ONE }]));
    expect(reading.shapes).toEqual({ gold1xours1: { questions: 1, hit: 1 } });
  });

  it('classifies a miss by the nearest gold when the corpus drew more than one chart', () => {
    // Both golds are drawings of the same question, and this product's chart is exactly one of them.
    // Classifying by the first gold would have reported a two-column miss for a chart that matched.
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [BY_BOTH, BY_CODE], ...ONE }]));
    expect(reading.shapes).toEqual({ gold1xours1: { questions: 1, hit: 1 } });
  });

  it('does not read a question whose mark the corpus does not accept', () => {
    const pie: Gold = { mark: 'pie', encoding: { color: { field: 'code' }, theta: { aggregate: 'count' } } };
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [pie], ...ONE }]));
    expect(reading.questions).toBe(0);
    expect(reading.shapes).toEqual({});
  });

  it('does not read a question whose result set cannot be drawn', () => {
    // An empty result set is the one input the recommender refuses; a census that threw on it would
    // take a whole split down over a question there is no chart for.
    const reading = read(
      cacheWith([{ question: 'the amount by code', gold: [BY_CODE], file: 'empty.csv' }]),
    );
    expect(reading.questions).toBe(0);
    expect(reading.shapes).toEqual({});
  });

  it('counts a chart with more columns than the corpus drew', () => {
    // The mirror of the missing-column case: this product grouped by `code` and `region`, the corpus by
    // `code`. Both directions of the difference have to be walked, or the census is a one-way count.
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [BY_CODE], ...TWO }]));
    expect(reading.shapes).toEqual({ gold1xours2: { questions: 1, hit: 0 } });
  });

  it('does not read a gold that names no channel', () => {
    const bare: Gold = { mark: 'bar' };
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [bare], ...ONE }]));
    // A gold with no channels says the drawing and not what is in it; counting it as an empty chart
    // would make every such question a miss at a shape no rule can reach.
    expect(reading.questions).toBe(0);
  });

  it('adds a second question to the cell its shape already has', () => {
    // A cell holds more than one question, and the hit column is the one that has to add up: four
    // charts of one shape, two of them matching, is a share a reader can check against the total.
    const both: Gold = BY_BOTH;
    const other: Gold = {
      mark: 'bar',
      encoding: { x: { field: 'code' }, y: { field: 'amount' }, color: { field: 'channel' } },
    };
    const reading = read(
      cacheWith([
        { question: 'the amount by code', gold: [both], file: 'three.csv' },
        { question: 'the amount by code', gold: [other], file: 'three.csv' },
      ]),
    );
    expect(reading.shapes).toEqual({ gold2xours2: { questions: 2, hit: 1 } });
  });

  it('keeps a cell per mark, so a gap can be located in a drawing', () => {
    const reading = read(cacheWith([{ question: 'the amount by code', gold: [BY_BOTH], ...WIDE }]));
    expect(reading.marks['bar']).toEqual({ gold2xours1: { questions: 1, hit: 0 } });
  });
});

describe('the printed census', () => {
  it('carries the total on every line, so a share can be checked without adding anything', () => {
    const dir = cacheWith([
      { question: 'the amount by code', gold: [BY_CODE], ...ONE },
      { question: 'the amount by code', gold: [BY_BOTH], ...ONE },
    ]);
    const lines = formatShapeReading(read(dir));
    expect(lines[0]).toBe('shape · questions 2');
    expect(lines).toContain('shape · all · gold1xours1 1/2 (50.0%) 1 hit');
    expect(lines).toContain('shape · all · gold2xours1 1/2 (50.0%) 0 hit');
    expect(lines.some((line) => line.startsWith('shape · bar · '))).toBe(true);
  });

  it('runs only when it is the entry point', () => {
    const dir = cacheWith([{ question: 'the amount by code', gold: [BY_CODE], ...ONE }]);
    const self = fileURLToPath(import.meta.url);
    const argv = ['node', self, '--cache', dir];
    // Imported: no work, no exit code. Run: the census, and zero.
    expect(cli(argv, 'file:///somewhere/else.ts')).toBeUndefined();
    expect(cli(argv, pathToFileURL(self).href)).toBe(0);
    expect(main(['--split', 'dev', '--cache', dir])).toBe(0);
  });

  it('fails when there is nothing to read rather than printing an empty census', () => {
    const dir = cacheWith([]);
    expect(main(['--split', 'dev', '--cache', dir])).toBe(1);
  });
});
