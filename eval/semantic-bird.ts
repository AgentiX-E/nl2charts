/**
 * The semantic guide on a real, messy schema: a paired BIRD dev slice.
 *
 * Rounds 448-450 measured the semantic layer on hand-written fixtures. This instrument asks the
 * question those fixtures cannot: when the schema is BIRD's and the questions are BIRD's, does a
 * semantic model authored from the schema's own metadata lift execution accuracy over the schema
 * alone?
 *
 * The slice is deterministic and frozen by a rule, not by a hand-picked list: the three databases
 * with the most columns (messy schemas, where a curated guide has the most to add), and per
 * database twenty questions drawn by the repository's own `stratifiedSample` (difficulty mix kept,
 * selection a function of the question id). Both halves are pure functions of the corpus, so the
 * digest in the artifact is a claim a rerun can check rather than a description.
 *
 * Per database one authoring call (at most one repair when validation refuses the reply) builds a
 * `SemanticModel` from the schema and `database_description/*.csv`. The reply is the round-450
 * contract (`extractAuthoredModel`, `validateAuthoredDefinitions`): an invalid model is never used,
 * and every question of that database fails in the treatment arm with `authoring failed: <reason>`.
 *
 * Three arms answer the same questions, with the same schema block and the same model:
 *
 * - `schema` — the schema block (tables, column types, column notes, relationships) and the question.
 * - `guide` — the identical block plus `renderSemanticGuide(authoredModel)` as a separate block.
 * - `inline` — the definitions inlined at the columns they concern inside the schema block, with the
 *   guide's rules section kept verbatim. Round 452 tests whether placement, not wording, is what
 *   matters (the repository's own ADR-170 found inlining stronger than a separate block).
 *
 * Answers are executed through `eval/bird/oracle.py` and judged by `judgeOfficial` (BIRD's own
 * set comparison). Pairs are compared with `compareArms` and `mcnemarExact`; negatives (schema
 * right, guide wrong) and unjudgeable gold statements are reported beside the rate.
 *
 *   BIRD_DATA_DIR=eval/.cache/bird/dev/dev_20240627 pnpm bench:semantic-bird
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LlmMessage, LlmProvider, LlmUsage } from '@agentix-e/nl2charts-ai';
import { dimensionExprRefs, parseDimensionExpr, renderSemanticGuide } from '@agentix-e/nl2charts-core/semantic';
import type { ColumnDef, DimensionDef, RelationshipDef, ScalarType, SegmentDef, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { compareArms, judgeOfficial, mcnemarExact, summarise } from '@agentix-e/nl2charts-devkit';
import type { ArmResult, MatchReason } from '@agentix-e/nl2charts-devkit';
import { extractAuthoredModel, validateAuthoredDefinitions } from './semantic-author.js';
import type { AuthorDefinitions } from './semantic-author.js';
import { extractSql, providerFromEnv } from './semantic-bench.js';
import { loadDescriptions, loadQuestionSet, loadTables, questionDigest, stratifiedSample } from './bird/data.js';
import type { BirdQuestion, BirdTable, ColumnNote, Difficulty } from './bird/data.js';
import { createOracle } from './bird/oracle.js';
import { ROOT } from './run.js';
import { billOf } from './price.js';

/** The three arms, in reporting order. */
export type BirdArmName = 'schema' | 'guide' | 'inline';
export const SEMANTIC_BIRD_ARMS: readonly BirdArmName[] = ['schema', 'guide', 'inline'];

/** How many of the widest databases the slice reads. */
export const SLICE_DATABASES = 3;
/** How many questions per database the slice keeps. */
export const SLICE_PER_DATABASE = 20;
/** Authoring attempts per database: the first reply and at most one repair. */
export const MAX_AUTHOR_ATTEMPTS = 2;
/** Corpus name as the artifact records it. */
export const SEMANTIC_BIRD_CORPUS = 'bird-dev';

/**
 * The sentence the round's criterion was registered as, carried in every artifact.
 *
 * A positive reading has to be a difference the test can see: inline minus schema above zero
 * with exact McNemar p below 0.05 on the judgeable questions of the frozen slice. Anything
 * else is a negative-or-indistinguishable reading, and the pre-registration says what that
 * means: the placement axis is closed and the slice is not expanded to the full dev split.
 */
export const SEMANTIC_BIRD_CRITERION =
  'Paired per question on the frozen BIRD dev slice (the three widest databases, twenty stratified questions each), ' +
  'same model, same schema block and same authored semantic model; arms differ only in how the model is presented: ' +
  'schema alone (baseline), a separate guide block appended after the schema, or the definitions inlined at the ' +
  'columns they concern with the guide rules kept verbatim. If inline EX - schema EX > 0 and exact McNemar p < 0.05 ' +
  'on the judgeable questions, the inline placement is supported; otherwise the placement axis is closed and the ' +
  'harness is not expanded to the full split.';

export type SemanticBirdVerdict = 'lift-supported' | 'not-supported' | 'not-measured';

const SQLITE_INSTRUCTION = 'You answer a question about a SQLite database by writing one read-only SQLite query.';
const GUIDE_LEAD = 'Use this semantic model when choosing tables, joins and measures:';
const INLINE_LEAD =
  'Use this semantic model when choosing tables, joins and measures: definitions appear inline after the columns ' +
  'they describe, after "| semantic:".';
const ANSWER_LEAD = 'Reply with the SQL query only.';

