import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EmbeddingProvider } from '@agentix-e/nl2charts-ai';
import { SHIPPED_CHART_CONSTRAINTS } from '@agentix-e/nl2charts-chart';
import type { SplitRow } from '../eval/nvbench2/check.js';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { meteringEmbeddingProvider } from '../eval/nvbench2/embed-grounding.js';
import { fitPolicy, type FittedPolicy, type SelectionPolicy } from '../eval/nvbench2/core/policy.js';
import {
  CHANNEL_BASIS_FEATURES,
  channelPolicyFromJson,
  fitChannelPolicy,
} from '../eval/nvbench2/core/channel.js';
import { CANDIDATE_SOURCES } from '../eval/nvbench2/core/types.js';
import type { Weights } from '../eval/nvbench2/core/types.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';
import {
  CHANNEL_ARMS,
  channelArmSetup,
  CHANNEL_DEV_ALPHA,
  CHANNEL_DEV_MIN_DELTA,
  CHANNEL_OVERLAP_EXPONENTS,
  CHANNEL_PROBABILITY_FLOORS,
  CHANNEL_ROSTER_NAMES,
  ROSTER_NAMES,
  channelRosterClearsDevGate,
  channelRosterOptionsOf,
  channelTrainingSetOf,
  chooseChannelRoster,
  chooseOverlapExponent,
  chooseProbabilityFloor,
  chooseRoster,
  foldChannelPolicyResolverOf,
  frozenChannelPolicyOf,
  priceChannelRoster,
  embeddingInfoOf,
  embeddingLine,
  foldPolicyResolverOf,
  frozenPolicyOf,
  main,
  parseArgs,
  priceRoster,
  rosterOptionsOf,
  trainingSetOf,
  type RosterPrice,
} from '../eval/nvbench2/fit-gvs.js';
import type { FrozenSample } from '../eval/nvbench2/replay-gvs.js';
import { schemasOf } from '../eval/nvbench2/replay-gvs.js';

const TYPES: Readonly<Record<string, FieldTypes>> = {
  'a.csv': { region: 'category', sales: 'quantitative', segment: 'category' },
};

function splitRow(index: number, csv: string, question: string, columns: string[], golds: unknown[]): SplitRow {
  return { index, csv, question, golds, columns, examples: {}, counts: {} };
}

const GOLD = { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales' } } };
const OTHER = { mark: 'bar', encoding: { x: { field: 'segment' }, y: { field: 'sales' } } };

const ROWS = [splitRow(0, 'a.csv', 'count by region', ['region', 'sales', 'segment'], [])];
const SCHEMAS = schemasOf(ROWS, TYPES);

function sample(): FrozenSample {
  return { csv: 'a.csv', question: 'sales by region', predictions: [OTHER], golds: [GOLD] };
}

const SAMPLES = [sample(), sample(), sample(), sample()];

function fittedPolicy(): FittedPolicy {
  const set = trainingSetOf(SAMPLES, SCHEMAS);
  return fitPolicy(set.rows, { folds: 2 });
}

function weightsOf(modelSupport: number): Weights {
  return {
    bias: 0, grounding: 1, typeCompat: 0, rolePrior: 0, cueAgreement: 0, modelSupport,
    sourceSwap: 0, sourceReplace: 0, sourceAggregate: 0, sourceTransform: 0, sourceMirror: 0, sourceCoerce: 0, sourceAxis: 0,
    questionSupport: 0, schemaRoleCompat: 0,
  };
}

describe('trainingSetOf', () => {
  it('labels verified candidates against the judge and computes the gold-count prior', () => {
    const set = trainingSetOf(SAMPLES, SCHEMAS);
    expect(set.goldPrior).toBe(1);
    // Six candidates per sample (model, replace, swap, two axis placements and their twins).
    expect(set.rows).toHaveLength(24);
    expect(set.rows.filter((row) => row.hit)).toHaveLength(8);
    expect(new Set(set.rows.map((row) => row.question))).toEqual(new Set([0, 1, 2, 3]));
  });

  it('adds the wider edit families to the training rows when asked for the wide pool', () => {
    const legacy = trainingSetOf(SAMPLES, SCHEMAS);
    const wide = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide');
    expect(wide.rows.length).toBeGreaterThan(legacy.rows.length);
    expect(wide.goldPrior).toBe(legacy.goldPrior);
  });

  it('adds the composed template-gated families when asked for the composed pool', () => {
    const wide = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide');
    const composed = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'composed');
    expect(composed.rows.length).toBeGreaterThan(wide.rows.length);
    expect(composed.goldPrior).toBe(wide.goldPrior);
  });

  it('adds the round-533 colour and size third wave with the complete pools', () => {
    const composed = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'composed');
    const complete = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'complete');
    const filtered = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'complete-filter');
    expect(complete.rows.length).toBeGreaterThanOrEqual(composed.rows.length);
    expect(filtered.rows.length).toBeGreaterThanOrEqual(complete.rows.length);
    expect(complete.goldPrior).toBe(composed.goldPrior);
  });

  it('applies the shipped constraints and honours an empty constraint list', () => {
    const withConstraints = trainingSetOf(SAMPLES, SCHEMAS);
    const without = trainingSetOf(SAMPLES, SCHEMAS, []);
    expect(withConstraints.rows).toHaveLength(without.rows.length);
    expect(withConstraints.goldPrior).toBe(1);
  });

  it('returns no rows and a zero prior for an empty sample list', () => {
    expect(trainingSetOf([], SCHEMAS)).toEqual({ rows: [], goldPrior: 0 });
  });

  it('replays an unknown table against the empty schema', () => {
    const unknown: FrozenSample = { csv: 'z.csv', question: 'sales by region', predictions: [GOLD], golds: [GOLD] };
    const set = trainingSetOf([unknown], SCHEMAS);
    expect(set.rows).toHaveLength(0);
    expect(set.goldPrior).toBe(1);
  });

  it('uses a supplied grounding per sample and falls back to the lexical tier without one', () => {
    const schema = SCHEMAS.get('a.csv');
    if (schema === undefined) throw new Error('fixture schema missing');
    const base = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS);
    const supplied = trainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, [groundingOf('segment', schema)]);
    const groundingOfQuestion = (set: ReturnType<typeof trainingSetOf>, question: number): number[] =>
      set.rows.filter((row) => row.question === question).map((row) => row.features.grounding);
    expect(groundingOfQuestion(supplied, 0).length).toBeGreaterThan(0);
    expect(groundingOfQuestion(supplied, 0)).not.toEqual(groundingOfQuestion(base, 0));
    expect(groundingOfQuestion(supplied, 1)).toEqual(groundingOfQuestion(base, 1));
  });
});

describe('embeddingInfoOf and embeddingLine', () => {
  function metered(model: string, withUsage: boolean): ReturnType<typeof meteringEmbeddingProvider> {
    const provider: EmbeddingProvider = {
      id: 'http:test',
      model,
      dimensions: 2,
      async embed(request) {
        return {
          vectors: request.texts.map(() => [1, 0]),
          model,
          dimensions: 2,
          ...(withUsage ? { usage: { promptTokens: 2_000_000, totalTokens: 2_000_000 } } : {}),
        };
      },
    };
    return meteringEmbeddingProvider(provider);
  }

  it('prices reported tokens at the published embedding rate and leaves an unpriced model null', async () => {
    const priced = metered('embedding-3', true);
    await priced.provider.embed({ texts: ['a'] });
    const pricedInfo = embeddingInfoOf(priced);
    expect(pricedInfo).toEqual({
      providerId: 'http:test',
      model: 'embedding-3',
      usage: { calls: 1, texts: 1, promptTokens: 2_000_000, totalTokens: 2_000_000, reported: true },
      costCny: 1,
    });
    expect(embeddingLine(pricedInfo)).toBe(
      'nvbench2 fit-gvs: embedding http:test/embedding-3 calls 1 texts 1 tokens 2000000 cost CNY 1.0000',
    );
    const unpriced = metered('fnv1a-bag-of-words', false);
    await unpriced.provider.embed({ texts: ['a'] });
    const unpricedInfo = embeddingInfoOf(unpriced);
    expect(unpricedInfo.costCny).toBeNull();
    expect(embeddingLine(unpricedInfo)).toBe(
      'nvbench2 fit-gvs: embedding http:test/fnv1a-bag-of-words calls 1 texts 1 tokens 0 cost unpriced',
    );
  });
});

describe('rosterOptionsOf', () => {
  it('returns the three pre-registered rosters', () => {
    expect(ROSTER_NAMES).toEqual(['full', 'preserve', 'preserve-pruned']);
    expect(rosterOptionsOf('full', weightsOf(1))).toEqual({ preserveModelOrder: false, dropSources: [] });
    expect(rosterOptionsOf('preserve', weightsOf(1))).toEqual({ preserveModelOrder: true, dropSources: [] });
    expect(rosterOptionsOf('preserve-pruned', weightsOf(1))).toEqual({ preserveModelOrder: true, dropSources: [] });
    expect(rosterOptionsOf('preserve-pruned', weightsOf(0))).toEqual({
      preserveModelOrder: true,
      dropSources: ['swap', 'transform'],
    });
  });
});

