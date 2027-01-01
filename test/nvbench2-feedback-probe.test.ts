import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  applyFixes,
  errorMessage,
  loadArtifact,
  main,
  parseArgs,
  probeFeedback,
  summaryLine,
  type FeedbackSample,
} from '../eval/nvbench2/feedback-probe.js';
import type { SplitRow } from '../eval/nvbench2/check.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';
import type { ChartDraft, Fix } from '../eval/nvbench2/core/types.js';

function row(index: number, csv: string, question: string, columns: string[], golds: unknown[]): SplitRow {
  return { index, csv, question, golds, columns, examples: {}, counts: {} };
}

const TYPES: Readonly<Record<string, FieldTypes>> = {
  'a.csv': { sales: 'quantitative', region: 'category', year: 'quantitative' },
  'b.csv': { sales: 'quantitative', region: 'category', extra: 'category' },
  'c.csv': { sales: 'quantitative', region: 'category' },
  'd.csv': { x: 'quantitative' },
};

const GOLD_A = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } };
const GOLD_B = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
const GOLD_C = { mark: 'line', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };

const ROWS: SplitRow[] = [
  row(0, 'a.csv', 'average sales by region', ['sales', 'region', 'year'], [GOLD_A]),
  row(1, 'b.csv', 'average sales by region', ['sales', 'region', 'extra'], [GOLD_B]),
  row(2, 'c.csv', 'show sales by region', ['sales', 'region'], [GOLD_C]),
  row(3, 'c.csv', 'show sales by region', ['sales', 'region'], [GOLD_C]),
  row(4, 'd.csv', 'show x', ['x'], []),
  row(5, 'b.csv', 'average sales by region', ['sales', 'region', 'extra'], [GOLD_B]),
];

const SAMPLES: FeedbackSample[] = [
  {
    csv: 'a.csv',
    question: 'average sales by region',
    predictions: [
      GOLD_A,
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' }, color: { field: 'sales' } } },
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } },
    ],
    golds: [GOLD_A],
  },
  {
    csv: 'b.csv',
    question: 'average sales by region',
    predictions: [
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'nope' } } },
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'sum' } } },
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { field: 'sales' } } },
    ],
    golds: [GOLD_B],
  },
  {
    csv: 'c.csv',
    question: 'show sales by region',
    predictions: [
      { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' } } },
      { mark: 'arc', encoding: { x: { field: 'region' }, y: { field: 'sales' } } },
      { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' } } },
    ],
    golds: [GOLD_C],
  },
  {
    csv: 'c.csv',
    question: 'show sales by region',
    predictions: [
      null,
      { mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' } } },
    ],
    golds: [GOLD_C],
  },
  { csv: 'd.csv', question: 'show x', predictions: [{ mark: 'bar', encoding: { x: { field: 'x' } } }], golds: [] },
  {
    csv: 'b.csv',
    question: 'average sales by region',
    predictions: [
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'sum' } } },
      { mark: 'line', encoding: { x: { field: 'region' }, color: { field: 'sales' } } },
      { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { aggregate: 'count' } } },
    ],
    golds: [GOLD_B],
  },
];

const REPORT = probeFeedback({ arm: 'fixture', split: 'dev', rows: ROWS, types: TYPES, samples: SAMPLES });