export const BIRD_AUTHOR_INSTRUCTION =
  'You author a semantic model for a SQLite database from its schema. The definitions become a curated guide for ' +
  'another model that answers questions about the data, so they must be complete and exact.';

/**
 * The reply contract, the same shape round 450 registered, restated for a real database.
 *
 * The ten metric kinds are listed for the same reason the authoring benchmark lists them: a metric
 * has to be one of the shapes the compiler and the guide understand, and a reply that invents a
 * field is `BAD_SHAPE` rather than a definition nobody can compile.
 */
export const BIRD_AUTHOR_RULES: readonly string[] = [
  'Reply with one JSON object only, with definitions and nothing else:',
  '{"dimensions":[{"name":"...","table":"...","column":"...","kind":"categorical"}],"metrics":[{"kind":"simple","name":"...","table":"...","aggregation":"sum","column":"...","grain":["<key column>"],"additivity":"additive"}],"segments":[{"name":"...","predicates":[{"column":"<table>.<column>","op":"=","value":"..."}]}]}',
  'Metric kinds and their required fields:',
  '- simple: table, aggregation (sum|count|count_distinct|min|max|avg|median), column, grain (array of key columns), additivity (additive|semi_additive|non_additive), optional filter, optional timeDimension (required for semi_additive).',
  '- expression: table, aggregation, expression {"kind":"date_diff","unit":"hour|day|month|year","from":"<column>","to":"<column>"}, grain, additivity, optional filter.',
  '- ratio: numerator, denominator (metric names).',
  '- derived: expr arithmetic over metric names such as "revenue - tax".',
  '- cumulative: input, orderBy (dimension), frame ("unbounded", or "trailing" with a positive integer window).',
  '- offset: input, orderBy, offset (a non-zero integer; negative reads earlier periods).',
  '- share: input.',
  '- time_shift: input, dimension, amount (positive integer), unit (day|week|month|quarter|year).',
  '- rank: input, partitionBy (dimension array), direction (asc|desc), optional fn (rank|dense_rank|row_number).',
  '- conversion: table, numerator (predicate array), denominator (predicate array), grain.',
  'A predicate is {"column":"<column or table.column>","op":"= | != | > | >= | < | <= | in | is null | is not null","value":...}; omit value for is null and is not null, and use an array for in.',
  'A dimension is {"name":"...","table":"...","column":"...","kind":"categorical"} or {"name":"...","table":"...","column":"...","kind":"time","grain":"day|week|month|quarter|year"}; kind "time" requires a grain.',
  'A derived dimension is {"name":"...","table":"...","kind":"categorical","expr":"case when ... then ... else ... end"}.',
  'Use a grain that names the key columns that make one row of the metric table unique; use aggregation count with column "*" for a row count.',
  'Keep the model compact: at most 12 dimensions and at most 12 metrics. Every name must reference a table and column that exist in the schema above.',
  'Never reference a table or column that is not in the schema above.',
];

/** The schema model and the column notes of one database. */
export interface BirdDatabaseContext {
  readonly db: string;
  /** Tables, columns and relationships only: the schema the author reads and both arms see. */
  readonly model: SemanticModel;
  readonly notes: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>>;
}

export interface BirdTokens {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
}

const NO_TOKENS: BirdTokens = { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 };

function tokensOf(usage: LlmUsage | undefined): BirdTokens {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    cachedPromptTokens: usage?.cachedPromptTokens ?? 0,
  };
}

function addTokens(left: BirdTokens, right: BirdTokens): BirdTokens {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    cachedPromptTokens: left.cachedPromptTokens + right.cachedPromptTokens,
  };
}

/** The semantic type of a SQLite declared type. */
export function scalarTypeOf(declared: string): ScalarType {
  const upper = declared.toUpperCase();
  if (upper.includes('INT') || upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB') || upper.includes('DEC') || upper.includes('NUM')) {
    return 'number';
  }
  if (upper.includes('DATE') || upper.includes('TIME')) return 'date';
  if (upper.includes('BOOL')) return 'boolean';
  return 'string';
}

/** The columns of one database as a semantic model, relationships included. */
export function modelFromBirdTable(dbId: string, table: BirdTable): SemanticModel {
  const tables = table.tableNames.map((name, tableIndex) => {
    const columns: ColumnDef[] = [];
    table.columnNames.forEach((entry, columnIndex) => {
      const [owner, columnName] = entry;
      if (owner !== tableIndex || columnName === '*') return;
      columns.push({ name: columnName, type: scalarTypeOf(table.columnTypes[columnIndex] ?? 'text') });
    });
    return { name, columns };
  });
  const relationships: RelationshipDef[] = [];
  for (const [fromIndex, toIndex] of table.foreignKeys) {
    const from = table.columnNames[fromIndex];
    const to = table.columnNames[toIndex];
    if (from === undefined || to === undefined) continue;
    const fromTable = table.tableNames[from[0]];
    const toTable = table.tableNames[to[0]];
    if (fromTable === undefined || toTable === undefined || from[1] === '*' || to[1] === '*') continue;
    relationships.push({ from: fromTable, to: toTable, on: { from: from[1], to: to[1] }, cardinality: 'many_to_one' });
  }
  return { name: dbId, tables, relationships, dimensions: [], metrics: [], segments: [] };
}

/** The description and values of one column note on a single line. */
export function noteText(note: ColumnNote | undefined): string | undefined {
  if (note === undefined) return undefined;
  const parts = [note.description, note.values].filter((part): part is string => part !== undefined && part.length > 0);
  return parts.length === 0 ? undefined : parts.join('; ');
}

