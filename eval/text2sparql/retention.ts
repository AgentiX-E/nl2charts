/**
 * What a zero-call rewrite can keep of the predicates a failed answer dropped.
 *
 * Round 365 split the Spider4SPARQL failures into eleven disjoint buckets and found the two largest
 * reconstructible ones: `row-count-differs` (85) and `values-differ` (66). In `values-differ` every
 * dropped predicate was a join (61 predicates, zero class/literal/path), and the mixed cases
 * substituted 75 property names. That is a shape, not a work item: the question is whether any
 * rewrite that costs no model call can reach the bar the project sets for a paid arm (1.0pp of
 * 1,034 questions = 11 questions) without flipping any answer that is already equal.
 *
 * This tool answers that question by replay, and it prices two kinds of edit:
 *
 * 1. **Deterministic rules** — `add-distinct` and `drop-distinct` are syntactic edits to the
 *    answer alone. They are priced on every answer, equal ones included, so a rule that wins ten
 *    and breaks one is reported with both numbers beside the bar.
 * 2. **An oracle ceiling** — `oracle-join-insert` adds the gold's own triples for the join
 *    predicates the answer dropped, which no product rule can do because it reads the gold. It is
 *    labelled a ceiling: if even with the gold's join in hand fewer than 11 questions become equal,
 *    no deterministic join-retention rule can reach the bar, and the axis closes without spend.
 *
 * The baseline is reconciled against the dissection's own bucket names, and the comparison is the
 * board's `bucketOf` rather than a second judge: an inventory that disagreed with the score it is
 * explaining would close an axis the board had counted differently.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { loadPairs, normaliseGold } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import { bucketOf, digestOf, parseDissectionArgs } from './failures.js';
import type { AnswersDigest, Bucket, DissectionArgs } from './failures.js';
import { kgFilesIn, openKg } from './kg.js';
import { attribute, predictionsOf } from './reference.js';
import { runStatement } from './run.js';
import { keyOf, prefixMapOf, triplesOf, valueGapOf } from './values.js';
import type { Term, Triple } from './values.js';

/** The two buckets the join-retention question is about, in the order a report prints them. */
export const TARGET_BUCKETS: readonly Bucket[] = ['row-count-differs', 'values-differ'];
const TARGET: ReadonlySet<Bucket> = new Set(TARGET_BUCKETS);

export const RETENTION_RULES: readonly { readonly rule: string; readonly kind: 'deterministic' | 'ceiling' }[] = [
  { rule: 'add-distinct', kind: 'deterministic' },
  { rule: 'drop-distinct', kind: 'deterministic' },
  { rule: 'oracle-join-insert', kind: 'ceiling' },
];

export interface RuleTally {
  readonly rule: string;
  readonly kind: 'deterministic' | 'ceiling';
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  /** Wins counted by the bucket the question was in before the rewrite. */
  readonly winsByBaseline: Readonly<Record<string, number>>;
}

export interface RetentionReport {
  readonly corpus: string;
  readonly answers: string;
  readonly answersDigest: AnswersDigest;
  readonly asked: number;
  readonly scored: number;
  readonly baseline: Readonly<Record<string, number>>;
  readonly target: Readonly<Record<string, number>>;
  readonly rules: readonly RuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    readonly closes: boolean;
  };
}

/** Put `DISTINCT` after the projection keyword, unless the answer already carries one. */
export function addDistinct(query: string): string {
  const match = /\bSELECT\b/iu.exec(query);
  if (match === null) return query;
  const end = match.index + match[0].length;
  if (/^\s+DISTINCT\b/iu.test(query.slice(end))) return query;
  return `${query.slice(0, end)} DISTINCT${query.slice(end)}`;
}

/** Remove a `DISTINCT` right after the projection keyword, when one is there. */
export function dropDistinct(query: string): string {
  const match = /\bSELECT\s+DISTINCT\b/iu.exec(query);
  if (match === null) return query;
  const keyword = match[0].slice(0, 6);
  return `${query.slice(0, match.index)}${keyword}${query.slice(match.index + match[0].length)}`;
}

