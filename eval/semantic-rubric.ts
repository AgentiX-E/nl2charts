/**
 * The offline column-description rubric: how much of a schema an authored semantic model describes,
 * stratified by how hard each column is to describe.
 *
 * COLSQL (Wretblad et al., arXiv:2408.04691) built a taxonomy of column difficulty from human
 * annotation: self-evident, context-aided, ambiguity-prone and domain-dependent. Its repository
 * states no licence, so no file of it is read or redistributed here; the taxonomy is cited and the
 * rubric is written from scratch. The audit never asks a model anything and never runs SQL: it reads
 * a BIRD split's schema and the definitions an authoring run already produced (the `semantic-bird`
 * artifact) and reports, per tier:
 *
 * - how many columns exist, and how many carry a description in the corpus (`database_description`);
 * - how many are represented by at least one authored definition — anchored exactly the way the
 *   inline arm anchors definitions at their columns (dimension column, derived dimension columns,
 *   simple/expression metric column(s), conversion and filter predicate columns, segment predicate
 *   columns with unqualified names resolved to every table that owns the name);
 * - how many of the covered columns have at least one definition that adds a word beyond the column
 *   and table names (an elaborated definition) rather than restating the identifier.
 *
 * The four-level taxonomy has four levels and the structural proxy distinguishes three: whether a
 * name needs outside domain knowledge cannot be decided from schema metadata alone, and the slice's
 * three databases are domain databases (a card game, a football archive, a motor-racing archive), so
 * `domain-dependent` is reported as not assigned rather than guessed. The reading is descriptive: it
 * says what the authored model chose to describe, not that describing it would lift execution.
 *
 *   pnpm bench:semantic-rubric -- --artifact eval/out/semantic-bird.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dimensionExprRefs, parseDimensionExpr } from '@agentix-e/nl2charts-core/semantic';
import type { MetricDef, Predicate, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { loadDescriptions, loadTables } from './bird/data.js';
import type { ColumnNote } from './bird/data.js';
import { modelFromBirdTable, noteText } from './semantic-bird.js';
import type { AuthorDefinitions } from './semantic-author.js';
import { ROOT } from './run.js';

/** The three tiers a structural proxy can decide from schema metadata alone. */
export type ColumnTier = 'self-evident' | 'context-aided' | 'ambiguity-prone';
export const COLUMN_TIERS: readonly ColumnTier[] = ['self-evident', 'context-aided', 'ambiguity-prone'];

/** The taxonomy this rubric adapts, and the licence reason nothing of it is copied. */
export const RUBRIC_CITATION =
  'Column difficulty is stratified by a structural proxy of COLSQL\'s four-level taxonomy ' +
  '(Wretblad et al., arXiv:2408.04691: self-evident, context-aided, ambiguity-prone, domain-dependent). ' +
  'COLSQL ships no licence, so no file of it is read or redistributed; the rules are defined here.';

/** Why the fourth COLSQL tier is not assigned. */
export const OMITTED_TIER_NOTE =
  'domain-dependent is not assigned: whether a column needs knowledge outside the database cannot be ' +
  'decided from schema metadata alone, and the slice\'s databases are domain databases.';

/**
 * Short tokens that are words rather than abbreviations.
 *
 * The identifier rule treats any token of three characters or fewer as an abbreviation unless it is
 * one of these, which keeps `day`, `is`, `has` and `lap` out of the coded tier while `gk`, `mcm` and
 * `url` stay in it. Like every word list in a rubric, it is part of the rubric and versioned with it.
 */
export const PLAIN_SHORT_WORDS: ReadonlySet<string> = new Set([
  'age', 'all', 'and', 'art', 'as', 'avg', 'by', 'day', 'end', 'for', 'has', 'in', 'is', 'lap', 'max',
  'min', 'new', 'no', 'non', 'not', 'of', 'old', 'on', 'one', 'per', 'pod', 'row', 'set', 'six', 'sum',
  'the', 'to', 'top', 'two', 'up', 'use', 'was',
]);

