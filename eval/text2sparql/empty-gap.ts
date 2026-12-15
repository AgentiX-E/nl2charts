/**
 * What a zero-call edit can recover of the answers that returned nothing or did not run.
 *
 * Round 365 split the 1,034 Spider4SPARQL dev failures into disjoint buckets. The projection axis
 * closed in round 367; the two remaining structural buckets are `answer-returned-nothing` (49) and
 * `answer-would-not-run:other` (11). Both have been described before — `empties.ts` classified the
 * 49 as names the schema does not hold (22) and structures that ran empty (27), and round 348 spent
 * a paid turn on them for +2 at p = 0.5 — but neither has been priced against the bar the project
 * sets for a paid arm: 1.0pp of 1,034 questions = 11 questions, with none of the 687 equal answers
 * broken.
 *
 * This tool prices that population from the frozen vocabulary answers by replay:
 *
 * 1. **Deterministic rules** — syntactic edits applied to every scored answer, equal ones included:
 *    `drop-limit` (remove a trailing LIMIT/OFFSET modifier), `drop-filters` (remove FILTER calls
 *    whose pattern is a parenthesised expression) and `lowercase-literals` (fold string literals to
 *    lower case). A rewrite that wins eleven and breaks one is reported with both numbers beside
 *    the bar, because a free edit is adopted only when it does not lose.
 * 2. **Ceilings** — edits that read the gold, or try every single-filter deletion, to measure what
 *    an edit of that shape could reach: `oracle-gold-limit` copies the gold's trailing modifier,
 *    `oracle-gold-literals` aligns the answer's literals with the gold's (exact, then
 *    case-insensitive unique, then positional), `oracle-drop-filter` tries deleting one FILTER at a
 *    time, and `oracle-gold-pattern` swaps the answer's graph pattern for the gold's while keeping
 *    the answer's projection and modifiers. If even these cannot reach the bar, the axis closes
 *    without spend.
 *
 * ## What the classes exist to show
 *
 * A bucket count says how many; it does not say what would have to change. Every target question is
 * assigned one class by first matching feature, from the strongest syntactic fact to the weakest:
 * `would-not-run` (the engine rejected the statement), `limit`, `optional`, `literal-case`,
 * `literal-type`, `literal-missing`, `missing-predicate` (the answer's predicate set is a subset of
 * the gold's, read by `valueGapOf`) and `other-structure`. A single label is used so the classes
 * sum to the population; the order is printed in the report.
 *
 * The comparison is the board's own `bucketOf` rather than a second judge: an inventory that
 * disagreed with the score it explains would close an axis the board counted differently.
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
import { valueGapOf } from './values.js';

/** The two buckets the empty-result axis is about, in the order a report prints them. */
export const EMPTY_BUCKETS: readonly Bucket[] = [
  'answer-returned-nothing',
  'answer-would-not-run:other',
];
const TARGET: ReadonlySet<Bucket> = new Set(EMPTY_BUCKETS);

/** The single-label classes a target question is assigned, in first-match order. */
export const EMPTY_CLASSES = [
  'limit',
  'optional',
  'literal-case',
  'literal-type',
  'literal-missing',
  'missing-predicate',
  'other-structure',
  'would-not-run',
] as const;
export type EmptyClass = (typeof EMPTY_CLASSES)[number];

export type RuleKind = 'deterministic' | 'ceiling';

export const EMPTY_RULES: readonly { readonly rule: string; readonly kind: RuleKind }[] = [
  { rule: 'drop-limit', kind: 'deterministic' },
  { rule: 'drop-filters', kind: 'deterministic' },
  { rule: 'lowercase-literals', kind: 'deterministic' },
  { rule: 'oracle-gold-limit', kind: 'ceiling' },
  { rule: 'oracle-gold-literals', kind: 'ceiling' },
  { rule: 'oracle-drop-filter', kind: 'ceiling' },
  { rule: 'oracle-gold-pattern', kind: 'ceiling' },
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

export interface EmptyGapReport {
  readonly corpus: string;
  readonly answers: string;
  readonly answersDigest: AnswersDigest;
  readonly asked: number;
  readonly scored: number;
  readonly baseline: Readonly<Record<string, number>>;
  readonly target: Readonly<Record<string, number>>;
  readonly classes: Readonly<Record<EmptyClass, number>>;
  readonly classesByBucket: Readonly<Record<string, Readonly<Record<EmptyClass, number>>>>;
  readonly rules: readonly RuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    readonly closes: boolean;
  };
}

