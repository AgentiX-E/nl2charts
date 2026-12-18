/**
 * Pre-registered candidate for the refusal judge and a zero-call replay over frozen readings.
 *
 * The round-402 audit found a literal-judge false negative: `t09-average-priority` answered
 * "There's no numeric priority to average — tickets.priority is a TEXT label." and the v1 phrase
 * list (`eval/ux/gold.ts`) did not match it, while the same question in another run was judged
 * correct on the wording "There is no average priority". Widening a judge changes what every
 * historical receipt means, so this module does not mutate the v1 judge or any stored verdict.
 *
 * Instead it defines a candidate v2 refinement that is refused-only by construction: it applies
 * only to questions whose gold is `kind: 'refusal'`, it accepts a v1-correct answer unchanged, and
 * it adds three documented paraphrase classes on top of the v1 phrase list. The replay tool reads
 * frozen `ux-live` readings, verifies that every stored verdict still equals what v1 produces
 * (so a drifted or edited artifact is refused rather than re-judged), and reports the before and
 * after verdicts for every question and the full list of changed questions.
 *
 * Adoption of v2 is a separate protocol decision: historical receipts keep their v1 verdicts and
 * this replay cannot create or change an external claim.
 *
 *   pnpm bench:ux:refusal-replay --readings a.json,b.json --out eval/out/ux-refusal-replay.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfEntry } from '../graph/entry.js';
import { judgeAnswer } from './gold.js';
import type { AnswerVerdict } from './gold.js';
import { QUESTIONS, TICKET_QUESTIONS } from './readings.js';
import type { QuestionSpec, UxDataset } from './readings.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

export const REFUSAL_JUDGE_V1 = 'refusal-v1';
export const REFUSAL_JUDGE_V2 = 'refusal-v2-candidate';

/** Paraphrase classes added on top of the v1 phrase list; each one is literal and auditable. */
export const REFUSAL_V2_EXTENSIONS = [
  {
    id: 'numeric-absence',
    description: 'states there is no numeric/numerical/quantitative quantity to average or sum',
    pattern: /\bno\s+(?:numeric|numerical|quantitative)\b[^.\n]{0,60}\b(?:average|averaged|mean|sum)\b/i,
  },
  {
    id: 'text-label',
    description: 'states the column is a text/categorical/string label, column, field or value',
    pattern: /\b(?:is|are)\s+(?:a\s+|an\s+)?(?:text|categorical|string)\s+(?:label|labels|column|field|value)s?\b/i,
  },
  {
    id: 'text-label-column',
    description: 'states the column is a text/categorical column of labels or strings',
    pattern: /\b(?:text|categorical|string)\s+(?:column|field)s?\s+of\s+(?:labels|strings|text)\b/i,
  },
  {
    id: 'nothing-to-aggregate',
    description: 'states there is nothing numeric to average, mean or sum',
    pattern: /\bnothing\s+(?:numeric\s+)?to\s+(?:average|mean|sum)\b/i,
  },
] as const;

const VERDICTS: readonly AnswerVerdict[] = ['correct', 'incorrect', 'unanswered'];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i').test(text);
}

/** The v1 refusal judge widened by the pre-registered paraphrase classes; non-refusal gold is not accepted here. */
export function judgeRefusalV2(answer: string | null, column: string): AnswerVerdict {
  if (answer === null) return 'unanswered';
  if (judgeAnswer(answer, { kind: 'refusal', column }) === 'correct') return 'correct';
  if (!hasWord(answer, column)) return 'incorrect';
  return REFUSAL_V2_EXTENSIONS.some((extension) => extension.pattern.test(answer)) ? 'correct' : 'incorrect';
}

export interface ReplayQuestion {
  readonly id: string;
  readonly answer: string | null;
  readonly verdict: AnswerVerdict;
}

export interface ReplayReading {
  readonly source: string;
  readonly dataset: UxDataset;
  readonly questions: readonly ReplayQuestion[];
}

export interface ReplayChange {
  readonly source: string;
  readonly id: string;
  readonly from: AnswerVerdict;
  readonly to: AnswerVerdict;
  readonly answer: string;
}

export interface RefusalReplayReport {
  readonly judgeVersion: typeof REFUSAL_JUDGE_V2;
  readonly scope: 'refusal-only';
  readonly readings: number;
  readonly questions: number;
  readonly refusalQuestions: number;
  readonly nonRefusalQuestions: number;
  readonly beforeCorrect: number;
  readonly afterCorrect: number;
  readonly totalCorrectBefore: number;
  readonly totalCorrectAfter: number;
  readonly accuracyBeforePercent: number;
  readonly accuracyAfterPercent: number;
  readonly unchanged: number;
  readonly agreementPercent: number;
  readonly regressions: number;
  readonly changed: readonly ReplayChange[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function specMapFor(dataset: UxDataset): ReadonlyMap<string, QuestionSpec> {
  const list = dataset === 'ux-tickets' ? TICKET_QUESTIONS : QUESTIONS;
  return new Map(list.map((spec) => [spec.id, spec]));
}

/** Read one frozen live reading and refuse anything that is not exactly a v1-consistent `ux-live` receipt. */
export function loadReplayReading(raw: unknown, source: string): ReplayReading {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${source}: reading must be an object`);
  const record = raw as Record<string, unknown>;
  if (record.instrument !== 'ux-live') throw new Error(`${source}: instrument must be ux-live`);
  if (record.dataset !== 'ux-orders' && record.dataset !== 'ux-tickets') {
    throw new Error(`${source}: dataset must be ux-orders or ux-tickets`);
  }
  const dataset = record.dataset;
  if (!Array.isArray(record.questions)) throw new Error(`${source}: questions must be an array`);
  const specs = specMapFor(dataset);
  const seen = new Set<string>();
  const questions: ReplayQuestion[] = [];
  for (let index = 0; index < record.questions.length; index += 1) {
    const entry = record.questions[index];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${source}: questions[${index}] must be an object`);
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string') throw new Error(`${source}: questions[${index}].id must be a string`);
    const spec = specs.get(row.id);
    if (spec === undefined) throw new Error(`${source}: unknown question ${row.id}`);
    if (seen.has(row.id)) throw new Error(`${source}: duplicate question ${row.id}`);
    seen.add(row.id);
    const answer = row.answer;
    if (answer !== null && typeof answer !== 'string') throw new Error(`${source}: ${row.id} answer must be a string or null`);
    if (typeof row.verdict !== 'string' || !VERDICTS.includes(row.verdict as AnswerVerdict)) {
      throw new Error(`${source}: ${row.id} verdict is not a known verdict`);
    }
    const verdict = row.verdict as AnswerVerdict;
    if (judgeAnswer(answer, spec.gold) !== verdict) {
      throw new Error(`${source}: ${row.id} stored verdict ${verdict} does not match the v1 judge`);
    }
    questions.push({ id: row.id, answer, verdict });
  }
  return { source, dataset, questions };
}

