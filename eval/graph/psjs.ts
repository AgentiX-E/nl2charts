/**
 * PSJS — does the query fetch the subgraph the question is about?
 *
 * This is the second column of the CypherBench leaderboard, and the only one that can see a change
 * execution accuracy is blind to: a semantic rerank that reorders or re-selects rows usually keeps
 * the answer and moves the `MATCH` pattern, and EX scores both the same. Ported from
 * `cypherbench/metrics/provenance_subgraph_jaccard_similarity.py` (megagonlabs/cypherbench, the
 * file the release names as the reference implementation), and the port is deliberately literal.
 *
 * Why literal: the number only means something next to the published one (gpt-4o-mini reads
 * EX 0.3143 / PSJS 0.4591 / executable 0.8739). A "cleaner" rewriter that named every node instead
 * of only the anonymous ones, or that kept an aliased `WITH` in the pattern, would produce a
 * different denominator and a number that cannot be placed beside those three. Every quirk kept
 * below is kept for that reason, and each has a test naming it.
 *
 * The metric: rewrite both statements to fetch the *provenance subgraph* — the set of nodes their
 * `MATCH` clauses bind — run both against the same store, and take the Jaccard index. Identity is
 * the engine's (`elementId` on Neo4j, `id` on Kuzu), so the Jaccard is over the nodes themselves,
 * not over names a template happened to choose.
 *
 * Two things this module does *not* do, because they belong to the caller:
 *
 * - it does not decide which statement represents a question — `eval/graph/real.ts` records the
 *   first pass's statement in the artifact and this module reads it back;
 * - it does not average a graph into the pool — `eval/graph/shard.ts` owns that arithmetic, and the
 *   pool's PSJS is Σ over questions / Σ questions, never a mean of seven means.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { casesForGraph, parseCypherBench, type CypherBenchCase } from './cypherbench.js';
import { runIfEntry } from './entry.js';
import type { EngineRows, Runner } from './fidelity.js';
import { openStore } from './store.js';

/* -------------------------------------------------------------------------------------------- */
/* The rewriting, ported clause for clause                                                       */
/* -------------------------------------------------------------------------------------------- */

/** Every clause header the reference implementation recognises, in its alternation order. */
const CLAUSE = /\b(MATCH|OPTIONAL MATCH|WHERE|RETURN|UNION|WITH|CREATE|SET|DELETE|MERGE|UNWIND|ORDER BY|LIMIT|SKIP|FOREACH|CALL|YIELD)\b/g;

/** A MATCH-level clause continues the pattern; anything else ends it. */
const CONTINUES = ['MATCH', 'OPTIONAL MATCH', 'WITH', 'WHERE'];

/**
 * Split a query into clauses, each carrying its own header.
 *
 * The `\b` on both sides is what keeps `n.returnValue` and `(n:Match)` out of the split — an
 * identifier that merely contains a keyword is not a clause boundary.
 */
export function splitIntoClauses(cypher: string): string[] {
  const starts: number[] = [];
  for (const match of cypher.matchAll(CLAUSE)) starts.push(match.index);
  return starts.map((start, index) => cypher.slice(start, starts[index + 1] ?? cypher.length).trim());
}

/**
 * Split a UNION into one query per branch.
 *
 * A `CALL { … UNION … }` block is split *inside* the braces: the subgraph of the whole call is the
 * union of its branches' subgraphs, and `RETURN *` attached to the outer query would miss them.
 * This is the case the reference implementation special-cases, and the reason its rewriter is 236
 * lines rather than 20.
 */
export function splitByUnion(cypher: string): string[] {
  if (!cypher.trim().startsWith('CALL')) {
    return cypher.split(/\bUNION\b/).map((part) => part.trim());
  }
  const inner = /CALL\s*\{(.*?)\}\s*(WITH|RETURN|WHERE|UNWIND)/s.exec(cypher);
  if (inner === null) return [cypher.trim()];
  // Group 1 always participates when the pattern matched — it is the body between the braces — so
  // there is no `?? ''` here: a fallback nothing can reach is a branch no test can cover.
  return (inner[1] as string).split(/\bUNION\b/).map((part) => part.trim());
}

/**
 * The MATCH prefix of a query — what the subgraph is read from — or `undefined` when it has none.
 *
 * An aliased `WITH` ends the prefix: after `WITH p AS q` the variables are new bindings, and a
 * `collect` over them would name nodes the pattern never bound. A bare `WITH` is carried forward as
 * `WITH *`, which re-states the same bindings and keeps the pattern legal.
 */