/** One quoted string literal of a query, with the span it occupies so it can be rewritten. */
export interface LiteralSpan {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly quote: string;
  /** The literal is followed by a datatype (`^^`) or a language tag (`@`). */
  readonly typed: boolean;
}

/** The quoted string literals a query writes, skipping IRIs and comments. */
export function literalSpans(query: string): readonly LiteralSpan[] {
  const spans: LiteralSpan[] = [];
  let index = 0;
  while (index < query.length) {
    const char = query[index] as string;
    if (char === '#' && query[index - 1] !== '\\') {
      const newline = query.indexOf('\n', index);
      index = newline === -1 ? query.length : newline + 1;
      continue;
    }
    if (char === '<') {
      const close = query.indexOf('>', index);
      if (close !== -1) {
        index = close + 1;
        continue;
      }
    }
    if (char === '"' || char === "'") {
      const triple = query.startsWith(char.repeat(3), index);
      const quote = triple ? char.repeat(3) : char;
      let at = index + quote.length;
      while (at < query.length) {
        if (query[at] === '\\') {
          at += 2;
          continue;
        }
        if (query.startsWith(quote, at)) break;
        at += 1;
      }
      const innerEnd = Math.min(at, query.length);
      const end = Math.min(innerEnd + quote.length, query.length);
      const rest = query.slice(end);
      const typed = /^\s*(?:\^\^|@[A-Za-z])/u.test(rest);
      spans.push({
        start: index,
        end,
        value: query.slice(index + quote.length, innerEnd),
        quote,
        typed,
      });
      index = end;
      continue;
    }
    index += 1;
  }
  return spans;
}

/** The values of the quoted literals a query writes, without quotes. */
export function literalValues(query: string): readonly string[] {
  return literalSpans(query).map((span) => span.value);
}

/** Fold every quoted literal to lower case, leaving IRIs and typed suffixes untouched. */
export function lowercaseLiterals(query: string): string {
  const spans = literalSpans(query);
  if (spans.length === 0) return query;
  const out: string[] = [];
  let at = 0;
  let changed = false;
  for (const span of spans) {
    const lowered = span.value.toLowerCase();
    if (lowered === span.value) continue;
    changed = true;
    out.push(query.slice(at, span.start), span.quote, lowered, span.quote);
    at = span.end;
  }
  if (!changed) return query;
  out.push(query.slice(at));
  return out.join('');
}

/** A trailing LIMIT/OFFSET modifier of a SELECT query, normalised for comparison. */
const TRAILING_MODIFIERS = /\s+(?:limit\s+\d+(?:\s+offset\s+\d+)?|offset\s+\d+(?:\s+limit\s+\d+)?)\s*$/iu;

/** The trailing LIMIT/OFFSET modifier of a query, or `undefined` when it writes none. */
export function trailingModifiers(query: string): string | undefined {
  const match = TRAILING_MODIFIERS.exec(query);
  return match === null ? undefined : match[0].trim();
}

/** Remove a trailing LIMIT/OFFSET modifier when the query writes one. */
export function dropLimit(query: string): string {
  const match = TRAILING_MODIFIERS.exec(query);
  if (match === null) return query;
  return query.slice(0, match.index);
}

function normalizedModifier(modifier: string | undefined): string {
  return (modifier ?? '').replace(/\s+/gu, ' ').toLowerCase();
}

/** Copy the gold's trailing LIMIT/OFFSET onto the answer (ceiling material). */
export function goldLimit(answer: string, gold: string): string | undefined {
  const wanted = trailingModifiers(gold);
  const mine = trailingModifiers(answer);
  if (normalizedModifier(wanted) === normalizedModifier(mine)) return undefined;
  if (mine === undefined) return `${answer.trimEnd()} ${wanted as string}`;
  const body = dropLimit(answer);
  return wanted === undefined ? body : `${body} ${wanted}`;
}

