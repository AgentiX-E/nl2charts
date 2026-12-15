/**
 * What a query's predicate set says about the answer that used it.
 *
 * ## Why this exists
 *
 * `values-differ` holds 64 questions, and round 344 could say only that 58 of them "traverse a
 * different predicate set". That is the shape of the diff, not a mechanism. Two answers in that
 * bucket need opposite repairs: one dropped a condition the question stated, the other picked a
 * different property for the same noun. A rule written for the first does nothing for the second,
 * and — as round 343 measured to its cost — a rule written for a mechanism already covered by the
 * prompt does nothing at all. So the mechanism is counted before anything is bought.
 *
 * ## What it counts, and what it refuses to
 *
 * Three facts, all of them text facts about the statement:
 *
 * 1. **The predicate set**, compared as a set. A query that uses `:singer\#name` and one that uses
 *    `<http://valuenet/ontop/singer#name>` have the same predicate; a comparison that missed that
 *    would count spelling habits instead of property choices, and every answer would look wrong.
 * 2. **Which side is the subset**, when one is. "The answer dropped a predicate" and "the answer
 *    added one" are different failures: the first is a missing filter or hop, the second is an
 *    invented one.
 * 3. **What the dropped predicate was for**, read off the gold's own triple: a class assertion, a
 *    join to another variable, a literal-valued property, or a property path. An ontology cannot
 *    tell you this and the result set cannot either — only the triple that used the predicate can.
 *
 * It does **not** decide whether the answer is correct. `diagnose` owns that, and two definitions of
 * "correct" in one harness is how a census starts explaining a score it does not compute.
 *
 * ## Where the noise is, stated rather than hidden
 *
 * A value constraint written as `FILTER(?year = '2014')` is invisible here: there is no triple whose
 * object is the literal, so two answers that differ only in a filter's value compare `equal`. That
 * is deliberate — this module counts predicates — and it is why the report prints the `equal` row
 * inside the failing bucket rather than dropping it. The count of those questions is the count of
 * this census's blind spot, printed where a reader cannot mistake it for zero.
 *
 * A blank-node property list (`[ :p 1 ]`) has its own triples skipped: the shape does not occur in
 * this archive, and a wrong subject would be a worse error than a missing triple.
 */
import type { Statement } from './run.js';

/** The namespace every query in the published set is written against. */
const BASE_IRI = 'http://valuenet/ontop/';

/** One term of a triple pattern, as the query spelled it. */
export type Term =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'iri'; readonly iri: string }
  | { readonly kind: 'prefixed'; readonly prefix: string; readonly local: string }
  | { readonly kind: 'literal'; readonly text: string; readonly quoted: boolean };

/** One triple pattern, with its predicate as spelled and whether that spelling was a path. */
export interface Triple {
  readonly subject: Term;
  readonly predicate: Term;
  readonly object: Term;
  /** The predicate was a property path: `:a/:b`, `^:a`, `:a*`. */
  readonly path: boolean;
}

type Token =
  | { readonly t: 'term'; readonly term: Term }
  | { readonly t: 'punct'; readonly v: string }
  | { readonly t: 'op'; readonly v: string }
  | { readonly t: 'word'; readonly v: string };

const PUNCTUATION = new Set(['{', '}', '(', ')', '.', ';', ',', '[', ']']);
const OPERATORS = new Set(['/', '|', '^', '*', '+', '=', '!', '<>', '<', '>']);
/** Path operators that may follow a name without another name after them. */
const PATH_SUFFIX = new Set(['*', '+', '?']);
/** Path operators that join two names. */
const PATH_JOIN = new Set(['/', '|']);

/**
 * The words that are syntax rather than names.
 *
 * Only these are read as keywords; everything else in a word position is skipped as unrecognised
 * rather than guessed at. A census is a count, and a count that invented a subject out of the word
 * `WHERE` would be a count of something else.
 */
const KEYWORDS = new Set([
  'SELECT', 'WHERE', 'FILTER', 'OPTIONAL', 'UNION', 'MINUS', 'GRAPH', 'SERVICE', 'BIND', 'VALUES',
  'GROUP', 'ORDER', 'BY', 'LIMIT', 'OFFSET', 'HAVING', 'ASC', 'DESC', 'AS', 'DISTINCT', 'REDUCED',
  'PREFIX', 'BASE', 'FROM', 'NAMED', 'CONSTRUCT', 'DESCRIBE', 'ASK', 'EXISTS', 'NOT', 'IN', 'UNDEF',
  'STR', 'LANG', 'DATATYPE', 'IRI', 'COUNT', 'SUM', 'MIN', 'MAX', 'AVG', 'SAMPLE', 'SEPARATOR',
]);

