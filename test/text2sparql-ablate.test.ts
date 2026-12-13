import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  attributeDelta,
  describeAblation,
  main,
  parseAblationArgs,
  readDissection,
  type Dissection,
} from '../eval/text2sparql/ablate.js';
import { exactMcNemar, type VerdictFile } from '../eval/text2sparql/paired.js';

/** A table with one question in each of four buckets, which is enough to see every transition. */
const TABLE: Dissection = {
  asked: 4,
  buckets: [
    { bucket: 'equal', count: 1 },
    { bucket: 'answer-returned-nothing', count: 1 },
    { bucket: 'columns-differ', count: 1 },
    { bucket: 'values-differ', count: 1 },
  ],
  assignments: [
    [0, 'equal'],
    [1, 'answer-returned-nothing'],
    [2, 'columns-differ'],
    [3, 'values-differ'],
  ],
};

function verdicts(entries: readonly (readonly [number, 'correct' | 'wrong' | 'unread'])[]): VerdictFile {
  return {
    label: 'after',
    pairs: entries.length,
    verdicts: entries.map(([index, kind]) => ({ index, kg: 'concert_singer', kind })),
  };
}

describe('readDissection', () => {
  it('accepts the report the tool writes', () => {
    expect(readDissection(JSON.parse(JSON.stringify(TABLE)))).toMatchObject({ asked: 4 });
  });

  it('names what is wrong instead of throwing, because the caller prints it', () => {
    expect(readDissection(null)).toBe('not a dissection: it is not an object');
    expect(readDissection({ buckets: [] })).toBe('not a dissection: it needs an integer `asked`');
    expect(readDissection({ asked: 1 })).toBe('not a dissection: it needs a `buckets` array');
    expect(readDissection({ asked: 1, buckets: [{ bucket: 'nonsense', count: 1 }] }))
      .toBe('not a dissection: nonsense is not a bucket this tool knows');
    expect(readDissection({ asked: 1, buckets: [{ bucket: 'equal', count: 1.5 }] }))
      .toBe('not a dissection: every bucket needs an integer `count`');
    expect(readDissection({ asked: 1, buckets: [] }))
      .toBe('not a dissection: it has no `assignments`, so nothing can be attributed');
    expect(readDissection({ asked: 1, buckets: [], assignments: 4 }))
      .toBe('not a dissection: `assignments` is not an array');
    expect(readDissection({ asked: 1, buckets: [], assignments: [[0]] }))
      .toBe('not a dissection: an assignment is not a pair');
    expect(readDissection({ asked: 1, buckets: [], assignments: [['0', 'equal']] }))
      .toBe('not a dissection: an assignment index is not a non-negative integer');
    expect(readDissection({ asked: 1, buckets: [], assignments: [[0, 'nonsense']] }))
      .toBe('not a dissection: nonsense is not a bucket this tool knows');
    expect(readDissection({ asked: 2, buckets: [], assignments: [[0, 'equal'], [0, 'equal']] }))
      .toBe('not a dissection: question 0 is assigned twice');
  });
});

