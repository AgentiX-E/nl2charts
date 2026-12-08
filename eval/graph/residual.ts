/**
 * The residual, counted instead of sampled.
 *
 * Round 314's reading answered 178 of `nba`'s 270 questions, and the document that reported it said
 * of the other 92: *"sampling shows three kinds, of which 69 of 74 failing queries contain a
 * capitalised multi-word constant"*. That sentence had no artifact behind it — the runner stores one
 * statement per failing question, and nobody had read all 92. A sample presented as a census is the
 * same defect as a rate without a coordinate: it cannot be wrong in a way anyone can see.
 *
 * This module turns the statement the runner already stores into the count. It compares the
 * statement that ran with the human query for the same `qid` and names the difference it can prove
 * from those two texts alone:
 *
 * | kind | what the two statements say |
 * |---|---|
 * | `no-statement` | there is no statement to compare: the pipeline refused before writing one |
 * | `constant` | one binds a constant the other does not |
 * | `case` | every differing constant differs only in case |
 * | `edge-property` | the human query constrains a relationship's own column and the statement reads none |
 * | `distinct` | the human query deduplicates and the statement does not |
 * | `structure` | none of the above: the shape differs for a reason these two texts do not name |
 *
 * ## Why the order is the mechanism
 *
 * The kinds are checked in the order above, and a question lands in the first that applies. A
 * question that both misspells a constant and omits a `DISTINCT` is `case`, because fixing the case
 * is a precondition for the `DISTINCT` mattering at all: the statement returns nothing, so what it
 * would have returned twice is not observable. Reading the table as "case is the biggest class"
 * therefore means "case is the biggest class *among the reasons a statement can be wrong first*",
 * which is the only claim the comparison supports.
 *
 * ## What this is not
 *
 * It is not a judgement about the model. A `structure` row says the two statements differ in a way
 * the constants and the graph's own vocabulary do not explain; it does not say the model was wrong
 * about the data, and it does not say the answer would agree if the shape were fixed. It is a count
 * of shapes, and its job is to decide what to read next.
 */
import { readFileSync } from 'node:fs';
import { runIfEntry } from './entry.js';

/** The six shapes a failing question falls into, in the order they are checked. */
export const RESIDUAL_KINDS = [
  'no-statement',
  'constant',
  'case',
  'edge-property',
  'distinct',
  'structure',
] as const;

export type ResidualKind = (typeof RESIDUAL_KINDS)[number];

/** The outcomes the runner records for a question that did not pass. */
export type ResidualOutcome = 'failed' | 'rejected' | 'unexecutable';

/** One failing question, as the artifact records it. */
export interface ResidualDetail {
  readonly qid: string;
  readonly outcome: string;
  readonly query?: string;
}

/** The part of a reading this module reads. A whole `RealReading` satisfies it. */
export interface ResidualReading {
  readonly graph: string;
  readonly details: readonly ResidualDetail[];
}

/** What a corpus has to answer: one human query per `qid`. */
export interface ResidualCorpus {
  readonly cases: readonly { readonly qid: string; readonly gold: string }[];
}

/** One classified question: the kind, the sentence that proves it, and the pair it compared. */
export interface Residual {
  readonly qid: string;
  readonly outcome: ResidualOutcome;
  readonly kind: ResidualKind;
  readonly evidence: string;
  readonly statement?: string;
}

/** A constant pair that differs only in case — the row a recasing repair would have to earn. */
export interface CasePair {
  readonly written: string;
  readonly stored: string;
}

/**
 * The text inside a Cypher literal, with its escapes decoded.
 *
 * Two statements that name the same award should compare equal whether one wrote `'L\'Équipe'` and
 * the other `"L'Équipe"`. Before this, an escaped constant read as a *different* constant, which is
 * the wrong defect: it would send a reader to the prompt's escaping rather than to the value. Only
 * the escapes the dialect defines for a literal are decoded; anything else is left as written,
 * because guessing at `\d` would be inventing a decoding the engine does not do.
 */
