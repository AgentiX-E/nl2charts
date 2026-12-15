/**
 * What a zero-call projection edit can recover of the columns a failed answer got wrong.
 *
 * Round 365 split the 1,034 Spider4SPARQL dev failures into disjoint buckets and left four that
 * are about the projection surface rather than the rows: `columns-reordered` (41),
 * `columns-projection:model-more` (33), `columns-differ` (29) and
 * `columns-projection:gold-more` (19). The census beside those buckets says the extra columns are
 * a mix of computed aliases, keys the query also grouped or ordered by, and bare columns because
 * 285 correct answers carry an alias too. That is a shape, not a work item: the question is
 * whether any rewrite that costs no model call can reach the bar the project sets for a paid arm
 * (1.0pp of 1,034 questions = 11 questions) without breaking any answer that is already equal.
 *
 * This tool answers that question by replay, and prices two kinds of edit:
 *
 * 1. **Deterministic rules** — syntactic edits applied to every answer, equal ones included:
 *    `aggregates-first` (derived `(expr AS ?v)` items before plain variables, preserving the
 *    order inside each group — the order Spider's gold writes aggregate projections in),
 *    `drop-unused-alias` (an alias that no clause outside SELECT mentions projects a value
 *    nothing consumes) and `project-order-aggregate` (an aggregate the ORDER BY clause of the
 *    answer already computes, projected when the SELECT did not project it). A rewrite that wins
 *    eleven and breaks one is reported with both numbers beside the bar.
 * 2. **Oracle ceilings** — `oracle-reorder` reorders the answer's projection into the gold's
 *    column order, `oracle-trim` drops the columns the gold's width says are extra, and
 *    `oracle-add-aggregate` inserts the aggregate the answer computes in ORDER BY at every
 *    projection position. All three read the gold to choose an edit; none is a product rule. If
 *    even with the gold in hand fewer than 11 questions become equal, the axis closes without
 *    spend.
 *
 * Alias *renaming* is not priced, and the reason is a property of the board rather than an
 * omission: the comparison is positional (`ea.ts` compares tuples in column order and never reads
 * column names), so a rename changes no verdict on either side. The part of "alias normalisation"
 * that can move a result is which alias is projected and in what order, which is what the three
 * deterministic rules above price.
 *
 * The baseline is reconciled against the dissection's own bucket names, and the comparison is the
 * board's `bucketOf` rather than a second judge: an inventory that disagreed with the score it is
 * explaining would close an axis the board had counted differently.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { closeOfPattern, sparqlSyntaxOf } from '@agentix-e/nl2charts-devkit';
import { runIfEntry } from '../graph/entry.js';
import { loadPairs, normaliseGold } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import { bucketOf, digestOf, parseDissectionArgs } from './failures.js';
import type { AnswersDigest, Bucket, DissectionArgs } from './failures.js';
import { kgFilesIn, openKg } from './kg.js';
import { attribute, predictionsOf } from './reference.js';
import { runStatement } from './run.js';
import { variablesOutsideSelect } from './projection.js';

/** The four buckets the projection question is about, in the order a report prints them. */
export const PROJECTION_BUCKETS: readonly Bucket[] = [
  'columns-reordered',
  'columns-projection:model-more',
  'columns-projection:gold-more',
  'columns-differ',
];
const TARGET: ReadonlySet<Bucket> = new Set(PROJECTION_BUCKETS);

export type RuleKind = 'deterministic' | 'ceiling';

export const PROJECTION_RULES: readonly { readonly rule: string; readonly kind: RuleKind }[] = [
  { rule: 'aggregates-first', kind: 'deterministic' },
  { rule: 'drop-unused-alias', kind: 'deterministic' },
  { rule: 'project-order-aggregate', kind: 'deterministic' },
  { rule: 'oracle-reorder', kind: 'ceiling' },
  { rule: 'oracle-trim', kind: 'ceiling' },
  { rule: 'oracle-add-aggregate', kind: 'ceiling' },
];

export interface RuleTally {
  readonly rule: string;
  readonly kind: RuleKind;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  /** Wins counted by the bucket the question was in before the rewrite. */
  readonly winsByBaseline: Readonly<Record<string, number>>;
}

