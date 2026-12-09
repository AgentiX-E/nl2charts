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

/** An identifier as a generator writes one: backticked the way it quotes, or bare the way it is read. */
const IDENT = '(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)';

/** A node pattern: an optional variable, an optional label, an optional map. */
const NODE_PATTERN = new RegExp(`\\(\\s*(?:${IDENT})?\\s*(?::\\s*${IDENT})?\\s*(?:\\{[^{}]*\\})?\\s*\\)`, 'g');

/**
 * A relationship pattern: an optional variable, an optional type list, an optional map.
 *
 * The type list is a union: `[:draftedBy|playsFor]` names two types through the same endpoints, and
 * reading only the first one is the same defect as reading a label off a variable's name — a number
 * that is right about the text and wrong about the graph.
 */
const REL_PATTERN = new RegExp(
  `\\[\\s*(?:${IDENT})?\\s*(?::\\s*${IDENT}(?:\\s*\\|\\s*${IDENT})*)?\\s*(?:\\{[^{}]*\\})?\\s*\\]`,
  'g',
);

/**
 * The variable and the label of a node pattern, either of which may be absent.
 *
 * The backticks come off before the pattern is read, so one identifier has one spelling here and the
 * alternatives collapse into a single capture. A quoted name with a space inside it stops being an
 * identifier at that point, which is the reading this table wants: `(\`first name\`)` is not a label
 * a vocabulary comparison should claim to recognise.
 */
function nodePartsOf(text: string): { variable: string | null; label: string | null } {
  // The map is dropped first: `({name: 'x'})` has no label, and a scan over the whole pattern would
  // read `name` as one — which is what a first version did, on the one question that needed it.
  const bare = text.replace(/\{[^{}]*\}/, ' ').replace(/`/g, '');
  const variable = /^\(\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(bare);
  const label = /:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(bare);
  return { variable: variable === null ? null : variable[1]!, label: label === null ? null : label[1]! };
}

/** The relationship types a bracket names, sorted, or an empty list when it names none. */
function typesOf(text: string): readonly string[] {
  const bare = text.replace(/\{[^{}]*\}/, ' ').replace(/`/g, '');
  const found = new RegExp(`:\\s*(${IDENT}(?:\\s*\\|\\s*${IDENT})*)`).exec(bare);
  if (found === null) return [];
  return found[1]!
    .split('|')
    .map((type) => type.trim())
    .sort();
}

/**
 * The pattern shape of a statement: the node labels and relationship types, in the order written.
 *
 * This is deliberately not the statement. Two statements that traverse the same graph in the same
 * order can still differ in what they project, aggregate or deduplicate — and the difference between
 * "the traversal is wrong" and "the traversal is right and the answer is shaped wrong" is the whole
 * question a census over a *first* reason cannot answer.
 *
 * An unlabelled node contributes nothing, and a bare `[x]` is a variable rather than a type, for the
 * same reason: the shape is the vocabulary a statement names, and an unnamed thing names none.
 */
export function shapeOf(statement: string): string {
  const masked = maskOf(statement);
  const nodes = [...masked.matchAll(NODE_PATTERN)]
    .map((match) => nodePartsOf(match[0]).label)
    .filter((label) => label !== null);
  const types = [...masked.matchAll(REL_PATTERN)].flatMap((match) => {
    const named = typesOf(match[0]);
    return named.length === 0 ? ['_'] : named;
  });
  // Sets rather than sequences. The order a statement writes its patterns in does not change what it
  // traverses, and two rewrites that do not change the answer do change the order: `EXISTS { MATCH
  // (n)-[:playsFor]->(t:Team) }` names the anchor node a second time, and `MATCH (a),(b)` is one
  // pattern split in two. A text comparison would call all three a different traversal.
  return `${[...new Set(nodes)].sort().join(',')}|${[...new Set(types)].sort().join(',')}`;
}

/** A node or relationship pattern, positioned so the two can be paired into edges. */
interface PatternToken {
  readonly kind: 'node' | 'relationship';
  readonly start: number;
  readonly end: number;
  readonly variable: string | null;
  readonly label: string | null;
  readonly types: readonly string[];
}

