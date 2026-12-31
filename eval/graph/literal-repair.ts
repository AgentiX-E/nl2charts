/**
 * Database-grounded literal repair on the literal-name-mismatch failures of the official protocol.
 *
 * Round 487 measured the released CypherBench zero-shot protocol on `deepseek-chat`: 1,612/2,348 =
 * 68.65% EX, 690 wrong. Round 488 bucketed all 690 without a model call: 190 of them (27.54%) write
 * a string literal the stored graph does not hold (`literal-name-mismatch`). Round 489 asks whether
 * the store itself can repair those literals without a model call.
 *
 * The arm is deterministic and free: it never calls a model, opens only the evaluation Neo4j store,
 * and touches only the 190 wrong questions the bucket names. It cannot lose a question the baseline
 * passed because it rewrites none of them. For each string literal in a target query it asks the
 * graph for the distinct stored values of the property the literal is matched against on the label
 * the query binds, and replaces the literal when exactly one stored value matches under a fixed
 * ladder:
 *
 * 1. case-folded equality (`Center` -> `center`);
 * 2. diacritic-, case- and punctuation-folded equality (`comedy-drama` -> `comedy drama`);
 * 3. stop-word-folded equality (`a`, `an`, `and`, `of`, `the` dropped);
 * 4. unique affix expansion either way (`Future Diary` -> `Future Diary universe`, `Lake Teletskoe`
 *    -> `Teletskoe`).
 *
 * A level with zero matches falls through to the next; a level with two or more distinct matches
 * abstains (the literal is left unchanged), so a stored vocabulary that holds both spellings never
 * picks one at random. A literal the store already holds verbatim is never edited. The repaired
 * statement is executed once on the same store and judged by the same `rowsAgree` rule and the same
 * `orderMatters` rule (the gold query has an `ORDER BY`) as the benchmark.
 *
 * The bar is 24 fixed questions: 1,636/2,348 = 69.68% (+1.02pp over 1,612/2,348), and with zero
 * losses the paired exact McNemar p is 1.2e-7. A cleared arm is a repair stage reported beside the
 * zero-shot protocol baseline, not a change to the protocol measurement itself.
 *
 *   pnpm bench:graph:literal-repair --graph movie --merged eval/out/official-protocol-merged.json \
 *     --corpus /tmp/cb/test.json --out eval/out/literal-repair-movie.json
 *   pnpm bench:graph:literal-repair --merge a.json,b.json --out eval/out/literal-repair-merged.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { quoteCypherIdentifier } from '@agentix-e/nl2charts-spec';
import { CYPHERBENCH_GRAPHS, casesForGraph, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import type { Runner } from './fidelity.js';
import { openStore } from './store.js';
import { classifyWrong } from './wrong-buckets.js';
import { runIfEntry } from './entry.js';

export const SCHEMA_VERSION = 1;
export const KIND = 'cypher-literal-repair-graph';
export const MERGED_KIND = 'cypher-literal-repair-merged';
export const MECHANISM_ID = 'cypher-literal-grounded-repair';
export const ARM = 'official-zero-shot-literal-grounded-repair';
export const TARGET_BUCKET = 'literal-name-mismatch';
export const TOTAL = 2348;
export const BASELINE_PASSED = 1612;
export const SELECTED_TOTAL = 190;
export const BAR_FIXED = 24;
export const DEFAULT_OUT = 'eval/out/literal-repair.json';

/** Frozen literal-mismatch failure counts per graph from the round-487 merged report. */
export const TARGET_BY_GRAPH: Readonly<Record<CypherBenchGraph, number>> = {
  movie: 32,
  politics: 16,
  fictional_character: 22,
  geography: 52,
  company: 30,
  nba: 34,
  flight_accident: 4,
};

