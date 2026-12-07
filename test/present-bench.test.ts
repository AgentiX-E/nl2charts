/**
 * The presentation reading's edges: the CSV transport, the mark equivalence, the three arms, the
 * pairing and the refusal to publish a reading the adapter and the recommender disagree about.
 *
 * The numbers this harness prints are quoted in reports, so the parts that decide what a number *is*
 * are tested here rather than inferred from a run: a quoted field is one field, a cap is not a row
 * count, `rect` is a heatmap, and a table no mark can draw is a refusal rather than a crash.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_CAP,
  MARK_EQUIVALENTS,
  accepts,
  goldCensus,
  groupsOf,
  parseCsv,
  readTable,
  typedTable,
} from '../eval/present/corpus.js';
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  assertAgreement,
  cli,
  formatReading,
  judgeCase,
  main,
  parsePresentArgs,
  refusalOf,
  runPresent,
  share,
  tariffOf,
} from '../eval/present/run.js';
import type { PresentReading } from '../eval/present/run.js';

const ROOT = mkdtempSync(join(tmpdir(), 'present-bench-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** A cache directory shaped like `eval/.cache/nvbench2`, small enough to be read by a test. */
function cacheWith(split: string, questions: readonly { file: string; question: string; marks: string[] }[]): string {
  const dir = mkdtempSync(join(ROOT, 'cache-'));
  mkdirSync(join(dir, 'database_csv'), { recursive: true });
  writeFileSync(
    join(dir, `${split}.json`),
    JSON.stringify(
      questions.map((one) => ({
        csv_file: one.file,
        nl_query: one.question,
        table_schema: '{}',
        steps: '{}',
        gold_answer: JSON.stringify(one.marks.map((mark) => ({ mark, encoding: {} }))),
      })),
    ),
  );
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      types: {
        'settlements.csv': { claim: 'category', amount: 'quantitative' },
        'regions.csv': { region: 'category' },
        'one.csv': { a: 'category' },
      },
    }),
  );
  writeFileSync(join(dir, 'database_csv', 'settlements.csv'), 'claim,amount\nc0,100\nc1,137\nc2,174\nc3,211\nc4,248\nc5,285\nc6,322\nc7,359\nc8,396\nc9,433\n');
  writeFileSync(join(dir, 'database_csv', 'regions.csv'), 'region\nnorth\nsouth\nnorth\nsouth\nnorth\nsouth\n');
  writeFileSync(join(dir, 'database_csv', 'one.csv'), 'a\nx\n');
  return dir;
}