interface FilterSpan {
  readonly start: number;
  readonly end: number;
}

/** The spans of `FILTER ( ... )` calls, including the whitespace before the keyword. */
function filterSpans(query: string): readonly FilterSpan[] {
  const syntax = sparqlSyntaxOf(query);
  const spans: FilterSpan[] = [];
  for (const match of syntax.matchAll(/\bfilter\b/giu)) {
    let at = match.index + match[0].length;
    while (at < syntax.length && /\s/u.test(syntax[at] as string)) at += 1;
    if (syntax[at] !== '(') continue;
    let depth = 0;
    let end = at;
    while (end < syntax.length) {
      const char = syntax[end];
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
      end += 1;
    }
    if (depth !== 0) continue;
    let start = match.index;
    while (start > 0 && /\s/u.test(query[start - 1] as string)) start -= 1;
    spans.push({ start, end });
  }
  return spans;
}

function removeSpans(query: string, spans: readonly FilterSpan[]): string {
  if (spans.length === 0) return query;
  const out: string[] = [];
  let at = 0;
  for (const span of spans) {
    out.push(query.slice(at, span.start));
    at = span.end;
  }
  out.push(query.slice(at));
  return out.join('');
}

/** Remove every `FILTER ( ... )` call whose body is a parenthesised expression. */
export function dropFilters(query: string): string {
  return removeSpans(query, filterSpans(query));
}

/** One candidate per FILTER call, each with that one call removed (ceiling material). */
export function dropOneFilterCandidates(query: string): readonly string[] {
  return filterSpans(query).map((span) => removeSpans(query, [span]));
}

/** Align the answer's string literals with the gold's, exactly or case-insensitively (ceiling). */
export function goldLiterals(answer: string, gold: string): string | undefined {
  const mine = literalSpans(answer);
  if (mine.length === 0) return undefined;
  const theirs = literalValues(gold);
  const out: string[] = [];
  let at = 0;
  let changed = false;
  for (let index = 0; index < mine.length; index += 1) {
    const span = mine[index] as LiteralSpan;
    let replacement = span.value;
    if (!theirs.includes(span.value)) {
      const folded = theirs.filter((value) => value.toLowerCase() === span.value.toLowerCase());
      if (folded.length === 1) replacement = folded[0] as string;
      else if (mine.length === theirs.length) replacement = theirs[index] as string;
    }
    if (replacement === span.value) continue;
    changed = true;
    out.push(answer.slice(at, span.start), span.quote, replacement, span.quote);
    at = span.end;
  }
  if (!changed) return undefined;
  out.push(answer.slice(at));
  return out.join('');
}

/** The span of the first brace group of a query, if it writes one. */
function patternSpan(query: string): { readonly open: number; readonly close: number } | undefined {
  const syntax = sparqlSyntaxOf(query);
  const where = /\bwhere\b/iu.exec(syntax);
  const open = where === null ? syntax.indexOf('{') : syntax.indexOf('{', where.index + where[0].length);
  if (open === -1) return undefined;
  const close = closeOfPattern(syntax.slice(open));
  return close === -1 ? undefined : { open, close: open + close };
}

/** Swap the answer's graph pattern for the gold's, keeping the answer's projection and tail (ceiling). */
export function goldPattern(answer: string, gold: string): string | undefined {
  const mine = patternSpan(answer);
  const theirs = patternSpan(gold);
  if (mine === undefined || theirs === undefined) return undefined;
  const pattern = gold.slice(theirs.open, theirs.close + 1);
  if (answer.slice(mine.open, mine.close + 1) === pattern) return undefined;
  return `${answer.slice(0, mine.open)}${pattern}${answer.slice(mine.close + 1)}`;
}