export interface ProjectionReport {
  readonly corpus: string;
  readonly answers: string;
  readonly answersDigest: AnswersDigest;
  readonly asked: number;
  readonly scored: number;
  readonly baseline: Readonly<Record<string, number>>;
  readonly target: Readonly<Record<string, number>>;
  /** Correct answers whose own SELECT carries an alias: the population a reorder can break. */
  readonly equalWithAlias: number;
  readonly rules: readonly RuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    readonly closes: boolean;
  };
}

/** A SELECT clause split into the text before its items, the items, and the text after them. */
export interface Projection {
  readonly before: string;
  readonly items: readonly string[];
  readonly after: string;
}

/** The span of a query's SELECT clause, matching the scanner `projection.ts` uses. */
function selectSpan(query: string): { readonly from: number; readonly to: number } | undefined {
  const syntax = sparqlSyntaxOf(query);
  const select = /\bselect\b/iu.exec(syntax);
  if (select === null) return undefined;
  let index = select.index + select[0].length;
  let depth = 0;
  while (index < syntax.length) {
    const char = syntax[index] as string;
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    } else if (depth === 0) {
      if (char === '{') break;
      if (syntax.slice(index, index + 5).toLowerCase() === 'where') break;
    }
    index += 1;
  }
  return { from: select.index + select[0].length, to: index };
}