export function extractMatchCypher(cypher: string): string | undefined {
  if (!cypher.startsWith('MATCH')) return undefined;
  const kept: string[] = [];
  for (const clause of splitIntoClauses(cypher)) {
    if (!CONTINUES.some((keyword) => clause.startsWith(keyword))) break;
    if (clause.startsWith('WITH')) {
      if (clause.toLowerCase().includes(' as ')) break;
      kept.push('WITH *');
    } else {
      kept.push(clause);
    }
  }
  while (kept[kept.length - 1]?.startsWith('WITH') === true) kept.pop();
  return kept.join(' ');
}

/**
 * Give anonymous nodes and relationships a name, so they can be collected.
 *
 * Only anonymous ones: `(p:Player)` already has a name and giving it another would collect a
 * variable the pattern does not bind. The counters run across clauses so two clauses cannot collide,
 * and the node regex requires `(:` so a named node's property block is left byte-identical. A label
 * may be backtick-quoted, which is how this pipeline spells one when it cannot be sure the name is
 * not a reserved word; refusing to name such a node would drop it from the subgraph.
 */
export function addVariables(matchCypher: string): string {
  let nodes = 0;
  let relationships = 0;
  const clauses = splitIntoClauses(matchCypher).map((clause) => {
    if (!clause.startsWith('MATCH') && !clause.startsWith('OPTIONAL MATCH')) return clause;
    const withRelationships = clause.replace(/(\[)(:.*?)(\])/g, (_all, open: string, body: string, close: string) =>
      `${open}rtmp${relationships++}${body}${close}`);
    return withRelationships.replace(/(\(:)(`[^`]+`|[A-Za-z_]\w*)(\s*\{.*?\})?\)/g,
      (_all, _open: string, label: string, properties: string | undefined) =>
        `(ntmp${nodes++}:${label}${properties ?? ''})`);
  });
  return clauses.join(' ');
}

/** An identifier, bare or backtick-quoted. Neo4j accepts either for the same variable. */
const IDENTIFIER = '(?:`[^`]+`|[A-Za-z_]\\w*)';

/** The bare name of an identifier: the backticks stripped, everything else untouched. */
function unquote(identifier: string): string {
  return identifier.replace(/^`|`$/g, '');
}

/**
 * The node variables a MATCH clause binds, sorted and deduplicated, property blocks masked out.
 *
 * Backtick-quoted identifiers are recognised, and this is a deliberate departure from the reference
 * implementation's `\((\w+)`, which reads `` (`p`:`Person`) `` as binding nothing. The departure is
 * intent-preserving rather than tidy: the metric asks *which nodes the pattern fetches*, and a
 * variable spelled with backticks is the same variable. It does not change the denominator, and for
 * a statement with no backticks the output is byte-identical to the reference's — which is what the
 * comparability of the number rests on.
 *
 * The *spelling* is kept, not the bare name, because it is what the provenance query has to say:
 * `elementId(p)` and ``elementId(`p`)`` are the same variable to Neo4j, but only the second survives
 * a variable whose name is a reserved word. Deduplication is on the bare name, so one pattern that
 * spells a variable both ways is still one binding.
 */
export function nodeVariables(matchCypher: string): string[] {
  const masked = matchCypher.replace(/\{[^}]*\}/g, '{dummy}');
  const found = new Map<string, string>();
  for (const clause of splitIntoClauses(masked)) {
    if (!clause.startsWith('MATCH') && !clause.startsWith('OPTIONAL MATCH')) continue;
    for (const match of clause.matchAll(new RegExp(`\\((${IDENTIFIER})(?::[^)]*|\\))`, 'g'))) {
      const spelling = match[1];
      if (spelling !== undefined && !found.has(unquote(spelling))) found.set(unquote(spelling), spelling);
    }
  }
  return [...found.keys()].sort().map((name) => found.get(name) as string);
}

/** The relationship variables a MATCH clause binds, sorted and deduplicated. See `nodeVariables`. */
export function relationshipVariables(matchCypher: string): string[] {
  const found = new Map<string, string>();
  for (const clause of splitIntoClauses(matchCypher)) {
    if (!clause.startsWith('MATCH') && !clause.startsWith('OPTIONAL MATCH')) continue;
    for (const match of clause.matchAll(new RegExp(`-\\[(${IDENTIFIER})(?::|\\])`, 'g'))) {
      const spelling = match[1];
      if (spelling !== undefined && !found.has(unquote(spelling))) found.set(unquote(spelling), spelling);
    }
  }
  return [...found.keys()].sort().map((name) => found.get(name) as string);
}

/**
 * The `WITH` expression that collects a pattern's nodes.
 *
 * An empty list is legal — a pattern can bind no nodes at all (`MATCH ()` after the rewriter, a
 * branch whose only binding is a relationship) — and it must produce `[]` rather than an empty
 * string, because `WITH  AS elemIds` is a syntax error while `WITH [] AS elemIds` is a graph with
 * nothing in it. Kept as a function so that case is a test rather than a comment.
 */
export function collectExpr(variables: readonly string[], idOf: (variable: string) => string): string {
  if (variables.length === 0) return '[]';
  return variables.map((variable) => `collect(distinct ${idOf(variable)})`).join(' + ');
}

export interface ProvenanceOptions {
  /** The column the provenance query returns; two of them are unioned, so it must be unique per side. */
  readonly returnVar?: string;
  /** How this engine spells a node's identity. Neo4j: `elementId`, Kuzu: `id`. */
  readonly idOf?: (variable: string) => string;
}

/**
 * The provenance-subgraph query for one statement.
 *
 * The identity expression is the caller's because the two engines disagree: Neo4j has `elementId`,
 * Kuzu has `id` and returns a `{table, offset}` struct. Both are per-store identities, which is all
 * a Jaccard computed inside one store needs — and the artifact says which engine produced the
 * number, because the tie-break between them is that only one of them is the leaderboard's.
 */
export function provenanceCypher(cypher: string, options: ProvenanceOptions = {}): string {
  const returnVar = options.returnVar ?? 'elemId';
  const idOf = options.idOf ?? ((variable: string) => `elementId(${variable})`);
  const queries: string[] = [];
  for (const branch of splitByUnion(cypher)) {
    const match = extractMatchCypher(branch);
    if (match === undefined) continue;
    const named = addVariables(match);
    const nodes = nodeVariables(named);
    const collected = collectExpr(nodes, idOf);
    queries.push(`${named} WITH ${collected} AS elemIds UNWIND elemIds AS elemId RETURN elemId AS ${returnVar}`);
  }
  if (queries.length === 0) return `UNWIND [] AS elemId RETURN elemId AS ${returnVar}`;
  return queries.join(' UNION ');
}

/* -------------------------------------------------------------------------------------------- */
/* The arithmetic                                                                                */
/* -------------------------------------------------------------------------------------------- */

/**
 * Why a question scored what it scored.
 *
 * `exception` and `absent` are both zeros and both stay in the denominator, because the published
 * rate divides by every question: dropping the ones our dialect cannot rewrite, or the ones the
 * pipeline refused to answer, would raise the number by exactly the amount we are worst at.
 */
export const PSJS_OUTCOMES = ['identical', 'scored', 'exception', 'absent'] as const;

/** The four outcomes, as a value so the pool's census cannot spell a fifth. */
export type PsjsOutcome = typeof PSJS_OUTCOMES[number];

export interface PsjsScore {
  readonly value: number;
  readonly outcome: PsjsOutcome;
}

/** A value's identity as a set member. Kuzu's `{table, offset}` is not a string, so it is keyed as one. */
function keyOf(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

async function identitiesOf(statement: string, run: Runner, returnVar: string, options: ProvenanceOptions): Promise<Set<string>> {
  const rows: EngineRows = await run(provenanceCypher(statement, { ...options, returnVar }));
  // The provenance query returns exactly one column by construction (`UNWIND … RETURN elemId AS …`),
  // so the column is read by position. Reading it by the alias would make the metric depend on a
  // driver echoing the alias back, which is a property of the engine and not of the statement.
  const column = rows.columns[0] ?? returnVar;
  const keys = new Set<string>();
  for (const row of rows.rows) {
    const value = row[column];
    if (value !== undefined && value !== null) keys.add(keyOf(value));
  }
  return keys;
}

/**
 * The Jaccard index of two statements' provenance subgraphs.
 *
 * Identical text is one without a query, which is the reference implementation's shortcut and also
 * its only behaviour that avoids the engine entirely. A refusal from either side is **zero**, not a
 * skip: the published denominator is every question, so dropping the ones our dialect cannot
 * rewrite would inflate the rate by exactly the amount we are worst at.
 */
export async function psjsOf(
  pred: string,
  target: string,
  run: Runner,
  options: ProvenanceOptions = {},
): Promise<PsjsScore> {
  if (pred === target) return { value: 1, outcome: 'identical' };
  try {
    const expected = await identitiesOf(target, run, 'elemId1', options);
    const actual = await identitiesOf(pred, run, 'elemId2', options);
    const shared = [...expected].filter((key) => actual.has(key)).length;
    const union = new Set([...expected, ...actual]).size;
    return { value: union === 0 ? 0 : shared / union, outcome: 'scored' };
  } catch {
    return { value: 0, outcome: 'exception' };
  }
}

export interface PsjsSample {
  readonly qid: string;
  readonly psjs: number;
  readonly outcome: PsjsOutcome;
}

export interface PsjsRates {
  readonly psjs: number;
  readonly scored: number;
  readonly exceptions: number;
  readonly absent: number;
  readonly total: number;
  readonly identical: number;
}

/** The four numbers a reading needs, computed so that no denominator can drift from the paper's. */
export function psjsRates(samples: readonly PsjsSample[]): PsjsRates {
  const total = samples.length;
  const sum = samples.reduce((carried, sample) => carried + sample.psjs, 0);
  return {
    psjs: total === 0 ? 0 : sum / total,
    scored: samples.filter((sample) => sample.outcome === 'scored').length,
    exceptions: samples.filter((sample) => sample.outcome === 'exception').length,
    absent: samples.filter((sample) => sample.outcome === 'absent').length,
    total,
    identical: samples.filter((sample) => sample.outcome === 'identical').length,
  };
}

/* -------------------------------------------------------------------------------------------- */
/* Reading a dispatched artifact                                                                 */
/* -------------------------------------------------------------------------------------------- */

/** One question's record in a reading, as far as the subgraph column needs it. */
export interface ReadingDetail {
  readonly qid: string;
  /** The verdict the runner reached; `rejected` and `unexecutable` mean no statement was ever written. */
  readonly outcome?: string;
  /**
   * The first statement the pipeline produced — what the product would answer with — recorded for
   * every question, including the ones that passed. See `RealCaseDetail.statement` for why it is the
   * first *produced* rather than strictly the first pass's.
   */
  readonly statement?: string;
  /** A failing sample's statement, on an artifact written before `statement` existed. */
  readonly query?: string;
  /** A failing sample on a question that passed, same caveat. */
  readonly firstFailure?: { readonly query?: string };
}

/** The part of a reading this module reads: one statement per question, and which question. */
export interface ReadingLike {
  readonly graph?: string;
  readonly commit?: string;
  readonly arm?: string;
  readonly samples?: number;
  readonly cases: readonly { readonly qid: string }[];
  readonly details?: readonly ReadingDetail[];
}

/**
 * The statement a question was answered with, as the artifact records it.
 *
 * `statement` is the first statement the pipeline produced, recorded for every question including
 * the ones that passed — which is the change that made this metric computable at all, because a pass
 * used to be a count with no text. The fallbacks keep older artifacts readable: `query` is a failing
 * sample, and `firstFailure.query` is a failing sample on a question that passed, so both are honest
 * but only as *evidence about* the question rather than as its answer. Callers that care say which
 * they used.
 */
export function statementOf(detail: ReadingDetail): string | undefined {
  return detail.statement ?? detail.query ?? detail.firstFailure?.query;
}

export interface PsjsReadingOptions {
  readonly graph: string;
  readonly corpus: readonly CypherBenchCase[];
  readonly reading: ReadingLike;
  readonly run: Runner;
  readonly options?: ProvenanceOptions;
  readonly log?: (line: string) => void;
}

export interface PsjsReading {
  readonly graph: string;
  /**
   * The coordinate of the reading this was computed from, carried so a pool can refuse to mix two
   * dispatches. The three columns of the board have to come from one run: an EX read on one commit
   * beside a PSJS read on another is the same error as putting one column of an official row next
   * to a whole one of ours.
   */
  readonly commit?: string;
  readonly arm?: string;
  /** The number of passes the reading was taken with. Named `passes` because `samples` below is the
   * per-question score list, and two things called the same thing is how a pool divides by the wrong
   * number. */
  readonly passes?: number;
  readonly rates: PsjsRates;
  readonly samples: readonly PsjsSample[];
  /**
   * Questions the artifact cannot score at all, because it never recorded a statement for them and
   * the question was not a refusal either. Non-empty means the artifact predates `statement`, and a
   * rate over the rest would be a rate over a smaller population than the one it claims.
   */
  readonly missing: readonly string[];
}

/** Score one artifact against the released answers, question by question. */
export async function psjsOfReading(options: PsjsReadingOptions): Promise<PsjsReading> {
  const log = options.log ?? (() => undefined);
  const byQid = new Map((options.reading.details ?? []).map((detail) => [detail.qid, detail]));
  const samples: PsjsSample[] = [];
  const missing: string[] = [];
  for (const bench of options.corpus) {
    // The gold map is built from this corpus, so every question has one; `missing` is about the
    // artifact, which is the only side that can be short.
    const target = bench.gold;
    const detail = byQid.get(bench.qid);
    const pred = detail === undefined ? undefined : statementOf(detail);
    if (pred === undefined) {
      // A refusal is a zero, because the pipeline answering nothing fetched no subgraph. A pass with
      // no statement is not a zero — it is an artifact that cannot be asked the question, and it is
      // reported as missing so the caller can refuse the run instead of quietly shrinking it.
      if ((detail?.outcome ?? '') === 'rejected' || (detail?.outcome ?? '') === 'unexecutable') {
        samples.push({ qid: bench.qid, psjs: 0, outcome: 'absent' });
      } else {
        missing.push(bench.qid);
      }
      continue;
    }
    const score = await psjsOf(pred, target, options.run, options.options);
    samples.push({ qid: bench.qid, psjs: score.value, outcome: score.outcome });
  }
  const rates = psjsRates(samples);
  const coordinate = {
    ...(options.reading.commit === undefined || options.reading.commit === '' ? {} : { commit: options.reading.commit }),
    ...(options.reading.arm === undefined ? {} : { arm: options.reading.arm }),
    ...(options.reading.samples === undefined ? {} : { passes: options.reading.samples }),
  };
  log(`${options.graph}: PSJS ${rates.psjs.toFixed(4)} over ${rates.total} of ${options.corpus.length} questions`
    + ` (${rates.identical} identical, ${rates.scored} scored, ${rates.exceptions} refused, ${rates.absent} unanswered)`);
  if (missing.length > 0) {
    log(`  ${missing.length} question(s) carry no statement at all — this artifact predates the field`);
  }
  return { graph: options.graph, ...coordinate, rates, samples, missing };
}

/* -------------------------------------------------------------------------------------------- */
/* CLI                                                                                           */
/* -------------------------------------------------------------------------------------------- */

function argument(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

/**
 * `psjs --corpus test.json --reading real-nba.json --graph nba [--out psjs-nba.json]`
 *
 * The store is chosen the way `real.ts` chooses it — `NEO4J_PASSWORD` for the leaderboard's engine,
 * `--kg` for the in-process one — because the two produce different numbers and the difference is
 * exactly the dialect gap this repository reports rather than hides.
 */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const corpusPath = argument(argv, '--corpus');
  const readingPath = argument(argv, '--reading');
  const graph = argument(argv, '--graph');
  if (corpusPath === undefined || readingPath === undefined || graph === undefined) {
    log('usage: psjs --corpus test.json --reading real-nba.json --graph nba [--kg nba_simplekg.json]');
    return 2;
  }
  const corpus = parseCypherBench(readFileSync(corpusPath, 'utf8'));
  const cases = casesForGraph(corpus, graph);
  if (cases.length === 0) {
    log(`not a released graph: ${graph}`);
    return 2;
  }
  const reading = JSON.parse(readFileSync(readingPath, 'utf8')) as ReadingLike;
  const store = await openStore(argv, env, log);
  if (store === undefined) return 2;
  try {
    const result = await psjsOfReading({
      graph,
      corpus: cases,
      reading,
      run: store.run,
      ...(store.idOf === undefined ? {} : { options: { idOf: store.idOf } }),
      log,
    });
    const out = argument(argv, '--out');
    if (out !== undefined) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    // A rate over a population smaller than the corpus is the failure this repository keeps finding,
    // so the exit code is about the denominator and not about the number.
    return result.missing.length === 0 ? 0 : 1;
  } finally {
    await store.close();
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
