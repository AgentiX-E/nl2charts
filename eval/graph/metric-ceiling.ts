/**
 * Zero-call structural ceiling of the round-466 graph target arm: NL -> `MetricQuery` -> SPARQL/Cypher
 * against direct generation on one graph dataset.
 *
 * A metric query is a relational plan rendered by the same compiler the SQL semantic layer uses
 * (read, join, filter, aggregate, having, order, limit, union). Whatever the model does, a gold
 * question whose query needs a construct the plan cannot represent is outside that arm's ceiling:
 * the deterministic compiler has nothing to render. This tool counts that structural ceiling from
 * the released gold queries, with no model call, and compares it to `direct generation + the
 * registered bar` (a +1.0pp delta over the dataset's own denominator):
 *
 * - CypherBench (`test.json`, 2,348 questions): the shipped direct arm answers 2,109 (89.82% after
 *   the round-477 repair turn). Gold queries that use `CASE`, arithmetic or comparison between two
 *   entities, `UNWIND` or a `CALL { ... }` subquery are outside the plan's grammar, leaving at most
 *   1,864 expressible questions (79.39%) — 245 below the direct arm and 269 below direct + 24, so
 *   no semantic-model authoring or prompt work can make this route beat direct generation on this
 *   board.
 * - Spider4SPARQL dev (`dev.json`, 1,034 questions): the shipped direct arm answers 689 (66.63%).
 *   Excluding `MINUS`, `NOT EXISTS` and nested `SELECT` subqueries still leaves at most 915
 *   expressible questions (88.49%), 215 above the 700-question bar.
 *
 * The second finding is a ceiling, not a promise: the route also needs a semantic model for each
 * of the twenty Spider ontologies, and the schema-lift adapter (`semanticModelFromGraphSchema`)
 * is deferred, so round 483 closes the 466 slot in writing and records the Spider4SPARQL headroom
 * as a prerequisite for a later pre-registered round rather than dispatching anything here.
 *
 *   pnpm tsx eval/graph/metric-ceiling.ts --cypher test.json --sparql dev.json --out report.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'graph-metric-target-ceiling';
export const DEFAULT_MIN_DELTA_PP = 1.0;

/** The shipped direct-generation baselines the ceiling is compared against. */
export const DIRECT_BASELINE = {
  cypherbench: { total: 2348, directCorrect: 2109, arm: 'CypherBench direct Cypher arm with one repair turn (89.8211%)' },
  spider4sparql: { total: 1034, directCorrect: 689, arm: 'Spider4SPARQL direct SPARQL arm (66.63%)' },
} as const;

export type DatasetName = keyof typeof DIRECT_BASELINE;

export class CeilingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CeilingError';
  }
}

export interface ExclusionRule {
  readonly name: string;
  readonly pattern: RegExp;
}

/**
 * Gold-query constructs the metric plan cannot render. Each rule is a construct, not a style:
 * the profile supports filters, joins, aggregates, having, order/limit and a top-level union, so
 * only the constructs outside that grammar are counted.
 */