const STOP_WORDS: ReadonlySet<string> = new Set(['a', 'an', 'and', 'of', 'the']);
const DEFAULT_PROPERTY = 'name';
const LITERAL_SOURCE = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
const NODE_PATTERN_SOURCE = /\(\s*(?:([A-Za-z_]\w*)\s*)?(?::\s*([A-Za-z_]\w*(?:\s*\|\s*[A-Za-z_]\w*)*))?[^()]*\)/g;
const PROPERTY_MAP_SOURCE = /([A-Za-z_]\w*)\s*:\s*$/;
const PROPERTY_COMPARE_SOURCE =
  /([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*(?:=|<>|CONTAINS|STARTS\s+WITH|ENDS\s+WITH)\s*$/i;
const IN_LIST_SOURCE = /([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s+IN\s*\[[^\]]*$/i;

export class LiteralRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiteralRepairError';
  }
}

/** One quoted literal in a query, with the span it occupies in the source text. */
export interface LiteralToken {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

function unescapeLiteral(inner: string): string {
  return inner.replace(/\\(.)/g, '$1');
}

/** Every string literal of a query, unescaped, with its span in the source. */
export function literalTokens(query: string): readonly LiteralToken[] {
  const out: LiteralToken[] = [];
  const pattern = new RegExp(LITERAL_SOURCE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(query)) !== null) {
    const inner = match[1] !== undefined ? match[1] : (match[2] as string);
    out.push({ start: match.index, end: match.index + match[0].length, value: unescapeLiteral(inner) });
  }
  return out;
}

/** The query with each literal's content blanked, same length, so pattern offsets stay aligned. */
function maskLiterals(query: string): string {
  let out = '';
  let cursor = 0;
  for (const token of literalTokens(query)) {
    out += `${query.slice(cursor, token.start)}'${' '.repeat(token.end - token.start - 2)}'`;
    cursor = token.end;
  }
  return out + query.slice(cursor);
}

interface NodePattern {
  readonly start: number;
  readonly end: number;
  readonly variable?: string;
  readonly label?: string;
}

function nodePatterns(masked: string): readonly NodePattern[] {
  const out: NodePattern[] = [];
  const pattern = new RegExp(NODE_PATTERN_SOURCE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    const variable = match[1];
    const labels = match[2];
    const label = labels === undefined ? undefined : (labels.split('|')[0] as string).trim();
    out.push({
      start: match.index,
      end: match.index + match[0].length,
      ...(variable === undefined ? {} : { variable }),
      ...(label === undefined ? {} : { label }),
    });
  }
  return out;
}

/** Where a literal sits and which property, on which label, its comparison reads. */
export interface LiteralContext {
  readonly token: LiteralToken;
  readonly property: string;
  readonly label?: string;
}

/**
 * Resolve the property and label a literal is compared against.
 *
 * A literal inside a node pattern reads that pattern's property map or defaults to `name`, and its
 * label is the pattern's label or, for an unlabelled pattern variable, the label the same variable
 * carries elsewhere in the query. A literal outside a pattern needs `variable.property <op>` in
 * front of it (including `IN [...]`) and resolves `variable` through the same binding table. Any
 * other literal has no resolvable label and is left unchanged.
 */
export function literalContexts(query: string): readonly LiteralContext[] {
  const masked = maskLiterals(query);
  const patterns = nodePatterns(masked);
  const labelsByVariable = new Map<string, string>();
  for (const pattern of patterns) {
    if (pattern.variable !== undefined && pattern.label !== undefined) {
      labelsByVariable.set(pattern.variable, pattern.label);
    }
  }
  const out: LiteralContext[] = [];
  for (const token of literalTokens(query)) {
    const owner = patterns.find((pattern) => pattern.start < token.start && token.start < pattern.end);
    if (owner !== undefined) {
      const prefix = masked.slice(owner.start, token.start);
      const map = new RegExp(PROPERTY_MAP_SOURCE.source).exec(prefix);
      const property = map === null ? DEFAULT_PROPERTY : (map[1] as string);
      const label = owner.label ?? (owner.variable === undefined ? undefined : labelsByVariable.get(owner.variable));
      out.push({
        token,
        property,
        ...(label === undefined ? {} : { label }),
      });
      continue;
    }
    const prefix = masked.slice(Math.max(0, token.start - 100), token.start);
    const compare = new RegExp(IN_LIST_SOURCE.source, 'i').exec(prefix)
      ?? new RegExp(PROPERTY_COMPARE_SOURCE.source, 'i').exec(prefix);
    if (compare === null) {
      out.push({ token, property: DEFAULT_PROPERTY });
      continue;
    }
    const variable = compare[1] as string;
    const property = compare[2] as string;
    const label = labelsByVariable.get(variable);
    out.push({
      token,
      property,
      ...(label === undefined ? {} : { label }),
    });
  }
  return out;
}

/** Case-, diacritic- and punctuation-folded form used by the grounding ladder. */
export function foldValue(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** `foldValue` with the English stop words dropped. */
export function foldWithoutStopWords(value: string): string {
  return foldValue(value)
    .split(' ')
    .filter((part) => part !== '' && !STOP_WORDS.has(part))
    .join(' ');
}

function uniqueMatch(values: readonly string[], predicate: (value: string) => boolean): string | null | false {
  const matches = [...new Set(values.filter(predicate))];
  if (matches.length === 0) return false;
  if (matches.length === 1) return matches[0] as string;
  return null;
}

/**
 * The one stored value a literal grounds to under the fixed ladder, or undefined when the store
 * already holds it verbatim, no rung matches, or a rung is ambiguous.
 */
export function groundLiteral(literal: string, values: readonly string[]): string | undefined {
  if (values.includes(literal)) return undefined;
  const lower = literal.toLowerCase();
  const folded = foldValue(literal);
  const stopped = foldWithoutStopWords(literal);
  const levels: ((value: string) => boolean)[] = [
    (value) => value.toLowerCase() === lower,
    (value) => foldValue(value) === folded,
    (value) => stopped !== '' && foldWithoutStopWords(value) === stopped,
    (value) => {
      const candidateFold = foldValue(value);
      const candidateStop = foldWithoutStopWords(value);
      const affix = (candidate: string, key: string): boolean =>
        key !== '' && (candidate.startsWith(`${key} `) || candidate.endsWith(` ${key}`)
          || key.startsWith(`${candidate} `) || key.endsWith(` ${candidate}`));
      return (candidateFold !== '' && affix(candidateFold, folded))
        || (candidateStop !== '' && affix(candidateStop, stopped));
    },
  ];
  for (const level of levels) {
    const match = uniqueMatch(values, level);
    if (match === null) return undefined;
    if (match !== false) return match;
  }
  return undefined;
}

export interface LiteralValueSource {
  valuesOf(label: string, property: string): Promise<readonly string[]>;
}

/**
 * Distinct string values of one property on one label, read through the runner once and cached.
 * The matcher answers string literals, so non-string property values are dropped rather than
 * stringified into a candidate the query could never have compared a string against.
 */
export function createValueSource(run: Runner): LiteralValueSource {
  const cache = new Map<string, readonly string[]>();
  return {
    async valuesOf(label: string, property: string): Promise<readonly string[]> {
      const key = `${label}\u0000${property}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      const labelText = quoteCypherIdentifier(label);
      const propertyText = quoteCypherIdentifier(property);
      const result = await run(
        `MATCH (n:${labelText}) WHERE n.${propertyText} IS NOT NULL RETURN DISTINCT n.${propertyText} AS value`,
      );
      const values = result.rows
        .map((row) => row['value'])
        .filter((value): value is string => typeof value === 'string');
      cache.set(key, values);
      return values;
    },
  };
}

export interface LiteralEdit {
  readonly literal: string;
  readonly property: string;
  readonly label: string;
  readonly replacement: string;
}

export interface RepairedQuery {
  readonly query: string;
  readonly edits: readonly LiteralEdit[];
}

function quoteLiteralValue(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Rewrite every literal that grounds to a different stored value; unmatched literals stay. */
export async function repairLiterals(query: string, source: LiteralValueSource): Promise<RepairedQuery> {
  const contexts = literalContexts(query);
  if (contexts.length === 0) return { query, edits: [] };
  const resolutions = new Map<string, string | undefined>();
  for (const context of contexts) {
    if (context.label === undefined) continue;
    const key = `${context.label}\u0000${context.property}\u0000${context.token.value}`;
    if (resolutions.has(key)) continue;
    const values = await source.valuesOf(context.label, context.property);
    resolutions.set(key, groundLiteral(context.token.value, values));
  }
  let out = '';
  let cursor = 0;
  const edits: LiteralEdit[] = [];
  for (const context of contexts) {
    if (context.label === undefined) continue;
    const key = `${context.label}\u0000${context.property}\u0000${context.token.value}`;
    const replacement = resolutions.get(key);
    if (replacement === undefined) continue;
    out += `${query.slice(cursor, context.token.start)}${quoteLiteralValue(replacement)}`;
    cursor = context.token.end;
    edits.push({
      literal: context.token.value,
      property: context.property,
      label: context.label,
      replacement,
    });
  }
  if (edits.length === 0) return { query, edits: [] };
  return { query: `${out}${query.slice(cursor)}`, edits };
}

/** The merged-protocol fields this arm reads, validated before any store work. */
export interface ProtocolFailure {
  readonly qid: string;
  readonly graph: string;
  readonly outcome: string;
  readonly query?: string;
}

export interface ProtocolMerged {
  readonly total: number;
  readonly passed: number;
  readonly failures: readonly ProtocolFailure[];
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LiteralRepairError(`${path}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new LiteralRepairError(`${path}: expected a number`);
  }
  return value;
}

/** Parse the round-487 merged protocol report; refuses a shape the arm cannot trust. */
export function parseProtocolMerged(text: string): ProtocolMerged {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LiteralRepairError(`merged report is not JSON: ${(error as Error).message}`);
  }
  const root = asRecord(parsed, 'merged');
  const total = asNumber(root['total'], 'merged.total');
  const passed = asNumber(root['passed'], 'merged.passed');
  const rawFailures = root['failures'];
  if (!Array.isArray(rawFailures)) throw new LiteralRepairError('merged.failures: expected an array');
  const failures = rawFailures.map((item, index): ProtocolFailure => {
    const failure = asRecord(item, `merged.failures[${index}]`);
    const qid = failure['qid'];
    const graph = failure['graph'];
    const outcome = failure['outcome'];
    const query = failure['query'];
    if (typeof qid !== 'string' || qid === '') throw new LiteralRepairError(`merged.failures[${index}].qid: expected a string`);
    if (typeof graph !== 'string' || graph === '') throw new LiteralRepairError(`merged.failures[${index}].graph: expected a string`);
    if (typeof outcome !== 'string' || outcome === '') throw new LiteralRepairError(`merged.failures[${index}].outcome: expected a string`);
    if (query !== undefined && typeof query !== 'string') {
      throw new LiteralRepairError(`merged.failures[${index}].query: expected a string`);
    }
    return { qid, graph, outcome, ...(query === undefined ? {} : { query }) };
  });
  return { total, passed, failures };
}

export interface LiteralTarget {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
}

/**
 * The graph's round-487 wrong questions whose primary bucket is `literal-name-mismatch`.
 * The count is checked against the frozen per-graph count before any query runs.
 */
export function selectLiteralTargets(
  merged: ProtocolMerged,
  corpus: CypherBenchCorpus,
  graph: CypherBenchGraph,
): readonly LiteralTarget[] {
  const cases = new Map<string, CypherBenchCase>(casesForGraph(corpus, graph).map((item) => [item.qid, item]));
  const seen = new Set<string>();
  const targets: LiteralTarget[] = [];
  for (const failure of merged.failures) {
    if (failure.graph !== graph || failure.outcome !== 'wrong') continue;
    const bench = cases.get(failure.qid);
    if (bench === undefined) throw new LiteralRepairError(`failure ${failure.qid} is not in the corpus`);
    if (seen.has(failure.qid)) throw new LiteralRepairError(`duplicate failure for ${failure.qid}`);
    seen.add(failure.qid);
    if (failure.query === undefined || failure.query === '') {
      throw new LiteralRepairError(`failure ${failure.qid} has no query`);
    }
    if (classifyWrong(failure.query, bench.gold).bucket !== TARGET_BUCKET) continue;
    targets.push({ qid: failure.qid, query: failure.query, gold: bench.gold, answer: bench.answer });
  }
  targets.sort((left, right) => left.qid.localeCompare(right.qid));
  const expected = TARGET_BY_GRAPH[graph];
  if (targets.length !== expected) {
    throw new LiteralRepairError(`${graph}: selected ${targets.length} literal failures, the frozen count is ${expected}`);
  }
  return targets;
}

export type LiteralReason = 'fixed' | 'still-wrong' | 'unchanged' | 'engine-error';

export interface LiteralRepairCase {
  readonly qid: string;
  readonly query: string;
  readonly repaired: string;
  readonly edits: readonly LiteralEdit[];
  readonly fixed: boolean;
  readonly reason: LiteralReason;
  readonly error?: string;
}

export interface LiteralGraphReport {
  readonly schemaVersion: number;
  readonly kind: typeof KIND;
  readonly mechanism: string;
  readonly arm: string;
  readonly graph: CypherBenchGraph;
  readonly total: number;
  readonly baselinePassed: number;
  readonly selected: number;
  readonly changed: number;
  readonly fixed: number;
  readonly costCny: 0;
  readonly cases: readonly LiteralRepairCase[];
}

export interface LiteralGraphOptions {
  readonly graph: CypherBenchGraph;
  readonly merged: ProtocolMerged;
  readonly corpus: CypherBenchCorpus;
  readonly run: Runner;
  readonly log?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the arm over one graph's literal failures; never touches a passing question. */
export async function runLiteralRepairGraph(options: LiteralGraphOptions): Promise<LiteralGraphReport> {
  const targets = selectLiteralTargets(options.merged, options.corpus, options.graph);
  const source = createValueSource(options.run);
  const cases: LiteralRepairCase[] = [];
  for (const target of targets) {
    const repaired = await repairLiterals(target.query, source);
    if (repaired.edits.length === 0) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: target.query,
        edits: [],
        fixed: false,
        reason: 'unchanged',
      });
      continue;
    }
    try {
      const result = await options.run(repaired.query);
      const predicted = result.rows.map((row) => result.columns.map((column) => row[column]));
      const agree = rowsAgree(predicted, target.answer, { orderMatters: /\border\s+by\b/i.test(target.gold) }).agree;
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: repaired.query,
        edits: repaired.edits,
        fixed: agree,
        reason: agree ? 'fixed' : 'still-wrong',
      });
    } catch (error) {
      cases.push({
        qid: target.qid,
        query: target.query,
        repaired: repaired.query,
        edits: repaired.edits,
        fixed: false,
        reason: 'engine-error',
        error: messageOf(error),
      });
    }
  }
  const changed = cases.filter((item) => item.reason !== 'unchanged').length;
  const fixed = cases.filter((item) => item.fixed).length;
  const log = options.log ?? (() => undefined);
  log(`${options.graph}: ${String(fixed)}/${String(targets.length)} literal failures fixed (${String(changed)} rewritten)`);
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph: options.graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected: targets.length,
    changed,
    fixed,
    costCny: 0,
    cases,
  };
}

