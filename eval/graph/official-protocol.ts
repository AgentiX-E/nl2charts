/**
 * The official CypherBench zero-shot protocol, run on the official corpus and Neo4j.
 *
 * Every Text2Cypher number this repository published before this instrument is a harness number:
 * retrieved worked examples, three samples with a majority vote, deterministic rewrites and up to
 * two database-grounded repair turns. Those are real product constructions, but they are not the
 * one-call baseline the CypherBench paper and its follow-ups report. This runner produces that
 * comparable row: the official zero-shot prompt, the official JSON schema, `deepseek-chat` at
 * temperature 0, one greedy pass per question, no examples, no second turn, no repairs, executed on
 * the released graph loaded into Neo4j 5.26 and scored with the official execution accuracy rule.
 *
 * ## The protocol, exactly
 *
 * - **Prompt**: the text of `NL2CYPHER_PROMPT_DEFAULT` from the released
 *   `cypherbench/baseline/zero_shot_nl2cypher.py`, byte for byte, with `{schema}` and `{question}`
 *   substituted the way Python's `str.format` does. One user message; no system prompt.
 * - **Schema**: `PropertyGraphSchema.from_json(schema, add_meta_properties={'name': 'str'})`,
 *   `to_sorted()`, `to_json(exclude_description=True)` and `json.dumps(..., indent=2)` — entities
 *   sorted by label, relations by (label, subj_label, obj_label), properties sorted, `name` added to
 *   every entity, descriptions dropped, non-ASCII escaped. `officialSchemaString` reproduces that
 *   serialization and has its own parser and tests.
 * - **Decoding**: temperature 0, one completion per question, no `max_tokens`. The released baseline
 *   also sets `stop='\n```'`; `cleanOfficialReply` reproduces that stopping point and the baseline's
 *   two `replace` calls plus `strip()`.
 * - **No harness around the model**: no exemplars, no deterministic rewrite, no second turn, no
 *   repair. A blank reply is `empty`, not re-asked. A provider failure aborts the run rather than
 *   being scored as a wrong answer; an engine error is `engine-error` and a completed-but-different
 *   result is `wrong`.
 * - **Execution**: the released graph loaded into Neo4j 5.26 by `eval/graph/load.ts`, queried
 *   through `eval/graph/neo4j.ts` exactly as the official baseline queries its Neo4j container.
 * - **Scoring**: `rowsAgree` from `eval/graph/ex.ts`, the column-permutable multiset comparison
 *   ported from the released `execution_accuracy.py`; order is compared only when the gold query
 *   carries `ORDER BY`. The gold answer is the released `answer_json`; gold queries are not re-run.
 *
 * ## Cost
 *
 * The pool cap is CNY 10.00, allocated per graph proportionally to the released question counts and
 * floored to four decimals. Before any call the arm prices every prompt at 4 characters per token
 * with a 64-token completion allowance and refuses when 1.5x that estimate exceeds the graph's
 * allocation; after the calls it re-prices the measured usage and exits 3 when the bill exceeds the
 * allocation. The merge re-checks the pooled bill against the pooled cap and refuses a set of
 * shards that does not cover all seven graphs once.
 */
import { defaultLlmModel } from '../providers.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import { Neo4jError, createNeo4jClient } from './neo4j.js';
import type { Neo4jRow } from './neo4j.js';
import { billOf, formatYuan } from '../price.js';
import { mapPool } from '../semantic-bird.js';
import { providerFromEnv } from './run.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-official-protocol-reading';
export const ARM = 'official-zero-shot-neo4j-deepseek-chat';
export const PROMPT_ID = 'cypherbench-zero-shot-nl2cypher-v1';
export const DEFAULT_MODEL = defaultLlmModel();
export const TEMPERATURE = 0;
export const TOTAL = 2348;
export const DEFAULT_CAP_CNY = 10;
export const SAFETY_MULTIPLE = 1.5;
export const COMPLETION_ALLOWANCE = 64;
export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_OUT = 'eval/out/official-protocol-report.json';

/** The released test-set question counts, one entry per graph (sum 2,348). */
export const GRAPH_QUESTIONS: Readonly<Record<CypherBenchGraph, number>> = {
  company: 347,
  fictional_character: 385,
  flight_accident: 189,
  geography: 366,
  movie: 401,
  nba: 270,
  politics: 390,
};

