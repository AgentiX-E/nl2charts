/**
 * New closed-form rewrite classes inside the post-normaliser CypherBench structure residual.
 *
 * Round 391 recounted the residual after the clause normaliser shipped: 331 of 2,348 questions
 * still fail, 217 of them `structure`, and the five previously priced candidate mechanisms are all
 * at most 7 net wins against the 24-win bar (two of them are closed levers). This tool asks the
 * next zero-call question: among those structure failures, are there *other* rewrite classes that
 * were never priced, and does any of them have the headroom to clear the bar before a single paid
 * call is requested?
 *
 * The tool replays the promoted clause rewrites over the seven frozen reading shards and keeps
 * every pre-clause failure whose post-normaliser statement is still classified as `structure`.
 * The frozen replay reading for the 44 gained questions is not stored per question, so this
 * population is a conservative superset of the 217 reported post-clause structure failures: each
 * count is therefore an upper bound on what the class could fix.
 *
 * Each class carries a `closedForm` flag. A class that needs the gold query's grouping to know what
 * to write (such as a missing `WITH`) is counted so the residual is described, but flagged as not a
 * closed-form rewrite and excluded from the verdict. Only a closed-form class with an upper bound
 * of at least 24 net wins can be pre-registered; zero or several leave the round with no
 * pre-registration.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CYPHERBENCH_GRAPHS, parseCypherBench } from './cypherbench.js';
import type { CypherBenchCorpus } from './cypherbench.js';
import { vocabularyOf } from './clause-ceiling.js';
import { applyClauseRewrites } from './clause-rewrite.js';
import { runIfEntry } from './entry.js';
import { recordedDetailsOf } from './clause-residual.js';
import { BAR_NET_WINS } from './residual-ceiling.js';
import type { ShardDetail } from './residual-ceiling.js';
import { residualOf } from './residual.js';
import { parseCypherBenchSchema } from './schema.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default cache holding the corpus, the seven schemas and the seven reading shards. */
export const DEFAULT_CACHE = resolve(ROOT, 'eval/.cache/cypherbench');

/** The graphs the released test set covers, in the order the corpus spells them. */
export const HEADROOM_GRAPHS = CYPHERBENCH_GRAPHS;

/** One pre-clause failing statement whose post-normaliser classification is still `structure`. */
export interface StructureStatement {
  readonly graph: string;
  readonly qid: string;
  readonly question: string;
  readonly statement: string;
  readonly gold: string;
}

/** One structural feature that could become a rewrite class. */
export interface HeadroomClass {
  readonly id: string;
  readonly mechanism: string;
  readonly closedForm: boolean;
  readonly ceiling: number;
  readonly bar: number;
  readonly clearsBar: boolean;
  readonly note: string;
}

export interface HeadroomVerdict {
  readonly action: 'preregister' | 'no-preregistration';
  readonly candidate: string | null;
  readonly reason: string;
}

export interface HeadroomReport {
  readonly parent: string;
  readonly structureStatements: number;
  readonly graphs: Readonly<Record<string, number>>;
  readonly classes: readonly HeadroomClass[];
  readonly verdict: HeadroomVerdict;
}

/** Whether a statement asks for an order or a row cap. */
export function hasOrderOrLimit(statement: string): boolean {
  return /\bORDER\s+BY\b/i.test(statement) || /\bLIMIT\s+\d+/i.test(statement);
}

/** The aggregate function names a statement calls, lowercased and sorted. */
export function aggregationsOf(statement: string): readonly string[] {
  return [...statement.matchAll(/\b(count|sum|avg|min|max|collect)\s*\(/gi)]
    .map((match) => (match[1] as string).toLowerCase())
    .sort();
}

/** Whether a statement composes subqueries with CALL or UNION. */
export function hasUnionOrCall(statement: string): boolean {
  return /\bCALL\s*\{|\bUNION\b/i.test(statement);
}

/** Whether a statement traverses a variable-length relationship pattern. */
export function hasVariableLength(statement: string): boolean {
  return /\[[^\]]*\*\s*\d*\s*(?:\.\.\s*\d*)?[^\]]*\]/.test(statement);
}

/** Whether a statement stages rows through a WITH clause. */
export function hasWith(statement: string): boolean {
  return /\bWITH\b/i.test(statement);
}