describe('parseCsv — a comma is a delimiter only outside quotes', () => {
  it('keeps a quoted comma inside one field', () => {
    expect(parseCsv('a,b\n1,"Guangxi , China"\n')).toEqual([
      ['a', 'b'],
      ['1', 'Guangxi , China'],
    ]);
  });

  it('reads a doubled quote as one quote', () => {
    expect(parseCsv('a\n"he said ""no"""\n')).toEqual([['a'], ['he said "no"']]);
  });

  it('reads a newline inside a quoted field as data', () => {
    expect(parseCsv('a,b\n"one\ntwo",3\n')).toEqual([
      ['a', 'b'],
      ['one\ntwo', '3'],
    ]);
  });

  it('accepts either line ending and a file with none at the end', () => {
    expect(parseCsv('a,b\r\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('reads an empty file as no rows, and a blank line as an empty field', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('a\n\n')).toEqual([['a'], ['']]);
  });

  it('yields what it read when the file ends inside a quote', () => {
    expect(parseCsv('a\n"unterminated')).toEqual([['a'], ['unterminated']]);
  });
});

describe('typedTable — the type map types, the bytes only carry', () => {
  it('coerces a quantitative column and leaves a category column as text', () => {
    const table = typedTable(
      [
        ['claim', 'amount'],
        ['c0', '100'],
        ['c1', '137'],
      ],
      { claim: 'category', amount: 'quantitative' },
    );
    expect(table.rows).toEqual([
      { claim: 'c0', amount: 100 },
      { claim: 'c1', amount: 137 },
    ]);
    expect(table.columns).toEqual(['claim', 'amount']);
    expect(table.total).toBe(2);
    expect(table.truncated).toBe(false);
  });

  it('reads an empty quantitative cell as null rather than as zero', () => {
    expect(typedTable([['a'], ['']], { a: 'quantitative' }).rows).toEqual([{ a: null }]);
  });

  it('keeps a non-number in a quantitative column as NaN, which is what the corpus said it was', () => {
    const [row] = typedTable([['a'], ['n/a']], { a: 'quantitative' }).rows;
    expect(Number.isNaN(row?.['a'])).toBe(true);
  });

  it('treats a column the type map does not name as text', () => {
    expect(typedTable([['a'], ['7']], {}).rows).toEqual([{ a: '7' }]);
  });

  it('caps the rows it keeps and still reports how many the table has', () => {
    const fields = [['a'], ...Array.from({ length: 5 }, (_, index) => [String(index)])];
    const table = typedTable(fields, { a: 'category' }, 2);
    expect(table.rows).toHaveLength(2);
    expect(table.total).toBe(5);
    expect(table.truncated).toBe(true);
  });

  it('fills a short row with the empty field it did not have', () => {
    // A ragged line is a real thing in a CSV, and the column it does not reach is empty rather than
    // absent: the type map still names it, so the row keeps the key.
    expect(typedTable([['a', 'b'], ['1']], { a: 'category', b: 'quantitative' }).rows).toEqual([
      { a: '1', b: null },
    ]);
  });

  it('reads an empty table as no columns and no rows', () => {
    const table = typedTable([], {});
    expect(table).toEqual({ rows: [], columns: [], total: 0, truncated: false });
    expect(DEFAULT_CAP).toBeGreaterThan(1000);
  });
});

describe('accepts — the corpus names a mark the way it drew it', () => {
  it('maps the four names that differ and the two that agree', () => {
    expect(accepts('rect', 'heatmap')).toBe(true);
    expect(accepts('arc', 'pie')).toBe(true);
    expect(accepts('point', 'scatter')).toBe(true);
    expect(accepts('bar', 'bar')).toBe(true);
    expect(accepts('line', 'line')).toBe(true);
    expect(accepts('boxplot', 'boxplot')).toBe(true);
  });

  it('does not accept a different mark', () => {
    expect(accepts('bar', 'line')).toBe(false);
    expect(accepts('rect', 'bar')).toBe(false);
  });

  it('matches an unknown gold mark only by its own name', () => {
    expect(accepts('waterfall', 'waterfall')).toBe(true);
    expect(accepts('waterfall', 'bar')).toBe(false);
  });

  it('accepts nothing from an arm that named nothing', () => {
    expect(accepts('bar', undefined)).toBe(false);
  });

  it('covers every gold mark the corpus uses', () => {
    expect(Object.keys(MARK_EQUIVALENTS).sort()).toEqual(['arc', 'bar', 'boxplot', 'line', 'point', 'rect']);
  });
});

describe('groupsOf — one table, read once', () => {
  it('groups the questions of one table and keeps their gold marks distinct', () => {
    const dir = cacheWith('dev', [
      { file: 'settlements.csv', question: 'one?', marks: ['boxplot', 'boxplot', 'bar'] },
      { file: 'settlements.csv', question: 'two?', marks: ['bar'] },
      { file: 'regions.csv', question: 'three?', marks: ['bar'] },
    ]);
    const groups = groupsOf(dir, 'dev');
    expect(groups).toHaveLength(2);
    const settlements = groups.find((group) => group.file === 'settlements.csv');
    expect(settlements?.questions).toHaveLength(2);
    expect(settlements?.questions[0]?.goldMarks).toEqual(['boxplot', 'bar']);
    expect(settlements?.questions[0]?.id).toBe('dev:0');
    expect(settlements?.types).toEqual({ claim: 'category', amount: 'quantitative' });
    expect(goldCensus(groups)).toEqual({ boxplot: 1, bar: 3 });
  });

  it('reads a table the corpus published no types for as untyped', () => {
    const dir = cacheWith('dev', [{ file: 'unknown.csv', question: 'one?', marks: ['bar'] }]);
    expect(groupsOf(dir, 'dev')[0]?.types).toEqual({});
  });

  it('honours a limit, which is how a subset is priced before the whole split', () => {
    const dir = cacheWith('dev', [
      { file: 'settlements.csv', question: 'one?', marks: ['bar'] },
      { file: 'regions.csv', question: 'two?', marks: ['bar'] },
    ]);
    expect(groupsOf(dir, 'dev', 1)).toHaveLength(1);
    const all = groupsOf(dir, 'dev');
    expect(all.reduce((total, group) => total + group.questions.length, 0)).toBe(2);
  });
});

describe('readTable — a file, through the same typing', () => {
  it('reads a table from the cache directory', () => {
    const dir = cacheWith('dev', [{ file: 'settlements.csv', question: 'one?', marks: ['bar'] }]);
    const table = readTable(dir, 'settlements.csv', { claim: 'category', amount: 'quantitative' });
    expect(table.total).toBe(10);
    expect(table.rows[9]).toEqual({ claim: 'c9', amount: 433 });
  });
});

describe('judgeCase — three arms on one question', () => {
  it('answers a distribution with a boxplot, and the pre-fix arm with a bar', () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({ claim: `c${String(index)}`, amount: 100 + index }));
    const judged = judgeCase('What is the distribution of amounts?', rows, ['claim', 'amount'], 10);
    expect(judged.marks.adapter).toBe('boxplot');
    expect(judged.marks.noRows).toBe('bar');
    expect(judged.agrees).toBe(true);
    expect(judged.refusal).toBeUndefined();
  });

  it('counts a refusal rather than throwing, and names its code', () => {
    const judged = judgeCase('what is this?', [{ a: 'x' }], ['a'], 1);
    expect(judged.marks.adapter).toBeUndefined();
    expect(judged.refusal).toBe('NL2C_E_NOT_SUPPORTED');
    expect(judged.agrees).toBe(true);
  });
});