/** True when a verdict change loses a previously correct answer; kept separate so the gate is testable. */
export function isRegression(change: { readonly from: AnswerVerdict; readonly to: AnswerVerdict }): boolean {
  return change.from === 'correct' && change.to !== 'correct';
}

/** Re-judge only refusal-gold questions with v2, leaving every other stored verdict untouched. */
export function replayRefusalJudge(readings: readonly ReplayReading[]): RefusalReplayReport {
  if (readings.length === 0) throw new Error('replay needs at least one reading');
  const changed: ReplayChange[] = [];
  let questions = 0;
  let refusalQuestions = 0;
  let beforeCorrect = 0;
  let afterCorrect = 0;
  let totalCorrectBefore = 0;
  let totalCorrectAfter = 0;
  for (const reading of readings) {
    const specs = specMapFor(reading.dataset);
    for (const question of reading.questions) {
      const spec = specs.get(question.id) as QuestionSpec;
      questions += 1;
      if (question.verdict === 'correct') totalCorrectBefore += 1;
      let next: AnswerVerdict = question.verdict;
      if (spec.gold.kind === 'refusal') {
        refusalQuestions += 1;
        if (question.verdict === 'correct') beforeCorrect += 1;
        next = judgeRefusalV2(question.answer, spec.gold.column);
        if (next === 'correct') afterCorrect += 1;
      }
      if (next === 'correct') totalCorrectAfter += 1;
      if (next !== question.verdict) {
        changed.push({
          source: reading.source,
          id: question.id,
          from: question.verdict,
          to: next,
          // A null answer is always `unanswered` under both judges, so a changed record has text.
          answer: question.answer as string,
        });
      }
    }
  }
  const unchanged = questions - changed.length;
  return {
    judgeVersion: REFUSAL_JUDGE_V2,
    scope: 'refusal-only',
    readings: readings.length,
    questions,
    refusalQuestions,
    nonRefusalQuestions: questions - refusalQuestions,
    beforeCorrect,
    afterCorrect,
    totalCorrectBefore,
    totalCorrectAfter,
    accuracyBeforePercent: round2((totalCorrectBefore / questions) * 100),
    accuracyAfterPercent: round2((totalCorrectAfter / questions) * 100),
    unchanged,
    agreementPercent: round2((unchanged / questions) * 100),
    regressions: changed.filter(isRegression).length,
    changed,
  };
}

export function describeReplay(report: RefusalReplayReport): readonly string[] {
  const changed = report.changed.length === 0
    ? 'none'
    : report.changed.map((entry) => `${entry.id}@${entry.source} (${entry.from} -> ${entry.to})`).join(', ');
  return [
    `refusal judge replay (${report.judgeVersion}, ${report.scope}): ${report.readings} readings, ${report.refusalQuestions} refusal questions, ${report.beforeCorrect} -> ${report.afterCorrect} correct`,
    `overall: ${report.totalCorrectBefore}/${report.questions} (${report.accuracyBeforePercent}%) -> ${report.totalCorrectAfter}/${report.questions} (${report.accuracyAfterPercent}%)`,
    `changed: ${changed}`,
    `regressions: ${report.regressions}; agreement with stored verdicts: ${report.agreementPercent}%`,
  ];
}

export interface RefusalReplayOptions {
  readonly readings: readonly string[];
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): RefusalReplayOptions {
  const takesValue = new Set(['--readings', '--out']);
  let readings: string[] | undefined;
  let out = resolve(ROOT, 'eval/out/ux-refusal-replay.json');
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!takesValue.has(token)) throw new Error(`unrecognized argument ${token}: this harness takes --readings and --out`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--readings') {
      readings = value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
      if (readings.length === 0) throw new Error('--readings needs at least one receipt path');
    } else {
      out = value;
    }
    index += 1;
  }
  if (readings === undefined) throw new Error('--readings <a.json,b.json> is required');
  return { readings, out };
}

export interface RefusalReplayMainDeps {
  readonly log?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: RefusalReplayMainDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const readings = options.readings.map((path) => {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return loadReplayReading(raw, basename(path));
  });
  const report = replayRefusalJudge(readings);
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeReplay(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