describe('frozenPolicyOf and foldPolicyResolverOf', () => {
  it('freezes the roster and cycles the fold weights by question index', () => {
    const fitted = fittedPolicy();
    const frozen = frozenPolicyOf(fitted, 'preserve', 3);
    expect(frozen.weights).toEqual(fitted.weights);
    expect(frozen.preserveModelOrder).toBe(true);
    expect(frozen.goldCountPrior).toBe(3);
    const resolve = foldPolicyResolverOf(fitted, 'full', 3);
    expect(resolve(0).weights).toEqual(fitted.foldWeights[0]);
    expect(resolve(1).weights).toEqual(fitted.foldWeights[1]);
    expect(resolve(2).weights).toEqual(fitted.foldWeights[0]);
  });
});

describe('priceRoster and chooseRoster', () => {
  it('prices a roster out-of-fold on the fit arm and on the confirm arm when supplied', async () => {
    const fitted = fittedPolicy();
    const onlyFit = await priceRoster('full', fitted, 1, SAMPLES, undefined, SCHEMAS, { resamples: 20, seed: 1 });
    expect(onlyFit.confirmDev).toBeUndefined();
    expect(onlyFit.meanDeltaPp).toBeCloseTo((onlyFit.fitDev.delta.f1['3'] as number) * 100, 12);
    const withConfirm = await priceRoster('preserve', fitted, 1, SAMPLES, SAMPLES, SCHEMAS, { resamples: 20, seed: 1 });
    expect(withConfirm.confirmDev).toBeDefined();
    expect(withConfirm.confirmDev?.policy?.preserveModelOrder).toBe(true);
    expect(withConfirm.meanDeltaPp).toBeCloseTo(
      (((withConfirm.fitDev.delta.f1['3'] as number) + (withConfirm.confirmDev?.delta.f1['3'] as number)) * 100) / 2,
      12,
    );
  });

  it('chooses the highest mean delta and keeps the earlier roster on a tie', async () => {
    const fitted = fittedPolicy();
    const price = await priceRoster('full', fitted, 1, SAMPLES, undefined, SCHEMAS, { resamples: 20, seed: 1 });
    const priceOf = (name: RosterPrice['name'], meanDeltaPp: number): RosterPrice => ({ ...price, name, meanDeltaPp });
    expect(chooseRoster([priceOf('full', 0.5), priceOf('preserve', 1.5), priceOf('preserve-pruned', 1.0)])).toBe('preserve');
    expect(chooseRoster([priceOf('full', 1.0), priceOf('preserve', 1.0)])).toBe('full');
    expect(chooseRoster([priceOf('preserve', 2.0), priceOf('full', 1.0)])).toBe('preserve');
    expect(() => chooseRoster([])).toThrow('fit-gvs: no roster prices to choose from');
  });
});

describe('parseArgs', () => {
  it('parses defaults and every flag', () => {
    expect(parseArgs(['--artifact', 'a.json'])).toEqual({
      artifact: 'a.json',
      pool: 'legacy',
      selector: 'base',
      arm: 'control',
      split: 'dev',
      testSplit: 'test',
      embedding: 'off',
      resamples: 10_000,
      seed: 20270101,
      folds: 5,
    });
    expect(parseArgs(['--artifact', 'a.json', '--pool', 'composed']).pool).toBe('composed');
    expect(parseArgs(['--artifact', 'a.json', '--pool', 'complete']).pool).toBe('complete');
    expect(parseArgs(['--artifact', 'a.json', '--pool', 'complete-filter']).pool).toBe('complete-filter');
    expect(parseArgs([
      '--artifact', 'a.json', '--pool', 'wide', '--confirm', 'c.json', '--test', 't.json', '--split', 'dev', '--test-split', 'test',
      '--cache', 'cache', '--policy-out', 'p.json', '--report-out', 'r.json', '--embedding', 'hash', '--selector', 'channel',
      '--arm', 'origin-rank',
      '--resamples', '20', '--seed', '7', '--folds', '2', '--iterations', '6',
    ])).toEqual({
      artifact: 'a.json',
      pool: 'wide',
      selector: 'channel',
      arm: 'origin-rank',
      confirm: 'c.json',
      test: 't.json',
      split: 'dev',
      testSplit: 'test',
      cache: 'cache',
      policyOut: 'p.json',
      reportOut: 'r.json',
      embedding: 'hash',
      resamples: 20,
      seed: 7,
      folds: 2,
      iterations: 6,
    });
  });

  it('refuses unknown flags, missing values, bad integers and a missing artifact', () => {
    expect(() => parseArgs(['--nope', 'x'])).toThrow("nvbench2 fit-gvs: bad argument '--nope'");
    expect(() => parseArgs(['--artifact'])).toThrow("nvbench2 fit-gvs: bad argument '--artifact'");
    expect(() => parseArgs(['--artifact', 'a.json', '--resamples', '0'])).toThrow('nvbench2 fit-gvs: --resamples must be an integer >= 1');
    expect(() => parseArgs(['--artifact', 'a.json', '--seed', '-1'])).toThrow('nvbench2 fit-gvs: --seed must be an integer >= 0');
    expect(() => parseArgs(['--artifact', 'a.json', '--folds', '1'])).toThrow('nvbench2 fit-gvs: --folds must be an integer >= 2');
    expect(() => parseArgs(['--artifact', 'a.json', '--folds', '2.5'])).toThrow('nvbench2 fit-gvs: --folds must be an integer >= 2');
    expect(() => parseArgs(['--artifact', 'a.json', '--iterations', '0'])).toThrow('nvbench2 fit-gvs: --iterations must be an integer >= 1');
    expect(() => parseArgs(['--artifact', 'a.json', '--embedding', 'openai'])).toThrow(
      "nvbench2 fit-gvs: --embedding must be one of off, auto, config, hash, zhipu; got 'openai'",
    );
    expect(() => parseArgs(['--artifact', 'a.json', '--pool', 'huge'])).toThrow(
      "nvbench2 fit-gvs: --pool must be legacy, wide, composed, complete or complete-filter; got 'huge'",
    );
    expect(() => parseArgs(['--artifact', 'a.json', '--selector', 'huge'])).toThrow(
      "nvbench2 fit-gvs: --selector must be base or channel; got 'huge'",
    );
    expect(() => parseArgs(['--artifact', 'a.json', '--arm', 'huge'])).toThrow(
      "nvbench2 fit-gvs: --arm must be one of control, template-calibration, overlap-exponent, origin-rank, template-calibration-zero, source-calibration-zero, warn-features-zero, source-template-calibration-zero, source-best-calibration-zero, warn-interaction-zero, source-beta-calibration-zero, source-shrink-calibration-zero, rank-band-calibration-zero, expected-f1-cutoff-zero, source-ensemble-calibration-zero, veto-agg-ungrounded-zero, veto-all-ungrounded-zero, veto-ensemble-zero, veto-aware-calibration-zero, veto-ensemble-aware-zero, veto-graded-zero, veto-ensemble-margin-zero, support-basis-zero, query-basis-zero, query-basis-dedup, query-basis-rescue, query-basis-pairwise, query-basis-hybrid; got 'huge'",
    );
    expect(() => parseArgs(['--split', 'dev'])).toThrow('nvbench2 fit-gvs: --artifact is required');
  });
});