describe('runPresent — the reading', () => {
  const dir = cacheWith('dev', [
    { file: 'settlements.csv', question: 'What is the distribution of settlement values?', marks: ['boxplot'] },
    { file: 'settlements.csv', question: 'Show the amount by claim', marks: ['bar'] },
    { file: 'regions.csv', question: 'How many rows per region?', marks: ['bar'] },
    { file: 'one.csv', question: 'what is this?', marks: ['bar'] },
  ]);
  const reading = runPresent({ cacheDir: dir, split: 'dev' });

  it('counts every question once, with the marks the corpus uses', () => {
    expect(reading.questions).toBe(4);
    expect(reading.goldMarks).toEqual({ boxplot: 1, bar: 3 });
    expect(reading.cases).toHaveLength(4);
  });

  it('reads the fix as a gain and never as a loss', () => {
    expect(reading.arms.adapter.answered).toBe(3);
    expect(reading.arms.noRows.answered).toBe(2);
    expect(reading.pairs[0]).toMatchObject({ a: 'adapter', b: 'noRows', onlyB: 0 });
  });

  it('counts a refusal with the code it raised', () => {
    expect(reading.arms.adapter.refused).toBe(1);
    expect(reading.refusals).toEqual({ NL2C_E_NOT_SUPPORTED: 1 });
    expect(reading.cases.filter((one) => one.refusal !== undefined)).toHaveLength(1);
  });

  it('agrees with the recommender on every case, and says so as a number', () => {
    expect(reading.agreement).toEqual({ cases: 4, mismatches: 0 });
  });

  it('records the cost of a decision that asks no model anything', () => {
    expect(reading.cost.calls).toBe(0);
    expect(reading.cost.yuan).toBe(0);
    expect(reading.cost.tariff.input).toBeGreaterThan(0);
  });

  it('reports truncation only for the questions whose table was capped', () => {
    const capped = runPresent({ cacheDir: dir, split: 'dev', cap: 3 });
    expect(capped.truncated).toBe(3);
    expect(capped.cap).toBe(3);
  });
});

describe('formatReading — the lines a log keeps', () => {
  const reading: PresentReading = {
    kind: 'present-nvbench2',
    source: 'test',
    split: 'dev',
    cap: 5000,
    questions: 2,
    truncated: 0,
    goldMarks: { bar: 2 },
    arms: {
      adapter: { answered: 2, refused: 0, hit: 1, shortlist: 2, marks: { bar: 2 } },
      noRows: { answered: 2, refused: 0, hit: 0, shortlist: 1, marks: { line: 2 } },
      blind: { answered: 2, refused: 0, hit: 1, shortlist: 2, marks: { bar: 2 } },
    },
    pairs: [{ a: 'adapter', b: 'noRows', onlyA: 1, onlyB: 0, p: 1 }],
    refusals: {},
    agreement: { cases: 2, mismatches: 0 },
    cases: [],
    cost: { calls: 0, inputTokens: 0, outputTokens: 0, yuan: 0, tariff: { input: 1, output: 8 } },
  };

  it('prints a row per arm, a pair, and the refusal list as none when it is empty', () => {
    const lines = formatReading(reading);
    expect(lines[0]).toContain('2 questions');
    expect(lines.some((line) => line.startsWith('adapter'))).toBe(true);
    expect(lines.some((line) => line.includes('vs noRows: +1 / -0'))).toBe(true);
    expect(lines.some((line) => line === 'refusals: none')).toBe(true);
  });

  it('prints a share without dividing by zero', () => {
    expect(share(1, 4)).toBe('25.0%');
    expect(share(0, 0)).toBe('—');
  });
});

