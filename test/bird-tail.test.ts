import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TAIL_SECTIONS,
  TAIL_SHAPES,
  describeTail,
  main,
  resolveTailSettings,
  runTail,
  splitTemplatePrompt,
} from '../eval/bird/tail.js';
import type { TailReport, TailSectionId } from '../eval/bird/tail.js';
import { TEMPLATE_SHAPES } from '../packages/ai/src/template.js';
import { CHAIN_QUESTIONS, MINI_DB, writeChainBirdDataset } from './helpers/bird-dataset.js';
import { resolveLayout } from '../eval/bird/run.js';

const directories: string[] = [];

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-tail-test-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

function chainArtifact(options: {
  readonly cases?: unknown;
  readonly tokens?: { readonly prompt: number; readonly cached?: number; readonly completion: number };
  readonly arms?: unknown;
  readonly withStamp?: boolean;
} = {}): { readonly dir: string; readonly artifact: string } {
  const dir = scratch();
  writeChainBirdDataset(dir);
  const artifact = join(dir, 'artifact.json');
  const body: Record<string, unknown> = {
    ...(options.withStamp === false ? {} : { split: 'minidev', generatedAt: '2026-01-01T00:00:00Z' }),
    controls: { schemaLines: 400 },
    ...(options.cases === undefined
      ? {
          cases: CHAIN_QUESTIONS.map((question) => ({ arm: 'macsql-prompt', id: question.id, asked: { db: MINI_DB } })),
        }
      : options.cases === null
        ? {}
        : { cases: options.cases }),
    arms:
      options.arms ??
      [{ arm: 'macsql-prompt', tokens: options.tokens ?? { prompt: 120, cached: 100, completion: 8 } }],
  };
  writeFileSync(artifact, JSON.stringify(body));
  return { dir, artifact };
}

function section(report: TailReport, id: TailSectionId): TailReport['sections'][number] {
  const found = report.sections.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`missing section ${id}`);
  return found;
}

describe('splitting a template prompt into its sections', () => {
  const closing = TEMPLATE_SHAPES['macsql-bird'].closing;
  const system = `Opening\n【Constraints】\n- rule\n\n==========\n\n【Database schema】\n# Table: t\n【Question】\nExample question\n【Evidence】\nExample evidence\n\n${closing}\n\n【Question】\nHow many items are there?\n【Evidence】\nNone\n\n${closing}`;
  const user = 'Use the schema above.\nHow many items are there?';

  it('cuts the prefix, live question, evidence, closing and user turn without losing a character', () => {
    const parts = splitTemplatePrompt(system, user, closing);
    expect(parts.prefix).toContain('【Database schema】');
    expect(parts.prefix).not.toContain('How many items are there?');
    expect(parts.question).toBe('\n【Question】\nHow many items are there?');
    expect(parts.evidence).toBe('\n【Evidence】\nNone');
    expect(parts.closing).toBe(`\n\n${closing}`);
    expect(parts.userLead).toBe('Use the schema above.\n');
    expect(parts.userQuestion).toBe('How many items are there?');
    const total =
      parts.prefix.length + parts.question.length + parts.evidence.length + parts.closing.length;
    expect(total).toBe(system.length);
    expect(parts.userLead.length + parts.userQuestion.length).toBe(user.length);
  });

  it('refuses a prompt whose blocks are missing, out of order or end elsewhere', () => {
    expect(() => splitTemplatePrompt('no headings', 'q', closing)).toThrow(/does not carry the template/);
    const noEvidence = `【Question】\nq\n\n${closing}`;
    expect(() => splitTemplatePrompt(noEvidence, 'q', closing)).toThrow(/does not carry the template/);
    const reversed = `\n【Evidence】\nNone\n【Question】\nq\n\n${closing}`;
    expect(() => splitTemplatePrompt(reversed, 'q', closing)).toThrow(/does not carry the template/);
    const wrongEnd = `\n【Question】\nq\n【Evidence】\nNone\n\n${closing}\n trailing`;
    expect(() => splitTemplatePrompt(wrongEnd, 'q', closing)).toThrow(/does not end with the template closing/);
    expect(() => splitTemplatePrompt(system, 'Use the schema above.\nother', closing)).toThrow(/user turn does not end with the question/);
  });
});

