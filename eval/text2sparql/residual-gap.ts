/**
 * What a zero-call edit can recover of the two residual Text2SPARQL buckets.
 *
 * Round 365 split the 1,034 Spider4SPARQL dev failures into disjoint buckets. The join axis closed
 * in round 366, the projection axis in round 367 and the empty-result axis in round 368. The two
 * buckets still unpriced are the ones that changed the rows themselves: `row-count-differs` (85)
 * and `values-differ` (66). Both have been described before, but neither has been priced against
 * the bar the project sets for a paid arm: 1.0pp of 1,034 questions = 11 questions, with none of
 * the 687 equal answers broken.
 *
 * This tool prices that population from the frozen vocabulary answers by replay:
 *
 * 1. **Deterministic rules** — syntactic edits applied to every scored answer, equal ones included:
 *    `drop-limit` (remove a trailing LIMIT/OFFSET modifier), `lowercase-literals` (fold quoted
 *    strings to lower case), `add-distinct` and `drop-distinct` (toggle the SELECT modifier) and
 *    `drop-count-distinct` (drop the DISTINCT inside COUNT(DISTINCT ...)). A rewrite that wins
 *    eleven and breaks one is reported with both numbers beside the bar, because a free edit is
 *    adopted only when it does not lose.
 * 2. **Ceilings** — edits that read the gold to choose an edit, run on the target questions only:
 *    `oracle-gold-limit` copies the gold's trailing modifier, `oracle-gold-distinct` aligns the
 *    SELECT modifier with the gold's, `oracle-gold-literals` aligns the answer's literals with the
 *    gold's, and `oracle-gold-pattern` swaps the answer's graph pattern for the gold's while
 *    keeping the answer's projection and modifiers. If even these cannot reach the bar, the axis
 *    closes without spend.
 *
 * ## What the classes exist to show
 *
 * Every target question is assigned one class by first matching feature, from the strongest
 * syntactic fact to the weakest: `limit` (the trailing modifier differs), `distinct`,
 * `aggregate-missing`, `aggregate-extra`, `count-distinct`, `grouping`, `ordering`,
 * `literal-case`, `literal-missing`, and the predicate-set relation read by `valueGapOf`
 * (`predicate-subset`, `predicate-superset`, `predicate-mixed`), then `other-structure`. A single
 * label is used so the classes sum to the population.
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
import {
  dropLimit,
  goldLimit,
  goldLiterals,
  goldPattern,
  literalSpans,
  lowercaseLiterals,
  trailingModifiers,
} from './empty-gap.js';
import type { RuleKind } from './empty-gap.js';
import { bucketOf, digestOf, parseDissectionArgs } from './failures.js';
import type { AnswersDigest, Bucket, DissectionArgs } from './failures.js';
import { kgFilesIn, openKg } from './kg.js';
import { attribute, predictionsOf } from './reference.js';
import { runStatement } from './run.js';
import { valueGapOf } from './values.js';

/** The two buckets the residual axis is about, in the order a report prints them. */
export const RESIDUAL_BUCKETS: readonly Bucket[] = [
  'row-count-differs',
  'values-differ',
];
const TARGET: ReadonlySet<Bucket> = new Set(RESIDUAL_BUCKETS);

/** The single-label classes a target question is assigned, in first-match order. */
export const RESIDUAL_CLASSES = [
  'limit',
  'distinct',
  'aggregate-missing',
  'aggregate-extra',
  'count-distinct',
  'grouping',
  'ordering',
  'literal-case',
  'literal-missing',
  'predicate-subset',
  'predicate-superset',
  'predicate-mixed',
  'other-structure',
] as const;
export type ResidualClass = (typeof RESIDUAL_CLASSES)[number];

export const RESIDUAL_RULES: readonly { readonly rule: string; readonly kind: RuleKind }[] = [
  { rule: 'drop-limit', kind: 'deterministic' },
  { rule: 'lowercase-literals', kind: 'deterministic' },
  { rule: 'add-distinct', kind: 'deterministic' },
  { rule: 'drop-distinct', kind: 'deterministic' },
  { rule: 'drop-count-distinct', kind: 'deterministic' },
  { rule: 'oracle-gold-limit', kind: 'ceiling' },
  { rule: 'oracle-gold-distinct', kind: 'ceiling' },
  { rule: 'oracle-gold-literals', kind: 'ceiling' },
  { rule: 'oracle-gold-pattern', kind: 'ceiling' },
];

export interface ResidualRuleTally {
  readonly rule: string;
  readonly kind: RuleKind;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  /** Wins counted by the bucket the question was in before the rewrite. */
  readonly winsByBaseline: Readonly<Record<string, number>>;
}

