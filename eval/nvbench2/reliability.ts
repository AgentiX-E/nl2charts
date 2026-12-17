/**
 * What an nvBench 2.0 arm's missing rows do to its reading.
 *
 * The judge scores one value per asked question, so a row that never answered is a zero in the
 * denominator — unless it was dropped before scoring, and then the same zeros vanish from the
 * denominator and the reading climbs. The frozen `reasoner-test` artifact has exactly that shape:
 * 751 questions asked, 67 failed calls absent from its `perQuestion` vector (684 scored), and 30
 * truncated replies scored as zeros. Its reported F1@3 of 33.50 is taken over 684 questions; over
 * the 751 it claimed to ask, with the dropped rows restored as zeros, the same sum reads 30.51.
 *
 * The two numbers are both true and they are not the same measurement. Before a reading is placed
 * beside another arm, this tool states which one it is:
 *
 * - `f1At3Reported` — what the artifact printed, over `reading.questions`;
 * - `f1At3OverAsked` — the same sum divided by `asked`, i.e. the dropped rows restored as zeros.
 *   Because the judge averages one bounded score per question, adding the missing rows back at zero
 *   multiplies the mean by `scored / asked` exactly;
 * - `f1At3IfAllHit` — the other end of the interval, if every missing question had produced a
 *   matching chart (each contributes the maximum score of one);
 * - `hitAt3Reported`, `hitAt3OverAsked`, `hitAt3IfAllHit` — the same interval at the hit rate;
 * - `failureCodes` — the artifact's own failure tally when it recorded one (round 396 onward).
 *
 * A round that sees a non-zero `missingRows` on an arm it wants to compare reads the floor, not
 * the reported figure, and the verdict names the arm to re-dispatch. Zero model calls.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from '../entry.js';
import { SCORED_K } from './constraints.js';

/** The fields this audit reads from an artifact; every one is checked rather than trusted. */
export interface ReliabilityInput {
  readonly asked?: unknown;
  readonly failed?: unknown;
  readonly truncated?: unknown;
  readonly unparseable?: unknown;
  readonly replayed?: unknown;
  readonly reading?: unknown;
  readonly perQuestion?: unknown;
  readonly failureCodes?: unknown;
}

export interface ReliabilityCensus {
  readonly asked: number;
  readonly failed: number;
  readonly truncated: number;
  readonly unparseable: number;
  readonly replayed: number;
  /** Questions the printed reading was averaged over. */
  readonly scoredQuestions: number;
  /** Length of the per-question vector that paired tests consume. */
  readonly perQuestionQuestions: number;
  /** `asked - scoredQuestions`: rows that disappeared from the denominator. */
  readonly missingRows: number;
  readonly f1At3Reported: number;
  readonly f1At3OverAsked: number;
  readonly f1At3IfAllHit: number;
  readonly hitAt3Reported: number;
  readonly hitAt3OverAsked: number;
  readonly hitAt3IfAllHit: number;
  readonly failureCodes: Readonly<Record<string, number>>;
  /** True when the reading and the paired vector both cover every asked question. */
  readonly coversAsked: boolean;
  /** `measurement` only when no row is missing; anything else is a floor. */
  readonly status: 'measurement' | 'floor';
}

