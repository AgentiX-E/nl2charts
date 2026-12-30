/**
 * The offline column-description rubric, tested without a corpus or a model.
 *
 * The rubric stratifies a schema's columns with COLSQL's difficulty taxonomy (cited, never copied)
 * and reports how many columns an authored semantic model represents per tier, how many a corpus
 * note describes and which definitions add anything beyond the column identifier. Every rule of
 * the structural tier classifier, the anchoring rules (mirroring the inline arm), the per-tier
 * accounting and the CLI entry point run against small synthetic schemas.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { ROOT } from '../eval/run.js';
import {
  COLUMN_TIERS,
  OMITTED_TIER_NOTE,
  PLAIN_SHORT_WORDS,
  RUBRIC_CITATION,
  auditArtifact,
  auditDatabase,
  classifyColumnTier,
  definitionAnchors,
  hasIdentifierShape,
  main,
  parseArgs,
  readArtifact,
  runCli,
  tokenizeName,
} from '../eval/semantic-rubric.js';
import type { RubricArtifact, RubricSchemaContext } from '../eval/semantic-rubric.js';
import type { AuthorDefinitions } from '../eval/semantic-author.js';
import type { ColumnNote } from '../eval/bird/data.js';
import { writeMiniBirdDataset } from './helpers/bird-dataset.js';

const SCHEMA: SemanticModel = {
  name: 'cards',
  tables: [
    {
      name: 'cards',
      columns: [
        { name: 'id', type: 'number' },
        { name: 'name', type: 'string' },
        { name: 'rarity', type: 'string' },
        { name: 'manaCost', type: 'string' },
        { name: 'convertedManaCost', type: 'number' },
        { name: 'hasFoil', type: 'boolean' },
        { name: 'edhrecRank', type: 'number' },
        { name: 'mtgArenaId', type: 'string' },
        { name: 'gkRating', type: 'number' },
        { name: 'printings', type: 'string' },
        { name: 'is', type: 'boolean' },
      ],
    },
    {
      name: 'sets',
      columns: [
        { name: 'id', type: 'number' },
        { name: 'name', type: 'string' },
        { name: 'code', type: 'string' },
        { name: 'releaseDate', type: 'date' },
        { name: 'updatedDate', type: 'date' },
      ],
    },
    {
      name: 'legalities',
      columns: [
        { name: 'id', type: 'number' },
        { name: 'format', type: 'string' },
        { name: 'status', type: 'string' },
      ],
    },
  ],
  relationships: [
    { from: 'legalities', to: 'cards', on: { from: 'id', to: 'id' }, cardinality: 'many_to_one' },
    { from: 'cards', to: 'sets', on: { from: 'printings', to: 'name' }, cardinality: 'many_to_one' },
  ],
  dimensions: [],
  metrics: [],
  segments: [],
};

const NO_RELATIONSHIPS: SemanticModel = { ...SCHEMA, relationships: [] };

const TO_ENDPOINT: SemanticModel = {
  ...SCHEMA,
  relationships: [{ from: 'cards', to: 'legalities', on: { from: 'rarity', to: 'status' }, cardinality: 'many_to_one' }],
};

const NOTES: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>> = new Map([
  ['cards', new Map<string, ColumnNote>([['rarity', { description: 'the card rarity' }], ['manaCost', { values: '1R, 2G' }]])],
  ['legalities', new Map<string, ColumnNote>([['status', { description: 'legality status' }], ['format', {}]])],
]);

const DEFINITIONS: AuthorDefinitions = {
  dimensions: [
    { name: 'Card Rarity', table: 'cards', column: 'rarity', kind: 'categorical' },
    { name: 'Ghost', table: 'cards', column: 'nope', kind: 'categorical' },
    { name: 'High Mana', table: 'cards', kind: 'categorical', expr: "case when convertedManaCost >= 5 then 'high' else 'low' end" },
  ],
  metrics: [
    { kind: 'simple', name: 'Card Count', table: 'cards', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' },
    {
      kind: 'simple',
      name: 'Commander Legal',
      table: 'legalities',
      aggregation: 'count',
      column: 'status',
      filter: [
        { column: 'format', op: '=', value: 'commander' },
        { column: 'legalities.id', op: '>=', value: 1 },
        { column: 'ghost.column', op: '=', value: 'x' },
      ],
      grain: ['id'],
      additivity: 'additive',
    },
    {
      kind: 'expression',
      name: 'Mana Span',
      table: 'sets',
      aggregation: 'avg',
      expression: { kind: 'date_diff', unit: 'day', from: 'releaseDate', to: 'updatedDate' },
      grain: ['id'],
      additivity: 'non_additive',
    },
    {
      kind: 'conversion',
      name: 'Valid Share',
      table: 'legalities',
      numerator: [{ column: 'legalities.status', op: '=', value: 'legal' }],
      denominator: [
        { column: 'status', op: '!=', value: 'banned' },
        { column: 'ghost.x', op: '=', value: 1 },
      ],
      grain: ['id'],
    },
    { kind: 'ratio', name: 'R', numerator: 'a', denominator: 'b' },
    { kind: 'derived', name: 'D', expr: 'a - b' },
    { kind: 'cumulative', name: 'C', input: 'a', orderBy: 'b', frame: 'unbounded' },
    { kind: 'offset', name: 'O', input: 'a', orderBy: 'b', offset: -1 },
    { kind: 'share', name: 'S', input: 'a' },
    { kind: 'time_shift', name: 'T', input: 'a', dimension: 'b', amount: 1, unit: 'month' },
    { kind: 'rank', name: 'K', input: 'a', partitionBy: ['b'], direction: 'desc' },
  ],
  segments: [
    {
      name: 'Commander Legal Cards',
      predicates: [
        { column: 'legalities.format', op: '=', value: 'commander' },
        { column: 'legalities.status', op: '=', value: 'legal' },
      ],
    },
    { name: 'Active', predicates: [{ column: 'status', op: '=', value: 'active' }] },
    { name: 'Keyed', predicates: [{ column: 'id', op: '>=', value: 0 }] },
    {
      name: 'Outliers',
      predicates: [{ kind: 'aggregate', aggregation: 'sum', column: 'legalities.id', against: 'cards.id', op: '>', value: 0 }],
    },
  ],
};

describe('tokenizeName', () => {
  it('splits camelCase, snake_case and digit boundaries', () => {
    expect(tokenizeName('convertedManaCost')).toEqual(['converted', 'mana', 'cost']);
    expect(tokenizeName('player_api_id')).toEqual(['player', 'api', 'id']);
    expect(tokenizeName('mtgjsonV4Id')).toEqual(['mtgjson', 'v', '4', 'id']);
    expect(tokenizeName('q1')).toEqual(['q', '1']);
    expect(tokenizeName('__')).toEqual([]);
  });
});

describe('hasIdentifierShape', () => {
  it('recognises suffix, bare-word, snake, digit and abbreviation shapes', () => {
    expect(hasIdentifierShape('mtgArenaId', tokenizeName('mtgArenaId'))).toBe(true);
    expect(hasIdentifierShape('driverRef', tokenizeName('driverRef'))).toBe(true);
    expect(hasIdentifierShape('keyruneCode', tokenizeName('keyruneCode'))).toBe(true);
    expect(hasIdentifierShape('uuid', tokenizeName('uuid'))).toBe(true);
    expect(hasIdentifierShape('player_api_id', tokenizeName('player_api_id'))).toBe(true);
    expect(hasIdentifierShape('q1', tokenizeName('q1'))).toBe(true);
    expect(hasIdentifierShape('gkRating', tokenizeName('gkRating'))).toBe(true);
  });

  it('keeps plain short words and ordinary compounds out of the identifier shape', () => {
    expect(hasIdentifierShape('day', tokenizeName('day'))).toBe(false);
    expect(hasIdentifierShape('releaseDate', tokenizeName('releaseDate'))).toBe(false);
    expect(hasIdentifierShape('edhrecRank', tokenizeName('edhrecRank'))).toBe(false);
    expect(PLAIN_SHORT_WORDS.has('is')).toBe(true);
  });
});

describe('classifyColumnTier', () => {
  it('assigns every column of the fixture schema to its structural tier', () => {
    expect(classifyColumnTier(SCHEMA, 'cards', 'id')).toBe('ambiguity-prone');
    expect(classifyColumnTier(SCHEMA, 'cards', 'mtgArenaId')).toBe('ambiguity-prone');
    expect(classifyColumnTier(SCHEMA, 'cards', 'gkRating')).toBe('ambiguity-prone');
    expect(classifyColumnTier(SCHEMA, 'cards', 'is')).toBe('ambiguity-prone');
    expect(classifyColumnTier(SCHEMA, 'cards', 'name')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'cards', 'manaCost')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'cards', 'convertedManaCost')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'cards', 'edhrecRank')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'cards', 'printings')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'cards', 'rarity')).toBe('self-evident');
    expect(classifyColumnTier(SCHEMA, 'cards', 'hasFoil')).toBe('self-evident');
    expect(classifyColumnTier(SCHEMA, 'sets', 'code')).toBe('ambiguity-prone');
    expect(classifyColumnTier(SCHEMA, 'sets', 'name')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'sets', 'releaseDate')).toBe('context-aided');
    expect(classifyColumnTier(SCHEMA, 'legalities', 'format')).toBe('self-evident');
  });

  it('reads both endpoints of a relationship as context-aided', () => {
    expect(classifyColumnTier(NO_RELATIONSHIPS, 'cards', 'printings')).toBe('self-evident');
    expect(classifyColumnTier(TO_ENDPOINT, 'legalities', 'status')).toBe('context-aided');
  });
});

describe('definitionAnchors', () => {
  it('anchors each definition to the columns it reads, once per column', () => {
    const anchors = definitionAnchors(SCHEMA, DEFINITIONS);
    expect(anchors.get('cards.rarity')).toEqual(['Card Rarity']);
    expect(anchors.has('cards.nope')).toBe(false);
    expect(anchors.get('cards.convertedManaCost')).toEqual(['High Mana']);
    expect(anchors.get('legalities.format')).toEqual(['Commander Legal', 'Commander Legal Cards']);
    expect(anchors.get('legalities.status')).toEqual(['Commander Legal', 'Valid Share', 'Commander Legal Cards', 'Active']);
    expect(anchors.get('legalities.id')).toEqual(['Commander Legal', 'Keyed', 'Outliers']);
    expect(anchors.get('sets.releaseDate')).toEqual(['Mana Span']);
    expect(anchors.get('sets.updatedDate')).toEqual(['Mana Span']);
    expect(anchors.get('cards.id')).toEqual(['Keyed', 'Outliers']);
    expect(anchors.get('sets.id')).toEqual(['Keyed']);
    expect(anchors.has('cards.printings')).toBe(false);
  });

  it('gives the reference kinds with no direct column an empty anchor set', () => {
    const anchors = definitionAnchors(SCHEMA, {
      dimensions: [],
      metrics: DEFINITIONS.metrics.filter((metric) => ['ratio', 'derived', 'cumulative', 'offset', 'share', 'time_shift', 'rank'].includes(metric.kind)),
      segments: [],
    });
    expect([...anchors.keys()]).toEqual([]);
  });

  it('anchors an aggregate predicate on a metric filter and skips an unknown qualified column', () => {
    const anchors = definitionAnchors(SCHEMA, {
      dimensions: [],
      metrics: [
        {
          kind: 'simple',
          name: 'Paired',
          table: 'cards',
          aggregation: 'count',
          column: 'id',
          filter: [{ kind: 'aggregate', aggregation: 'sum', column: 'legalities.id', against: 'cards.id', op: '>', value: 0 }],
          grain: ['id'],
          additivity: 'additive',
        },
      ],
      segments: [{ name: 'Ghost', predicates: [{ column: 'ghost.column', op: '=', value: 1 }] }],
    });
    expect(anchors.get('cards.id')).toEqual(['Paired']);
    expect(anchors.get('legalities.id')).toEqual(['Paired']);
    expect(anchors.has('ghost.column')).toBe(false);
  });
});

describe('auditDatabase', () => {
  it('counts coverage, notes and information gain per tier', () => {
    const report = auditDatabase('cards', SCHEMA, DEFINITIONS, NOTES);
    expect(report.db).toBe('cards');
    expect(report.total).toBe(19);
    expect(report.covered).toBe(9);
    expect(report.coverageRate).toBeCloseTo(9 / 19);
    expect(report.byTier).toEqual({
      'self-evident': { total: 4, covered: 3, elaborated: 2, noted: 2 },
      'context-aided': { total: 8, covered: 3, elaborated: 3, noted: 1 },
      'ambiguity-prone': { total: 7, covered: 3, elaborated: 3, noted: 0 },
    });
    const rarity = report.columns.find((column) => column.table === 'cards' && column.column === 'rarity');
    expect(rarity).toEqual({ table: 'cards', column: 'rarity', tier: 'self-evident', covered: true, elaborated: false, noted: true });
    const name = report.columns.find((column) => column.table === 'cards' && column.column === 'name');
    expect(name).toEqual({ table: 'cards', column: 'name', tier: 'context-aided', covered: false, elaborated: false, noted: false });
  });

  it('reads every column when no definitions and no notes are given', () => {
    const report = auditDatabase('cards', SCHEMA, { dimensions: [], metrics: [], segments: [] });
    expect(report.covered).toBe(0);
    expect(report.coverageRate).toBe(0);
    expect(report.columns.every((column) => !column.covered && !column.noted && !column.elaborated)).toBe(true);
  });

  it('reports a zero rate for a schema with no columns', () => {
    const empty: SemanticModel = { name: 'empty', tables: [{ name: 't', columns: [] }], relationships: [], dimensions: [], metrics: [], segments: [] };
    const report = auditDatabase('empty', empty, { dimensions: [], metrics: [], segments: [] });
    expect(report.total).toBe(0);
    expect(report.coverageRate).toBe(0);
    expect(report.byTier['self-evident']).toEqual({ total: 0, covered: 0, elaborated: 0, noted: 0 });
  });
});

describe('auditArtifact and readArtifact', () => {
  const contexts = new Map<string, RubricSchemaContext>([['cards', { schema: SCHEMA, notes: NOTES }]]);

  it('aggregates the databases an artifact authored and skips entries without a model', () => {
    const artifact: RubricArtifact = {
      model: 'test-model',
      authoring: [
        { db: 'cards', ok: true, definitions: DEFINITIONS },
        { db: 'cards', ok: false, definitions: DEFINITIONS },
        { db: 'cards', ok: true },
      ],
    };
    const report = auditArtifact(artifact, contexts);
    expect(report.model).toBe('test-model');
    expect(report.databases.length).toBe(1);
    expect(report.total).toBe(19);
    expect(report.covered).toBe(9);
    expect(report.coverageRate).toBeCloseTo(9 / 19);
    expect(report.byTier['self-evident']).toEqual({ total: 4, covered: 3, elaborated: 2, noted: 2 });
  });

  it('refuses an authored database with no schema context', () => {
    const artifact: RubricArtifact = { model: 'm', authoring: [{ db: 'ghost', ok: true, definitions: DEFINITIONS }] };
    expect(() => auditArtifact(artifact, contexts)).toThrow('no schema context for database ghost');
  });

  it('returns a zero rate for an artifact that authored no database', () => {
    const report = auditArtifact({ model: 'm', authoring: [{ db: 'cards', ok: false }] }, contexts);
    expect(report.total).toBe(0);
    expect(report.coverageRate).toBe(0);
    expect(report.databases).toEqual([]);
  });

  it('refuses a file that is not a semantic-bird artifact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nl2charts-rubric-read-'));
    try {
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, JSON.stringify({ model: 1, authoring: [] }));
      expect(() => readArtifact(bad)).toThrow('not a semantic-bird artifact');
      const good = join(dir, 'good.json');
      writeFileSync(good, JSON.stringify({ model: 'm', authoring: [] }));
      expect(readArtifact(good)).toEqual({ model: 'm', authoring: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseArgs', () => {
  it('collects repeated --artifact flags and the two paths', () => {
    expect(parseArgs(['--artifact', 'a.json', '--artifact', 'b.json', '--data-dir', '/d', '--out', '/o'])).toEqual({
      artifacts: ['a.json', 'b.json'],
      dataDir: '/d',
      outDir: '/o',
    });
    expect(parseArgs([])).toEqual({ artifacts: [] });
    // pnpm forwards a bare `--` separator to the script; it is not an argument.
    expect(parseArgs(['--', '--artifact', 'a.json'])).toEqual({ artifacts: ['a.json'] });
  });

  it('refuses an unknown flag or a flag without a value', () => {
    expect(() => parseArgs(['--bogus'])).toThrow('unknown argument: --bogus');
    expect(() => parseArgs(['--artifact'])).toThrow('--artifact requires a path');
    expect(() => parseArgs(['--data-dir'])).toThrow('--data-dir requires a path');
    expect(() => parseArgs(['--out'])).toThrow('--out requires a path');
  });
});

describe('main and runCli', () => {
  it('reads the corpus, audits each artifact and writes the report', () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rubric-main-'));
    try {
      const dataset = join(root, 'dataset');
      mkdirSync(dataset, { recursive: true });
      writeMiniBirdDataset(dataset);
      const definitions: AuthorDefinitions = {
        dimensions: [{ name: 'Item Name', table: 'items', column: 'name', kind: 'categorical' }],
        metrics: [
          { kind: 'simple', name: 'Item Count', table: 'items', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' },
          { kind: 'simple', name: 'Total Price', table: 'items', aggregation: 'sum', column: 'price', grain: ['id'], additivity: 'additive' },
        ],
        segments: [],
      };
      const artifact = join(root, 'artifact.json');
      writeFileSync(
        artifact,
        JSON.stringify({ model: 'scripted', authoring: [{ db: 'shop', ok: true, definitions, guide: '', tokens: {} }] }),
      );
      const outDir = join(root, 'out');
      const report = main({
        dataDir: dataset,
        artifacts: [artifact],
        outDir,
        now: () => '2026-12-30T00:00:00.000Z',
      });
      expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
      expect(report.rubric).toBe(RUBRIC_CITATION);
      expect(report.omittedTier).toBe(OMITTED_TIER_NOTE);
      expect(report.tiers).toEqual(COLUMN_TIERS);
      expect(report.models.length).toBe(1);
      const written = JSON.parse(readFileSync(join(outDir, 'semantic-rubric.json'), 'utf8')) as typeof report;
      expect(written).toEqual(report);
      const shop = report.models[0]?.databases[0];
      expect(shop?.db).toBe('shop');
      // items: name and price (self-evident); items.id, orders.id, orders.item_id and orders.qty
      // are identifier-shaped (four ambiguity-prone columns). The descriptions CSV notes
      // items.id, items.name and items.price.
      expect(shop?.byTier['self-evident']).toEqual({ total: 2, covered: 2, elaborated: 1, noted: 2 });
      expect(shop?.byTier['context-aided']).toEqual({ total: 0, covered: 0, elaborated: 0, noted: 0 });
      expect(shop?.byTier['ambiguity-prone']).toEqual({ total: 4, covered: 0, elaborated: 0, noted: 1 });

      const exit = runCli(
        ['--artifact', artifact, '--data-dir', dataset, '--out', outDir],
        { now: () => '2026-12-30T00:00:00.000Z' },
      );
      expect(exit).toBe(0);
      expect(runCli(['--artifact', join(root, 'missing.json')], { dataDir: dataset, outDir })).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a failure through the CLI exit code', () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rubric-cli-'));
    try {
      const exit = runCli(['--artifact', join(root, 'missing.json')], { dataDir: root, outDir: root });
      expect(exit).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a run with no artifact and a corpus without dev_tables.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rubric-errors-'));
    try {
      const artifact = join(root, 'artifact.json');
      writeFileSync(artifact, JSON.stringify({ model: 'm', authoring: [] }));
      expect(() => main()).toThrow('no semantic-bird artifact given');
      expect(() => main({ dataDir: root, artifacts: [], outDir: root })).toThrow('no semantic-bird artifact');
      expect(() => main({ dataDir: join(root, 'absent'), artifacts: [artifact], outDir: root })).toThrow('BIRD dev split not found');
      expect(() => main({ dataDir: root, artifacts: [artifact], outDir: root })).toThrow('BIRD dev split not found');
      writeFileSync(join(root, 'dev_tables.json'), '[]');
      const unknown = join(root, 'unknown.json');
      writeFileSync(
        unknown,
        JSON.stringify({
          model: 'm',
          authoring: [
            {
              db: 'ghost',
              ok: true,
              definitions: { dimensions: [], metrics: [], segments: [] },
            },
          ],
        }),
      );
      expect(() => main({ dataDir: root, artifacts: [unknown], outDir: root })).toThrow('dev_tables.json has no entry for database ghost');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a defaulted clock, duplicate database entries and the default output directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rubric-defaults-'));
    const outFile = join(ROOT, 'eval', 'out', 'semantic-rubric.json');
    const before = existsSync(outFile) ? readFileSync(outFile, 'utf8') : undefined;
    try {
      const dataset = join(root, 'dataset');
      mkdirSync(dataset, { recursive: true });
      writeMiniBirdDataset(dataset);
      const definitions: AuthorDefinitions = {
        dimensions: [],
        metrics: [{ kind: 'simple', name: 'Item Count', table: 'items', aggregation: 'count', column: '*', grain: ['id'], additivity: 'additive' }],
        segments: [],
      };
      const artifact = join(root, 'artifact.json');
      writeFileSync(
        artifact,
        JSON.stringify({
          model: 'scripted',
          authoring: [
            { db: 'shop', ok: true, definitions },
            { db: 'shop', ok: true, definitions },
            { db: 'shop', ok: true },
          ],
        }),
      );
      const report = main({ dataDir: dataset, artifacts: [artifact] });
      expect(report.models[0]?.databases.length).toBe(1);
      expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(existsSync(outFile)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      if (before === undefined) rmSync(outFile, { force: true });
      else writeFileSync(outFile, before);
    }
  });
});