/**
 * The released zero-shot template (`NL2CYPHER_PROMPT_DEFAULT`), byte for byte.
 *
 * Built from lines so the trailing space after `Cypher:` is visible in the source. Python formats
 * this string with `str.format(schema=..., question=...)`; `officialPrompt` substitutes the two
 * placeholders without interpreting braces inside the values.
 */
export const OFFICIAL_PROMPT_TEMPLATE = [
  'Translate the question to Cypher query based on the schema of a Neo4j knowledge graph.',
  '- Output the Cypher query in a single line, without any additional output or explanation. Do not wrap the query with any formatting like ```.',
  '- Perform graph pattern matching in the `MATCH` clause if possible.',
  '- Avoid listing the same entity multiple times in the results. However, if multiple distinct entities share the same name, their names should be repeated as separate entries.',
  '- Do not return node objects. Instead, return entity names or properties.',
  '',
  'Graph Schema:',
  '{schema}',
  '',
  'Question: {question}',
  'Cypher: ',
].join('\n');

export class OfficialProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfficialProtocolError';
  }
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OfficialProtocolError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new OfficialProtocolError(`${path}: expected a non-empty string`);
  }
  return value;
}

function stringRecord(value: unknown, path: string): Record<string, string> {
  if (value === undefined) return {};
  const record = asRecord(value, path);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    out[key] = requiredString(item, `${path}.${key}`);
  }
  return out;
}

function sortedRecord(record: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) out[key] = record[key] as string;
  return out;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * `json.dumps(value, indent=2)` with Python's default `ensure_ascii=True`.
 *
 * JS and Python agree on the indentation and separators of an object with no non-ASCII text, which
 * is what every released schema contains; escaping the non-ASCII code units reproduces Python for
 * the rest as well, including lone surrogate halves, which `JSON.stringify` leaves raw.
 */
function pythonJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[^\x00-\x7f]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * The schema string the released baseline puts in the prompt.
 *
 * The released `PropertyGraphSchema` adds a `name` string property to every entity, sorts entities
 * by label, relations by (label, subj_label, obj_label) and every property map by key, drops the
 * entity `description` field, and serializes with `json.dumps(..., indent=2)`.
 */
export function officialSchemaString(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new OfficialProtocolError(`schema is not JSON: ${(error as Error).message}`);
  }
  const raw = asRecord(parsed, 'schema');
  const name = requiredString(raw['name'], 'schema.name');
  if (!Array.isArray(raw['entities'])) throw new OfficialProtocolError('schema.entities: expected an array');
  if (!Array.isArray(raw['relations'])) throw new OfficialProtocolError('schema.relations: expected an array');
  const entities = raw['entities'].map((item, index) => {
    const entity = asRecord(item, `schema.entities[${index}]`);
    const label = requiredString(entity['label'], `schema.entities[${index}].label`);
    const declared = stringRecord(entity['properties'], `schema.entities[${index}].properties`);
    const properties = sortedRecord({ name: 'str', ...declared });
    return { label, properties };
  });
  entities.sort((left, right) => compareText(left.label, right.label));
  const relations = raw['relations'].map((item, index) => {
    const relation = asRecord(item, `schema.relations[${index}]`);
    const label = requiredString(relation['label'], `schema.relations[${index}].label`);
    const subj = requiredString(relation['subj_label'], `schema.relations[${index}].subj_label`);
    const obj = requiredString(relation['obj_label'], `schema.relations[${index}].obj_label`);
    const properties = sortedRecord(stringRecord(relation['properties'], `schema.relations[${index}].properties`));
    return { label, subj_label: subj, obj_label: obj, properties };
  });
  relations.sort(
    (left, right) =>
      compareText(left.label, right.label)
      || compareText(left.subj_label, right.subj_label)
      || compareText(left.obj_label, right.obj_label),
  );
  return pythonJson({ name, entities, relations });
}

/** The one user message the released baseline sends for a question. */
export function officialPrompt(schema: string, question: string): string {
  return OFFICIAL_PROMPT_TEMPLATE.replace('{schema}', () => schema).replace('{question}', () => question);
}

/**
 * What the released baseline does with the endpoint's reply.
 *
 * The baseline sets `stop='\n```'`, so generation ends before a closing fence; this slice reproduces
 * that stopping point for endpoints that do not accept a stop sequence, then removes the first
 * ` ```cypher ` and ` ``` ` and trims — the two `replace` calls and `strip()` in the released code.
 */
