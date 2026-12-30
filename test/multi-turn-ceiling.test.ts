/**
 * The round-464 multi-turn ceiling: the frozen counts, the closed context-dependence test, the
 * seeded slice, the cost projection and the CLI refuse bad inputs instead of guessing.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  ARM_CAP_CNY,
  BAR_PP,
  BASELINE_PATH,
  CARD_TOKENS_PER_TURN,
  DATASET_NAMES,
  DEFAULT_OUT,
  SAFETY_MULTIPLE,
  SLICE_CAP_CNY,
  SLICE_TURNS_PER_DATASET,
  artifactFromFiles,
  assertSameArtifact,
  ceilingReport,
  classifyTurns,
  isContextDependent,
  main,
  parseArgs,
  printReport,
  readFrozen,
  selectSlice,
  validateArtifact,
} from '../eval/multi-turn-ceiling.js';
import type { FrozenArtifact } from '../eval/multi-turn-ceiling.js';
import { ROOT } from '../eval/run.js';

const SPARC_RAW = [
  { interaction_utterance: ['How many orders?', 'and group them by month'] },
  { interaction_utterance: ['Show rows'] },
];
const COSQL_RAW = [
  { interaction: [{ utterance: 'Show customers' }, { utterance: 'What about these' }] },
  { interaction: [{ utterance: 'Count them' }] },
];

function rawArtifact(): FrozenArtifact {
  return artifactFromFiles(
    { bytes: Buffer.from(JSON.stringify(SPARC_RAW)) },
    { bytes: JSON.stringify(COSQL_RAW) },
  );
}

function writeJson(dir: string, name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

describe('isContextDependent and classifyTurns', () => {
  it('marks anaphoric references, leading ellipses and contextual phrases', () => {
    expect(isContextDependent('show it by month')).toBe(true);
    expect(isContextDependent('and group them by month')).toBe(true);
    expect(isContextDependent('what about the west')).toBe(true);
    expect(isContextDependent('which of these are active')).toBe(true);
    expect(isContextDependent('How many orders did China place')).toBe(false);
  });

  it('treats the first turn as standalone and flags later ones by the closed test', () => {
    expect(classifyTurns(['How many orders?'])).toEqual([false]);
    expect(classifyTurns(['Show it', 'and group them', 'Show rows'])).toEqual([false, true, false]);
    expect(classifyTurns([])).toEqual([]);
  });
});

describe('artifactFromFiles', () => {
  it('derives per-dialogue counts and totals for both datasets', () => {
    const artifact = rawArtifact();
    expect(artifact.schemaVersion).toBe(1);
    expect(artifact.kind).toBe('multi-turn-dev-frozen');
    expect(artifact.datasets.sparc).toMatchObject({
      dialogues: 2,
      turns: 3,
      contextDependent: 1,
      dialogueTurns: [2, 1],
      dialogueDependent: [1, 0],
    });
    expect(artifact.datasets.cosql).toMatchObject({
      dialogues: 2,
      turns: 3,
      contextDependent: 1,
      dialogueTurns: [2, 1],
      dialogueDependent: [1, 0],
    });
    expect(artifact.datasets.sparc.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps an attributed source when one is supplied', () => {
    const artifact = artifactFromFiles(
      { bytes: JSON.stringify(SPARC_RAW), source: 'sparc-mirror' },
      { bytes: JSON.stringify(COSQL_RAW), source: 'cosql-mirror' },
    );
    expect(artifact.datasets.sparc.source).toBe('sparc-mirror');
    expect(artifact.datasets.cosql.source).toBe('cosql-mirror');
  });

  it('refuses malformed raw files at every structural level', () => {
    expect(() => artifactFromFiles({ bytes: '{}' }, { bytes: JSON.stringify(COSQL_RAW) })).toThrow(
      /sparc dev must be a JSON array/,
    );
    expect(() => artifactFromFiles({ bytes: JSON.stringify([null]) }, { bytes: JSON.stringify(COSQL_RAW) })).toThrow(
      /sparc dialogue 0 must be an object/,
    );
    expect(() => artifactFromFiles({ bytes: JSON.stringify([{ interaction_utterance: [1] }]) }, { bytes: JSON.stringify(COSQL_RAW) })).toThrow(
      /sparc dialogue 0 needs string utterances/,
    );
    expect(() => artifactFromFiles({ bytes: JSON.stringify([{}]) }, { bytes: JSON.stringify(COSQL_RAW) })).toThrow(
      /sparc dialogue 0 needs string utterances/,
    );
    expect(() => artifactFromFiles({ bytes: JSON.stringify(SPARC_RAW) }, { bytes: JSON.stringify([{ interaction: 'nope' }]) })).toThrow(
      /cosql dialogue 0 needs string utterances/,
    );
    expect(() => artifactFromFiles({ bytes: JSON.stringify(SPARC_RAW) }, { bytes: JSON.stringify([{ interaction: [null] }]) })).toThrow(
      /cosql dialogue 0 needs string utterances/,
    );
    expect(() => artifactFromFiles({ bytes: JSON.stringify(SPARC_RAW) }, { bytes: JSON.stringify([null]) })).toThrow(
      /cosql dialogue 0 must be an object/,
    );
  });
});

describe('validateArtifact', () => {
  it('accepts the artifact produced from files and rejects every malformed shape', () => {
    const good = JSON.parse(JSON.stringify(rawArtifact())) as Record<string, any>;
    expect(validateArtifact(good)).toEqual(rawArtifact());

    const broken = (mutate: (copy: Record<string, any>) => void, pattern: RegExp): void => {
      const copy = JSON.parse(JSON.stringify(good)) as Record<string, any>;
      mutate(copy);
      expect(() => validateArtifact(copy)).toThrow(pattern);
    };

    expect(() => validateArtifact(null)).toThrow(/frozen artifact must be an object/);
    expect(() => validateArtifact('x')).toThrow(/frozen artifact must be an object/);
    broken((copy) => { copy.schemaVersion = 2; }, /schemaVersion must be 1/);
    broken((copy) => { copy.kind = 'other'; }, /kind must be multi-turn-dev-frozen/);
    broken((copy) => { copy.datasets = null; }, /needs datasets/);
    broken((copy) => { copy.datasets.sparc = null; }, /datasets\.sparc must be an object/);
    broken((copy) => { copy.datasets.sparc.source = 3; }, /datasets\.sparc\.source must be a string/);
    broken((copy) => { copy.datasets.sparc.sha256 = 'abc'; }, /sha256 must be a 64-character hex digest/);
    broken((copy) => { copy.datasets.sparc.dialogueTurns = 'x'; }, /dialogueTurns must be an array/);
    broken((copy) => { copy.datasets.sparc.dialogueTurns = [1.5, 1]; }, /dialogueTurns\[0\] must be a non-negative integer/);
    broken((copy) => { copy.datasets.sparc.dialogueDependent = [-1, 0]; }, /dialogueDependent\[0\] must be a non-negative integer/);
    broken((copy) => { copy.datasets.sparc.dialogueTurns = ['2', 1]; }, /dialogueTurns\[0\] must be a non-negative integer/);
    broken((copy) => { copy.datasets.sparc.dialogueDependent = [1]; }, /turn and dependent arrays differ in length/);
    broken((copy) => { copy.datasets.sparc.dialogueDependent = [9, 0]; copy.datasets.sparc.contextDependent = 9; }, /more dependent turns than turns/);
    broken((copy) => { copy.datasets.sparc.turns = 99; }, /totals do not match/);
    broken((copy) => { copy.datasets.sparc.contextDependent = 99; }, /totals do not match/);
    broken((copy) => { copy.datasets.sparc.dialogues = 99; }, /dialogues does not match dialogueTurns/);
    broken((copy) => { copy.datasets.sparc.turns = '3'; }, /turns must be a non-negative integer/);
  });
});

describe('readFrozen, selectSlice, ceilingReport and assertSameArtifact', () => {
  it('reads and validates the committed artifact from disk', () => {
    const artifact = readFrozen(join(ROOT, BASELINE_PATH));
    expect(DATASET_NAMES).toEqual(['sparc', 'cosql']);
    expect(artifact.datasets.sparc.dialogues).toBe(422);
    expect(artifact.datasets.sparc.turns).toBe(1203);
    expect(artifact.datasets.sparc.contextDependent).toBe(538);
    expect(artifact.datasets.cosql.dialogues).toBe(293);
    expect(artifact.datasets.cosql.turns).toBe(1007);
    expect(artifact.datasets.cosql.contextDependent).toBe(290);
  });

  it('selects whole dialogues in seeded order until the target is reached', () => {
    const artifact = rawArtifact();
    const sparc = selectSlice('sparc', artifact.datasets.sparc, SLICE_TURNS_PER_DATASET);
    expect(sparc.dialogueIndices.slice().sort((a, b) => a - b)).toEqual([0, 1]);
    expect(sparc.turns).toBe(3);
    expect(sparc.contextDependent).toBe(1);
    expect(sparc.sharePct).toBe(33.33);
    const first = selectSlice('sparc', artifact.datasets.sparc, 1);
    expect(first.dialogueIndices).toHaveLength(1);
    expect([1, 2]).toContain(first.turns);
    expect(first.contextDependent).toBeLessThanOrEqual(first.turns);
  });

  it('reports the frozen ceiling, both verdicts and the cost projection', () => {
    const artifact = readFrozen(join(ROOT, BASELINE_PATH));
    const report = ceilingReport(artifact);
    expect(report.barPp).toBe(BAR_PP);
    expect(report.datasets.sparc.sharePct).toBe(44.72);
    expect(report.datasets.cosql.sharePct).toBe(28.8);
    expect(report.pooled).toEqual({ turns: 2210, contextDependent: 828, sharePct: 37.47, clearsBar: true });
    expect(report.verdict).toBe('ceiling-clears-bar');
    expect(report.slice.sparc.dialogueIndices).toEqual([241, 73, 17, 74, 332, 327, 206, 385, 412, 401]);
    expect(report.slice.cosql.dialogueIndices).toEqual([124, 90, 257, 288, 59, 14, 273]);
    expect(report.slice.turns).toBe(63);
    expect(report.slice.contextDependent).toBe(23);
    expect(report.slice.sharePct).toBe(36.51);
    expect(report.slice.clearsBar).toBe(true);
    expect(report.cost).toEqual({
      basisQuestions: 60,
      perTurnPerArmCny: 0.0015,
      cardTokenOverheadCny: 0.0006,
      sliceProjectedCny: 0.2246,
      sliceCeilingCny: SLICE_CAP_CNY,
      sparcProjectedCny: 4.2894,
      cosqlProjectedCny: 3.5906,
      pooledProjectedCny: 7.88,
      pooledSafetyProjectedCny: 11.82,
      armCapCny: ARM_CAP_CNY,
      safetyMultiple: SAFETY_MULTIPLE,
    });

    const strict = ceilingReport(artifact, 40);
    expect(strict.datasets.sparc.clearsBar).toBe(true);
    expect(strict.datasets.cosql.clearsBar).toBe(false);
    expect(strict.pooled.clearsBar).toBe(false);
    expect(strict.verdict).toBe('closed-in-writing');
    expect(strict.slice.clearsBar).toBe(false);
    expect(CARD_TOKENS_PER_TURN).toBe(320);
  });

  it('projects a tiny artifact from its own turns', () => {
    const artifact = rawArtifact();
    const report = ceilingReport(artifact, 30);
    expect(report.pooled).toEqual({ turns: 6, contextDependent: 2, sharePct: 33.33, clearsBar: true });
    expect(report.verdict).toBe('ceiling-clears-bar');
    expect(report.slice.turns).toBe(6);
    expect(report.cost.sliceProjectedCny).toBe(0.0214);
    expect(report.cost.sparcProjectedCny).toBe(0.0107);
    expect(ceilingReport(artifact, 60).verdict).toBe('closed-in-writing');
  });

  it('accepts the committed artifact when recomputed counts agree and rejects any drift', () => {
    const artifact = readFrozen(join(ROOT, BASELINE_PATH));
    expect(() => assertSameArtifact(artifact, JSON.parse(JSON.stringify(artifact)) as FrozenArtifact)).not.toThrow();

    const shaDrift = JSON.parse(JSON.stringify(artifact)) as any;
    shaDrift.datasets.sparc.sha256 = '0'.repeat(64);
    expect(() => assertSameArtifact(artifact, shaDrift)).toThrow(/frozen sparc artifact disagrees/);

    const turnsDrift = JSON.parse(JSON.stringify(artifact)) as any;
    turnsDrift.datasets.sparc.dialogueTurns[0] += 1;
    expect(() => assertSameArtifact(artifact, turnsDrift)).toThrow(/frozen sparc artifact disagrees/);

    const dependentDrift = JSON.parse(JSON.stringify(artifact)) as any;
    dependentDrift.datasets.cosql.dialogueDependent[0] += 1;
    expect(() => assertSameArtifact(artifact, dependentDrift)).toThrow(/frozen cosql artifact disagrees/);
  });
});

describe('parseArgs, printReport and main', () => {
  it('parses flags, defaults and refusals', () => {
    expect(parseArgs([])).toEqual({ baseline: BASELINE_PATH, out: DEFAULT_OUT });
    expect(
      parseArgs([
        '--sparc', 's.json',
        '--cosql', 'c.json',
        '--baseline', 'b.json',
        '--write-frozen', 'f.json',
        '--out', 'o.json',
      ]),
    ).toEqual({
      sparc: 's.json',
      cosql: 'c.json',
      baseline: 'b.json',
      writeFrozen: 'f.json',
      out: 'o.json',
    });
    expect(() => parseArgs(['--sparc', 's.json'])).toThrow(/used together/);
    expect(() => parseArgs(['--cosql', 'c.json'])).toThrow(/used together/);
    expect(() => parseArgs(['--sparc'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--sparc', '--cosql', 'c.json'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--bogus'])).toThrow(/unrecognized argument: --bogus/);
  });

  it('prints the ceiling, slice, projection and verdict', () => {
    const lines: string[] = [];
    printReport(ceilingReport(readFrozen(join(ROOT, BASELINE_PATH))), (line) => lines.push(line));
    expect(lines[0]).toContain('multi-turn ceiling: sparc 538/1203 (44.72%)');
    expect(lines[0]).toContain('pooled 828/2210 (37.47%), bar +5pp');
    expect(lines[1]).toContain('slice: 63 turns, 23 context-dependent (36.51%), projected ¥0.2246, cap ¥1.00');
    expect(lines[2]).toContain('projected full dev: ¥7.88 (¥11.82 x1.5 safety), arm cap ¥10.00');
    expect(lines[3]).toBe('verdict: ceiling-clears-bar');
  });

  it('runs from a raw pair, writes the frozen artifact and the report, and refuses drift', () => {
    const dir = mkdtempSync(join(tmpdir(), 'multi-turn-ceiling-'));
    const sparcPath = writeJson(dir, 'sparc.json', SPARC_RAW);
    const cosqlPath = writeJson(dir, 'cosql.json', COSQL_RAW);
    const frozenPath = join(dir, 'frozen.json');
    const outPath = join(dir, 'out', 'report.json');
    const lines: string[] = [];
    expect(main(['--sparc', sparcPath, '--cosql', cosqlPath, '--write-frozen', frozenPath, '--out', outPath], (line) => lines.push(line))).toBe(0);
    expect(lines.at(-1)).toBe('verdict: ceiling-clears-bar');
    const frozen = JSON.parse(readFileSync(frozenPath, 'utf8')) as FrozenArtifact;
    expect(frozen.datasets.sparc.turns).toBe(3);
    const report = JSON.parse(readFileSync(outPath, 'utf8')) as { pooled: { sharePct: number }; verdict: string };
    expect(report.pooled.sharePct).toBe(33.33);
    expect(report.verdict).toBe('ceiling-clears-bar');

    const out2 = join(dir, 'out', 'report2.json');
    expect(main(['--sparc', sparcPath, '--cosql', cosqlPath, '--baseline', frozenPath, '--out', out2], () => undefined)).toBe(0);
    expect(readFileSync(out2, 'utf8')).toBe(readFileSync(outPath, 'utf8'));

    const drifted = JSON.parse(JSON.stringify(frozen)) as any;
    drifted.datasets.cosql.sha256 = 'f'.repeat(64);
    const driftedPath = writeJson(dir, 'drifted.json', drifted);
    expect(() => main(['--sparc', sparcPath, '--cosql', cosqlPath, '--baseline', driftedPath, '--out', out2])).toThrow(
      /frozen cosql artifact disagrees/,
    );
  });

  it('reads only the committed baseline when no raw files are supplied, through a relative path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'multi-turn-ceiling-'));
    const baselinePath = writeJson(dir, 'frozen.json', rawArtifact());
    const outPath = join(dir, 'relative-out.json');
    const relativeOut = relative(ROOT, outPath);
    const lines: string[] = [];
    expect(main(['--baseline', baselinePath, '--out', relativeOut], (line) => lines.push(line))).toBe(0);
    expect(JSON.parse(readFileSync(outPath, 'utf8'))).toMatchObject({ verdict: 'ceiling-clears-bar' });
    expect(lines[1]).toContain('slice: 6 turns, 2 context-dependent (33.33%)');
  });
});
