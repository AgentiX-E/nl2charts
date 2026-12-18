import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { splitDigest } from '../eval/nvbench2/arm.js';
import type { SplitRow } from '../eval/nvbench2/check.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';
import { main, parseArgs, parseArtifact, repairArtifact } from '../eval/nvbench2/repair.js';

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'nvbench2-repair-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const TYPES: Readonly<Record<string, FieldTypes>> = {
  'a.csv': { name: 'category', amount: 'quantitative' },
};

const GROUPED = {
  mark: 'bar',
  encoding: { x: { field: 'name' }, y: { aggregate: 'count' }, color: { field: 'amount' } },
};
const DRAFT = { mark: 'bar', encoding: { x: { field: 'name' }, y: { aggregate: 'count' } } };
const GOLD = { mark: 'bar', encoding: { x: { field: 'name' }, y: { field: 'amount' } } };
const WRONG = { mark: 'line', encoding: { x: { field: 'name' }, y: { field: 'amount' } } };

function rowsOf(): SplitRow[] {
  const question = 'count of rows by name and amount';
  return [
    { index: 0, csv: 'a.csv', question, golds: [GROUPED], columns: ['name', 'amount'], examples: {}, counts: {} },
    { index: 1, csv: 'a.csv', question, golds: [GROUPED], columns: ['name', 'amount'], examples: {}, counts: {} },
    { index: 2, csv: 'a.csv', question: 'how much per name', golds: [GOLD], columns: ['name', 'amount'], examples: {}, counts: {} },
  ];
}

const base = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const rows = rowsOf();
  return {
    split: 'test',
    model: 'deepseek-reasoner',
    k: 3,
    ask: 3,
    promptVersion: 1,
    rules: ['count', 'corpus', 'corpus2'],
    maxTokens: 900,
    questions: 3,
    asked: 3,
    produced: 2,
    replayed: 0,
    unparsed: 0,
    truncated: 1,
    failed: 1,
    failureCodes: { NL2C_E_LLM_UNAVAILABLE: 1 },
    samples: [
      { csv: 'a.csv', question: rows[0]!.question, predictions: [DRAFT], golds: [GROUPED] },
      { csv: 'a.csv', question: rows[1]!.question, predictions: [], golds: [GROUPED] },
      { csv: 'a.csv', question: rows[2]!.question, predictions: [WRONG], golds: [GOLD] },
    ],
    cost: { calls: 3, promptTokens: 300, completionTokens: 100, yuan: 1.5 },
    digest: splitDigest(rows),
    ...overrides,
  };
};

const patch = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const rows = rowsOf();
  return {
    split: 'test',
    model: 'deepseek-reasoner',
    k: 3,
    ask: 3,
    promptVersion: 1,
    rules: ['count', 'corpus', 'corpus2'],
    constraints: [],
    maxTokens: 2600,
    questions: 1,
    asked: 1,
    only: [1],
    produced: 1,
    replayed: 0,
    unparsed: 0,
    truncated: 0,
    failed: 0,
    samples: [
      { csv: 'a.csv', question: rows[1]!.question, predictions: [DRAFT], golds: [GROUPED] },
    ],
    cost: { calls: 1, promptTokens: 100, completionTokens: 40, yuan: 0.5 },
    digest: splitDigest(rows),
    ...overrides,
  };
};

