/**
 * The second column census: the 2x2 cell taken apart by which column was swapped.
 *
 * The shape census says how many questions grouped by two columns on both sides and still disagreed.
 * That number is a size; the two ways to miss it are one column swapped and two columns chosen
 * independently, and a rule written against the wrong one is a rule for a problem the corpus does not
 * have — which is exactly what happened in round 301. The tests below pin the four readings that make
 * the census mean something: a hit is not counted, a set that differs in *size* is not read, the
 * corpus's differing column is classified by the same three tiers the choosing rule uses (plus the
 * fourth that no naming rule can reach), and our own differing column is placed in the table.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { groupsOf } from '../eval/present/corpus.js';
import { cli, formatSecondReading, kindOf, main, rankOf, secondReading } from '../eval/present/seconds.js';

const ROOT = mkdtempSync(join(tmpdir(), 'present-seconds-'));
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
        'sales.csv': {
          code: 'category',
          region: 'category',
          job_title: 'category',
          amount: 'quantitative',
        },
        'thin.csv': { code: 'category', region: 'category', job_title: 'category' },
      },
    }),
  );
  const body = ['code,region,job_title,amount'];
  for (let index = 0; index < 6; index += 1) {
    body.push(`c${String(index % 3)},r${String(index % 2)},t${String(index % 3)},${String(index + 1)}`);
  }
  writeFileSync(join(dir, 'database_csv', 'sales.csv'), body.join('\n') + '\n');
  // One row, one label and no measure: a table no mark can draw, so `toChartIR` refuses it.
  writeFileSync(join(dir, 'database_csv', 'thin.csv'), 'code,region,job_title\nc0,r0,t0\n');
  return dir;
}

const PROFILES = [
  { name: 'code', type: 'nominal', distinct: 3 },
  { name: 'region', type: 'nominal', distinct: 2 },
  { name: 'job_title', type: 'nominal', distinct: 3 },
  { name: 'amount', type: 'quantitative', distinct: 6 },
  { name: 'time_slot_id', type: 'nominal', distinct: 4 },
];

describe('a gold column is read in the rule’s own tiers', () => {
  it('reads a column the sentence spells in full', () => {
    expect(kindOf('region', 'the number of sales by region', PROFILES)).toBe('exact');
  });

  it('reads a column the sentence names without its suffix', () => {
    expect(kindOf('job_title', 'the number of sales in each job title', PROFILES)).toBe('exact');
    expect(kindOf('time_slot_id', 'the number of sales in each time slot', PROFILES)).toBe('suffix');
  });

  it('reads a column the sentence never mentions', () => {
    expect(kindOf('job_title', 'the number of sales by region', PROFILES)).toBe('unnamed');
  });

  it('reads a column no naming rule can reach as undrawable, whatever reason it cannot be drawn', () => {
    expect(kindOf('amount', 'the number of sales by amount', PROFILES)).toBe('undrawable');
    expect(kindOf('absent', 'the number of sales by absent', PROFILES)).toBe('undrawable');
    expect(kindOf('empty', 'the number of sales by empty', [...PROFILES, { name: 'empty', type: 'nominal', distinct: 0 }])).toBe('undrawable');
  });
});

describe('our own column is placed in the table, not in a list only this module can see', () => {
  it('buckets the four positions a column can hold', () => {
    const columns = ['code', 'region', 'job_title', 'amount'];
    expect(rankOf('code', columns)).toBe('first');
    expect(rankOf('region', columns)).toBe('second');
    expect(rankOf('job_title', columns)).toBe('third');
    expect(rankOf('amount', columns)).toBe('later');
  });
});

describe('the census reads the questions the shape census reads', () => {
  const dir = cacheWith([
    // The same two columns on both sides: a hit, and not evidence about a swapped column.
    { question: 'the number of sales by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'region' } } }] },
    // The question names both columns; ours is `{code, region}` and the corpus drew `{code, job_title}`.
    { question: 'the number of sales in each job title by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'job_title' } } }] },
    // A gold naming a column its own table does not carry: no naming rule can reach it.
    { question: 'the number of sales by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'ghost' } } }] },
    // The corpus grouped by a column the sentence never mentions.
    { question: 'the number of sales by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'job_title' } } }] },
    // One column against two: a difference in size, which this reading does not classify.
    { question: 'the number of sales in each job title by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' } } }] },
    // A table no mark can draw: the reading skips it rather than counting a refusal as a grouping.
    { question: 'the number of sales by region', file: 'thin.csv', gold: [{ mark: 'bar', encoding: { x: { field: 'code' } } }] },
    // A gold whose mark the product did not draw, and a gold that names no channel at all.
    { question: 'the number of sales by region', gold: [{ mark: 'line' }] },
    { question: 'the number of sales by region', gold: [{ mark: 'bar' }] },
    // Two golds: the miss is classified by the nearer one, whether it comes second …
    {
      question: 'the number of sales in each job title by region',
      gold: [
        { mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'job_title' } } },
        { mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'code' } } },
      ],
    },
    // … or first, in which case the nearer one stays the nearest.
    {
      question: 'the number of sales in each job title by region',
      gold: [
        { mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'code' } } },
        { mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'job_title' } } },
      ],
    },
  ]);

  it('counts the hits and the size differences out, and every one-apart miss in', () => {
    const reading = secondReading(dir, groupsOf(dir, 'dev'));
    // Nine questions asked, seven read: the refusal, the unmatched mark and the channel-less gold are
    // not evidence about a grouping, and none of them is counted.
    expect(reading.questions).toBe(7);
    expect(reading.apart).toBe(3);
  });

  it('classifies the corpus column and places ours', () => {
    const reading = secondReading(dir, groupsOf(dir, 'dev'));
    expect(reading.kinds).toEqual({
      exact: { questions: 1 },
      undrawable: { questions: 1 },
      unnamed: { questions: 1 },
    });
    // Our second grouping is `region`, the table's second column, on all three of the misses.
    expect(reading.ranks).toEqual({ second: { questions: 3 } });
  });

  it('prints each bucket against the one-apart total', () => {
    const lines = formatSecondReading(secondReading(dir, groupsOf(dir, 'dev')));
    expect(lines).toEqual([
      'second · questions 7',
      'second · one column apart 3',
      'second · gold column · exact 1/3 (33.3%)',
      'second · gold column · undrawable 1/3 (33.3%)',
      'second · gold column · unnamed 1/3 (33.3%)',
      'second · ours in the table · second 3/3 (100.0%)',
    ]);
  });
});

describe('a split with nothing to take apart says so and stops', () => {
  const dir = cacheWith([
    { question: 'the number of sales by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'region' } } }] },
  ]);

  it('prints the denominator and no buckets', () => {
    expect(formatSecondReading(secondReading(dir, groupsOf(dir, 'dev')))).toEqual([
      'second · questions 1',
      'second · one column apart 0',
    ]);
  });
});

describe('the command line reads one split', () => {
  it('prints the census and exits zero', () => {
    const dir = cacheWith([
      { question: 'the number of sales in each job title by region', gold: [{ mark: 'bar', encoding: { x: { field: 'code' }, color: { field: 'region' } } }] },
    ]);
    expect(main(['--cache', dir, '--split', 'dev'])).toBe(0);
  });

  it('refuses a split with no question to read', () => {
    const dir = cacheWith([]);
    expect(main(['--cache', dir, '--split', 'dev'])).toBe(1);
  });

  it('only runs when it is the module the runtime was asked for', () => {
    expect(cli(['node', 'other.ts'], 'file:///nowhere/other.ts')).toBeUndefined();
    const dir = cacheWith([]);
    const path = join(ROOT, 'seconds.ts');
    expect(cli(['node', path, '--cache', dir, '--split', 'dev'], pathToFileURL(path).href)).toBe(1);
  });
});