describe('attributeDelta', () => {
  it('splits a bucket into the questions a rule fixed and the ones it did not', () => {
    const report = attributeDelta(TABLE, verdicts([[0, 'correct'], [1, 'correct'], [2, 'wrong'], [3, 'correct']]));
    const byBucket = new Map(report.buckets.map((row) => [row.bucket, row]));
    expect(byBucket.get('answer-returned-nothing')).toMatchObject({ held: 1, fixed: 1, stillWrong: 0, broken: 0 });
    expect(byBucket.get('columns-differ')).toMatchObject({ held: 1, fixed: 0, stillWrong: 1, broken: 0 });
    expect(byBucket.get('values-differ')).toMatchObject({ held: 1, fixed: 1 });
    // One bucket was a single question, so "recovered" and "held" are the same number here; the
    // arithmetic that matters is that the three rows add up to the four questions asked.
    expect(report.fixed).toBe(2);
    expect(report.broken).toBe(0);
    expect(report.equalBefore).toBe(1);
    expect(report.equalAfter).toBe(3);
    expect(report.net).toBe(2);
  });

  it('counts a regression in the bucket that could not have one before, and nowhere else', () => {
    const report = attributeDelta(TABLE, verdicts([[0, 'wrong'], [1, 'correct'], [2, 'wrong'], [3, 'wrong']]));
    const equal = report.buckets.find((row) => row.bucket === 'equal');
    // The point of the field: every other bucket was already wrong, so only `equal` can lose questions.
    expect(equal).toMatchObject({ held: 1, fixed: 0, broken: 1 });
    expect(report.fixed).toBe(1);
    expect(report.broken).toBe(1);
    expect(report.equalAfter).toBe(1);
    expect(report.net).toBe(0);
  });

  it('treats a question the later dispatch never judged as unsettled, not as broken', () => {
    const report = attributeDelta(TABLE, verdicts([[0, 'correct'], [1, 'unread']]));
    const byBucket = new Map(report.buckets.map((row) => [row.bucket, row]));
    expect(byBucket.get('answer-returned-nothing')).toMatchObject({ unsettled: 1, fixed: 0, stillWrong: 0 });
    // The two questions the file does not mention at all are unsettled too: a truncated verdict file
    // must not read as a rule that broke everything.
    expect(byBucket.get('columns-differ')).toMatchObject({ unsettled: 1 });
    expect(report.broken).toBe(0);
  });

  it('reports the exact p-value of the pair it counted', () => {
    const report = attributeDelta(
      {
        asked: 12,
        buckets: [{ bucket: 'values-differ', count: 12 }],
        assignments: Array.from({ length: 12 }, (_, index) => [index, 'values-differ'] as const),
      },
      verdicts(Array.from({ length: 12 }, (_, index) => [index, index < 11 ? 'correct' : 'wrong'] as const)),
    );
    expect(report.fixed).toBe(11);
    expect(report.mcnemarExactP).toBeCloseTo(exactMcNemar(11, 0), 12);
    expect(report.mcnemarExactP).toBeCloseTo(2 / 2 ** 11, 12);
  });
});

describe('describeAblation', () => {
  it('prints the net first and then the buckets that recovered most', () => {
    const report = attributeDelta(TABLE, verdicts([[0, 'wrong'], [1, 'correct'], [2, 'correct'], [3, 'correct']]));
    const lines = describeAblation(report);
    expect(lines[0]).toContain('1 -> 3 correct (+2: 3 fixed, 1 broken)');
    expect(lines[0]).toContain('p = ');
    const order = lines.slice(1).map((line) => line.trim().split(/\s+/)[0]);
    // Ties keep the bucket order, so the panel does not reshuffle when two buckets recover the same.
    expect(order).toEqual(['answer-returned-nothing', 'columns-differ', 'values-differ', 'equal']);
    expect(lines.at(-1)).toContain('broke 1');
    // A question nobody judged is named as unjudged, not as one that got better.
    const half = attributeDelta(TABLE, verdicts([[0, 'correct']]));
    expect(describeAblation(half).join('\n')).toContain('unjudged 1');
  });
});

describe('a rule that cost more than it bought', () => {
  it('prints a negative net with its sign, and the regression beside it', () => {
    const table: Dissection = {
      asked: 3,
      buckets: [{ bucket: 'equal', count: 2 }, { bucket: 'values-differ', count: 1 }],
      assignments: [[0, 'equal'], [1, 'equal'], [2, 'values-differ']],
    };
    const report = attributeDelta(table, verdicts([[0, 'correct'], [1, 'wrong'], [2, 'correct']]));
    expect(report.net).toBe(0);
    const worse = attributeDelta(table, verdicts([[0, 'wrong'], [1, 'wrong'], [2, 'wrong']]));
    expect(worse.net).toBe(-2);
    expect(describeAblation(worse)[0]).toContain('-2: 0 fixed, 2 broken');
  });
});

describe('a file it cannot read', () => {
  it('says which path and refuses, rather than reporting an empty ablation', async () => {
    await expect(main(['--before', '/nonexistent/table.json', '--after', '/nonexistent/v.json'], () => {}))
      .rejects.toThrow('cannot read /nonexistent/table.json');
  });
});