/** Split `(COUNT(?x) AS ?c)` and `?name` into items, keeping each item's original text. */
function splitItems(clause: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = '';
  for (let index = 0; index < clause.length; index += 1) {
    const char = clause[index] as string;
    if (quote !== undefined) {
      current += char;
      if (char === quote && clause[index - 1] !== '\\') quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth === 0 && /\s/u.test(char)) {
      if (current !== '') {
        items.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current !== '') items.push(current);
  return items;
}

/**
 * Split a query around its SELECT items, or `undefined` when it has no SELECT clause.
 *
 * `DISTINCT` / `REDUCED` stay in `before`: they are a modifier of the clause, not a projected
 * item, and moving them with the items would turn `SELECT DISTINCT ?a ?b` into `?a SELECT DISTINCT`.
 */
export function parseProjection(query: string): Projection | undefined {
  const span = selectSpan(query);
  if (span === undefined) return undefined;
  const clause = query.slice(span.from, span.to);
  const modifier = /^\s*(?:DISTINCT|REDUCED)\b/iu.exec(clause);
  const lead = modifier === null ? '' : (modifier[0] as string);
  const rest = clause.slice(lead.length);
  const trimmed = rest.trimStart();
  const leadingSpace = rest.slice(0, rest.length - trimmed.length);
  const trailingSpace = trimmed.slice(trimmed.trimEnd().length);
  const body = trimmed.trimEnd();
  const items = body === '' ? [] : splitItems(body);
  return {
    before: `${query.slice(0, span.from)}${lead}${leadingSpace}`,
    items,
    after: `${trailingSpace}${query.slice(span.to)}`,
  };
}

/** Re-render a query with a new item list, joining items with one space. */
export function renderProjection(projection: Projection, items: readonly string[]): string {
  return `${projection.before}${items.join(' ')}${projection.after}`;
}

/** Whether an item is a computed expression with an alias: `(expr AS ?v)`. */
export function isDerived(item: string): boolean {
  return item.startsWith('(') && /\bas\s+[?$]\w+/iu.test(item);
}

/** The variable an item binds, for an alias item; `undefined` for a plain variable or expression. */
export function aliasOf(item: string): string | undefined {
  if (!item.startsWith('(')) return undefined;
  const match = /\bas\s+[?$](\w+)/iu.exec(item);
  return match === null ? undefined : (match[1] as string).toLowerCase();
}

/** Move computed aliases before plain variables, preserving the order inside each group. */
export function aggregatesFirst(query: string): string {
  const projection = parseProjection(query);
  if (projection === undefined) return query;
  const derived = projection.items.filter((item) => isDerived(item));
  if (derived.length === 0) return query;
  const plain = projection.items.filter((item) => !isDerived(item));
  const ordered = [...derived, ...plain];
  if (ordered.every((item, index) => item === projection.items[index])) return query;
  return renderProjection(projection, ordered);
}

/**
 * Drop an aliased projection whose variable no clause outside SELECT mentions.
 *
 * `variablesOutsideSelect` covers everything but the SELECT clause — the group pattern, `ORDER BY`,
 * `HAVING`, `FILTER` and the prefix header — so a value that is read by a modifier, compared in a
 * filter or joined in the pattern keeps its column. What is left projects a computed value nothing
 * consumes, and removing it narrows the answer without changing any row.
 */
export function dropUnusedAlias(query: string): string {
  const projection = parseProjection(query);
  if (projection === undefined) return query;
  const outside = variablesOutsideSelect(query);
  const kept = projection.items.filter((item) => {
    const alias = aliasOf(item);
    return alias === undefined || outside.has(alias);
  });
  if (kept.length === projection.items.length) return query;
  return renderProjection(projection, kept);
}

/**
 * The first aggregate call in the query's ORDER BY clause, without its `AS` alias.
 *
 * The tail parser is the kit's, so a query whose pattern ends in a second brace block
 * (`VALUES ?x { "a" }`) has its tail read from the pattern's closing brace rather than the last `}`.
 */
export function orderByAggregate(query: string): string | undefined {
  const syntax = sparqlSyntaxOf(query);
  const close = closeOfPattern(syntax);
  if (close === -1) return undefined;
  const tail = syntax.slice(close + 1);
  const order = /\border\s+by\b/iu.exec(tail);
  if (order === null) return undefined;
  let rest = tail.slice(order.index + order[0].length);
  const stop = /\b(limit|offset|group\s+by|having)\b/iu.exec(rest);
  if (stop !== null) rest = rest.slice(0, stop.index);
  const start = /\b(?:count|sum|avg|min|max)\s*\(/iu.exec(rest);
  if (start === null) return undefined;
  let depth = 0;
  for (let index = start.index; index < rest.length; index += 1) {
    const char = rest[index] as string;
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return rest.slice(start.index, index + 1);
    }
  }
  return undefined;
}

/** An alias for a projected aggregate that no variable in the query already uses. */
export function freshAlias(query: string, base: string): string {
  const used = new Set<string>();
  for (const match of sparqlSyntaxOf(query).matchAll(/[?$](\w+)/gu)) used.add((match[1] as string).toLowerCase());
  if (!used.has(base)) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${base}_${String(suffix)}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * Project the aggregate the ORDER BY already computes when the SELECT clause projected none.
 *
 * An answer sorted by a count it never shows is the gold-more shape seen on 19 questions: the gold
 * projects the ranking key beside the grouped value. The aggregate text is taken from the answer's
 * own ORDER BY rather than from the gold, so the edit is deterministic; the alias is fresh so it
 * cannot capture a variable a modifier refers to, and the column is appended at the end because the
 * end is the only position an answer can choose without knowing where the gold put it.
 */
export function projectOrderAggregate(query: string): string {
  const aggregate = orderByAggregate(query);
  if (aggregate === undefined) return query;
  const projection = parseProjection(query);
  if (projection === undefined) return query;
  const normalized = aggregate.replace(/\s+/gu, ' ').toLowerCase();
  const already = projection.items.some((item) => item.replace(/\s+/gu, ' ').toLowerCase().includes(normalized));
  if (already) return query;
  const alias = freshAlias(query, aggregate.replace(/^\s*(\w+).*$/u, '$1').toLowerCase());
  return renderProjection(projection, [...projection.items, `(${aggregate} AS ?${alias})`]);
}

/** Insert an aggregate item at one projection position, keeping the rest of the query intact. */
function insertAggregate(
  query: string,
  projection: Projection,
  aggregate: string,
  position: number,
): string {
  const alias = freshAlias(query, aggregate.replace(/^\s*(\w+).*$/u, '$1').toLowerCase());
  const items = [...projection.items];
  items.splice(position, 0, `(${aggregate} AS ?${alias})`);
  return renderProjection(projection, items);
}

type Row = Record<string, unknown> | readonly unknown[];

/** One cell of a row: the engine returns rows keyed by column name; tests may pass arrays. */
function cellOf(row: Row, column: string, index: number): unknown {
  return Array.isArray(row) ? row[index] : (row as Record<string, unknown>)[column];
}

/** The sorted multiset of rows of a result, read through a chosen order of its columns. */
function tableKey(rows: readonly Row[], columns: readonly string[], order: readonly number[]): string {
  return rows
    .map((row) =>
      order
        .map((at) => JSON.stringify(cellOf(row, columns[at] as string, at) ?? null))
        .join('\u0001'),
    )
    .sort()
    .join('\u0002');
}

/**
 * Largest projection width the permutation search enumerates.
 *
 * The search is a depth-first walk of column orders, so its cost is `width!`: unbounded, a
 * twelve-column answer (the widest projection the Spider4SPARQL arm emits) would take 479M
 * leaves to report a missing permutation. Eight columns is 40,320 leaves, which is already far
 * above the six-column gold width the reorder ceiling is actually called on; past it the
 * ceiling answers "no permutation found" rather than stalling the replay.
 */
const PERMUTATION_LIMIT = 8;

/**
 * A permutation of the answer's columns that reproduces the gold's column order, when one exists.
 *
 * The rows are compared as a **multiset**: the engine is free to emit the same rows in another order
 * for a projection written in another order, so matching column values by row position would report
 * a missing permutation on a real reorder. `diagnose` makes the same order-free comparison. Returns
 * the answer indexes in gold order, or `undefined` when no permutation reproduces the gold.
 */
export function permutationToGold(
  answerRows: readonly Row[],
  answerColumns: readonly string[],
  goldRows: readonly Row[],
  goldColumns: readonly string[],
): number[] | undefined {
  const width = answerColumns.length;
  if (width !== goldColumns.length || answerRows.length !== goldRows.length) return undefined;
  if (width > PERMUTATION_LIMIT) return undefined;
  if (width === 0) return [];
  const wanted = tableKey(goldRows, goldColumns, goldColumns.map((_, at) => at));
  const chosen: number[] = [];
  const used = new Set<number>();
  const found = (): boolean => {
    if (chosen.length === width) return tableKey(answerRows, answerColumns, chosen) === wanted;
    for (let candidate = 0; candidate < width; candidate += 1) {
      if (used.has(candidate)) continue;
      used.add(candidate);
      chosen.push(candidate);
      if (found()) return true;
      chosen.pop();
      used.delete(candidate);
    }
    return false;
  };
  return found() ? [...chosen] : undefined;
}

/** Reorder an answer's projection so its columns match the gold's order (ceiling material). */
export function reorderToGold(
  query: string,
  answerColumns: readonly string[],
  goldColumns: readonly string[],
  order: readonly number[],
): string | undefined {
  const projection = parseProjection(query);
  if (projection === undefined || projection.items.length !== answerColumns.length) return undefined;
  if (projection.items.length !== goldColumns.length) return undefined;
  if (order.some((at) => at < 0 || at >= projection.items.length)) return undefined;
  const ordered = order.map((at) => projection.items[at] as string);
  return renderProjection(projection, ordered);
}

/** Every item subset of size `drop` removed, as candidate query texts. */
export function trimCandidates(query: string, drop: number): string[] {
  const projection = parseProjection(query);
  if (projection === undefined || drop <= 0 || drop >= projection.items.length) return [];
  const candidates: string[] = [];
  const walk = (from: number, removed: readonly number[]): void => {
    if (removed.length === drop) {
      const kept = projection.items.filter((_, index) => !removed.includes(index));
      candidates.push(renderProjection(projection, kept));
      return;
    }
    // Stop where the items left cannot fill the drop count: without the bound the walk visits
    // every prefix subset and a 65-item projection dropping 64 takes 2^65 steps instead of 65.
    const needed = drop - removed.length;
    for (let index = from; index <= projection.items.length - needed; index += 1) {
      walk(index + 1, [...removed, index]);
    }
  };
  walk(0, []);
  return candidates;
}

interface MutableTally {
  changed: number;
  wins: number;
  losses: number;
  winsByBaseline: Record<string, number>;
}

function bump(table: Record<string, number>, name: string): void {
  table[name] = (table[name] ?? 0) + 1;
}

/** Replay every answer, price the rules and ceilings, and apply the pre-registered decision rule. */
export async function runProjection(args: DissectionArgs): Promise<ProjectionReport> {
  const all = loadPairs(args.corpus);
  const pairs = args.limit === undefined ? all : all.slice(0, args.limit);
  const bytes = readFileSync(args.answers);
  const answersDigest = digestOf(bytes);
  if (args.expectDigest !== undefined && args.expectDigest !== answersDigest.hex) {
    throw new Error(
      `${args.answers} is not the answer file this table was made from: expected sha256 ${args.expectDigest}, `
      + `read ${answersDigest.hex} (${String(answersDigest.bytes)} bytes)`,
    );
  }
  const matched = attribute(pairs, predictionsOf(JSON.parse(bytes.toString('utf8')) as unknown));
  const answerByIndex = new Map<number, string>();
  for (const item of matched.matched) answerByIndex.set(item.pair.index, item.prediction.query);
  const byGraph = new Map<string, SparqlPair[]>();
  for (const pair of pairs) {
    const key = pair.kg.toLowerCase();
    const group = byGraph.get(key);
    if (group === undefined) byGraph.set(key, [pair]);
    else group.push(pair);
  }
  const files = kgFilesIn(args.kgDir);
  const baseline: Record<string, number> = {};
  const target: Record<string, number> = {};
  const tallies = new Map<string, MutableTally>(
    PROJECTION_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByBaseline: {} }]),
  );
  let scored = 0;
  let equalWithAlias = 0;
  for (const [key, group] of byGraph) {
    const file = files.get(key);
    if (file === undefined) continue;
    let engine;
    try {
      engine = await openKg(file, args.statementMs === undefined ? {} : { statementMs: args.statementMs });
    } catch {
      continue;
    }
    try {
      for (const pair of group) {
        const gold = await runStatement(engine, pair.gold);
        const statement = answerByIndex.get(pair.index) ?? '';
        if (statement.trim() === '') {
          bump(baseline, 'no-query');
          continue;
        }
        scored += 1;
        const answerText = normaliseGold(statement);
        const answer = await runStatement(engine, answerText);
        const bucket = bucketOf({ statement, gold, answer });
        bump(baseline, bucket);
        if (TARGET.has(bucket)) bump(target, bucket);
        if (bucket === 'equal') {
          const projection = parseProjection(answerText);
          if (projection !== undefined && projection.items.some((item) => isDerived(item))) equalWithAlias += 1;
        }
        const deterministic: readonly (readonly [string, string])[] = [
          ['aggregates-first', aggregatesFirst(answerText)],
          ['drop-unused-alias', dropUnusedAlias(answerText)],
          ['project-order-aggregate', projectOrderAggregate(answerText)],
        ];
        for (const [rule, candidate] of deterministic) {
          if (candidate === answerText) continue;
          const entry = tallies.get(rule) as MutableTally;
          entry.changed += 1;
          const rewritten = await runStatement(engine, candidate);
          const after = bucketOf({ statement: candidate, gold, answer: rewritten });
          if (after === 'equal' && bucket !== 'equal') {
            entry.wins += 1;
            bump(entry.winsByBaseline, bucket);
          } else if (after !== 'equal' && bucket === 'equal') {
            entry.losses += 1;
          }
        }
        if (!TARGET.has(bucket)) continue;
        // Ceilings read the gold to choose an edit, so they only run on the questions this axis is
        // about: spending the gold's knowledge on already-correct answers would inflate a ceiling
        // with numbers no rule could reach.
        const ceilingCandidates: (readonly [string, string])[] = [];
        if (bucket === 'columns-reordered' && answer.ok && gold.ok) {
          const order = permutationToGold(answer.rows, answer.columns, gold.rows, gold.columns);
          if (order !== undefined) {
            const reordered = reorderToGold(answerText, answer.columns, gold.columns, order);
            if (reordered !== undefined && reordered !== answerText) ceilingCandidates.push(['oracle-reorder', reordered]);
          }
        } else if (answer.ok && gold.ok && answer.columns.length > gold.columns.length) {
          const candidates = trimCandidates(answerText, answer.columns.length - gold.columns.length);
          for (const candidate of candidates) ceilingCandidates.push(['oracle-trim', candidate]);
        } else if (answer.ok && gold.ok && gold.columns.length > answer.columns.length) {
          const aggregate = orderByAggregate(answerText);
          if (aggregate !== undefined) {
            const projection = parseProjection(answerText);
            if (projection !== undefined) {
              for (let position = 0; position <= projection.items.length; position += 1) {
                ceilingCandidates.push([
                  'oracle-add-aggregate',
                  insertAggregate(answerText, projection, aggregate, position),
                ]);
              }
            }
          }
        }
        // A case counts once per rule however many candidate statements that rule offered: a
        // ceiling is "this question is reachable by an edit of this shape", not a count of the
        // subsets or insertion positions an oracle happened to try.
        const byRule = new Map<string, string[]>();
        for (const [rule, candidate] of ceilingCandidates) {
          const list = byRule.get(rule) ?? [];
          if (!list.includes(candidate)) list.push(candidate);
          byRule.set(rule, list);
        }
        for (const [rule, candidates] of byRule) {
          const entry = tallies.get(rule) as MutableTally;
          entry.changed += 1;
          for (const candidate of candidates) {
            const rewritten = await runStatement(engine, candidate);
            const after = bucketOf({ statement: candidate, gold, answer: rewritten });
            if (after === 'equal') {
              entry.wins += 1;
              bump(entry.winsByBaseline, bucket);
              break;
            }
          }
        }
      }
    } finally {
      await engine.close();
    }
  }
  const rules: RuleTally[] = PROJECTION_RULES.map(({ rule, kind }) => {
    const tally = tallies.get(rule) as MutableTally;
    return { rule, kind, ...tally };
  });
  const deterministic = rules.filter((entry) => entry.kind === 'deterministic');
  const best = deterministic.reduce((left, right) => (right.wins > left.wins ? right : left));
  const bar = Math.ceil(pairs.length / 100);
  return {
    corpus: args.corpus,
    answers: args.answers,
    answersDigest,
    asked: pairs.length,
    scored,
    baseline,
    target,
    equalWithAlias,
    rules,
    decision: {
      bar,
      bestRule: best.rule,
      bestWins: best.wins,
      bestLosses: best.losses,
      closes: !(best.wins >= bar && best.losses === 0),
    },
  };
}

