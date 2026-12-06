/**
 * The DPC re-ranking readout, driven through its entry points.
 *
 * The fixture is shaped like the artifact a credentialed arm writes: each case
 * carries the independent reference result (the "second paradigm"), the executed
 * SQL candidates with their real rows, and the SQL the shipped arm chose. The
 * instrument re-ranks the candidates by BS-F1 and reports the paired difference
 * against the shipped choice — a finding, never a claimed accuracy, until a
 * real run publishes the artifact.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  dpcLines,
  dpcProblems,
  dpcTable,
  cli,
  isDpcCase,
  isEntry,
  main,
  readDpcArtifact,
  rankCase,
  runDpc,
  writeDpcArtifact,
} from '../eval/bird/dpc.js';
import type { DpcArtifact, DpcCase } from '../eval/bird/dpc.js';

const ROOT = process.cwd();

function dpcCase(overrides: Partial<DpcCase> = {}): DpcCase {
  return {
    id: '1',
    reference: [[1, 'a']],
    candidates: [
      { sql: 'SELECT 1, "a"', rows: [[1, 'a']], correct: true },
      { sql: 'SELECT 2', rows: [[2]], correct: false },
    ],
    shipped: 'SELECT 2',
    ...overrides,
  };
}

function artifact(cases: readonly DpcCase[]): DpcArtifact {
  return {
    kind: 'bird-dpc',
    dataset: 'bird-mini-dev',
    recordedAt: '2026-12-05',
    cases: [...cases],
  };
}

describe('isDpcCase', () => {
  it('accepts a well-formed case', () => {
    expect(isDpcCase(dpcCase())).toBe(true);
  });

  it.each([
    ['missing id', { reference: [], candidates: [], shipped: '' }],
    ['non-array reference', { id: '1', reference: 'x', candidates: [], shipped: '' }],
    ['non-array candidates', { id: '1', reference: [], candidates: 'x', shipped: '' }],
    ['non-string shipped', { id: '1', reference: [], candidates: [], shipped: 3 }],
  ])('rejects %s', (_name, value) => {
    expect(isDpcCase(value)).toBe(false);
  });

  it('rejects null and non-objects', () => {
    expect(isDpcCase(null)).toBe(false);
    expect(isDpcCase(42)).toBe(false);
  });

  it('rejects a case whose reference holds a non-array row', () => {
    // A reference must be a set of rows. A scalar element would reach
    // rowSimilarity as a "row", where Math.max(undefined, n) is NaN and the
    // resulting NaN f1 silently makes rankCandidates keep the first candidate.
    expect(isDpcCase(dpcCase({ reference: [1, 2, 3] as never }))).toBe(false);
    expect(isDpcCase(dpcCase({ reference: [null] as never }))).toBe(false);
  });

  it('rejects a candidate whose rows hold a non-array row', () => {
    expect(
      isDpcCase(
        dpcCase({
          candidates: [{ sql: 'SELECT 1', rows: [1, 2] as never, correct: true }],
        }),
      ),
    ).toBe(false);
  });

  it('still accepts a well-formed nested-row case', () => {
    expect(
      isDpcCase(
        dpcCase({
          reference: [
            [1, 'a'],
            [2, 'b'],
          ],
          candidates: [{ sql: 'SELECT 1, "a"', rows: [[1, 'a']], correct: true }],
        }),
      ),
    ).toBe(true);
  });

  it.each([
    ['a null candidate', [null]],
    ['a scalar candidate', [42]],
    ['a candidate with a non-string sql', [{ sql: 7, rows: [], correct: true }]],
    ['a candidate with non-array rows', [{ sql: 'SELECT 1', rows: 'x', correct: true }]],
    ['a candidate with a non-boolean correct', [{ sql: 'SELECT 1', rows: [], correct: 'yes' }]],
  ])('rejects %s', (_name, candidates) => {
    expect(isDpcCase(dpcCase({ candidates: candidates as never }))).toBe(false);
  });
});

describe('rankCase', () => {
  it('picks the candidate whose rows agree with the reference', () => {
    const row = rankCase(dpcCase());
    expect(row.chosen).toBe('SELECT 1, "a"');
    expect(row.dpcCorrect).toBe(true);
    expect(row.shippedCorrect).toBe(false);
    expect(row.gain).toBe(1);
  });

  it('reports a loss when DPC displaces a correct shipped choice', () => {
    // The reference favors the wrong candidate: it looks like the answer but the
    // judge scored it wrong, while the shipped statement was correct. DPC loses.
    const row = rankCase(
      dpcCase({
        shipped: 'SELECT 1, "a"',
        reference: [[2]],
        candidates: [
          { sql: 'SELECT 1, "a"', rows: [[1, 'a']], correct: true },
          { sql: 'SELECT 2', rows: [[2]], correct: false },
        ],
      }),
    );
    expect(row.chosen).toBe('SELECT 2');
    expect(row.gain).toBe(-1);
  });

  it('reports zero when DPC and the shipped choice agree on correctness', () => {
    const row = rankCase(
      dpcCase({
        shipped: 'SELECT 1, "a"',
      }),
    );
    expect(row.gain).toBe(0);
  });

  it('marks a case undecidable when no candidate is correct', () => {
    const row = rankCase(
      dpcCase({
        candidates: [
          { sql: 'a', rows: [[9]], correct: false },
          { sql: 'b', rows: [[8]], correct: false },
        ],
      }),
    );
    expect(row.dpcCorrect).toBe(false);
  });

  it('handles an empty reference without throwing', () => {
    const row = rankCase(dpcCase({ reference: [] }));
    expect(row.chosen).toBeTypeOf('string');
  });

  it('throws on a case with no candidates', () => {
    expect(() => rankCase(dpcCase({ candidates: [] }))).toThrow();
  });

  it('breaks a tie toward the earliest candidate, matching the core', () => {
    const row = rankCase(
      dpcCase({
        reference: [[1]],
        shipped: 'second',
        candidates: [
          { sql: 'first', rows: [[1]], correct: false },
          { sql: 'second', rows: [[1]], correct: true },
        ],
      }),
    );
    expect(row.chosen).toBe('first');
  });
});

describe('artifact io', () => {
  it('round-trips an artifact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dpc-'));
    const path = join(dir, 'artifact.json');
    const a = artifact([dpcCase()]);
    writeFileSync(path, JSON.stringify(a));
    expect(readDpcArtifact(path)).toEqual(a);
  });

  it('writes a readout artifact with the expected shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dpc-'));
    const path = join(dir, 'readout.json');
    writeDpcArtifact(path, runDpc(artifact([dpcCase()])));
    expect(JSON.parse(readFileSync(path, 'utf8')).net).toBe(1);
  });

  it('refuses an artifact with no cases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dpc-'));
    const path = join(dir, 'empty.json');
    writeFileSync(path, JSON.stringify(artifact([])));
    expect(() => readDpcArtifact(path)).toThrow(/no cases/);
  });

  it('refuses an artifact with a malformed case', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dpc-'));
    const path = join(dir, 'bad.json');
    const bad = artifact([dpcCase()]);
    (bad.cases as DpcCase[])[0] = { id: 1 } as unknown as DpcCase;
    writeFileSync(path, JSON.stringify(bad));
    expect(() => readDpcArtifact(path)).toThrow(/malformed/);
  });

  it('refuses an artifact with no cases array at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dpc-'));
    const path = join(dir, 'nocases.json');
    writeFileSync(path, JSON.stringify({ kind: 'bird-dpc' }));
    expect(() => readDpcArtifact(path)).toThrow(/no cases array/);
  });

  it('identifies the entry point by file URL and rejects other callers', () => {
    const url = pathToFileURL('/workspace/nl2charts/eval/bird/dpc.ts').href;
    expect(isEntry('/workspace/nl2charts/eval/bird/dpc.ts', url)).toBe(true);
    expect(isEntry(undefined, url)).toBe(false);
    expect(isEntry('/other/file.ts', url)).toBe(false);
  });
});

describe('runDpc + reporting', () => {
  const cases = [
    dpcCase({ id: 'win', shipped: 'SELECT 2' }),
    dpcCase({
      id: 'lose',
      shipped: 'SELECT 1, "a"',
      reference: [[2]],
      candidates: [
        { sql: 'SELECT 1, "a"', rows: [[1, 'a']], correct: true },
        { sql: 'SELECT 2', rows: [[2]], correct: false },
      ],
    }),
    dpcCase({ id: 'tie', shipped: 'SELECT 1, "a"' }),
  ];

  describe('reference source', () => {
    function withSource(source: 'gold' | 'derived'): DpcArtifact {
      return { ...artifact(cases), referenceSource: source };
    }

    it('propagates the reference source into the readout and renders it in the table', () => {
      const derived = runDpc(withSource('derived'));
      expect(derived.referenceSource).toBe('derived');
      expect(dpcTable(derived).some((line) => /reference\s*source.*derived/i.test(line))).toBe(true);
    });

    it('labels a gold-anchored readout as a calibration upper bound, not a product signal', () => {
      const gold = runDpc(withSource('gold'));
      expect(gold.referenceSource).toBe('gold');
      const header = dpcTable(gold).find((line) => /reference\s*source/i.test(line)) ?? '';
      expect(header.toLowerCase()).toContain('calibration');
    });

    it('defaults to gold when an old artifact has no source field', () => {
      expect(runDpc(artifact(cases)).referenceSource).toBe('gold');
    });
  });

  it('aggregates wins, losses, ties and the paired net', () => {
    const readout = runDpc(artifact(cases));
    expect(readout.wins).toBe(1);
    expect(readout.losses).toBe(1);
    expect(readout.ties).toBe(1);
    expect(readout.net).toBe(0);
    expect(readout.rows).toHaveLength(3);
  });

  it('flags a nonempty net as a finding rather than silently adopting it', () => {
    const readout = runDpc(artifact([cases[0] as DpcCase]));
    expect(readout.net).toBe(1);
    expect(dpcProblems(readout)).toContain('nonzero-net');
  });

  it('flags an empty case set as an instrument problem', () => {
    const readout = runDpc(artifact([]));
    expect(dpcProblems(readout)).toContain('no-cases');
  });

  it('renders a table with one line per case and the paired net', () => {
    const lines = dpcTable(runDpc(artifact(cases)));
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.some((line) => line.includes('win'))).toBe(true);
    expect(lines.some((line) => /net/i.test(line))).toBe(true);
  });

  it('dpcLines renders the same table as dpcTable', () => {
    const readout = runDpc(artifact(cases));
    expect(dpcLines(readout)).toEqual(dpcTable(readout));
  });

  it('writes the artifact when main is given an out path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dpc-main-'));
    const inPath = join(dir, 'in.json');
    const outPath = join(dir, 'out.json');
    writeFileSync(inPath, JSON.stringify(artifact(cases)));
    const code = main(['--in', inPath, '--out', outPath], { cwd: ROOT, log: () => {} });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(outPath, 'utf8')).net).toBe(0);
  });

  it('returns a nonzero code and logs when input is missing', () => {
    const logs: string[] = [];
    const code = main(['--in', '/nonexistent/dpc.json'], { cwd: ROOT, log: (line) => logs.push(line) });
    expect(code).toBe(1);
    expect(logs.join('\n')).toMatch(/no such|ENOENT|not found/i);
  });

  it('renders a negative paired net with a sign', () => {
    const readout = runDpc(artifact([cases[1] as DpcCase]));
    expect(readout.net).toBe(-1);
    expect(dpcTable(readout).some((line) => line.includes('-1'))).toBe(true);
  });

  it('rejects --in with no following path', () => {
    const logs: string[] = [];
    const code = main(['--in'], { cwd: ROOT, log: (line) => logs.push(line) });
    expect(code).toBe(1);
    expect(logs.join('\n')).toContain('--in <artifact.json> is required');
  });

  it('cli routes argv to main with an injected log sink', () => {
    const logs: string[] = [];
    const code = cli(['--in'], (line) => logs.push(line));
    expect(code).toBe(1);
    expect(logs.join('\n')).toContain('--in <artifact.json> is required');
  });
});
