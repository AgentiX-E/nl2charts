import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REGISTER_PATH,
  buildReport,
  computeCost,
  loadBenchmarks,
  main,
  parseArgs,
  readClosedRegistry,
  requiredNetWins,
  validateRegister,
} from '../eval/prearms/register.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const temps: string[] = [];

interface MutableCandidate {
  id: string;
  aliases: string[];
  domain: string;
  competitor: string;
  reference: string;
  mechanism: string;
  mappedLevers: string[];
  evidence: string[];
  status: string;
  blocker?: string;
  benchmark: string;
  bar: { metric: string; denominator: number; minDeltaPp: number; alpha: number };
  zeroCallCeiling?: { kind: string; value: number; source: string };
  costBasis: Record<string, unknown>;
  decisionRule: string;
  approval: { registered: boolean; ceilingApproved: boolean; dispatched: boolean };
}

interface MutableRegister {
  schemaVersion: number;
  kind: string;
  generatedBy: string;
  note: string;
  candidates: MutableCandidate[];
}

function rawRegister(): MutableRegister {
  return JSON.parse(readFileSync(resolve(ROOT, DEFAULT_REGISTER_PATH), 'utf8')) as MutableRegister;
}

function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prearms-'));
  temps.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const target = resolve(dir, path);
    mkdirSync(resolve(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return dir;
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('prearm bar arithmetic', () => {
  it('rounds the +1.0pp bar up to whole net wins', () => {
    expect(requiredNetWins(1532, 1.0)).toBe(16);
    expect(requiredNetWins(2348, 1.0)).toBe(24);
    expect(requiredNetWins(1034, 1.0)).toBe(11);
    expect(requiredNetWins(750, 2.0)).toBe(15);
    expect(requiredNetWins(100, 1.0)).toBe(1);
  });

  it('refuses unusable bars', () => {
    expect(() => requiredNetWins(0, 1)).toThrow(/denominator/);
    expect(() => requiredNetWins(100, 0)).toThrow(/minDeltaPp/);
    expect(() => requiredNetWins(100, Number.NaN)).toThrow(/minDeltaPp/);
  });
});

describe('benchmarks from the shipped ledgers', () => {
  it('reads the four-domain denominators and the nvBench 2.0 splits', () => {
    expect(loadBenchmarks(ROOT)).toEqual({
      'bird-dev': { domain: 'text2sql', scored: 1532, metric: 'EX' },
      'cypherbench-test': { domain: 'text2cypher', scored: 2348, metric: 'EX' },
      'spider4sparql-dev': { domain: 'text2sparql', scored: 1034, metric: 'EA' },
      'nvbench2-dev': { domain: 'text2viz', scored: 750, metric: 'F1@3' },
      'nvbench2-test': { domain: 'text2viz', scored: 751, metric: 'F1@3' },
    });
  });

  it('names a missing ledger', () => {
    const dir = scratch({});
    expect(() => loadBenchmarks(dir)).toThrow(/missing eval\/bird\/shipment\.json/);
  });

  it('refuses malformed JSON in a ledger', () => {
    const dir = scratch({ 'eval/bird/shipment.json': '{not json' });
    expect(() => loadBenchmarks(dir)).toThrow(/invalid JSON/);
  });

  it('refuses a ledger row without a positive denominator', () => {
    const dir = scratch({
      'eval/bird/shipment.json': JSON.stringify({ decisions: [{ challenger: { total: 0 } }] }),
      'eval/graph/default-arm.json': JSON.stringify({ evidence: { total: 1 } }),
      'eval/baseline/spider4sparql-arm.json': JSON.stringify({ scored: 1 }),
    });
    expect(() => loadBenchmarks(dir)).toThrow(/shipment challenger total/);
  });

  it('refuses a ledger that is not an object or has no decisions', () => {
    expect(() => loadBenchmarks(scratch({ 'eval/bird/shipment.json': '[]' }))).toThrow(/shipment must be an object/);
    expect(() => loadBenchmarks(scratch({ 'eval/bird/shipment.json': '{}' }))).toThrow(/decisions must be a non-empty array/);
  });

  it('refuses a closed-lever registry without a levers array', () => {
    const dir = scratch({ 'eval/baseline/closed-levers.json': '{}' });
    expect(() => readClosedRegistry(dir)).toThrow(/closed-levers\.levers must be an array/);
  });
});

describe('cost projections', () => {
  it('reproduces the known one-call ceiling on the shipped BIRD token basis', () => {
    const cost = computeCost(
      {
        kind: 'token',
        model: 'deepseek-chat',
        promptTokensPerCase: 3694,
        cachedPromptTokensPerCase: 3511,
        completionTokensPerCase: 228,
        callsPerCase: 1,
      },
      1532,
    );
    expect(cost.kind).toBe('token');
    expect(cost.perCaseYuan).toBeCloseTo(0.00233, 5);
    expect(cost.projectedYuan).toBeCloseTo(3.5702, 4);
    expect(cost.ceilingYuan).toBe(5.36);
  });

  it('prices a multi-call token pipeline from a declared per-query token basis', () => {
    const deepeye = computeCost(
      {
        kind: 'token',
        model: 'deepseek-chat',
        promptTokensPerCase: 23210,
        cachedPromptTokensPerCase: 0,
        completionTokensPerCase: 23160,
        callsPerCase: 1,
      },
      1532,
    );
    expect(deepeye.ceilingYuan).toBe(532.45);
    const agentar = computeCost(
      {
        kind: 'token',
        model: 'deepseek-chat',
        promptTokensPerCase: 3694,
        cachedPromptTokensPerCase: 3511,
        completionTokensPerCase: 228,
        callsPerCase: 70,
      },
      1532,
    );
    expect(agentar.projectedYuan).toBeCloseTo(249.9164, 4);
    expect(agentar.ceilingYuan).toBe(374.88);
  });

  it('refuses an unpriced model and malformed token fields', () => {
    const base = {
      kind: 'token' as const,
      model: 'deepseek-chat',
      promptTokensPerCase: 3694,
      cachedPromptTokensPerCase: 3511,
      completionTokensPerCase: 228,
      callsPerCase: 1,
    };
    expect(() => computeCost({ ...base, model: 'not-a-model' }, 100)).toThrow(/no price row/);
    expect(() => computeCost({ ...base, promptTokensPerCase: -1 }, 100)).toThrow(/token/);
    expect(() => computeCost({ ...base, cachedPromptTokensPerCase: 9999 }, 100)).toThrow(/cached/);
    expect(() => computeCost({ ...base, callsPerCase: 0 }, 100)).toThrow(/callsPerCase/);
  });

  it('refuses a measured basis with a non-positive scored population', () => {
    expect(() => computeCost(
      { kind: 'measured', measuredYuan: 1, scored: 0, callsPerCase: 1, candidateCallsPerCase: 1 },
      1,
    )).toThrow(/scored/);
  });

  it('scales a measured arm bill by the candidate call budget', () => {
    const cypher = computeCost(
      { kind: 'measured', measuredYuan: 16.7852, scored: 2348, callsPerCase: 1, candidateCallsPerCase: 1 + 331 / 2348 },
      2348,
    );
    expect(cypher.projectedYuan).toBeCloseTo(19.1514, 4);
    expect(cypher.ceilingYuan).toBe(28.73);
    const sparql = computeCost(
      { kind: 'measured', measuredYuan: 1.72, scored: 1034, callsPerCase: 1369 / 1034, candidateCallsPerCase: 4.18 },
      1034,
    );
    expect(sparql.projectedYuan).toBeCloseTo(5.4303, 4);
    expect(sparql.ceilingYuan).toBe(8.15);
  });

  it('refuses a measured basis that does not match the denominator or has non-positive inputs', () => {
    const base = { kind: 'measured' as const, measuredYuan: 16.7852, scored: 2348, callsPerCase: 1, candidateCallsPerCase: 2 };
    expect(() => computeCost({ ...base, scored: 2347 }, 2348)).toThrow(/scored/);
    expect(() => computeCost({ ...base, measuredYuan: 0 }, 2348)).toThrow(/measuredYuan/);
    expect(() => computeCost({ ...base, callsPerCase: 0 }, 2348)).toThrow(/callsPerCase/);
    expect(() => computeCost({ ...base, candidateCallsPerCase: 0 }, 2348)).toThrow(/candidateCallsPerCase/);
    expect(() => computeCost(base, 0)).toThrow(/denominator/);
  });

  it('prices a zero-call design at zero and unknown kinds are refused', () => {
    expect(computeCost({ kind: 'zero-call' }, 750)).toEqual({
      kind: 'zero-call',
      perCaseYuan: 0,
      projectedYuan: 0,
      ceilingYuan: 0,
    });
    expect(() => computeCost({ kind: 'other' } as never, 750)).toThrow(/costBasis\.kind/);
  });
});

describe('the committed register', () => {
  it('validates 6 candidates across four domains with every paid arm still unapproved', () => {
    const report = buildReport(ROOT, rawRegister());
    expect(report.ok).toBe(true);
    expect(report.refusals).toEqual([]);
    expect(report.closedLevers).toEqual({
      total: 25,
      byDomain: { text2sql: 16, text2sparql: 5, text2cypher: 2, text2viz: 2 },
    });
    expect(report.candidates.map((candidate) => candidate.id)).toEqual([
      'deepeye-tool-chain-revision',
      'agentar-scaled-candidate-selection',
      'cypherguard-db-grounded-repair',
      'schemaforge-counterfactual-verifier',
      'text2viz-execution-repair',
      'stepnvis-step-dpo',
    ]);
    expect(new Set(report.candidates.map((candidate) => candidate.domain))).toEqual(
      new Set(['text2sql', 'text2cypher', 'text2sparql', 'text2viz']),
    );
    for (const candidate of report.candidates) {
      expect(candidate.dispatchable).toBe(false);
      expect(candidate.approval).toEqual({ registered: false, ceilingApproved: false, dispatched: false });
    }
    expect(report.decision.action).toBe('no-dispatch');
    expect(report.decision.awaitingApproval).toEqual([]);
    expect(report.decision.dispatchable).toEqual([]);
    const byId = new Map(report.candidates.map((candidate) => [candidate.id, candidate]));
    expect(byId.get('deepeye-tool-chain-revision')?.cost).toMatchObject({ projectedYuan: 354.9644, ceilingYuan: 532.45 });
    expect(byId.get('agentar-scaled-candidate-selection')?.cost).toMatchObject({ ceilingYuan: 374.88 });
    expect(byId.get('cypherguard-db-grounded-repair')?.cost).toMatchObject({ ceilingYuan: 28.73 });
    expect(byId.get('schemaforge-counterfactual-verifier')?.cost).toMatchObject({ ceilingYuan: 8.15 });
    expect(byId.get('text2viz-execution-repair')?.cost).toEqual({ kind: 'zero-call', perCaseYuan: 0, projectedYuan: 0, ceilingYuan: 0 });
    expect(byId.get('text2viz-execution-repair')?.ceilingMeetsBar).toBe(false);
    expect(byId.get('deepeye-tool-chain-revision')?.requiredNetWins).toBe(16);
    expect(byId.get('cypherguard-db-grounded-repair')?.requiredNetWins).toBe(24);
    expect(byId.get('schemaforge-counterfactual-verifier')?.requiredNetWins).toBe(11);
    expect(byId.get('text2viz-execution-repair')?.requiredNetWins).toBe(15);
  });

  it('validates every candidate status rule and name collision through targeted mutations', () => {
    const cases: Array<[string, (register: MutableRegister) => void, RegExp]> = [
      ['non-object register', (register) => { (register as unknown as Record<string, unknown>).schemaVersion = 2; }, /schemaVersion/],
      ['wrong kind', (register) => { register.kind = 'other'; }, /kind/],
      ['wrong producer', (register) => { register.generatedBy = 'somebody'; }, /generatedBy/],
      ['empty note', (register) => { register.note = ''; }, /note/],
      ['no candidates', (register) => { register.candidates = []; }, /candidates/],
      ['duplicate id', (register) => { register.candidates[1]!.id = register.candidates[0]!.id; }, /duplicate/],
      ['duplicate alias', (register) => { register.candidates[1]!.aliases = [register.candidates[0]!.id]; }, /duplicate|alias/],
      ['unknown domain', (register) => { register.candidates[0]!.domain = 'text2graph'; }, /domain/],
      ['unknown benchmark', (register) => { register.candidates[0]!.benchmark = 'other'; }, /benchmark/],
      ['benchmark domain mismatch', (register) => { register.candidates[0]!.benchmark = 'cypherbench-test'; }, /benchmark/],
      ['bar denominator mismatch', (register) => { register.candidates[0]!.bar.denominator = 1531; }, /denominator/],
      ['bar metric mismatch', (register) => { register.candidates[0]!.bar.metric = 'EA'; }, /metric/],
      ['bar minDeltaPp invalid', (register) => { register.candidates[0]!.bar.minDeltaPp = 0; }, /minDeltaPp/],
      ['bar alpha invalid', (register) => { register.candidates[0]!.bar.alpha = 1; }, /alpha/],
      ['missing evidence', (register) => { register.candidates[0]!.evidence = ['eval/no-such-file.ts']; }, /evidence/],
      ['escaping evidence', (register) => { register.candidates[0]!.evidence = ['../package.json']; }, /evidence/],
      ['mapped lever unknown', (register) => { register.candidates[0]!.mappedLevers = ['not-a-lever']; }, /mapped lever/],
      ['mapped lever wrong domain', (register) => { register.candidates[0]!.mappedLevers = ['error-rewrite']; }, /domain/],
      ['measured-closed without levers', (register) => { register.candidates[0]!.mappedLevers = []; }, /measured-closed/],
      ['below-bar without ceiling', (register) => { delete register.candidates[4]!.zeroCallCeiling; }, /below-bar/],
      ['below-bar clears its bar', (register) => { register.candidates[4]!.zeroCallCeiling = { kind: 'delta-pp', value: 3, source: 'x' }; }, /below-bar/],
      ['blocked without blocker', (register) => { delete register.candidates[2]!.blocker; }, /blocker/],
      ['training-dependent without blocker', (register) => { delete register.candidates[5]!.blocker; }, /blocker/],
      ['ceiling unknown kind', (register) => { register.candidates[4]!.zeroCallCeiling = { kind: 'other', value: 1, source: 'x' }; }, /ceiling/],
      ['ceiling negative net wins', (register) => { register.candidates[4]!.zeroCallCeiling = { kind: 'net-wins', value: -1, source: 'x' }; }, /ceiling/],
      ['ceiling missing source', (register) => { register.candidates[4]!.zeroCallCeiling = { kind: 'net-wins', value: 1, source: '' }; }, /source/],
      ['cost basis invalid', (register) => { register.candidates[0]!.costBasis = { kind: 'token', model: 'nope', promptTokensPerCase: 1, cachedPromptTokensPerCase: 0, completionTokensPerCase: 1, callsPerCase: 1 }; }, /no price row/],
      ['approval flags not booleans', (register) => { (register.candidates[0]!.approval as unknown as Record<string, unknown>).registered = 'no'; }, /approval/],
      ['closed arm marked allocated', (register) => { register.candidates[0]!.approval = { registered: true, ceilingApproved: false, dispatched: false }; }, /approval/],
      ['dispatched without approval', (register) => { register.candidates[0]!.approval = { registered: true, ceilingApproved: false, dispatched: true }; }, /approval/],
      ['domain coverage missing', (register) => { register.candidates = register.candidates.filter((candidate) => candidate.domain !== 'text2viz'); }, /cover/],
      ['non-object candidate', (register) => { (register.candidates as unknown[]).push('bad'); }, /candidate/],
      ['aliases not an array', (register) => { (register.candidates[0] as unknown as Record<string, unknown>).aliases = 'x'; }, /aliases/],
      ['mapped levers not an array', (register) => { (register.candidates[0] as unknown as Record<string, unknown>).mappedLevers = 'x'; }, /mappedLevers/],
      ['empty id', (register) => { register.candidates[0]!.id = ''; }, /id/],
      ['non-string benchmark', (register) => { (register.candidates[0] as unknown as Record<string, unknown>).benchmark = 7; }, /benchmark/],
      ['bar not an object', (register) => { (register.candidates[0] as unknown as Record<string, unknown>).bar = null; }, /bar/],
      ['empty metric', (register) => { register.candidates[0]!.bar.metric = ''; }, /metric/],
      ['non-numeric denominator', (register) => { (register.candidates[0]!.bar as unknown as Record<string, unknown>).denominator = '1532'; }, /denominator/],
      ['empty competitor', (register) => { register.candidates[0]!.competitor = ''; }, /competitor/],
      ['empty evidence', (register) => { register.candidates[0]!.evidence = []; }, /evidence/],
      ['unknown status', (register) => { register.candidates[0]!.status = 'maybe'; }, /status/],
      ['empty blocker', (register) => { register.candidates[2]!.blocker = ''; }, /blocker/],
      ['ceiling not an object', (register) => { (register.candidates[4] as unknown as Record<string, unknown>).zeroCallCeiling = 'x'; }, /ceiling/],
      ['delta-pp negative ceiling', (register) => { register.candidates[4]!.zeroCallCeiling = { kind: 'delta-pp', value: -1, source: 'x' }; }, /ceiling/],
      ['cost basis not an object', (register) => { (register.candidates[0] as unknown as Record<string, unknown>).costBasis = 'x'; }, /costBasis/],
      ['approval not an object', (register) => { (register.candidates[0] as unknown as Record<string, unknown>).approval = null; }, /approval/],
    ];
    for (const [label, mutate, pattern] of cases) {
      const register = rawRegister();
      mutate(register);
      const problems = validateRegister(ROOT, register);
      expect(problems.join(' '), label).toMatch(pattern);
    }
  });

  it('refuses a name that matches a closed lever id or alias', () => {
    const register = rawRegister();
    register.candidates[0]!.aliases = ['cross-vendor'];
    expect(validateRegister(ROOT, register).join(' ')).toMatch(/closed lever/);
  });

  it('refuses a register that is not an object or whose candidates are not a list', () => {
    expect(validateRegister(ROOT, null).join(' ')).toMatch(/register/);
    expect(validateRegister(ROOT, { schemaVersion: 1, kind: 'prearm-design-register', generatedBy: 'eval/prearms/register.ts', note: 'x' }).join(' ')).toMatch(/candidates/);
  });

  it('reports unreadable benchmark ledgers instead of crashing', () => {
    const dir = scratch({});
    const problems = validateRegister(dir, rawRegister());
    expect(problems.join(' ')).toMatch(/prearm register/);
  });

  it('refuses a mapped lever that exists in the registry but is still open', () => {
    const dir = scratch({
      'eval/bird/shipment.json': JSON.stringify({ decisions: [{ challenger: { total: 1532 } }] }),
      'eval/graph/default-arm.json': JSON.stringify({ evidence: { total: 2348 } }),
      'eval/baseline/spider4sparql-arm.json': JSON.stringify({ scored: 1034 }),
      'eval/baseline/closed-levers.json': JSON.stringify({
        levers: [{ id: 'open-lever', domain: 'text2sql', verdict: 'open', reason: 'pending' }],
      }),
      'dummy.txt': 'x',
    });
    const register = rawRegister();
    for (const candidate of register.candidates) candidate.evidence = ['dummy.txt'];
    register.candidates[0]!.mappedLevers = ['open-lever'];
    expect(validateRegister(dir, register).join(' ')).toMatch(/open-lever.*not closed/);
  });

  it('reports a closed-lever registry that cannot be read', () => {
    const dir = scratch({
      'eval/bird/shipment.json': JSON.stringify({ decisions: [{ challenger: { total: 1532 } }] }),
      'eval/graph/default-arm.json': JSON.stringify({ evidence: { total: 2348 } }),
      'eval/baseline/spider4sparql-arm.json': JSON.stringify({ scored: 1034 }),
    });
    expect(validateRegister(dir, rawRegister()).join(' ')).toMatch(/missing eval\/baseline\/closed-levers\.json/);
  });

  it('buildReport refuses an invalid register', () => {
    const register = rawRegister();
    register.candidates = [];
    expect(() => buildReport(ROOT, register)).toThrow(/candidates/);
  });
});

describe('a ready candidate still needs both approvals before it dispatches', () => {
  function readyRegister(): MutableRegister {
    const register = rawRegister();
    const candidate = register.candidates[4]!;
    candidate.status = 'ready-for-approval';
    delete candidate.blocker;
    candidate.zeroCallCeiling = { kind: 'net-wins', value: 20, source: 'unit test ceiling' };
    candidate.costBasis = { kind: 'zero-call' };
    return register;
  }

  it('refuses a ready candidate backed only by a zero-call cost basis', () => {
    expect(validateRegister(ROOT, readyRegister()).join(' ')).toMatch(/ready-for-approval/);
  });

  it('marks an approved ready candidate awaiting approval and then dispatchable', () => {
    const register = readyRegister();
    register.candidates[4]!.costBasis = {
      kind: 'token',
      model: 'deepseek-chat',
      promptTokensPerCase: 1000,
      cachedPromptTokensPerCase: 800,
      completionTokensPerCase: 100,
      callsPerCase: 1,
    };
    const awaiting = buildReport(ROOT, register);
    expect(awaiting.decision).toMatchObject({
      action: 'awaiting-approval',
      awaitingApproval: ['text2viz-execution-repair'],
      dispatchable: [],
    });
    register.candidates[4]!.approval = { registered: true, ceilingApproved: true, dispatched: true };
    const approved = buildReport(ROOT, register);
    expect(approved.decision.action).toBe('dispatchable');
    expect(approved.decision.dispatchable).toEqual(['text2viz-execution-repair']);
    expect(approved.candidates.find((candidate) => candidate.id === 'text2viz-execution-repair')?.dispatchable).toBe(true);
  });

  it('refuses inconsistent ready approvals', () => {
    const register = readyRegister();
    register.candidates[4]!.costBasis = {
      kind: 'token',
      model: 'deepseek-chat',
      promptTokensPerCase: 1000,
      cachedPromptTokensPerCase: 800,
      completionTokensPerCase: 100,
      callsPerCase: 1,
    };
    register.candidates[4]!.approval = { registered: false, ceilingApproved: true, dispatched: false };
    expect(validateRegister(ROOT, register).join(' ')).toMatch(/approval/);
    register.candidates[4]!.approval = { registered: true, ceilingApproved: true, dispatched: false };
    expect(validateRegister(ROOT, register)).toEqual([]);
    register.candidates[4]!.approval = { registered: true, ceilingApproved: false, dispatched: true };
    expect(validateRegister(ROOT, register).join(' ')).toMatch(/approval/);
  });

  it('requires a ready ceiling that clears its bar when one is declared', () => {
    const register = readyRegister();
    register.candidates[4]!.costBasis = {
      kind: 'token',
      model: 'deepseek-chat',
      promptTokensPerCase: 1000,
      cachedPromptTokensPerCase: 800,
      completionTokensPerCase: 100,
      callsPerCase: 1,
    };
    register.candidates[4]!.zeroCallCeiling = { kind: 'net-wins', value: 1, source: 'too small' };
    expect(validateRegister(ROOT, register).join(' ')).toMatch(/ready-for-approval/);
  });
});

describe('the prearm CLI', () => {
  it('parses --check, --out and --file and refuses malformed invocations', () => {
    expect(parseArgs(['--check'])).toEqual({ check: true });
    expect(parseArgs(['--out', 'r.json'])).toEqual({ check: false, out: 'r.json' });
    expect(parseArgs(['--check', '--file', 'x.json'])).toEqual({ check: true, file: 'x.json' });
    expect(() => parseArgs([])).toThrow(/--check or --out/);
    expect(() => parseArgs(['--check', '--out', 'x'])).toThrow(/one of/);
    expect(() => parseArgs(['--out'])).toThrow(/value/);
    expect(() => parseArgs(['--wat'])).toThrow(/unrecognized/);
  });

  it('checks the real register and writes a report to --out', () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const outDir = mkdtempSync(join(tmpdir(), 'prearms-out-'));
    temps.push(outDir);
    const out = join(outDir, 'nested', 'report.json');
    const check = main(['--check'], { log: (line) => logs.push(line), error: (line) => errors.push(line) });
    expect(check).toBe(0);
    expect(errors).toEqual([]);
    expect(logs.join(' ')).toMatch(/prearm register: 6 candidates across 4 domains/);
    const wrote: string[] = [];
    const code = main(['--out', out], {
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
      write: ((path: string, data: string) => {
        wrote.push(`${path}:${String(data.length)}`);
        writeFileSync(path, data);
      }) as typeof writeFileSync,
    });
    expect(code).toBe(0);
    expect(wrote).toHaveLength(1);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { ok: boolean; decision: { action: string } };
    expect(report.ok).toBe(true);
    expect(report.decision.action).toBe('no-dispatch');
  });

  it('uses the console sinks by default when none are injected', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(main(['--check'])).toBe(0);
    expect(main(['--unknown'])).toBe(1);
    expect(log).toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    log.mockRestore();
    error.mockRestore();
  });

  it('reports invalid registers and unreadable files with a non-zero exit', () => {
    const errors: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'prearms-cli-'));
    temps.push(dir);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ ...rawRegister(), candidates: [] }));
    const invalid = main(['--check', '--file', bad], { log: () => {}, error: (line) => errors.push(line) });
    expect(invalid).toBe(1);
    expect(errors.join(' ')).toMatch(/candidates/);
    errors.length = 0;
    const missing = main(['--check', '--file', join(dir, 'nope.json')], { log: () => {}, error: (line) => errors.push(line) });
    expect(missing).toBe(1);
    expect(errors.join(' ')).toMatch(/missing|ENOENT/);
    errors.length = 0;
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{');
    const malformed = main(['--check', '--file', broken], { log: () => {}, error: (line) => errors.push(line) });
    expect(malformed).toBe(1);
    expect(errors.join(' ')).toMatch(/invalid JSON|Unexpected/);
    errors.length = 0;
    const missingRoot = main(['--check', '--file', join(dir, 'nope.json')], { root: dir, log: () => {}, error: (line) => errors.push(line) });
    expect(missingRoot).toBe(1);
    expect(errors.join(' ')).toMatch(/prearm register/);
  });
});