/** The schema block: tables with typed, annotated columns, then relationships. */
function relationshipLines(model: SemanticModel): string[] {
  const lines = ['Relationships:'];
  if (model.relationships.length === 0) lines.push('- none');
  for (const relationship of model.relationships) {
    lines.push(`- ${relationship.from}.${relationship.on.from} -> ${relationship.to}.${relationship.on.to} (${relationship.cardinality})`);
  }
  return lines;
}

export function birdSchemaText(model: SemanticModel, notes?: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>>): string {
  const lines = ['Tables (SQLite):'];
  for (const table of model.tables) {
    const columns = table.columns.map((column) => {
      const note = noteText(notes?.get(table.name)?.get(column.name));
      return `${column.name} ${column.type}${note === undefined ? '' : ` -- ${note}`}`;
    });
    lines.push(`- ${table.name}(${columns.join(', ')})`);
  }
  lines.push(...relationshipLines(model));
  return lines.join('\n');
}

const EMPTY_SEMANTIC_MODEL: SemanticModel = {
  name: 'inline',
  tables: [],
  relationships: [],
  dimensions: [],
  metrics: [],
  segments: [],
};

/**
 * The guide renderer's line for one dimension, metric or segment, without the leading bullet.
 *
 * Rendering one definition at a time through `renderSemanticGuide` keeps the inline wording
 * byte-identical to the guide block: the placement experiment changes where a definition is
 * shown, never how it is worded. A dimension or metric always renders one line; a segment
 * whose predicates are empty is hidden by the guide renderer and yields `undefined`.
 */
function definitionLine(
  section: 'Dimensions' | 'Metrics' | 'Segments',
  build: (base: SemanticModel) => SemanticModel,
): string | undefined {
  const lines = renderSemanticGuide(build(EMPTY_SEMANTIC_MODEL)).split('\n');
  const line = lines[lines.indexOf(`${section}:`) + 1] as string;
  if (!line.startsWith('- ') || line === '- none') return undefined;
  return line.slice(2);
}

/**
 * The schema block with the authored definitions inlined at the columns they concern.
 *
 * Each definition is anchored to every schema column it reads: a column dimension to its column,
 * a derived dimension to the columns of its expression, a simple or expression metric to its
 * column(s), a conversion metric to the columns of its predicates, a segment to its predicate
 * columns. Metrics defined from other metrics inherit their inputs' anchors transitively (a
 * cycle is cut by a visited set). Definitions that read no column — `count(*)`, an expression
 * over literals, a metric on an unknown table — fall back to their table's entry; anything left
 * with no anchor at all is listed under `Other semantic definitions` rather than dropped.
 */