describe('repairArtifact', () => {
  it('fills the empty rows from a scoped patch and applies the shipped constraints once to every row', () => {
    const rows = rowsOf();
    const report = repairArtifact({ base: base(), patch: patch(), rows, types: TYPES });
    expect(report.questions).toBe(3);
    expect(report.asked).toBe(3);
    expect(report.produced).toBe(3);
    expect(report.failed).toBe(0);
    expect(report.truncated).toBe(0);
    expect(report.unparsed).toBe(0);
    expect(report.maxTokens).toBe(2600);
    expect(report.rules).toEqual(['count', 'corpus', 'corpus2']);
    expect(report.constraints).toEqual(['count-group-color']);
    expect(report.reading.questions).toBe(3);
    expect(report.reading.f1['3']).toBeCloseTo(2 / 3, 10);
    expect(report.perQuestion.f1['3']).toHaveLength(3);
    expect(report.diagnostic.predictions).toBe(3);
    expect(report.facts.questions).toBe(3);
    expect(report.digest).toBe(splitDigest(rows));
    // Row 0 was answered before the repair and row 1 by the patch; both drafts become the grouped
    // count once `count-group-color` runs, so both hit the same gold. Row 2 stays a miss.
    expect(report.samples[0]?.predictions).toEqual([GROUPED]);
    expect(report.samples[1]?.predictions).toEqual([GROUPED]);
    expect(report.samples[2]?.predictions).toEqual([WRONG]);
    expect(report.samples[1]?.labels).toEqual([{ equal: true, first: null }]);
    expect(report.repair).toEqual({
      constraints: ['count-group-color'],
      reasked: 1,
      answeredBefore: 2,
      base: {
        asked: 3,
        failed: 1,
        truncated: 1,
        cost: { calls: 3, promptTokens: 300, completionTokens: 100, yuan: 1.5 },
      },
      patch: {
        asked: 1,
        failed: 0,
        truncated: 0,
        cost: { calls: 1, promptTokens: 100, completionTokens: 40, yuan: 0.5 },
      },
    });
    // The merged artifact covers every row, so its cost must be the spend of both dispatches:
    // the frozen base answered 751 rows and the scoped patch answered the rows the base left empty.
    expect(report.cost).toEqual({ calls: 4, promptTokens: 400, completionTokens: 140, yuan: 2 });
    expect('only' in report).toBe(false);
    expect('failureCodes' in report).toBe(false);
  });

  it('carries the patch failure codes and tolerates a patch that reports neither cost nor maxTokens', () => {
    const rows = rowsOf();
    const report = repairArtifact({
      base: base(),
      patch: patch({
        failureCodes: { NL2C_E_LLM_TRUNCATED: 1, NL2C_E_LLM_UNAVAILABLE: 0 },
        cost: undefined,
        maxTokens: undefined,
        truncated: 1,
        failed: 1,
      }),
      rows,
      types: TYPES,
    });
    expect(report.failureCodes).toEqual({ NL2C_E_LLM_TRUNCATED: 1 });
    expect(report.repair.patch).toEqual({
      asked: 1,
      failed: 1,
      truncated: 1,
      failureCodes: { NL2C_E_LLM_TRUNCATED: 1 },
      cost: { calls: 0, promptTokens: 0, completionTokens: 0 },
    });
    // A patch that reports no cost contributes zeros; the base's spend is still the spend the
    // artifact carries, and no yuan appears for the unknown patch beyond the base's own total.
    expect(report.cost).toEqual({ calls: 3, promptTokens: 300, completionTokens: 100, yuan: 1.5 });
    expect('maxTokens' in report).toBe(false);
    expect(report.failed).toBe(1);
  });

  it('keeps the patch price when only the patch reported one', () => {
    const rows = rowsOf();
    const report = repairArtifact({
      base: base({ cost: undefined }),
      patch: patch(),
      rows,
      types: TYPES,
    });
    expect(report.cost).toEqual({ calls: 1, promptTokens: 100, completionTokens: 40, yuan: 0.5 });
    expect(report.repair.base.cost).toEqual({ calls: 0, promptTokens: 0, completionTokens: 0 });
  });

  it('leaves yuan out when neither the base nor the patch priced the run', () => {
    const rows = rowsOf();
    const report = repairArtifact({
      base: base({ cost: undefined }),
      patch: patch({ cost: undefined }),
      rows,
      types: TYPES,
    });
    expect(report.cost).toEqual({ calls: 0, promptTokens: 0, completionTokens: 0 });
    expect('yuan' in report.cost).toBe(false);
    expect(report.repair.base.cost).toEqual({ calls: 0, promptTokens: 0, completionTokens: 0 });
    expect(report.repair.patch.cost).toEqual({ calls: 0, promptTokens: 0, completionTokens: 0 });
  });

  it('prices a malformed cost block as zeros and repairs a table with no type map', () => {
    const rows = rowsOf();
    const report = repairArtifact({
      base: base(),
      patch: patch({ cost: { calls: 'many', yuan: 'free' } }),
      rows,
      types: TYPES,
    });
    expect(report.cost).toEqual({ calls: 3, promptTokens: 300, completionTokens: 100, yuan: 1.5 });

    const untabled: SplitRow[] = [
      { ...rows[2]!, csv: 'untabled.csv', question: 'how much per name', golds: [GOLD] },
    ];
    const noTypes = repairArtifact({
      base: base({
        asked: 1,
        digest: splitDigest(untabled),
        samples: [{ csv: 'untabled.csv', question: 'how much per name', predictions: [], golds: [GOLD] }],
      }),
      patch: patch({
        asked: 1,
        only: [0],
        digest: splitDigest(untabled),
        samples: [{ csv: 'untabled.csv', question: 'how much per name', predictions: [GOLD], golds: [GOLD] }],
      }),
      rows: untabled,
      types: {},
    });
    expect(noTypes.reading.f1['3']).toBe(1);
  });

  it('refuses a patch whose instrument is not the base instrument', () => {
    const rows = rowsOf();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ model: 'other-model' }, /model/],
      [{ split: 'dev' }, /split/],
      [{ rules: ['count'] }, /rules/],
      [{ k: 5 }, /k/],
      [{ ask: 5 }, /ask/],
      [{ promptVersion: 2 }, /promptVersion/],
      [{ constraints: ['count-group-color'] }, /constraints none/],
    ];
    for (const [override, pattern] of cases) {
      expect(() => repairArtifact({ base: base(), patch: patch(override), rows, types: TYPES })).toThrow(pattern);
    }
  });

  it('refuses a base that does not belong to the split it claims', () => {
    const rows = rowsOf();
    expect(() => repairArtifact({ base: base({ digest: 'deadbeef' }), patch: patch(), rows, types: TYPES }))
      .toThrow(/digest/);
    expect(() => repairArtifact({ base: base({ digest: undefined }), patch: patch(), rows: rows.slice(0, 2), types: TYPES }))
      .toThrow(/samples for 2 rows/);
    const movedRows = rowsOf();
    movedRows[1] = { ...movedRows[1]!, question: 'another question' };
    expect(() => repairArtifact({ base: base({ digest: undefined }), patch: patch(), rows: movedRows, types: TYPES }))
      .toThrow(/does not align with row 1/);
    const answered = base({
      asked: 1,
      digest: undefined,
      samples: [{ csv: 'a.csv', question: rows[0]!.question, predictions: [DRAFT], golds: [GROUPED] }],
    });
    expect(() => repairArtifact({ base: answered, patch: patch(), rows: [rows[0]!], types: TYPES }))
      .toThrow(/no empty rows/);
  });

  it('refuses a patch whose scope is missing, unsorted, or not the base empty rows', () => {
    const rows = rowsOf();
    expect(() => repairArtifact({ base: base(), patch: patch({ only: undefined }), rows, types: TYPES }))
      .toThrow(/scope/);
    expect(() => repairArtifact({ base: base(), patch: patch({ only: [1, 1] }), rows, types: TYPES }))
      .toThrow(/sorted/);
    expect(() => repairArtifact({ base: base(), patch: patch({ only: [2] }), rows, types: TYPES }))
      .toThrow(/does not match/);
    const row1 = { csv: 'a.csv', question: rows[1]!.question, predictions: [DRAFT], golds: [GROUPED] };
    expect(() => repairArtifact({ base: base(), patch: patch({ asked: 2, only: [1], samples: [row1, row1] }), rows, types: TYPES }))
      .toThrow(/samples for 1 scoped questions/);
  });

  it('refuses malformed base and patch shapes instead of trusting them', () => {
    const rows = rowsOf();
    const sample = (base().samples as Record<string, unknown>[])[0]!;
    const malformed: [unknown, RegExp][] = [
      ['nope', /expected an object/],
      [{ ...base(), model: 7 }, /model must be a string/],
      [{ ...base(), split: 7 }, /split must be a string/],
      [{ ...base(), k: 0 }, /k must be a positive whole number/],
      [{ ...base(), ask: 0 }, /ask must be a positive whole number/],
      [{ ...base(), promptVersion: 'v1' }, /promptVersion must be a number/],
      [{ ...base(), rules: ['count', 7] }, /rules must be a list of strings/],
      [{ ...base(), constraints: ['ok', 7] }, /constraints must be a list of strings/],
      [{ ...base(), samples: 'none' }, /samples must be a list/],
      [{ ...base(), asked: 2 }, /says asked 2 but carries 3 samples/],
      [{ ...base(), samples: [7] }, /sample 0 must be an object/],
      [{ ...base(), samples: [{ ...sample, csv: 7 }] }, /sample 0 needs a csv string/],
      [{ ...base(), samples: [{ ...sample, question: 7 }] }, /sample 0 needs a question string/],
      [{ ...base(), samples: [{ ...sample, predictions: 'x' }] }, /sample 0 predictions must be a list of chart objects/],
      [{ ...base(), samples: [{ ...sample, predictions: [7] }] }, /sample 0 predictions must be a list of chart objects/],
      [{ ...base(), samples: [{ ...sample, golds: 'x' }] }, /sample 0 golds must be a list/],
      [{ ...base(), samples: [{ ...sample, golds: [7] }] }, /sample 0 golds must be a list of chart objects/],
      [{ ...base(), failureCodes: 'x' }, /failureCodes must be an object/],
      [{ ...base(), failureCodes: { A: 'x' } }, /failureCodes must count positive numbers/],
      [{ ...base(), failureCodes: { A: -1 } }, /failureCodes must count positive numbers/],
      [{ ...base(), maxTokens: 0 }, /maxTokens must be a positive whole number/],
      [{ ...base(), asked: 'x' }, /asked must be a number/],
      [{ ...base(), only: 'x' }, /only must be a list of question indices/],
      [{ ...base(), only: [1, 'x'] }, /only must be a list of question indices/],
      [{ ...base(), digest: 7 }, /digest must be a string/],
    ];
    for (const [raw, pattern] of malformed) {
      expect(() => repairArtifact({ base: raw, patch: patch(), rows, types: TYPES })).toThrow(pattern);
    }
    // `failureCodes` drops a zero count rather than keeping an entry that says nothing.
    const filtered = parseArtifact(base({ failureCodes: { A: 0, B: 2 } }), 'base');
    expect(filtered.failureCodes).toEqual({ B: 2 });
    // A patch is parsed by the same rules and its label appears in the message.
    expect(() => repairArtifact({ base: base(), patch: 'nope', rows, types: TYPES })).toThrow(/^patch:/);
  });
});

