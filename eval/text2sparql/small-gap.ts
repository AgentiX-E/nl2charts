/**
 * What a zero-call edit can recover of the last two non-equal Text2SPARQL buckets.
 *
 * Round 365 split the 1,034 Spider4SPARQL dev failures into disjoint buckets. The join axis closed
 * in round 366, the projection axis in round 367, the empty-result axis in round 368 and the
 * residual row-count/values axis in round 369. Two buckets have no conclusion yet: the 8
 * `duplicates-differ` answers, where both sides return the same distinct tuples but a different
 * multiplicity, and the 6 `gold-would-not-run` questions, where the gold itself fails to run. The
 * bar for a paid arm is 1.0pp of 1,034 questions = 11 questions, with none of the 687 equal
 * answers broken.
 *
 * This tool settles both from the frozen vocabulary answers by replay:
 *
 * 1. **Duplicates.** Each target question is filed by the SELECT modifier pair: `distinct-missing`
 *    (gold has DISTINCT, answer does not), `distinct-extra` (answer has it, gold does not),
 *    `both-distinct` (both carry it yet multiplicity still differs) or `neither-distinct` (neither
 *    carries it, the answer joins one row too many). Two deterministic edits run over every scored
 *    answer, equal ones included: `add-distinct` and `drop-distinct`; a free edit is adopted only
 *    when it wins without losing. Two ceilings read the gold on the duplicate questions only:
 *    `oracle-gold-distinct` aligns the answer's DISTINCT flag with the gold's, and
 *    `oracle-distinct-choice` tries aligning, adding and dropping and takes the first that works.
 * 2. **Gold failures.** A question whose gold does not run is decided before the answer is read —
 *    no answer-side edit can change its bucket — so the population is only classified, by whether
 *    the gold overran the statement budget (`stopped`) or was refused by the engine (`refused`).
 *    The recoverable population for the decision is therefore the duplicate count alone.
 *
 * The comparison is the board's own `bucketOf` rather than a second judge: an inventory that
 * disagreed with the score it explains would close an axis the board counted differently.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { loadPairs, normaliseGold } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import type { RuleKind } from './empty-gap.js';
import { bucketOf, digestOf, parseDissectionArgs } from './failures.js';
import type { AnswersDigest, Bucket, DissectionArgs } from './failures.js';
import { kgFilesIn, openKg } from './kg.js';
import { attribute, predictionsOf } from './reference.js';
import { addDistinct, alignDistinct, dropDistinct, hasDistinct } from './residual-gap.js';
import { runStatement } from './run.js';

/** The two buckets the small-population axis is about, in the order a report prints them. */
export const SMALL_BUCKETS: readonly Bucket[] = [
  'duplicates-differ',
  'gold-would-not-run',
];
const TARGET: ReadonlySet<Bucket> = new Set(SMALL_BUCKETS);
/** The target questions an answer-side edit can actually move. */
const RECOVERABLE: ReadonlySet<Bucket> = new Set(['duplicates-differ']);

/** The single-label classes a duplicate question is assigned, in first-match order. */
export const DUPLICATE_CLASSES = [
  'distinct-missing',
  'distinct-extra',
  'neither-distinct',
  'both-distinct',
] as const;
export type DuplicateClass = (typeof DUPLICATE_CLASSES)[number];

/** The single-label classes a failed gold is assigned. */
export const GOLD_FAILURE_CLASSES = ['stopped', 'refused'] as const;
export type GoldFailureClass = (typeof GOLD_FAILURE_CLASSES)[number];

export const SMALL_RULES: readonly { readonly rule: string; readonly kind: RuleKind }[] = [
  { rule: 'add-distinct', kind: 'deterministic' },
  { rule: 'drop-distinct', kind: 'deterministic' },
  { rule: 'oracle-gold-distinct', kind: 'ceiling' },
  { rule: 'oracle-distinct-choice', kind: 'ceiling' },
];

export interface SmallRuleTally {
  readonly rule: string;
  readonly kind: RuleKind;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  /** Wins counted by the bucket the question was in before the rewrite. */
  readonly winsByBaseline: Readonly<Record<string, number>>;
}

export interface SmallGapReport {
  readonly corpus: string;
  readonly answers: string;
  readonly answersDigest: AnswersDigest;
  readonly asked: number;
  readonly scored: number;
  readonly baseline: Readonly<Record<string, number>>;
  readonly target: Readonly<Record<string, number>>;
  readonly duplicateClasses: Readonly<Record<DuplicateClass, number>>;
  readonly goldFailures: Readonly<Record<GoldFailureClass, number>>;
  readonly rules: readonly SmallRuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    /** Target questions an answer edit can move; gold failures are excluded by construction. */
    readonly recoverable: number;
    readonly closes: boolean;
  };
}