export function inlineSchemaText(
  model: SemanticModel,
  definitions: AuthorDefinitions,
  notes?: ReadonlyMap<string, ReadonlyMap<string, ColumnNote>>,
): string {
  const tableNames = new Set(model.tables.map((table) => table.name));
  const columnKeys = new Set<string>();
  for (const table of model.tables) {
    for (const column of table.columns) columnKeys.add(`${table.name}.${column.name}`);
  }
  const columnTexts = new Map<string, string[]>();
  const tableTexts = new Map<string, string[]>();
  const unplaced: string[] = [];

  const columnAnchor = (table: string, column: string): string => {
    const key = `${table}.${column}`;
    if (columnKeys.has(key)) return `column:${key}`;
    return tableNames.has(table) ? `table:${table}` : 'none';
  };

  const coalesce = (anchors: readonly string[], table: string): readonly string[] => {
    const valid = anchors.filter((anchor) => anchor !== 'none');
    if (valid.length > 0) return valid;
    return tableNames.has(table) ? [`table:${table}`] : [];
  };

  const place = (anchors: readonly string[], text: string): void => {
    let placed = false;
    for (const anchor of new Set(anchors)) {
      if (anchor.startsWith('column:')) {
        const key = anchor.slice('column:'.length);
        columnTexts.set(key, [...(columnTexts.get(key) ?? []), text]);
        placed = true;
      } else if (anchor.startsWith('table:')) {
        const key = anchor.slice('table:'.length);
        tableTexts.set(key, [...(tableTexts.get(key) ?? []), text]);
        placed = true;
      }
    }
    if (!placed) unplaced.push(text);
  };

  const qualifiedAnchor = (qualified: string): string => (columnKeys.has(qualified) ? `column:${qualified}` : 'none');
  const metricByName = new Map(definitions.metrics.map((metric) => [metric.name, metric]));
  const metricAnchors = (name: string, seen: ReadonlySet<string>): readonly string[] => {
    if (seen.has(name)) return [];
    const metric = metricByName.get(name);
    if (metric === undefined) return [];
    const next = new Set(seen);
    next.add(name);
    switch (metric.kind) {
      case 'simple':
        return [columnAnchor(metric.table, metric.column)];
      case 'expression':
        return coalesce(
          [columnAnchor(metric.table, metric.expression.from), columnAnchor(metric.table, metric.expression.to)],
          metric.table,
        );
      case 'conversion':
        return coalesce(
          metric.numerator
            .concat(metric.denominator)
            .map((predicate) => predicate.column.includes('.') ? qualifiedAnchor(predicate.column) : columnAnchor(metric.table, predicate.column)),
          metric.table,
        );
      case 'ratio':
        return [...metricAnchors(metric.numerator, next), ...metricAnchors(metric.denominator, next)];
      case 'derived': {
        // A derived metric is arithmetic over metric names, and a name may contain spaces, so
        // candidates are the operator-free pieces rather than identifier tokens.
        const names = metric.expr
          .split(/[^A-Za-z0-9_ ]+/)
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        return names.filter((entry) => metricByName.has(entry)).flatMap((entry) => [...metricAnchors(entry, next)]);
      }
      case 'cumulative':
      case 'offset':
      case 'share':
      case 'time_shift':
      case 'rank':
        return metricAnchors(metric.input, next);
    }
  };


  const dimensionAnchors = (dimension: DimensionDef): readonly string[] => {
    if ('expr' in dimension) {
      const refs = dimensionExprRefs(parseDimensionExpr(dimension.expr));
      return coalesce(
        refs.map((column) => columnAnchor(dimension.table, column)),
        dimension.table,
      );
    }
    return [columnAnchor(dimension.table, dimension.column)];
  };

  const segmentAnchors = (segment: SegmentDef): readonly string[] => {
    const anchors: string[] = [];
    for (const predicate of segment.predicates) {
      const columns = predicate.kind === 'aggregate' ? [predicate.column, predicate.against] : [predicate.column];
      for (const column of columns) {
        if (column.includes('.')) {
          if (columnKeys.has(column)) anchors.push(`column:${column}`);
        } else {
          for (const table of model.tables) {
            if (columnKeys.has(`${table.name}.${column}`)) anchors.push(`column:${table.name}.${column}`);
          }
        }
      }
    }
    return anchors;
  };

  for (const dimension of definitions.dimensions) {
    const line = definitionLine('Dimensions', (base) => ({ ...base, dimensions: [dimension] })) as string;
    place(dimensionAnchors(dimension), `dimension: ${line}`);
  }
  for (const metric of definitions.metrics) {
    const line = definitionLine('Metrics', (base) => ({ ...base, metrics: [metric] })) as string;
    place(metricAnchors(metric.name, new Set()), `metric: ${line}`);
  }
  for (const segment of definitions.segments) {
    const line = definitionLine('Segments', (base) => ({ ...base, segments: [segment] }));
    if (line !== undefined) place(segmentAnchors(segment), `segment: ${line}`);
  }

  const lines = ['Tables (SQLite, with inline semantic definitions):'];
  for (const table of model.tables) {
    const columns = table.columns.map((column) => {
      const note = noteText(notes?.get(table.name)?.get(column.name));
      const inline = columnTexts.get(`${table.name}.${column.name}`) ?? [];
      const suffix = inline.length === 0 ? '' : ` | semantic: ${inline.join(' || ')}`;
      return `${column.name} ${column.type}${note === undefined ? '' : ` -- ${note}`}${suffix}`;
    });
    const tableInline = tableTexts.get(table.name) ?? [];
    const suffix = tableInline.length === 0 ? '' : ` | semantic: ${tableInline.join(' || ')}`;
    lines.push(`- ${table.name}(${columns.join(', ')})${suffix}`);
  }
  lines.push(...relationshipLines(model));
  if (unplaced.length > 0) {
    lines.push('Other semantic definitions:');
    for (const text of unplaced) lines.push(`- ${text}`);
  }
  return lines.join('\n');
}

/** The question with BIRD's evidence line, when the corpus carries one. */
export function birdQuestionText(question: BirdQuestion): string {
  const lines = [`Question: ${question.question}`];
  const evidence = question.evidence.trim();
  if (evidence.length > 0) lines.push(`Evidence: ${evidence}`);
  return lines.join('\n');
}

function authorContent(context: BirdDatabaseContext): string {
  const schema = birdSchemaText(context.model, context.notes);
  const brief =
    `Author a semantic model for the SQLite database "${context.db}". Name the dimensions a business question ` +
    'would group or filter by and the metrics it would measure, using the column descriptions as the source of meaning.';
  return [BIRD_AUTHOR_INSTRUCTION, schema, brief, BIRD_AUTHOR_RULES.join('\n')].join('\n\n');
}

export function birdAuthorPrompt(context: BirdDatabaseContext): LlmMessage[] {
  return [{ role: 'user', content: authorContent(context) }];
}

/** The author prompt with the rejected reply and the reasons it was rejected. */
export function birdRepairPrompt(context: BirdDatabaseContext, rejected: string, problems: readonly string[]): LlmMessage[] {
  const content = [
    authorContent(context),
    `Your previous reply was rejected:\n${rejected}`,
    `Problems:\n${problems.map((problem) => `- ${problem}`).join('\n')}`,
    'Reply with one corrected JSON object only.',
  ].join('\n\n');
  return [{ role: 'user', content }];
}

function schemaPromptMessages(question: BirdQuestion, context: BirdDatabaseContext, blocks: readonly string[]): LlmMessage[] {
  const content = [
    SQLITE_INSTRUCTION,
    birdSchemaText(context.model, context.notes),
    ...blocks,
    birdQuestionText(question),
    ANSWER_LEAD,
  ].join('\n\n');
  return [{ role: 'user', content }];
}

export function birdSchemaPrompt(question: BirdQuestion, context: BirdDatabaseContext): LlmMessage[] {
  return schemaPromptMessages(question, context, []);
}

/**
 * The schema prompt with one extra block inserted after the schema and before the question.
 * A blank block returns the baseline prompt byte-for-byte, so a question whose evidence yields
 * no predicates is asked exactly the baseline question.
 */