/** The characters a prefixed name's local part may hold without an escape. */
function isLocalChar(char: string): boolean {
  return /[A-Za-z0-9_~%:-]/u.test(char);
}

function isNameStart(char: string): boolean {
  return /[A-Za-z_]/u.test(char);
}

/** A `\` escape inside a local name: the next character belongs to the name. */
function scanLocal(text: string, from: number): { local: string; end: number } {
  let local = '';
  let index = from;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '\\' && index + 1 < text.length) {
      local += text[index + 1] as string;
      index += 2;
      continue;
    }
    // A `.` is part of a name only when something name-like follows it; otherwise it ends the
    // statement. That is the grammar's rule, and it is also what stops `?s :p ?o .` from reading the
    // full stop into a variable.
    if (char === '.') {
      const next = text[index + 1];
      if (next !== undefined && isLocalChar(next)) {
        local += char;
        index += 1;
        continue;
      }
      break;
    }
    if (!isLocalChar(char)) break;
    local += char;
    index += 1;
  }
  return { local, end: index };
}

function tokenize(query: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < query.length) {
    const char = query[index] as string;
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === '#') {
      // A comment runs to the end of the line. An escaped `#` was consumed by `scanLocal`.
      const end = query.indexOf('\n', index);
      index = end === -1 ? query.length : end + 1;
      continue;
    }
    if (char === '<') {
      const close = query.indexOf('>', index);
      const stop = close === -1 ? query.length : close;
      tokens.push({ t: 'term', term: { kind: 'iri', iri: query.slice(index + 1, stop) } });
      index = close === -1 ? query.length : close + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const scanned = scanLiteral(query, index, char);
      tokens.push({ t: 'term', term: { kind: 'literal', text: scanned.text, quoted: true } });
      index = scanned.end;
      continue;
    }
    if ((char === '?' || char === '$') && index + 1 < query.length && /[A-Za-z0-9_]/u.test(query[index + 1] as string)) {
      let end = index + 1;
      while (end < query.length && /[A-Za-z0-9_]/u.test(query[end] as string)) end += 1;
      tokens.push({ t: 'term', term: { kind: 'var', name: query.slice(index + 1, end) } });
      index = end;
      continue;
    }
    if (char === ':' || (isNameStart(char) && prefixAhead(query, index) !== undefined)) {
      const prefix = char === ':' ? '' : (prefixAhead(query, index) as string);
      const local = scanLocal(query, index + prefix.length + 1);
      tokens.push({ t: 'term', term: { kind: 'prefixed', prefix, local: local.local } });
      index = local.end;
      continue;
    }
    const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(query.slice(index));
    if (number !== null) {
      tokens.push({ t: 'term', term: { kind: 'literal', text: number[0], quoted: false } });
      index += number[0].length;
      continue;
    }
    if (PUNCTUATION.has(char)) {
      tokens.push({ t: 'punct', v: char });
      index += 1;
      continue;
    }
    if (OPERATORS.has(char)) {
      tokens.push({ t: 'op', v: char });
      index += 1;
      continue;
    }
    if (isNameStart(char)) {
      let end = index;
      while (end < query.length && /[A-Za-z0-9_]/u.test(query[end] as string)) end += 1;
      tokens.push({ t: 'word', v: query.slice(index, end) });
      index = end;
      continue;
    }
    // Anything else — a stray `@`, a byte from a truncated write — is skipped rather than refused:
    // this parser is handed model output, and a throw would cost the whole table for one answer.
    index += 1;
  }
  return tokens;
}

/** The prefix a `name:` at this position declares, or `undefined` when the word is not one. */
function prefixAhead(text: string, from: number): string | undefined {
  let end = from;
  while (end < text.length && /[A-Za-z0-9_.-]/u.test(text[end] as string)) end += 1;
  return text[end] === ':' ? text.slice(from, end) : undefined;
}

function scanLiteral(text: string, from: number, quote: string): { text: string; end: number } {
  let value = '';
  let index = from + 1;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '\\' && index + 1 < text.length) {
      value += text[index + 1] as string;
      index += 2;
      continue;
    }
    if (char === quote) return { text: value, end: index + 1 };
    value += char;
    index += 1;
  }
  return { text: value, end: text.length };
}

