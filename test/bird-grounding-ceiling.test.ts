import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LEVERS,
  GROUNDING_BUCKETS,
  GROUNDING_CANDIDATES,
  describeGrounding,
  leverIdsOf,
  main,
  overlapOf,
  parseArgs,
  priceGrounding,
} from '../eval/bird/grounding-ceiling.js';
import type { GroundingCandidate, GroundingCeilingReport, OverlapInput } from '../eval/bird/grounding-ceiling.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-grounding-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

function overlap(partial: Partial<OverlapInput> = {}): OverlapInput {
  return {
    arm: 'macsql-prompt',
    deepEyeOnly: 197,
    buckets: {
      empty: 0,
      'same-statement': 3,
      'table-set': 52,
      predicate: 108,
      aggregate: 20,
      grain: 0,
      projection: 12,
      window: 1,
      other: 1,
    },
    ...partial,
  };
}

function artifact(): unknown {
  return {
    measured: {
      arm: 'macsql-prompt',
      deepEyeOnly: 197,
      deepEyeOnlyBuckets: overlap().buckets,
    },
  };
}

describe('reading the overlap artifact and lever registry', () => {
  it('projects the measured overlap and refuses malformed artifacts', () => {
    expect(overlapOf(artifact())).toEqual(overlap());
    expect(() => overlapOf(null)).toThrow(/artifact must be an object/);
    expect(() => overlapOf([])).toThrow(/artifact must be an object/);
    expect(() => overlapOf({})).toThrow(/measured must be an object/);
    expect(() => overlapOf({ measured: [] })).toThrow(/measured must be an object/);
    expect(() => overlapOf({ measured: { deepEyeOnly: 2, deepEyeOnlyBuckets: {} } })).toThrow(/arm must be a non-empty string/);
    expect(() => overlapOf({ measured: { arm: '', deepEyeOnly: 2, deepEyeOnlyBuckets: {} } })).toThrow(/arm must be a non-empty string/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 0, deepEyeOnlyBuckets: {} } })).toThrow(/positive integer/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 1.5, deepEyeOnlyBuckets: {} } })).toThrow(/positive integer/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: '2', deepEyeOnlyBuckets: {} } })).toThrow(/positive integer/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 2, deepEyeOnlyBuckets: [] } })).toThrow(/deepEyeOnlyBuckets must be an object/);
    const badBucket = overlap().buckets;
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 2, deepEyeOnlyBuckets: { ...badBucket, predicate: -1 } } })).toThrow(/predicate must be a non-negative integer/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 2, deepEyeOnlyBuckets: { ...badBucket, predicate: 1.2 } } })).toThrow(/predicate must be a non-negative integer/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 2, deepEyeOnlyBuckets: { ...badBucket, predicate: '1' } } })).toThrow(/predicate must be a non-negative integer/);
    expect(() => overlapOf({ measured: { arm: 'a', deepEyeOnly: 1, deepEyeOnlyBuckets: badBucket } })).toThrow(/sum to 197, not the DeepEye-only count 1/);
  });

  it('reads lever ids and refuses malformed registries', () => {
    expect([...leverIdsOf({ levers: [{ id: 'a' }, { id: 'b' }] })]).toEqual(['a', 'b']);
    expect(() => leverIdsOf(null)).toThrow(/registry must be an object/);
    expect(() => leverIdsOf([])).toThrow(/registry must be an object/);
    expect(() => leverIdsOf({})).toThrow(/levers must be an array/);
    expect(() => leverIdsOf({ levers: [null] })).toThrow(/levers\[0\] must be an object/);
    expect(() => leverIdsOf({ levers: [{}] })).toThrow(/id must be a non-empty string/);
    expect(() => leverIdsOf({ levers: [{ id: '' }] })).toThrow(/id must be a non-empty string/);
  });
});