describe('nvbench2 feedback probe — the validator-feedback price on frozen predictions', () => {
  it('counts scored questions, hits and misses with empty-gold questions skipped', () => {
    expect(REPORT.arm).toBe('fixture');
    expect(REPORT.split).toBe('dev');
    expect(REPORT.k).toBe(3);
    expect(REPORT.questions).toBe(5);
    expect(REPORT.emptyGold).toBe(1);
    expect(REPORT.hits).toBe(1);
    expect(REPORT.misses).toBe(4);
  });

  it('classifies every top-k prediction into hard, warned, clean or unparseable', () => {
    expect(REPORT.predictions).toBe(14);
    expect(REPORT.unparseable).toBe(1);
    expect(REPORT.hardPredictions).toBe(6);
    expect(REPORT.warnedPredictions).toBe(1);
    expect(REPORT.cleanPredictions).toBe(6);
    expect(REPORT.hardPredictions + REPORT.warnedPredictions + REPORT.cleanPredictions + REPORT.unparseable).toBe(14);
    expect(REPORT.codes).toEqual({
      E_TYPE_CHANNEL: 3,
      E_DUPLICATE_FIELD: 2,
      E_UNKNOWN_FIELD: 1,
      W_AGG_UNGROUNDED: 1,
      E_AGG_ILLEGAL: 2,
    });
  });

  it('fires each trigger on both hits and misses where the rule applies', () => {
    expect(REPORT.triggers.anyHard).toEqual({ hits: 1, misses: 3, missesPp: 60 });
    expect(REPORT.triggers.allHard).toEqual({ hits: 0, misses: 1, missesPp: 20 });
    expect(REPORT.triggers.anyCode).toEqual({ hits: 1, misses: 2, missesPp: 40 });
    expect(REPORT.triggers.allCode).toEqual({ hits: 0, misses: 2, missesPp: 40 });
  });

  it('prices the deterministic repair and the misses no validator can see', () => {
    expect(REPORT.deterministicRepair).toEqual({ questionsWithFix: 2, recovered: 1, recoveredPp: 20 });
    expect(REPORT.invisibleMisses).toBe(1);
    expect(REPORT.invisibleMissesPp).toBe(20);
    expect(REPORT.emptyPredictionMisses).toBe(0);
  });

  it('defaults the arm split to an empty label and honours an explicit k', () => {
    const one = probeFeedback({ arm: 'one', rows: [ROWS[0] as SplitRow], types: TYPES, samples: [SAMPLES[0] as FeedbackSample], k: 1 });
    expect(one.split).toBe('');
    expect(one.k).toBe(1);
    expect(one.predictions).toBe(1);
  });

  it('refuses misaligned samples instead of reading another table schema', () => {
    expect(() => probeFeedback({ arm: 'x', rows: ROWS, types: TYPES, samples: SAMPLES.slice(0, 2) })).toThrow(/samples for 6 split rows/);
    const swapped = [{ ...SAMPLES[0], csv: 'b.csv' } as FeedbackSample, ...SAMPLES.slice(1)];
    expect(() => probeFeedback({ arm: 'x', rows: ROWS, types: TYPES, samples: swapped })).toThrow(/sample 0 is not the split row/);
  });

  it('counts a miss whose prediction list is empty', () => {
    const empty = probeFeedback({
      arm: 'empty',
      rows: [ROWS[2] as SplitRow],
      types: TYPES,
      samples: [{ csv: 'c.csv', question: 'show sales by region', predictions: [], golds: [GOLD_C] }],
    });
    expect(empty.misses).toBe(1);
    expect(empty.emptyPredictionMisses).toBe(1);
    expect(empty.predictions).toBe(0);
    expect(empty.invisibleMisses).toBe(0);
    expect(empty.triggers.anyHard).toEqual({ hits: 0, misses: 0, missesPp: 0 });
  });

  it('handles a split with no scored question and a table without recorded types', () => {
    const zero = probeFeedback({
      arm: 'zero',
      rows: [ROWS[4] as SplitRow],
      types: TYPES,
      samples: [{ csv: 'd.csv', question: 'show x', predictions: [], golds: [] }],
    });
    expect(zero.questions).toBe(0);
    expect(zero.emptyGold).toBe(1);
    expect(zero.triggers.anyHard).toEqual({ hits: 0, misses: 0, missesPp: 0 });
    expect(zero.invisibleMissesPp).toBe(0);

    const untyped = probeFeedback({
      arm: 'untyped',
      rows: [row(0, 'z.csv', 'show sales by region', ['sales', 'region'], [GOLD_C])],
      types: {},
      samples: [{
        csv: 'z.csv',
        question: 'show sales by region',
        predictions: [{ mark: 'point', encoding: { x: { field: 'region' }, y: { field: 'sales' } } }],
        golds: [GOLD_C],
      }],
    });
    expect(untyped.misses).toBe(1);
    expect(untyped.invisibleMisses).toBe(1);
  });

  it('reads the error message of an Error and of a thrown value', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('boom')).toBe('boom');
  });

  it('formats one summary line per arm', () => {
    const line = summaryLine(REPORT);
    expect(line).toContain('nvbench2 feedback probe [fixture]');
    expect(line).toContain('detRepair 1/2 (20.00pp)');
    expect(line).toContain('invisibleMisses 1 (20.00pp)');
  });
});

describe('nvbench2 feedback probe — deterministic fix application', () => {
  const chart: ChartDraft = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'nope' } } };

  it('replaces a field and drops a channel without mutating the input', () => {
    const replaced = applyFixes(chart, [{ kind: 'replace-field', channel: 'y', field: 'sales' }]);
    expect(replaced).toEqual({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    expect(chart).toEqual({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'nope' } } });
    const dropped = applyFixes(replaced, [{ kind: 'drop-channel', channel: 'y' }]);
    expect(dropped).toEqual({ mark: 'bar', encoding: { x: { field: 'region' } } });
  });

  it('adds a field on a channel that carried none and leaves missing-encoding charts alone', () => {
    const added = applyFixes({ mark: 'bar', encoding: { x: { field: 'region' } } }, [{ kind: 'add-field', channel: 'y', field: 'sales' }]);
    expect(added).toEqual({ mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } });
    const bare: ChartDraft = { mark: 'bar' };
    expect(applyFixes(bare, [{ kind: 'replace-field', channel: 'y', field: 'sales' } as Fix])).toEqual({ mark: 'bar' });
  });
});