export function cleanOfficialReply(text: string): string {
  const stop = text.indexOf('\n```');
  const body = stop === -1 ? text : text.slice(0, stop);
  return body.replace('```cypher', '').replace('```', '').trim();
}

export interface OfficialTokens {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
}

export const OUTCOMES = ['passed', 'wrong', 'engine-error', 'empty'] as const;
export type OfficialOutcome = (typeof OUTCOMES)[number];

export interface OfficialCase {
  readonly qid: string;
  readonly outcome: OfficialOutcome;
  readonly query?: string;
  readonly error?: string;
}

export interface OfficialProtocol {
  readonly promptId: string;
  readonly promptTemplate: string;
  readonly schemaFormat: 'official-json';
  readonly model: string;
  readonly temperature: number;
  readonly samples: 1;
  readonly maxTokens: null;
  readonly exemplars: 0;
  readonly retries: 0;
  readonly repairs: 0;
  readonly engine: 'neo4j';
}

export interface OfficialOutcomeCounts {
  readonly passed: number;
  readonly wrong: number;
  readonly engineError: number;
  readonly empty: number;
}

export interface OfficialGate {
  readonly allowed: boolean;
  readonly capCny: number;
  readonly reason?: string;
}

export interface OfficialReport {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly arm: string;
  readonly protocol: OfficialProtocol;
  readonly graph: CypherBenchGraph;
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly accuracyPercent: number;
  readonly outcomes: OfficialOutcomeCounts;
  readonly tokens: OfficialTokens;
  readonly costCny: number;
  readonly estimateCny: number;
  readonly safetyEstimateCny: number;
  readonly gate: OfficialGate;
  readonly cases: readonly OfficialCase[];
}

export interface OfficialGraphSummary {
  readonly graph: CypherBenchGraph;
  readonly total: number;
  readonly passed: number;
  readonly accuracyPercent: number;
  readonly outcomes: OfficialOutcomeCounts;
  readonly tokens: OfficialTokens;
  readonly costCny: number;
  readonly gate: OfficialGate;
}

export interface OfficialMergedReport {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly arm: string;
  readonly protocol: OfficialProtocol;
  readonly total: number;
  readonly passed: number;
  readonly accuracy: number;
  readonly accuracyPercent: number;
  readonly outcomes: OfficialOutcomeCounts;
  readonly tokens: OfficialTokens;
  readonly costCny: number;
  readonly gate: OfficialGate;
  readonly perGraph: readonly OfficialGraphSummary[];
  readonly failures: readonly (OfficialCase & { readonly graph: CypherBenchGraph })[];
}

/** The pool cap allocated to one graph proportionally to its released question count. */
export function graphCapFor(graph: CypherBenchGraph, capCny: number = DEFAULT_CAP_CNY): number {
  return Math.floor(((capCny * GRAPH_QUESTIONS[graph]) / TOTAL) * 10000 + 1e-9) / 10000;
}

/** Upper-bound cost before any call: every prompt at 4 chars/token plus a fixed reply allowance. */
export function estimateOfficialCny(model: string, promptChars: number, questions: number): number | undefined {
  if (questions === 0) return 0;
  const promptTokens = Math.ceil(promptChars / 4);
  return billOf(model, {
    promptTokens,
    cachedPromptTokens: 0,
    completionTokens: COMPLETION_ALLOWANCE * questions,
  });
}

export function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface OfficialTransport {
  run(cypher: string, params?: Readonly<Record<string, unknown>>): Promise<Neo4jRow[]>;
}

export interface OfficialRunOptions {
  readonly graph: CypherBenchGraph;
  readonly corpus: CypherBenchCorpus;
  readonly schemaText: string;
  readonly model: string;
  readonly provider: LlmProvider;
  readonly transport: OfficialTransport;
  readonly concurrency?: number;
  readonly capCny?: number;
  readonly log?: (line: string) => void;
}

export function countOutcomes(cases: readonly Pick<OfficialCase, 'outcome'>[]): OfficialOutcomeCounts {
  let passed = 0;
  let wrong = 0;
  let engineError = 0;
  let empty = 0;
  for (const item of cases) {
    if (item.outcome === 'passed') passed += 1;
    else if (item.outcome === 'wrong') wrong += 1;
    else if (item.outcome === 'engine-error') engineError += 1;
    else empty += 1;
  }
  return { passed, wrong, engineError, empty };
}

