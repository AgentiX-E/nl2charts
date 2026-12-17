/**
 * The zero-call ceiling of clause-level deterministic rewrites on the CypherBench structure residual.
 *
 * Round 388 priced five prompt/rule mechanisms on the 370 failing questions and found none above
 * the 24-net-win bar. The largest remaining bucket is `structure` (250 questions) where the
 * constants and the graph vocabulary agree and the shape does not. Before asking for another paid
 * model arm, this tool asks a cheaper question: how many of those sentences could a closed-form
 * rewrite of the generated Cypher flip, using only the statement, the schema and the question?
 *
 * Each rewrite is a deterministic edit whose trigger is visible in the predicted text:
 *
 * | candidate | trigger | rewrite |
 * |---|---|---|
 * | `distinct-grain-lift` | `RETURN DISTINCT x.p` while the human query dedups the node | `WITH DISTINCT x RETURN x.p` |
 * | `list-projection-unwind` | a schema `list[...]` property is projected directly | `UNWIND x.p AS prop RETURN prop` |
 * | `list-membership-in` | a schema list column is compared with `=`, `<>` or `CONTAINS` | `IN` / `NOT ... IN` |
 * | `top-k-case-compare` | two-element `IN [...]` with `ORDER BY ... LIMIT 1` | ordered pair `CASE WHEN` |
 * | `optional-match-guard` | a second `MATCH` drops rows with no match | `OPTIONAL MATCH` |
 * | `date-year-extract` | a `date` column is aggregated while the question asks for a year | append `.year` |
 * | `count-star-var` | `count(*)` and `count(x)` disagree | rewrite to the bound variable |
 * | `count-distinct-flag` | `count(x)` and `count(DISTINCT x)` disagree | add or drop `DISTINCT` |
 * | `schema-direction-flip` | an edge runs against its declared schema direction | reverse the arrow |
 *
 * A candidate's ceiling counts only failures whose other clauses already match the human query:
 * rewriting one clause cannot flip a sentence whose other clauses also disagree. The tool reports
 * the looser trigger and traversal counts beside the ceiling so a small ceiling is not mistaken for
 * a small bucket. When no single candidate clears 24 net wins, the round records
 * `no-preregistration`; when several would, the one-candidate rule retires the round.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CYPHERBENCH_GRAPHS, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase } from './cypherbench.js';
import { runIfEntry } from './entry.js';
import { constantsOf, edgesOf, residualOf } from './residual.js';
import { parseShardDetails } from './residual-ceiling.js';
import type { ShardDetail } from './residual-ceiling.js';
import { parseCypherBenchSchema } from './schema.js';
import type { BenchSchema } from './schema.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default cache holding the corpus, the seven schemas and the seven reading shards. */
export const DEFAULT_CACHE = resolve(ROOT, 'eval/.cache/cypherbench');

/** The graphs the released test set covers, in the order the corpus spells them. */
export const CLAUSE_GRAPHS = CYPHERBENCH_GRAPHS;

/** Net wins needed for +1.0pp of 2,348, the registered accuracy bar. */
export const BAR_NET_WINS = 24;

/** A relation endpoint pair as the schema declares it. */
export interface RelationEnd {
  readonly from: string;
  readonly to: string;
}

/** The schema facts a rewrite trigger may consult. */
export interface SchemaVocabulary {
  readonly listProps: ReadonlySet<string>;
  readonly dateProps: ReadonlySet<string>;
  readonly relationEnds: ReadonlyMap<string, RelationEnd>;
}

/** One clause-level feature a rewrite either ignores or preserves. */
export type ClauseKey =
  | 'edges'
  | 'aggregates'
  | 'projection'
  | 'where'
  | 'orderBy'
  | 'limit'
  | 'withDistinct'
  | 'returnDistinct'
  | 'optionalMatch'
  | 'unwindProps'
  | 'constants';

const CLAUSE_KEYS: readonly ClauseKey[] = [
  'edges',
  'aggregates',
  'projection',
  'where',
  'orderBy',
  'limit',
  'withDistinct',
  'returnDistinct',
  'optionalMatch',
  'unwindProps',
  'constants',
];