describe('main', () => {
  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), 'nvfit-'));
    const split = [
      {
        csv_file: 'a.csv',
        nl_query: 'sales by region',
        gold_answer: JSON.stringify([GOLD]),
        table_schema: JSON.stringify({ table_columns: ['region', 'sales', 'segment'], column_examples: {}, unique_value_counts: {} }),
      },
    ];
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(split));
    writeFileSync(join(dir, 'test.json'), JSON.stringify(split));
    writeFileSync(join(dir, 'fit.json'), JSON.stringify({ samples: SAMPLES }));
    writeFileSync(join(dir, 'confirm.json'), JSON.stringify({ samples: SAMPLES }));
    writeFileSync(join(dir, 'test-arm.json'), JSON.stringify({ samples: SAMPLES }));
    return dir;
  }

  it('runs the CLI with defaults and prices the rosters', async () => {
    const dir = workspace();
    const lines: string[] = [];
    const reportOut = join(dir, 'report.json');
    const status = await main(
      ['--artifact', join(dir, 'fit.json'), '--cache', dir, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2'],
      (line) => lines.push(line),
    );
    expect(status).toBe(0);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as { test: unknown };
    expect(report.test).toBeNull();
    expect(lines[0]).toContain('nvbench2 fit-gvs: rows 24 positives 8 gold prior 1 folds 2 calibrator');
    expect(lines[1]).toContain('nvbench2 fit-gvs: oof log-loss platt');
    expect(lines[2]).toContain('roster [full]');
    expect(lines[5]).toBe('nvbench2 fit-gvs: chosen roster [full]');
  });

  it('writes the frozen policy and report and logs the exploratory test replay', async () => {
    const dir = workspace();
    const lines: string[] = [];
    const policyOut = join(dir, 'nested', 'policy.json');
    const reportOut = join(dir, 'nested', 'report.json');
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
      '--split', 'dev', '--test-split', 'test', '--cache', dir, '--policy-out', policyOut, '--report-out', reportOut,
      '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
    ], (line) => lines.push(line));
    expect(status).toBe(0);
    expect(lines.some((line) => line.startsWith('nvbench2 replay-gvs [test]:'))).toBe(true);
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as SelectionPolicy & { fit: { roster: string; rows: number; pool: string } };
    expect(policy.goldCountPrior).toBe(1);
    expect(policy.fit.rows).toBe(24);
    expect(policy.fit.pool).toBe('legacy');
    expect(ROSTER_NAMES).toContain(policy.fit.roster as (typeof ROSTER_NAMES)[number]);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
      chosen: string;
      prices: RosterPrice[];
      test: { questions: number } | null;
    };
    expect(report.chosen).toBe(policy.fit.roster);
    expect(report.prices).toHaveLength(3);
    expect(report.test?.questions).toBe(4);
  });

  it('grounds both the fit and the replays with the requested embedding tier and reports its spend', async () => {
    const dir = workspace();
    const reportOut = join(dir, 'embed-report.json');
    const policyOut = join(dir, 'embed-policy.json');
    const lines: string[] = [];
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
      '--split', 'dev', '--test-split', 'test', '--cache', dir, '--embedding', 'hash',
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
    ], (line) => lines.push(line), {});
    expect(status).toBe(0);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
      embedding: {
        providerId: string;
        model: string;
        usage: { calls: number; texts: number; reported: boolean };
        costCny: number | null;
      } | null;
      prices: { fitDev: { embedding: boolean }; confirmDev: { embedding: boolean } }[];
      test: { embedding: boolean };
    };
    expect(report.embedding?.providerId).toBe('hash-local');
    expect(report.embedding?.model).toBe('fnv1a-bag-of-words');
    expect(report.embedding?.usage.calls).toBeGreaterThan(0);
    expect(report.embedding?.usage.reported).toBe(false);
    expect(report.embedding?.costCny).toBeNull();
    expect(report.prices.every((price) => price.fitDev.embedding && price.confirmDev.embedding)).toBe(true);
    expect(report.test.embedding).toBe(true);
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as {
      fit: { embedding: { providerId: string; model: string } | null };
    };
    expect(policy.fit.embedding).toEqual({ providerId: 'hash-local', model: 'fnv1a-bag-of-words' });
    expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: embedding hash-local/fnv1a-bag-of-words'))).toBe(true);
  });

  it('fits and prices on the wide pool when --pool wide is passed', async () => {
    const dir = workspace();
    const reportOut = join(dir, 'wide-report.json');
    const policyOut = join(dir, 'wide-policy.json');
    const lines: string[] = [];
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--pool', 'wide', '--cache', dir,
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
    ], (line) => lines.push(line), {});
    expect(status).toBe(0);
    expect(lines[0]).toContain('rows 44 positives');
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as { pool: string; fitted: { rows: number } };
    expect(report.pool).toBe('wide');
    expect(report.fitted.rows).toBe(44);
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as { fit: { pool: string } };
    expect(policy.fit.pool).toBe('wide');
  });

  it('fits and prices on the composed pool when --pool composed is passed', async () => {
    const dir = workspace();
    const reportOut = join(dir, 'composed-report.json');
    const policyOut = join(dir, 'composed-policy.json');
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--pool', 'composed', '--cache', dir,
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
    ], () => undefined, {});
    expect(status).toBe(0);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as { pool: string; fitted: { rows: number } };
    expect(report.pool).toBe('composed');
    expect(report.fitted.rows).toBeGreaterThan(44);
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as { fit: { pool: string } };
    expect(policy.fit.pool).toBe('composed');
  });

  it('fits and prices on the completed filter pool when --pool complete-filter is passed', async () => {
    const dir = workspace();
    const reportOut = join(dir, 'complete-report.json');
    const policyOut = join(dir, 'complete-policy.json');
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--pool', 'complete-filter', '--cache', dir,
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
    ], () => undefined, {});
    expect(status).toBe(0);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as { pool: string; fitted: { rows: number } };
    expect(report.pool).toBe('complete-filter');
    expect(report.fitted.rows).toBeGreaterThanOrEqual(44);
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as { fit: { pool: string } };
    expect(policy.fit.pool).toBe('complete-filter');
  });

  it('leaves the embedding tier off and unset in the report when not requested', async () => {
    const dir = workspace();
    const reportOut = join(dir, 'plain-report.json');
    const policyOut = join(dir, 'plain-policy.json');
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--cache', dir, '--policy-out', policyOut, '--report-out', reportOut,
      '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
    ], () => undefined, {});
    expect(status).toBe(0);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as { embedding: unknown };
    expect(report.embedding).toBeNull();
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as { fit: { embedding: unknown } };
    expect(policy.fit.embedding).toBeNull();
  });

  it('refuses an explicit zhipu tier without a key as exit code 2', async () => {
    const dir = workspace();
    const lines: string[] = [];
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--cache', dir, '--embedding', 'zhipu', '--resamples', '10', '--folds', '2', '--iterations', '1',
    ], (line) => lines.push(line), {});
    expect(status).toBe(2);
    expect(lines[0]).toContain('NVBENCH2_EMBEDDING=zhipu needs ZHIPU_API_KEY');
  });

  it('reports a cold metadata file, cold dev and test splits and bad arguments as exit code 2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvfit-cold-'));
    const artifact = join(dir, 'fit.json');
    writeFileSync(artifact, JSON.stringify({ samples: SAMPLES }));
    const coldLines: string[] = [];
    expect(await main(['--artifact', artifact, '--cache', dir], (line) => coldLines.push(line))).toBe(2);
    expect(coldLines[0]).toContain('metadata is cold');
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    const missingDev: string[] = [];
    writeFileSync(join(dir, 'test.json'), JSON.stringify([]));
    expect(await main(['--artifact', artifact, '--cache', dir], (line) => missingDev.push(line))).toBe(2);
    expect(missingDev[0]).toContain('split is cold');
    writeFileSync(join(dir, 'dev.json'), JSON.stringify([]));
    const missingTest: string[] = [];
    expect(await main(
      ['--artifact', artifact, '--test', artifact, '--test-split', 'nope', '--cache', dir, '--resamples', '10', '--folds', '2'],
      (line) => missingTest.push(line),
    )).toBe(2);
    expect(missingTest[0]).toContain('split is cold');
    const bad: string[] = [];
    expect(await main(['--bogus'], (line) => bad.push(line))).toBe(2);
    expect(bad[0]).toContain('nvbench2 fit-gvs: bad argument');
    const undefinedLog = await main(['--bogus'], () => undefined);
    expect(undefinedLog).toBe(2);
  });
});