function patternTokensOf(masked: string): readonly PatternToken[] {
  const tokens: PatternToken[] = [];
  for (const match of masked.matchAll(NODE_PATTERN)) {
    const { variable, label } = nodePartsOf(match[0]);
    const start = match.index as number;
    tokens.push({ kind: 'node', start, end: start + match[0].length, variable, label, types: [] });
  }
  for (const match of masked.matchAll(REL_PATTERN)) {
    const start = match.index as number;
    const bare = match[0].replace(/\{[^{}]*\}/, ' ').replace(/`/g, '');
    const variable = /^\[\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(bare);
    tokens.push({
      kind: 'relationship',
      start,
      end: start + match[0].length,
      variable: variable === null ? null : variable[1]!,
      label: null,
      types: typesOf(match[0]),
    });
  }
  return tokens.sort((left, right) => left.start - right.start);
}

/** The name an anchor contributes to an edge: its own label, the label written for it, or none. */
function anchorOf(token: PatternToken, labelOf: ReadonlyMap<string, string>): string {
  if (token.label !== null) return token.label;
  if (token.variable === null) return '_';
  return labelOf.get(token.variable) ?? '_';
}

/**
 * The edges a statement traverses, as `left -[type]-> right` with every anchor named.
 *
 * A label is a fact about a place in the statement, not about the bracket that repeats the anchor:
 * `MATCH (n:Player)-[:playsFor]->(t:Team) MATCH (t)` writes one label and one bare variable. The map
 * built here is therefore one label per variable for the *whole* statement, not a scope — that is a
 * weaker definition than `labelLookup` gives in `ai`, and it is the weaker one on purpose: a scope
 * costs a branch analysis per statement, and this table is a census over 69 of them. What it costs
 * is stated rather than hidden: a variable carrying two labels in two scopes resolves to the last,
 * and the edge then reads as the same traversal when it is not. On the 69 residuals of round 316
 * that collision does not occur once (checked, zero), so on this corpus the weaker map is exact.
 *
 * An anchor that names nothing stays `_`, which is the direction that cannot flatter the census: a
 * statement that leaves its anchor unlabelled reads as a different traversal, not as the same one.
 */
export function edgesOf(statement: string): readonly string[] {
  const masked = maskOf(statement);
  const tokens = patternTokensOf(masked);
  const labelOf = new Map<string, string>();
  for (const token of tokens) {
    if (token.kind === 'node' && token.variable !== null && token.label !== null) {
      labelOf.set(token.variable, token.label);
    }
  }
  const edges: string[] = [];
  for (let index = 1; index < tokens.length - 1; index += 1) {
    const relationship = tokens[index] as PatternToken;
    const left = tokens[index - 1] as PatternToken;
    const right = tokens[index + 1] as PatternToken;
    if (relationship.kind !== 'relationship' || left.kind !== 'node' || right.kind !== 'node') continue;
    const before = masked.slice(left.end, relationship.start).trim();
    const after = masked.slice(relationship.end, right.start).trim();
    // A relationship bracket sits between two dashes. Anything else in brackets — a list literal, a
    // column list, an index — is not an edge, and counting it as one would invent a traversal.
    if (!before.endsWith('-') || !after.startsWith('-')) continue;
    const arrow = before.endsWith('<-') ? '<-' : after.startsWith('->') ? '->' : '-';
    const types = relationship.types.length === 0 ? ['_'] : relationship.types;
    for (const type of types) {
      edges.push(`${anchorOf(left, labelOf)}${arrow}[${type}]${anchorOf(right, labelOf)}`);
    }
  }
  return edges.sort();
}

/**
 * How many items the last projection returns, or `0` when the statement has no `RETURN`.
 *
 * Counted on the masked copy so a comma inside a literal is not a column, and stopped at the first
 * top-level `ORDER BY` / `LIMIT` / `SKIP` / `UNION`, because those are not projections. A column that
 * exists only to order the answer is the most common way a statement returns one column too many.
 */
export function projectionOf(statement: string): number {
  const masked = maskOf(statement);
  const at = masked.toUpperCase().lastIndexOf('RETURN ');
  if (at === -1) return 0;
  let depth = 0;
  let end = masked.length;
  for (let index = at + 7; index < masked.length; index += 1) {
    const char = masked[index] as string;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (depth === 0 && /^(?:ORDER\s+BY|LIMIT|SKIP|UNION)\b/i.test(masked.slice(index, index + 8))) {
      end = index;
      break;
    }
  }
  const body = masked.slice(at + 7, end).trim();
  if (body === '') return 0;
  let items = 1;
  depth = 0;
  for (const char of body) {
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) items += 1;
  }
  return items;
}

/** The statement with the text inside its literals blanked, so structure is read and data is not. */
function maskOf(statement: string): string {
  return statement.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, (literal) => ' '.repeat(literal.length));
}

/** One kind's rows, counted by whether the traversal and the projection agree with the human query. */
export interface SubShapeRow {
  readonly kind: ResidualKind;
  readonly total: number;
  /**
   * Statements naming the same labels and relationship types as the human query.
   *
   * Coarse on purpose: it says the statement is talking about the same parts of the graph, not that
   * it joins them the same way. The finer instrument — the edges as `left -[type]-> right`, with an
   * unlabelled anchor resolved to the label the statement writes for it — is `edgesOf`, and it is
   * the third table rather than a column here, because a set of labels and a set of edges answer two
   * different questions and putting them side by side would invite reading them as one.
   */
  readonly sameShape: number;
  /** Statements that return more columns than the human query does. */
  readonly wider: number;
}

/**
 * The census again, asking of each kind what it is made of.
 *
 * Kinds are ordered by what can be proven first, so the last two collect everything the constants
 * and the vocabulary do not explain — which makes a kind a *bucket*, not a diagnosis. A reader who
 * takes `distinct` as "27 questions that needed `DISTINCT`" will buy a prompt sentence for 27 and
 * find that 24 of them traverse the graph differently from the human query.
 */
export function subShapesOf(reading: ResidualReading, corpus: ResidualCorpus): readonly SubShapeRow[] {
  const gold = new Map(corpus.cases.map((item) => [item.qid, item.gold]));
  const counts = new Map<ResidualKind, { total: number; sameShape: number; wider: number }>();
  for (const detail of reading.details) {
    if (detail.outcome === 'passed' || detail.query === undefined) continue;
    const human = gold.get(detail.qid);
    if (human === undefined) throw new Error(`the corpus holds no question ${detail.qid}, so its statement has nothing to be compared with`);
    const kind = residualOf(detail.query, human).kind;
    const row = counts.get(kind) ?? { total: 0, sameShape: 0, wider: 0 };
    row.total += 1;
    if (shapeOf(detail.query) === shapeOf(human)) row.sameShape += 1;
    if (projectionOf(detail.query) > projectionOf(human)) row.wider += 1;
    counts.set(kind, row);
  }
  return RESIDUAL_KINDS.filter((kind) => counts.has(kind)).map((kind) => ({
    kind,
    ...(counts.get(kind) as { total: number; sameShape: number; wider: number }),
  }));
}

/**
 * The sub-shape table: for each kind, how much of it a traversal repair could even reach.
 *
 * `same shape` is the column that decides whether the kind is a diagnosis. A kind whose statements
 * almost never share the human query's traversal is a bucket of shapes the census could not name,
 * and the work it asks for is a better instrument rather than a prompt sentence.
 */
export function formatSubShapes(graph: string, rows: readonly SubShapeRow[]): string {
  const ordered = [...rows].sort((left, right) => right.total - left.total || RESIDUAL_KINDS.indexOf(left.kind) - RESIDUAL_KINDS.indexOf(right.kind));
  const lines = [
    `${graph}: what each shape is made of — the vocabulary a statement shares with the human query, and a projection that is wider`,
    '',
    '| shape | total | same vocabulary | wider projection |',
    '|---|---:|---:|---:|',
  ];
  for (const row of ordered) lines.push(`| \`${row.kind}\` | ${row.total} | ${row.sameShape} | ${row.wider} |`);
  return lines.join('\n');
}

/** One kind's rows, counted by whether the statements traverse the human query's edges. */
export interface EdgeShapeRow {
  readonly kind: ResidualKind;
  readonly total: number;
  /**
   * Questions where neither statement traverses an edge.
   *
   * Not a courtesy column. Two statements that start from a single labelled node have no traversals
   * to compare, so counting them as agreeing would fill the next column with questions that cannot
   * disagree — and a kind that looks like a traversal class on the strength of its edgeless members
   * is the same defect as a rate without a coordinate.
   */
  readonly edgeless: number;
  /** Statements whose edges, with every anchor named, are the human query's edges. */
  readonly sameEdges: number;
  /** Of those, the statements that also return the same number of columns. */
  readonly sameProjection: number;
  /** Statements that traverse something else, or the same edges in another direction. */
  readonly different: number;
}

/**
 * The census one level down: for each kind, did the statement traverse the graph the way the human
 * query did?
 *
 * This is the table that decides whether a kind's name is a description of the work. `structure` says
 * the constants and the vocabulary agree; it does not say the *edges* agree, and the difference is
 * the difference between "the model walks the wrong path" and "the model walks the right path and
 * then groups, sorts or cuts it into a different answer".
 */
export function edgeShapesOf(reading: ResidualReading, corpus: ResidualCorpus): readonly EdgeShapeRow[] {
  const gold = new Map(corpus.cases.map((item) => [item.qid, item.gold]));
  const counts = new Map<ResidualKind, { total: number; edgeless: number; sameEdges: number; sameProjection: number; different: number }>();
  for (const detail of reading.details) {
    if (detail.outcome === 'passed' || detail.query === undefined) continue;
    const human = gold.get(detail.qid);
    if (human === undefined) throw new Error(`the corpus holds no question ${detail.qid}, so its statement has nothing to be compared with`);
    const kind = residualOf(detail.query, human).kind;
    const row = counts.get(kind) ?? { total: 0, edgeless: 0, sameEdges: 0, sameProjection: 0, different: 0 };
    row.total += 1;
    const mine = edgesOf(detail.query);
    const theirs = edgesOf(human);
    if (mine.length === 0 && theirs.length === 0) {
      row.edgeless += 1;
    } else if (mine.join(' ') === theirs.join(' ')) {
      row.sameEdges += 1;
      if (projectionOf(detail.query) === projectionOf(human)) row.sameProjection += 1;
    } else {
      row.different += 1;
    }
    counts.set(kind, row);
  }
  return RESIDUAL_KINDS.filter((kind) => counts.has(kind)).map((kind) => ({
    kind,
    ...(counts.get(kind) as { total: number; edgeless: number; sameEdges: number; sameProjection: number; different: number }),
  }));
}

/**
 * The third table, printed under the other two.
 *
 * The width column is here because of what the second table showed: a kind whose statements share
 * the vocabulary *and* the edges *and* the number of columns is not a shape problem at all. Whatever
 * separates those statements from the human query lives after the traversal — in what the rows are
 * grouped by, whether a list is unwound, whether a match is optional — and that is a different
 * sentence in a prompt, bought for a different number of questions.
 */
export function formatEdgeShapes(graph: string, rows: readonly EdgeShapeRow[]): string {
  const ordered = [...rows].sort((left, right) => right.total - left.total || RESIDUAL_KINDS.indexOf(left.kind) - RESIDUAL_KINDS.indexOf(right.kind));
  const lines = [
    `${graph}: what each shape is made of, one level down — the edges a statement traverses, with its anchors named`,
    '',
    '| shape | total | no edges in either | same edges | same edges, same width | different edges |',
    '|---|---:|---:|---:|---:|---:|',
  ];
  for (const row of ordered) {
    lines.push(`| \`${row.kind}\` | ${row.total} | ${row.edgeless} | ${row.sameEdges} | ${row.sameProjection} | ${row.different} |`);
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
  const own =
    cases === undefined
      ? corpus
      : { cases: cases.filter((item) => item.graph === reading.graph).map((item) => ({ qid: item.qid, gold: item.gold_cypher })) };
  const census = censusOf(reading, own);
  log(formatCensus(census));
  // A kind is the first thing that can be proven, not the only thing wrong. The second table says how
  // much of each kind a traversal repair could even reach, which is what separates "27 questions
  // needed `DISTINCT`" from "27 questions were filed under `DISTINCT`". The third asks the same
  // question of the edges, which is the only version of it that says *traversal* and means it.
  if (census.rows.length > 0) {
    log(formatSubShapes(reading.graph, subShapesOf(reading, own)));
    log(formatEdgeShapes(reading.graph, edgeShapesOf(reading, own)));
  }
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