describe('the tail audit', () => {
  it('prices every section against the metered bill and marks the reducible ceiling', () => {
    const { dir, artifact } = chainArtifact();
    const report = runTail({
      root: dir,
      artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: dir }, dir),
    });
    expect(report.split).toBe('minidev');
    expect(report.arm).toBe('macsql-prompt');
    expect(report.questions).toBe(3);
    expect(report.source).toEqual({ path: artifact, generatedAt: '2026-01-01T00:00:00Z' });
    expect(report.ledger).toMatchObject({ promptMean: 120, cachedMean: 100, completionMean: 8, missMean: 20, billBearingMean: 28 });
    expect(report.sections.map((entry) => entry.id)).toEqual([...TAIL_SECTIONS]);
    expect(section(report, 'prefix')).toMatchObject({ cached: true, billableFixed: false, duplicate: false, billTokensMean: 0 });
    expect(section(report, 'question')).toMatchObject({ cached: false, billableFixed: false, duplicate: false });
    expect(section(report, 'evidence')).toMatchObject({ cached: false, billableFixed: false, duplicate: false });
    expect(section(report, 'closing')).toMatchObject({ cached: false, billableFixed: true, duplicate: false });
    expect(section(report, 'user-lead')).toMatchObject({ cached: false, billableFixed: true, duplicate: false });
    expect(section(report, 'user-question')).toMatchObject({ cached: false, billableFixed: false, duplicate: true });
    expect(section(report, 'prefix').tokensMean).toBeGreaterThan(section(report, 'closing').tokensMean);
    expect(report.estimates.prefixTokensMean).toBe(section(report, 'prefix').tokensMean);
    expect(report.estimates.tailTokensMean).toBeGreaterThan(0);
    expect(report.estimates.reducibleTokensMean).toBe(
      Math.round((report.estimates.billableFixedTokensMean + report.estimates.duplicateTokensMean) * 100) / 100,
    );
    expect(report.estimates.reducibleCeilingBillTokensMean).toBeGreaterThan(0);
    expect(report.estimates.reducibleCeilingShareOfBillBearingPercent).toBeGreaterThan(0);
    expect(report.verdict).toContain('the prefix carries');
    expect(report.verdict).toContain('a ceiling that only a pre-registered paired accuracy run can test');
    expect(report.problems).toEqual([]);
    const lines = describeTail(report).join('\n');
    expect(lines).toContain('tail audit · macsql-prompt');
    for (const role of ['cached-prefix', 'dynamic-tail', 'fixed-tail', 'duplicate']) expect(lines).toContain(role);
    expect(describeTail(report).at(-1)).toBe(`  ${report.verdict}`);
  });

  it('filters to the artifact cases, falls back to all questions and reports an empty population', () => {
    const single = chainArtifact({ cases: [{ arm: 'macsql-prompt', id: 1 }] });
    const one = runTail({
      root: single.dir,
      artifact: single.artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: single.dir }, single.dir),
    });
    expect(one.questions).toBe(1);
    const none = chainArtifact({ cases: [{ arm: 'other-arm', id: 1 }] });
    const empty = runTail({
      root: none.dir,
      artifact: none.artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: none.dir }, none.dir),
    });
    expect(empty.questions).toBe(0);
    expect(empty.verdict).toBe('no question was read');
    expect(empty.problems).toEqual(['TAIL: no question was read']);
    expect(empty.sections).toHaveLength(TAIL_SECTIONS.length);
    expect(empty.sections.every((entry) => entry.tokensMean === 0)).toBe(true);
    expect(empty.estimates.totalTokensMean).toBe(0);
    const noCases = chainArtifact({ cases: null, withStamp: false });
    const all = runTail({
      root: noCases.dir,
      artifact: noCases.artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: noCases.dir }, noCases.dir),
    });
    expect(all.questions).toBe(CHAIN_QUESTIONS.length);
    expect(all.source).toEqual({ path: noCases.artifact });
    expect(all.split).toBe('minidev');
  });

  it('reports a zero bill and a zero miss without inventing a saving', () => {
    const zeroBill = chainArtifact({ tokens: { prompt: 100, cached: 100, completion: 0 } });
    const report = runTail({
      root: zeroBill.dir,
      artifact: zeroBill.artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: zeroBill.dir }, zeroBill.dir),
    });
    expect(report.problems).toEqual(['TAIL: the artifact metered no bill-bearing tokens, so the tail has no bill to compare against']);
    expect(report.sections.every((entry) => entry.shareOfBillBearingPercent === 0)).toBe(true);

    const zeroMiss = chainArtifact({ tokens: { prompt: 100, cached: 100, completion: 7 } });
    const noMiss = runTail({
      root: zeroMiss.dir,
      artifact: zeroMiss.artifact,
      arm: 'macsql-prompt',
      layout: resolveLayout({ BIRD_DATA: zeroMiss.dir }, zeroMiss.dir),
    });
    expect(noMiss.ledger.missMean).toBe(0);
    expect(noMiss.estimates.reducibleCeilingBillTokensMean).toBe(0);
  });

  it('refuses a missing arm, an assembled skeleton arm and a missing ledger', () => {
    const { dir, artifact } = chainArtifact();
    const layout = resolveLayout({ BIRD_DATA: dir }, dir);
    expect(() => runTail({ root: dir, artifact, arm: 'no-such-arm', layout })).toThrow(/no arm called no-such-arm/);
    expect(() => runTail({ root: dir, artifact, arm: 'names', layout })).toThrow(/assembled skeleton/);
    const missingLedger = chainArtifact({ arms: [{ arm: 'macsql-prompt' }] });
    expect(() =>
      runTail({
        root: missingLedger.dir,
        artifact: missingLedger.artifact,
        arm: 'macsql-prompt',
        layout: resolveLayout({ BIRD_DATA: missingLedger.dir }, missingLedger.dir),
      }),
    ).toThrow(/has no token ledger/);
  });

  it('keeps the classification table aligned with the section list', () => {
    for (const id of TAIL_SECTIONS) {
      expect(TAIL_SHAPES[id]).toBeDefined();
      expect(TAIL_SHAPES[id].cached ? !TAIL_SHAPES[id].billableFixed && !TAIL_SHAPES[id].duplicate : true).toBe(true);
    }
    expect(TAIL_SECTIONS.filter((id) => TAIL_SHAPES[id].billableFixed || TAIL_SHAPES[id].duplicate)).toEqual([
      'closing',
      'user-lead',
      'user-question',
    ]);
  });
});