export function birdPredicatePrompt(question: BirdQuestion, context: BirdDatabaseContext, block: string): LlmMessage[] {
  const trimmed = block.trim();
  return trimmed.length === 0 ? birdSchemaPrompt(question, context) : schemaPromptMessages(question, context, [trimmed]);
}

/**
 * The schema prompt with one extra block inserted after the schema and before the question.
 * A blank block returns the baseline prompt byte-for-byte, the same contract as the predicate
 * block, so a database whose grain yields nothing is asked the baseline question.
 */
export function birdGrainPrompt(question: BirdQuestion, context: BirdDatabaseContext, block: string): LlmMessage[] {
  const trimmed = block.trim();
  return trimmed.length === 0 ? birdSchemaPrompt(question, context) : schemaPromptMessages(question, context, [trimmed]);
}

export function birdGuidePrompt(question: BirdQuestion, context: BirdDatabaseContext, guide: string): LlmMessage[] {
  const content = [
    SQLITE_INSTRUCTION,
    birdSchemaText(context.model, context.notes),
    GUIDE_LEAD,
    guide,
    birdQuestionText(question),
    ANSWER_LEAD,
  ].join('\n\n');
  return [{ role: 'user', content }];
}

/** The rules section a rendered guide ends with, kept verbatim by the inline arm. */
export function guideRulesText(guide: string): string {
  const marker = '\nRules:\n';
  const at = guide.indexOf(marker);
  return at === -1 ? '' : guide.slice(at + 1);
}

/** The inline arm's prompt: the annotated schema block and the guide's rules, no separate block. */
export function birdInlinePrompt(question: BirdQuestion, inlineSchema: string, rules: string): LlmMessage[] {
  const content = [SQLITE_INSTRUCTION, INLINE_LEAD, inlineSchema, rules, birdQuestionText(question), ANSWER_LEAD].join('\n\n');
  return [{ role: 'user', content }];
}

/** How many non-`*` columns a manifest entry declares. */
export function columnCount(table: BirdTable): number {
  return table.columnNames.filter(([, name]) => name !== '*').length;
}

/** The databases with the most columns, ties broken by name. */
export function widestDatabases(tables: ReadonlyMap<string, BirdTable>, count = SLICE_DATABASES): readonly string[] {
  return [...tables.values()]
    .map((table) => ({ db: table.db_id, columns: columnCount(table) }))
    .sort((left, right) => right.columns - left.columns || Number(left.db > right.db) - Number(left.db < right.db))
    .slice(0, count)
    .map((entry) => entry.db);
}

/** The frozen slice: twenty stratified questions from each of the widest databases. */
export function selectSlice(
  questions: readonly BirdQuestion[],
  tables: ReadonlyMap<string, BirdTable>,
  options: { readonly databases?: number; readonly perDatabase?: number } = {},
): readonly BirdQuestion[] {
  const perDatabase = options.perDatabase ?? SLICE_PER_DATABASE;
  const selected = widestDatabases(tables, options.databases ?? SLICE_DATABASES);
  const out: BirdQuestion[] = [];
  for (const db of selected) {
    const pool = questions.filter((question) => question.db_id === db);
    out.push(...stratifiedSample(pool, perDatabase));
  }
  return out.sort((left, right) => left.question_id - right.question_id);
}

/** The databases a slice touches, sorted. */
export function sliceDatabases(questions: readonly BirdQuestion[]): readonly string[] {
  return [...new Set(questions.map((question) => question.db_id))].sort();
}

/** A digest of the slice's identity: which questions, from which databases, at which difficulty. */
export function sliceDigest(questions: readonly BirdQuestion[]): string {
  const rows = questions
    .map((question) => `${String(question.question_id)}:${question.db_id}:${question.difficulty}`)
    .sort();
  return createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16);
}

/** What executing one statement returned; `rows` is ordered tuples. */
export interface BirdExecution {
  readonly ok: boolean;
  readonly rows?: readonly (readonly unknown[])[];
  readonly error?: string;
}

export interface BirdAuthoringEntry {
  readonly db: string;
  readonly ok: boolean;
  readonly attempts: number;
  readonly violations: readonly string[];
  readonly detail?: string;
  readonly definitions?: AuthorDefinitions;
  readonly guide?: string;
  /** The schema block with the definitions inlined at their columns (the inline arm). */
  readonly inlineSchema?: string;
  readonly tokens: BirdTokens;
}

export type BirdVerdict = MatchReason | 'no-sql' | 'sql-error' | 'authoring-failed';

export interface BirdCaseResult {
  readonly id: string;
  readonly questionId: number;
  readonly db: string;
  readonly difficulty: Difficulty;
  readonly arm: BirdArmName;
  readonly passed: boolean;
  readonly reason: BirdVerdict;
  readonly sql: string;
  readonly error?: string;
  readonly tokens: BirdTokens;
}

export interface BirdSplitCell {
  readonly total: number;
  readonly passed: number;
}

export interface BirdArmReport {
  readonly arm: BirdArmName;
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly tokens: BirdTokens;
  readonly byDatabase: Readonly<Record<string, BirdSplitCell>>;
  readonly byDifficulty: Readonly<Record<string, BirdSplitCell>>;
  readonly cases: readonly BirdCaseResult[];
}