describe('pricing grounding mechanisms', () => {
  const leverIds = new Set(['values-rewrite', 'corpus-compound', 'join-path-hint', 'macsql-mschema', 'askdata-demonstrations', 'candidate-pool-width', 'selector-redesign']);

  it('prices the real registry with every grounding mechanism closed by its lever', () => {
    const report = priceGrounding(overlap(), leverIds);
    expect(report.arm).toBe('macsql-prompt');
    expect(report.groundingTotal).toBe(160);
    expect(report.groundingSharePct).toBe(81.22);
    expect(report.buckets).toEqual([...GROUNDING_BUCKETS]);
    expect(report.uncoveredBuckets).toEqual([]);
    expect(report.rows.map((row) => row.id)).toEqual(GROUNDING_CANDIDATES.map((candidate) => candidate.id));
    expect(report.rows.every((row) => row.status === 'inadmissible')).toBe(true);
    expect(report.rows.find((row) => row.id === 'semantic-value-retrieval')?.reach).toBe(108);
    expect(report.rows.find((row) => row.id === 'robust-schema-linking')?.reach).toBe(160);
    expect(report.closedLeversCited).toContain('values-rewrite');
    expect(report.decision).toEqual({
      action: 'no-new-arm',
      candidate: null,
      reason: 'every single-call grounding mechanism cites a closed lever or a blocker; no admissible candidate clears the bar',
    });
  });

  it('refuses a stale lever citation and prices open candidates by reach', () => {
    expect(() => priceGrounding(overlap(), new Set())).toThrow(/semantic-value-retrieval cites closed lever values-rewrite/);
    const open: GroundingCandidate = {
      id: 'open-grounding',
      source: 'test',
      targetBuckets: ['predicate'],
      closedLevers: [],
      blockers: [],
      reason: 'open',
    };
    const closed: GroundingCandidate = { ...open, id: 'closed-open', closedLevers: ['values-rewrite'] };
    const blocked: GroundingCandidate = { ...open, id: 'blocked-open', blockers: ['multi-call'] };
    const unique = priceGrounding(overlap(), leverIds, [open, closed, blocked]);
    expect(unique.rows.map((row) => row.status)).toEqual(['candidate', 'inadmissible', 'inadmissible']);
    expect(unique.decision).toEqual({ action: 'preregister', candidate: 'open-grounding', reason: 'unique admissible candidate open-grounding clears the bar' });
    const below = priceGrounding(overlap(), leverIds, [open], 200);
    expect(below.rows[0]?.status).toBe('below-bar');
    expect(below.decision.action).toBe('no-new-arm');
    expect(below.decision.reason).toContain('no admissible candidate clears the bar');
    const multiple = priceGrounding(overlap(), leverIds, [open, { ...open, id: 'second-open', targetBuckets: ['table-set'] }]);
    expect(multiple.decision.action).toBe('no-new-arm');
    expect(multiple.decision.reason).toContain('2 admissible candidates clear the bar');
    expect(multiple.uncoveredBuckets).toEqual([]);
    const uncovered = priceGrounding(overlap(), leverIds, [{ ...open, targetBuckets: ['predicate'] }]);
    expect(uncovered.uncoveredBuckets).toEqual(['table-set']);
  });

  it('formats rows with owners, blockers and uncovered buckets', () => {
    const report = priceGrounding(overlap(), leverIds);
    const lines = describeGrounding(report);
    expect(lines[0]).toBe('grounding ceiling: 160 of 197 DeepEye-only wins (81.22%) fall in predicate/table-set');
    expect(lines.some((line) => line.includes('semantic-value-retrieval: reach 108 vs bar 16 -> inadmissible [closed: values-rewrite, corpus-compound]'))).toBe(true);
    expect(lines.some((line) => line.includes('multi-call-grounding-ensemble') && line.includes('[blocked: multi-call]'))).toBe(true);
    expect(lines.at(-1)).toBe('decision: no-new-arm — every single-call grounding mechanism cites a closed lever or a blocker; no admissible candidate clears the bar');
    const candidate: GroundingCandidate = { id: 'open', source: 't', targetBuckets: ['predicate'], closedLevers: [], blockers: [], reason: 'r' };
    const partial: GroundingCeilingReport = priceGrounding(overlap(), leverIds, [candidate]);
    const partialLines = describeGrounding(partial);
    expect(partialLines.some((line) => line === '  uncovered buckets: table-set')).toBe(true);
    expect(partialLines.at(-1)).toBe('decision: preregister (open) — unique admissible candidate open clears the bar');
  });
});

describe('grounding ceiling command', () => {
  it('parses flags and refuses missing or malformed ones', () => {
    const options = parseArgs(['--overlap', 'a.json', '--levers', 'l.json', '--out', 'o.json']);
    expect(options).toEqual({ overlap: 'a.json', levers: 'l.json', out: 'o.json' });
    expect(parseArgs(['--overlap', 'a.json']).levers).toBe(DEFAULT_LEVERS);
    expect(parseArgs(['--overlap', 'a.json']).out).toMatch(/eval\/out\/bird-grounding-ceiling\.json$/);
    expect(() => parseArgs([])).toThrow(/--overlap/);
    expect(() => parseArgs(['--overlap'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--wat', 'x'])).toThrow(/unrecognized argument/);
  });

  it('writes the report and prints its decision through injected and default sinks', () => {
    const directory = scratch();
    const overlapPath = join(directory, 'overlap.json');
    const leversPath = join(directory, 'levers.json');
    const out = join(directory, 'nested', 'grounding.json');
    writeFileSync(overlapPath, JSON.stringify(artifact()));
    writeFileSync(leversPath, JSON.stringify({
      levers: GROUNDING_CANDIDATES.flatMap((candidate) => candidate.closedLevers).map((id) => ({ id })),
    }));
    const lines: string[] = [];
    expect(main(['--overlap', overlapPath, '--levers', leversPath, '--out', out], { log: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toContain('grounding ceiling: 160 of 197');
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ groundingTotal: 160, decision: { action: 'no-new-arm' } });

    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const directOut = join(directory, 'direct.json');
    expect(main(['--overlap', overlapPath, '--levers', leversPath, '--out', directOut])).toBe(0);
    expect(logged).toHaveBeenCalled();
    const writer = vi.fn((...args: Parameters<typeof writeFileSync>) => writeFileSync(...args));
    expect(main(['--overlap', overlapPath, '--levers', leversPath, '--out', out], { log: () => undefined, write: writer })).toBe(0);
    expect(writer).toHaveBeenCalledOnce();
  });
});