describe('the tail command', () => {
  it('parses flags with defaults and refuses bad input', () => {
    const root = '/tmp/root';
    expect(resolveTailSettings([], root, { BIRD_DATA: '/data' })).toMatchObject({
      root,
      artifact: join(root, 'eval/out/bird-eval.json'),
      arm: 'macsql-prompt',
      out: join(root, 'eval/out', 'tail-macsql-prompt-minidev.json'),
    });
    expect(resolveTailSettings(['--artifact', '/a.json', '--arm', 'other', '--out', '/o.json'], root, { BIRD_DATA: '/data' })).toMatchObject({
      artifact: '/a.json',
      arm: 'other',
      out: '/o.json',
    });
    expect(() => resolveTailSettings(['--bogus'], root, {})).toThrow(/unrecognized argument --bogus/);
    expect(() => resolveTailSettings(['--arm'], root, {})).toThrow(/--arm needs a value/);
  });

  it('writes the report from the command line and returns one when problems are present', () => {
    const { dir, artifact } = chainArtifact();
    const out = join(dir, 'nested', 'tail.json');
    const logs: string[] = [];
    const spy = console.log;
    console.log = (line: string) => logs.push(line);
    try {
      const code = main(['--artifact', artifact, '--out', out], dir, { BIRD_DATA: dir });
      expect(code).toBe(0);
      const written = JSON.parse(readFileSync(out, 'utf8')) as TailReport;
      expect(written.arm).toBe('macsql-prompt');
      expect(written.questions).toBe(CHAIN_QUESTIONS.length);
      expect(logs[0]).toContain('tail audit · macsql-prompt');
      expect(logs.at(-1)).toContain(`written to ${out}`);
    } finally {
      console.log = spy;
    }
    const bad: TailReport = { ...(JSON.parse(readFileSync(out, 'utf8')) as TailReport), problems: ['TAIL: synthetic'] };
    const logs2: string[] = [];
    console.log = (line: string) => logs2.push(line);
    try {
      const code = main(['--out', out], dir, { BIRD_DATA: dir }, { run: () => bad });
      expect(code).toBe(1);
      expect(logs2.some((line) => line.includes('TAIL: synthetic'))).toBe(true);
    } finally {
      console.log = spy;
    }
  });
});