export interface BirdComparison {
  readonly first: BirdArmName;
  readonly second: BirdArmName;
  readonly onlyFirst: number;
  readonly onlySecond: number;
  readonly both: number;
  readonly neither: number;
  readonly delta: number;
  readonly p: number;
}

export interface BirdNegative {
  readonly questionId: number;
  readonly db: string;
  readonly arm: BirdArmName;
  readonly reason: BirdVerdict;
  readonly detail: string;
}

export interface BirdSliceSummary {
  readonly databases: readonly string[];
  readonly questionIds: readonly number[];
  readonly digest: string;
}

export interface SemanticBirdReport {
  readonly generatedAt: string;
  readonly corpus: string;
  readonly criterion: string;
  /** The registered primary arm's verdict: inline when it ran, otherwise guide. */
  readonly verdict: SemanticBirdVerdict;
  /** One verdict per treatment arm against the schema baseline (absent arms are omitted). */
  readonly verdicts: Readonly<Partial<Record<BirdArmName, SemanticBirdVerdict>>>;
  readonly corpusDigest?: string;
  readonly model: string;
  readonly provider: string;
  readonly repair: boolean;
  readonly slice: BirdSliceSummary;
  readonly unjudgeable: readonly number[];
  readonly authoring: readonly BirdAuthoringEntry[];
  readonly arms: readonly BirdArmReport[];
  readonly comparisons: readonly BirdComparison[];
  readonly negatives: readonly BirdNegative[];
  readonly tokens: BirdTokens;
  readonly costYuan?: number;
}

export interface SemanticBirdOptions {
  readonly provider: LlmProvider;
  readonly contexts: readonly BirdDatabaseContext[];
  readonly questions: readonly BirdQuestion[];
  readonly execute: (db: string, sql: string) => Promise<BirdExecution>;
  readonly arms?: readonly BirdArmName[];
  readonly repair?: boolean;
  readonly concurrency?: number;
  readonly corpusDigest?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

/**
 * Run `worker` over `items` with at most `limit` in flight, results in input order.
 *
 * The loop is two counters rather than a queue of promise chains because the index is the only
 * shared state: a worker takes the next item by incrementing it before any await, so no item is
 * handed out twice without a lock.
 */
export async function mapPool<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const width = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: width }, run));
  return results;
}

interface AuthorState {
  readonly db: string;
  readonly tokens: BirdTokens;
  readonly entry: BirdAuthoringEntry;
}

async function authorDatabase(
  context: BirdDatabaseContext,
  provider: LlmProvider,
  repair: boolean,
  log: ((line: string) => void) | undefined,
): Promise<AuthorState> {
  let tokens = NO_TOKENS;
  let messages = birdAuthorPrompt(context);
  let attempts = 0;
  let violations: readonly string[] = [];
  let detail: string | undefined;
  for (;;) {
    attempts += 1;
    const response = await provider.complete({ messages, purpose: 'generate' });
    tokens = addTokens(tokens, tokensOf(response.usage));
    const reply = extractAuthoredModel(response.text);
    if (reply.kind === 'model') {
      const found = validateAuthoredDefinitions(context.model, reply.definitions, {});
      if (found.length === 0) {
        const guide = renderSemanticGuide({
          ...context.model,
          dimensions: reply.definitions.dimensions,
          metrics: reply.definitions.metrics,
          segments: reply.definitions.segments,
        });
        const inlineSchema = inlineSchemaText(context.model, reply.definitions, context.notes);
        log?.(`author ${context.db}: ok (${String(reply.definitions.dimensions.length)} dimensions, ${String(reply.definitions.metrics.length)} metrics, attempt ${String(attempts)})`);
        return {
          db: context.db,
          tokens,
          entry: {
            db: context.db,
            ok: true,
            attempts,
            violations: [],
            definitions: reply.definitions,
            guide,
            inlineSchema,
            tokens,
          },
        };
      }
      violations = found;
      detail = found.join('; ');
      log?.(`author ${context.db}: ${String(found.length)} violation(s): ${detail}`);
    } else if (reply.kind === 'error') {
      violations = [];
      detail = `${reply.code}: ${reply.detail}`;
      log?.(`author ${context.db}: ${detail}`);
    } else {
      // A refusal or a clarification is a reply, not a malformed one: repairing it would be
      // asking the model to change its answer to a question it declined.
      const refusalDetail = `${reply.kind}: ${reply.reason}`;
      log?.(`author ${context.db}: ${refusalDetail}`);
      return {
        db: context.db,
        tokens,
        entry: { db: context.db, ok: false, attempts, violations: [], detail: refusalDetail, tokens },
      };
    }
    if (!repair || attempts >= MAX_AUTHOR_ATTEMPTS) {
      return {
        db: context.db,
        tokens,
        entry: { db: context.db, ok: false, attempts, violations, detail: detail as string, tokens },
      };
    }
    messages = birdRepairPrompt(context, response.text, violations.length > 0 ? violations : [detail as string]);
  }
}

function baseCase(
  arm: BirdArmName,
  question: BirdQuestion,
  passed: boolean,
  reason: BirdVerdict,
  sql: string,
  tokens: BirdTokens,
  error?: string,
): BirdCaseResult {
  return {
    id: String(question.question_id),
    questionId: question.question_id,
    db: question.db_id,
    difficulty: question.difficulty,
    arm,
    passed,
    reason,
    sql,
    ...(error === undefined ? {} : { error }),
    tokens,
  };
}