/** Whether a statement writes any reverse arrow. */
export function hasReverseArrow(statement: string): boolean {
  return /<-/.test(statement);
}

/** Whether a statement writes any forward arrow. */
export function hasForwardArrow(statement: string): boolean {
  return /->/.test(statement);
}

/**
 * Collect the post-normaliser structure statements from one graph's frozen shard.
 *
 * Only failed questions with a statement are candidates; a qid the corpus does not hold is a
 * refusal, because comparing it with no gold would silently drop a failure from the census.
 */
export function structureStatementsOf(
  graph: string,
  details: readonly ShardDetail[],
  corpus: CypherBenchCorpus,
  schemaText: string,
): readonly StructureStatement[] {
  const cases = new Map(corpus.cases.filter((one) => one.graph === graph).map((one) => [one.qid, one]));
  const vocabulary = vocabularyOf(parseCypherBenchSchema(schemaText));
  const out: StructureStatement[] = [];
  for (const detail of details) {
    if (detail.outcome === 'passed' || detail.query === undefined) continue;
    const bench = cases.get(detail.qid);
    if (bench === undefined) throw new Error(`${graph}: the corpus holds no question ${detail.qid}`);
    const post = applyClauseRewrites(detail.query, bench.question, vocabulary).query;
    if (residualOf(post, bench.gold).kind !== 'structure') continue;
    out.push({ graph, qid: detail.qid, question: bench.question, statement: post, gold: bench.gold });
  }
  return out;
}

function classOf(
  id: string,
  mechanism: string,
  closedForm: boolean,
  ceiling: number,
  note: string,
): HeadroomClass {
  return { id, mechanism, closedForm, ceiling, bar: BAR_NET_WINS, clearsBar: closedForm && ceiling >= BAR_NET_WINS, note };
}

/** Price each structural class over the collected statements. */
export function classesOf(records: readonly StructureStatement[]): readonly HeadroomClass[] {
  let orderLimitTrim = 0;
  let aggregateRewrite = 0;
  let unionCallRewrite = 0;
  let variableLengthGuard = 0;
  let withGrouping = 0;
  let directionMixed = 0;
  for (const record of records) {
    if (!hasOrderOrLimit(record.gold) && hasOrderOrLimit(record.statement)) orderLimitTrim += 1;
    const goldAggregates = aggregationsOf(record.gold).join(',');
    const statementAggregates = aggregationsOf(record.statement).join(',');
    if (goldAggregates !== '' && statementAggregates !== '' && goldAggregates !== statementAggregates) aggregateRewrite += 1;
    if (hasUnionOrCall(record.gold) && !hasUnionOrCall(record.statement)) unionCallRewrite += 1;
    if (hasVariableLength(record.statement) && !hasVariableLength(record.gold)) variableLengthGuard += 1;
    if (hasWith(record.gold) && !hasWith(record.statement)) withGrouping += 1;
    if (hasReverseArrow(record.statement) && hasForwardArrow(record.gold)) directionMixed += 1;
  }
  return [
    classOf(
      'order-limit-trim',
      'Strip an ORDER BY or LIMIT clause that the question never requested.',
      true,
      orderLimitTrim,
      'The edit is a closed-form suffix removal; the count is an upper bound over the post-normaliser structure statements.',
    ),
    classOf(
      'aggregate-rewrite',
      'Recompute the aggregate function from the aggregate word the question uses.',
      true,
      aggregateRewrite,
      'Only questions whose gold and statement both call aggregates with different function names are counted.',
    ),
    classOf(
      'union-call-rewrite',
      'Rewrite a missing CALL/UNION composition into the branch shape the human query uses.',
      false,
      unionCallRewrite,
      'Reconstructing the branches and grouping needs the gold query; not a gold-free closed-form edit.',
    ),
    classOf(
      'variable-length-guard',
      'Replace a variable-length traversal with a fixed one-hop pattern when the question names no depth.',
      true,
      variableLengthGuard,
      'The bound is checked against the question words; the edit is a local pattern replacement.',
    ),
    classOf(
      'with-grouping',
      'Insert the WITH grouping the human query stages before its final projection.',
      false,
      withGrouping,
      'The grouping keys cannot be reconstructed from the statement and question alone; recorded, not eligible.',
    ),
    classOf(
      'direction-normalise',
      'Flip reversed arrows to the direction the schema declares.',
      false,
      directionMixed,
      'Already a shipped rewrite inside the clause normaliser (schema-direction-flip); recorded only.',
    ),
  ];
}