/** The modifier pair a duplicate question is filed under. */
export function classifyDuplicate(answer: string, gold: string): DuplicateClass {
  const goldDistinct = hasDistinct(gold);
  const answerDistinct = hasDistinct(answer);
  if (goldDistinct && answerDistinct) return 'both-distinct';
  if (goldDistinct) return 'distinct-missing';
  if (answerDistinct) return 'distinct-extra';
  return 'neither-distinct';
}

/** Why a gold statement did not run: the harness budget stopped it, or the engine refused it. */
export function classifyGoldFailure(gold: { readonly why: string; readonly stopped?: true }): GoldFailureClass {
  if (gold.stopped === true || /ran longer than/u.test(gold.why)) return 'stopped';
  return 'refused';
}

function duplicateClassTable(): Record<DuplicateClass, number> {
  return { 'distinct-missing': 0, 'distinct-extra': 0, 'neither-distinct': 0, 'both-distinct': 0 };
}

function goldFailureTable(): Record<GoldFailureClass, number> {
  return { stopped: 0, refused: 0 };
}

function bump(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

interface MutableTally {
  changed: number;
  wins: number;
  losses: number;
  winsByBaseline: Record<string, number>;
}

/** Replay the frozen answers and settle both remaining buckets in one pass. */
export async function runSmallGap(args: DissectionArgs): Promise<SmallGapReport> {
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
  const duplicateClasses = duplicateClassTable();
  const goldFailures = goldFailureTable();
  const tallies = new Map<string, MutableTally>(
    SMALL_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByBaseline: {} }]),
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
          if (!gold.ok) goldFailures[classifyGoldFailure(gold)] += 1;
          else duplicateClasses[classifyDuplicate(answerText, pair.gold)] += 1;
        }
        const deterministic: readonly (readonly [string, string | undefined])[] = [
          ['add-distinct', addDistinct(answerText)],
          ['drop-distinct', dropDistinct(answerText)],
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
        // A gold failure is decided before the answer is read: no answer edit can move its bucket,
        // so the ceilings only run where the answer can still change the verdict.
        if (!RECOVERABLE.has(bucket)) continue;
        const byRule = new Map<string, string[]>();
        const offer = (rule: string, candidate: string | undefined): void => {
          if (candidate === undefined || candidate === answerText) return;
          const list = byRule.get(rule) ?? [];
          if (!list.includes(candidate)) list.push(candidate);
          byRule.set(rule, list);
        };
        offer('oracle-gold-distinct', alignDistinct(answerText, pair.gold));
        offer('oracle-distinct-choice', alignDistinct(answerText, pair.gold));
        offer('oracle-distinct-choice', addDistinct(answerText));
        offer('oracle-distinct-choice', dropDistinct(answerText));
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
  const rules: SmallRuleTally[] = SMALL_RULES.map(({ rule, kind }) => {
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
    duplicateClasses,
    goldFailures,
    rules,
    decision: {
      bar,
      bestRule: best.rule,
      bestWins: best.wins,
      bestLosses: best.losses,
      recoverable: target['duplicates-differ'] ?? 0,
      closes: !qualifies,
    },
  };
}

/** The lines a small-population report prints: buckets and classes, each rule, then the verdict. */
export function describeSmallGap(report: SmallGapReport): readonly string[] {
  const lines = [
    `small-gap: ${String(report.asked)} asked, ${String(report.scored)} replayed; `
      + `${SMALL_BUCKETS.map((bucket) => `${bucket} ${String(report.target[bucket] ?? 0)}`).join(', ')}; `
      + `recoverable ${String(report.decision.recoverable)}`,
    `  duplicates: ${DUPLICATE_CLASSES.map((name) => `${name} ${String(report.duplicateClasses[name])}`).join(', ')}; `
      + `gold-failures: ${GOLD_FAILURE_CLASSES.map((name) => `${name} ${String(report.goldFailures[name])}`).join(', ')}`,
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
      + `${String(report.decision.bestWins)} wins / ${String(report.decision.bestLosses)} losses, `
      + `recoverable ${String(report.decision.recoverable)} — `
      + (report.decision.closes ? 'axis closes without spend' : 'bar met; a paired arm may be dispatched'),
  );
  return lines;
}

export interface SmallGapDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns zero on success. */
export async function main(argv: readonly string[], deps: SmallGapDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseDissectionArgs(argv);
  const report = await runSmallGap(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeSmallGap(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