export interface ResidualGapReport {
  readonly corpus: string;
  readonly answers: string;
  readonly answersDigest: AnswersDigest;
  readonly asked: number;
  readonly scored: number;
  readonly baseline: Readonly<Record<string, number>>;
  readonly target: Readonly<Record<string, number>>;
  readonly classes: Readonly<Record<ResidualClass, number>>;
  readonly classesByBucket: Readonly<Record<string, Readonly<Record<ResidualClass, number>>>>;
  readonly rules: readonly ResidualRuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    readonly closes: boolean;
  };
}

/** The span of the SELECT keyword, skipping one that is part of a variable or a prefixed name. */
export function selectKeywordSpan(query: string): { readonly start: number; readonly end: number } | undefined {
  const match = /(?<![?$:\w])select\b/iu.exec(sparqlSyntaxOf(query));
  return match === null ? undefined : { start: match.index, end: match.index + match[0].length };
}

/** Whether the query's SELECT carries the DISTINCT modifier (not one inside an aggregate). */
export function hasDistinct(query: string): boolean {
  const span = selectKeywordSpan(query);
  if (span === undefined) return false;
  return /^\s*distinct\b/iu.test(sparqlSyntaxOf(query).slice(span.end));
}

/** Insert DISTINCT after SELECT when it is absent (ceiling material and deterministic edit). */
export function addDistinct(query: string): string | undefined {
  const span = selectKeywordSpan(query);
  if (span === undefined || hasDistinct(query)) return undefined;
  return `${query.slice(0, span.end)} distinct${query.slice(span.end)}`;
}

/** Remove a SELECT DISTINCT modifier when it is present. */
export function dropDistinct(query: string): string | undefined {
  const span = selectKeywordSpan(query);
  if (span === undefined) return undefined;
  const syntax = sparqlSyntaxOf(query);
  const match = /^\s*distinct\b/iu.exec(syntax.slice(span.end));
  if (match === null) return undefined;
  const end = span.end + match[0].length;
  return `${query.slice(0, span.end)} ${query.slice(end).replace(/^\s+/u, '')}`;
}