/** Only a closed-form class clearing the bar counts toward pre-registration. */
export function headroomVerdictOf(classes: readonly HeadroomClass[]): HeadroomVerdict {
  const eligible = classes.filter((one) => one.closedForm && one.ceiling >= BAR_NET_WINS);
  if (eligible.length === 1) {
    const chosen = eligible[0] as HeadroomClass;
    return {
      action: 'preregister',
      candidate: chosen.id,
      reason: `Only ${chosen.id} is a closed-form class with an upper bound of ${String(chosen.ceiling)} against the ${String(BAR_NET_WINS)}-net-win bar.`,
    };
  }
  if (eligible.length > 1) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `More than one closed-form class clears the bar (${eligible.map((one) => one.id).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  const nonClosed = classes.filter((one) => !one.closedForm && one.ceiling >= BAR_NET_WINS);
  if (nonClosed.length > 0) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `Only non-closed-form classes reach the ${String(BAR_NET_WINS)}-net-win bar (${nonClosed.map((one) => one.id).join(', ')}); no gold-free closed-form candidate is pre-registered.`,
    };
  }
  return {
    action: 'no-preregistration',
    candidate: null,
    reason: `No closed-form class reaches the ${String(BAR_NET_WINS)}-net-win bar on the post-normaliser structure statements; no candidate is pre-registered.`,
  };
}

/** Read the cache and build the class report. */
export function analyseClauseHeadroom(cacheDir: string = DEFAULT_CACHE): HeadroomReport {
  const corpus = parseCypherBench(readFileSync(join(cacheDir, 'test.json'), 'utf8'));
  const records: StructureStatement[] = [];
  const graphs: Record<string, number> = {};
  for (const graph of HEADROOM_GRAPHS) {
    const recorded = recordedDetailsOf(readFileSync(join(cacheDir, `real-${graph}.json`), 'utf8'), `${graph} shard`);
    const details = recorded.map((one) => ({
      qid: one.qid,
      outcome: one.outcome,
      ...(one.statement === undefined ? {} : { query: one.statement }),
    }));
    const schemaText = readFileSync(join(cacheDir, `${graph}_schema.json`), 'utf8');
    const found = structureStatementsOf(graph, details, corpus, schemaText);
    graphs[graph] = found.length;
    records.push(...found);
  }
  const classes = classesOf(records);
  return {
    parent: 'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
    structureStatements: records.length,
    graphs,
    classes,
    verdict: headroomVerdictOf(classes),
  };
}

/** Parse `--cache <dir> --out <path>`. */
export function parseArgs(argv: readonly string[]): { readonly cacheDir: string; readonly out: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--cache', '--out'].includes(flag)) {
      throw new Error(`clause-headroom: bad argument '${String(flag)}' (usage: --cache <dir> --out <path>)`);
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  if (out === undefined) throw new Error('clause-headroom: --out <path> is required');
  return { cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out };
}

/** Format one class as a line a report can quote. */
export function formatClass(one: HeadroomClass): string {
  const form = one.closedForm ? 'closed-form' : 'not-closed-form';
  return `class ${one.id}: ceiling ${String(one.ceiling)} / bar ${String(one.bar)} (${one.clearsBar ? 'clears' : 'below bar'}; ${form})`;
}

/** Run the tool and write the JSON report. */
export function main(argv: readonly string[] = process.argv.slice(2), log: (line: string) => void = (line) => { console.log(line); }): number {
  const args = parseArgs(argv);
  const report = analyseClauseHeadroom(args.cacheDir);
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  log(`clause-headroom: ${String(report.structureStatements)} post-normaliser structure statements across ${String(Object.keys(report.graphs).length)} graphs`);
  for (const one of report.classes) log(formatClass(one));
  log(`verdict: ${report.verdict.action}; candidate ${report.verdict.candidate ?? 'null'}; ${report.verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