const IDENTIFIER_SUFFIX = /(?:Id|ID|Code|Ref|Number|Uuid|UUID|URL)$/;
const IDENTIFIER_WORDS = new Set(['id', 'uuid', 'code', 'key', 'ref', 'number']);
const IDENTIFIER_SNAKE = /(?:^|_)(?:id|uuid|code|key|ref|number)(?:$|_)/i;

/** Split a column or definition name into lowercase tokens on camelCase, digits and separators. */
export function tokenizeName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Za-z])(\d)/g, '$1_$2')
    .replace(/(\d)([A-Za-z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
}

/**
 * Does this name look like a code, identifier or abbreviation?
 *
 * A capped identifier word (`cardKingdomId`, `player_api_id`, `uuid`, `code`), any digit token
 * (`q1`, `v4`), or a short token that is not a plain word (`gk`, `mcm`, `url`).
 */
export function hasIdentifierShape(name: string, tokens: readonly string[]): boolean {
  if (IDENTIFIER_SUFFIX.test(name)) return true;
  if (IDENTIFIER_WORDS.has(name.toLowerCase())) return true;
  if (IDENTIFIER_SNAKE.test(name)) return true;
  if (tokens.some((token) => /\d/.test(token))) return true;
  return tokens.some((token) => token.length <= 3 && !PLAIN_SHORT_WORDS.has(token));
}

/**
 * The structural tier of one column.
 *
 * A yes/no flag named `is X` / `has X` states its meaning directly, so the flag word is dropped
 * before counting tokens. A name that stays empty after that (the column `is`) has no readable
 * content and is ambiguity-prone. Otherwise, in order: an identifier shape is ambiguity-prone; a
 * name shared by more than one table (a homonym), a relationship endpoint, or a two-word compound
 * is context-aided; anything else is self-evident.
 */
export function classifyColumnTier(model: SemanticModel, table: string, column: string): ColumnTier {
  const tokens = tokenizeName(column);
  const rest = tokens[0] === 'is' || tokens[0] === 'has' ? tokens.slice(1) : tokens;
  if (hasIdentifierShape(column, rest.length > 0 ? rest : tokens)) return 'ambiguity-prone';
  if (rest.length === 0) return 'ambiguity-prone';
  const lower = column.toLowerCase();
  const owners = model.tables.filter((entry) => entry.columns.some((candidate) => candidate.name.toLowerCase() === lower)).length;
  if (owners > 1) return 'context-aided';
  const key = `${table}.${column}`;
  const endpoint = model.relationships.some(
    (relationship) => key === `${relationship.from}.${relationship.on.from}` || key === `${relationship.to}.${relationship.on.to}`,
  );
  if (endpoint) return 'context-aided';
  if (rest.length >= 2) return 'context-aided';
  return 'self-evident';
}

function columnKeys(model: SemanticModel): Set<string> {
  const keys = new Set<string>();
  for (const table of model.tables) {
    for (const column of table.columns) keys.add(`${table.name}.${column.name}`);
  }
  return keys;
}

/** Columns named by predicates of a metric or conversion where an unqualified name belongs to `table`. */
function metricPredicateColumns(keys: ReadonlySet<string>, table: string, predicates: readonly Predicate[]): string[] {
  const out: string[] = [];
  for (const predicate of predicates) {
    const columns = predicate.kind === 'aggregate' ? [predicate.column, predicate.against] : [predicate.column];
    for (const column of columns) {
      if (column.includes('.')) {
        if (keys.has(column)) out.push(column);
      } else if (keys.has(`${table}.${column}`)) {
        out.push(`${table}.${column}`);
      }
    }
  }
  return out;
}

/** Columns named by segment predicates, where an unqualified name resolves to every table that owns it. */
function segmentPredicateColumns(model: SemanticModel, keys: ReadonlySet<string>, predicates: readonly Predicate[]): string[] {
  const out: string[] = [];
  for (const predicate of predicates) {
    const columns = predicate.kind === 'aggregate' ? [predicate.column, predicate.against] : [predicate.column];
    for (const column of columns) {
      if (column.includes('.')) {
        if (keys.has(column)) out.push(column);
        continue;
      }
      for (const table of model.tables) {
        if (keys.has(`${table.name}.${column}`)) out.push(`${table.name}.${column}`);
      }
    }
  }
  return out;
}

/** The columns a metric reads directly; metrics over other metrics add no column of their own. */
function metricColumns(metric: MetricDef, keys: ReadonlySet<string>): string[] {
  const own = (table: string, column: string): string[] =>
    column !== '*' && keys.has(`${table}.${column}`) ? [`${table}.${column}`] : [];
  switch (metric.kind) {
    case 'simple':
      return [...own(metric.table, metric.column), ...metricPredicateColumns(keys, metric.table, metric.filter ?? [])];
    case 'expression':
      return [
        ...own(metric.table, metric.expression.from),
        ...own(metric.table, metric.expression.to),
        ...metricPredicateColumns(keys, metric.table, metric.filter ?? []),
      ];
    case 'conversion':
      return [
        ...metricPredicateColumns(keys, metric.table, metric.numerator),
        ...metricPredicateColumns(keys, metric.table, metric.denominator),
      ];
    case 'ratio':
    case 'derived':
    case 'cumulative':
    case 'offset':
    case 'share':
    case 'time_shift':
    case 'rank':
      return [];
  }
}

/**
 * The authored definitions anchored on each column, keyed `table.column`.
 *
 * Anchors mirror the inline arm: a column dimension anchors to its column, a derived dimension to
 * the columns of its expression, a simple or expression metric to its column(s) and filter
 * predicates, a conversion to its numerator and denominator predicates, a segment to its predicate
 * columns. A definition names each column at most once.
 */
export function definitionAnchors(model: SemanticModel, definitions: AuthorDefinitions): ReadonlyMap<string, readonly string[]> {
  const keys = columnKeys(model);
  const anchors = new Map<string, string[]>();
  const add = (columns: readonly string[], definition: string): void => {
    for (const column of new Set(columns)) anchors.set(column, [...(anchors.get(column) ?? []), definition]);
  };
  for (const dimension of definitions.dimensions) {
    const columns =
      'expr' in dimension
        ? dimensionExprRefs(parseDimensionExpr(dimension.expr)).map((column) => `${dimension.table}.${column}`).filter((key) => keys.has(key))
        : [`${dimension.table}.${dimension.column}`].filter((key) => keys.has(key));
    add(columns, dimension.name);
  }
  for (const metric of definitions.metrics) add(metricColumns(metric, keys), metric.name);
  for (const segment of definitions.segments) add(segmentPredicateColumns(model, keys, segment.predicates), segment.name);
  return anchors;
}

function stem(token: string): string {
  return token.length > 3 && token.endsWith('s') ? token.slice(0, -1) : token;
}

/**
 * Does the definition name add a word beyond the column and its table?
 *
 * `Card Rarity` for `cards.rarity` only repeats the column and the table name; `High Mana` or
 * `Commander Legal Cards` contribute words the identifier does not contain.
 */
export function addsInformation(definition: string, table: string, column: string): boolean {
  const known = new Set([...tokenizeName(column), ...tokenizeName(table)].map(stem));
  return tokenizeName(definition).some((token) => !known.has(stem(token)));
}

export interface RubricColumn {
  readonly table: string;
  readonly column: string;
  readonly tier: ColumnTier;
  readonly covered: boolean;
  readonly elaborated: boolean;
  readonly noted: boolean;
}

export interface TierCell {
  readonly total: number;
  readonly covered: number;
  readonly elaborated: number;
  readonly noted: number;
}

export type TierCells = Readonly<Record<ColumnTier, TierCell>>;

export interface RubricDatabaseReport {
  readonly db: string;
  readonly total: number;
  readonly covered: number;
  readonly coverageRate: number;
  readonly byTier: TierCells;
  readonly columns: readonly RubricColumn[];
}

export interface RubricModelReport {
  readonly model: string;
  readonly databases: readonly RubricDatabaseReport[];
  readonly total: number;
  readonly covered: number;
  readonly coverageRate: number;
  readonly byTier: TierCells;
}

export interface SemanticRubricReport {
  readonly generatedAt: string;
  readonly rubric: string;
  readonly omittedTier: string;
  readonly tiers: readonly ColumnTier[];
  readonly models: readonly RubricModelReport[];
}

/** Audit one database's schema against one authored set of definitions. */
export function auditDatabase(
  db: string,
  schema: SemanticModel,
  definitions: AuthorDefinitions,
  notes?: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>>,
): RubricDatabaseReport {
  const anchors = definitionAnchors(schema, definitions);
  const columns: RubricColumn[] = [];
  const cells: Record<ColumnTier, { total: number; covered: number; elaborated: number; noted: number }> = {
    'self-evident': { total: 0, covered: 0, elaborated: 0, noted: 0 },
    'context-aided': { total: 0, covered: 0, elaborated: 0, noted: 0 },
    'ambiguity-prone': { total: 0, covered: 0, elaborated: 0, noted: 0 },
  };
  for (const table of schema.tables) {
    for (const column of table.columns) {
      const key = `${table.name}.${column.name}`;
      const names = anchors.get(key) ?? [];
      const covered = names.length > 0;
      const elaborated = names.some((name) => addsInformation(name, table.name, column.name));
      const noted = noteText(notes?.get(table.name)?.get(column.name)) !== undefined;
      const tier = classifyColumnTier(schema, table.name, column.name);
      columns.push({ table: table.name, column: column.name, tier, covered, elaborated, noted });
      const cell = cells[tier];
      cell.total += 1;
      if (covered) cell.covered += 1;
      if (elaborated) cell.elaborated += 1;
      if (noted) cell.noted += 1;
    }
  }
  const covered = columns.filter((column) => column.covered).length;
  return {
    db,
    total: columns.length,
    covered,
    coverageRate: columns.length === 0 ? 0 : covered / columns.length,
    byTier: cells,
    columns,
  };
}

function addCells(target: Record<ColumnTier, { total: number; covered: number; elaborated: number; noted: number }>, source: TierCells): void {
  for (const tier of COLUMN_TIERS) {
    const cell = target[tier];
    cell.total += source[tier].total;
    cell.covered += source[tier].covered;
    cell.elaborated += source[tier].elaborated;
    cell.noted += source[tier].noted;
  }
}

/** One database's schema, its corpus notes and the artifact entry that produced its definitions. */
export interface RubricSchemaContext {
  readonly schema: SemanticModel;
  readonly notes: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>>;
}

/** The fields of a `semantic-bird` artifact this audit reads. */
export interface RubricArtifact {
  readonly model: string;
  readonly authoring: readonly {
    readonly db: string;
    readonly ok: boolean;
    readonly definitions?: AuthorDefinitions;
  }[];
}

/** Read a `semantic-bird` artifact, refusing a file that is not one. */
export function readArtifact(file: string): RubricArtifact {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<RubricArtifact>;
  if (typeof raw.model !== 'string' || !Array.isArray(raw.authoring)) throw new Error(`not a semantic-bird artifact: ${file}`);
  return { model: raw.model, authoring: raw.authoring };
}

/** Audit every database an artifact authored, skipping entries that produced no model. */
export function auditArtifact(artifact: RubricArtifact, contexts: ReadonlyMap<string, RubricSchemaContext>): RubricModelReport {
  const databases: RubricDatabaseReport[] = [];
  const seen = new Set<string>();
  for (const entry of artifact.authoring) {
    if (!entry.ok || entry.definitions === undefined || seen.has(entry.db)) continue;
    const context = contexts.get(entry.db);
    if (context === undefined) throw new Error(`no schema context for database ${entry.db}`);
    seen.add(entry.db);
    databases.push(auditDatabase(entry.db, context.schema, entry.definitions, context.notes));
  }
  const cells: Record<ColumnTier, { total: number; covered: number; elaborated: number; noted: number }> = {
    'self-evident': { total: 0, covered: 0, elaborated: 0, noted: 0 },
    'context-aided': { total: 0, covered: 0, elaborated: 0, noted: 0 },
    'ambiguity-prone': { total: 0, covered: 0, elaborated: 0, noted: 0 },
  };
  for (const database of databases) addCells(cells, database.byTier);
  const total = databases.reduce((sum, database) => sum + database.total, 0);
  const covered = databases.reduce((sum, database) => sum + database.covered, 0);
  return { model: artifact.model, databases, total, covered, coverageRate: total === 0 ? 0 : covered / total, byTier: cells };
}

export interface RubricArgs {
  readonly artifacts: readonly string[];
  readonly dataDir?: string;
  readonly outDir?: string;
}

/** Parse the command line: repeated `--artifact`, optional `--data-dir` and `--out`. */
export function parseArgs(argv: readonly string[]): RubricArgs {
  const artifacts: string[] = [];
  let dataDir: string | undefined;
  let outDir: string | undefined;
  const valueAfter = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} requires a path`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--') continue;
    if (flag === '--artifact') {
      artifacts.push(valueAfter(flag, index));
      index += 1;
    } else if (flag === '--data-dir') {
      dataDir = valueAfter(flag, index);
      index += 1;
    } else if (flag === '--out') {
      outDir = valueAfter(flag, index);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${String(flag)}`);
    }
  }
  return { artifacts, ...(dataDir === undefined ? {} : { dataDir }), ...(outDir === undefined ? {} : { outDir }) };
}