export type LiteralVerdict = 'cleared' | 'not-cleared';

export interface MergedLiteralReport {
  readonly schemaVersion: number;
  readonly kind: typeof MERGED_KIND;
  readonly mechanism: string;
  readonly arm: string;
  readonly graphs: readonly CypherBenchGraph[];
  readonly total: number;
  readonly baselinePassed: number;
  readonly selected: number;
  readonly changed: number;
  readonly fixed: number;
  readonly passAfter: number;
  readonly accuracyPercent: number;
  readonly deltaPp: number;
  readonly barFixed: number;
  readonly p: number;
  readonly verdict: LiteralVerdict;
  readonly costCny: 0;
  readonly cases: readonly (LiteralRepairCase & { readonly graph: CypherBenchGraph })[];
}

function roundFour(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Pool seven graph reports, check every frozen invariant and apply the 24-fix bar. */
export function mergeLiteralReports(reports: readonly LiteralGraphReport[]): MergedLiteralReport {
  if (reports.length === 0) throw new LiteralRepairError('merge needs at least one graph report');
  const byGraph = new Map<CypherBenchGraph, LiteralGraphReport>();
  for (const report of reports) {
    if (report.kind !== KIND) throw new LiteralRepairError(`report kind is ${String(report.kind)}, expected ${KIND}`);
    if (report.schemaVersion !== SCHEMA_VERSION) {
      throw new LiteralRepairError(`report schema ${String(report.schemaVersion)}, expected ${SCHEMA_VERSION}`);
    }
    if (report.mechanism !== MECHANISM_ID || report.arm !== ARM) {
      throw new LiteralRepairError(`report ${report.graph} names ${report.mechanism}/${report.arm}, expected ${MECHANISM_ID}/${ARM}`);
    }
    if (byGraph.has(report.graph)) throw new LiteralRepairError(`duplicate graph report: ${report.graph}`);
    byGraph.set(report.graph, report);
  }
  const missing = CYPHERBENCH_GRAPHS.filter((graph) => !byGraph.has(graph));
  if (missing.length > 0) throw new LiteralRepairError(`missing graph report(s): ${missing.join(', ')}`);
  let selected = 0;
  let changed = 0;
  let fixed = 0;
  const cases: (LiteralRepairCase & { readonly graph: CypherBenchGraph })[] = [];
  for (const graph of CYPHERBENCH_GRAPHS) {
    const report = byGraph.get(graph) as LiteralGraphReport;
    if (report.selected !== TARGET_BY_GRAPH[graph]) {
      throw new LiteralRepairError(`${graph}: selected ${report.selected}, the frozen count is ${TARGET_BY_GRAPH[graph]}`);
    }
    if (report.cases.length !== report.selected) {
      throw new LiteralRepairError(`${graph}: ${report.cases.length} cases for ${report.selected} selected`);
    }
    const reportFixed = report.cases.filter((item) => item.fixed).length;
    const reportChanged = report.cases.filter((item) => item.reason !== 'unchanged').length;
    if (report.fixed !== reportFixed || report.changed !== reportChanged) {
      throw new LiteralRepairError(`${graph}: declared fixed/changed disagree with the cases`);
    }
    selected += report.selected;
    changed += report.changed;
    fixed += report.fixed;
    for (const item of report.cases) cases.push({ ...item, graph });
  }
  const passAfter = BASELINE_PASSED + fixed;
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: MERGED_KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graphs: [...CYPHERBENCH_GRAPHS],
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected,
    changed,
    fixed,
    passAfter,
    accuracyPercent: roundFour((passAfter / TOTAL) * 100),
    deltaPp: roundFour((fixed / TOTAL) * 100),
    barFixed: BAR_FIXED,
    p: mcnemarExact(fixed, 0),
    verdict: fixed >= BAR_FIXED ? 'cleared' : 'not-cleared',
    costCny: 0,
    cases,
  };
}