function protocolOf(model: string): OfficialProtocol {
  return {
    promptId: PROMPT_ID,
    promptTemplate: OFFICIAL_PROMPT_TEMPLATE,
    schemaFormat: 'official-json',
    model,
    temperature: TEMPERATURE,
    samples: 1,
    maxTokens: null,
    exemplars: 0,
    retries: 0,
    repairs: 0,
    engine: 'neo4j',
  };
}

export async function runOfficialGraph(options: OfficialRunOptions): Promise<OfficialReport> {
  const { graph, model } = options;
  const cases = casesForGraph(options.corpus, graph);
  const expected = GRAPH_QUESTIONS[graph];
  if (cases.length !== expected) {
    throw new OfficialProtocolError(
      `${graph}: corpus has ${String(cases.length)} questions, the released test split has ${String(expected)}`,
    );
  }
  const schema = officialSchemaString(options.schemaText);
  const prompts = cases.map((bench) => officialPrompt(schema, bench.question));
  const promptChars = prompts.reduce((sum, prompt) => sum + prompt.length, 0);
  const estimateCny = estimateOfficialCny(model, promptChars, cases.length);
  if (estimateCny === undefined) {
    throw new OfficialProtocolError(`no price on file for model ${model}; refusing to run an unpriced protocol reading`);
  }
  const capCny = graphCapFor(graph, options.capCny ?? DEFAULT_CAP_CNY);
  const safetyEstimateCny = roundFour(estimateCny * SAFETY_MULTIPLE);
  if (safetyEstimateCny > capCny) {
    throw new OfficialProtocolError(
      `${graph}: safety estimate ${formatYuan(safetyEstimateCny)} exceeds the graph allocation ${formatYuan(capCny)} before any call`,
    );
  }
  const tokens: { promptTokens: number; completionTokens: number; cachedPromptTokens: number } = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
  };
  const results = await mapPool(cases, options.concurrency ?? DEFAULT_CONCURRENCY, async (bench): Promise<OfficialCase> => {
    const prompt = officialPrompt(schema, bench.question);
    // One call, one greedy pass: no exemplars, no second turn. Transport-level 429/5xx handling
    // lives inside the provider and is not a semantic retry.
    const response = await options.provider.complete({
      messages: [{ role: 'user', content: prompt }],
      temperature: TEMPERATURE,
    });
    if (response.usage !== undefined) {
      tokens.promptTokens += response.usage.promptTokens;
      tokens.completionTokens += response.usage.completionTokens;
      tokens.cachedPromptTokens += response.usage.cachedPromptTokens ?? 0;
    }
    const query = cleanOfficialReply(response.text);
    if (query === '') {
      return { qid: bench.qid, outcome: 'empty' };
    }
    try {
      const rows = await options.transport.run(query);
      const agreement = rowsAgree(
        rows.map((row) => row.cells),
        bench.answer,
        { orderMatters: /order\s+by/i.test(bench.gold) },
      );
      return agreement.agree
        ? { qid: bench.qid, outcome: 'passed', query }
        : { qid: bench.qid, outcome: 'wrong', query };
    } catch (error) {
      // An unreachable store is an outage, not an answer: abort the run rather than scoring it.
      if (error instanceof Neo4jError && error.code === 'NL2C_E_ENGINE_UNREACHABLE') throw error;
      return { qid: bench.qid, outcome: 'engine-error', query, error: messageOf(error) };
    }
  });
  const outcomes = countOutcomes(results);
  const passed = outcomes.passed;
  const measured = roundFour(billOf(model, tokens) as number);
  const allowed = measured <= capCny + 1e-9;
  const gate: OfficialGate = allowed
    ? { allowed, capCny }
    : { allowed, capCny, reason: `measured cost ${formatYuan(measured)} exceeds the graph allocation ${formatYuan(capCny)}` };
  const log = options.log ?? (() => undefined);
  log(`${graph}: ${String(passed)}/${String(cases.length)} = ${((passed / cases.length) * 100).toFixed(2)}% EX, cost ${formatYuan(measured)} of ${formatYuan(capCny)}`);
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    arm: ARM,
    protocol: protocolOf(model),
    graph,
    total: cases.length,
    passed,
    accuracy: passed / cases.length,
    accuracyPercent: (passed / cases.length) * 100,
    outcomes,
    tokens,
    costCny: measured,
    estimateCny: roundFour(estimateCny),
    safetyEstimateCny,
    gate,
    cases: results,
  };
}