export function unquoteLiteral(raw: string): string {
  return raw.replace(/\\(['"\\])/g, '$1');
}

/**
 * Every string constant a statement binds, as text.
 *
 * A regex rather than a parser, for the reason the value linker gives: the statements being compared
 * are one line of generated Cypher, and the constants are what a reader can see. Backticked
 * identifiers are not literals and are skipped by requiring a quote character.
 */
export function constantsOf(statement: string): readonly string[] {
  const found: string[] = [];
  // The whole match minus its quotes, rather than a capture group: a pattern with two groups has a
  // third state — neither matched — that cannot happen and would be a branch no test can reach.
  for (const match of statement.matchAll(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g)) {
    found.push(unquoteLiteral(match[0].slice(1, -1)));
  }
  return found;
}

/** The columns the human query reads off a relationship, e.g. `r0.start_year`. */
export function edgeColumnsOf(statement: string): readonly string[] {
  return [...statement.matchAll(/\br\d+\.(\w+)/g)].map((match) => match[1] as string);
}

/**
 * Whether a statement reads a column at all, whatever it called the variable holding it.
 *
 * The human query's relationship variables are machine-generated (`r0`, `r1`), but a generated
 * statement names its own (`r`, `rel`, or none at all). Asking "does the statement mention
 * `.start_year`" is therefore the only form of the question that both sides can answer — and it errs
 * towards crediting the statement, which is the direction a taxonomy that sends a reader somewhere
 * should err: a column the statement does read is never reported as missing.
 */
function readsColumn(statement: string, column: string): boolean {
  const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\.\\s*\`?${escaped}\`?\\b`).test(statement);
}

/**
 * How one failing question differs from the human query, in the order the kinds are listed.
 *
 * The comparison is deliberately made of facts a reader can check by looking at the two statements:
 * the set of constants, whether a relationship's own column is read, whether the rows are
 * deduplicated. Nothing here consults the answer, the store, or the model.
 */
export function residualOf(statement: string | undefined, gold: string): { kind: ResidualKind; evidence: string } {
  if (statement === undefined || statement.trim() === '') {
    return { kind: 'no-statement', evidence: 'the pipeline refused before writing a statement' };
  }
  const written = constantsOf(statement);
  const human = constantsOf(gold);
  const humanSet = new Set(human);
  const folded = new Set(human.map((value) => value.toLowerCase()));
  // A cast's type name is a string in the statement and is not a value a question can bind:
  // `CAST(substring(x, 1, 4), 'INT64') < 2019` reads as "the statement binds 'INT64'", which is true
  // of the text and false of the claim. One question in the first census was exactly this.
  // One level of nesting, because `CAST(substring(x, 1, 4), 'INT64')` is the shape a generated
  // statement writes: the argument is itself a call, and a pattern that stopped at the first `)`
  // would see no cast at all and count the type name as a constant — which is what the first version
  // did, on the one question that needed it.
  const casts = new Set(
    [...statement.matchAll(/\bCAST\s*\((?:[^()]|\([^()]*\))*,\s*'([^']*)'\s*\)/gi)].map((match) => match[1] as string),
  );
  const extra = written.filter((value) => !casts.has(value) && !humanSet.has(value) && !folded.has(value.toLowerCase()));
  if (extra.length > 0) {
    return {
      kind: 'constant',
      evidence: `the statement binds ${quote(extra[0] as string)}, which the human query does not`,
    };
  }
  const missing = human.filter((value) => !written.some((own) => own.toLowerCase() === value.toLowerCase()));
  if (missing.length > 0) {
    return {
      kind: 'constant',
      evidence: `the human query binds ${quote(missing[0] as string)}, which the statement does not`,
    };
  }
  const pairs = casePairs(written, humanSet);
  if (pairs.length > 0) {
    const first = pairs[0] as CasePair;
    return { kind: 'case', evidence: `${quote(first.written)} where the human query writes ${quote(first.stored)}` };
  }
  const edge = edgeColumnsOf(gold);
  const unconstrained = edge.find((column) => !readsColumn(statement, column));
  if (unconstrained !== undefined) {
    return {
      kind: 'edge-property',
      evidence: `the human query constrains the relationship column ${unconstrained}, which the statement does not`,
    };
  }
  if (/distinct/i.test(gold) && !/distinct/i.test(statement)) {
    return { kind: 'distinct', evidence: 'the human query deduplicates before it projects' };
  }
  return { kind: 'structure', evidence: 'the constants and the vocabulary agree; the shape does not' };
}

/** Constants that differ only in case, paired with the spelling the human query uses. */
function casePairs(written: readonly string[], human: ReadonlySet<string>): readonly CasePair[] {
  const byFolded = new Map<string, string>();
  for (const value of human) {
    const key = value.toLowerCase();
    if (!byFolded.has(key)) byFolded.set(key, value);
  }
  const pairs: CasePair[] = [];
  for (const value of written) {
    if (human.has(value)) continue;
    const stored = byFolded.get(value.toLowerCase());
    if (stored !== undefined) pairs.push({ written: value, stored });
  }
  return pairs;
}

function quote(value: string): string {
  return `'${value}'`;
}

/** One kind's counts, split by the outcome that produced them. */
export interface CensusRow {
  readonly kind: ResidualKind;
  readonly failed: number;
  readonly rejected: number;
  readonly unexecutable: number;
  readonly total: number;
  /** The first question of this kind, so the count can be argued with rather than believed. */
  readonly example: Residual;
}

export interface Census {
  readonly graph: string;
  readonly questions: number;
  readonly rows: readonly CensusRow[];
  readonly total: number;
}

/**
 * Every failing question of a reading, classified, and counted by kind and by outcome.
 *
 * A `qid` the corpus does not hold is a refusal rather than a skipped row: a census over a reading
 * scored against another corpus would compare statements with the wrong human queries, and the
 * table would look perfectly reasonable while meaning nothing.
 */
export function censusOf(reading: ResidualReading, corpus: ResidualCorpus): Census {
  const gold = new Map(corpus.cases.map((item) => [item.qid, item.gold]));
  const counts = new Map<ResidualKind, { failed: number; rejected: number; unexecutable: number; example: Residual }>();
  let total = 0;
  for (const detail of reading.details) {
    if (detail.outcome === 'passed') continue;
    const statement = gold.get(detail.qid);
    if (statement === undefined) {
      throw new Error(`the corpus holds no question ${detail.qid}, so its statement has nothing to be compared with`);
    }
    const outcome = detail.outcome as ResidualOutcome;
    if (outcome !== 'failed' && outcome !== 'rejected' && outcome !== 'unexecutable') {
      throw new Error(`question ${detail.qid} has an outcome this census does not know: ${detail.outcome}`);
    }
    const classified = residualOf(detail.query, statement);
    const residual: Residual = {
      qid: detail.qid,
      outcome,
      kind: classified.kind,
      evidence: classified.evidence,
      ...(detail.query === undefined ? {} : { statement: detail.query }),
    };
    // `example` is written once and never replaced: the first question of a kind is the one whose
    // receipt goes in the table, and a later one would silently change what the table argues with.
    const row = counts.get(classified.kind) ?? { failed: 0, rejected: 0, unexecutable: 0, example: residual };
    row[outcome] += 1;
    counts.set(classified.kind, row);
    total += 1;
  }
  const rows: CensusRow[] = RESIDUAL_KINDS.filter((kind) => counts.has(kind)).map((kind) => {
    const row = counts.get(kind) as { failed: number; rejected: number; unexecutable: number; example: Residual };
    return {
      kind,
      failed: row.failed,
      rejected: row.rejected,
      unexecutable: row.unexecutable,
      total: row.failed + row.rejected + row.unexecutable,
      example: row.example,
    };
  });
  return { graph: reading.graph, questions: reading.details.length, rows, total };
}

/**
 * The census as a markdown table, with the largest class first and one receipt per class.
 *
 * Ordered by count rather than by kind because the table is read to decide what to work on next,
 * and the order the kinds are *checked* in is already fixed by `residualOf` (and pinned by a test).
 * Printing that order here would confuse the two: one is a mechanism, the other is a workload.
 */
export function formatCensus(census: Census): string {
  if (census.rows.length === 0) {
    return `${census.graph}: all ${census.questions} questions passed, so there is no residual to count`;
  }
  const ordered = [...census.rows].sort((left, right) => right.total - left.total || RESIDUAL_KINDS.indexOf(left.kind) - RESIDUAL_KINDS.indexOf(right.kind));
  const lines = [
    `${census.graph}: ${census.total} of ${census.questions} questions did not pass, in ${ordered.length} shapes`,
    '',
    '| shape | failed | rejected | unexecutable | total | first receipt |',
    '|---|---:|---:|---:|---:|---|',
  ];
  for (const row of ordered) {
    lines.push(`| \`${row.kind}\` | ${row.failed} | ${row.rejected} | ${row.unexecutable} | ${row.total} | ${row.example.qid}: ${row.example.evidence} |`);
  }
  return lines.join('\n');
}

export interface ResidualArgs {
  readonly reading: string;
  readonly corpus: string;
}

export function parseResidualArgs(argv: readonly string[]): ResidualArgs {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const reading = value('--reading');
  const corpus = value('--corpus');
  if (reading === undefined || corpus === undefined) throw new Error('--reading and --corpus are required');
  return { reading, corpus };
}

/**
 * The CLI, which exists so a dispatch can print its own diagnosis.
 *
 * A reading that cannot say why it missed is a reading whose next round starts from a sample. This
 * runs on the artifact the same job just wrote, so the numbers in the log and the numbers in the
 * document are the same numbers, and neither depends on someone remembering to look.
 */
export function main(argv: readonly string[], log: (line: string) => void = (line) => console.log(line)): number {
  const args = parseResidualArgs(argv);
  const reading = JSON.parse(readFileSync(args.reading, 'utf8')) as ResidualReading;
  const corpus = JSON.parse(readFileSync(args.corpus, 'utf8')) as ResidualCorpus & { cases?: unknown };
  // The released corpus is a list of questions; a shard of it is the same list filtered by graph.
  const cases = Array.isArray(corpus) ? (corpus as readonly { qid: string; graph: string; gold_cypher: string }[]) : undefined;
  if (cases !== undefined) {
    const own = cases
      .filter((item) => item.graph === reading.graph)
      .map((item) => ({ qid: item.qid, gold: item.gold_cypher }));
    log(formatCensus(censusOf(reading, { cases: own })));
    return 0;
  }
  log(formatCensus(censusOf(reading, corpus)));
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