export interface SemanticRubricMainOptions {
  readonly dataDir?: string;
  readonly artifacts?: readonly string[];
  readonly outDir?: string;
  readonly now?: () => string;
}

/** Entry point: loads the cached dev split, audits the given artifacts, writes `semantic-rubric.json`. */
export function main(options: SemanticRubricMainOptions = {}): SemanticRubricReport {
  const dataDir = options.dataDir ?? join(ROOT, 'eval/.cache/bird/dev/dev_20240627');
  const artifacts = options.artifacts ?? [];
  if (artifacts.length === 0) throw new Error('no semantic-bird artifact given; pass --artifact <file>');
  const tablesFile = join(dataDir, 'dev_tables.json');
  if (!existsSync(tablesFile)) {
    throw new Error(`BIRD dev split not found at ${tablesFile}; run BIRD_SPLIT=dev node eval/bird/fetch.mjs`);
  }
  const tables = loadTables(tablesFile);
  const parsed = artifacts.map(readArtifact);
  const contexts = new Map<string, RubricSchemaContext>();
  for (const artifact of parsed) {
    for (const entry of artifact.authoring) {
      if (!entry.ok || entry.definitions === undefined || contexts.has(entry.db)) continue;
      const table = tables.get(entry.db);
      if (table === undefined) throw new Error(`dev_tables.json has no entry for database ${entry.db}`);
      const notes = loadDescriptions(join(dataDir, 'dev_databases', entry.db, 'database_description'), table.tableNames);
      contexts.set(entry.db, { schema: modelFromBirdTable(entry.db, table), notes });
    }
  }
  const report: SemanticRubricReport = {
    generatedAt: (options.now ?? (() => new Date().toISOString()))(),
    rubric: RUBRIC_CITATION,
    omittedTier: OMITTED_TIER_NOTE,
    tiers: COLUMN_TIERS,
    models: parsed.map((artifact) => auditArtifact(artifact, contexts)),
  };
  const outDir = options.outDir ?? join(ROOT, 'eval/out');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'semantic-rubric.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

/** Command-line entry: parse flags, run the audit, print one summary line per model. */
export function runCli(argv: readonly string[] = process.argv.slice(2), options: SemanticRubricMainOptions = {}): number {
  try {
    const args = parseArgs(argv);
    const report = main({
      ...options,
      ...(args.dataDir === undefined ? {} : { dataDir: args.dataDir }),
      ...(args.outDir === undefined ? {} : { outDir: args.outDir }),
      artifacts: args.artifacts,
    });
    for (const model of report.models) {
      console.log(`${model.model}: ${String(model.covered)}/${String(model.total)} columns covered (${(model.coverageRate * 100).toFixed(1)}%)`);
    }
    console.log(`wrote eval/out/semantic-rubric.json (${String(report.models.length)} model(s))`);
    return 0;
  } catch (error) {
    console.error(String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = runCli();
}
