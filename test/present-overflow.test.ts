/**
 * The pie-cap reading: what it counts, and what it refuses to count as a win.
 *
 * The number this tool prints is the receipt for a constant — "the cap costs this much" — so the
 * parts that decide what the number *is* are tested here: an arc's slice count comes from the
 * category channel and never from the aggregated measure, a question enters the census only when its
 * gold drew an arc whose field the table carries, and a pie drawn through a narrower column than the
 * gold's is reported apart from the refusals rather than counted as a success.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cli, formatPieReading, main, parsePieArgs, pieReading, SHIPPED_CAP } from '../eval/present/overflow.js';
import type { PieReading } from '../eval/present/overflow.js';
import { groupsOf } from '../eval/present/corpus.js';

const ROOT = mkdtempSync(join(tmpdir(), 'present-overflow-'));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** Fifteen labels, fifteen rows: the shape whose pie the cap refuses. */
const WIDE = Array.from({ length: 15 }, (_, index) => `label${String(index)},${String(index + 1)}`);

interface Gold {
  readonly mark: string;
  readonly encoding?: Readonly<Record<string, unknown>>;
}

/** A gold whose `color` names the category and whose `theta` counts the rows. */
const arcOf = (field: string): Gold => ({
  mark: 'arc',
  encoding: { color: { field }, theta: { aggregate: 'count' } },
});