/** The comparable clause shape of one statement. */
export interface ClauseFeatures {
  readonly text: string;
  readonly edges: readonly string[];
  readonly aggregates: readonly string[];
  readonly projection: string;
  readonly where: string;
  readonly orderBy: string;
  readonly limit: string;
  readonly withDistinct: boolean;
  readonly returnDistinct: boolean;
  readonly optionalMatch: boolean;
  readonly unwindProps: readonly string[];
  readonly constants: readonly string[];
  readonly countDistinct: boolean;
  readonly countStar: boolean;
  readonly projectedListProps: readonly string[];
  readonly inList: readonly string[];
  readonly hasCaseWhen: boolean;
  readonly asksYear: boolean;
}

/** One failing question with the features of its predicted statement and the human query. */
export interface ClausePair {
  readonly qid: string;
  readonly pred: ClauseFeatures;
  readonly gold: ClauseFeatures;
  readonly vocabulary: SchemaVocabulary;
}

/** One rewrite candidate and its zero-call ceiling. */
export interface ClauseCandidate {
  readonly id: string;
  readonly mechanism: string;
  readonly ceiling: number;
  readonly bar: number;
  readonly clearsBar: boolean;
  readonly detail: Readonly<Record<string, number>>;
  readonly note: string;
}

/** The verdict the tool records for the round. */
export interface ClauseVerdict {
  readonly action: 'preregister' | 'no-preregistration';
  readonly candidate: string | null;
  readonly reason: string;
}

/** The full zero-call report. */
export interface ClauseReport {
  readonly questions: number;
  readonly failures: number;
  readonly structure: number;
  readonly candidates: readonly ClauseCandidate[];
  readonly unionCeiling: number;
  readonly verdict: ClauseVerdict;
}