/** The single class a target question belongs to, by first matching feature. */
export function classifyEmpty(
  query: string,
  gold: string,
  question: string,
  wouldNotRun: boolean,
): EmptyClass {
  if (wouldNotRun) return 'would-not-run';
  if (trailingModifiers(query) !== undefined) return 'limit';
  if (/\boptional\b/iu.test(sparqlSyntaxOf(query))) return 'optional';
  const mine = literalSpans(query);
  const goldSpans = literalSpans(gold);
  const theirs = goldSpans.map((span) => span.value);
  if (mine.some((span) => !theirs.includes(span.value) && theirs.some((value) => value.toLowerCase() === span.value.toLowerCase()))) {
    return 'literal-case';
  }
  if (mine.some((span) => goldSpans.some((theirSpan) => theirSpan.value === span.value && theirSpan.typed !== span.typed))) {
    return 'literal-type';
  }
  if (mine.some((span) => !theirs.includes(span.value))) return 'literal-missing';
  if (valueGapOf(query, gold, question).kind === 'subset') return 'missing-predicate';
  return 'other-structure';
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

function emptyClassTable(): Record<EmptyClass, number> {
  return EMPTY_CLASSES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as Record<EmptyClass, number>);
}

/** Replay every answer, price the rules and ceilings, and apply the pre-registered decision rule. */
export async function runEmptyGap(args: DissectionArgs): Promise<EmptyGapReport> {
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
  const classes = emptyClassTable();
  const classesByBucket: Record<string, Record<EmptyClass, number>> = {
    'answer-returned-nothing': emptyClassTable(),
    'answer-would-not-run:other': emptyClassTable(),
  };
  const tallies = new Map<string, MutableTally>(
    EMPTY_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByBaseline: {} }]),
  );
  let scored = 0;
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
        const isTarget = TARGET.has(bucket);
        if (isTarget) {
          bump(target, bucket);
          const kind = classifyEmpty(answerText, pair.gold, pair.question, bucket === 'answer-would-not-run:other');
          classes[kind] += 1;
          bump(classesByBucket[bucket] as Record<string, number>, kind);
        }
        const deterministic: readonly (readonly [string, string])[] = [
          ['drop-limit', dropLimit(answerText)],
          ['drop-filters', dropFilters(answerText)],
          ['lowercase-literals', lowercaseLiterals(answerText)],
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
        if (!isTarget) continue;
        // Ceilings read the gold (or try every single-filter deletion) to choose an edit, so they
        // only run on the questions this axis is about.
        const byRule = new Map<string, string[]>();
        const offer = (rule: string, candidate: string | undefined): void => {
          if (candidate === undefined || candidate === answerText) return;
          const list = byRule.get(rule) ?? [];
          if (!list.includes(candidate)) list.push(candidate);
          byRule.set(rule, list);
        };
        offer('oracle-gold-limit', goldLimit(answerText, pair.gold));
        offer('oracle-gold-literals', goldLiterals(answerText, pair.gold));
        for (const candidate of dropOneFilterCandidates(answerText)) offer('oracle-drop-filter', candidate);
        offer('oracle-gold-pattern', goldPattern(answerText, pair.gold));
        // A case counts once per rule however many candidates that rule offered.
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
  const rules: RuleTally[] = EMPTY_RULES.map(({ rule, kind }) => {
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
    classes,
    classesByBucket,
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

/** The lines an empty-result report prints: buckets, classes, each rule, then the verdict. */
export function describeEmptyGap(report: EmptyGapReport): readonly string[] {
  const lines = [
    `empty-gap: ${String(report.asked)} asked, ${String(report.scored)} replayed; `
      + `${EMPTY_BUCKETS.map((bucket) => `${bucket} ${String(report.target[bucket] ?? 0)}`).join(', ')}; `
      + `classes: ${EMPTY_CLASSES.map((name) => `${name} ${String(report.classes[name])}`).join(', ')}`,
  ];
  for (const entry of report.rules) {
    const moved = Object.entries(entry.winsByBaseline)
      .sort((left, right) => right[1] - left[1])
      .map(([bucket, count]) => `${bucket} ${String(count)}`)
      .join(', ');
    lines.push(
      `  ${entry.rule.padEnd(22)} ${entry.kind.padEnd(13)} changed ${String(entry.changed).padStart(4)}  `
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

export interface EmptyGapDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns zero on success. */
export async function main(argv: readonly string[], deps: EmptyGapDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseDissectionArgs(argv);
  const report = await runEmptyGap(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeEmptyGap(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