describe('CLI', () => {
  it('parses the documented flags and refuses anything missing or unknown', () => {
    expect(parseArgs(['--base', 'b.json', '--patch', 'p.json', '--out', 'o.json'])).toEqual({
      base: 'b.json',
      patch: 'p.json',
      out: 'o.json',
      cache: 'eval/.cache/nvbench2',
      split: 'test',
    });
    expect(parseArgs(['--base', 'b.json', '--patch', 'p.json', '--out', 'o.json', '--cache', 'c', '--split', 'dev']))
      .toEqual({ base: 'b.json', patch: 'p.json', out: 'o.json', cache: 'c', split: 'dev' });
    expect(() => parseArgs([])).toThrow(/--base <artifact> is required/);
    expect(() => parseArgs(['--base'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--base', 'b.json'])).toThrow(/--patch <artifact> is required/);
    expect(() => parseArgs(['--base', 'b.json', '--patch', 'p.json'])).toThrow(/--out <path> is required/);
    expect(() => parseArgs(['--patch', 'p.json', '--out', 'o.json'])).toThrow(/--base <artifact> is required/);
    expect(() => parseArgs(['--bogus', 'x'])).toThrow(/bad argument/);
  });

  function writeInputs(dir: string, patchOverrides: Record<string, unknown> = {}): { basePath: string; patchPath: string; out: string; cache: string } {
    const basePath = join(dir, 'base.json');
    const patchPath = join(dir, 'patch.json');
    const out = join(dir, 'out', 'repaired.json');
    const rows = rowsOf();
    const entries = rows.map((row) => ({
      csv_file: row.csv,
      nl_query: row.question,
      gold_answer: JSON.stringify(row.golds),
      table_schema: JSON.stringify({ table_columns: ['name', 'amount'], column_examples: { name: ['a'], amount: [1] } }),
      steps: [],
    }));
    writeFileSync(join(dir, 'test.json'), JSON.stringify(entries));
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: { 'a.csv': TYPES['a.csv'] } }));
    writeFileSync(basePath, JSON.stringify(base()));
    writeFileSync(patchPath, JSON.stringify(patch(patchOverrides)));
    return { basePath, patchPath, out, cache: dir };
  }

  it('writes the repaired artifact and logs its reading', () => {
    const dir = scratch();
    const inputs = writeInputs(dir);
    const lines: string[] = [];
    const code = main(['--base', inputs.basePath, '--patch', inputs.patchPath, '--out', inputs.out, '--cache', inputs.cache], (line) => lines.push(line));
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(inputs.out, 'utf8')) as {
      reading: { f1: Record<string, number> };
      repair: { reasked: number };
      failed: number;
      asked: number;
    };
    expect(written.reading.f1['3']).toBeCloseTo(2 / 3, 10);
    expect(written.repair.reasked).toBe(1);
    expect(written.failed).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('nvbench2 repair: 3 questions, reasked 1, F1@3 66.67%, failed 0');
  });

  it('returns 3 above the failed share a reading tolerates, after writing the artifact', () => {
    const dir = scratch();
    const inputs = writeInputs(dir, {
      failed: 1,
      truncated: 1,
      samples: [{ csv: 'a.csv', question: rowsOf()[1]!.question, predictions: [], golds: [GROUPED] }],
    });
    const lines: string[] = [];
    const code = main(['--base', inputs.basePath, '--patch', inputs.patchPath, '--out', inputs.out, '--cache', inputs.cache], (line) => lines.push(line));
    expect(code).toBe(3);
    const written = JSON.parse(readFileSync(inputs.out, 'utf8')) as { failed: number };
    expect(written.failed).toBe(1);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('failed to answer');
  });

  it('logs to the console when no logger is passed', () => {
    const dir = scratch();
    const inputs = writeInputs(dir);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main(['--base', inputs.basePath, '--patch', inputs.patchPath, '--out', inputs.out, '--cache', inputs.cache])).toBe(0);
      expect(spy.mock.calls).toHaveLength(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain('nvbench2 repair:');
    } finally {
      spy.mockRestore();
    }
  });
});