describe('channel selector', () => {
  it('builds channel training rows with the same labels and gold prior as the base set', () => {
    const base = trainingSetOf(SAMPLES, SCHEMAS);
    const channel = channelTrainingSetOf(SAMPLES, SCHEMAS);
    expect(channel.rows).toHaveLength(base.rows.length);
    expect(channel.rows.filter((row) => row.hit)).toHaveLength(8);
    expect(channel.goldPrior).toBe(1);
    for (const row of channel.rows) {
      expect(Object.keys(row.features).sort()).toEqual([...CHANNEL_BASIS_FEATURES].sort());
      expect(row.features.xBeforeY).toBeGreaterThanOrEqual(0);
      expect(row.features.xBeforeY).toBeLessThanOrEqual(1);
      expect(Array.isArray(row.codes)).toBe(true);
    }
    expect(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide').rows.length)
      .toBeGreaterThan(channel.rows.length);
    expect(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'composed').rows.length)
      .toBeGreaterThan(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide').rows.length);
    expect(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'complete').rows.length)
      .toBeGreaterThanOrEqual(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'composed').rows.length);
    expect(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'complete-filter').rows.length)
      .toBeGreaterThanOrEqual(channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'complete').rows.length);
    expect(channelTrainingSetOf([], SCHEMAS)).toEqual({ rows: [], goldPrior: 0 });
    expect(channelTrainingSetOf(SAMPLES, SCHEMAS, []).rows).toHaveLength(base.rows.length);
    const schema = SCHEMAS.get('a.csv');
    if (schema === undefined) throw new Error('fixture schema missing');
    const supplied = channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, [groundingOf('segment', schema)]);
    expect(supplied.rows.length).toBeGreaterThan(0);
  });

  it('offers the four channel rosters: full, preserve, preserve-score and model-rerank', () => {
    expect(CHANNEL_ROSTER_NAMES).toEqual(['full', 'preserve', 'preserve-score', 'model-rerank']);
    expect(channelRosterOptionsOf('full')).toEqual({ preserveModelOrder: false, modelOrder: 'origin', dropSources: [] });
    expect(channelRosterOptionsOf('preserve')).toEqual({ preserveModelOrder: true, modelOrder: 'origin', dropSources: [] });
    expect(channelRosterOptionsOf('preserve-score')).toEqual({ preserveModelOrder: true, modelOrder: 'score', dropSources: [] });
    const edits = CANDIDATE_SOURCES.filter((source) => source !== 'model');
    expect(channelRosterOptionsOf('model-rerank')).toEqual({
      preserveModelOrder: true,
      modelOrder: 'score',
      dropSources: edits,
    });
  });

  it('freezes a channel policy and cycles fold weights by question index', () => {
    const set = channelTrainingSetOf(SAMPLES, SCHEMAS);
    const fitted = fitChannelPolicy(set.rows, { folds: 2, iterations: 2 });
    const frozen = frozenChannelPolicyOf(fitted, 'preserve-score', 3);
    expect(frozen.weights).toEqual(fitted.weights);
    expect(frozen.calibrator).toEqual(fitted.calibrator);
    expect(frozen.preserveModelOrder).toBe(true);
    expect(frozen.modelOrder).toBe('score');
    expect(frozen.goldCountPrior).toBe(3);
    expect(frozen.dropSources).toEqual([]);
    expect(frozenChannelPolicyOf(fitted, 'model-rerank', 3).dropSources.length).toBe(10);
    expect(frozen.sourceShrinkLambda).toBeUndefined();
    expect(frozen.expectedF1Cutoff).toBeUndefined();
    expect(frozen.vetoWarnings).toBeUndefined();
    expect(frozen.vetoPenalties).toBeUndefined();
    expect(frozen.ensembleMargin).toBeUndefined();
    const shrunkFitted = { ...fitted, sourceShrinkLambda: 50 };
    expect(frozenChannelPolicyOf(shrunkFitted, 'full', 3).sourceShrinkLambda).toBe(50);
    const flaggedFitted = { ...fitted, expectedF1Cutoff: true, vetoWarnings: ['W_AGG_UNGROUNDED'] as const };
    expect(frozenChannelPolicyOf(flaggedFitted, 'full', 3).expectedF1Cutoff).toBe(true);
    expect(frozenChannelPolicyOf(flaggedFitted, 'full', 3).vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(foldChannelPolicyResolverOf(flaggedFitted, 'full', 3)(1).expectedF1Cutoff).toBe(true);
    expect(foldChannelPolicyResolverOf(flaggedFitted, 'full', 3)(1).vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
    expect(frozenChannelPolicyOf(flaggedFitted, 'full', 3).vetoAwareCalibration).toBeUndefined();
    const awareFitted = { ...fitted, vetoWarnings: ['W_AGG_UNGROUNDED'] as const, vetoAwareCalibration: true };
    expect(frozenChannelPolicyOf(awareFitted, 'full', 3).vetoAwareCalibration).toBe(true);
    expect(foldChannelPolicyResolverOf(awareFitted, 'full', 3)(1).vetoAwareCalibration).toBe(true);
    const fallbackFitted = { ...fitted, dedupeFallback: true, rescueVerified: true };
    expect(frozenChannelPolicyOf(fallbackFitted, 'full', 3).dedupeFallback).toBe(true);
    expect(frozenChannelPolicyOf(fallbackFitted, 'full', 3).rescueVerified).toBe(true);
    expect(foldChannelPolicyResolverOf(fallbackFitted, 'full', 3)(1).dedupeFallback).toBe(true);
    expect(foldChannelPolicyResolverOf(fallbackFitted, 'full', 3)(1).rescueVerified).toBe(true);
    expect(frozenChannelPolicyOf(fitted, 'full', 3).dedupeFallback).toBeUndefined();
    const objectiveFitted = { ...fitted, weightObjective: 'hybrid' as const };
    expect(frozenChannelPolicyOf(objectiveFitted, 'full', 3).weightObjective).toBe('hybrid');
    expect(foldChannelPolicyResolverOf(objectiveFitted, 'full', 3)(1).weightObjective).toBe('hybrid');
    expect(frozenChannelPolicyOf(fitted, 'full', 3).weightObjective).toBeUndefined();
    expect(foldChannelPolicyResolverOf(fitted, 'full', 3)(1).weightObjective).toBeUndefined();
    const gradedFitted = {
      ...fitted,
      vetoWarnings: ['W_AGG_UNGROUNDED'] as const,
      vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 },
      ensembleMargin: 0.01,
    };
    expect(frozenChannelPolicyOf(gradedFitted, 'full', 3).vetoPenalties)
      .toEqual({ W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 });
    expect(frozenChannelPolicyOf(gradedFitted, 'full', 3).ensembleMargin).toBe(0.01);
    expect(foldChannelPolicyResolverOf(gradedFitted, 'full', 3)(1).vetoPenalties)
      .toEqual({ W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.25 });
    expect(foldChannelPolicyResolverOf(gradedFitted, 'full', 3)(1).ensembleMargin).toBe(0.01);
    const resolve = foldChannelPolicyResolverOf(fitted, 'full', 3);
    expect(resolve(0).weights).toEqual(fitted.foldWeights[0]);
    expect(resolve(1).weights).toEqual(fitted.foldWeights[1]);
    expect(resolve(2).weights).toEqual(fitted.foldWeights[0]);
    expect(resolve(0).preserveModelOrder).toBe(false);
    expect(foldChannelPolicyResolverOf(shrunkFitted, 'full', 3)(1).sourceShrinkLambda).toBe(50);
  });

  it('prices a channel roster out-of-fold and on the confirm arm', async () => {
    const set = channelTrainingSetOf(SAMPLES, SCHEMAS);
    const fitted = fitChannelPolicy(set.rows, { folds: 2, iterations: 2 });
    const price = await priceChannelRoster('preserve-score', fitted, 1, SAMPLES, SAMPLES, SCHEMAS, {
      resamples: 20,
      seed: 1,
      pool: 'wide',
    });
    expect(price.name).toBe('preserve-score');
    expect(price.fitDev.questions).toBe(4);
    expect(price.confirmDev?.questions).toBe(4);
    expect(price.fitDev.channelPolicy?.modelOrder).toBe('score');
    expect(price.confirmDev?.channelPolicy?.modelOrder).toBe('score');
    expect(price.meanDeltaPp).toBeCloseTo(
      (((price.fitDev.delta.f1['3'] as number) + (price.confirmDev?.delta.f1['3'] as number)) * 100) / 2,
      12,
    );
    const single = await priceChannelRoster('full', fitted, 1, SAMPLES, undefined, SCHEMAS, { resamples: 10, seed: 1 });
    expect(single.confirmDev).toBeUndefined();
    // On this synthetic fixture the full roster has the higher mean delta; chooseRoster takes it.
    expect(chooseRoster([price, single])).toBe('full');
  });

  it('chooses the highest mean delta among rosters that clear the dev gate', () => {
    const price = (
      name: (typeof CHANNEL_ROSTER_NAMES)[number],
      meanDeltaPp: number,
      options: {
        fitDelta?: number;
        delta?: number;
        lower?: number;
        p?: number;
        gvsOnly?: number;
        baselineOnly?: number;
        confirm?: boolean;
      } = {},
    ): RosterPrice<(typeof CHANNEL_ROSTER_NAMES)[number]> => ({
      name,
      meanDeltaPp,
      fitDev: { delta: { f1: { '3': options.fitDelta ?? 0 } } },
      confirmDev: options.confirm === false
        ? undefined
        : {
          delta: {
            f1: { '3': options.delta ?? CHANNEL_DEV_MIN_DELTA },
            ci95: { lower: options.lower ?? 0.01 },
            mcnemarP: options.p ?? CHANNEL_DEV_ALPHA / 10,
            discordant: {
              baselineOnly: options.baselineOnly ?? 1,
              gvsOnly: options.gvsOnly ?? 2,
            },
          },
        },
    }) as unknown as RosterPrice<(typeof CHANNEL_ROSTER_NAMES)[number]>;
    const passing = price('preserve-score', 3.0);
    const noisy = price('model-rerank', 3.2, { p: 0.7, gvsOnly: 2, baselineOnly: 1 });
    expect(channelRosterClearsDevGate(passing)).toBe(true);
    expect(channelRosterClearsDevGate(noisy)).toBe(false);
    expect(channelRosterClearsDevGate(price('full', 4, { fitDelta: -0.001 }))).toBe(false);
    expect(channelRosterClearsDevGate(price('full', 4, { delta: 0.01 }))).toBe(false);
    expect(channelRosterClearsDevGate(price('full', 4, { lower: 0 }))).toBe(false);
    expect(channelRosterClearsDevGate(price('full', 4, { p: CHANNEL_DEV_ALPHA }))).toBe(false);
    expect(channelRosterClearsDevGate(price('full', 4, { gvsOnly: 1, baselineOnly: 1 }))).toBe(false);
    expect(channelRosterClearsDevGate(price('full', 4, { confirm: false }))).toBe(false);
    expect(chooseChannelRoster([noisy, passing])).toBe('preserve-score');
    expect(chooseChannelRoster([noisy, price('full', -1, { p: 0.9 })])).toBe('model-rerank');
    expect(() => chooseChannelRoster([])).toThrow('fit-gvs: no roster prices to choose from');
  });

  it('declares the pre-registered probability-floor grid', () => {
    expect(CHANNEL_PROBABILITY_FLOORS).toEqual([0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12]);
  });

  it('carries a probability floor through the frozen and fold channel policies', () => {
    const set = channelTrainingSetOf(SAMPLES, SCHEMAS);
    const fitted = fitChannelPolicy(set.rows, { folds: 2, iterations: 2 });
    expect(frozenChannelPolicyOf(fitted, 'full', 3).probabilityFloor).toBeUndefined();
    expect(frozenChannelPolicyOf(fitted, 'full', 3, 0.02).probabilityFloor).toBe(0.02);
    expect(frozenChannelPolicyOf(fitted, 'full', 3, 0).probabilityFloor).toBe(0);
    const resolve = foldChannelPolicyResolverOf(fitted, 'full', 3, 0.05);
    expect(resolve(0).probabilityFloor).toBe(0.05);
    expect(foldChannelPolicyResolverOf(fitted, 'full', 3)(0).probabilityFloor).toBeUndefined();
    expect(resolve(0).weights).toEqual(fitted.foldWeights[0]);
  });

  it('picks the out-of-fold floor with the highest chat-dev F1, ties to the larger floor', async () => {
    const set = channelTrainingSetOf(SAMPLES, SCHEMAS);
    const fitted = fitChannelPolicy(set.rows, { folds: 2, iterations: 2 });
    const choice = await chooseProbabilityFloor(fitted, set.goldPrior, SAMPLES, SCHEMAS, {
      resamples: 20,
      seed: 1,
      pool: 'wide',
    });
    expect(choice.prices.map((price) => price.floor)).toEqual([...CHANNEL_PROBABILITY_FLOORS]);
    const best = Math.max(...choice.prices.map((price) => price.f1));
    for (const price of choice.prices) expect(price.f1).toBeLessThanOrEqual(best + 1e-12);
    const top = choice.prices.filter((price) => price.f1 === best);
    expect(choice.floor).toBe(Math.max(...top.map((price) => price.floor)));
  });

  it('fits, prices and freezes a channel policy through the CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvfit-channel-'));
    const split = [
      {
        csv_file: 'a.csv',
        nl_query: 'sales by region',
        gold_answer: JSON.stringify([GOLD]),
        table_schema: JSON.stringify({ table_columns: ['region', 'sales', 'segment'], column_examples: {}, unique_value_counts: {} }),
      },
    ];
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(split));
    writeFileSync(join(dir, 'test.json'), JSON.stringify(split));
    writeFileSync(join(dir, 'fit.json'), JSON.stringify({ samples: SAMPLES }));
    writeFileSync(join(dir, 'confirm.json'), JSON.stringify({ samples: SAMPLES }));
    writeFileSync(join(dir, 'test-arm.json'), JSON.stringify({ samples: SAMPLES }));
    const lines: string[] = [];
    const policyOut = join(dir, 'channel-policy.json');
    const reportOut = join(dir, 'channel-report.json');
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
      '--cache', dir, '--selector', 'channel',
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2',
    ], (line) => lines.push(line), {});
    expect(status).toBe(0);
    expect(lines[0]).toBe('nvbench2 fit-gvs: selector channel arm control');
    expect(lines[1]).toContain('nvbench2 fit-gvs: rows');
    expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: oof log-loss platt'))).toBe(true);
    expect(lines.some((line) => line.includes('roster [preserve-score]'))).toBe(true);
    expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: chosen roster ['))).toBe(true);
    expect(lines.some((line) => line.startsWith('nvbench2 replay-gvs [test]:'))).toBe(true);
    const policy = channelPolicyFromJson(JSON.parse(readFileSync(policyOut, 'utf8')));
    expect(policy.weights.xBeforeY).toBeTypeOf('number');
    expect(policy.probabilityFloor).toBeTypeOf('number');
    expect((CHANNEL_PROBABILITY_FLOORS as readonly number[])).toContain(policy.probabilityFloor);
    expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: probability floor '))).toBe(true);
    const rawPolicy = JSON.parse(readFileSync(policyOut, 'utf8')) as { fit: { selector: string; pool: string; roster: string } };
    expect(rawPolicy.fit.selector).toBe('channel');
    expect(rawPolicy.fit.pool).toBe('legacy');
    expect((CHANNEL_ROSTER_NAMES as readonly string[])).toContain(rawPolicy.fit.roster);
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
      selector: string;
      pool: string;
      chosen: string;
      prices: { name: string }[];
      fitted: { weights: { xBeforeY: number }; rows: number };
      floor: { floor: number; prices: { floor: number; f1: number }[] };
      test: { channelPolicy: { modelOrder: string; probabilityFloor?: number } } | null;
    };
    expect(report.selector).toBe('channel');
    expect(report.prices).toHaveLength(4);
    expect(report.prices.map((price) => price.name)).toEqual([...CHANNEL_ROSTER_NAMES]);
    expect(report.chosen).toBe(rawPolicy.fit.roster);
    expect(report.fitted.weights.xBeforeY).toBeTypeOf('number');
    expect(report.fitted.rows).toBeGreaterThan(0);
    expect(report.test?.channelPolicy.modelOrder).toBe(
      channelRosterOptionsOf(rawPolicy.fit.roster as (typeof CHANNEL_ROSTER_NAMES)[number]).modelOrder,
    );
    expect(report.floor.floor).toBe(policy.probabilityFloor);
    expect(report.floor.prices.map((price) => price.floor)).toEqual([...CHANNEL_PROBABILITY_FLOORS]);
    expect(report.test?.channelPolicy.probabilityFloor).toBe(policy.probabilityFloor);
  });
});


