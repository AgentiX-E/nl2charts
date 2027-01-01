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
import type { Weights } from '../eval/nvbench2/core/types.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';
import {
  ROSTER_NAMES,
  chooseRoster,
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
      split: 'dev',
      testSplit: 'test',
      embedding: 'off',
      resamples: 10_000,
      seed: 20270101,
      folds: 5,
    });
    expect(parseArgs([
      '--artifact', 'a.json', '--pool', 'wide', '--confirm', 'c.json', '--test', 't.json', '--split', 'dev', '--test-split', 'test',
      '--cache', 'cache', '--policy-out', 'p.json', '--report-out', 'r.json', '--embedding', 'hash',
      '--resamples', '20', '--seed', '7', '--folds', '2',
    ])).toEqual({
      artifact: 'a.json',
      pool: 'wide',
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
    });
  });

  it('refuses unknown flags, missing values, bad integers and a missing artifact', () => {
    expect(() => parseArgs(['--nope', 'x'])).toThrow("nvbench2 fit-gvs: bad argument '--nope'");
    expect(() => parseArgs(['--artifact'])).toThrow("nvbench2 fit-gvs: bad argument '--artifact'");
    expect(() => parseArgs(['--artifact', 'a.json', '--resamples', '0'])).toThrow('nvbench2 fit-gvs: --resamples must be an integer >= 1');
    expect(() => parseArgs(['--artifact', 'a.json', '--seed', '-1'])).toThrow('nvbench2 fit-gvs: --seed must be an integer >= 0');
    expect(() => parseArgs(['--artifact', 'a.json', '--folds', '1'])).toThrow('nvbench2 fit-gvs: --folds must be an integer >= 2');
    expect(() => parseArgs(['--artifact', 'a.json', '--folds', '2.5'])).toThrow('nvbench2 fit-gvs: --folds must be an integer >= 2');
    expect(() => parseArgs(['--artifact', 'a.json', '--embedding', 'openai'])).toThrow(
      "nvbench2 fit-gvs: --embedding must be one of off, auto, config, hash, zhipu; got 'openai'",
    );
    expect(() => parseArgs(['--artifact', 'a.json', '--pool', 'huge'])).toThrow(
      "nvbench2 fit-gvs: --pool must be legacy or wide; got 'huge'",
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
      '--resamples', '20', '--seed', '1', '--folds', '2',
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
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2',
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
      '--policy-out', policyOut, '--report-out', reportOut, '--resamples', '20', '--seed', '1', '--folds', '2',
    ], (line) => lines.push(line), {});
    expect(status).toBe(0);
    expect(lines[0]).toContain('rows 44 positives');
    const report = JSON.parse(readFileSync(reportOut, 'utf8')) as { pool: string; fitted: { rows: number } };
    expect(report.pool).toBe('wide');
    expect(report.fitted.rows).toBe(44);
    const policy = JSON.parse(readFileSync(policyOut, 'utf8')) as { fit: { pool: string } };
    expect(policy.fit.pool).toBe('wide');
  });

  it('leaves the embedding tier off and unset in the report when not requested', async () => {
    const dir = workspace();
    const reportOut = join(dir, 'plain-report.json');
    const policyOut = join(dir, 'plain-policy.json');
    const status = await main([
      '--artifact', join(dir, 'fit.json'), '--cache', dir, '--policy-out', policyOut, '--report-out', reportOut,
      '--resamples', '20', '--seed', '1', '--folds', '2',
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
      '--artifact', join(dir, 'fit.json'), '--cache', dir, '--embedding', 'zhipu', '--resamples', '10', '--folds', '2',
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