function splitCell(cases: readonly BirdCaseResult[], key: (entry: BirdCaseResult) => string): Record<string, BirdSplitCell> {
  const out: Record<string, BirdSplitCell> = {};
  for (const entry of cases) {
    const name = key(entry);
    const bucket = out[name] ?? { total: 0, passed: 0 };
    out[name] = { total: bucket.total + 1, passed: bucket.passed + (entry.passed ? 1 : 0) };
  }
  return out;
}

export async function runSemanticBird(options: SemanticBirdOptions): Promise<SemanticBirdReport> {
  const arms = options.arms ?? SEMANTIC_BIRD_ARMS;
  const repair = options.repair ?? true;
  const log = options.log;
  const contexts = new Map(options.contexts.map((context) => [context.db, context]));

  const gold = new Map<number, readonly (readonly unknown[])[]>();
  const unjudgeable: number[] = [];
  for (const question of options.questions) {
    const executed = await options.execute(question.db_id, question.SQL);
    if (executed.ok) gold.set(question.question_id, executed.rows ?? []);
    else unjudgeable.push(question.question_id);
  }
  const scored = options.questions.filter((question) => gold.has(question.question_id));
  for (const question of scored) {
    if (!contexts.has(question.db_id)) throw new Error(`no schema context for database ${question.db_id}`);
  }

  const authoring = new Map<string, BirdAuthoringEntry>();
  let tokens = NO_TOKENS;
  if (arms.includes('guide') || arms.includes('inline')) {
    for (const db of sliceDatabases(scored)) {
      const state = await authorDatabase(contexts.get(db) as BirdDatabaseContext, options.provider, repair, log);
      authoring.set(db, state.entry);
      tokens = addTokens(tokens, state.tokens);
    }
  }

  const plan: Array<{ readonly arm: BirdArmName; readonly question: BirdQuestion }> = [];
  for (const arm of arms) {
    for (const question of scored) plan.push({ arm, question });
  }
  const executed = await mapPool(plan, options.concurrency ?? 4, async ({ arm, question }) => {
    const context = contexts.get(question.db_id) as BirdDatabaseContext;
    let messages: readonly LlmMessage[];
    if (arm === 'schema') {
      messages = birdSchemaPrompt(question, context);
    } else {
      // Every scored database has an authoring entry: the authoring loop above runs over exactly
      // `sliceDatabases(scored)`, so the cast states a guarantee the loop established.
      const entry = authoring.get(question.db_id) as BirdAuthoringEntry;
      if (entry.guide === undefined || entry.inlineSchema === undefined) {
        return baseCase(arm, question, false, 'authoring-failed', '', NO_TOKENS, `authoring failed: ${entry.detail as string}`);
      }
      messages =
        arm === 'guide'
          ? birdGuidePrompt(question, context, entry.guide)
          : birdInlinePrompt(question, entry.inlineSchema, guideRulesText(entry.guide));
    }
    const response = await options.provider.complete({ messages, purpose: 'generate' });
    const caseTokens = tokensOf(response.usage);
    const sql = extractSql(response.text);
    if (sql.length === 0) return baseCase(arm, question, false, 'no-sql', '', caseTokens, 'no SQL statement in reply');
    const result = await options.execute(question.db_id, sql);
    if (!result.ok) return baseCase(arm, question, false, 'sql-error', sql, caseTokens, result.error ?? 'execution failed');
    const verdict = judgeOfficial(gold.get(question.question_id) as readonly (readonly unknown[])[], result.rows ?? []);
    return baseCase(
      arm,
      question,
      verdict === 'match',
      verdict,
      sql,
      caseTokens,
      verdict === 'match' ? undefined : `result mismatch: ${verdict}`,
    );
  });

  const reports: BirdArmReport[] = [];
  const results = new Map<BirdArmName, ArmResult>();
  for (const arm of arms) {
    const cases = executed.filter((entry) => entry.arm === arm);
    const summary = summarise(arm, cases.map((entry) => ({ id: entry.id, passed: entry.passed })));
    results.set(arm, summary);
    let armTokens = NO_TOKENS;
    for (const entry of cases) armTokens = addTokens(armTokens, entry.tokens);
    tokens = addTokens(tokens, armTokens);
    reports.push({
      arm,
      total: summary.total,
      passed: summary.passed,
      accuracy: summary.accuracy,
      tokens: armTokens,
      byDatabase: splitCell(cases, (entry) => entry.db),
      byDifficulty: splitCell(cases, (entry) => entry.difficulty),
      cases,
    });
    log?.(`arm ${arm}: ${String(summary.passed)}/${String(summary.total)} (${(summary.accuracy * 100).toFixed(1)}%)`);
  }

  const comparisons: BirdComparison[] = [];
  for (let first = 0; first < reports.length; first += 1) {
    for (let second = first + 1; second < reports.length; second += 1) {
      const firstArm = reports[first] as BirdArmReport;
      const secondArm = reports[second] as BirdArmReport;
      const comparison = compareArms(results.get(firstArm.arm) as ArmResult, results.get(secondArm.arm) as ArmResult);
      comparisons.push({
        first: firstArm.arm,
        second: secondArm.arm,
        onlyFirst: comparison.onlyFirst,
        onlySecond: comparison.onlySecond,
        both: comparison.both,
        neither: comparison.neither,
        delta: comparison.delta,
        p: mcnemarExact(comparison.onlyFirst, comparison.onlySecond),
      });
    }
  }

  const negatives: BirdNegative[] = [];
  const schemaReport = reports.find((report) => report.arm === 'schema');
  if (schemaReport !== undefined) {
    for (const report of reports) {
      if (report.arm === 'schema') continue;
      for (const entry of report.cases) {
        const baseline = schemaReport.cases.find((candidate) => candidate.id === entry.id);
        if (baseline?.passed === true && !entry.passed) {
          negatives.push({
            questionId: entry.questionId,
            db: entry.db,
            arm: report.arm,
            reason: entry.reason,
            detail: entry.error as string,
          });
        }
      }
    }
  }

  const verdicts: Partial<Record<BirdArmName, SemanticBirdVerdict>> = {};
  for (const arm of arms) {
    if (arm === 'schema') continue;
    const pair = comparisons.find((entry) => entry.first === 'schema' && entry.second === arm);
    verdicts[arm] = pair === undefined ? 'not-measured' : pair.delta > 0 && pair.p < 0.05 ? 'lift-supported' : 'not-supported';
  }
  // Round 452 registers the inline placement as the primary arm; a run that did not include it
  // keeps the guide verdict so the round-451 comparison can still be read.
  const primary: BirdArmName = arms.includes('inline') ? 'inline' : 'guide';
  const verdict: SemanticBirdVerdict = verdicts[primary] ?? 'not-measured';
  const cost = billOf(options.provider.model, tokens);
  return {
    generatedAt: (options.now ?? (() => new Date().toISOString()))(),
    corpus: SEMANTIC_BIRD_CORPUS,
    criterion: SEMANTIC_BIRD_CRITERION,
    verdict,
    verdicts,
    ...(options.corpusDigest === undefined ? {} : { corpusDigest: options.corpusDigest }),
    model: options.provider.model,
    provider: options.provider.id,
    repair,
    slice: {
      databases: sliceDatabases(scored),
      questionIds: scored.map((question) => question.question_id),
      digest: sliceDigest(options.questions),
    },
    unjudgeable,
    authoring: [...authoring.values()],
    arms: reports,
    comparisons,
    negatives,
    tokens,
    ...(cost === undefined ? {} : { costYuan: cost }),
  };
}