describe('channel — origin rank feature and overlap exponent choices', () => {
  it('records template rows and leaves a verified chart outside every template untagged', () => {
    const outside: FrozenSample = {
      csv: 'a.csv',
      question: 'sales by region',
      predictions: [{ mark: 'bar', encoding: { x: { field: 'region' } } }],
      golds: [GOLD],
    };
    const set = channelTrainingSetOf([outside], SCHEMAS);
    expect(set.rows.length).toBeGreaterThan(0);
    expect(set.rows.some((row) => row.template === undefined)).toBe(true);
  });

  it('adds the origin-rank feature only when asked and records the template of each row', () => {
    const plain = channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide');
    const ranked = channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide', true);
    const plainZero = plain.rows.every((row) => row.features.originRankNorm === 0);
    const rankedAny = ranked.rows.some((row) => row.features.originRankNorm > 0);
    expect(plainZero).toBe(true);
    expect(rankedAny).toBe(true);
    expect(plain.rows.some((row) => row.template !== undefined)).toBe(true);
    expect(plain.rows.length).toBe(ranked.rows.length);
  });

  it('carries overlap exponent and template calibrators through the frozen and fold policies', () => {
    const set = channelTrainingSetOf(SAMPLES, SCHEMAS);
    const fitted = fitChannelPolicy(set.rows, { folds: 2, templateCalibration: true, iterations: 2 });
    expect(frozenChannelPolicyOf(fitted, 'full', 3, 0.02, 0.5).overlapExponent).toBe(0.5);
    expect(frozenChannelPolicyOf(fitted, 'full', 3).overlapExponent).toBeUndefined();
    expect(frozenChannelPolicyOf(fitted, 'full', 3, 0.02).templateCalibrators).toEqual(fitted.templateCalibrators);
    const resolve = foldChannelPolicyResolverOf(fitted, 'full', 3, 0.02, 0.25);
    expect(resolve(0).overlapExponent).toBe(0.25);
    expect(resolve(0).templateCalibrators).toEqual(fitted.templateCalibrators);
    expect(foldChannelPolicyResolverOf(fitted, 'full', 3)(0).overlapExponent).toBeUndefined();
  });

  it('picks the overlap exponent whose floor-fitted chat-dev F1 is highest, ties to the larger exponent', async () => {
    const set = channelTrainingSetOf(SAMPLES, SCHEMAS);
    const fitted = fitChannelPolicy(set.rows, { folds: 2, iterations: 2 });
    const choice = await chooseOverlapExponent(fitted, set.goldPrior, SAMPLES, SCHEMAS, {
      resamples: 20,
      seed: 1,
      pool: 'wide',
    });
    expect((CHANNEL_OVERLAP_EXPONENTS as readonly number[])).toContain(choice.exponent);
    expect(choice.floor.prices.map((price) => price.floor)).toEqual([...CHANNEL_PROBABILITY_FLOORS]);
    expect(choice.floor.floor).toBeTypeOf('number');
  });
});