function countsAgree(report: OfficialReport): boolean {
  const counted = countOutcomes(report.cases);
  const declared = {
    passed: report.passed,
    wrong: report.outcomes.wrong,
    engineError: report.outcomes.engineError,
    empty: report.outcomes.empty,
  };
  return JSON.stringify(counted) === JSON.stringify(declared);
}

export function mergeOfficialReports(
  reports: readonly OfficialReport[],
  options: { readonly capCny?: number } = {},
): OfficialMergedReport {
  if (reports.length === 0) throw new OfficialProtocolError('merge needs at least one shard report');
  const capCny = options.capCny ?? DEFAULT_CAP_CNY;
  const known = new Set<string>(CYPHERBENCH_GRAPHS);
  const seen = new Map<CypherBenchGraph, OfficialReport>();
  let protocolJson: string | undefined;
  for (const report of reports) {
    if (report.schemaVersion !== SCHEMA_VERSION || report.kind !== KIND) {
      throw new OfficialProtocolError(`shard ${String(report.graph)} is not an official-protocol report of schema ${String(SCHEMA_VERSION)}`);
    }
    if (!known.has(report.graph)) throw new OfficialProtocolError(`shard names an unknown graph: ${String(report.graph)}`);
    if (seen.has(report.graph)) throw new OfficialProtocolError(`duplicate shard for graph ${report.graph}`);
    const expected = GRAPH_QUESTIONS[report.graph];
    if (report.total !== expected || report.cases.length !== expected) {
      throw new OfficialProtocolError(
        `${report.graph}: shard has ${String(report.total)} declared / ${String(report.cases.length)} recorded questions, the released split has ${String(expected)}`,
      );
    }
    if (!countsAgree(report)) throw new OfficialProtocolError(`${report.graph}: shard counts do not match its cases`);
    const serialized = JSON.stringify(report.protocol);
    if (protocolJson === undefined) protocolJson = serialized;
    else if (serialized !== protocolJson) {
      throw new OfficialProtocolError(`${report.graph}: protocol differs from the first shard (model, prompt or protocol fields disagree)`);
    }
    seen.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !seen.has(graph));
  if (missing.length > 0) throw new OfficialProtocolError(`merge is missing graph(s): ${missing.join(', ')}`);
  const ordered = CYPHERBENCH_GRAPHS.map((graph) => seen.get(graph) as OfficialReport);
  const first = ordered[0] as OfficialReport;
  const tokens = ordered.reduce(
    (sum, report) => ({
      promptTokens: sum.promptTokens + report.tokens.promptTokens,
      completionTokens: sum.completionTokens + report.tokens.completionTokens,
      cachedPromptTokens: sum.cachedPromptTokens + report.tokens.cachedPromptTokens,
    }),
    { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
  );
  const total = ordered.reduce((sum, report) => sum + report.total, 0);
  const passed = ordered.reduce((sum, report) => sum + report.passed, 0);
  const outcomes = countOutcomes(ordered.flatMap((report) => report.cases));
  const measured = roundFour(billOf(first.protocol.model, tokens) as number);
  const overPool = measured > capCny + 1e-9;
  const overShard = ordered.find((report) => !report.gate.allowed);
  const allowed = !overPool && overShard === undefined;
  const reason = overPool
    ? `measured cost ${formatYuan(measured)} exceeds the pooled cap ${formatYuan(capCny)}`
    : overShard === undefined
      ? undefined
      : `shard ${overShard.graph} exceeded its allocation (${overShard.gate.reason ?? 'no reason recorded'})`;
  const gate: OfficialGate = reason === undefined ? { allowed, capCny } : { allowed, capCny, reason };
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    arm: ARM,
    protocol: first.protocol,
    total,
    passed,
    accuracy: passed / total,
    accuracyPercent: (passed / total) * 100,
    outcomes,
    tokens,
    costCny: measured,
    gate,
    perGraph: ordered.map((report) => ({
      graph: report.graph,
      total: report.total,
      passed: report.passed,
      accuracyPercent: report.accuracyPercent,
      outcomes: report.outcomes,
      tokens: report.tokens,
      costCny: report.costCny,
      gate: report.gate,
    })),
    failures: ordered.flatMap((report) =>
      report.cases
        .filter((item) => item.outcome !== 'passed')
        .map((item) => ({ ...item, graph: report.graph })),
    ),
  };
}