describe('parseAblationArgs', () => {
  it('accepts the two flags it needs, and an optional place to write the table', () => {
    expect(parseAblationArgs(['--before', 'b.json', '--after', 'a.json'])).toEqual({ before: 'b.json', after: 'a.json' });
    expect(parseAblationArgs(['--before', 'b.json', '--after', 'a.json', '--out', 't.json']))
      .toEqual({ before: 'b.json', after: 'a.json', out: 't.json' });
  });

  it('names the mistake rather than picking a default', () => {
    expect(parseAblationArgs(['before'])).toBe('unexpected argument before');
    expect(parseAblationArgs(['--since', 'x'])).toBe('unknown flag --since');
    expect(parseAblationArgs(['--before'])).toBe('--before needs a value');
    expect(parseAblationArgs([])).toBe('--before is required: the bucket table is what makes this an ablation');
    expect(parseAblationArgs(['--before', 'b.json']))
      .toBe('--after is required: a verdict file says what each question became');
  });
});

describe('main', () => {
  function files(options: { dissection?: unknown; verdicts?: unknown }): { before: string; after: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-ablate-'));
    const before = join(dir, 'failures.json');
    const after = join(dir, 'verdicts.json');
    writeFileSync(before, JSON.stringify(options.dissection ?? TABLE));
    writeFileSync(after, JSON.stringify(options.verdicts ?? verdicts([[0, 'correct'], [1, 'correct']])));
    return { before, after };
  }

  it('prints the table and returns zero', async () => {
    const { before, after } = files({});
    const lines: string[] = [];
    expect(await main(['--before', before, '--after', after], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('correct');
    expect(lines).toHaveLength(5);
  });

  it('writes the table when it is asked to, so a later round can diff it', async () => {
    const { before, after } = files({});
    const out = join(mkdtempSync(join(tmpdir(), 'sparql-ablate-out-')), 'nested', 'ablation.json');
    const lines: string[] = [];
    expect(await main(['--before', before, '--after', after, '--out', out], (line) => lines.push(line))).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { before: string; equalAfter: number; bucketCount: number };
    expect(written.before).toBe(before);
    expect(written.equalAfter).toBe(2);
    expect(lines.at(-1)).toContain('wrote');
  });

  it('returns two for the two files that are not what this tool reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-ablate-wrong-'));
    const notTable = join(dir, 'table.json');
    writeFileSync(notTable, JSON.stringify({ asked: 1 }));
    const lines: string[] = [];
    expect(await main(['--before', notTable, '--after', notTable], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('not a dissection');

    const { before, after } = files({});
    const notVerdicts = join(dir, 'verdicts.json');
    writeFileSync(notVerdicts, JSON.stringify({ label: 'x' }));
    expect(await main(['--before', before, '--after', notVerdicts], (line) => lines.push(line))).toBe(2);
    expect(lines.at(-1)).toContain('is not a verdict file');
    expect(after.length).toBeGreaterThan(0);
  });

  it('returns two for a flag it does not know', async () => {
    const lines: string[] = [];
    expect(await main(['--since', 'x'], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('unknown flag');
  });
});

describe('the committed bucket table', () => {
  const path = join(import.meta.dirname, '..', 'eval', 'baseline', 'spider4sparql-failures.json');

  it('is a dissection this tool can read, and it partitions the board', () => {
    // The file is the left side of every later ablation. A table that does not add up would make every
    // per-bucket delta wrong in a way that looks like a rule working, so the arithmetic is a test.
    const table = readDissection(JSON.parse(readFileSync(path, 'utf8')));
    expect(typeof table).not.toBe('string');
    const dissection = table as Dissection;
    expect(dissection.assignments).toHaveLength(dissection.asked);
    const tallied = dissection.buckets.reduce((sum, tally) => sum + tally.count, 0);
    expect(tallied).toBe(dissection.asked);
    for (const tally of dissection.buckets) {
      const named = dissection.assignments?.filter(([, bucket]) => bucket === tally.bucket).length ?? 0;
      expect(named).toBe(tally.count);
    }
    // The mechanisms the tool names, counted on the reading this repository ships: a change to the tool
    // cannot quietly re-bucket the archive without this test moving first, and neither can a new
    // reading be substituted for the old one unnoticed. Eleven rows, and the ones that moved in round
    // 347 are the vocabulary repair's own footprint: fourteen answers left `answer-returned-nothing`
    // (eleven to `equal`, two to `values-differ`, one to `columns-projection:model-more`) and one left
    // `equal` for `row-count-differs` — question 1,033, whose gold is blank, so an answer that was
    // right by returning nothing now returns five rows. Eleven rows since round 346, when
    // `graph-unreadable` disappeared because `wta_1`'s graph loads now. Twelve rows before that: the 70
    // answers in `columns-differ` were two mechanisms — 41 are the gold's table with a column missing
    // on one side, and only 29 are about other rows — so the projection cases took two rows named by
    // which side is wider.
    const counts = Object.fromEntries(dissection.buckets.map((tally) => [tally.bucket, tally.count]));
    expect(counts).toMatchObject({
      equal: 687,
      'answer-would-not-run:other': 11,
      'answer-returned-nothing': 49,
      'columns-differ': 29,
      'columns-projection:model-more': 33,
      'columns-projection:gold-more': 19,
      'columns-reordered': 41,
      'row-count-differs': 85,
      'duplicates-differ': 8,
      'values-differ': 66,
      'gold-would-not-run': 6,
    });
    // A graph that cannot be read is not a bucket any more: every question on this board is now
    // scored, which is the whole of what round 346 changed. The assertion is the absence of the row,
    // not the number it held, because 62 was the size of a hole rather than a mechanism.
    expect(counts['graph-unreadable']).toBeUndefined();
    // Every re-cut must add up to the row it came from: 41 + 66 is the 107 that `values-differ` held
    // before the column-order diagnosis, and 29 + 33 + 19 is the 81 that `columns-differ` held before
    // the projection one. Both totals grew by two and one in round 347 because three answers the
    // repair made return rows are wrong for their values or for their columns, and one answer that
    // was in `equal` left it by returning five rows where the gold returns none. The totals before
    // that were 105 and 80 (round 346, when eight recovered questions turned out to be projection
    // cases on `wta_1`) and 105 and 70 before that.
    expect((counts['columns-reordered'] ?? 0) + (counts['values-differ'] ?? 0)).toBe(107);
    expect(
      (counts['columns-differ'] ?? 0)
      + (counts['columns-projection:model-more'] ?? 0)
      + (counts['columns-projection:gold-more'] ?? 0),
    ).toBe(81);
  });
});

describe('the archived table each older attribution is reproduced from', () => {
  const path = join(import.meta.dirname, '..', 'eval', 'baseline', 'spider4sparql-failures-338.json');

  it('still holds the 550-reading buckets, so an old attribution can be re-run', () => {
    // The committed table moves forward with each reading, which would make the previous round's
    // per-bucket numbers irreproducible. The archive is why they are not: `--before` this file and
    // `--after` the round-339 verdicts is the ablation the ledger records.
    const table = readDissection(JSON.parse(readFileSync(path, 'utf8'))) as Dissection;
    const counts = Object.fromEntries(table.buckets.map((tally) => [tally.bucket, tally.count]));
    expect(counts).toMatchObject({ equal: 550, 'answer-would-not-run:bare-hash': 52, 'answer-returned-nothing': 126 });
    expect(table.assignments).toHaveLength(table.asked);
  });

  it('keeps the round-339 table beside the round-340 one, because the empty turn moved it', () => {
    // The table this repository shipped before the empty turn is not history to be overwritten: the
    // difference between the two is the turn's own footprint, and a 630 that cannot be taken apart
    // against a 636 is a number with no mechanism behind it. 24 answers replaced, 22 gained, 10 lost.
    const path339 = join(import.meta.dirname, '..', 'eval', 'baseline', 'spider4sparql-failures-339.json');
    const table = readDissection(JSON.parse(readFileSync(path339, 'utf8'))) as Dissection;
    const counts = Object.fromEntries(table.buckets.map((tally) => [tally.bucket, tally.count]));
    expect(counts).toMatchObject({
      equal: 636,
      'answer-would-not-run:other': 4,
      'answer-returned-nothing': 74,
      'columns-differ': 70,
      'row-count-differs': 75,
      'duplicates-differ': 6,
      'values-differ': 101,
      'gold-would-not-run': 6,
      'graph-unreadable': 62,
    });
    expect(table.assignments).toHaveLength(table.asked);
    expect(table.asked).toBe(1034);
  });
});