export const CYPHER_RULES: readonly ExclusionRule[] = [
  { name: 'variable-length path', pattern: /\[[^\]]*\*/ },
  { name: 'CASE expression', pattern: /\bCASE\b/ },
  {
    name: 'entity-to-entity arithmetic or comparison',
    pattern: /\b(?:n|m\d*|r\d*)\.[A-Za-z_`]+\s*(?:[-+*/=<>!]+)\s*(?:n|m\d*|r\d*)\./,
  },
  { name: 'list comprehension or collect', pattern: /collect\(|\[[^\]]*\bIN\b[^\]]*\|/ },
  { name: 'list function', pattern: /\b(?:size|length)\(/ },
  { name: 'UNWIND', pattern: /\bUNWIND\b/ },
  { name: 'CALL subquery', pattern: /CALL\s*\{/ },
];

export const SPARQL_RULES: readonly ExclusionRule[] = [
  { name: 'MINUS', pattern: /\bMINUS\b/i },
  { name: 'NOT EXISTS anti-join', pattern: /\bNOT\s+EXISTS\b/i },
  { name: 'nested SELECT subquery', pattern: /\{\s*SELECT\b/i },
];

export interface DatasetCeiling {
  readonly dataset: DatasetName;
  readonly total: number;
  readonly directCorrect: number;
  readonly directPercent: number;
  readonly minDeltaPp: number;
  readonly barFixes: number;
  readonly directPlusBar: number;
  readonly expressible: number;
  readonly expressiblePercent: number;
  readonly excludedTotal: number;
  readonly excludedByRule: Readonly<Record<string, number>>;
  readonly ceilingClearsBar: boolean;
  readonly gapToBar: number;
}

export interface MetricCeilingReport {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly generatedBy: string;
  readonly minDeltaPp: number;
  readonly datasets: readonly DatasetCeiling[];
  readonly decision: 'close-slot' | 'candidate';
  readonly reason: string;
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** The gold query text an entry of either released corpus carries. */
export function goldQueryOf(entry: unknown, path: string, index: number): string {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new CeilingError(`${path}: entry ${String(index)} is not an object`);
  }
  const record = entry as Record<string, unknown>;
  const gold = record['gold_cypher'] ?? record['query'];
  if (typeof gold !== 'string' || gold.trim() === '') {
    throw new CeilingError(`${path}: entry ${String(index)} has no gold query string`);
  }
  return gold;
}

/** Load a released corpus and return its gold query texts. */
export function loadGoldQueries(path: string): readonly string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new CeilingError(`${path}: not JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(raw)) throw new CeilingError(`${path}: expected a list of questions`);
  if (raw.length === 0) throw new CeilingError(`${path}: a corpus with no questions has no ceiling`);
  return raw.map((entry, index) => goldQueryOf(entry, path, index));
}

/** Which exclusion rules a gold query triggers. */
export function exclusionsOf(query: string, rules: readonly ExclusionRule[]): readonly string[] {
  return rules.filter((rule) => rule.pattern.test(query)).map((rule) => rule.name);
}

/** Count the structural ceiling of one dataset against its own direct-generation baseline. */
export function ceilingFor(
  dataset: DatasetName,
  queries: readonly string[],
  rules: readonly ExclusionRule[],
  minDeltaPp: number = DEFAULT_MIN_DELTA_PP,
): DatasetCeiling {
  const baseline = DIRECT_BASELINE[dataset];
  if (queries.length !== baseline.total) {
    throw new CeilingError(`${dataset}: corpus has ${String(queries.length)} questions, expected ${String(baseline.total)}`);
  }
  const excludedByRule: Record<string, number> = {};
  for (const rule of rules) excludedByRule[rule.name] = 0;
  let excludedTotal = 0;
  for (const query of queries) {
    const hits = exclusionsOf(query, rules);
    if (hits.length === 0) continue;
    excludedTotal += 1;
    for (const name of hits) excludedByRule[name] = (excludedByRule[name] as number) + 1;
  }
  const expressible = queries.length - excludedTotal;
  const barFixes = Math.ceil((baseline.total * minDeltaPp) / 100);
  const directPlusBar = baseline.directCorrect + barFixes;
  return {
    dataset,
    total: baseline.total,
    directCorrect: baseline.directCorrect,
    directPercent: roundFour((baseline.directCorrect / baseline.total) * 100),
    minDeltaPp,
    barFixes,
    directPlusBar,
    expressible,
    expressiblePercent: roundFour((expressible / baseline.total) * 100),
    excludedTotal,
    excludedByRule,
    ceilingClearsBar: expressible >= directPlusBar,
    gapToBar: expressible - directPlusBar,
  };
}

/**
 * Combine the dataset ceilings into one decision. The slot stays a candidate only when some
 * dataset's structural ceiling clears its direct-generation bar.
 */
export function buildCeilingReport(datasets: readonly DatasetCeiling[], minDeltaPp: number): MetricCeilingReport {
  if (datasets.length === 0) throw new CeilingError('at least one dataset ceiling is required');
  const clearing = datasets.filter((item) => item.ceilingClearsBar).map((item) => item.dataset);
  const cypher = datasets.find((item) => item.dataset === 'cypherbench');
  const sparql = datasets.find((item) => item.dataset === 'spider4sparql');
  const details: string[] = [];
  if (cypher !== undefined) {
    details.push(
      `CypherBench ceiling ${String(cypher.expressible)}/${String(cypher.total)} (${cypher.expressiblePercent.toFixed(2)}%) vs direct+bar ${String(cypher.directPlusBar)} (gap ${String(cypher.gapToBar)})`,
    );
  }
  if (sparql !== undefined) {
    details.push(
      `Spider4SPARQL ceiling ${String(sparql.expressible)}/${String(sparql.total)} (${sparql.expressiblePercent.toFixed(2)}%) vs direct+bar ${String(sparql.directPlusBar)} (gap ${String(sparql.gapToBar)})`,
    );
  }
  const reason =
    clearing.length === 0
      ? `no dataset clears its direct-generation bar: ${details.join('; ')}`
      : `structural ceiling clears on ${clearing.join(', ')} but the schema-lift adapter and per-graph semantic models are not shipped; the slot closes in writing: ${details.join('; ')}`;
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    generatedBy: 'eval/graph/metric-ceiling.ts',
    minDeltaPp,
    datasets,
    decision: clearing.length === 0 ? 'close-slot' : 'candidate',
    reason,
  };
}