const AGGREGATE = /(?<![?$:\w])(?:count|sum|avg|min|max|sample|group_concat)\s*\(/iu;
const COUNT_DISTINCT = /(?<![?$:\w])count\s*\(\s*distinct\b/iu;

/** Whether the query calls an aggregate function anywhere in its syntax. */
export function hasAggregate(query: string): boolean {
  return AGGREGATE.test(sparqlSyntaxOf(query));
}

/** Whether the query calls COUNT(DISTINCT ...). */
export function hasCountDistinct(query: string): boolean {
  return COUNT_DISTINCT.test(sparqlSyntaxOf(query));
}

/** Drop every DISTINCT inside COUNT(DISTINCT ...), normalising the whitespace around it. */
export function dropCountDistinct(query: string): string | undefined {
  const syntax = sparqlSyntaxOf(query);
  const pattern = /(?<![?$:\w])count\s*\(\s*distinct\b/giu;
  let out = '';
  let at = 0;
  let changed = false;
  for (const match of syntax.matchAll(pattern)) {
    const distinctAt = match.index + match[0].length - 'distinct'.length;
    let start = distinctAt;
    while (start > 0 && /\s/u.test(syntax[start - 1] as string)) start -= 1;
    let end = match.index + match[0].length;
    while (end < syntax.length && /\s/u.test(syntax[end] as string)) end += 1;
    out += query.slice(at, start);
    at = end;
    changed = true;
  }
  if (!changed) return undefined;
  return `${out}${query.slice(at)}`;
}

/** The clause text after the first group pattern, or the whole syntax when there is none. */
function tailOf(query: string): string {
  const syntax = sparqlSyntaxOf(query);
  const close = closeOfPattern(syntax);
  return close === -1 ? syntax : syntax.slice(close + 1);
}

/** Whether the query groups rows after its pattern. */
export function hasGroupBy(query: string): boolean {
  return /\bgroup\s+by\b/iu.test(tailOf(query));
}

/** Whether the query orders rows after its pattern. */
export function hasOrderBy(query: string): boolean {
  return /\border\s+by\b/iu.test(tailOf(query));
}

/** Align the SELECT DISTINCT modifier with the gold's (ceiling material). */
export function alignDistinct(answer: string, gold: string): string | undefined {
  const mine = hasDistinct(answer);
  const theirs = hasDistinct(gold);
  if (mine === theirs) return undefined;
  return theirs ? addDistinct(answer) : dropDistinct(answer);
}

function normalizedModifier(query: string): string {
  return (trailingModifiers(query) ?? '').replace(/\s+/gu, ' ').toLowerCase();
}

/** The single class a target question belongs to, by first matching feature. */
export function classifyResidual(query: string, gold: string, question: string): ResidualClass {
  if (normalizedModifier(query) !== normalizedModifier(gold)) return 'limit';
  if (hasDistinct(query) !== hasDistinct(gold)) return 'distinct';
  const mineAgg = hasAggregate(query);
  const goldAgg = hasAggregate(gold);
  if (goldAgg && !mineAgg) return 'aggregate-missing';
  if (mineAgg && !goldAgg) return 'aggregate-extra';
  if (hasCountDistinct(query) !== hasCountDistinct(gold)) return 'count-distinct';
  if (hasGroupBy(query) !== hasGroupBy(gold)) return 'grouping';
  if (hasOrderBy(query) !== hasOrderBy(gold)) return 'ordering';
  const mine = literalSpans(query);
  const goldSpans = literalSpans(gold);
  const theirs = goldSpans.map((span) => span.value);
  if (mine.some((span) => !theirs.includes(span.value)
    && theirs.some((value) => value.toLowerCase() === span.value.toLowerCase()))) {
    return 'literal-case';
  }
  if (mine.some((span) => !theirs.includes(span.value))) return 'literal-missing';
  const kind = valueGapOf(query, gold, question).kind;
  if (kind === 'subset') return 'predicate-subset';
  if (kind === 'superset') return 'predicate-superset';
  if (kind === 'mixed') return 'predicate-mixed';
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

function residualClassTable(): Record<ResidualClass, number> {
  return RESIDUAL_CLASSES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as Record<ResidualClass, number>);
}

/** Replay every answer, price the rules and ceilings, and apply the pre-registered decision rule. */
export async function runResidualGap(args: DissectionArgs): Promise<ResidualGapReport> {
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
  const classes = residualClassTable();
  const classesByBucket: Record<string, Record<ResidualClass, number>> = {
    'row-count-differs': residualClassTable(),
    'values-differ': residualClassTable(),
  };
  const tallies = new Map<string, MutableTally>(
    RESIDUAL_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByBaseline: {} }]),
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
          const kind = classifyResidual(answerText, pair.gold, pair.question);
          classes[kind] += 1;
          bump(classesByBucket[bucket] as Record<string, number>, kind);
        }
        const deterministic: readonly (readonly [string, string | undefined])[] = [
          ['drop-limit', dropLimit(answerText)],
          ['lowercase-literals', lowercaseLiterals(answerText)],
          ['add-distinct', addDistinct(answerText)],
          ['drop-distinct', dropDistinct(answerText)],
          ['drop-count-distinct', dropCountDistinct(answerText)],
        ];
        for (const [rule, candidate] of deterministic) {
          if (candidate === undefined || candidate === answerText) continue;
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
        // Ceilings read the gold to choose an edit, so they only run on the questions this axis is
        // about. A case counts once per rule however many candidates that rule offered.
        const byRule = new Map<string, string[]>();
        const offer = (rule: string, candidate: string | undefined): void => {
          if (candidate === undefined || candidate === answerText) return;
          const list = byRule.get(rule) ?? [];
          if (!list.includes(candidate)) list.push(candidate);
          byRule.set(rule, list);
        };
        offer('oracle-gold-limit', goldLimit(answerText, pair.gold));
        offer('oracle-gold-distinct', alignDistinct(answerText, pair.gold));
        offer('oracle-gold-literals', goldLiterals(answerText, pair.gold));
        offer('oracle-gold-pattern', goldPattern(answerText, pair.gold));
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
  const rules: ResidualRuleTally[] = RESIDUAL_RULES.map(({ rule, kind }) => {
    const tally = tallies.get(rule) as MutableTally;
    return { rule, kind, ...tally };
  });
  const deterministic = rules.filter((entry) => entry.kind === 'deterministic');
  const best = deterministic.reduce((left, right) => {
    if (right.wins > left.wins) return right;
    if (right.wins === left.wins && right.losses < left.losses) return right;
    return left;
  });
  const bar = Math.ceil(pairs.length / 100);
  const qualifies = deterministic.some((entry) => entry.wins >= bar && entry.losses === 0);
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
      closes: !qualifies,
    },
  };
}

/** The lines a residual report prints: buckets, classes, each rule, then the verdict. */
export function describeResidualGap(report: ResidualGapReport): readonly string[] {
  const lines = [
    `residual-gap: ${String(report.asked)} asked, ${String(report.scored)} replayed; `
      + `${RESIDUAL_BUCKETS.map((bucket) => `${bucket} ${String(report.target[bucket] ?? 0)}`).join(', ')}; `
      + `classes: ${RESIDUAL_CLASSES.map((name) => `${name} ${String(report.classes[name])}`).join(', ')}`,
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

export interface ResidualGapDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns zero on success. */
export async function main(argv: readonly string[], deps: ResidualGapDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseDissectionArgs(argv);
  const report = await runResidualGap(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeResidualGap(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