export interface SemanticBirdMainOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly provider?: LlmProvider;
  readonly dataDir?: string;
  readonly outDir?: string;
  readonly oracleScript?: string;
  readonly arms?: readonly BirdArmName[];
  readonly repair?: boolean;
  readonly concurrency?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => string;
}

export function contextsFor(
  databases: readonly string[],
  tables: ReadonlyMap<string, BirdTable>,
  databasesRoot: string,
): BirdDatabaseContext[] {
  return databases.map((db) => {
    const table = tables.get(db);
    if (table === undefined) throw new Error(`dev_tables.json has no entry for database ${db}`);
    const notes = loadDescriptions(join(databasesRoot, db, 'database_description'), table.tableNames);
    return { db, model: modelFromBirdTable(db, table), notes };
  });
}

/** Entry point: loads the cached dev split, runs the slice, writes `eval/out/semantic-bird.json`. */
export async function main(options: SemanticBirdMainOptions = {}): Promise<SemanticBirdReport> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? env.BIRD_DATA_DIR ?? join(ROOT, 'eval/.cache/bird/dev/dev_20240627');
  const questionsFile = join(dataDir, 'dev.json');
  if (!existsSync(questionsFile)) {
    throw new Error(`BIRD dev split not found at ${questionsFile}; run BIRD_SPLIT=dev node eval/bird/fetch.mjs`);
  }
  const databasesRoot = join(dataDir, 'dev_databases');
  const set = loadQuestionSet(questionsFile);
  const tables = loadTables(join(dataDir, 'dev_tables.json'));
  const slice = selectSlice(set.questions, tables);
  const contexts = contextsFor(sliceDatabases(slice), tables, databasesRoot);
  const provider = options.provider ?? providerFromEnv(env);
  const oracle = createOracle(options.oracleScript ?? join(ROOT, 'eval/bird/oracle.py'), databasesRoot);
  try {
    const report = await runSemanticBird({
      provider,
      contexts,
      questions: slice,
      corpusDigest: questionDigest(set.questions),
      execute: async (db, sql) => {
        const result = await oracle.run(db, sql);
        // `oracle.py` sets `error` on every failed statement; the cast states that contract.
        if (!result.ok) return { ok: false, error: result.error as string };
        return { ok: true, rows: result.rows };
      },
      ...(options.arms === undefined ? {} : { arms: options.arms }),
      ...(options.repair === undefined ? {} : { repair: options.repair }),
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const outDir = options.outDir ?? join(ROOT, 'eval/out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'semantic-bird.json'), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await oracle.close();
  }
}

export async function runCli(deps: SemanticBirdMainOptions = {}): Promise<number> {
  try {
    const report = await main({ ...deps, log: (line) => console.log(line) });
    const schema = report.arms.find((arm) => arm.arm === 'schema');
    const pairs =
      schema === undefined
        ? []
        : report.arms
            .filter((arm) => arm.arm !== 'schema')
            .map((arm) => `${arm.arm} ${String(arm.passed)}/${String(arm.total)} vs schema ${String(schema.passed)}/${String(schema.total)}`);
    const summary = pairs.length === 0 ? '' : `; ${pairs.join(', ')}`;
    console.log(`wrote eval/out/semantic-bird.json (${String(report.slice.questionIds.length)} questions${summary}; verdict ${report.verdict})`);
    return 0;
  } catch (error) {
    console.error(String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runCli();
}