export type LiteralArgs =
  | {
    readonly kind: 'graph';
    readonly graph: CypherBenchGraph;
    readonly merged: string;
    readonly corpus: string;
    readonly out: string;
  }
  | { readonly kind: 'merge'; readonly inputs: readonly string[]; readonly out: string };

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new LiteralRepairError(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv: readonly string[]): LiteralArgs {
  let graph: string | undefined;
  let merged: string | undefined;
  let corpus: string | undefined;
  let out = DEFAULT_OUT;
  let merge: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    switch (flag) {
      case '--graph':
        graph = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--merged':
        merged = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--corpus':
        corpus = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--out':
        out = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--merge':
        merge = nextValue(argv, index, flag);
        index += 1;
        break;
      case '--kg':
        // Read by `openStore`, not by this parser.
        index += 1;
        break;
      default:
        throw new LiteralRepairError(`unrecognized argument: ${flag}`);
    }
  }
  if (merge !== undefined) {
    const inputs = merge.split(',').filter((item) => item !== '');
    if (inputs.length === 0) throw new LiteralRepairError('--merge needs at least one path');
    return { kind: 'merge', inputs, out };
  }
  if (graph === undefined) throw new LiteralRepairError('--graph is required unless --merge is given');
  if (!(Object.keys(TARGET_BY_GRAPH) as string[]).includes(graph)) {
    throw new LiteralRepairError(`--graph must be one of ${Object.keys(TARGET_BY_GRAPH).join(', ')}, got ${graph}`);
  }
  if (merged === undefined || corpus === undefined) {
    throw new LiteralRepairError('--merged and --corpus are required');
  }
  return { kind: 'graph', graph: graph as CypherBenchGraph, merged, corpus, out };
}

