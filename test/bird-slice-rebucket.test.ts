/**
 * The round-467 BIRD failure re-bucket and mechanism ceiling, verified offline against the
 * committed frozen slice artifact, closed-lever registry and pre-registration.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeName } from '../tools/check-closed-levers.mjs';
import type { LeverRegistry } from '../tools/check-closed-levers.mjs';
import {
  BAR_ALPHA,
  BLOCK_MAX_CHARS,
  COST_BASIS,
  DEFAULT_ARTIFACT,
  DEFAULT_LEVERS,
  DEFAULT_OUT,
  DEFAULT_PREARM,
  FULL_BAR_PP,
  FULL_CAP_CNY,
  FULL_DEV_N,
  FULL_NET_WINS,
  MECHANISM_ALIASES,
  MECHANISM_ID,
  RELATED_CLOSED_LEVERS,
  SAFETY_MULTIPLE,
  SLICE_BAR_PP,
  SLICE_CAP_CNY,
  auditMechanism,
  censusRows,
  closedLeverIndex,
  main,
  minDiscordantNetWins,
  parseArgs,
  priceCost,
  priceMechanism,
  rebucketReport,
  runCli,
  sliceBarFacts,
  validatePreregistration,
} from '../eval/bird/slice-rebucket.js';
import type { ArmCensus, CostProjection, RebucketReport } from '../eval/bird/slice-rebucket.js';
import { loadRebucketArtifact } from '../eval/bird/slice-freeze.js';
import type { RebucketArtifact } from '../eval/bird/slice-freeze.js';
import { ROOT } from '../eval/run.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bird-slice-rebucket-'));
  dirs.push(dir);
  return dir;
}

const artifact = (): RebucketArtifact => loadRebucketArtifact(join(ROOT, DEFAULT_ARTIFACT));
const registryRaw = (): unknown => JSON.parse(readFileSync(join(ROOT, DEFAULT_LEVERS), 'utf8')) as unknown;
const prearmRaw = (): Record<string, any> =>
  JSON.parse(readFileSync(join(ROOT, DEFAULT_PREARM), 'utf8')) as Record<string, any>;

function loadedRegistry(): { registry: LeverRegistry; known: ReadonlyMap<string, string> } {
  return closedLeverIndex(registryRaw());
}

function realReport(): RebucketReport {
  const { registry } = loadedRegistry();
  return rebucketReport(artifact(), registry, () => '2026-12-30T00:00:00.000Z');
}

function tinyArtifact(predicateFailures: number): RebucketArtifact {
  const ids = [1, 2];
  const failure = (id: number) => ({ id, passed: false as const, sql: 'SELECT wrong' });
  const arm = (failures: number) => ({ passed: ids.length - failures, total: ids.length, failures: ids.slice(0, failures).map(failure) });
  return {
    schemaVersion: 1,
    kind: 'bird-slice-rebucket',
    note: 'tiny',
    slice: { digest: '0000000000000000', corpusDigest: '0000000000000000', databases: ['d'], questionIds: ids, perDatabase: 2 },
    questions: ids.map((id) => ({ id, db: 'd', difficulty: 'simple', question: `q${String(id)}`, evidence: '', gold: 'SELECT gold' })),
    runs: {
      chat: { model: 'chat', run: 1, artifactSha256: 'a'.repeat(64), arms: { schema: arm(predicateFailures), guide: arm(0), inline: arm(0) } },
      reasoner: { model: 'reasoner', run: 2, artifactSha256: 'b'.repeat(64), arms: { schema: arm(0), guide: arm(0), inline: arm(0) } },
    },
  };
}

function costWith(over: Partial<CostProjection>): CostProjection {
  return { ...priceCost(), ...over };
}

describe('committed artifact, census and closed-lever audit', () => {
  it('re-buckets all six round-452 arms on the frozen 60-question slice', () => {
    const rows = censusRows(artifact());
    expect(rows.map((row) => `${row.run}/${row.arm}`)).toEqual([
      'chat/schema',
      'chat/guide',
      'chat/inline',
      'reasoner/schema',
      'reasoner/guide',
      'reasoner/inline',
    ]);
    const byKey = new Map(rows.map((row) => [`${row.run}/${row.arm}`, row]));
    const bucketsOf = (key: string): Record<string, number> => {
      const row = byKey.get(key) as ArmCensus;
      return Object.fromEntries(Object.entries(row.buckets).filter(([, value]) => value > 0));
    };
    expect(byKey.get('chat/schema')).toMatchObject({ passed: 39, total: 60, failed: 21, accuracyPct: 65, model: 'deepseek-chat' });
    expect(bucketsOf('chat/schema')).toEqual({ 'table-set': 3, predicate: 15, projection: 2, window: 1 });
    expect(byKey.get('chat/guide')).toMatchObject({ passed: 40, failed: 20, accuracyPct: 66.67 });
    expect(bucketsOf('chat/guide')).toEqual({ 'table-set': 3, predicate: 12, aggregate: 2, projection: 3 });
    expect(byKey.get('chat/inline')).toMatchObject({ passed: 38, failed: 22, accuracyPct: 63.33 });
    expect(bucketsOf('chat/inline')).toEqual({ 'table-set': 3, predicate: 14, aggregate: 1, projection: 4 });
    expect(byKey.get('reasoner/schema')).toMatchObject({ passed: 39, failed: 21, model: 'deepseek-reasoner' });
    expect(bucketsOf('reasoner/schema')).toEqual({ 'table-set': 4, predicate: 15, projection: 2 });
    expect(byKey.get('reasoner/guide')).toMatchObject({ passed: 39, failed: 21 });
    expect(bucketsOf('reasoner/guide')).toEqual({ 'table-set': 4, predicate: 13, aggregate: 1, projection: 3 });
    expect(byKey.get('reasoner/inline')).toMatchObject({ passed: 40, failed: 20 });
    expect(bucketsOf('reasoner/inline')).toEqual({ 'table-set': 4, predicate: 13, aggregate: 1, projection: 2 });
  });

  it('refuses a failure whose gold statement is missing from the artifact', () => {
    const base = artifact();
    expect(() => censusRows({ ...base, questions: base.questions.slice(1) })).toThrow(/has no gold statement in the artifact/);
  });

  it('indexes lever ids and aliases and refuses a malformed registry', () => {
    const { registry, known } = loadedRegistry();
    expect(registry.levers).toHaveLength(36);
    expect(known.get(normalizeName('bird-error-rewrite'))).toBe('bird-error-rewrite');
    expect(known.get(normalizeName('cross_vendor'))).toBe('cross-vendor');
    expect(known.get(normalizeName('BACKBONE-WIDE'))).toBe('backbone-wide');

    expect(() => closedLeverIndex(null)).toThrow(/registry must be an object/);
    expect(() => closedLeverIndex([])).toThrow(/registry must be an object/);
    expect(() => closedLeverIndex({})).toThrow(/registry\.levers must be an array/);
    expect(() => closedLeverIndex({ levers: [null] })).toThrow(/levers\[0\] must be an object/);
    expect(() => closedLeverIndex({ levers: [{ id: '', verdict: 'closed', reason: 'r' }] })).toThrow(/id must be a non-empty string/);
    expect(() => closedLeverIndex({ levers: [{ id: 'a', verdict: 'maybe', reason: 'r' }] })).toThrow(/verdict must be closed or open/);
    expect(() => closedLeverIndex({ levers: [{ id: 'a', verdict: 'closed' }] })).toThrow(/reason must be a string/);
    expect(() => closedLeverIndex({ levers: [{ id: 'a', verdict: 'closed', reason: 'r', aliases: 'x' }] })).toThrow(
      /aliases must be an array of strings/,
    );
    expect(() => closedLeverIndex({ levers: [{ id: 'a', verdict: 'closed', reason: 'r', aliases: [1] }] })).toThrow(
      /aliases must be an array of strings/,
    );

    const custom = closedLeverIndex({
      note: 7,
      levers: [
        { id: 'a', verdict: 'closed', reason: 'r', evidence: 'run 1', aliases: ['al'] },
        { id: 'b', verdict: 'open', reason: 'pending', aliases: ['AL'] },
      ],
    });
    expect(custom.registry.note).toBe('');
    expect(custom.registry.levers[0]).toMatchObject({ evidence: 'run 1', aliases: ['al'] });
    expect(custom.registry.levers[1]?.evidence).toBeUndefined();
    expect(custom.known.get('al')).toBe('a');
  });

  it('accepts the new mechanism name and refuses a closed, open or missing citation', () => {
    const { registry, known } = loadedRegistry();
    const audit = auditMechanism(registry, known);
    expect(audit).toMatchObject({ mechanism: MECHANISM_ID, allowed: true, unregistered: true });
    expect(audit.aliases.map((entry) => entry.name)).toEqual([...MECHANISM_ALIASES]);
    expect(audit.relatedClosedLevers).toEqual([...RELATED_CLOSED_LEVERS]);
    expect(audit.reason).toContain('is not in the registry');

    const withLever = (lever: Record<string, unknown>): { registry: LeverRegistry; known: ReadonlyMap<string, string> } =>
      closedLeverIndex({ levers: [...registry.levers, lever] });
    const closed = withLever({ id: MECHANISM_ID, verdict: 'closed', reason: 'because', evidence: 'run 1' });
    expect(() => auditMechanism(closed.registry, closed.known)).toThrow(/mechanism evidence-predicate-recovery is closed/);
    const open = withLever({ id: MECHANISM_ID, verdict: 'open', reason: 'pending' });
    expect(() => auditMechanism(open.registry, open.known)).toThrow(/already registered as an open lever/);
    const aliasClosed = withLever({ id: 'other-lever', verdict: 'closed', reason: 'because', evidence: 'run 1', aliases: [MECHANISM_ALIASES[0]] });
    expect(() => auditMechanism(aliasClosed.registry, aliasClosed.known)).toThrow(/mechanism alias evidence-grounded-predicate-recovery is closed/);
    const aliasOpen = withLever({ id: 'other-lever', verdict: 'open', reason: 'pending', aliases: [MECHANISM_ALIASES[1]] });
    expect(() => auditMechanism(aliasOpen.registry, aliasOpen.known)).toThrow(/mechanism alias evidence-predicate-block is already registered/);

    const withoutRelated = closedLeverIndex({ levers: registry.levers.filter((lever) => lever.id !== RELATED_CLOSED_LEVERS[0]) });
    expect(() => auditMechanism(withoutRelated.registry, withoutRelated.known)).toThrow(
      new RegExp(`related closed lever ${RELATED_CLOSED_LEVERS[0]} is not in the registry`),
    );
    const opened = closedLeverIndex({
      levers: registry.levers.map((lever) => (lever.id === RELATED_CLOSED_LEVERS[1] ? { ...lever, verdict: 'open' } : lever)),
    });
    expect(() => auditMechanism(opened.registry, opened.known)).toThrow(new RegExp(`${RELATED_CLOSED_LEVERS[1]}.*not closed`));
  });
});

describe('mechanism ceiling and cost projection', () => {
  it('computes reach, bar arithmetic and both ceiling verdicts', () => {
    const { registry, known } = loadedRegistry();
    const audit = auditMechanism(registry, known);
    const rows = censusRows(artifact());
    const pricing = priceMechanism(rows, audit);
    expect(pricing).toMatchObject({
      id: MECHANISM_ID,
      aliases: [...MECHANISM_ALIASES],
      targetBuckets: ['predicate'],
      blockMaxChars: BLOCK_MAX_CHARS,
      blockTokensPerQuestion: 150,
      callsPerQuestion: 1,
      reach: 15,
      reachPct: 25,
      barPp: SLICE_BAR_PP,
      barNetWins: 3,
      minDiscordantNetWins: 6,
      clearsBar: true,
      verdict: 'ceiling-clears-bar',
    });
    const strict = priceMechanism(rows, audit, 30);
    expect(strict).toMatchObject({ reachPct: 25, barPp: 30, barNetWins: 18, clearsBar: false, verdict: 'closed-in-writing' });
    expect(() => priceMechanism(rows.filter((row) => !(row.run === 'chat' && row.arm === 'schema')), audit)).toThrow(
      /census has no chat schema baseline row/,
    );
    expect(minDiscordantNetWins(60)).toBe(6);
    expect(minDiscordantNetWins(2, 0)).toBe(3);
    expect(sliceBarFacts()).toEqual({ n: 60, minDeltaPp: 5, minDiscordantNetWins: 6, alpha: 0.05 });
  });

  it('projects the paired slice and full-dev bills from the measured token basis', () => {
    const cost = priceCost();
    expect(cost).toEqual({
      model: 'deepseek-chat',
      basis: {
        questions: 60,
        promptTokens: 149_723,
        cachedPromptTokens: 139_122,
        completionTokens: 2_615,
        blockTokensPerQuestion: 150,
      },
      baselineSliceCny: 0.0477,
      treatmentSliceCny: 0.0657,
      pairedSliceCny: 0.1134,
      pairedSliceSafetyCny: 0.1701,
      sliceCapCny: SLICE_CAP_CNY,
      sliceFits: true,
      fullDevN: FULL_DEV_N,
      pairedFullDevCny: 2.8955,
      pairedFullDevSafetyCny: 4.3433,
      fullCapCny: FULL_CAP_CNY,
      fullFits: true,
      safetyMultiple: SAFETY_MULTIPLE,
    });
    expect(COST_BASIS.questions).toBe(60);
    expect(FULL_BAR_PP).toBe(1);
    expect(FULL_NET_WINS).toBe(16);
    expect(BAR_ALPHA).toBe(0.05);
  });

  it('builds the report and records every decision path', () => {
    const { registry } = loadedRegistry();
    const report = realReport();
    expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(report.round).toBe(467);
    expect(report.slice).toEqual({
      digest: '2f0843cacf0704c7',
      corpusDigest: 'db9e8a1aba23ddd9',
      databases: ['card_games', 'european_football_2', 'formula_1'],
      questions: 60,
      perDatabase: 20,
    });
    expect(report.decision).toEqual({
      action: 'preregister',
      mechanism: MECHANISM_ID,
      reason: `the ${MECHANISM_ID} reach 25pp clears the +5pp slice bar and both staged caps fit`,
    });
    expect(rebucketReport(artifact(), registry).generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const sliceOver = rebucketReport(artifact(), registry, () => 'x', costWith({ sliceFits: false }));
    expect(sliceOver.decision).toEqual({ action: 'no-new-arm', mechanism: null, reason: 'the staged cost projection exceeds a cap' });
    const fullOver = rebucketReport(artifact(), registry, () => 'x', costWith({ fullFits: false }));
    expect(fullOver.decision.action).toBe('no-new-arm');

    const tiny = tinyArtifact(0);
    const tinyReport = rebucketReport(tiny, registry, () => 'x');
    expect(tinyReport.mechanism).toMatchObject({ reach: 0, reachPct: 0, clearsBar: false, verdict: 'closed-in-writing' });
    expect(tinyReport.decision).toEqual({
      action: 'no-new-arm',
      mechanism: null,
      reason: `the ${MECHANISM_ID} reach 0pp misses the +5pp slice bar`,
    });
  });
});

describe('registration agreement', () => {
  it('accepts the committed registration against the measured report', () => {
    const report = realReport();
    expect(() => validatePreregistration(prearmRaw(), report)).not.toThrow();
  });

  it('refuses every field that disagrees with the measurement', () => {
    const report = realReport();
    const check = (mutate: (copy: Record<string, any>) => void, pattern: RegExp): void => {
      const copy = structuredClone(prearmRaw());
      mutate(copy);
      expect(() => validatePreregistration(copy, report)).toThrow(pattern);
    };
    expect(() => validatePreregistration(null, report)).toThrow(/preregistration must be an object/);
    expect(() => validatePreregistration([], report)).toThrow(/preregistration must be an object/);
    check((copy) => { copy.schemaVersion = 2; }, /schemaVersion must be 1/);
    check((copy) => { copy.kind = 'x'; }, /kind must be bird-mechanism-preregistration/);
    check((copy) => { copy.round = 465; }, /round must be 467/);
    check((copy) => { copy.armRound = 467; }, /armRound must be 468/);
    check((copy) => { copy.status = 'dispatched'; }, /status must be registered-not-dispatched/);
    check((copy) => { copy.arm = null; }, /preregistration arm must be an object/);
    check((copy) => { copy.arm.id = 'other'; }, /arm\.id is other/);
    check((copy) => { copy.arm.callsPerQuestion = 2; }, /arm\.callsPerQuestion is 2/);
    check((copy) => { copy.arm.blockMaxChars = 100; }, /arm\.blockMaxChars is 100/);
    check((copy) => { copy.ceiling = null; }, /preregistration ceiling must be an object/);
    check((copy) => { copy.ceiling.artifact = 'x.json'; }, /ceiling\.artifact must be/);
    check((copy) => { copy.ceiling.sliceDigest = '0000000000000000'; }, /ceiling\.sliceDigest is/);
    check((copy) => { copy.ceiling.bucket = 'projection'; }, /ceiling\.bucket is projection/);
    check((copy) => { copy.ceiling.reach = 14; }, /ceiling\.reach is 14/);
    check((copy) => { copy.ceiling.reach = '15'; }, /ceiling\.reach is 15/);
    check((copy) => { copy.ceiling.reach = Number.NaN; }, /ceiling\.reach is NaN/);
    check((copy) => { copy.ceiling.reachPct = 24; }, /ceiling\.reachPct is 24/);
    check((copy) => { copy.ceiling.barPp = 4; }, /ceiling\.barPp is 4/);
    check((copy) => { copy.ceiling.verdict = 'closed-in-writing'; }, /ceiling\.verdict is/);
    check((copy) => { copy.bar = null; }, /preregistration bar must be an object/);
    check((copy) => { copy.bar.sliceN = 59; }, /bar\.sliceN is 59/);
    check((copy) => { copy.bar.minDeltaPp = 4; }, /bar\.minDeltaPp is 4/);
    check((copy) => { copy.bar.alpha = 0.1; }, /bar\.alpha is 0.1/);
    check((copy) => { copy.bar.minDiscordantNetWins = 5; }, /bar\.minDiscordantNetWins is 5/);
    check((copy) => { copy.bar.fullDev = null; }, /bar\.fullDev must be an object/);
    check((copy) => { copy.bar.fullDev.n = 1531; }, /bar\.fullDev\.n is 1531/);
    check((copy) => { copy.bar.fullDev.minDeltaPp = 2; }, /bar\.fullDev\.minDeltaPp is 2/);
    check((copy) => { copy.bar.fullDev.netWins = 15; }, /bar\.fullDev\.netWins is 15/);
    check((copy) => { copy.bar.fullDev.alpha = 0.1; }, /bar\.fullDev\.alpha is 0.1/);
    check((copy) => { copy.cost = null; }, /preregistration cost must be an object/);
    check((copy) => { copy.cost.pairedSliceCny = 1; }, /cost\.pairedSliceCny is 1/);
    check((copy) => { copy.cost.pairedSliceCny = Number.NaN; }, /cost\.pairedSliceCny is NaN/);
    check((copy) => { copy.cost.pairedSliceSafetyCny = 1; }, /cost\.pairedSliceSafetyCny is 1/);
    check((copy) => { copy.cost.sliceCapCny = 2; }, /cost\.sliceCapCny is 2/);
    check((copy) => { copy.cost.pairedFullDevCny = 1; }, /cost\.pairedFullDevCny is 1/);
    check((copy) => { copy.cost.pairedFullDevSafetyCny = 1; }, /cost\.pairedFullDevSafetyCny is 1/);
    check((copy) => { copy.cost.fullCapCny = 2; }, /cost\.fullCapCny is 2/);
    check((copy) => { copy.cost.safetyMultiple = 2; }, /cost\.safetyMultiple is 2/);
    check((copy) => { copy.approval = null; }, /preregistration approval must be an object/);
    check((copy) => { copy.approval.registered = true; }, /approval\.registered must be false/);
    check((copy) => { copy.approval.ceilingApproved = true; }, /approval\.ceilingApproved must be false/);
    check((copy) => { copy.approval.dispatched = true; }, /approval\.dispatched must be false/);
  });
});

describe('CLI', () => {
  it('parses every flag, defaults and refusals', () => {
    expect(parseArgs([])).toEqual({
      artifact: DEFAULT_ARTIFACT,
      levers: DEFAULT_LEVERS,
      prearm: DEFAULT_PREARM,
      out: DEFAULT_OUT,
    });
    expect(parseArgs(['--artifact', 'a', '--levers', 'l', '--prearm', 'p', '--out', 'o'])).toEqual({
      artifact: 'a',
      levers: 'l',
      prearm: 'p',
      out: 'o',
    });
    expect(() => parseArgs(['--artifact'])).toThrow(/--artifact needs a value/);
    expect(() => parseArgs(['--artifact', '--levers', 'l'])).toThrow(/--artifact needs a value/);
    expect(() => parseArgs(['--levers'])).toThrow(/--levers needs a value/);
    expect(() => parseArgs(['--prearm'])).toThrow(/--prearm needs a value/);
    expect(() => parseArgs(['--out'])).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--bogus'])).toThrow(/unrecognized argument: --bogus/);
  });

  it('writes the report through main, prints every arm row and validates the prearm', () => {
    const dir = workspace();
    const out = join(dir, 'out.json');
    const lines: string[] = [];
    expect(main(['--out', out], { log: (line) => lines.push(line), now: () => '2026-12-30T01:00:00.000Z' })).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as RebucketReport;
    expect(report.generatedAt).toBe('2026-12-30T01:00:00.000Z');
    expect(report.decision.action).toBe('preregister');
    expect(lines[0]).toBe('bird slice re-bucket: 60 questions (card_games, european_football_2, formula_1), slice 2f0843cacf0704c7');
    expect(lines[1]).toBe('  chat schema: 39/60 (65%), failed 21 — table-set 3, predicate 15, projection 2, window 1');
    expect(lines[2]).toBe('  chat guide: 40/60 (66.67%), failed 20 — table-set 3, predicate 12, aggregate 2, projection 3');
    expect(lines[6]).toContain('  reasoner inline: 40/60 (66.67%), failed 20');
    expect(lines[7]).toBe('  mechanism evidence-predicate-recovery: reach 15/60 (25pp), bar +5pp, ceiling-clears-bar');
    expect(lines[8]).toContain('  cost: paired slice ¥0.113 (safety ¥0.170, cap ¥1.00), full dev ¥2.90 (safety ¥4.34, cap ¥10.00)');
    expect(lines[9]).toBe('  decision: preregister — the evidence-predicate-recovery reach 25pp clears the +5pp slice bar and both staged caps fit');
    expect(lines[10]).toBe(`  wrote ${out}`);

    const quiet = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(main(['--out', join(dir, 'out2.json')])).toBe(0);
    expect(quiet).toHaveBeenCalled();
  });

  it('logs an arm row without buckets when no failure lands in a bucket, and refuses missing or drifted inputs', () => {
    const dir = workspace();
    const tinyPath = join(dir, 'tiny.json');
    const tiny = tinyArtifact(0);
    writeFileSync(tinyPath, JSON.stringify(tiny));
    const prearm = prearmRaw();
    prearm.ceiling.reach = 0;
    prearm.ceiling.reachPct = 0;
    prearm.ceiling.verdict = 'closed-in-writing';
    prearm.ceiling.sliceDigest = '0000000000000000';
    prearm.bar.sliceN = 2;
    prearm.bar.minDiscordantNetWins = minDiscordantNetWins(2);
    const prearmPath = join(dir, 'prearm.json');
    writeFileSync(prearmPath, JSON.stringify(prearm));
    const lines: string[] = [];
    expect(main(['--artifact', tinyPath, '--prearm', prearmPath, '--out', join(dir, 'tiny-out.json')], { log: (line) => lines.push(line) })).toBe(0);
    expect(lines.some((line) => line.includes('failed 0 — ') || /failed 0$/.test(line))).toBe(true);
    expect(lines.some((line) => line.includes('decision: no-new-arm'))).toBe(true);

    expect(() => main(['--artifact', join(dir, 'missing.json')], { log: () => undefined })).toThrow();
    expect(() => main(['--levers', join(dir, 'missing.json')], { log: () => undefined })).toThrow(/missing closed-lever registry/);
    expect(() => main(['--prearm', join(dir, 'missing.json')], { log: () => undefined })).toThrow(/missing preregistration/);
    const driftedPath = join(dir, 'drifted.json');
    const drifted = prearmRaw();
    drifted.ceiling.reach = 99;
    writeFileSync(driftedPath, JSON.stringify(drifted));
    expect(() => main(['--prearm', driftedPath, '--out', join(dir, 'x.json')], { log: () => undefined })).toThrow(/ceiling\.reach is 99/);
  });

  it('turns a CLI failure into exit code 1 with a message', () => {
    const original = process.argv;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.argv = ['node', 'eval/bird/slice-rebucket.ts', '--bogus'];
      expect(runCli({ log: () => undefined })).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('bird slice re-bucket: unrecognized argument: --bogus'));
    } finally {
      process.argv = original;
    }
  });
});
