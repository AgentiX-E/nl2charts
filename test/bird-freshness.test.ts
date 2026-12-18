/**
 * The freshness audit, held to the three runs it was written after.
 *
 * The defect that started this file was three records that each disagreed with one artifact: the
 * shipment ledger carried the first case's miss tokens (134 and 587) instead of the arm means (317
 * and 736 with the reply), a benchmark table printed the same first-case row, and the spend ledger
 * priced from a run whose completion tokens had since nearly doubled. Every case below either
 * reproduces the real file or breaks one of those records on purpose.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ShipmentRecord } from '@agentix-e/nl2charts-ai';
import {
  auditFreshness,
  billTokens,
  DISPATCH_CALLS,
  freshnessLines,
  isEntrypoint,
  main,
  missTokens,
  resolveFreshnessSettings,
  selfTest,
  toleranceAt,
  type FreshnessBaseline,
  type FreshnessLedger,
  type SpendBasisRow,
} from '../eval/bird/freshness.js';

const ROOT = resolve(import.meta.dirname, '..');

const readJson = <T>(path: string): T => JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')) as T;

const ledger = (): FreshnessLedger => readJson<FreshnessLedger>('eval/baseline/bird-freshness.json');
const baseline = (): FreshnessBaseline => readJson<FreshnessBaseline>('eval/baseline/bird.json');
const shipment = (): ShipmentRecord[] =>
  (readJson<{ decisions: ShipmentRecord[] }>('eval/bird/shipment.json').decisions ?? []);
const spendRows = (): Record<string, SpendBasisRow> =>
  readJson<{ rows: Record<string, SpendBasisRow> }>('eval/spend/per-case.json').rows ?? {};

const inputs = () => ({ baseline: baseline(), shipment: shipment(), spendRows: spendRows() });

describe('the real records', () => {
  it('reads the three same-arm dev runs against the baseline threshold with no problems', () => {
    const audit = auditFreshness(ledger(), inputs());
    expect(audit.problems).toEqual([]);
    expect(audit.rows.map((row) => row.run)).toEqual(['44991167518', '49462063252', '49772626932']);
    expect(audit.floorPp).toBe(65.9);
    expect(audit.tolerancePp).toBeCloseTo(1.58, 2);
    expect(audit.rows.map((row) => row.accuracyPct)).toEqual([
      expect.closeTo(65.93, 2),
      expect.closeTo(65.08, 2),
      expect.closeTo(64.82, 2),
    ]);
    expect(audit.rows.map((row) => row.deltaPp)).toEqual([
      0,
      expect.closeTo(-0.85, 2),
      expect.closeTo(-1.11, 2),
    ]);
    expect(audit.rows.every((row) => row.withinGate)).toBe(true);
    expect(audit.rows[0]?.thresholdPp).toBeCloseTo(64.32, 2);
    expect(audit.rows[2]?.headroomPp).toBeCloseTo(0.5, 2);
    expect(audit.promptTokensStable).toBe(true);
  });

  it('carries the arm-mean bill-bearing tokens, not the first case', () => {
    const audit = auditFreshness(ledger(), inputs());
    expect(audit.rows.map((row) => row.billTokens)).toEqual([317, 412, 411]);
    expect(audit.rows[0]?.billYuan).toBeCloseTo(0.0015784, 6);
    // The old ledger said 134; the canonical arm summary is 183 miss + 134 reply = 317.
    expect(billTokens({ prompt: 3694, cached: 3511, completion: 134 })).toBe(317);
    expect(missTokens({ prompt: 3694, cached: 3511, completion: 134 })).toBe(183);
  });

  it('selects the latest reading by date rather than by file order', () => {
    const reordered: FreshnessLedger = {
      ...ledger(),
      readings: [ledger().readings[2]!, ledger().readings[0]!, ledger().readings[1]!],
    };
    const audit = auditFreshness(reordered, inputs());
    expect(audit.problems).toEqual([]);
    expect(audit.latest?.run).toBe('49772626932');
    expect(audit.spend?.basisRun).toBe('49772626932');
  });

  it('treats an undated canonical baseline as older than every dated reading', () => {
    const broken: FreshnessLedger = {
      ...ledger(),
      readings: [
        { ...ledger().readings[0]!, date: 'unknown' },
        ledger().readings[2]!,
      ],
    };
    const audit = auditFreshness(broken, inputs());
    expect(audit.latest?.run).toBe('49772626932');
    expect(audit.problems).toEqual([]);
  });

  it('returns the newest reading when two rows share a date', () => {
    const sameDay: FreshnessLedger = {
      ...ledger(),
      readings: [
        ledger().readings[0]!,
        { ...ledger().readings[2]!, date: '2026-12-16' },
        { ...ledger().readings[2]!, run: 'later-same-day', date: '2026-12-16' },
      ],
    };
    const audit = auditFreshness(sameDay, { baseline: baseline(), shipment: shipment() });
    expect(audit.latest?.run).toBe('later-same-day');
  });

  it('treats undated ledger rows as older than dated ones', () => {
    const undated: FreshnessLedger = {
      ...ledger(),
      readings: [ledger().readings[0]!, ledger().readings[2]!, { ...ledger().readings[1]!, date: 'not-a-date' }],
    };
    const audit = auditFreshness(undated, inputs());
    expect(audit.latest?.run).toBe('49772626932');
    expect(audit.problems).toEqual([]);
  });

  it('prices the latest reading rather than a stale run', () => {
    const audit = auditFreshness(ledger(), inputs());
    expect(audit.latest?.run).toBe('49772626932');
    expect(audit.spend?.basisRun).toBe('49772626932');
    expect(audit.spend?.perCaseYuan).toBeCloseTo(0.0023304, 6);
    expect(audit.spend?.dispatchYuan).toBeCloseTo((audit.spend?.perCaseYuan ?? 0) * DISPATCH_CALLS * 1.5, 6);
  });

  it('prints every reading, the gate threshold and the spend projection', () => {
    const lines = freshnessLines(auditFreshness(ledger(), inputs())).join('\n');
    expect(lines).toContain('freshness: ok');
    expect(lines).toContain('44991167518  1010/1532 = 65.93%');
    expect(lines).toContain('threshold 64.32%');
    expect(lines).toContain('prompt tokens identical');
    expect(lines).toContain('spend basis run 49772626932');
  });
});

describe('the ways the records can disagree', () => {
  it('refuses a shipment ledger carrying the first case instead of the arm mean', () => {
    const records = shipment();
    const tampered: ShipmentRecord[] = records.map((record) => ({
      ...record,
      challenger: { ...record.challenger, tokensPerCase: 134 },
    }));
    const audit = auditFreshness(ledger(), { ...inputs(), shipment: tampered });
    expect(audit.problems.join('\n')).toContain(`run 44991167518's bill-bearing tokens a case are 317`);
    expect(audit.problems.join('\n')).toContain('miss 183 + reply 134');
  });

  it('refuses an incumbent token count that is not the predecessor arm summary', () => {
    const records = shipment();
    const tampered: ShipmentRecord[] = records.map((record) => ({
      ...record,
      incumbent: { ...record.incumbent, tokensPerCase: 587 },
    }));
    const audit = auditFreshness(ledger(), { ...inputs(), shipment: tampered });
    expect(audit.problems.join('\n')).toContain("'select-mixed-rule' arm carries 736");
  });

  it('refuses a spend basis from an older run', () => {
    const rows = spendRows();
    const old: SpendBasisRow = {
      prompt: 3_751,
      completion: 138,
      cached: 3_564,
      run: '45866761911',
      arm: 'macsql-prompt+repair',
    };
    const audit = auditFreshness(ledger(), { ...inputs(), spendRows: { ...rows, 'deepseek-chat': old } });
    expect(audit.problems.join('\n')).toContain("spend ledger's basis for deepseek-chat is run 45866761911");
    // The audit still prices what the old row would have projected, and the fresh reading it is not.
    expect(audit.spend?.basisRun).toBe('45866761911');
    expect(audit.spend?.perCaseYuan).toBeCloseTo(0.0016206, 6);
  });

  it('refuses a spend row whose tokens match the run id but not the summary', () => {
    const rows = spendRows();
    const row = rows['deepseek-chat'] as SpendBasisRow;
    const audit = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...row, completion: 134 } },
    });
    expect(audit.problems.join('\n')).toContain('not the latest same-arm reading run 49772626932');
  });

  it('fails a reading below the gate threshold and prints a negative headroom', () => {
    const data = ledger();
    const tampered: FreshnessLedger = {
      ...data,
      readings: data.readings.map((reading) =>
        reading.run === data.canonicalRun ? { ...reading, correct: 900 } : reading,
      ),
    };
    const audit = auditFreshness(tampered, inputs());
    const row = audit.rows[0];
    expect(row?.withinGate).toBe(false);
    expect(row?.headroomPp).toBeLessThan(0);
    expect(audit.problems.join('\n')).toContain('58.75%');
    expect(audit.problems.join('\n')).toContain('below the 64.32% gate threshold');
    expect(freshnessLines(audit).join('\n')).toContain('headroom -5.57pp');
  });

  it('fails a reading whose prompt tokens moved between runs', () => {
    const data = ledger();
    const tampered: FreshnessLedger = {
      ...data,
      readings: data.readings.map((reading, index) =>
        index === 2 ? { ...reading, tokens: { ...reading.tokens, prompt: 3_838, cached: 3_546 } } : reading,
      ),
    };
    const audit = auditFreshness(tampered, inputs());
    expect(audit.promptTokensStable).toBe(false);
    expect(audit.problems.join('\n')).toContain('run 49772626932 sent 3838 prompt tokens against the canonical 3694');
    expect(freshnessLines(audit).join('\n')).toContain('prompt tokens changed');
  });

  it('reports a case that recorded more cached tokens than prompt tokens', () => {
    const data = ledger();
    const tampered: FreshnessLedger = {
      ...data,
      readings: data.readings.map((reading, index) =>
        index === 0 ? { ...reading, tokens: { prompt: 1_000, cached: 2_000, completion: 10 } } : reading,
      ),
    };
    const audit = auditFreshness({ ...tampered, readings: tampered.readings }, inputs());
    expect(audit.problems.join('\n')).toContain('cached 2000 exceeds prompt 1000');
    expect(audit.rows[0]?.billTokens).toBeNaN();
    expect(freshnessLines(audit).join('\n')).toContain('no price row');
  });

  it('refuses a ledger with no floor, no sample, no canonical run, or a zero total', () => {
    const noFloor = auditFreshness(ledger(), {
      ...inputs(),
      baseline: { floors: { dev: {} }, scoredBySplit: { dev: 1532 }, tolerancePp: 4, toleranceAtN: 239 },
    });
    expect(noFloor.problems.join('\n')).toContain("has no floor for 'macsql-prompt' on 'dev'");
    const noSample = auditFreshness(ledger(), {
      ...inputs(),
      baseline: { floors: { dev: { 'macsql-prompt': 65.9 } }, tolerancePp: 4, toleranceAtN: 239 },
    });
    expect(noSample.problems.join('\n')).toContain("names no scored sample for 'dev'");
    const missingCanonical = auditFreshness(
      { ...ledger(), canonicalRun: 'nope' },
      inputs(),
    );
    expect(missingCanonical.problems.join('\n')).toContain('names canonical run nope, which it does not carry');
    expect(missingCanonical.rows).toEqual([]);
    const empty = auditFreshness({ ...ledger(), readings: [] }, inputs());
    expect(empty.problems.join('\n')).toContain('carries no readings');
    const zero = auditFreshness(
      {
        ...ledger(),
        readings: ledger().readings.map((reading) =>
          reading.run === ledger().canonicalRun ? { ...reading, total: 0 } : reading,
        ),
      },
      inputs(),
    );
    expect(zero.problems.join('\n')).toContain('scored no questions (total 0)');
  });

  it('scales the tolerance with the reading sample size', () => {
    const data = ledger();
    const smaller: FreshnessLedger = {
      ...data,
      readings: data.readings.map((reading) => ({ ...reading, total: 600, correct: 390 })),
    };
    const audit = auditFreshness(smaller, inputs());
    expect(toleranceAt(baseline(), 1532, 600)).toBeCloseTo(2.1, 1);
    expect(audit.rows[0]?.thresholdPp).toBeCloseTo(65.9 - 2.1, 1);
    expect(toleranceAt(baseline(), 0, 10)).toBeNaN();
  });

  it('throws when a token summary records more cached tokens than prompt tokens', () => {
    expect(() => missTokens({ prompt: 10, cached: 20, completion: 1 })).toThrow('cached 20 exceeds prompt 10');
  });

  it('falls back to the baseline defaults when tolerance fields are absent', () => {
    expect(toleranceAt({}, 1_532, 1_532)).toBeCloseTo(4 * Math.sqrt(239 / 1_532), 6);
  });

  it('skips shipment decisions about another run or another arm', () => {
    const records = shipment();
    const base = records[0] as ShipmentRecord;
    const other: ShipmentRecord[] = [
      { ...base, run: 'other-run' },
      { ...base, challenger: { ...base.challenger, arm: 'some-other-arm' } },
    ];
    const audit = auditFreshness(ledger(), { ...inputs(), shipment: other });
    expect(audit.problems).toEqual([]);
  });

  it('reports a spend row with no run prefix as unknown rather than undefined', () => {
    const rows = spendRows();
    const row = rows['deepseek-chat'] as SpendBasisRow;
    const { run: _run, ...withoutRun } = row;
    const audit = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': withoutRun },
    });
    expect(audit.problems.join('\n')).toContain('is run undefined');
    expect(audit.spend?.basisRun).toBe('?');
  });

  it('flags a prompt or a cached count that moved even when the run id matches', () => {
    const rows = spendRows();
    const row = rows['deepseek-chat'] as SpendBasisRow;
    const byPrompt = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...row, prompt: 3_700 } },
    });
    expect(byPrompt.problems.join('\n')).toContain('not the latest same-arm reading');
    const byCached = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...row, cached: 3_500 } },
    });
    expect(byCached.problems.join('\n')).toContain('not the latest same-arm reading');
  });

  it('leaves the spend projection out for an unpriced model even when a row exists', () => {
    const unpriced = auditFreshness(
      { ...ledger(), model: 'no-such-model' },
      {
        ...inputs(),
        spendRows: {
          'no-such-model': { prompt: 3_694, cached: 3_511, completion: 228, run: '49772626932' },
        },
      },
    );
    expect(unpriced.spend).toBeUndefined();
    expect(unpriced.problems).toEqual([]);
  });

  it('reports a missing canonical run when the baseline also has no floor', () => {
    const audit = auditFreshness(
      { ...ledger(), canonicalRun: 'nope' },
      { baseline: {}, shipment: [] },
    );
    expect(audit.floorPp).toBeNaN();
    expect(audit.problems.join('\n')).toContain('has no floor');
    expect(audit.problems.join('\n')).toContain('names no scored sample');
  });

  it('reports an unpriced model instead of costing it at zero', () => {
    const audit = auditFreshness({ ...ledger(), model: 'no-such-model' }, inputs());
    expect(audit.rows[0]?.billYuan).toBeNaN();
    expect(audit.spend).toBeUndefined();
  });
});

describe('the command line and its self-test', () => {
  it('resolves its settings', () => {
    expect(resolveFreshnessSettings([])).toEqual({ ledger: 'eval/baseline/bird-freshness.json', json: false, selfTest: false });
    expect(resolveFreshnessSettings(['--ledger', '/tmp/x.json', '--json'])).toEqual({ ledger: '/tmp/x.json', json: true, selfTest: false });
    expect(resolveFreshnessSettings(['--ledger']).ledger).toBe('eval/baseline/bird-freshness.json');
    expect(resolveFreshnessSettings(['--self-test'])).toEqual({ ledger: 'eval/baseline/bird-freshness.json', json: false, selfTest: true });
  });

  it('prints the audit and exits zero on the real records', () => {
    const lines: string[] = [];
    expect(main([], ROOT, (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('freshness: ok');
    const json: string[] = [];
    expect(main(['--json'], ROOT, (line) => json.push(line))).toBe(0);
    expect(JSON.parse(json.join('\n')).problems).toEqual([]);
  });

  it('exits one and prints its problems when the self-test fails', () => {
    const lines: string[] = [];
    const code = main(['--self-test'], ROOT, (line) => lines.push(line), () => ({
      assertions: 1,
      problems: ['boom'],
    }));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('problem: boom');
    expect(lines.join('\n')).toContain('1 assertions, 1 problems');
  });

  it('accepts shipment and spend files with no entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freshness-tree-'));
    const root = join(dir, 'root');
    const target = join(root, 'eval', 'baseline');
    const birdDir = join(root, 'eval', 'bird');
    const spendDir = join(root, 'eval', 'spend');
    mkdirSync(target, { recursive: true });
    mkdirSync(birdDir, { recursive: true });
    mkdirSync(spendDir, { recursive: true });
    writeFileSync(join(target, 'bird-freshness.json'), JSON.stringify(ledger()));
    writeFileSync(join(target, 'bird.json'), JSON.stringify(baseline()));
    writeFileSync(join(birdDir, 'shipment.json'), JSON.stringify({}));
    writeFileSync(join(spendDir, 'per-case.json'), JSON.stringify({}));
    const lines: string[] = [];
    expect(main([], root, (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('freshness: ok');
  });

  it('exits one on a tampered ledger file and on an unreadable path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freshness-'));
    const tampered = { ...ledger(), readings: ledger().readings.map((reading, index) => index === 0 ? { ...reading, correct: 900 } : reading) };
    const path = join(dir, 'tampered.json');
    writeFileSync(path, JSON.stringify(tampered));
    const lines: string[] = [];
    expect(main(['--ledger', path], ROOT, (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('problem:');
    const missing: string[] = [];
    expect(main(['--ledger', join(dir, 'absent.json')], ROOT, (line) => missing.push(line))).toBe(1);
    expect(missing.join('\n')).toContain('ENOENT');
  });

  it('detects whether it is running as the entry point', () => {
    const self = fileURLToPath(new URL('../eval/bird/freshness.ts', import.meta.url));
    expect(isEntrypoint(undefined, 'file:///whatever.js')).toBe(false);
    expect(isEntrypoint('/some/other/file.js', 'file:///whatever.js')).toBe(false);
    expect(isEntrypoint(self, pathToFileURL(self).href)).toBe(true);
  });

  it('refuses a ledger that names the same run twice', () => {
    const duplicated: FreshnessLedger = {
      ...ledger(),
      readings: [...ledger().readings, { ...ledger().readings[2]!, correct: 900 }],
    };
    const audit = auditFreshness(duplicated, inputs());
    expect(audit.problems).toContain('the freshness ledger names run 49772626932 more than once');
    expect(audit.latest?.run).toBe('49772626932');
  });

  it('refuses a spend row priced from another arm or served set', () => {
    const rows = spendRows();
    const current = rows['deepseek-chat'] as SpendBasisRow;
    const wrongArm = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...current, arm: 'select-mixed-rule' } },
    });
    expect(wrongArm.problems).toContain(
      "the spend ledger's arm for deepseek-chat is 'select-mixed-rule', not 'macsql-prompt'",
    );
    const wrongServed = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...current, served: ['deepseek-v4'] } },
    });
    expect(wrongServed.problems).toContain(
      "the spend ledger's served models for deepseek-chat are [deepseek-v4], not [deepseek-flash]",
    );
    const reordered = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...current, served: ['deepseek-flash'] } },
    });
    expect(reordered.problems).toEqual([]);
    const emptyServed = auditFreshness(ledger(), {
      ...inputs(),
      spendRows: { ...rows, 'deepseek-chat': { ...current, served: [] } },
    });
    expect(emptyServed.problems).toEqual([]);
  });

  it('passes its own self-test', () => {
    const result = selfTest();
    expect(result.problems).toEqual([]);
    expect(result.assertions).toBeGreaterThan(0);
    const lines: string[] = [];
    expect(main(['--self-test'], ROOT, (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('3 assertions, 0 problems');
  });
});
