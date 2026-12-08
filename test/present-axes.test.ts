/**
 * The axis reading: what it counts, and what it refuses to count.
 *
 * The number this tool prints is quoted in reports as evidence for or against a rule that decides a
 * chart's axis, so the parts that decide what the number *is* are tested here: a question enters the
 * denominator only when the product already chose its mark correctly, an axis agrees only when it is
 * a column the corpus drew for that mark, and a flip is counted by what it costs, not by movement.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { axisReading, cli, formatAxisReading, main, sliceable } from '../eval/present/axes.js';
import { parseSplitArgs } from '../eval/present/args.js';
import { groupsOf } from '../eval/present/corpus.js';

const ROOT = mkdtempSync(join(tmpdir(), 'present-axes-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** Twenty codes over three regions: the first dimension is the one a chart cannot use as an axis. */
const ROWS = Array.from({ length: 24 }, (_, index) => `c${String(index % 20)},${['north', 'south', 'east'][index % 3] ?? 'north'},${String(index + 1)}`);

/**
 * A cache with one table and the questions a reading needs.
 *
 * `gold` is what the corpus drew: one entry per question, each a list of `{mark, x}` charts.
 */
function cacheWith(
  questions: readonly { question: string; gold: readonly { mark: string; x?: string }[]; file?: string }[],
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
        gold_answer: JSON.stringify(
          one.gold.map((chart) => ({
            mark: chart.mark,
            encoding: chart.x === undefined ? {} : { x: { field: chart.x } },
          })),
        ),
      })),
    ),
  );
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      types: {
        'sales.csv': { code: 'category', region: 'category', amount: 'quantitative' },
        'series.csv': { a: 'quantitative', b: 'quantitative' },
        'flat.csv': { kind: 'category', amount: 'quantitative' },
      },
    }),
  );
  for (const [file, body] of Object.entries({ 'sales.csv': ['code,region,amount', ...ROWS].join('\n') + '\n', ...tables })) {
    writeFileSync(join(dir, 'database_csv', file), body);
  }
  return dir;
}

function read(dir: string) {
  return axisReading(dir, groupsOf(dir, 'dev'));
}

