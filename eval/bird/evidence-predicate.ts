/**
 * Evidence-grounded predicate recovery (round 468): deterministic preprocessor.
 *
 * The round-467 registration (`eval/prearms/bird-evidence-predicate.json`) fixed this mechanism
 * before any call: BIRD evidence is split into clauses on ';' and sentence-final '.' outside
 * quotes; clauses that state a comparison, a function or "refers to" are kept; schema
 * identifiers resolve case-insensitively (with an optional table qualifier) to owning
 * `table.column` pairs; literals (quoted strings, numbers, dates) are collected and grounded
 * against the SQLite column (exact case-insensitive match, then token prefix/substring, at most
 * three stored spellings); numeric columns report their affinity; at most six clauses and at
 * most 600 characters are emitted, one line per clause. A clause that yields no resolved
 * column, or resolves to no literal, emits nothing.
 *
 * Nothing here calls a model: the preprocessor is a pure function of the evidence, the schema
 * and an injected stored-value lookup. The SQLite-backed lookup lives in `predicate-arm.ts`.
 */
import { BLOCK_MAX_CHARS } from './slice-rebucket.js';

export const PREDICATE_BLOCK_LEAD = 'Evidence-grounded predicates (values as stored in the database):';
export const MAX_PREDICATE_CLAUSES = 6;
export const MAX_STORED_SPELLINGS = 3;

export interface PredicateColumn {
  readonly name: string;
  readonly type: string;
}

export interface PredicateTable {
  readonly name: string;
  readonly columns: readonly PredicateColumn[];
}

export interface PredicateSchema {
  readonly tables: readonly PredicateTable[];
}

export interface ColumnRef {
  readonly table: string;
  readonly column: string;
  readonly type: string;
}

/** Up to three stored spellings of `column` matching `literal`; the lookup owns grounding rules. */
export type StoredLookup = (table: string, column: string, literal: string) => Promise<readonly string[]> | readonly string[];

export interface PredicateBlockOptions {
  readonly evidence: string;
  readonly schema: PredicateSchema;
  readonly lookup: StoredLookup;
  readonly maxChars?: number;
  readonly maxClauses?: number;
}

export interface SchemaIndex {
  readonly qualified: ReadonlyMap<string, ColumnRef>;
  readonly columns: ReadonlyMap<string, readonly ColumnRef[]>;
}

