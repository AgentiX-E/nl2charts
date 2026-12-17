/**
 * The structural census of the frozen Spider4SPARQL failure population, and syntax-level headroom.
 *
 * Round 365 split the 1,034 Spider4SPARQL dev questions into disjoint buckets. Rounds 369-370
 * closed the last replay axes with zero-call deterministic edits, leaving five closed levers with
 * no paid dispatch. This tool answers the next structural question without a model call or a
 * database execution:
 *
 * - it counts the SPARQL structural features of the 687 equal and 347 failing statements in the
 *   frozen vocabulary answers (class assertions, aggregate, GROUP BY, ORDER BY, LIMIT, DISTINCT,
 *   COUNT(DISTINCT ...), FILTER, subqueries, UNION, OPTIONAL, PREFIX, language tags, labels, date
 *   functions) and maps them onto the plan's seven structural axes;
 * - it verifies that every failing question belongs to a bucket already owned by a closed replay
 *   lever, so no unpriced bucket remains;
 * - it prices three gold-free, engine-free closed-form query rewrites by syntax loss risk: how
 *   many failing statements a rewrite touches minus how many of the 687 equal statements it would
 *   touch as well. A rewrite that would have to move passing answers cannot be adopted for free;
 *
 * The net ceiling is compared with the 11-net-win bar (1.0pp of 1,034). A candidate is
 * pre-registered only when it is the unique candidate at or above the bar; zero or several leave
 * the round at `no-preregistration`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from '../graph/entry.js';

/** The bar for a paid Text2Sparql arm: 1.0pp of 1,034 questions, rounded to 11 net wins. */
export const SPARQL_NET_WIN_BAR = 11;

/** The structural features counted on every predicted statement, in print order. */
export const STRUCTURE_FEATURES = [
  'class-assertion',
  'aggregate',
  'group-by',
  'order-by',
  'limit',
  'distinct',
  'count-distinct',
  'filter',
  'subquery',
  'union',
  'optional',
  'prefix',
  'language-tag',
  'label',
  'year-function',
] as const;

export type StructureFeature = (typeof STRUCTURE_FEATURES)[number];

/** The plan's structural axes, each derived from the statement features. */
export const STRUCTURE_AXES = [
  'missing-class-assertion',
  'aggregate',
  'order-limit',
  'distinct',
  'label',
  'prefix-language',
  'date-filter',
  'subquery',
  'union',
  'optional',
] as const;

export type StructureAxis = (typeof STRUCTURE_AXES)[number];

/** The gold-free closed-form rewrite candidates this tool prices. */
export const STRUCTURE_CANDIDATE_IDS = [
  'limit-from-superlative',
  'drop-count-distinct',
  'year-boundary-filter',
] as const;

export type StructureCandidateId = (typeof STRUCTURE_CANDIDATE_IDS)[number];

/** Which closed replay lever already owns each failure bucket. */
export const CLOSED_BUCKET_LEVERS: Readonly<Record<string, string>> = {
  'answer-would-not-run:other': 'empty-rewrite',
  'answer-returned-nothing': 'empty-rewrite',
  'columns-differ': 'projection-rewrite',
  'columns-projection:model-more': 'projection-rewrite',
  'columns-projection:gold-more': 'projection-rewrite',
  'columns-reordered': 'projection-rewrite',
  'row-count-differs': 'residual-rewrite',
  'values-differ': 'residual-rewrite',
  'duplicates-differ': 'duplicates-rewrite',
  'gold-would-not-run': 'duplicates-rewrite',
};