describe('channel round-526 arms', () => {
  function fixtureDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'nvfit-arms-'));
    const split = [
      {
        csv_file: 'a.csv',
        nl_query: 'sales by region',
        gold_answer: JSON.stringify([GOLD]),
        table_schema: JSON.stringify({ table_columns: ['region', 'sales', 'segment'], column_examples: {}, unique_value_counts: {} }),
      },
    ];
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ types: TYPES }));
    writeFileSync(join(dir, 'dev.json'), JSON.stringify(split));
    writeFileSync(join(dir, 'test.json'), JSON.stringify(split));
    writeFileSync(join(dir, 'fit.json'), JSON.stringify({ samples: SAMPLES }));
    writeFileSync(join(dir, 'confirm.json'), JSON.stringify({ samples: SAMPLES }));
    writeFileSync(join(dir, 'test-arm.json'), JSON.stringify({ samples: SAMPLES }));
    return dir;
  }

  it('records the source and writes verifier-warning features only for the warn arm', () => {
    const plain = channelTrainingSetOf(SAMPLES, SCHEMAS, SHIPPED_CHART_CONSTRAINTS, undefined, 'wide');
    expect(plain.rows.length).toBeGreaterThan(0);
    expect(plain.rows.every((row) => row.source !== undefined)).toBe(true);
    expect(plain.rows.every((row) => row.features.warnUngrounded === 0
      && row.features.warnAggUngrounded === 0 && row.features.warnFilterUngrounded === 0)).toBe(true);
    const quiet = channelTrainingSetOf(
      [{ csv: 'a.csv', question: 'show the breakdown', predictions: [GOLD], golds: [GOLD] }],
      SCHEMAS,
      SHIPPED_CHART_CONSTRAINTS,
    );
    const warned = channelTrainingSetOf(
      [{ csv: 'a.csv', question: 'show the breakdown', predictions: [GOLD], golds: [GOLD] }],
      SCHEMAS,
      SHIPPED_CHART_CONSTRAINTS,
      undefined,
      'legacy',
      false,
      true,
    );
    expect(quiet.rows.length).toBeGreaterThan(0);
    expect(warned.rows.length).toBe(quiet.rows.length);
    expect(quiet.rows.every((row) => row.features.warnUngrounded === 0)).toBe(true);
    expect(warned.rows.some((row) => row.features.warnUngrounded === 1)).toBe(true);
    // The round-527 warn arm keeps warning-by-model interactions at zero; only the round-528
    // interaction arm feeds them.
    expect(warned.rows.every((row) => row.features.warnUngroundedModel === 0
      && row.features.warnAggUngroundedModel === 0 && row.features.warnFilterUngroundedModel === 0)).toBe(true);
    const interacted = channelTrainingSetOf(
      [{ csv: 'a.csv', question: 'show the breakdown', predictions: [GOLD], golds: [GOLD] }],
      SCHEMAS,
      SHIPPED_CHART_CONSTRAINTS,
      undefined,
      'legacy',
      false,
      true,
      true,
    );
    expect(interacted.rows.length).toBe(warned.rows.length);
    expect(interacted.rows.some((row) => row.features.warnUngroundedModel === 1)).toBe(true);
    // Round 534: the basis tail stays zero unless the feature options ask for it.
    expect(plain.rows.every((row) => row.features.yRaw === 0 && row.features.query_yRaw === 0)).toBe(true);
    const supported = channelTrainingSetOf(
      [{ csv: 'a.csv', question: 'show the breakdown', predictions: [GOLD], golds: [GOLD] }],
      SCHEMAS,
      SHIPPED_CHART_CONSTRAINTS,
      undefined,
      'legacy',
      false,
      false,
      false,
      { support: true },
    );
    expect(supported.rows.some((row) => row.features.yRaw === 1)).toBe(true);
    expect(supported.rows.every((row) => row.features.query_yRaw === 0)).toBe(true);
    const swapped = { mark: 'bar', encoding: { x: { field: 'sales' }, y: { field: 'region' } } };
    const queried = channelTrainingSetOf(
      [{ csv: 'a.csv', question: 'show the breakdown', predictions: [GOLD, swapped], golds: [GOLD] }],
      SCHEMAS,
      SHIPPED_CHART_CONSTRAINTS,
      undefined,
      'legacy',
      false,
      false,
      false,
      { query: true },
    );
    expect(queried.rows.some((row) => row.features.yRaw === 1)).toBe(true);
    expect(queried.rows.some((row) => row.features.query_xBeforeY !== 0)).toBe(true);
  });

  it('declares the arms and the exponent grid', () => {
    expect([...CHANNEL_ARMS]).toEqual([
      'control', 'template-calibration', 'overlap-exponent', 'origin-rank',
      'template-calibration-zero', 'source-calibration-zero', 'warn-features-zero',
      'source-template-calibration-zero', 'source-best-calibration-zero', 'warn-interaction-zero',
      'source-beta-calibration-zero', 'source-shrink-calibration-zero', 'rank-band-calibration-zero',
      'expected-f1-cutoff-zero', 'source-ensemble-calibration-zero', 'veto-agg-ungrounded-zero',
      'veto-all-ungrounded-zero', 'veto-ensemble-zero', 'veto-aware-calibration-zero',
      'veto-ensemble-aware-zero', 'veto-graded-zero', 'veto-ensemble-margin-zero',
      'support-basis-zero', 'query-basis-zero', 'query-basis-dedup', 'query-basis-rescue',
      'query-basis-pairwise', 'query-basis-hybrid',
    ]);
    expect([...CHANNEL_OVERLAP_EXPONENTS]).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it('maps every arm onto its base exponent, training flags and fit options', () => {
    const plain = { includeOriginRank: false, includeWarnFeatures: false, includeWarnInteractions: false, fitOptions: {} };
    expect(channelArmSetup('control')).toEqual(plain);
    expect(channelArmSetup('template-calibration')).toEqual({
      ...plain, fitOptions: { templateCalibration: true },
    });
    expect(channelArmSetup('overlap-exponent')).toEqual(plain);
    expect(channelArmSetup('origin-rank')).toEqual({ ...plain, includeOriginRank: true });
    expect(channelArmSetup('template-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { templateCalibration: true },
    });
    expect(channelArmSetup('source-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: true },
    });
    expect(channelArmSetup('warn-features-zero')).toEqual({
      baseExponent: 0, ...plain, includeWarnFeatures: true,
    });
    expect(channelArmSetup('source-template-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: true, sourceTemplateCalibration: true },
    });
    expect(channelArmSetup('source-best-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'best' },
    });
    // Round 528 keeps the per-source base under the interaction arm as well.
    expect(channelArmSetup('warn-interaction-zero')).toEqual({
      baseExponent: 0,
      includeOriginRank: false,
      includeWarnFeatures: true,
      includeWarnInteractions: true,
      fitOptions: { sourceCalibration: true },
    });
    expect(channelArmSetup('source-beta-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'best-beta' },
    });
    expect(channelArmSetup('source-shrink-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'shrunk' },
    });
    expect(channelArmSetup('rank-band-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'best', rankBandCalibration: true },
    });
    expect(channelArmSetup('expected-f1-cutoff-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'best-beta', expectedF1Cutoff: true },
    });
    expect(channelArmSetup('source-ensemble-calibration-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'best-ensemble' },
    });
    expect(channelArmSetup('veto-agg-ungrounded-zero')).toEqual({
      baseExponent: 0, ...plain, fitOptions: { sourceCalibration: 'best-beta', vetoWarnings: ['W_AGG_UNGROUNDED'] },
    });
    expect(channelArmSetup('veto-all-ungrounded-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      fitOptions: {
        sourceCalibration: 'best-beta',
        vetoWarnings: ['W_UNGROUNDED', 'W_AGG_UNGROUNDED', 'W_FILTER_UNGROUNDED'],
      },
    });
    expect(channelArmSetup('veto-ensemble-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      fitOptions: { sourceCalibration: 'best-ensemble', vetoWarnings: ['W_AGG_UNGROUNDED'] },
    });
    expect(channelArmSetup('veto-aware-calibration-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      fitOptions: {
        sourceCalibration: 'best-beta',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoAwareCalibration: true,
      },
    });
    expect(channelArmSetup('veto-ensemble-aware-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      fitOptions: {
        sourceCalibration: 'best-ensemble',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoAwareCalibration: true,
      },
    });
    expect(channelArmSetup('veto-graded-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      fitOptions: {
        sourceCalibration: 'best-beta',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoPenalties: { W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 },
      },
    });
    expect(channelArmSetup('veto-ensemble-margin-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      fitOptions: {
        sourceCalibration: 'best-ensemble',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        ensembleMargin: 'fit',
      },
    });
    expect(channelArmSetup('support-basis-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      supportFeatures: true,
      fitOptions: {
        sourceCalibration: 'best-ensemble',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoAwareCalibration: true,
        supportFeatures: true,
      },
    });
    expect(channelArmSetup('query-basis-zero')).toEqual({
      baseExponent: 0,
      ...plain,
      supportFeatures: true,
      queryFeatures: true,
      fitOptions: {
        sourceCalibration: 'best-ensemble',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoAwareCalibration: true,
        supportFeatures: true,
        queryFeatures: true,
      },
    });
    expect(channelArmSetup('query-basis-dedup')).toEqual({
      baseExponent: 0,
      ...plain,
      supportFeatures: true,
      queryFeatures: true,
      fitOptions: {
        sourceCalibration: 'best-ensemble',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoAwareCalibration: true,
        supportFeatures: true,
        queryFeatures: true,
        dedupeFallback: true,
      },
    });
    expect(channelArmSetup('query-basis-rescue')).toEqual({
      baseExponent: 0,
      ...plain,
      supportFeatures: true,
      queryFeatures: true,
      fitOptions: {
        sourceCalibration: 'best-ensemble',
        vetoWarnings: ['W_AGG_UNGROUNDED'],
        vetoAwareCalibration: true,
        supportFeatures: true,
        queryFeatures: true,
        dedupeFallback: true,
        rescueVerified: true,
      },
    });
    for (const [arm, objective] of [
      ['query-basis-pairwise', 'pairwise'],
      ['query-basis-hybrid', 'hybrid'],
    ] as const) {
      expect(channelArmSetup(arm)).toEqual({
        baseExponent: 0,
        ...plain,
        supportFeatures: true,
        queryFeatures: true,
        fitOptions: {
          sourceCalibration: 'best-ensemble',
          vetoWarnings: ['W_AGG_UNGROUNDED'],
          vetoAwareCalibration: true,
          supportFeatures: true,
          queryFeatures: true,
          dedupeFallback: true,
          rescueVerified: true,
          weightObjective: objective,
        },
      });
    }
  });

  it.each(['template-calibration', 'overlap-exponent', 'origin-rank'] as const)(
    'prices the %s arm through the CLI',
    async (arm) => {
      const dir = fixtureDir();
      const lines: string[] = [];
      const policyOut = join(dir, 'policy.json');
      const reportOut = join(dir, 'report.json');
      // The legacy pool keeps the 170-weight IRLS fit cheap under coverage; the assertions cover
      // the arm wiring (roster prices, calibrators, weights), not the pool size.
      const status = await main([
        '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
        '--cache', dir, '--selector', 'channel', '--pool', 'legacy', '--arm', arm,
        '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
      ], (line) => lines.push(line), {});
      expect(status).toBe(0);
      expect(lines[0]).toBe(`nvbench2 fit-gvs: selector channel arm ${arm}`);
      const policy = channelPolicyFromJson(JSON.parse(readFileSync(policyOut, 'utf8')));
      const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
        arm: string;
        fitted?: { rows: number };
        exponent?: number;
        templateCalibrators?: string[];
        test: { channelPolicy: { overlapExponent?: number; templateCalibrators?: string[] } } | null;
      };
      expect(report.arm).toBe(arm);
      if (arm === 'overlap-exponent') {
        expect(policy.overlapExponent).toBeTypeOf('number');
        expect((CHANNEL_OVERLAP_EXPONENTS as readonly number[])).toContain(policy.overlapExponent);
        expect(report.exponent).toBe(policy.overlapExponent);
        expect(report.test?.channelPolicy.overlapExponent).toBe(policy.overlapExponent);
        expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: overlap exponent '))).toBe(true);
      } else {
        expect(policy.overlapExponent).toBeUndefined();
      }
      if (arm === 'origin-rank') {
        expect(policy.weights.originRankNorm).toBeTypeOf('number');
      }
      if (arm === 'template-calibration') {
        expect(policy.templateCalibrators).toEqual({});
        expect(report.templateCalibrators).toEqual([]);
      }
    },
    120_000,
  );

  it.each([
    'source-template-calibration-zero', 'source-shrink-calibration-zero', 'rank-band-calibration-zero',
    'expected-f1-cutoff-zero', 'veto-agg-ungrounded-zero', 'veto-aware-calibration-zero',
    'veto-graded-zero', 'veto-ensemble-margin-zero',
  ] as const)(
    'prices the %s arm on the zero-exponent champion base',
    async (arm) => {
      const dir = fixtureDir();
      const lines: string[] = [];
      const policyOut = join(dir, 'policy.json');
      const reportOut = join(dir, 'report.json');
      // The legacy pool keeps the 170-weight IRLS fit cheap under coverage; the assertions cover
      // the arm wiring (exponent, calibrator maps, warnings), not the pool size.
      const status = await main([
        '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
        '--cache', dir, '--selector', 'channel', '--pool', 'legacy', '--arm', arm,
        '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
      ], (line) => lines.push(line), {});
      expect(status).toBe(0);
      expect(lines[0]).toBe(`nvbench2 fit-gvs: selector channel arm ${arm}`);
      const policy = channelPolicyFromJson(JSON.parse(readFileSync(policyOut, 'utf8')));
      const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
        arm: string;
        fitted?: { rows: number };
        exponent?: number;
        templateCalibrators?: string[];
        sourceCalibrators?: string[];
        sourceTemplateCalibrators?: string[];
        rankBandCalibrators?: string[];
        sourceShrinkLambda?: number;
        floor?: { floor: number };
        expectedF1Cutoff?: boolean;
        vetoWarnings?: string[];
        vetoAwareCalibration?: boolean;
        vetoCalibrationRows?: number;
        vetoPenalties?: Record<string, number>;
        ensembleMargin?: number;
        test: {
          channelPolicy: {
            overlapExponent?: number;
            sourceTemplateCalibrators?: string[];
            rankBandCalibrators?: string[];
            sourceShrinkLambda?: number;
            probabilityFloor?: number;
            expectedF1Cutoff?: boolean;
            vetoWarnings?: string[];
            vetoAwareCalibration?: boolean;
            vetoPenalties?: Record<string, number>;
            ensembleMargin?: number;
          };
        } | null;
      };
      expect(report.arm).toBe(arm);
      expect(policy.overlapExponent).toBe(0);
      expect(report.exponent).toBe(0);
      expect(report.test?.channelPolicy.overlapExponent).toBe(0);
      expect(lines.some((line) => line === 'nvbench2 fit-gvs: overlap exponent 0')).toBe(true);
      if (arm === 'source-template-calibration-zero') {
        // Round 528's joint source-by-template arm stays wired under the round-529 test.
        expect(policy.sourceCalibrators).toBeTypeOf('object');
        expect(policy.sourceTemplateCalibrators).toBeTypeOf('object');
        expect(report.sourceTemplateCalibrators).toEqual(Object.entries(policy.sourceTemplateCalibrators ?? {})
          .flatMap(([source, cells]) => Object.keys(cells ?? {}).map((template) => `${source}/${template}`))
          .sort());
        expect(report.test?.channelPolicy.sourceTemplateCalibrators).toEqual(report.sourceTemplateCalibrators);
        expect(policy.rankBandCalibrators).toBeUndefined();
      } else if (arm === 'source-shrink-calibration-zero') {
        expect(policy.sourceCalibrators).toBeTypeOf('object');
        expect(report.sourceCalibrators).toEqual(Object.keys(policy.sourceCalibrators ?? {}).sort());
        for (const calibrator of Object.values(policy.sourceCalibrators ?? {})) {
          expect(calibrator?.kind).toBe('platt');
        }
        expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: source shrink lambda '))).toBe(true);
        expect(policy.sourceShrinkLambda).toBeTypeOf('number');
        expect(report.sourceShrinkLambda).toBe(policy.sourceShrinkLambda);
        expect(report.test?.channelPolicy.sourceShrinkLambda).toBe(policy.sourceShrinkLambda);
        expect(policy.sourceTemplateCalibrators).toBeUndefined();
        expect(policy.rankBandCalibrators).toBeUndefined();
      } else if (arm === 'rank-band-calibration-zero') {
        expect(policy.rankBandCalibrators).toBeTypeOf('object');
        expect(report.rankBandCalibrators).toEqual(Object.keys(policy.rankBandCalibrators ?? {}).sort());
        expect(report.test?.channelPolicy.rankBandCalibrators).toEqual(report.rankBandCalibrators);
        expect(policy.sourceCalibrators).toBeTypeOf('object');
        expect(report.sourceCalibrators).toEqual(Object.keys(policy.sourceCalibrators ?? {}).sort());
        expect(policy.sourceTemplateCalibrators).toBeUndefined();
        expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: rank bands '))).toBe(true);
      } else if (arm === 'expected-f1-cutoff-zero') {
        // The expected-F1 arm skips the floor grid and carries the cutoff rule instead.
        expect(policy.expectedF1Cutoff).toBe(true);
        expect(policy.probabilityFloor).toBeUndefined();
        expect(policy.vetoWarnings).toBeUndefined();
        expect(report.expectedF1Cutoff).toBe(true);
        expect(report.floor).toBeUndefined();
        expect(report.test?.channelPolicy.expectedF1Cutoff).toBe(true);
        expect(report.test?.channelPolicy.probabilityFloor).toBeUndefined();
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: selection rule expected-f1')).toBe(true);
        expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: probability floor'))).toBe(false);
        expect(policy.sourceCalibrators).toBeTypeOf('object');
        expect(report.sourceCalibrators).toEqual(Object.keys(policy.sourceCalibrators ?? {}).sort());
        for (const calibrator of Object.values(policy.sourceCalibrators ?? {})) {
          expect(['platt', 'isotonic', 'beta', 'ensemble']).toContain(calibrator?.kind);
        }
      } else if (arm === 'veto-agg-ungrounded-zero') {
        expect(policy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(policy.expectedF1Cutoff).toBeUndefined();
        expect(policy.probabilityFloor).toBeTypeOf('number');
        expect(report.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(report.test?.channelPolicy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: veto warnings W_AGG_UNGROUNDED')).toBe(true);
        expect(policy.vetoAwareCalibration).toBeUndefined();
        expect(policy.sourceCalibrators).toBeTypeOf('object');
        expect(report.sourceCalibrators).toEqual(Object.keys(policy.sourceCalibrators ?? {}).sort());
        for (const calibrator of Object.values(policy.sourceCalibrators ?? {})) {
          expect(['platt', 'isotonic', 'beta', 'ensemble']).toContain(calibrator?.kind);
        }
      } else if (arm === 'veto-graded-zero') {
        expect(policy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(policy.vetoPenalties).toEqual({ W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 });
        expect(report.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(report.vetoPenalties).toEqual({ W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 });
        expect(report.test?.channelPolicy.vetoPenalties).toEqual({ W_UNGROUNDED: 0.5, W_FILTER_UNGROUNDED: 0.5 });
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: veto penalties W_UNGROUNDED=0.5, W_FILTER_UNGROUNDED=0.5'))
          .toBe(true);
        expect(policy.ensembleMargin).toBeUndefined();
        expect(policy.vetoAwareCalibration).toBeUndefined();
        expect(policy.probabilityFloor).toBeTypeOf('number');
      } else if (arm === 'veto-ensemble-margin-zero') {
        expect(policy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(report.ensembleMargin).toBeTypeOf('number');
        expect(policy.ensembleMargin).toBe(report.ensembleMargin);
        expect(report.test?.channelPolicy.ensembleMargin).toBe(report.ensembleMargin);
        expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: ensemble margin '))).toBe(true);
        expect(policy.vetoPenalties).toBeUndefined();
        expect(policy.sourceCalibrators).toBeTypeOf('object');
        expect(report.sourceCalibrators).toEqual(Object.keys(policy.sourceCalibrators ?? {}).sort());
        expect(policy.probabilityFloor).toBeTypeOf('number');
      } else {
        expect(policy.vetoAwareCalibration).toBe(true);
        expect(policy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(report.vetoAwareCalibration).toBe(true);
        expect(report.vetoCalibrationRows).toBeTypeOf('number');
        expect(report.vetoCalibrationRows as number).toBeLessThanOrEqual(report.fitted?.rows ?? Infinity);
        expect(report.test?.channelPolicy.vetoAwareCalibration).toBe(true);
        expect(report.test?.channelPolicy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
        expect(lines.some((line) => line.startsWith('nvbench2 fit-gvs: veto-aware calibration rows '))).toBe(true);
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: veto warnings W_AGG_UNGROUNDED')).toBe(true);
        expect(policy.probabilityFloor).toBeTypeOf('number');
        expect(policy.sourceCalibrators).toBeTypeOf('object');
      }
    },
    120_000,
  );

  it.each(['support-basis-zero', 'query-basis-zero'] as const)(
    'prices the %s arm with the round-534 feature blocks',
    async (arm) => {
      const dir = fixtureDir();
      const lines: string[] = [];
      const policyOut = join(dir, 'policy.json');
      const reportOut = join(dir, 'report.json');
      const status = await main([
        '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
        '--cache', dir, '--selector', 'channel', '--pool', 'legacy', '--arm', arm,
        '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
      ], (line) => lines.push(line), {});
      expect(status).toBe(0);
      expect(lines[0]).toBe(`nvbench2 fit-gvs: selector channel arm ${arm}`);
      const policy = channelPolicyFromJson(JSON.parse(readFileSync(policyOut, 'utf8')));
      const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
        arm: string;
        supportFeatures?: boolean;
        queryFeatures?: boolean;
        test: { channelPolicy: { supportFeatures?: boolean; queryFeatures?: boolean } } | null;
      };
      expect(report.arm).toBe(arm);
      expect(policy.overlapExponent).toBe(0);
      expect(policy.supportFeatures).toBe(true);
      expect(report.supportFeatures).toBe(true);
      expect(report.test?.channelPolicy.supportFeatures).toBe(true);
      expect(policy.vetoWarnings).toEqual(['W_AGG_UNGROUNDED']);
      expect(policy.vetoAwareCalibration).toBe(true);
      expect(lines.some((line) => line === 'nvbench2 fit-gvs: support feature block')).toBe(true);
      if (arm === 'query-basis-zero') {
        expect(policy.queryFeatures).toBe(true);
        expect(report.queryFeatures).toBe(true);
        expect(report.test?.channelPolicy.queryFeatures).toBe(true);
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: query-relative feature block')).toBe(true);
      } else {
        expect(policy.queryFeatures).toBeUndefined();
        expect(report.queryFeatures).toBeUndefined();
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: query-relative feature block')).toBe(false);
      }
    },
    120_000,
  );

  it.each(['query-basis-pairwise', 'query-basis-hybrid'] as const)(
    'prices the %s arm with the round-536 weight objective',
    async (arm) => {
      const dir = fixtureDir();
      const lines: string[] = [];
      const policyOut = join(dir, 'policy.json');
      const reportOut = join(dir, 'report.json');
      const objective = arm === 'query-basis-pairwise' ? 'pairwise' : 'hybrid';
      const status = await main([
        '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
        '--cache', dir, '--selector', 'channel', '--pool', 'legacy', '--arm', arm,
        '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
      ], (line) => lines.push(line), {});
      expect(status).toBe(0);
      expect(lines[0]).toBe(`nvbench2 fit-gvs: selector channel arm ${arm}`);
      const policy = channelPolicyFromJson(JSON.parse(readFileSync(policyOut, 'utf8')));
      const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
        arm: string;
        weightObjective?: string;
        test: { channelPolicy: { weightObjective?: string } } | null;
      };
      expect(report.arm).toBe(arm);
      expect(policy.weightObjective).toBe(objective);
      expect(policy.dedupeFallback).toBe(true);
      expect(policy.rescueVerified).toBe(true);
      expect(report.weightObjective).toBe(objective);
      expect(report.test?.channelPolicy.weightObjective).toBe(objective);
      expect(lines.some((line) => line === `nvbench2 fit-gvs: weight objective ${objective}`)).toBe(true);
    },
    120_000,
  );

  it.each(['query-basis-dedup', 'query-basis-rescue'] as const)(
    'prices the %s arm with the round-535 fallback rules',
    async (arm) => {
      const dir = fixtureDir();
      const lines: string[] = [];
      const policyOut = join(dir, 'policy.json');
      const reportOut = join(dir, 'report.json');
      const status = await main([
        '--artifact', join(dir, 'fit.json'), '--confirm', join(dir, 'confirm.json'), '--test', join(dir, 'test-arm.json'),
        '--cache', dir, '--selector', 'channel', '--pool', 'legacy', '--arm', arm,
        '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2', '--iterations', '1',
      ], (line) => lines.push(line), {});
      expect(status).toBe(0);
      expect(lines[0]).toBe(`nvbench2 fit-gvs: selector channel arm ${arm}`);
      const policy = channelPolicyFromJson(JSON.parse(readFileSync(policyOut, 'utf8')));
      const report = JSON.parse(readFileSync(reportOut, 'utf8')) as {
        arm: string;
        dedupeFallback?: boolean;
        rescueVerified?: boolean;
        test: { channelPolicy: { dedupeFallback?: boolean; rescueVerified?: boolean } } | null;
      };
      expect(report.arm).toBe(arm);
      expect(policy.supportFeatures).toBe(true);
      expect(policy.queryFeatures).toBe(true);
      expect(policy.dedupeFallback).toBe(true);
      expect(report.dedupeFallback).toBe(true);
      expect(report.test?.channelPolicy.dedupeFallback).toBe(true);
      expect(lines.some((line) => line === 'nvbench2 fit-gvs: fallback dedupe')).toBe(true);
      if (arm === 'query-basis-rescue') {
        expect(policy.rescueVerified).toBe(true);
        expect(report.rescueVerified).toBe(true);
        expect(report.test?.channelPolicy.rescueVerified).toBe(true);
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: verified rescue')).toBe(true);
      } else {
        expect(policy.rescueVerified).toBeUndefined();
        expect(report.rescueVerified).toBeUndefined();
        expect(report.test?.channelPolicy.rescueVerified).toBeUndefined();
        expect(lines.some((line) => line === 'nvbench2 fit-gvs: verified rescue')).toBe(false);
      }
    },
    120_000,
  );
});