export interface ReliabilityReview {
  readonly artifact: string;
  readonly label: string;
  readonly split: string;
  readonly model: string;
  readonly census: ReliabilityCensus;
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function questionCountOf(value: unknown): number {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 0;
  const record = value as Record<string, unknown>;
  const questions = record['questions'];
  if (typeof questions === 'number' && Number.isFinite(questions) && questions >= 0) return questions;
  const hit = record['hit'];
  if (typeof hit !== 'object' || hit === null || Array.isArray(hit)) return 0;
  const vector = (hit as Record<string, unknown>)[String(SCORED_K)];
  return Array.isArray(vector) ? vector.length : 0;
}

function scoreOf(value: unknown, key: string): number {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 0;
  const table = (value as Record<string, unknown>)[key];
  if (typeof table !== 'object' || table === null || Array.isArray(table)) return 0;
  const score = (table as Record<string, unknown>)[String(SCORED_K)];
  return typeof score === 'number' && Number.isFinite(score) ? score : 0;
}

function failureCodesOf(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
  for (const [code, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) out[code] = count;
  }
  return out;
}

/**
 * Average one bounded score over the asked questions instead of the scored ones.
 *
 * The judge averages one value in [0, 1] per question, so the sum behind the reported mean is
 * `reported * scored`. Dividing that sum by `asked` restores every dropped row as a zero; adding
 * `missing` restores every one as a perfect answer. With `scored === asked` the three coincide.
 */
export function overAsked(reported: number, scored: number, asked: number): { floor: number; ceiling: number } {
  if (asked <= 0 || scored <= 0) return { floor: 0, ceiling: 0 };
  const sum = reported * scored;
  const missing = Math.max(0, asked - scored);
  return { floor: sum / asked, ceiling: Math.min(1, (sum + missing) / asked) };
}

/** Build the census for one artifact payload. */
export function reliabilityCensus(artifact: ReliabilityInput): ReliabilityCensus {
  const asked = countOf(artifact.asked);
  const failed = countOf(artifact.failed);
  const truncated = countOf(artifact.truncated);
  const scoredQuestions = questionCountOf(artifact.reading);
  const perQuestionQuestions = questionCountOf(artifact.perQuestion);
  const missingRows = Math.max(0, asked - scoredQuestions);
  const f1At3Reported = scoreOf(artifact.reading, 'f1');
  const hitAt3Reported = scoreOf(artifact.reading, 'hit');
  const f1 = overAsked(f1At3Reported, scoredQuestions, asked);
  const hit = overAsked(hitAt3Reported, scoredQuestions, asked);
  return {
    asked,
    failed,
    truncated,
    unparseable: countOf(artifact.unparseable),
    replayed: countOf(artifact.replayed),
    scoredQuestions,
    perQuestionQuestions,
    missingRows,
    f1At3Reported,
    f1At3OverAsked: f1.floor,
    f1At3IfAllHit: f1.ceiling,
    hitAt3Reported,
    hitAt3OverAsked: hit.floor,
    hitAt3IfAllHit: hit.ceiling,
    failureCodes: failureCodesOf(artifact.failureCodes),
    coversAsked: scoredQuestions === asked && perQuestionQuestions === asked,
    status: missingRows === 0 && scoredQuestions === asked && perQuestionQuestions === asked ? 'measurement' : 'floor',
  };
}

/** Read one frozen artifact and audit it. */
export function reviewReliability(artifactPath: string, label: string): ReliabilityReview {
  const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as ReliabilityInput & {
    readonly split?: unknown;
    readonly model?: unknown;
  };
  return {
    artifact: artifactPath,
    label,
    split: String(raw.split ?? ''),
    model: String(raw.model ?? ''),
    census: reliabilityCensus(raw),
  };
}

export interface ReliabilityVerdict {
  readonly action: 're-dispatch' | 'measurement';
  readonly labels: readonly string[];
  readonly reason: string;
}

/**
 * Whether the frozen arms can be compared as measurements or one of them is a floor.
 *
 * Any arm below that holds a missing row — a dropped failure, a shorter paired vector — is named.
 * The repair is a re-dispatch of those questions only (the answer store replays the rest), not a
 * new prompt, so the verdict says `re-dispatch` rather than proposing a mechanism.
 */
export function reliabilityVerdictOf(reviews: readonly ReliabilityReview[]): ReliabilityVerdict {
  if (reviews.length === 0) {
    return { action: 'measurement', labels: [], reason: 'no artifacts were given; nothing to compare' };
  }
  const short = reviews.filter((review) => review.census.status === 'floor');
  if (short.length === 0) {
    return {
      action: 'measurement',
      labels: reviews.map((review) => review.label),
      reason: 'every artifact covers every asked question in both its reading and its per-question vector',
    };
  }
  const labels = short.map((review) => review.label);
  const detail = short
    .map((review) => `${review.label} (${String(review.census.missingRows)} missing of ${String(review.census.asked)})`)
    .join(', ');
  return {
    action: 're-dispatch',
    labels,
    reason: `${detail} no longer cover the asked split; their reported figures are floors and only the missing questions need a re-dispatch with the fixed per-attempt deadline`,
  };
}

export interface ReliabilityArgs {
  readonly labels: readonly string[];
  readonly artifacts: readonly string[];
  readonly out: string;
}

/** Parse `--artifact label=path` pairs and `--out`. */
export function parseArgs(argv: readonly string[]): ReliabilityArgs {
  const labels: string[] = [];
  const artifacts: string[] = [];
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--out'].includes(flag)) {
      throw new Error(`nvbench2-reliability: bad argument '${String(flag)}' (usage: --artifact <label=path> ... --out <path>)`);
    }
    if (flag === '--out') out = value;
    else {
      const at = value.indexOf('=');
      if (at <= 0 || at === value.length - 1) throw new Error(`--artifact must be label=path; got '${value}'`);
      labels.push(value.slice(0, at));
      artifacts.push(value.slice(at + 1));
    }
  }
  if (labels.length === 0) throw new Error('nvbench2-reliability: at least one --artifact label=path is required');
  if (out === undefined) throw new Error('nvbench2-reliability: --out <path> is required');
  return { labels, artifacts, out };
}

function lineOf(review: ReliabilityReview): string {
  const census = review.census;
  return `reliability ${review.label}: ${String(census.scoredQuestions)} scored of ${String(census.asked)} asked `
    + `(${String(census.missingRows)} missing, ${String(census.failed)} failed, ${String(census.truncated)} truncated); `
    + `F1@3 ${(census.f1At3Reported * 100).toFixed(2)}% reported, `
    + `[${(census.f1At3OverAsked * 100).toFixed(2)}%, ${(census.f1At3IfAllHit * 100).toFixed(2)}%] over asked; `
    + `${census.status}`;
}

/** Run the audit and write the JSON report. */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = (line) => { console.log(line); },
): number {
  const args = parseArgs(argv);
  const reviews = args.labels.map((label, index) => reviewReliability(args.artifacts[index] as string, label));
  const verdict = reliabilityVerdictOf(reviews);
  const report = { reviews, verdict };
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 1)}\n`);
  for (const review of reviews) log(lineOf(review));
  log(`verdict: ${verdict.action} (${verdict.labels.join(', ')}); ${verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