/** The lines a projection report prints: baseline, target, each rule, then the verdict. */
export function describeProjection(report: ProjectionReport): readonly string[] {
  const lines = [
    `projection: ${String(report.asked)} asked, ${String(report.scored)} replayed; `
      + `${PROJECTION_BUCKETS.map((bucket) => `${bucket} ${String(report.target[bucket] ?? 0)}`).join(', ')}; `
      + `equal carrying an alias ${String(report.equalWithAlias)}`,
  ];
  for (const entry of report.rules) {
    const moved = Object.entries(entry.winsByBaseline)
      .sort((left, right) => right[1] - left[1])
      .map(([bucket, count]) => `${bucket} ${String(count)}`)
      .join(', ');
    lines.push(
      `  ${entry.rule.padEnd(24)} ${entry.kind.padEnd(13)} changed ${String(entry.changed).padStart(4)}  `
        + `wins ${String(entry.wins).padStart(3)}  losses ${String(entry.losses).padStart(3)}`
        + (moved === '' ? '' : `  (${moved})`),
    );
  }
  lines.push(
    `  decision: bar ${String(report.decision.bar)}, best deterministic ${report.decision.bestRule} `
      + `${String(report.decision.bestWins)} wins / ${String(report.decision.bestLosses)} losses — `
      + (report.decision.closes ? 'axis closes without spend' : 'bar met; a paired arm may be dispatched'),
  );
  return lines;
}

export interface ProjectionDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns zero on success. */
export async function main(argv: readonly string[], deps: ProjectionDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseDissectionArgs(argv);
  const report = await runProjection(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeProjection(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