/** One term as SPARQL text: a variable, an IRI, a prefixed name with its `#` escaped, or a string. */
export function formatTerm(term: Term): string {
  if (term.kind === 'var') return `?${term.name}`;
  if (term.kind === 'iri') return `<${term.iri}>`;
  if (term.kind === 'prefixed') return `${term.prefix}:${term.local.replace(/#/gu, '\\#')}`;
  return `"${term.text.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`;
}

export function formatTriple(triple: Triple): string {
  return `${formatTerm(triple.subject)} ${formatTerm(triple.predicate)} ${formatTerm(triple.object)}`;
}

/**
 * The gold triples whose predicates the answer dropped as joins, formatted for insertion.
 *
 * Only predicates the gap census calls `join` qualify: a dropped literal predicate is a value
 * grounding question, and a path cannot be spelled as one triple. The result is gold-derived and
 * therefore a ceiling material, never a product rule.
 */
export function missingJoinTriples(answer: string, gold: string): string[] {
  const gap = valueGapOf(answer, gold, '');
  const keys = new Set(gap.shapes.filter((read) => read.shape === 'join').map((read) => read.predicate));
  if (keys.size === 0) return [];
  const prefixes = prefixMapOf(`${gold}\n${answer}`);
  const patterns: string[] = [];
  for (const triple of triplesOf(gold)) {
    if (triple.path) continue;
    if (keys.has(keyOf(triple.predicate, prefixes) as string)) patterns.push(formatTriple(triple));
  }
  return patterns;
}

/** Insert triple patterns before the outer closing brace of the answer's group pattern. */
export function insertPatterns(answer: string, patterns: readonly string[]): string {
  if (patterns.length === 0) return answer;
  const close = answer.lastIndexOf('}');
  if (close === -1) return answer;
  const before = answer.slice(0, close).replace(/\s+$/u, '');
  const after = answer.slice(close);
  const separator = /[.{;]$/u.test(before) ? '\n' : ' .\n';
  const body = patterns.map((pattern) => `  ${pattern} .`).join('\n');
  return `${before}${separator}${body}\n${after}`;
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

/** Replay every answer, price the three edits, and apply the pre-registered decision rule. */
export async function runRetention(args: DissectionArgs): Promise<RetentionReport> {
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
    RETENTION_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByBaseline: {} }]),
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
        const answer = await runStatement(engine, normaliseGold(statement));
        const bucket = bucketOf({ statement, gold, answer });
        bump(baseline, bucket);
        if (TARGET.has(bucket)) bump(target, bucket);
        const answerText = normaliseGold(statement);
        const candidates: readonly (readonly [string, string])[] = [
          ['add-distinct', addDistinct(answerText)],
          ['drop-distinct', dropDistinct(answerText)],
          [
            'oracle-join-insert',
            TARGET.has(bucket) ? insertPatterns(answerText, missingJoinTriples(answerText, pair.gold)) : answerText,
          ],
        ];
        for (const [rule, candidate] of candidates) {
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
      }
    } finally {
      await engine.close();
    }
  }
  const rules: RuleTally[] = RETENTION_RULES.map(({ rule, kind }) => {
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

/** The lines a retention report prints: baseline, target, each rule, then the verdict. */
export function describeRetention(report: RetentionReport): readonly string[] {
  const lines = [
    `retention: ${String(report.asked)} asked, ${String(report.scored)} replayed; `
      + `${TARGET_BUCKETS.map((bucket) => `${bucket} ${String(report.target[bucket] ?? 0)}`).join(', ')}`,
  ];
  for (const entry of report.rules) {
    const moved = Object.entries(entry.winsByBaseline)
      .sort((left, right) => right[1] - left[1])
      .map(([bucket, count]) => `${bucket} ${String(count)}`)
      .join(', ');
    lines.push(
      `  ${entry.rule.padEnd(20)} ${entry.kind.padEnd(13)} changed ${String(entry.changed).padStart(4)}  `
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

export interface RetentionDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns zero on success. */
export async function main(argv: readonly string[], deps: RetentionDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseDissectionArgs(argv);
  const report = await runRetention(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeRetention(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