function writeReport(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export interface LiteralRepairDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly openStore?: typeof openStore;
}

export async function runCli(argv: readonly string[], deps: LiteralRepairDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if (args.kind === 'merge') {
    const reports = args.inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')) as LiteralGraphReport);
    const merged = mergeLiteralReports(reports);
    writeReport(args.out, merged);
    log(
      `literal repair: fixed ${String(merged.fixed)}/${String(merged.selected)} literal failures; `
      + `${String(merged.passAfter)}/${String(merged.total)} = ${merged.accuracyPercent.toFixed(2)}% EX `
      + `(+${merged.deltaPp.toFixed(2)}pp), p=${merged.p.toExponential(2)}, verdict ${merged.verdict}`,
    );
    return 0;
  }
  const env = deps.env ?? process.env;
  let close: (() => Promise<void>) | undefined;
  let run = deps.run;
  if (run === undefined) {
    const store = await (deps.openStore ?? openStore)(argv, env, log);
    if (store === undefined) throw new LiteralRepairError('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    run = store.run;
    close = store.close;
  }
  try {
    const merged = parseProtocolMerged(readFileSync(args.merged, 'utf8'));
    const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
    const report = await runLiteralRepairGraph({ graph: args.graph, merged, corpus, run, log });
    writeReport(args.out, report);
    return 0;
  } finally {
    if (close !== undefined) await close();
  }
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: LiteralRepairDeps = {}): Promise<number> {
  return runCli(argv, deps);
}

runIfEntry(process.argv[1], import.meta.url, () => main());