const PREDICATE_MARKERS = /refers?\s+to\b|>=|<=|!=|<>|[=<>]|\b(?:BETWEEN|LIKE|IN)\b|\bIS\s+(?:NOT\s+)?NULL\b|[A-Za-z_][A-Za-z0-9_]*\s*\(/i;
const NUMERIC_TYPE = /(?:^number$|int|real|floa|doub|dec|num)/i;

const LITERAL_SOURCE = String.raw`'(?:[^']|'')*'|"(?:[^"]|"")*"|\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{2}:\d{2}:\d{2})?|-?\d+(?:\.\d+)?`;
const IDENTIFIER_SOURCE = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*`;
const BETWEEN_SOURCE = String.raw`(?<id>${IDENTIFIER_SOURCE})\s*\)?\s*\bBETWEEN\s+(?<l1>${LITERAL_SOURCE})\s+AND\s+(?<l2>${LITERAL_SOURCE})`;
const IS_NULL_SOURCE = String.raw`(?<id>${IDENTIFIER_SOURCE})\s+(?<op>IS\s+NOT\s+NULL|IS\s+NULL)\b`;
const COMPARE_SOURCE = String.raw`(?<id>${IDENTIFIER_SOURCE})\s*\)?\s*(?<op>NOT\s+LIKE|LIKE|>\s*=|<\s*=|!=|<>|=|>|<|\bIN\b)\s*(?<lit>${LITERAL_SOURCE})`;

/** Split evidence into clauses on ';' and sentence-final '.' outside quotes. */
export function splitEvidenceClauses(evidence: string): string[] {
  const clauses: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < evidence.length; index += 1) {
    const character = evidence.charAt(index);
    if (quote !== null) {
      current += character;
      if (character === quote) {
        if (evidence.charAt(index + 1) === quote) {
          current += quote;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    const sentenceDot =
      character === '.' && (index + 1 === evidence.length || /\s/.test(evidence.charAt(index + 1)));
    if (character === ';' || sentenceDot) {
      const clause = current.trim();
      if (clause.length > 0) clauses.push(clause);
      current = '';
      continue;
    }
    current += character;
  }
  const tail = current.trim();
  if (tail.length > 0) clauses.push(tail);
  return clauses;
}

/** Clauses worth reading as predicate constraints: comparison, function call or refers-to. */
export function isPredicateClause(clause: string): boolean {
  return PREDICATE_MARKERS.test(clause);
}

export function createSchemaIndex(schema: PredicateSchema): SchemaIndex {
  const qualified = new Map<string, ColumnRef>();
  const columns = new Map<string, ColumnRef[]>();
  for (const table of schema.tables) {
    for (const column of table.columns) {
      const ref: ColumnRef = { table: table.name, column: column.name, type: column.type };
      qualified.set(`${table.name}.${column.name}`.toLowerCase(), ref);
      const key = column.name.toLowerCase();
      const existing = columns.get(key);
      if (existing === undefined) columns.set(key, [ref]);
      else existing.push(ref);
    }
  }
  return { qualified, columns };
}

/** Resolve one identifier (optionally `table.column`) against the schema. */
export function resolveIdentifier(index: SchemaIndex, identifier: string): readonly ColumnRef[] {
  const trimmed = identifier.trim();
  if (trimmed.includes('.')) {
    const ref = index.qualified.get(trimmed.toLowerCase());
    return ref === undefined ? [] : [ref];
  }
  return index.columns.get(trimmed.toLowerCase()) ?? [];
}

interface Literal {
  readonly kind: 'string' | 'number' | 'date';
  readonly value: string;
}

interface ParsedFragment {
  readonly columns: readonly ColumnRef[];
  readonly operator: string;
  readonly literals: readonly Literal[];
}

interface RawFragment {
  readonly index: number;
  readonly end: number;
  readonly identifier: string;
  readonly operator: string;
  readonly literalTokens: readonly string[];
}

function normalizeOperator(raw: string): string {
  return raw
    .replace(/\s+/g, '')
    .toUpperCase()
    .replace(/^ISNULL$/, 'IS NULL')
    .replace(/^ISNOTNULL$/, 'IS NOT NULL')
    .replace(/^NOTLIKE$/, 'NOT LIKE');
}

function literalFromRaw(raw: string): Literal {
  if (raw.startsWith("'")) return { kind: 'string', value: raw.slice(1, -1).replace(/''/g, "'") };
  if (raw.startsWith('"')) return { kind: 'string', value: raw.slice(1, -1).replace(/""/g, '"') };
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{2}:\d{2}:\d{2})?$/.test(raw)) return { kind: 'date', value: raw };
  return { kind: 'number', value: raw };
}

function collectRawFragments(clause: string): readonly RawFragment[] {
  const found: RawFragment[] = [];
  const scan = (source: string, build: (groups: Record<string, string>, match: RegExpExecArray) => RawFragment): void => {
    const regex = new RegExp(source, 'gi');
    for (;;) {
      const match = regex.exec(clause);
      if (match === null) break;
      found.push(build(match.groups as Record<string, string>, match));
    }
  };
  scan(BETWEEN_SOURCE, (groups, match) => ({
    index: match.index,
    end: match.index + match[0].length,
    identifier: groups['id'] as string,
    operator: 'BETWEEN',
    literalTokens: [groups['l1'] as string, groups['l2'] as string],
  }));
  scan(IS_NULL_SOURCE, (groups, match) => ({
    index: match.index,
    end: match.index + match[0].length,
    identifier: groups['id'] as string,
    operator: normalizeOperator(groups['op'] as string),
    literalTokens: [],
  }));
  scan(COMPARE_SOURCE, (groups, match) => ({
    index: match.index,
    end: match.index + match[0].length,
    identifier: groups['id'] as string,
    operator: normalizeOperator(groups['op'] as string),
    literalTokens: [groups['lit'] as string],
  }));
  found.sort((left, right) => left.index - right.index || right.end - left.end);
  const accepted: RawFragment[] = [];
  let cursor = 0;
  for (const fragment of found) {
    if (fragment.index < cursor) continue;
    accepted.push(fragment);
    cursor = fragment.end;
  }
  return accepted;
}

function parseClause(clause: string, index: SchemaIndex): readonly ParsedFragment[] {
  const out: ParsedFragment[] = [];
  for (const raw of collectRawFragments(clause)) {
    const columns = resolveIdentifier(index, raw.identifier);
    if (columns.length === 0) continue;
    out.push({
      columns,
      operator: raw.operator,
      literals: raw.literalTokens.map(literalFromRaw),
    });
  }
  return out;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function renderLiteral(
  columns: readonly ColumnRef[],
  literal: Literal,
  lookup: StoredLookup,
  numericColumns: boolean,
): Promise<string> {
  const numericLiteral = literal.kind === 'number' || (numericColumns && /^-?\d+(?:\.\d+)?$/.test(literal.value.trim()));
  if (numericColumns && numericLiteral) return literal.value.trim();
  const spellings: string[] = [];
  for (const column of columns) {
    const found = await lookup(column.table, column.column, literal.value);
    for (const spelling of found) {
      if (spellings.length >= MAX_STORED_SPELLINGS) break;
      if (!spellings.includes(spelling)) spellings.push(spelling);
    }
    if (spellings.length >= MAX_STORED_SPELLINGS) break;
  }
  if (spellings.length > 0) return spellings.map(sqlString).join(' | ');
  return literal.kind === 'number' ? literal.value : sqlString(literal.value);
}

async function renderFragment(fragment: ParsedFragment, lookup: StoredLookup): Promise<string> {
  const numericColumns = fragment.columns.every((column) => NUMERIC_TYPE.test(column.type));
  const names = fragment.columns.map((column) => `${column.table}.${column.column}`).join(', ');
  const label = `${names}${numericColumns ? ' (numeric)' : ''}`;
  if (fragment.operator === 'IS NULL' || fragment.operator === 'IS NOT NULL') return `${label} ${fragment.operator}`;
  const values: string[] = [];
  for (const literal of fragment.literals) {
    values.push(await renderLiteral(fragment.columns, literal, lookup, numericColumns));
  }
  if (fragment.operator === 'BETWEEN') return `${label} BETWEEN ${values[0] as string} AND ${values[1] as string}`;
  return `${label} ${fragment.operator} ${values[0] as string}`;
}

/** Build the bounded predicate block; an evidence text without resolvable predicates yields ''. */
export async function buildPredicateBlock(options: PredicateBlockOptions): Promise<string> {
  const maxChars = options.maxChars ?? BLOCK_MAX_CHARS;
  const maxClauses = options.maxClauses ?? MAX_PREDICATE_CLAUSES;
  const index = createSchemaIndex(options.schema);
  const lines: string[] = [];
  for (const clause of splitEvidenceClauses(options.evidence)) {
    if (lines.length >= maxClauses) break;
    if (!isPredicateClause(clause)) continue;
    const fragments = parseClause(clause, index);
    if (fragments.length === 0) continue;
    const rendered: string[] = [];
    for (const fragment of fragments) rendered.push(await renderFragment(fragment, options.lookup));
    const line = `- ${rendered.join(' AND ')}`;
    if (lines.includes(line)) continue;
    const candidate = [PREDICATE_BLOCK_LEAD, ...lines, line].join('\n');
    if (candidate.length > maxChars) continue;
    lines.push(line);
  }
  return lines.length === 0 ? '' : [PREDICATE_BLOCK_LEAD, ...lines].join('\n');
}
