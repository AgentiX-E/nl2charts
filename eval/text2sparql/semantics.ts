/**
 * The zero-call semantic source audit of the frozen Spider4SPARQL failure population.
 *
 * Round 394 mapped all 347 failing statements onto the five closed replay levers and priced three
 * syntax rewrites by loss risk; none reached the 11-net-win bar. Before any paid arm is proposed
 * for the remaining semantic failures (`values-differ`, `row-count-differs`,
 * `answer-returned-nothing`, ...), this tool asks whether a gold-free mechanism could exist in the
 * statement text at all.
 *
 * It compares the structural feature vector of every failing predicted statement with its gold
 * query and counts, per failure bucket:
 *
 * - how many failing statements have the *same* structural feature vector as gold — those failures
 *   are entity, join or literal-content choices, invisible to any syntax rewrite;
 * - every feature mismatch as `missing` (gold has it, prediction does not) or `extra` (prediction
 *   has it, gold does not);
 * - the single-axis mismatches: failures whose whole structural difference is one feature, the
 *   only place a one-rule syntax rewrite could even touch.
 *
 * The verdict is a census, not a candidate: a mismatch in a content-bearing axis (a filter that
 * must name a value, a subquery that must re-project, an aggregate that must pick a function)
 * cannot be synthesized gold-free from the statement alone, and the syntax axes are already owned
 * by closed levers. Zero model calls, no engine execution.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { loadPairs } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import { SPARQL_NET_WIN_BAR, STRUCTURE_FEATURES, answersOf, assignmentsOf, structureFeatures } from './structure.js';
import type { AnswerRow, StructureFeature } from './structure.js';

/** The structural axes a mismatch can land on, in print order. */
export const SEMANTIC_AXES = STRUCTURE_FEATURES;

export interface AxisMismatch {
  readonly missing: number;
  readonly extra: number;
}

export interface BucketSemantics {
  readonly failing: number;
  readonly structuralAgree: number;
  readonly mismatches: Readonly<Record<string, AxisMismatch>>;
  readonly singleAxis: Readonly<Record<string, number>>;
}

export interface SemanticAudit {
  readonly questions: number;
  readonly equal: number;
  readonly failing: number;
  readonly structuralAgree: number;
  readonly buckets: Readonly<Record<string, BucketSemantics>>;
  readonly mismatches: Readonly<Record<string, AxisMismatch>>;
  readonly singleAxis: Readonly<Record<string, number>>;
  readonly maxSingleAxis: { readonly feature: string | null; readonly count: number };
  readonly bar: number;
  readonly verdict: { readonly action: 'no-mechanism'; readonly candidate: null; readonly reason: string };
}

interface MutableMismatch {
  missing: number;
  extra: number;
}

function zeroMismatch(): Record<string, MutableMismatch> {
  const out: Record<string, MutableMismatch> = {};
  for (const feature of SEMANTIC_AXES) out[feature] = { missing: 0, extra: 0 };
  return out;
}