describe('the axis reading', () => {
  it('counts a question only when the mark matched a gold of the same name', () => {
    // The first question's gold is a pie, so the product's bar is a mark miss: no axis would make
    // it a pie, and counting it here would blame the axis for the mark.
    const reading = read(
      cacheWith([
        { question: 'by code', gold: [{ mark: 'bar', x: 'code' }] },
        { question: 'by region as a pie', gold: [{ mark: 'arc', x: 'region' }] },
      ]),
    );
    expect(reading.questions).toBe(1);
  });

  it('prices a flip by what it costs, not by the fact that it moved', () => {
    const reading = read(
      cacheWith([
        // The sentence names the code, which the shipped rule takes and the candidate would leave:
        // the widest column of at most twelve values is `region`, and the corpus drew the code.
        { question: 'by code', gold: [{ mark: 'bar', x: 'code' }] },
        // No column named, so the shipped rule keeps the table's first dimension; the corpus drew the
        // region, which is the axis the candidate would take.
        { question: 'the totals', gold: [{ mark: 'bar', x: 'region' }] },
        // Two golds covering both axes: a flip between them costs nothing.
        { question: 'either', gold: [{ mark: 'bar', x: 'code' }, { mark: 'bar', x: 'region' }] },
        // Both rules agree on the named region: a question that is not a flip at all.
        { question: 'by region', gold: [{ mark: 'bar', x: 'region' }] },
      ]),
    );
    expect(reading.questions).toBe(4);
    expect(reading.shipped).toBe(3); // code, either, region
    expect(reading.candidate).toBe(3); // region, either, region
    expect(reading.flips.map((flip) => flip.id).length).toBe(3);
    expect(reading.flips.filter((flip) => flip.better)).toHaveLength(1);
    expect(reading.flips.filter((flip) => flip.worse)).toHaveLength(1);
    // The third flip is neither: both of its axes are in the gold set.
    expect(reading.flips.filter((flip) => !flip.better && !flip.worse)).toHaveLength(1);
  });

  it('reads a gold with no axis as no evidence about the axis', () => {
    // A `rect` gold names its two axes, but a malformed one names none; a question whose only gold
    // is a bare mark cannot say whether an axis is right, and is left out rather than counted wrong.
    const reading = read(cacheWith([{ question: 'bare', gold: [{ mark: 'bar' }] }]));
    expect(reading.questions).toBe(0);
  });

  it('prefers the widest column that can still be read, and leaves a table of two labels alone', () => {
    const columns = [
      { name: 'code', type: 'nominal' as const, distinct: 20 },
      { name: 'region', type: 'nominal' as const, distinct: 3 },
    ] as never;
    expect(sliceable(columns)?.name).toBe('region');
    // One label is a constant, and a constant is not an axis: nothing changes, so nothing is chosen.
    expect(sliceable([{ name: 'only', type: 'nominal' as const, distinct: 1 }] as never)).toBeUndefined();
  });

  it('reads its two flags, and falls back when a flag is last', () => {
    expect(parseSplitArgs([])).toEqual({ split: 'dev', cacheDir: 'eval/.cache/nvbench2' });
    expect(parseSplitArgs(['--split', 'test', '--cache', '/tmp/x'])).toEqual({ split: 'test', cacheDir: '/tmp/x' });
    // A flag with nothing after it is a typo, not a request for the empty path.
    expect(parseSplitArgs(['--split'])).toEqual({ split: 'dev', cacheDir: 'eval/.cache/nvbench2' });
  });

  it('prints four lines and refuses a split with nothing to compare', () => {
    const lines = formatAxisReading({ questions: 4, shipped: 3, candidate: 1, flips: [{ id: 'd:0', shipped: 'a', candidate: 'b', gold: ['a'], better: false, worse: true }] });
    expect(lines[0]).toBe('axis · questions 4');
    expect(lines[1]).toBe('axis · shipped 3/4 (75.0%)');
    expect(lines[3]).toBe('axis · flips 1 (+0 / -1)');
    // A split where no question has both a matching mark and a gold axis is not a reading of zero:
    // it is a reading of nothing, and a tool that printed `0/0` would let a broken run pass as a bad one.
    expect(main(['--split', 'dev', '--cache', cacheWith([{ question: 'bare', gold: [{ mark: 'bar' }] }])])).toBe(1);
  });

  it('prints the reading for a cache it is pointed at', () => {
    // Never the default path: the corpus is a 22 MB download a unit test has no business needing,
    // and a test that read it would pass here and fail on a runner that had not fetched it.
    const dir = cacheWith([{ question: 'by region', gold: [{ mark: 'bar', x: 'region' }] }]);
    expect(main(['--cache', dir])).toBe(0);
    expect(main(['--split', 'dev', '--cache', dir])).toBe(0);
  });

  it('is a CLI that runs only when it is the entry point', () => {
    const dir = cacheWith([{ question: 'by region', gold: [{ mark: 'bar', x: 'region' }] }]);
    // This file's own path, not a hard-coded one: the check compares URLs, and a test that spelled
    // the checkout's path would pass in one directory and fail in another.
    const self = fileURLToPath(import.meta.url);
    const argv = ['node', self, '--cache', dir];
    expect(cli(argv, 'file:///somewhere/else.ts')).toBeUndefined();
    // Imported is `undefined`; run is a number. The difference is the whole reason the guard is a
    // function: a module that printed four lines on import would print them in every test that
    // imported it.
    expect(cli(argv, pathToFileURL(self).href)).toBeTypeOf('number');
  });

  it('leaves out a question the product refused, and a chart whose mark the corpus spells otherwise', () => {
    // A one-row table has no dim to count over and no mark its single column can be an axis, so the
    // product refuses it; its gold cannot be compared with a chart that does not exist.
    const refused = cacheWith(
      [
        { question: 'by region', gold: [{ mark: 'bar', x: 'region' }] },
        { question: 'the only row', gold: [{ mark: 'bar', x: 'code' }], file: 'one.csv' },
        // A share question: the product answers a pie, whose corpus name is `arc`, and the gold here
        // names a bar — so the mark disagrees and the axis is not this reading's to judge.
        { question: 'the share of amount by region', gold: [{ mark: 'bar', x: 'region' }] },
        // One category, all rows: there is no second column to prefer, so the candidate keeps the
        // shipped axis and the question is a flip in which nothing moves.
        { question: 'by the only kind', gold: [{ mark: 'bar', x: 'kind' }], file: 'flat.csv' },
        // Two measurements and nothing to group by: no rule has an axis to choose here, and the
        // group is skipped before any question on it is read.
        { question: 'the relation between them', gold: [{ mark: 'point', x: 'a' }], file: 'series.csv' },
      ],
      {
        'one.csv': 'code\nx\n',
        'flat.csv': 'kind,amount\nx,1\nx,2\nx,3\n',
        'series.csv': 'a,b\n1,2\n2,4\n3,9\n4,16\n',
      },
    );
    expect(read(refused).questions).toBe(2);
  });
});