function cacheWith(
  questions: readonly { question: string; gold: readonly Gold[]; file?: string }[],
  tables: Readonly<Record<string, string>> = {},
  types: Readonly<Record<string, Record<string, string>>> = {},
): string {
  const dir = mkdtempSync(join(ROOT, 'cache-'));
  mkdirSync(join(dir, 'database_csv'), { recursive: true });
  writeFileSync(
    join(dir, 'dev.json'),
    JSON.stringify(
      questions.map((one) => ({
        csv_file: one.file ?? 'over.csv',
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
        'over.csv': { label: 'category', amount: 'quantitative' },
        'narrow.csv': { name: 'category', kind: 'category', amount: 'quantitative' },
        'under.csv': { region: 'category', amount: 'quantitative' },
        'empty.csv': { label: 'category', amount: 'quantitative' },
        ...types,
      },
    }),
  );
  const bodies: Record<string, string> = {
    'over.csv': ['label,amount', ...WIDE].join('\n') + '\n',
    'narrow.csv': ['name,kind,amount', ...Array.from({ length: 15 }, (_, index) => `name${String(index)},${index % 2 === 0 ? 'a' : 'b'},${String(index + 1)}`)].join('\n') + '\n',
    'under.csv': 'region,amount\nnorth,1\nsouth,2\neast,3\n',
    'empty.csv': 'label,amount\n',
    ...tables,
  };
  for (const [file, body] of Object.entries(bodies)) {
    writeFileSync(join(dir, 'database_csv', file), body);
  }
  return dir;
}

function read(dir: string, lift?: number) {
  return pieReading(dir, groupsOf(dir, 'dev'), lift === undefined ? {} : { lift });
}

describe('the pie-cap reading', () => {
  it('reads the slice count off the category channel, never off the aggregated measure', () => {
    // The corpus writes a pie as `color: {field}` and `theta: {aggregate: 'count'}`. Reading `theta`
    // first would make the slice count the row count — 842 slices on one real question — and the
    // receipt would be about the golden files rather than about the cap.
    const reading = read(cacheWith([{ question: 'the share of each label', gold: [arcOf('label')] }]));
    expect(reading.questions).toBe(1);
    expect(reading.widest).toBe(15);
    expect(reading.capped).toBe(1);
  });

  it('falls back to a bare theta field, and to no field at all', () => {
    // A pie whose color is itself aggregated states no category; a gold with only a bare theta names
    // its category there. A gold that names neither is not evidence about a slice count.
    const bareTheta = read(cacheWith([{ question: 'the share', gold: [{ mark: 'arc', encoding: { theta: { field: 'label' } } }] }]));
    expect(bareTheta.questions).toBe(1);
    expect(bareTheta.widest).toBe(15);
    const aggregatedColor = read(
      cacheWith([
        {
          question: 'the share',
          gold: [{ mark: 'arc', encoding: { color: { field: 'label', aggregate: 'count' }, theta: { field: 'amount' } } }],
        },
      ]),
    );
    // `amount` is quantitative, so its distinct count is the slice count this reading can see.
    expect(aggregatedColor.questions).toBe(1);
    expect(aggregatedColor.unreadable).toBe(0);
    const nothing = read(cacheWith([{ question: 'a pie', gold: [{ mark: 'arc' }] }]));
    expect(nothing.questions).toBe(0);
    expect(nothing.unreadable).toBe(1);
  });

  it('leaves a gold whose field the table does not carry out of the census, and says so', () => {
    const reading = read(cacheWith([{ question: 'nothing to slice', gold: [arcOf('absent')] }]));
    expect(reading.questions).toBe(0);
    expect(reading.unreadable).toBe(1);
  });

  it('separates a pie drawn through a narrower column from a refusal', () => {
    // `narrow.csv` has fifteen names and two kinds: the cap refuses a pie of the names, the product
    // slices the kinds instead, and the mark matches while the content does not. `over.csv` has one
    // column and no narrow alternative, so the cap leaves a bar.
    const reading = read(
      cacheWith([
        { question: 'what share does each name hold', gold: [arcOf('name')], file: 'narrow.csv' },
        { question: 'what share does each label hold', gold: [arcOf('label')] },
      ]),
    );
    expect(reading.questions).toBe(2);
    expect(reading.capped).toBe(2);
    expect(reading.cappedMarks).toEqual({ pie: 1, bar: 1 });
    expect(reading.cappedLifted).toBe(2);
    // Two capped questions, one of them already a pie: the raised cap buys exactly the other one.
    expect(reading.gained).toBe(1);
    expect(reading.lost).toBe(0);
  });

  it('counts the exchange over every question, and a refusal under its own name', () => {
    // A gold that drew a bar is not in the census, but a cap can still move the answer it gets: the
    // exchange is over the split, which is where a lost bar would appear. The empty table is refused
    // outright, and the refusal is a name rather than an absent number.
    const reading = read(
      cacheWith([
        { question: 'the totals by region', gold: [{ mark: 'bar', encoding: { x: { field: 'region' } } }], file: 'under.csv' },
        { question: 'what share does each label hold', gold: [arcOf('label')] },
        { question: 'anything at all', gold: [arcOf('label')], file: 'empty.csv' },
      ]),
    );
    expect(reading.questions).toBe(1);
    expect(reading.shipped).toBe(1);
    expect(reading.lifted).toBe(2);
    expect(reading.gained).toBe(1);
    expect(reading.cases[0]?.shipped).toBe('bar');
  });

  it('leaves a capped question the lifted cap cannot answer counted, but not gained', () => {
    // A distribution question over fifteen labels: the boxplot cue leads and the table has no five
    // numbers, so the answer is a bar at both caps — a capped question the raised cap does not buy.
    const reading = read(cacheWith([{ question: 'the distribution of labels', gold: [arcOf('label')] }]));
    expect(reading.capped).toBe(1);
    expect(reading.cappedLifted).toBe(0);
    expect(reading.gained).toBe(0);
  });

  it('counts a bar the raised cap would turn into an unasked-for pie as a loss', () => {
    // The corpus drew a bar of fifteen labels while the question says "share": at the shipped cap the
    // pie is refused and the bar is right; at fifteen the pie is admitted and leads, and the answer
    // stops being the chart the corpus drew. A receipt that could only show gains would be a receipt
    // for a change this file does not make.
    const reading = read(
      cacheWith([{ question: 'what share does each label hold', gold: [{ mark: 'bar', encoding: { x: { field: 'label' } } }] }]),
      15,
    );
    expect(reading.shipped).toBe(1);
    expect(reading.lifted).toBe(0);
    expect(reading.gained).toBe(0);
    expect(reading.lost).toBe(1);
    // The loss is not a capped question: its gold drew a bar, so the census — which is of arcs — has
    // no opinion about it, and the exchange is the only place it can appear.
    expect(reading.questions).toBe(0);
  });

  it('reads a cap of its own and refuses one that cannot be a pie', () => {
    expect(parsePieArgs([])).toEqual({ split: 'dev', cacheDir: 'eval/.cache/nvbench2' });
    expect(parsePieArgs(['--lift', '15', '--split', 'test'])).toEqual({ split: 'test', cacheDir: 'eval/.cache/nvbench2', lift: 15 });
    expect(() => parsePieArgs(['--lift', '1'])).toThrow('--lift takes an integer of at least 2');
    expect(() => parsePieArgs(['--lift', 'x'])).toThrow('--lift takes an integer of at least 2');
    // A flag with nothing after it is a typo, not a request for the empty path.
    expect(parsePieArgs(['--lift'])).toEqual({ split: 'dev', cacheDir: 'eval/.cache/nvbench2' });
    expect(parsePieArgs(['--cache', '/tmp/x', '--lift', '20'])).toEqual({ split: 'dev', cacheDir: '/tmp/x', lift: 20 });
  });

  it('prints the cell, the exchange, and the cap it judged against', () => {
    const base: PieReading = {
      questions: 3,
      unreadable: 0,
      widest: 15,
      capped: 2,
      cappedMarks: { pie: 1, bar: 1 },
      cappedLifted: 2,
      shipped: 10,
      lifted: 11,
      gained: 1,
      lost: 0,
      p: 1,
      lift: 18,
      cases: [],
    };
    const lines = formatPieReading(base);
    expect(lines[0]).toBe('pie cap · gold arcs 3');
    expect(lines[1]).toBe(`pie cap · over the ${String(SHIPPED_CAP)}-slice ceiling 2, slices up to 15`);
    expect(lines[2]).toBe('pie cap · on those 2: pie through a narrower column 1, bar 1, a cap as wide as the gold answers a pie 2 of them');
    expect(lines[3]).toBe('pie cap · cap 18 over the split: 10 -> 11 (+1 / -0), McNemar p=1.00e+0');
    // A split with nothing over the ceiling says so instead of printing a bare zero with no ceiling.
    const none = formatPieReading({ ...base, capped: 0, cappedMarks: {}, cappedLifted: 0 });
    expect(none[1]).toBe(`pie cap · over the ${String(SHIPPED_CAP)}-slice ceiling 0`);
    expect(none[2]).toContain('none,');
    // Refusals without a narrower pie, and a narrower pie without refusals, each read as themselves.
    const refusals = formatPieReading({ ...base, cappedMarks: { bar: 2 } });
    expect(refusals[2]).toContain('on those 2: bar 2,');
    const onlyPies = formatPieReading({ ...base, cappedMarks: { pie: 2 } });
    expect(onlyPies[2]).toContain('on those 2: pie through a narrower column 2, a cap');
    // The unreadable count rides beside the denominator rather than hiding in it.
    const unreadable = formatPieReading({ ...base, unreadable: 4 });
    expect(unreadable[0]).toBe('pie cap · gold arcs 3 (4 unreadable)');
  });

  it('refuses a split with no arc whose field the table carries', () => {
    const dir = cacheWith([{ question: 'a bar', gold: [{ mark: 'bar', encoding: { x: { field: 'label' } } }] }]);
    expect(main(['--cache', dir])).toBe(1);
    const ok = cacheWith([{ question: 'what share does each label hold', gold: [arcOf('label')] }]);
    expect(main(['--cache', ok])).toBe(0);
    expect(main(['--cache', ok, '--lift', '15'])).toBe(0);
    expect(main(['--lift', '15', '--cache', ok, '--split', 'dev'])).toBe(0);
  });

  it('is a CLI that runs only when it is the entry point', () => {
    const dir = cacheWith([{ question: 'what share does each label hold', gold: [arcOf('label')] }]);
    const self = fileURLToPath(import.meta.url);
    const argv = ['node', self, '--cache', dir];
    expect(cli(argv, 'file:///somewhere/else.ts')).toBeUndefined();
    expect(cli(argv, pathToFileURL(self).href)).toBeTypeOf('number');
  });
});