interface Cursor {
  readonly tokens: readonly Token[];
  index: number;
}

function peek(cursor: Cursor): Token | undefined {
  return cursor.tokens[cursor.index];
}

function isPunct(cursor: Cursor, value: string): boolean {
  const token = peek(cursor);
  return token !== undefined && token.t === 'punct' && token.v === value;
}

function isOp(cursor: Cursor, value: string): boolean {
  const token = peek(cursor);
  return token !== undefined && token.t === 'op' && token.v === value;
}

/** Step over a balanced `open … close` pair, starting at the opening token. */
function skipBalanced(cursor: Cursor, open: string, close: string): void {
  if (!isPunct(cursor, open)) return;
  let depth = 0;
  while (cursor.index < cursor.tokens.length) {
    const token = cursor.tokens[cursor.index] as Token;
    if (token.t === 'punct' && token.v === open) depth += 1;
    else if (token.t === 'punct' && token.v === close) {
      depth -= 1;
      if (depth === 0) {
        cursor.index += 1;
        return;
      }
    }
    cursor.index += 1;
  }
}

function parseTerm(cursor: Cursor): Term | undefined {
  const token = peek(cursor);
  if (token === undefined) return undefined;
  if (token.t === 'term') {
    cursor.index += 1;
    return token.term;
  }
  if (token.t === 'punct' && token.v === '[') {
    // A blank-node property list: skipped whole. Its own triples are not counted — see the note at
    // the top — but the node itself has to be a term, or the enclosing triple would be lost too.
    skipBalanced(cursor, '[', ']');
    return { kind: 'var', name: '_:blank' };
  }
  if (token.t === 'punct' && token.v === '(') {
    skipBalanced(cursor, '(', ')');
    return undefined;
  }
  return undefined;
}

/** A predicate: one name, `a`, or the first name of a path. */
function parsePredicateName(cursor: Cursor): Term | undefined {
  const token = peek(cursor);
  if (token === undefined) return undefined;
  if (token.t === 'term' && (token.term.kind === 'iri' || token.term.kind === 'prefixed')) {
    cursor.index += 1;
    return token.term;
  }
  if (token.t === 'word' && token.v === 'a') {
    cursor.index += 1;
    return { kind: 'iri', iri: 'rdf:type' };
  }
  return undefined;
}

/** A property path, with every name in it. */
function parsePath(cursor: Cursor): { terms: readonly Term[]; path: boolean } {
  const terms: Term[] = [];
  let path = false;
  if (isOp(cursor, '^')) {
    cursor.index += 1;
    path = true;
  }
  const first = parsePredicateName(cursor);
  if (first === undefined) return { terms, path };
  terms.push(first);
  for (;;) {
    const token = peek(cursor);
    if (token === undefined) break;
    if (token.t === 'op' && (PATH_JOIN.has(token.v) || PATH_SUFFIX.has(token.v) || token.v === '^')) {
      cursor.index += 1;
      path = true;
      if (!PATH_JOIN.has(token.v) && token.v !== '^') continue;
      const next = parsePredicateName(cursor);
      if (next === undefined) break;
      terms.push(next);
      continue;
    }
    break;
  }
  return { terms, path };
}

/** The predicate-object list after one subject: commas repeat the object, semicolons the predicate. */
function parsePredicateObjectList(cursor: Cursor, out: Triple[], subject: Term): void {
  for (;;) {
    const path = parsePath(cursor);
    if (path.terms.length === 0) return;
    for (;;) {
      const object = parseTerm(cursor);
      if (object !== undefined) {
        for (const predicate of path.terms) out.push({ subject, predicate, object, path: path.path });
      }
      if (isPunct(cursor, ',')) {
        cursor.index += 1;
        continue;
      }
      break;
    }
    if (!isPunct(cursor, ';')) return;
    cursor.index += 1;
    const next = peek(cursor);
    // A trailing `;` before the end of the group is legal and states no further predicate. `]` is
    // not on the list because a blank-node property list is skipped whole before this runs, so this
    // parser never meets one — a branch for it would be a branch no input can reach.
    if (next === undefined || (next.t === 'punct' && (next.v === '.' || next.v === '}'))) return;
  }
}