export interface CeilingArgs {
  readonly cypher?: string;
  readonly sparql?: string;
  readonly out: string;
  readonly minDeltaPp: number;
}

/** Parse `--cypher`, `--sparql`, `--out` and optional `--min-delta-pp`. */
export function parseArgs(argv: readonly string[]): CeilingArgs {
  const known = new Set(['--cypher', '--sparql', '--out', '--min-delta-pp']);
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!known.has(token)) throw new CeilingError(`unknown option ${token}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new CeilingError(`${token} needs a value`);
    values.set(token, value);
    index += 1;
  }
  const out = values.get('--out');
  if (out === undefined) throw new CeilingError('--out is required');
  const cypher = values.get('--cypher');
  const sparql = values.get('--sparql');
  if (cypher === undefined && sparql === undefined) throw new CeilingError('at least one of --cypher or --sparql is required');
  const deltaText = values.get('--min-delta-pp');
  let minDeltaPp = DEFAULT_MIN_DELTA_PP;
  if (deltaText !== undefined) {
    const parsed = Number(deltaText);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new CeilingError(`--min-delta-pp needs a positive number; got "${deltaText}"`);
    minDeltaPp = parsed;
  }
  return {
    ...(cypher === undefined ? {} : { cypher }),
    ...(sparql === undefined ? {} : { sparql }),
    out,
    minDeltaPp,
  };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface CeilingCliDeps {
  readonly log?: (line: string) => void;
}

/** Run the structural ceiling analysis and write the report; returns the process exit code. */
export function runCli(argv: readonly string[], deps: CeilingCliDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  const datasets: DatasetCeiling[] = [];
  if (args.cypher !== undefined) {
    datasets.push(ceilingFor('cypherbench', loadGoldQueries(args.cypher), CYPHER_RULES, args.minDeltaPp));
  }
  if (args.sparql !== undefined) {
    datasets.push(ceilingFor('spider4sparql', loadGoldQueries(args.sparql), SPARQL_RULES, args.minDeltaPp));
  }
  const report = buildCeilingReport(datasets, args.minDeltaPp);
  writeReport(args.out, report);
  log(`metric-target ceiling: ${report.decision} — ${report.reason}`);
  return 0;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: CeilingCliDeps = {}): number {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