/** The schema facts a rewrite trigger may consult, read from one released schema. */
export function vocabularyOf(schema: BenchSchema): SchemaVocabulary {
  const listProps = new Set<string>();
  const dateProps = new Set<string>();
  const record = (properties: Readonly<Record<string, string>>): void => {
    for (const [name, type] of Object.entries(properties)) {
      if (type.startsWith('list[')) listProps.add(name);
      if (type === 'date') dateProps.add(name);
    }
  };
  for (const entity of schema.entities) record(entity.properties);
  for (const relation of schema.relations) record(relation.properties);
  const relationEnds = new Map<string, RelationEnd>();
  for (const relation of schema.relations) {
    relationEnds.set(relation.label, { from: relation.subj_label, to: relation.obj_label });
  }
  return { listProps, dateProps, relationEnds };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Backticks out, whitespace collapsed. The bare spelling compare every clause on. */
function tidy(statement: string): string {
  return statement.replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

/** Alias names removed from property paths and `AS` labels, so `m.a` and `n.a` compare equal. */
function aliasFree(text: string): string {
  return text
    .replace(/(?<![\w.])([A-Za-z_][A-Za-z0-9_]*)(?=\s*\.)/g, 'v')
    .replace(/\bAS\s+[A-Za-z_][A-Za-z0-9_]*/gi, 'AS x')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Alias-free spelling with the leading `v.` marker dropped from property paths. */
function withoutAlias(text: string): string {
  return aliasFree(text).replace(/\bv\./g, '.');
}

function aggregatesOf(text: string): readonly string[] {
  const found: string[] = [];
  const pattern = /\b(count|sum|avg|min|max)\s*\(\s*(distinct\s+)?((?:[^()]|\([^()]*\))*)\)/gi;
  for (const match of text.matchAll(pattern)) {
    const fn = (match[1] as string).toLowerCase();
    const distinct = match[2] === undefined ? '' : '(d)';
    const argument = withoutAlias((match[3] as string).toLowerCase());
    found.push(`${fn}${distinct}(${argument})`);
  }
  return found.sort();
}

function returnBodyOf(text: string): string {
  const match = /\bRETURN\s+([\s\S]*)$/i.exec(text);
  if (match === null) return '';
  let body = match[1] as string;
  const stop = /\b(?:ORDER\s+BY|LIMIT|SKIP|UNION)\b/i.exec(body);
  if (stop !== null) body = body.slice(0, stop.index);
  return withoutAlias(body.replace(/\bDISTINCT\b/i, ''));
}

function whereOf(text: string): string {
  const match = /\bWHERE\s+([\s\S]*?)(?=\bWITH\b|\bRETURN\b|\bMATCH\b|\bOPTIONAL\b|$)/i.exec(text);
  return match === null ? '' : withoutAlias(match[1] as string);
}

function orderByOf(text: string): string {
  const match = /\bORDER\s+BY\s+([\s\S]*?)(?=\bLIMIT\b|\bSKIP\b|\bUNION\b|$)/i.exec(text);
  return match === null ? '' : withoutAlias(match[1] as string);
}

function unwindPropsOf(text: string): readonly string[] {
  return [...text.matchAll(/\bUNWIND\s+[A-Za-z_][A-Za-z0-9_]*\.(\w+)\s+AS/gi)]
    .map((match) => match[1] as string)
    .sort();
}

function projectedListPropsOf(projection: string, listProps: ReadonlySet<string>): readonly string[] {
  return [...listProps]
    .filter((prop) => new RegExp(`\\.${escapeRegExp(prop)}\\b`).test(projection))
    .sort();
}

function inListOf(text: string): readonly string[] {
  const values: string[] = [];
  for (const match of text.matchAll(/\bIN\s*\[([^\]]*)\]/gi)) {
    values.push(...constantsOf(match[1] as string));
  }
  return values.sort();
}

/** Extract the comparable clause shape of one statement. */
export function clauseFeatures(
  statement: string,
  question: string,
  vocabulary: SchemaVocabulary,
): ClauseFeatures {
  const text = tidy(statement);
  const projection = returnBodyOf(text);
  return {
    text,
    edges: edgesOf(statement),
    aggregates: aggregatesOf(text),
    projection,
    where: whereOf(text),
    orderBy: orderByOf(text),
    limit: /\bLIMIT\s+(\d+)/i.exec(text)?.[1] ?? '',
    withDistinct: /\bWITH\s+DISTINCT\b/i.test(text),
    returnDistinct: /\bRETURN\s+DISTINCT\b/i.test(text),
    optionalMatch: /\bOPTIONAL\s+MATCH\b/i.test(text),
    unwindProps: unwindPropsOf(text),
    constants: [...constantsOf(text)].sort(),
    countDistinct: /\bcount\s*\(\s*distinct/i.test(text),
    countStar: /\bcount\s*\(\s*\*\s*\)/i.test(text),
    projectedListProps: projectedListPropsOf(projection, vocabulary.listProps),
    inList: inListOf(text),
    hasCaseWhen: /\bCASE\s+WHEN\b/i.test(text),
    asksYear: /\byear\b/i.test(question),
  };
}

function agrees(a: ClauseFeatures, b: ClauseFeatures, ignore: readonly ClauseKey[]): boolean {
  return CLAUSE_KEYS.every((key) =>
    ignore.includes(key) || JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

/** One rule as the tool evaluates it: trigger, traversal, and the ceiling condition. */
interface RuleSpec {
  readonly id: string;
  readonly mechanism: string;
  readonly note: string;
  readonly trigger: (pair: ClausePair) => boolean;
  readonly traversal: (pair: ClausePair) => boolean;
  readonly flip: (pair: ClausePair) => boolean;
}

interface ParsedEdge {
  readonly a: string;
  readonly arrow: '->' | '<-' | '-';
  readonly type: string;
  readonly b: string;
}

function parseEdge(edge: string): ParsedEdge {
  const match = /^(.+?)(->|<-|-)\[([^\]]+)\](.+)$/.exec(edge) as RegExpExecArray;
  return {
    a: match[1] as string,
    arrow: match[2] as '->' | '<-' | '-',
    type: match[3] as string,
    b: match[4] as string,
  };
}

function undirected(edges: readonly string[]): string {
  return edges
    .map((edge) => {
      const parsed = parseEdge(edge);
      const [left, right] = [parsed.a, parsed.b].sort();
      return `${left}|${parsed.type}|${right}`;
    })
    .sort()
    .join(' ');
}

/** Whether the predicted edges run against a schema-declared direction while the human query does not. */
function schemaDirectionMismatch(pred: readonly string[], gold: readonly string[], vocabulary: SchemaVocabulary): boolean {
  let found = false;
  for (const edge of pred) {
    const parsed = parseEdge(edge);
    if (parsed.arrow === '-') continue;
    const end = vocabulary.relationEnds.get(parsed.type);
    if (end === undefined || end.from === end.to) continue;
    const source = parsed.arrow === '->' ? parsed.a : parsed.b;
    const target = parsed.arrow === '->' ? parsed.b : parsed.a;
    const violates = source !== end.from || target !== end.to;
    if (!violates) continue;
    const matching = gold.some((entry) => {
      const other = parseEdge(entry);
      if (other.type !== parsed.type) return false;
      const otherSource = other.arrow === '->' ? other.a : other.arrow === '<-' ? other.b : null;
      const otherTarget = other.arrow === '->' ? other.b : other.arrow === '<-' ? other.a : null;
      return otherSource === end.from && otherTarget === end.to;
    });
    if (matching) found = true;
  }
  return found;
}

function existsListProjection(pair: ClausePair): boolean {
  return [...pair.vocabulary.listProps]
    .some((prop) => pair.pred.projectedListProps.includes(prop)
      && !pair.pred.unwindProps.includes(prop)
      && pair.gold.unwindProps.includes(prop));
}

function existsListComparison(pair: ClausePair): boolean {
  const { pred, gold, vocabulary } = pair;
  return [...vocabulary.listProps].some((prop) => {
    const escaped = escapeRegExp(prop);
    const compares = new RegExp(`\\.${escaped}\\s*(?:=|<>|CONTAINS)\\s*'`, 'i').test(`${pred.where} ${pred.text}`);
    const membership = new RegExp(`(?:NOT\\s+)?'[^']*'\\s+IN\\s+(?:v)?\\.${escaped}\\b`, 'i').test(gold.where);
    return compares && membership;
  });
}

function existsDateYear(pair: ClausePair): boolean {
  const { pred, gold, vocabulary } = pair;
  return [...vocabulary.dateProps].some((prop) =>
    new RegExp(`\\.${escapeRegExp(prop)}(?!\\.year)\\b`).test(pred.text)
    && new RegExp(`\\.${escapeRegExp(prop)}\\.year\\b`).test(gold.text));
}

/** The nine rewrite candidates, priced on the structure failures alone. */
function ruleSpecs(): readonly RuleSpec[] {
  const sameEdges = (pair: ClausePair): boolean =>
    JSON.stringify(pair.pred.edges) === JSON.stringify(pair.gold.edges);
  return [
    {
      id: 'distinct-grain-lift',
      mechanism: 'Lift RETURN DISTINCT alias.prop to WITH DISTINCT alias RETURN alias.prop.',
      note: 'Only a failure whose remaining clauses already agree with the human query can flip.',
      trigger: (pair) =>
        pair.pred.returnDistinct && pair.gold.withDistinct && !pair.gold.returnDistinct,
      traversal: sameEdges,
      flip: (pair) =>
        pair.pred.returnDistinct && pair.gold.withDistinct && !pair.gold.returnDistinct
        && agrees(pair.pred, pair.gold, ['withDistinct', 'returnDistinct']),
    },
    {
      id: 'list-projection-unwind',
      mechanism: 'Unwind a projected schema list property into one row per element.',
      note: 'The trigger is schema-typed, so a scalar property can never be unwound by mistake.',
      trigger: existsListProjection,
      traversal: sameEdges,
      flip: (pair) =>
        existsListProjection(pair)
        && agrees(pair.pred, pair.gold, ['projection', 'unwindProps', 'withDistinct', 'returnDistinct']),
    },
    {
      id: 'list-membership-in',
      mechanism: "Rewrite a list-column comparison to IN / NOT 'value' IN column.",
      note: 'Requires a schema list property and the same constants on both sides.',
      trigger: existsListComparison,
      traversal: sameEdges,
      flip: (pair) =>
        existsListComparison(pair) && agrees(pair.pred, pair.gold, ['where']),
    },
    {
      id: 'top-k-case-compare',
      mechanism: 'Rewrite a two-element IN list ordered LIMIT 1 into a CASE WHEN pair comparison.',
      note: 'The two constants and the ordered column must already agree with the human query.',
      trigger: (pair) =>
        pair.pred.limit === '1' && pair.pred.inList.length === 2
        && pair.pred.orderBy !== '' && pair.gold.hasCaseWhen,
      traversal: sameEdges,
      flip: (pair) =>
        pair.pred.limit === '1' && pair.pred.inList.length === 2
        && pair.pred.orderBy !== '' && pair.gold.hasCaseWhen
        && agrees(pair.pred, pair.gold, [
          'projection', 'where', 'orderBy', 'limit', 'withDistinct', 'returnDistinct', 'aggregates',
        ]),
    },
    {
      id: 'optional-match-guard',
      mechanism: 'Turn a second MATCH over a bound alias into OPTIONAL MATCH so zero-match rows stay.',
      note: 'Agreement ignores projection because the count alias differs between the two texts.',
      trigger: (pair) => pair.gold.optionalMatch && !pair.pred.optionalMatch,
      traversal: sameEdges,
      flip: (pair) =>
        pair.gold.optionalMatch && !pair.pred.optionalMatch
        && agrees(pair.pred, pair.gold, [
          'projection', 'where', 'withDistinct', 'returnDistinct', 'optionalMatch', 'aggregates',
        ]),
    },
    {
      id: 'date-year-extract',
      mechanism: 'Append .year when a date column is aggregated and the question asks for a year.',
      note: 'The question token gates the rewrite; the schema type confirms the column.',
      trigger: (pair) => pair.pred.asksYear && existsDateYear(pair),
      traversal: sameEdges,
      flip: (pair) =>
        pair.pred.asksYear && existsDateYear(pair)
        && agrees(pair.pred, pair.gold, ['aggregates', 'projection']),
    },
    {
      id: 'count-star-var',
      mechanism: 'Rewrite count(*) to count(bound alias), or the reverse.',
      note: 'Requires a single bound alias; the bucket is empty on the frozen reading.',
      trigger: (pair) => pair.pred.countStar !== pair.gold.countStar,
      traversal: sameEdges,
      flip: (pair) =>
        pair.pred.countStar !== pair.gold.countStar
        && agrees(pair.pred, pair.gold, ['aggregates', 'projection']),
    },
    {
      id: 'count-distinct-flag',
      mechanism: 'Add or drop DISTINCT inside a count aggregate.',
      note: 'Only a failure whose other clauses agree can flip from the flag alone.',
      trigger: (pair) => pair.pred.countDistinct !== pair.gold.countDistinct,
      traversal: sameEdges,
      flip: (pair) =>
        pair.pred.countDistinct !== pair.gold.countDistinct
        && agrees(pair.pred, pair.gold, ['aggregates', 'projection']),
    },
    {
      id: 'schema-direction-flip',
      mechanism: 'Reverse an edge whose arrow runs against its declared schema direction.',
      note: 'Symmetric relations (same label on both ends) carry no schema direction and are skipped.',
      trigger: (pair) => schemaDirectionMismatch(pair.pred.edges, pair.gold.edges, pair.vocabulary),
      traversal: (pair) => undirected(pair.pred.edges) === undirected(pair.gold.edges),
      flip: (pair) =>
        schemaDirectionMismatch(pair.pred.edges, pair.gold.edges, pair.vocabulary)
        && undirected(pair.pred.edges) === undirected(pair.gold.edges)
        && agrees(pair.pred, pair.gold, ['edges']),
    },
  ];
}

/** Price every rewrite candidate over the structure-failure pairs. */
export function clauseCandidates(pairs: readonly ClausePair[]): readonly ClauseCandidate[] {
  const specs = ruleSpecs();
  const rows = specs.map((rule) => {
    const triggered = pairs.filter(rule.trigger);
    const traversal = triggered.filter(rule.traversal);
    const flips = triggered.filter(rule.flip);
    const ids = new Set(flips.map((pair) => pair.qid));
    return {
      candidate: {
        id: rule.id,
        mechanism: rule.mechanism,
        ceiling: flips.length,
        bar: BAR_NET_WINS,
        clearsBar: flips.length >= BAR_NET_WINS,
        detail: {
          triggered: triggered.length,
          sameTraversal: traversal.length,
          flips: flips.length,
        },
        note: rule.note,
      },
      ids,
    };
  });
  const union = new Set<string>();
  for (const row of rows) for (const id of row.ids) union.add(id);
  const totalFlips = rows.reduce((sum, row) => sum + row.candidate.ceiling, 0);
  const unionTriggered = pairs.filter((pair) => specs.some((rule) => rule.trigger(pair))).length;
  const unionTraversal = pairs.filter((pair) =>
    specs.some((rule) => rule.trigger(pair) && rule.traversal(pair))).length;
  const normaliser: ClauseCandidate = {
    id: 'clause-normaliser',
    mechanism: 'Apply every deterministic clause rewrite whose trigger matches the predicted statement.',
    ceiling: union.size,
    bar: BAR_NET_WINS,
    clearsBar: union.size >= BAR_NET_WINS,
    detail: {
      triggered: unionTriggered,
      sameTraversal: unionTraversal,
      flips: union.size,
      rules: specs.length,
      overlap: totalFlips - union.size,
    },
    note: 'The pipeline fires independent triggers; overlap counts failures two rules would both rewrite.',
  };
  return [...rows.map((row) => row.candidate), normaliser];
}

/** One candidate clearing the bar is a pre-registration; zero or several is not. */
export function verdictOf(candidates: readonly ClauseCandidate[]): ClauseVerdict {
  const clearing = candidates.filter((one) => one.clearsBar);
  if (clearing.length === 1) {
    const chosen = clearing[0] as ClauseCandidate;
    return {
      action: 'preregister',
      candidate: chosen.id,
      reason: `Only ${chosen.id} has a zero-call ceiling of ${String(chosen.ceiling)} against the ${String(BAR_NET_WINS)}-net-win bar.`,
    };
  }
  if (clearing.length > 1) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `More than one candidate clears the bar (${clearing.map((one) => one.id).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  return {
    action: 'no-preregistration',
    candidate: null,
    reason: `No clause rewrite clears the ${String(BAR_NET_WINS)}-net-win bar on this zero-call census; no arm is pre-registered and no dispatch is requested.`,
  };
}

function structurePairs(cacheDir: string): { pairs: ClausePair[]; questions: number; failures: number } {
  const corpus = parseCypherBench(readFileSync(join(cacheDir, 'test.json'), 'utf8'));
  const gold = new Map<string, CypherBenchCase>(corpus.cases.map((one) => [one.qid, one]));
  const pairs: ClausePair[] = [];
  let questions = 0;
  let failures = 0;
  for (const graph of CLAUSE_GRAPHS) {
    const schema = parseCypherBenchSchema(readFileSync(join(cacheDir, `${graph}_schema.json`), 'utf8'));
    const vocabulary = vocabularyOf(schema);
    const details: readonly ShardDetail[] = parseShardDetails(
      readFileSync(join(cacheDir, `real-${graph}.json`), 'utf8'),
      `${graph} shard`,
    );
    for (const detail of details) {
      questions += 1;
      if (detail.outcome === 'passed') continue;
      if (!['failed', 'rejected', 'unexecutable'].includes(detail.outcome)) {
        throw new Error(`question ${detail.qid} has an outcome this census does not know: ${detail.outcome}`);
      }
      const found = gold.get(detail.qid);
      if (found === undefined) {
        throw new Error(`the corpus holds no question ${detail.qid}, so its statement has nothing to be compared with`);
      }
      failures += 1;
      if (detail.query === undefined) continue;
      if (residualOf(detail.query, found.gold).kind !== 'structure') continue;
      pairs.push({
        qid: detail.qid,
        pred: clauseFeatures(detail.query, found.question, vocabulary),
        gold: clauseFeatures(found.gold, found.question, vocabulary),
        vocabulary,
      });
    }
  }
  return { pairs, questions, failures };
}

/** Read the cache and build the full report. */
export function analyse(cacheDir: string = DEFAULT_CACHE): ClauseReport {
  const { pairs, questions, failures } = structurePairs(cacheDir);
  const specs = ruleSpecs();
  const candidates = clauseCandidates(pairs);
  const unionCeiling = pairs.filter((pair) => specs.some((rule) => rule.flip(pair))).length;
  return {
    questions,
    failures,
    structure: pairs.length,
    candidates,
    unionCeiling,
    verdict: verdictOf(candidates),
  };
}

/** One line per candidate, in the order they are priced. */
export function formatCandidates(report: ClauseReport): readonly string[] {
  return report.candidates.map((one) =>
    `candidate ${one.id}: ceiling ${String(one.ceiling)} / bar ${String(one.bar)} `
    + `(${one.clearsBar ? 'clears' : 'below bar'}); triggered ${String(one.detail.triggered)}, `
    + `same traversal ${String(one.detail.sameTraversal)}; ${one.mechanism}`);
}

/** The command line. */
export interface ClauseArgs {
  readonly cacheDir: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): ClauseArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--cache', '--out'].includes(flag)) {
      throw new Error(`clause-ceiling: bad argument '${String(flag)}' (usage: --cache <dir> --out <path>)`);
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  if (out === undefined) throw new Error('clause-ceiling: --out <path> is required');
  return { cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out };
}

export interface ClauseDeps {
  readonly log?: (line: string) => void;
}

/** The tool; returns zero on success. */
export function main(argv: readonly string[], deps: ClauseDeps = {}): number {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseArgs(argv);
  const report = analyse(args.cacheDir);
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  log(
    `clause-ceiling: ${String(report.failures)} failures of ${String(report.questions)} across `
    + `${String(CLAUSE_GRAPHS.length)} graphs; structure ${String(report.structure)}; union ceiling ${String(report.unionCeiling)}`,
  );
  for (const line of formatCandidates(report)) log(line);
  log(`verdict: ${report.verdict.action}; candidate ${String(report.verdict.candidate)}; ${report.verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