function skipExpression(cursor: Cursor, out: Triple[]): void {
  if (isPunct(cursor, '(')) {
    skipBalanced(cursor, '(', ')');
    return;
  }
  const token = peek(cursor);
  if (token !== undefined && token.t === 'word' && (token.v.toUpperCase() === 'EXISTS' || token.v.toUpperCase() === 'NOT')) {
    cursor.index += 1;
    if (isPunct(cursor, '{')) {
      cursor.index += 1;
      // `EXISTS { … }` states triples the filter is about, and they are shown in the answer's own
      // text — a census that skipped them would report a `NOT EXISTS` guard as a predicate the
      // model never wrote.
      parseStatements(cursor, out);
    }
    return;
  }
  // An unknown shape: one token, so the caller always makes progress.
  cursor.index += 1;
}

function skipValues(cursor: Cursor): void {
  if (isPunct(cursor, '(')) skipBalanced(cursor, '(', ')');
  else if (parseTerm(cursor) === undefined) return;
  if (isPunct(cursor, '{')) skipBalanced(cursor, '{', '}');
}

/**
 * Every triple pattern in a group pattern, including the ones inside `OPTIONAL`, `UNION` and a
 * subquery, and none of the ones inside an expression.
 */
export function triplesOf(query: string): Triple[] {
  const cursor: Cursor = { tokens: tokenize(query), index: 0 };
  const out: Triple[] = [];
  // Start at the first group pattern: `PREFIX` declarations, `SELECT` and the projection are not
  // triples, and the walk would otherwise read a projected variable as a subject.
  while (cursor.index < cursor.tokens.length) {
    if (isPunct(cursor, '{')) {
      cursor.index += 1;
      parseStatements(cursor, out);
      return out;
    }
    cursor.index += 1;
  }
  return out;
}

/**
 * The statements of one group pattern.
 *
 * Progress is structural rather than asserted: every branch consumes at least one token before it
 * can loop, so there is no shape of malformed input — an operator where a subject belongs, a word
 * that is not syntax — that can spin. A `}` ends the block, `{` opens a nested one, and anything
 * else is a subject whose predicate-object list follows it.
 */
function parseStatements(cursor: Cursor, out: Triple[]): void {
  while (cursor.index < cursor.tokens.length) {
    const token = cursor.tokens[cursor.index] as Token;
    if (token.t === 'punct') {
      if (token.v === '}') {
        cursor.index += 1;
        return;
      }
      const nested = token.v === '{';
      cursor.index += 1;
      if (nested) parseStatements(cursor, out);
      continue;
    }
    if (token.t === 'word' && KEYWORDS.has(token.v.toUpperCase())) {
      parseKeyword(cursor, out);
      continue;
    }
    cursor.index += 1;
    if (token.t === 'term') parsePredicateObjectList(cursor, out, token.term);
  }
}

function parseKeyword(cursor: Cursor, out: Triple[]): void {
  const word = (peek(cursor) as { v: string }).v.toUpperCase();
  cursor.index += 1;
  switch (word) {
    case 'FILTER':
      skipExpression(cursor, out);
      return;
    case 'BIND':
      skipBalanced(cursor, '(', ')');
      return;
    case 'VALUES':
      skipValues(cursor);
      return;
    case 'OPTIONAL':
    case 'MINUS':
    case 'UNION':
      if (isPunct(cursor, '{')) {
        cursor.index += 1;
        parseStatements(cursor, out);
      }
      return;
    case 'GRAPH':
    case 'SERVICE':
      parseTerm(cursor);
      if (isPunct(cursor, '{')) {
        cursor.index += 1;
        parseStatements(cursor, out);
      }
      return;
    case 'SELECT':
      while (cursor.index < cursor.tokens.length && !isPunct(cursor, '{')) cursor.index += 1;
      if (isPunct(cursor, '{')) {
        cursor.index += 1;
        parseStatements(cursor, out);
      }
      return;
    default:
      // `WHERE`, `GROUP`, `ORDER`, `LIMIT`, `PREFIX` and the rest state no triples of their own.
      return;
  }
}

/** The prefixes a query declares, with the default one bound to the benchmark's own base. */
export function prefixMapOf(query: string): Map<string, string> {
  const map = new Map<string, string>([['', BASE_IRI]]);
  for (const match of query.matchAll(/\bprefix\s+([A-Za-z0-9_.-]*)\s*:\s*<([^>]*)>/giu)) {
    map.set(match[1] as string, match[2] as string);
  }
  return map;
}