export type OfficialArgs =
  | {
      readonly kind: 'graph';
      readonly graph: CypherBenchGraph;
      readonly corpus: string;
      readonly schema: string;
      readonly out: string;
      readonly model: string;
      readonly concurrency: number;
      readonly capCny: number;
    }
  | {
      readonly kind: 'merge';
      readonly inputs: readonly string[];
      readonly out: string;
      readonly capCny: number;
    };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new OfficialProtocolError(`${flag} requires a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): OfficialArgs {
  let graph: string | undefined;
  let corpus: string | undefined;
  let schema: string | undefined;
  let out = DEFAULT_OUT;
  let model = DEFAULT_MODEL;
  let concurrency = DEFAULT_CONCURRENCY;
  let capCny = DEFAULT_CAP_CNY;
  let merge: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--graph':
        graph = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--corpus':
        corpus = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--schema':
        schema = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--out':
        out = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--model':
        model = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--merge':
        merge = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--concurrency': {
        const raw = nextValue(argv, index, flag);
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) {
          throw new OfficialProtocolError(`--concurrency must be a positive integer, got ${raw}`);
        }
        concurrency = value;
        index += 1;
        break;
      }
      case '--cap': {
        const raw = nextValue(argv, index, flag);
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0) {
          throw new OfficialProtocolError(`--cap must be a positive yuan amount, got ${raw}`);
        }
        capCny = value;
        index += 1;
        break;
      }
      default:
        throw new OfficialProtocolError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new OfficialProtocolError('--merge needs at least one path');
    return { kind: 'merge', inputs, out, capCny };
  }
  if (graph === undefined || corpus === undefined || schema === undefined) {
    throw new OfficialProtocolError('--graph, --corpus and --schema are required');
  }
  if (!(Object.keys(GRAPH_QUESTIONS) as string[]).includes(graph)) {
    throw new OfficialProtocolError(`--graph must be one of ${Object.keys(GRAPH_QUESTIONS).join(', ')}, got ${graph}`);
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, corpus, schema, out, model, concurrency, capCny };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function resolveTransport(injected: OfficialTransport | undefined, env: NodeJS.ProcessEnv): OfficialTransport {
  if (injected !== undefined) return injected;
  const password = env.NEO4J_PASSWORD;
  if (password === undefined || password === '') {
    throw new OfficialProtocolError('NEO4J_PASSWORD is required for the official Neo4j protocol');
  }
  return createNeo4jClient({
    url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
    user: env.NEO4J_USER ?? 'neo4j',
    password,
  });
}

export function resolveProvider(injected: LlmProvider | undefined, env: NodeJS.ProcessEnv, model: string): LlmProvider {
  return injected ?? providerFromEnv(env, model);
}

export interface OfficialDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly provider?: LlmProvider;
  readonly transport?: OfficialTransport;
  readonly log?: (line: string) => void;
}

export async function runCli(argv: readonly string[], deps: OfficialDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as OfficialReport);
    const merged = mergeOfficialReports(reports, { capCny: args.capCny });
    writeReport(args.out, merged);
    log(`official protocol merged: ${String(merged.passed)}/${String(merged.total)} = ${merged.accuracyPercent.toFixed(2)}% EX, cost ${formatYuan(merged.costCny)} of ${formatYuan(merged.gate.capCny)}`);
    return merged.gate.allowed ? 0 : 3;
  }
  const env = deps.env ?? process.env;
  const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
  const schemaText = readFileSync(args.schema, 'utf8');
  const transport = resolveTransport(deps.transport, env);
  const provider = resolveProvider(deps.provider, env, args.model);
  const report = await runOfficialGraph({
    graph: args.graph,
    corpus,
    schemaText,
    model: args.model,
    provider,
    transport,
    concurrency: args.concurrency,
    capCny: args.capCny,
    log,
  });
  writeReport(args.out, report);
  return report.gate.allowed ? 0 : 3;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: OfficialDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
