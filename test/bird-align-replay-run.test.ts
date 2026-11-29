/**
 * r229 red-first tests for the replay CLI driver. The core replay is covered in
 * bird-align-replay.test.ts and the judge/lookup adapters in bird-align-judge.test.ts; this file
 * drives `dispatch` end-to-end with injected artifact bytes, an injected Oracle and an injected
 * writer, so the CLI wiring — argument parsing, dependency assembly, artifact persistence and the
 * ownership of the Oracle lifecycle — is measured rather than left as an uncovered shell.
 */
import { describe, expect, it } from 'vitest';
import { dispatch } from '../eval/bird/align-replay-run.js';
import type { Oracle, OracleResult } from '../eval/bird/oracle.js';

const result = (rows: readonly (readonly unknown[])[]): OracleResult => ({ ok: true, columns: [], rows, ms: 0 });

/** Oracle stub: a case-mismatched literal returns a different set until it is rewritten. */
function oracleStub(): Oracle & { closed: boolean; calls: number } {
  const stub = {
    databaseRoot: '/stub',
    closed: false,
    calls: 0,
    run: async (_db: string, sql: string): Promise<OracleResult> => {
      stub.calls += 1;
      if (sql.includes('sqlite_master')) return result([['t']]);
      if (sql.includes('DISTINCT')) return result([['Directly funded'], ['Locally funded']]);
      // A predicted statement with the wrong casing returns a non-empty set; gold and the
      // corrected statement return the same singleton set, so the replay records a gain.
      if (sql.includes('Directly Funded')) return result([['wrong']]);
      return result([['right']]);
    },
    close: async () => { stub.closed = true; },
  };
  return stub;
}

const ARTIFACT = JSON.stringify({
  cases: [
    { arm: 'inline+evidence', id: '1', sql: "WHERE funding_type = 'Directly Funded'",
      gold: "WHERE funding_type = 'Directly funded'", passed: false, asked: { db: 'schools' } },
  ],
});

describe('dispatch', () => {
  it('reads, replays and writes an artifact, closing only its own Oracle', async () => {
    const oracle = oracleStub();
    let written = '';
    const artifact = await dispatch(
      ['artifact.json', '--arm', 'inline+evidence', '--out', 'out.json'],
      {
        oracle,
        read: (() => ARTIFACT) as never,
        write: ((_path: string, data: string) => { written = data; }) as never,
      },
    );
    expect(artifact.pair.before).toBe(0);
    expect(artifact.pair.after).toBe(1);
    expect(artifact.changed).toBe(1);
    expect(artifact.arm).toBe('inline+evidence');
    expect(artifact.provider).toBe('hash');
    expect(JSON.parse(written).pair.after).toBe(1);
    expect(oracle.closed).toBe(false); // injected Oracle is owned by the caller
  });

  it('uses default arm and out when the flags are absent, and closes its own Oracle', async () => {
    const oracle = oracleStub();
    let outPath = '';
    const artifact = await dispatch(['artifact.json'], {
      oracleFactory: () => oracle,
      read: (() => ARTIFACT) as never,
      write: ((path: string) => { outPath = path; }) as never,
    });
    expect(artifact.arm).toBe('inline+evidence');
    expect(outPath).toContain('align-replay-dev.json');
    expect(oracle.closed).toBe(true); // own Oracle is closed in the finally block
  });

  it('rejects a missing artifact argument', async () => {
    await expect(dispatch([], { oracle: oracleStub() })).rejects.toThrow('usage:');
  });

  it('records an empty artifact without a rewrite when the arm has no rows', async () => {
    const oracle = oracleStub();
    const artifact = await dispatch(['artifact.json', '--arm', 'other'], {
      oracle,
      read: (() => ARTIFACT) as never,
      write: (() => undefined) as never,
    });
    expect(artifact.pair.before).toBe(0);
    expect(artifact.pair.after).toBe(0);
    expect(artifact.pair.p).toBe(1);
    expect(artifact.changed).toBe(0);
  });
});

describe('dispatch dependency fallbacks', () => {
  it('uses the real file reader and writer when none are injected', async () => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs') as typeof import('node:fs');
    const { tmpdir } = require('node:os') as typeof import('node:os');
    const { join } = require('node:path') as typeof import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'align-replay-'));
    const input = join(dir, 'artifact.json');
    const out = join(dir, 'out.json');
    writeFileSync(input, ARTIFACT);
    try {
      const oracle = oracleStub();
      const artifact = await dispatch([input, '--arm', 'inline+evidence', '--out', out], { oracle });
      expect(artifact.pair.after).toBe(1);
      expect(JSON.parse(readFileSync(out, 'utf8')).pair.after).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the injected Oracle when provided over a factory', async () => {
    const direct = oracleStub();
    const factoryOracle = oracleStub();
    await dispatch(['artifact.json'], {
      oracle: direct,
      oracleFactory: () => factoryOracle,
      read: (() => ARTIFACT) as never,
      write: (() => undefined) as never,
    });
    expect(direct.calls).toBeGreaterThan(0);
    expect(factoryOracle.calls).toBe(0);
  });
});