describe('nvbench2 feedback probe — artifact loading and CLI', () => {
  it('loads a plain artifact and validates its shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fb-probe-'));
    const good = join(dir, 'a.json');
    writeFileSync(good, JSON.stringify({ split: 'dev', samples: [{ csv: 'a.csv', question: 'q', predictions: [], golds: [] }] }));
    expect(loadArtifact(good)).toEqual({ split: 'dev', samples: [{ csv: 'a.csv', question: 'q', predictions: [], golds: [] }] });

    const zipped = join(dir, 'b.json.gz');
    writeFileSync(zipped, gzipSync(JSON.stringify({ split: 'test', samples: [] })));
    expect(loadArtifact(zipped)).toEqual({ split: 'test', samples: [] });

    expect(() => loadArtifact(join(dir, 'missing.json'))).toThrow(/artifact not found/);
    const bad = (name: string, payload: unknown): (() => unknown) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(payload));
      return () => loadArtifact(path);
    };
    expect(bad('c.json', [])).toThrow(/not an object/);
    expect(bad('d.json', { split: 'train', samples: [] })).toThrow(/unknown split/);
    expect(bad('e.json', { split: 'dev' })).toThrow(/no samples list/);
    expect(bad('f.json', { split: 'dev', samples: [1] })).toThrow(/sample 0 is not an object/);
    expect(bad('g.json', { split: 'dev', samples: [{ csv: 1, question: 'q', predictions: [], golds: [] }] })).toThrow(/no csv or question/);
    expect(bad('h.json', { split: 'dev', samples: [{ csv: 'a', question: 'q', predictions: {}, golds: [] }] })).toThrow(/no predictions or golds list/);

    const withRules = join(dir, 'r.json');
    writeFileSync(withRules, JSON.stringify({ split: 'dev', rules: ['count', 'ranks'], samples: [] }));
    expect(loadArtifact(withRules)).toEqual({ split: 'dev', rules: ['count', 'ranks'], samples: [] });
    expect(bad('s.json', { split: 'dev', rules: 'count', samples: [] })).toThrow(/rules field/);
    expect(bad('t.json', { split: 'dev', rules: [1], samples: [] })).toThrow(/rules field/);
  });

  it('parses repeated arms and optional flags, refusing anything else', () => {
    expect(parseArgs(['--arm', 'chat=a.gz', '--arm', 'reasoner=b.gz', '--cache', 'c', '--out', 'o.json'])).toEqual({
      arms: [{ label: 'chat', path: 'a.gz' }, { label: 'reasoner', path: 'b.gz' }],
      cache: 'c',
      out: 'o.json',
    });
    expect(parseArgs(['--arm', 'chat=a.gz'])).toEqual({ arms: [{ label: 'chat', path: 'a.gz' }] });
    expect(() => parseArgs([])).toThrow(/at least one --arm/);
    expect(() => parseArgs(['--split', 'dev'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--arm'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--arm', 'chat'])).toThrow(/--arm takes/);
    expect(() => parseArgs(['--arm', '=a'])).toThrow(/--arm takes/);
    expect(() => parseArgs(['--arm', 'chat='])).toThrow(/--arm takes/);
  });

  it('runs the CLI end to end, writes the report and returns 2 on a cold cache', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fb-cli-'));
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ 'a.csv': TYPES['a.csv'] }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify([{
      csv_file: 'a.csv',
      nl_query: 'average sales by region',
      gold_answer: JSON.stringify([GOLD_A]),
      table_schema: JSON.stringify({ table_columns: ['sales', 'region', 'year'], column_examples: {} }),
    }]));
    const artifact = join(dir, 'arm.json');
    writeFileSync(artifact, JSON.stringify({ split: 'dev', samples: [SAMPLES[0]] }));
    const out = join(dir, 'out.json');
    const lines: string[] = [];
    const code = main(['--arm', `fixture=${artifact}`, '--cache', dir, '--out', out], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines[0]).toContain('nvbench2 feedback probe [fixture]: questions 1');
    const written = JSON.parse(readFileSync(out, 'utf8')) as { cache: string; arms: Array<{ arm: string; hits: number }> };
    expect(written.cache).toBe(dir);
    expect(written.arms[0]?.arm).toBe('fixture');
    expect(written.arms[0]?.hits).toBe(1);

    const coldDir = mkdtempSync(join(tmpdir(), 'fb-cold-'));
    const coldLines: string[] = [];
    const cold = main(['--arm', `fixture=${artifact}`, '--cache', coldDir], (line) => coldLines.push(line));
    expect(cold).toBe(2);
    expect(coldLines[0]).toContain('metadata is cold');

    writeFileSync(join(coldDir, 'metadata.json'), JSON.stringify({ 'a.csv': TYPES['a.csv'] }));
    const noSplit = main(['--arm', `fixture=${artifact}`, '--cache', coldDir], () => undefined);
    expect(noSplit).toBe(2);

    writeFileSync(join(coldDir, 'dev.json'), JSON.stringify([{
      csv_file: 'a.csv',
      nl_query: 'average sales by region',
      gold_answer: JSON.stringify([GOLD_A]),
      table_schema: JSON.stringify({ table_columns: ['sales', 'region', 'year'], column_examples: {} }),
    }]));
    expect(main(['--arm', `fixture=${artifact}`, '--cache', coldDir], () => undefined)).toBe(0);

    const printed = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(main(['--arm', `fixture=${artifact}`, '--cache', coldDir])).toBe(0);
      expect(printed).toHaveBeenCalled();
    } finally {
      printed.mockRestore();
    }
  });
});