/**
 * One predicate as a key both sides of a comparison can agree on.
 *
 * The benchmark's base IRI is stripped, so the corpus's `:singer\#name` and a model's
 * `<http://valuenet/ontop/singer#name>` are the same string. A prefix the statement never declared
 * is kept as spelled rather than resolved against a guess: `c:name` with no `PREFIX c:` above it is
 * a name the parser would refuse, and inventing a namespace for it would compare two answers as
 * agreeing when the second one does not run.
 */
export function keyOf(term: Term, prefixes: ReadonlyMap<string, string>): string | undefined {
  if (term.kind === 'iri') return term.iri.startsWith(BASE_IRI) ? term.iri.slice(BASE_IRI.length) : term.iri;
  if (term.kind === 'prefixed') {
    const namespace = prefixes.get(term.prefix);
    if (namespace === undefined) return `${term.prefix}:${term.local}`;
    const iri = `${namespace}${term.local}`;
    return iri.startsWith(BASE_IRI) ? iri.slice(BASE_IRI.length) : iri;
  }
  return undefined;
}

/** The distinct predicates a query uses, in the order it first uses them. */
export function predicateKeysOf(query: string, prefixes?: ReadonlyMap<string, string>): ReadonlySet<string> {
  const map = prefixes ?? prefixMapOf(query);
  const keys = new Set<string>();
  for (const triple of triplesOf(query)) {
    const key = keyOf(triple.predicate, map);
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/** How the two sides' predicate sets relate. */
export type GapKind = 'equal' | 'subset' | 'superset' | 'mixed';

/** What a predicate only the gold used was doing. */
export type MissingShape = 'class' | 'literal' | 'join' | 'path';

/** One predicate the answer dropped, and what the gold's triple said it was for. */
export interface ShapeRead {
  readonly predicate: string;
  readonly shape: MissingShape;
  /** The literal's text, when the shape is `literal`. */
  readonly literal?: string;
  /** Whether that literal's words appear in the question. Only set for a `literal`. */
  readonly stated?: boolean;
}

export interface ValueGap {
  readonly kind: GapKind;
  /** Predicates only the gold uses, in the order the gold first uses them. */
  readonly missing: readonly string[];
  /** Predicates only the answer uses, in the order the answer first uses them. */
  readonly extra: readonly string[];
  readonly shapes: readonly ShapeRead[];
  /** `extra` counted as substitutions: a property the answer chose instead of one of the gold's. */
  readonly substituted: readonly string[];
}

function shapeOf(predicate: string, gold: readonly Triple[], prefixes: ReadonlyMap<string, string>, question: string): ShapeRead {
  const triple = gold.find((candidate) => keyOf(candidate.predicate, prefixes) === predicate);
  if (predicate === 'rdf:type') return { predicate, shape: 'class' };
  // A path is checked before the object: `:a/:b` with a literal object is still a path, and the
  // repair for a path is not the repair for a literal.
  if (triple?.path === true) return { predicate, shape: 'path' };
  if (triple !== undefined && triple.object.kind === 'literal') {
    const literal = triple.object.text.trim().replace(/^["']|["']$/gu, '');
    return { predicate, shape: 'literal', literal, stated: statedInQuestion(literal, question) };
  }
  return { predicate, shape: 'join' };
}

/**
 * Whether a value the gold filters on is a value the question named.
 *
 * A word is looked for as a substring, because a question is not a schema: "volvo" and "Volvos" are
 * the same value and an English plural is not a spelling the model got wrong. A number is looked for
 * as a whole token, because `8` inside `1974` is not the number eight — and that distinction is the
 * difference between "the model dropped a value it was given" and "the model was asked to infer one".
 */
export function statedInQuestion(value: string, question: string): boolean {
  const normal = value.replace(/_/gu, ' ').toLowerCase().replace(/\s+/gu, ' ').trim();
  if (normal === '') return false;
  const text = question.replace(/_/gu, ' ').toLowerCase();
  if (/^-?\d+(?:\.\d+)?$/u.test(normal)) {
    const escaped = normal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`(?<![\\w.])${escaped}(?![\\w.])`, 'u').test(text);
  }
  return text.includes(normal);
}

/**
 * How an answer's predicate set relates to the gold's.
 *
 * `subset` means the answer used every predicate the gold did and no others — it is the gold's plan
 * with a constraint missing, and that is the only kind a prompt sentence about "answer what was
 * asked" could reach.
 */
export function valueGapOf(answer: string, gold: string, question: string): ValueGap {
  const prefixes = prefixMapOf(`${gold}\n${answer}`);
  const goldTriples = triplesOf(gold);
  const goldKeys = [...predicateKeysOf(gold, prefixes)];
  const answerKeys = [...predicateKeysOf(answer, prefixes)];
  const goldSet = new Set(goldKeys);
  const answerSet = new Set(answerKeys);
  const missing = goldKeys.filter((key) => !answerSet.has(key));
  const extra = answerKeys.filter((key) => !goldSet.has(key));
  const kind: GapKind = missing.length === 0
    ? (extra.length === 0 ? 'equal' : 'superset')
    : (extra.length === 0 ? 'subset' : 'mixed');
  return {
    kind,
    missing,
    extra,
    shapes: missing.map((predicate) => shapeOf(predicate, goldTriples, prefixes, question)),
    substituted: kind === 'mixed' ? extra : [],
  };
}

/** The relations of one population, by kind. */
export interface RelationCounts {
  readonly equal: number;
  readonly subset: number;
  readonly superset: number;
  readonly mixed: number;
}

export interface GapCensus {
  /** The answers the board counts correct, by relation. The `subset` row is the base rate. */
  readonly correct: RelationCounts;
  readonly failing: {
    readonly relations: RelationCounts;
    /** Dropped predicates by what the gold's triple said they were for. Counts predicates. */
    readonly missing: Readonly<Record<MissingShape, number>>;
    readonly literals: { readonly stated: number; readonly unstated: number };
    /** Predicates the answer used instead of one of the gold's, where it dropped nothing. */
    readonly substituted: number;
  };
}

export interface GapRow {
  readonly bucket: string;
  readonly gap: ValueGap;
}

const noRelations = (): { equal: number; subset: number; superset: number; mixed: number } =>
  ({ equal: 0, subset: 0, superset: 0, mixed: 0 });

/**
 * The two populations side by side.
 *
 * The correct answers are counted for one reason: a relation that appears in the failing bucket is
 * only evidence of a defect if it is rare in the bucket the board counts right. `subset` in
 * particular — an answer that dropped a predicate — is the mechanism this round was about to buy a
 * rule for, and the number that decides it is how often the same behaviour produced a correct answer.
 */
export function censusOf(rows: readonly GapRow[]): GapCensus {
  const correct = noRelations();
  const relations = noRelations();
  const missing: Record<MissingShape, number> = { class: 0, literal: 0, join: 0, path: 0 };
  const literals = { stated: 0, unstated: 0 };
  let substituted = 0;
  for (const row of rows) {
    if (row.bucket === 'equal') correct[row.gap.kind] += 1;
    if (row.bucket !== 'values-differ') continue;
    relations[row.gap.kind] += 1;
    for (const read of row.gap.shapes) {
      missing[read.shape] += 1;
      if (read.shape === 'literal') {
        if (read.stated === true) literals.stated += 1;
        else literals.unstated += 1;
      }
    }
    substituted += row.gap.substituted.length;
  }
  return { correct, failing: { relations, missing, literals, substituted } };
}

const total = (counts: RelationCounts): number => counts.equal + counts.subset + counts.superset + counts.mixed;

/** The two lines a dissection prints for this census. */
export function describeValues(census: GapCensus): readonly string[] {
  const { correct, failing } = census;
  const dropped = failing.missing;
  const missingTotal = dropped.class + dropped.literal + dropped.join + dropped.path;
  return [
    `  values: ${String(total(correct))} correct (equal ${String(correct.equal)}, `
    + `${String(correct.subset)} correct answers drop a predicate, superset ${String(correct.superset)}, `
    + `mixed ${String(correct.mixed)}); ${String(total(failing.relations))} failing (equal `
    + `${String(failing.relations.equal)}, subset ${String(failing.relations.subset)}, superset `
    + `${String(failing.relations.superset)}, mixed ${String(failing.relations.mixed)})`,
    `  values gap: ${String(missingTotal)} dropped predicates (class ${String(dropped.class)}, literal `
    + `${String(dropped.literal)} — ${String(failing.literals.stated)} stated in the question and `
    + `${String(failing.literals.unstated)} not, join ${String(dropped.join)}, path ${String(dropped.path)}); `
    + `${String(failing.substituted)} substituted`,
  ];
}

/** Present so a caller can name the type of the statement it compares without importing `run`. */
export type ComparedStatement = Statement;