describe('assertAgreement — a reading across a seam is not published', () => {
  const base: PresentReading = {
    kind: 'present-nvbench2',
    source: 'test',
    split: 'dev',
    cap: 1,
    questions: 1,
    truncated: 0,
    goldMarks: {},
    arms: {
      adapter: { answered: 1, refused: 0, hit: 0, shortlist: 0, marks: {} },
      noRows: { answered: 1, refused: 0, hit: 0, shortlist: 0, marks: {} },
      blind: { answered: 1, refused: 0, hit: 0, shortlist: 0, marks: {} },
    },
    pairs: [],
    refusals: {},
    agreement: { cases: 1, mismatches: 0 },
    cases: [],
    cost: { calls: 0, inputTokens: 0, outputTokens: 0, yuan: 0, tariff: { input: 1, output: 8 } },
  };

  it('says nothing when the two agree', () => {
    expect(() => assertAgreement(base)).not.toThrow();
  });

  it('refuses to publish when they disagree, naming the counts', () => {
    expect(() => assertAgreement({ ...base, agreement: { cases: 5, mismatches: 1 } })).toThrow(/1 of 5/);
  });
});

describe('parsePresentArgs', () => {
  it('defaults to the dev split, the whole split and the shipped cap', () => {
    expect(parsePresentArgs([])).toEqual({ split: 'dev', cap: DEFAULT_CAP, cacheDir: 'eval/.cache/nvbench2' });
  });

  it('reads a split, a limit, a cap, an output path and a cache directory', () => {
    expect(
      parsePresentArgs(['--split', 'test', '--limit', '20', '--cap', '100', '--out', 'x.json', '--cache', '/tmp/c']),
    ).toEqual({ split: 'test', limit: 20, cap: 100, out: 'x.json', cacheDir: '/tmp/c' });
  });

  it('refuses an unknown split, a non-positive limit or cap, and an unknown flag', () => {
    expect(() => parsePresentArgs(['--split', 'train'])).toThrow(/dev or test/);
    expect(() => parsePresentArgs(['--limit', '0'])).toThrow(/positive integer/);
    expect(() => parsePresentArgs(['--cap', 'x'])).toThrow(/positive integer/);
    expect(() => parsePresentArgs(['--out'])).toThrow(/needs a path/);
    expect(() => parsePresentArgs(['--cache'])).toThrow(/needs a directory/);
    expect(() => parsePresentArgs(['--why'])).toThrow(/unknown argument/);
  });
});

describe('refusalOf — a refusal is a code, not a stack trace', () => {
  it('names the code of a contract error', () => {
    expect(refusalOf(toNl2ChartsError('NL2C_E_NOT_SUPPORTED', 'no mark'))).toBe('NL2C_E_NOT_SUPPORTED');
  });

  it('keeps the message of any other error', () => {
    expect(refusalOf(new Error('boom'))).toBe('boom');
  });

  it('stringifies a thrown value that is not an error', () => {
    expect(refusalOf('boom')).toBe('boom');
  });
});

describe('tariffOf — the price list row, or zero', () => {
  it('reads the two numbers for a model the list prices', () => {
    const tariff = tariffOf({ 'a-model': { input: 2, output: 8, cached: 1, asOf: '2026-01-01', source: 'x' } }, 'a-model');
    expect(tariff).toEqual({ input: 2, output: 8 });
  });

  it('reports zero for a model the list does not price, because nothing was bought', () => {
    expect(tariffOf({}, 'missing')).toEqual({ input: 0, output: 0 });
  });
});

describe('cli — whether this module is the entry point', () => {
  it('runs the tool when it is, and returns its exit code', () => {
    const dir = cacheWith('dev', [{ file: 'regions.csv', question: 'How many rows per region?', marks: ['bar'] }]);
    const url = new URL('../eval/present/run.ts', import.meta.url).href;
    const file = new URL('../eval/present/run.ts', import.meta.url).pathname;
    expect(cli(['node', file, '--cache', dir, '--split', 'dev'], url)).toBe(0);
  });

  it('does nothing when it is imported', () => {
    expect(cli(['node', 'other.ts'], 'file:///nowhere/other.ts')).toBeUndefined();
  });
});

describe('main — the tool', () => {
  it('prices a subset with a limit', () => {
    const dir = cacheWith('dev', [
      { file: 'settlements.csv', question: 'What is the distribution?', marks: ['boxplot'] },
      { file: 'regions.csv', question: 'How many rows per region?', marks: ['bar'] },
    ]);
    expect(main(['--cache', dir, '--split', 'dev', '--limit', '1'])).toBe(0);
  });
  it('prints the reading and writes it when asked', () => {
    const dir = cacheWith('dev', [{ file: 'settlements.csv', question: 'What is the distribution?', marks: ['boxplot'] }]);
    const out = join(ROOT, 'out', 'reading.json');
    expect(main(['--cache', dir, '--split', 'dev', '--out', out])).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as PresentReading;
    expect(written.questions).toBe(1);
    expect(written.kind).toBe('present-nvbench2');
  });

  it('prints without writing when no output path is given', () => {
    const dir = cacheWith('dev', [{ file: 'regions.csv', question: 'How many rows per region?', marks: ['bar'] }]);
    expect(main(['--cache', dir, '--split', 'dev'])).toBe(0);
  });
});