const FEATURE_DETECTORS: Readonly<Record<StructureFeature, RegExp>> = {
  'class-assertion': /\brdf:type\b|(?:^|\s)a\s+(?:<[^>]*>|:?[A-Za-z_][\w-]*:[A-Za-z_][\w-]*|:[A-Za-z_][\w-]*)/,
  aggregate: /(?<![?\w])(?:COUNT|SUM|AVG|MIN|MAX)\s*\(/i,
  'group-by': /\bGROUP\s+BY\b/i,
  'order-by': /\bORDER\s+BY\b/i,
  limit: /\bLIMIT\b/i,
  distinct: /(?<![?\w])DISTINCT\b/i,
  'count-distinct': /(?<![?\w])COUNT\s*\(\s*DISTINCT\b/i,
  filter: /\bFILTER\b/i,
  subquery: /\{\s*SELECT\b/i,
  union: /\bUNION\b/i,
  optional: /\bOPTIONAL\b/i,
  prefix: /^\s*PREFIX\b/im,
  'language-tag': /@[a-z]{2}\b|(?<![?\w])LANG\s*\(/i,
  label: /\brdfs?:label\b|(?<![?\w])label\b/i,
  'year-function': /(?<![?\w])YEAR\s*\(|xsd:date(?:Time)?\b/i,
};

const SUPERLATIVE = /\b(?:highest|lowest|largest|smallest|most|least|fewest|youngest|oldest|earliest|latest|longest|shortest|maximum|minimum|top|bottom)\b/i;
const AGGREGATE_CALL = /(?<![?\w])(?:COUNT|SUM|AVG|MIN|MAX)\s*\(/i;
const LIMIT_CLAUSE = /\bLIMIT\b/i;
const GROUP_CLAUSE = /\bGROUP\s+BY\b/i;

/** The feature flags of one predicted SPARQL statement. */
export function structureFeatures(statement: string): Readonly<Record<StructureFeature, boolean>> {
  const out = {} as Record<StructureFeature, boolean>;
  for (const feature of STRUCTURE_FEATURES) out[feature] = FEATURE_DETECTORS[feature].test(statement);
  return out;
}

const AXIS_DETECTORS: Readonly<Record<StructureAxis, (features: Readonly<Record<StructureFeature, boolean>>) => boolean>> = {
  'missing-class-assertion': (features) => !features['class-assertion'],
  aggregate: (features) => features['aggregate'],
  'order-limit': (features) => features['order-by'] || features['limit'],
  distinct: (features) => features['distinct'],
  label: (features) => features['label'],
  'prefix-language': (features) => features['prefix'] || features['language-tag'],
  'date-filter': (features) => features['year-function'],
  subquery: (features) => features['subquery'],
  union: (features) => features['union'],
  optional: (features) => features['optional'],
};

function axisHolds(axis: StructureAxis, features: Readonly<Record<StructureFeature, boolean>>): boolean {
  return AXIS_DETECTORS[axis](features);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One frozen vocabulary answer, projected onto the fields this census reads. */
export interface AnswerRow {
  readonly index: number;
  readonly question: string;
  readonly statement: string;
}

/** Parse the vocabulary answer list. */
export function answersOf(payload: unknown): readonly AnswerRow[] {
  if (!Array.isArray(payload)) throw new Error('the answers file is not a list');
  return payload.map((entry) => {
    const row = isRecord(entry) ? entry : {};
    return {
      index: Number(row['index']),
      question: String(row['natural_language_question'] ?? ''),
      statement: String(row['predicted_sparql'] ?? ''),
    };
  });
}

/** Parse the frozen failure dissection's `[index, bucket]` assignment list. */
export function assignmentsOf(payload: unknown): ReadonlyMap<number, string> {
  if (!isRecord(payload) || !Array.isArray(payload['assignments'])) {
    throw new Error('the failures dissection carries no assignments list');
  }
  const out = new Map<number, string>();
  for (const entry of payload['assignments']) {
    if (Array.isArray(entry) && typeof entry[1] === 'string') out.set(Number(entry[0]), entry[1]);
  }
  return out;
}

/** Append `LIMIT 1` to a superlative question's non-aggregate statement without a limit. */
export function limitFromSuperlative(statement: string, question: string): string | undefined {
  if (LIMIT_CLAUSE.test(statement) || GROUP_CLAUSE.test(statement) || AGGREGATE_CALL.test(statement)) return undefined;
  if (!SUPERLATIVE.test(question)) return undefined;
  return `${statement.trimEnd()} LIMIT 1`;
}

/** Drop DISTINCT inside COUNT(DISTINCT ...). */
export function dropCountDistinct(statement: string): string | undefined {
  const next = statement.replace(/\bCOUNT\s*\(\s*DISTINCT\s+/gi, 'COUNT(');
  return next === statement ? undefined : next;
}

/** Rewrite `FILTER(YEAR(?v) = YYYY)` into a boundary comparison on the date variable. */
export function yearBoundaryFilter(statement: string): string | undefined {
  const next = statement.replace(
    /FILTER\s*\(\s*YEAR\s*\(\s*(\?\w+)\s*\)\s*=\s*(\d{4})\s*\)/gi,
    (_match, variable: string, year: string) => `FILTER(${variable} >= "${year}-01-01"^^xsd:date && ${variable} <= "${year}-12-31"^^xsd:date)`,
  );
  return next === statement ? undefined : next;
}

const REWRITES: Readonly<Record<StructureCandidateId, (statement: string, question: string) => string | undefined>> = {
  'limit-from-superlative': limitFromSuperlative,
  'drop-count-distinct': (statement) => dropCountDistinct(statement),
  'year-boundary-filter': (statement) => yearBoundaryFilter(statement),
};

const MECHANISMS: Readonly<Record<StructureCandidateId, string>> = {
  'limit-from-superlative': 'Add LIMIT 1 to a superlative question whose statement has no limit, grouping or aggregate.',
  'drop-count-distinct': 'Drop DISTINCT inside COUNT(DISTINCT ...).',
  'year-boundary-filter': 'Rewrite FILTER(YEAR(?v) = YYYY) as a date-boundary comparison.',
};

export interface GroupCount {
  readonly failing: number;
  readonly equal: number;
}

export interface StructureCandidatePrice {
  readonly candidate: StructureCandidateId;
  readonly mechanism: string;
  readonly touchedFailures: number;
  readonly lossRisk: number;
  readonly netCeiling: number;
  readonly bar: number;
  readonly clearsBar: boolean;
}

export interface StructureReport {
  readonly questions: number;
  readonly equal: number;
  readonly failing: number;
  readonly features: Readonly<Record<StructureFeature, GroupCount>>;
  readonly axes: Readonly<Record<StructureAxis, GroupCount>>;
  readonly buckets: Readonly<Record<string, number>>;
  readonly closedLevers: readonly string[];
  readonly mappedFailures: number;
  readonly unmappedFailures: number;
  readonly candidates: readonly StructureCandidatePrice[];
  readonly verdict: StructureVerdict;
}

/** Price one gold-free rewrite on the frozen answers by syntax loss risk. */
export function priceStructureCandidate(
  candidate: StructureCandidateId,
  answers: readonly AnswerRow[],
  assignments: ReadonlyMap<number, string>,
): StructureCandidatePrice {
  const rewrite = REWRITES[candidate];
  let touchedFailures = 0;
  let lossRisk = 0;
  for (const answer of answers) {
    if (rewrite(answer.statement, answer.question) === undefined) continue;
    if (assignments.get(answer.index) === 'equal') lossRisk += 1;
    else touchedFailures += 1;
  }
  const netCeiling = touchedFailures - lossRisk;
  return {
    candidate,
    mechanism: MECHANISMS[candidate],
    touchedFailures,
    lossRisk,
    netCeiling,
    bar: SPARQL_NET_WIN_BAR,
    clearsBar: netCeiling >= SPARQL_NET_WIN_BAR,
  };
}

export interface StructureVerdict {
  readonly action: 'preregister' | 'no-preregistration';
  readonly candidate: string | null;
  readonly reason: string;
}

/** Decide whether a unique candidate clears the 11-net-win bar. */
export function structureVerdictOf(
  candidates: readonly StructureCandidatePrice[],
  bar: number = SPARQL_NET_WIN_BAR,
): StructureVerdict {
  const eligible = candidates.filter((one) => one.netCeiling >= bar);
  if (eligible.length === 1) {
    const chosen = eligible[0] as StructureCandidatePrice;
    return {
      action: 'preregister',
      candidate: chosen.candidate,
      reason: `Only ${chosen.candidate} reaches the ${String(bar)}-net-win bar (net ${String(chosen.netCeiling)}).`,
    };
  }
  if (eligible.length > 1) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `More than one candidate reaches the ${String(bar)}-net-win bar (${eligible.map((one) => one.candidate).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  return {
    action: 'no-preregistration',
    candidate: null,
    reason: `No gold-free closed-form rewrite reaches the ${String(bar)}-net-win bar on the frozen statements; no candidate is pre-registered.`,
  };
}

/** Run the structural census and candidate pricing over the frozen answers and dissection. */
export function analyseStructure(answers: readonly AnswerRow[], assignments: ReadonlyMap<number, string>): StructureReport {
  const features = {} as Record<StructureFeature, GroupCount>;
  for (const feature of STRUCTURE_FEATURES) features[feature] = { failing: 0, equal: 0 };
  const axes = {} as Record<StructureAxis, GroupCount>;
  for (const axis of STRUCTURE_AXES) axes[axis] = { failing: 0, equal: 0 };
  const buckets: Record<string, number> = {};
  let equal = 0;
  let failing = 0;
  let mappedFailures = 0;
  let unmappedFailures = 0;
  for (const answer of answers) {
    const bucket = assignments.get(answer.index);
    const isEqual = bucket === 'equal';
    if (isEqual) equal += 1;
    else failing += 1;
    const flags = structureFeatures(answer.statement);
    for (const feature of STRUCTURE_FEATURES) {
      const counts = features[feature];
      features[feature] = isEqual
        ? { failing: counts.failing, equal: counts.equal + (flags[feature] ? 1 : 0) }
        : { failing: counts.failing + (flags[feature] ? 1 : 0), equal: counts.equal };
    }
    for (const axis of STRUCTURE_AXES) {
      if (!axisHolds(axis, flags)) continue;
      const counts = axes[axis];
      axes[axis] = isEqual
        ? { failing: counts.failing, equal: counts.equal + 1 }
        : { failing: counts.failing + 1, equal: counts.equal };
    }
    if (!isEqual) {
      const name = bucket ?? 'unassigned';
      buckets[name] = (buckets[name] ?? 0) + 1;
      if (CLOSED_BUCKET_LEVERS[name] === undefined) unmappedFailures += 1;
      else mappedFailures += 1;
    }
  }
  const candidates = STRUCTURE_CANDIDATE_IDS.map((id) => priceStructureCandidate(id, answers, assignments));
  const closedLevers = [...new Set(Object.values(CLOSED_BUCKET_LEVERS))].sort();
  return {
    questions: answers.length,
    equal,
    failing,
    features,
    axes,
    buckets,
    closedLevers,
    mappedFailures,
    unmappedFailures,
    candidates,
    verdict: structureVerdictOf(candidates),
  };
}

export interface StructureArgs {
  readonly answers: string;
  readonly failures: string;
  readonly out: string;
}

/** Parse `--answers`, `--failures` and `--out`. */
export function parseArgs(argv: readonly string[]): StructureArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--answers', '--failures', '--out'].includes(flag)) {
      throw new Error(`text2sparql-structure: bad argument '${String(flag)}' (usage: --answers <path> --failures <path> --out <path>)`);
    }
    values.set(flag, value);
  }
  const answers = values.get('--answers');
  const failures = values.get('--failures');
  const out = values.get('--out');
  if (answers === undefined) throw new Error('text2sparql-structure: --answers <path> is required');
  if (failures === undefined) throw new Error('text2sparql-structure: --failures <path> is required');
  if (out === undefined) throw new Error('text2sparql-structure: --out <path> is required');
  return { answers, failures, out };
}

function lineOfFeature(feature: StructureFeature, counts: GroupCount): string {
  return `feature ${feature}: failing ${String(counts.failing)}, equal ${String(counts.equal)}`;
}

/** Run the census and write the JSON report. */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = (line) => { console.log(line); },
): number {
  const args = parseArgs(argv);
  const answers = answersOf(JSON.parse(readFileSync(args.answers, 'utf8')) as unknown);
  const assignments = assignmentsOf(JSON.parse(readFileSync(args.failures, 'utf8')) as unknown);
  const report = analyseStructure(answers, assignments);
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  log(`structure: ${String(report.failing)} of ${String(report.questions)} failed; `
    + `mapped ${String(report.mappedFailures)}, unmapped ${String(report.unmappedFailures)}`);
  for (const feature of STRUCTURE_FEATURES) log(lineOfFeature(feature, report.features[feature]));
  for (const one of report.candidates) {
    log(`candidate ${one.candidate}: touched ${String(one.touchedFailures)}, lossRisk ${String(one.lossRisk)}, `
      + `net ${String(one.netCeiling)} / bar ${String(one.bar)}`);
  }
  log(`verdict: ${report.verdict.action}; candidate ${report.verdict.candidate ?? 'null'}; ${report.verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
