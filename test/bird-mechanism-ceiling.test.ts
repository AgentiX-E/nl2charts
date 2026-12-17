/**
 * The Text2SQL next-mechanism ceiling table: SQL-shape buckets of the frozen dev failures and the
 * admissibility of every training-free mechanism from the 2025-2026 survey.
 *
 * The fixture artifact carries one case per SQL-shape bucket plus a second arm that must be
 * ignored, so the census, the survey table, the closed-lever invariant and the CLI all have real
 * rows to stand on.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BIRD_BAR_NET_WINS,
  DEFAULT_ARM,
  DEFAULT_LEVERS,
  SQL_BUCKETS,
  SURVEYED,
  bucketOf,
  censusOf,
  decide,
  formatTable,
  main,
  mechanismTable,
  parseArgs,
  readClosedLevers,
  runMechanismCeiling,
} from '../eval/bird/mechanism-ceiling.js';
import { SHIPPED_SQL } from '@agentix-e/nl2charts-ai';
import type { Artifact, BucketCensus, MechanismSpec } from '../eval/bird/mechanism-ceiling.js';

const ARTIFACT: Artifact = {
  split: 'dev',
  cases: [
    { arm: 'macsql-prompt', id: 0, passed: true, gold: 'select a from t', sql: 'select a from t' },
    { arm: 'macsql-prompt', id: 1, passed: false, gold: 'select a from t', sql: '' },
    { arm: 'macsql-prompt', id: 2, passed: false, gold: 'select a from t', sql: 'SELECT t.a FROM t;' },
    { arm: 'macsql-prompt', id: 3, passed: false, gold: 'select a from t', sql: 'select a from u' },
    { arm: 'macsql-prompt', id: 4, passed: false, gold: 'select a from t where x = 1', sql: 'select a from t where x = 2' },
    { arm: 'macsql-prompt', id: 5, passed: false, gold: 'select max(x) from t where a = 1', sql: 'select count(x) from t where a = 1' },
    { arm: 'macsql-prompt', id: 6, passed: false, gold: 'select a, count(b) from t group by a, b', sql: 'select a, count(b) from t group by a' },
    { arm: 'macsql-prompt', id: 7, passed: false, gold: 'select b from t', sql: 'select a from t' },
    { arm: 'macsql-prompt', id: 8, passed: false, gold: 'select a from t order by a limit 3', sql: 'select a from t order by a limit 5' },
    { arm: 'macsql-prompt', id: 9, passed: false, gold: 'select a from t', sql: 'select t.a from t' },
    { arm: 'macsql-mschema', id: 0, passed: false, gold: 'select a from t', sql: 'select b from t' },
  ],
};

describe('bucketOf', () => {
  it('files each pair in the first shape that differs, end to end', () => {
    expect(bucketOf(undefined, 'select a from t')).toBe('empty');
    expect(bucketOf('   ', 'select a from t')).toBe('empty');
    expect(bucketOf('SELECT a FROM t;', 'select a from t')).toBe('same-statement');
    expect(bucketOf('select a from u', 'select a from t')).toBe('table-set');
    expect(bucketOf('select a from t where x = 2', 'select a from t where x = 1')).toBe('predicate');
    expect(bucketOf('select count(x) from t where a = 1', 'select max(x) from t where a = 1')).toBe('aggregate');
    expect(bucketOf('select a, count(b) from t group by a', 'select a, count(b) from t group by a, b')).toBe('grain');
    expect(bucketOf('select a from t', 'select b from t')).toBe('projection');
    expect(bucketOf('select a from t order by a limit 5', 'select a from t order by a limit 3')).toBe('window');
    expect(bucketOf('select t.a from t', 'select a from t')).toBe('other');
  });

  it('covers every declared bucket name', () => {
    expect(SQL_BUCKETS).toEqual([
      'empty', 'same-statement', 'table-set', 'predicate', 'aggregate', 'grain', 'projection', 'window', 'other',
    ]);
  });
});

describe('censusOf', () => {
  it('scores only the named arm and buckets its failures', () => {
    const census = censusOf(ARTIFACT, 'macsql-prompt');
    expect(census.split).toBe('dev');
    expect(census.arm).toBe('macsql-prompt');
    expect(census.scored).toBe(10);
    expect(census.passed).toBe(1);
    expect(census.failures).toBe(9);
    expect(census.buckets).toEqual({
      empty: 1,
      'same-statement': 0,
      'table-set': 1,
      predicate: 1,
      aggregate: 1,
      grain: 1,
      projection: 1,
      window: 1,
      other: 2,
    });
  });

  it('refuses a missing gold and an arm the artifact does not hold', () => {
    const noGold: Artifact = { split: 'dev', cases: [{ arm: 'a', id: 1, passed: false, sql: 'select 1' }] };
    expect(() => censusOf(noGold, 'a')).toThrow(/no gold SQL/);
    const blankGold: Artifact = { split: 'dev', cases: [{ arm: 'a', id: 1, passed: false, sql: 'select 1', gold: '  ' }] };
    expect(() => censusOf(blankGold, 'a')).toThrow(/no gold SQL/);
    expect(() => censusOf(ARTIFACT, 'ghost')).toThrow(/holds no case for arm ghost/);
  });

  it('labels an artifact without a split as unknown', () => {
    const bare: Artifact = { cases: [{ arm: 'a', id: 1, passed: true }] };
    expect(censusOf(bare, 'a').split).toBe('unknown');
  });
});

describe('mechanismTable', () => {
  const census = censusOf(ARTIFACT, 'macsql-prompt');
  const levers = readClosedLevers(DEFAULT_LEVERS);

  it('prices every surveyed mechanism and blocks all of them on a closed axis or a missing capability', () => {
    const rows = mechanismTable(census, levers);
    expect(rows.length).toBe(SURVEYED.length);
    for (const row of rows) {
      expect(row.bar).toBe(BIRD_BAR_NET_WINS);
      expect(row.status).toBe('inadmissible');
      expect(row.reach).toBeLessThanOrEqual(census.failures);
    }
    const memo = rows.find((row) => row.id === 'memo-structured-decomposition');
    expect(memo?.reach).toBe(9);
    expect(memo?.closedLevers).toContain('selector-redesign');
    expect(decide(rows).action).toBe('no-new-arm');
  });

  it('refuses a mechanism citing a lever the registry does not hold', () => {
    const bogus: MechanismSpec = {
      id: 'x', source: 's', year: 2026, mechanism: 'm', buckets: ['predicate'],
      closedLevers: ['not-a-lever'], blockers: [], decision: 'no-new-arm', reason: 'r',
    };
    expect(() => mechanismTable(census, levers, [bogus])).toThrow(/cites closed lever not-a-lever/);
  });

  it('pre-registers a single admissible mechanism whose reach clears the bar', () => {
    const buckets = Object.fromEntries(SQL_BUCKETS.map((name) => [name, 0])) as unknown as BucketCensus['buckets'];
    const wide: BucketCensus = {
      split: 'dev', arm: 'a', scored: 40, passed: 24, failures: 16,
      buckets: { ...buckets, predicate: 16 } as BucketCensus['buckets'],
    };
    const spec: MechanismSpec = {
      id: 'admissible', source: 's', year: 2026, mechanism: 'm', buckets: ['predicate'],
      closedLevers: [], blockers: [], decision: 'no-new-arm', reason: 'r',
    };
    const rows = mechanismTable(wide, levers, [spec]);
    expect(rows[0]?.reach).toBe(16);
    expect(rows[0]?.clearsBar).toBe(true);
    expect(rows[0]?.status).toBe('candidate');
    const decision = decide(rows);
    expect(decision.action).toBe('preregister');
    expect(decision.candidate).toBe('admissible');
  });

  it('retires the round when an admissible mechanism sits below the bar or two clear it', () => {
    const buckets = Object.fromEntries(SQL_BUCKETS.map((name) => [name, 0])) as unknown as BucketCensus['buckets'];
    const narrow: BucketCensus = {
      split: 'dev', arm: 'a', scored: 40, passed: 25, failures: 15,
      buckets: { ...buckets, predicate: 15 } as BucketCensus['buckets'],
    };
    const spec = (id: string): MechanismSpec => ({
      id, source: 's', year: 2026, mechanism: 'm', buckets: ['predicate'],
      closedLevers: [], blockers: [], decision: 'no-new-arm', reason: 'r',
    });
    const below = mechanismTable(narrow, levers, [spec('admissible')]);
    expect(below[0]?.status).toBe('below-bar');
    expect(decide(below).action).toBe('no-new-arm');
    const wide: BucketCensus = {
      split: 'dev', arm: 'a', scored: 40, passed: 20, failures: 20,
      buckets: { ...buckets, predicate: 16, projection: 4 } as BucketCensus['buckets'],
    };
    const pair = mechanismTable(wide, levers, [spec('one'), { ...spec('two'), buckets: ['projection'] }]);
    expect(pair.map((row) => row.status)).toEqual(['candidate', 'below-bar']);
    const twoWide = mechanismTable(wide, levers, [spec('one'), spec('two')]);
    const decision = decide(twoWide);
    expect(decision.action).toBe('no-new-arm');
    expect(decision.reason).toMatch(/More than one admissible mechanism/);
  });

  it('records the survey sources so the table can be argued with', () => {
    const rows = mechanismTable(census, levers);
    for (const row of rows) {
      expect(row.source.length).toBeGreaterThan(0);
      expect(row.year).toBeGreaterThanOrEqual(2025);
      expect(row.mechanism.length).toBeGreaterThan(0);
      expect(row.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('readClosedLevers', () => {
  it('keeps the text2sql levers and ignores the other domains', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mechanism-levers-'));
    const path = join(dir, 'levers.json');
    writeFileSync(path, JSON.stringify({ levers: [
      { id: 'selector-redesign', domain: 'text2sql' },
      { id: 'other', domain: 'text2sparql' },
    ] }));
    expect([...readClosedLevers(path)]).toEqual(['selector-redesign']);
  });

  it('refuses a registry without a levers list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mechanism-levers-bad-'));
    const path = join(dir, 'levers.json');
    writeFileSync(path, JSON.stringify({ nope: [] }));
    expect(() => readClosedLevers(path)).toThrow(/levers must be a list/);
  });
});

describe('the CLI', () => {
  it('parses flags with defaults and refuses a missing artifact or out', () => {
    expect(parseArgs(['--artifact', '/a.json', '--out', '/o.json'])).toEqual({
      artifact: '/a.json', arm: SHIPPED_SQL.arm, levers: DEFAULT_LEVERS, out: '/o.json',
    });
    expect(parseArgs(['--artifact', '/a.json', '--arm', 'x', '--levers', '/l.json', '--out', '/o.json'])).toEqual({
      artifact: '/a.json', arm: 'x', levers: '/l.json', out: '/o.json',
    });
    expect(() => parseArgs(['--out', '/o.json'])).toThrow(/--artifact/);
    expect(() => parseArgs(['--artifact', '/a.json'])).toThrow(/--out/);
    expect(() => parseArgs(['--bogus', 'x'])).toThrow(/bad argument/);
    expect(() => parseArgs(['--artifact'])).toThrow(/bad argument/);
  });

  it('runs over a fixture artifact and writes the table with a no-new-arm verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mechanism-ceiling-'));
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'out', 'table.json');
    writeFileSync(artifact, JSON.stringify(ARTIFACT));
    const lines: string[] = [];
    const code = main(['--artifact', artifact, '--out', out], { log: (line) => { lines.push(line); } });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as { failures: number; decision: { action: string } };
    expect(written.failures).toBe(9);
    expect(written.decision.action).toBe('no-new-arm');
    expect(lines[0]).toMatch(/mechanism-ceiling: dev · macsql-prompt/);
    expect(lines.some((line) => line.includes('memo-structured-decomposition'))).toBe(true);
    expect(lines.some((line) => line.startsWith('decision: no-new-arm'))).toBe(true);
  });

  it('runs without an injected logger and formats the table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mechanism-ceiling-console-'));
    const artifact = join(dir, 'artifact.json');
    const out = join(dir, 'table.json');
    writeFileSync(artifact, JSON.stringify(ARTIFACT));
    expect(main(['--artifact', artifact, '--out', out])).toBe(0);
    const report = runMechanismCeiling({ artifact, arm: DEFAULT_ARM, levers: DEFAULT_LEVERS });
    const lines = formatTable(report);
    expect(lines[0]).toMatch(/^mechanism-ceiling: dev/);
    expect(lines.at(-1)).toMatch(/^decision: no-new-arm/);
  });
});