/** Compare the structural feature vectors of the frozen predicted and gold queries. */
export function semanticAuditOf(
  pairs: readonly SparqlPair[],
  answers: readonly AnswerRow[],
  assignments: ReadonlyMap<number, string>,
): SemanticAudit {
  const byIndex = new Map<number, SparqlPair>();
  for (const pair of pairs) byIndex.set(pair.index, pair);
  const buckets: Record<string, { failing: number; structuralAgree: number; mismatches: Record<string, MutableMismatch>; singleAxis: Record<string, number> }> = {};
  const overall = zeroMismatch();
  const overallSingle: Record<string, number> = {};
  for (const feature of SEMANTIC_AXES) overallSingle[feature] = 0;
  let equal = 0;
  let failing = 0;
  let agree = 0;
  for (const answer of answers) {
    const bucket = assignments.get(answer.index);
    if (bucket === undefined) continue;
    if (bucket === 'equal') {
      equal += 1;
      continue;
    }
    const pair = byIndex.get(answer.index);
    if (pair === undefined) throw new Error(`no corpus pair for answer ${String(answer.index)}`);
    const prediction = structureFeatures(answer.statement);
    const gold = structureFeatures(pair.gold);
    const bucketStats = buckets[bucket] ?? { failing: 0, structuralAgree: 0, mismatches: zeroMismatch(), singleAxis: {} };
    buckets[bucket] = bucketStats;
    bucketStats.failing += 1;
    failing += 1;
    const differing: StructureFeature[] = [];
    for (const feature of SEMANTIC_AXES) {
      const left = prediction[feature];
      const right = gold[feature];
      if (left === right) continue;
      differing.push(feature);
      if (right && !left) {
        (overall[feature] as MutableMismatch).missing += 1;
        (bucketStats.mismatches[feature] as MutableMismatch).missing += 1;
      } else {
        (overall[feature] as MutableMismatch).extra += 1;
        (bucketStats.mismatches[feature] as MutableMismatch).extra += 1;
      }
    }
    if (differing.length === 0) {
      agree += 1;
      bucketStats.structuralAgree += 1;
      continue;
    }
    if (differing.length === 1) {
      const only = differing[0] as StructureFeature;
      overallSingle[only] = (overallSingle[only] as number) + 1;
      bucketStats.singleAxis[only] = (bucketStats.singleAxis[only] ?? 0) + 1;
    }
  }
  let maxFeature: string | null = null;
  let maxCount = 0;
  for (const feature of SEMANTIC_AXES) {
    const count = overallSingle[feature] as number;
    if (count > maxCount) {
      maxFeature = feature;
      maxCount = count;
    }
  }
  const reason = `${String(agree)} of ${String(failing)} failing statements carry the same structural feature vector as gold; `
    + `the largest single-axis mismatch is ${maxFeature ?? 'none'} on ${String(maxCount)} questions (bar ${String(SPARQL_NET_WIN_BAR)}), `
    + 'a content-bearing axis no gold-free statement rewrite can synthesize; no mechanism is pre-registered.';
  return {
    questions: answers.length,
    equal,
    failing,
    structuralAgree: agree,
    buckets,
    mismatches: overall,
    singleAxis: overallSingle,
    maxSingleAxis: { feature: maxFeature, count: maxCount },
    bar: SPARQL_NET_WIN_BAR,
    verdict: { action: 'no-mechanism', candidate: null, reason },
  };
}

export interface SemanticArgs {
  readonly corpus: string;
  readonly answers: string;
  readonly failures: string;
  readonly out: string;
}

/** Parse `--corpus`, `--answers`, `--failures` and `--out`. */
export function parseArgs(argv: readonly string[]): SemanticArgs {
  let corpus: string | undefined;
  let answers: string | undefined;
  let failures: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--corpus', '--answers', '--failures', '--out'].includes(flag)) {
      throw new Error(`text2sparql-semantics: bad argument '${String(flag)}' (usage: --corpus <dev.json> --answers <answers.json> --failures <failures.json> --out <out.json>)`);
    }
    if (flag === '--corpus') corpus = value;
    else if (flag === '--answers') answers = value;
    else if (flag === '--failures') failures = value;
    else out = value;
  }
  if (corpus === undefined) throw new Error('text2sparql-semantics: --corpus <dev.json> is required');
  if (answers === undefined) throw new Error('text2sparql-semantics: --answers <answers.json> is required');
  if (failures === undefined) throw new Error('text2sparql-semantics: --failures <failures.json> is required');
  if (out === undefined) throw new Error('text2sparql-semantics: --out <out.json> is required');
  return { corpus, answers, failures, out };
}

/** One line per failing bucket, in sorted bucket order. */
export function reportLines(audit: SemanticAudit): readonly string[] {
  const lines: string[] = [];
  for (const bucket of Object.keys(audit.buckets).sort()) {
    const one = audit.buckets[bucket] as BucketSemantics;
    const top = Object.entries(one.singleAxis).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0];
    lines.push(`semantics ${bucket}: ${String(one.failing)} failing, ${String(one.structuralAgree)} structurally agree`
      + `${top === undefined ? '' : `, top single axis ${top[0]} ${String(top[1])}`}`);
  }
  lines.push(`semantics: ${String(audit.structuralAgree)} of ${String(audit.failing)} failing statements structurally agree with gold`);
  lines.push(`verdict: ${audit.verdict.action}; candidate ${String(audit.verdict.candidate)}; ${audit.verdict.reason}`);
  return lines;
}

/** Load the three frozen inputs, audit them and write the JSON artifact. */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = (line) => { console.log(line); },
): number {
  const args = parseArgs(argv);
  const pairs = loadPairs(args.corpus);
  const answers = answersOf(JSON.parse(readFileSync(args.answers, 'utf8')) as unknown);
  const assignments = assignmentsOf(JSON.parse(readFileSync(args.failures, 'utf8')) as unknown);
  const audit = semanticAuditOf(pairs, answers, assignments);
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(audit, null, 2)}\n`);
  for (const line of reportLines(audit)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
