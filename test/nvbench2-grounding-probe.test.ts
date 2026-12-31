import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorMessage, main, parseArgs, probeOf, summaryLine } from '../eval/nvbench2/grounding-probe.js';
import type { SplitRow } from '../eval/nvbench2/check.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';

function row(index: number, csv: string, question: string, columns: string[], golds: unknown[]): SplitRow {
  return { index, csv, question, golds, columns, examples: {}, counts: {} };
}

const TYPES: Readonly<Record<string, FieldTypes>> = {
  'a.csv': { authorder: 'quantitative', paperid: 'quantitative', instid: 'quantitative' },
  'b.csv': { region: 'category', sales: 'quantitative', extra: 'category' },
  'c.csv': { region: 'category', sales: 'quantitative', extra: 'category' },
};

const AUTH_QUESTION = 'The average author order is displayed in a line chart for authors with an order of 2 or higher.';

const ROWS: SplitRow[] = [
  row(0, 'a.csv', AUTH_QUESTION, ['authorder', 'paperid', 'instid'], [
    { mark: 'line', encoding: { y: { field: 'authorder', aggregate: 'mean' }, x: { field: 'paperid' } }, transform: [{ filter: { field: 'authorder', gte: 2 } }] },
    { mark: 'line', encoding: { y: { field: 'authorder', aggregate: 'mean' }, x: { field: 'instid' } }, transform: [{ filter: { field: 'authorder', gte: 2 } }] },
  ]),
  row(1, 'b.csv', 'average region by year', ['region', 'sales', 'extra'], [
    { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } },
    { mark: 'line', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { aggregate: 'count' } }, transform: [{ filter: { field: 'region', oneOf: ['A'] } }] },
  ]),
  row(2, 'c.csv', 'average sales by region above 10 for extra', ['region', 'sales', 'extra'], [
    { mark: 'line', encoding: { x: { field: 'region', bin: { maxbins: 10 } }, y: { field: 'sales', aggregate: 'mean' } } },
  ]),
  row(3, 'd.csv', 'x', ['solo'], [null, { mark: 'bar', encoding: { x: { aggregate: 'count' } } }]),
  row(4, 'e.csv', 'x', [], [{}]),
];

describe('grounding probe — corpus statistics without a call', () => {
  const report = probeOf('dev', ROWS, TYPES);

  it('counts questions, golds and gold field encodings', () => {
    expect(report.split).toBe('dev');
    expect(report.questions).toBe(5);
    expect(report.golds).toBe(7);
    expect(report.goldFieldEncodings).toBe(8);
    expect(report.emptySchema).toBe(1);
  });

  it('measures mention rates by evidence strength', () => {
    expect(report.goldFields).toEqual({ total: 6, matched: 4, rate: 0.6667 });
    expect(report.mention.exactOrValue).toEqual({ total: 8, matched: 4, rate: 0.5 });
    expect(report.mention.tokenOrBetter).toEqual({ total: 8, matched: 4, rate: 0.5 });
    expect(report.mention.any).toEqual({ total: 8, matched: 6, rate: 0.75 });
  });

  it('measures where a gold field ranks in its channel and how often types agree', () => {
    expect(report.channelRank.top1).toEqual({ total: 8, matched: 5, rate: 0.625 });
    expect(report.channelRank.top3).toEqual({ total: 8, matched: 8, rate: 1 });
    expect(report.typeCompat).toEqual({ total: 8, matched: 8, rate: 1 });
  });

  it('counts unused columns that the question mentions anyway', () => {
    expect(report.unusedColumns).toEqual({ total: 4, matched: 1, rate: 0.25 });
  });

  it('counts cue agreement for aggregate, mark, bin, group-by and filter', () => {
    expect(report.cues.aggregate).toEqual({ total: 6, matched: 3, cueAbsent: 1, mismatched: 2 });
    expect(report.cues.mark).toEqual({ total: 7, matched: 3, cueAbsent: 3, mismatched: 1 });
    expect(report.cues.bin).toEqual({ goldBinned: 2, cueBin: 1, matched: 1 });
    expect(report.cues.groupBy).toEqual({ cueGroupBy: 2, goldUsesTwoFields: 1 });
    expect(report.cues.filter).toEqual({ cueFilter: 2, goldFiltered: 1 });
  });

  it('summarises a split in one line', () => {
    const line = summaryLine(report);
    expect(line).toContain('nvbench2 grounding probe [dev]');
    expect(line).toContain('goldFields mentioned 4/6 (66.67%)');
    expect(line).toContain('unused mentioned 25.00%');
  });
});

describe('grounding probe — CLI', () => {
  it('parses flags, defaults and refuses malformed arguments', () => {
    expect(parseArgs([])).toEqual({ split: 'both' });
    expect(parseArgs(['--split', 'test', '--cache', '/tmp/c', '--out', '/tmp/o'])).toEqual({ split: 'test', cache: '/tmp/c', out: '/tmp/o' });
    expect(parseArgs(['--split', 'dev'])).toEqual({ split: 'dev' });
    expect(() => parseArgs(['--nope', 'x'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--split'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--split', 'prod'])).toThrow(/split must be dev, test or both/);
  });

  it('measures a cached split and writes the report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvprobe-'));
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    const entry = {
      csv_file: 'a.csv',
      nl_query: AUTH_QUESTION,
      table_schema: JSON.stringify({ table_columns: ['authorder', 'paperid'], column_examples: { authorder: [1, 1.5, 3] }, unique_value_counts: { authorder: 3 } }),
      gold_answer: JSON.stringify([
        { mark: 'line', encoding: { y: { field: 'authorder', aggregate: 'mean' }, x: { field: 'paperid' } } },
      ]),
    };
    const split = JSON.stringify([entry]);
    writeFileSync(join(dir, 'dev.json'), split);
    writeFileSync(join(dir, 'test.json'), split);
    const out = join(dir, 'report.json');
    const lines: string[] = [];
    expect(main(['--split', 'dev', '--cache', dir, '--out', out], (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('nvbench2 grounding probe [dev]');
    const both: string[] = [];
    expect(main(['--cache', dir], (line) => both.push(line))).toBe(0);
    expect(both).toHaveLength(2);
    expect(main(['--split', 'dev', '--cache', dir])).toBe(0);
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
  });

  it('reports bad arguments and a cold cache with exit code 2', () => {
    const lines: string[] = [];
    expect(main(['--nope', 'x'], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('bad argument');
    const empty = mkdtempSync(join(tmpdir(), 'nvprobe-cold-'));
    const coldLines: string[] = [];
    expect(main(['--cache', empty], (line) => coldLines.push(line))).toBe(2);
    expect(coldLines[0]).toContain('metadata is cold');
    writeFileSync(join(empty, 'metadata.json'), JSON.stringify({ types: TYPES }));
    const splitLines: string[] = [];
    expect(main(['--split', 'test', '--cache', empty], (line) => splitLines.push(line))).toBe(2);
    expect(splitLines[0]).toContain('split is cold');
  });
});
