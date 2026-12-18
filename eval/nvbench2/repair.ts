/**
 * Fill the unanswered rows of a frozen nvBench 2.0 artifact with a scoped re-dispatch.
 *
 * The answer store a full dispatch replays is an Actions cache, and Actions evicts caches after a
 * week without a hit. A floor left by an old arm — 751 questions asked, 67 failed calls and 30
 * truncated replies scored as zeros — therefore cannot be repaired by replaying the other rows: the
 * bytes are gone, and buying the whole split again pays for answers already on disk as numbers.
 *
 * The repair instead re-asks only the rows whose predictions are empty. `eval/nvbench2/arm.ts`
 * records the scope in `--only`, the patch artifact carries the fresh predictions, and this tool
 * merges the two by question index, applies the shipped constraints once to every merged row, and
 * scores the result with the same judge. The artifact it writes is the shape the other zero-call
 * tools already read: full `samples`, `perQuestion`, `reading`, `diagnostic` and `facts`.
 *
 * It refuses a patch that is not the same instrument as the base (model, split, k, ask, rule list,
 * prompt version), a patch asked with constraints already applied (one pass must cover every row),
 * a base whose digest or row alignment disagrees with the split, and a scope that is not exactly
 * the base's empty rows. Zero model calls; the patch was bought by `arm.ts`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  SHIPPED_CHART_CONSTRAINTS,
  applyChartConstraints,
  type DraftChart,
} from '@agentix-e/nl2charts-chart';
import { runIfEntry } from '../entry.js';
import { splitDigest } from './arm.js';
import { parseSplit, resolveTypes, type SplitRow } from './check.js';
import { diagnose, labelsOf } from './diagnose.js';
import { factsOf } from './facts.js';
import { isRecord, perQuestionOf, readingOf } from './judge.js';
import type { Case, Chart, FieldTypes, Reading } from './judge.js';

export interface RepairSample {
  readonly csv: string;
  readonly question: string;
  readonly predictions: readonly Chart[];
  readonly golds: readonly Chart[];
}

export interface RepairCost {
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly yuan?: number;
}

/** The fields this tool reads from an artifact, every one validated rather than trusted. */
export interface ParsedRepairArtifact {
  readonly split: string;
  readonly model: string;
  readonly k: number;
  readonly ask: number;
  readonly promptVersion: number;
  readonly rules: readonly string[];
  readonly constraints?: readonly string[];
  readonly maxTokens?: number;
  readonly asked: number;
  readonly failed: number;
  readonly truncated: number;
  readonly unparsed: number;
  readonly failureCodes?: Readonly<Record<string, number>>;
  readonly only?: readonly number[];
  readonly digest?: string;
  readonly cost: RepairCost;
  readonly samples: readonly RepairSample[];
}

export interface RepairReport {
  readonly split: string;
  readonly model: string;
  readonly k: number;
  readonly ask: number;
  readonly promptVersion: number;
  readonly rules: readonly string[];
  readonly constraints: readonly string[];
  readonly maxTokens?: number;
  readonly questions: number;
  readonly asked: number;
  readonly produced: number;
  readonly replayed: number;
  readonly unparsed: number;
  readonly truncated: number;
  readonly failed: number;
  readonly failureCodes?: Readonly<Record<string, number>>;
  readonly reading: Reading;
  readonly perQuestion: ReturnType<typeof perQuestionOf>;
  readonly diagnostic: ReturnType<typeof diagnose>;
  readonly facts: ReturnType<typeof factsOf>;
  readonly samples: readonly {
    readonly csv: string;
    readonly question: string;
    readonly predictions: readonly Chart[];
    readonly golds: readonly Chart[];
    readonly labels: ReturnType<typeof labelsOf>;
  }[];
  readonly cost: RepairCost;
  readonly repair: {
    readonly constraints: readonly string[];
    readonly reasked: number;
    readonly answeredBefore: number;
    readonly base: {
      readonly asked: number;
      readonly failed: number;
      readonly truncated: number;
      readonly cost: RepairCost;
    };
    readonly patch: {
      readonly asked: number;
      readonly failed: number;
      readonly truncated: number;
      readonly failureCodes?: Readonly<Record<string, number>>;
      readonly cost: RepairCost;
    };
  };
  readonly digest: string;
}

function fail(label: string, message: string): never {
  throw new Error(`${label}: ${message}`);
}

function countOf(value: unknown): number {
  return typeof value === 'number' && value >= 0 ? value : 0;
}

function stringsOf(value: unknown, label: string, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    fail(label, `${field} must be a list of strings`);
  }
  return value as string[];
}

function chartsOf(value: unknown, label: string, sampleIndex: number, field: string): readonly Chart[] {
  if (!Array.isArray(value)) {
    fail(label, field === 'predictions'
      ? `sample ${String(sampleIndex)} predictions must be a list of chart objects`
      : `sample ${String(sampleIndex)} golds must be a list`);
  }
  if (value.some((entry) => !isRecord(entry))) {
    fail(label, field === 'predictions'
      ? `sample ${String(sampleIndex)} predictions must be a list of chart objects`
      : `sample ${String(sampleIndex)} golds must be a list of chart objects`);
  }
  return value as readonly Chart[];
}

function failureCodesOf(value: unknown, label: string): Readonly<Record<string, number>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail(label, 'failureCodes must be an object');
  const out: Record<string, number> = {};
  for (const [code, count] of Object.entries(value)) {
    if (count === 0) continue;
    if (typeof count !== 'number' || count < 0) {
      fail(label, 'failureCodes must count positive numbers');
    }
    out[code] = count;
  }
  return out;
}

function costOf(value: unknown): RepairCost {
  if (!isRecord(value)) return { calls: 0, promptTokens: 0, completionTokens: 0 };
  const yuan = value['yuan'];
  return {
    calls: countOf(value['calls']),
    promptTokens: countOf(value['promptTokens']),
    completionTokens: countOf(value['completionTokens']),
    ...(typeof yuan === 'number' ? { yuan } : {}),
  };
}

/**
 * The cost of the merged artifact: both dispatches bought rows the artifact carries.
 *
 * The base answered the whole split once and the patch answered the rows the base left empty, so
 * recording only the patch would understate a 751-row artifact's spend by the base's calls. The
 * yuan total is present only when at least one side priced its run; an unpriced side contributes
 * zero rather than hiding the spend the other side recorded.
 */
function totalCost(base: RepairCost, patch: RepairCost): RepairCost {
  const priced = base.yuan !== undefined || patch.yuan !== undefined;
  return {
    calls: base.calls + patch.calls,
    promptTokens: base.promptTokens + patch.promptTokens,
    completionTokens: base.completionTokens + patch.completionTokens,
    ...(priced ? { yuan: (base.yuan ?? 0) + (patch.yuan ?? 0) } : {}),
  };
}

/** Validate one artifact — a base or a patch — into the fields a repair reads. */
export function parseArtifact(raw: unknown, label: string): ParsedRepairArtifact {
  if (!isRecord(raw)) fail(label, 'expected an object');
  const model = raw['model'];
  if (typeof model !== 'string') fail(label, 'model must be a string');
  const split = raw['split'];
  if (typeof split !== 'string') fail(label, 'split must be a string');
  const k = raw['k'];
  if (typeof k !== 'number' || !Number.isInteger(k) || k <= 0) fail(label, 'k must be a positive whole number');
  const ask = raw['ask'];
  if (typeof ask !== 'number' || !Number.isInteger(ask) || ask <= 0) fail(label, 'ask must be a positive whole number');
  const promptVersion = raw['promptVersion'];
  if (typeof promptVersion !== 'number') fail(label, 'promptVersion must be a number');
  const rules = stringsOf(raw['rules'], label, 'rules');
  const constraints = raw['constraints'] === undefined ? undefined : stringsOf(raw['constraints'], label, 'constraints');
  const maxTokensRaw = raw['maxTokens'];
  if (maxTokensRaw !== undefined
    && (typeof maxTokensRaw !== 'number' || !Number.isInteger(maxTokensRaw) || maxTokensRaw <= 0)) {
    fail(label, 'maxTokens must be a positive whole number');
  }
  const onlyRaw = raw['only'];
  if (onlyRaw !== undefined
    && (!Array.isArray(onlyRaw) || onlyRaw.some((entry) => typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0))) {
    fail(label, 'only must be a list of question indices');
  }
  const digestRaw = raw['digest'];
  if (digestRaw !== undefined && typeof digestRaw !== 'string') fail(label, 'digest must be a string');
  const asked = raw['asked'];
  if (typeof asked !== 'number') fail(label, 'asked must be a number');
  const samplesRaw = raw['samples'];
  if (!Array.isArray(samplesRaw)) fail(label, 'samples must be a list');
  const samples: RepairSample[] = samplesRaw.map((sample, index) => {
    if (!isRecord(sample)) fail(label, `sample ${String(index)} must be an object`);
    const csv = sample['csv'];
    if (typeof csv !== 'string') fail(label, `sample ${String(index)} needs a csv string`);
    const question = sample['question'];
    if (typeof question !== 'string') fail(label, `sample ${String(index)} needs a question string`);
    return {
      csv,
      question,
      predictions: chartsOf(sample['predictions'], label, index, 'predictions'),
      golds: chartsOf(sample['golds'], label, index, 'golds'),
    };
  });
  if (asked !== samples.length) fail(label, `says asked ${String(asked)} but carries ${String(samples.length)} samples`);
  const failureCodes = failureCodesOf(raw['failureCodes'], label);
  return {
    split,
    model,
    k,
    ask,
    promptVersion,
    rules,
    ...(constraints === undefined ? {} : { constraints }),
    ...(maxTokensRaw === undefined ? {} : { maxTokens: maxTokensRaw as number }),
    asked,
    failed: countOf(raw['failed']),
    truncated: countOf(raw['truncated']),
    unparsed: countOf(raw['unparsed']),
    ...(failureCodes === undefined ? {} : { failureCodes }),
    ...(onlyRaw === undefined ? {} : { only: onlyRaw as readonly number[] }),
    ...(digestRaw === undefined ? {} : { digest: digestRaw as string }),
    cost: costOf(raw['cost']),
    samples,
  };
}

export interface RepairOptions {
  readonly base: unknown;
  readonly patch: unknown;
  readonly rows: readonly SplitRow[];
  readonly types: Readonly<Record<string, FieldTypes>>;
}

/** Merge a scoped patch into a base artifact and score every row with the shipped constraints. */
export function repairArtifact(options: RepairOptions): RepairReport {
  const base = parseArtifact(options.base, 'base');
  const patch = parseArtifact(options.patch, 'patch');
  if (base.model !== patch.model) fail('repair', `base model ${base.model} and patch model ${patch.model} differ`);
  if (base.split !== patch.split) fail('repair', `base split ${base.split} and patch split ${patch.split} differ`);
  if (base.k !== patch.k) fail('repair', `base k ${String(base.k)} and patch k ${String(patch.k)} differ`);
  if (base.ask !== patch.ask) fail('repair', `base ask ${String(base.ask)} and patch ask ${String(patch.ask)} differ`);
  if (base.promptVersion !== patch.promptVersion) {
    fail('repair', `base promptVersion ${String(base.promptVersion)} and patch promptVersion ${String(patch.promptVersion)} differ`);
  }
  if (JSON.stringify(base.rules) !== JSON.stringify(patch.rules)) {
    fail('repair', `base rules ${base.rules.join(',')} and patch rules ${patch.rules.join(',')} differ`);
  }
  if (patch.constraints !== undefined && patch.constraints.length > 0) {
    fail('repair', 'patch must be asked with --constraints none so one constraint pass covers every row');
  }
  const digest = splitDigest(options.rows);
  if (base.digest !== undefined && base.digest !== digest) {
    fail('repair', `base digest ${base.digest} does not match the split digest ${digest}`);
  }
  if (base.samples.length !== options.rows.length) {
    fail('repair', `base carries ${String(base.samples.length)} samples for ${String(options.rows.length)} rows`);
  }
  for (let index = 0; index < options.rows.length; index += 1) {
    const row = options.rows[index] as SplitRow;
    const sample = base.samples[index] as RepairSample;
    if (sample.csv !== row.csv || sample.question !== row.question) {
      fail('repair', `base sample ${String(index)} does not align with row ${String(index)} of the split`);
    }
  }
  const empty: number[] = [];
  for (let index = 0; index < base.samples.length; index += 1) {
    if ((base.samples[index] as RepairSample).predictions.length === 0) empty.push(index);
  }
  if (empty.length === 0) fail('repair', 'the base artifact has no empty rows to repair');
  const scope = patch.only;
  if (scope === undefined) fail('repair', 'patch has no scope: ask it with --only <indices>');
  for (let index = 1; index < scope.length; index += 1) {
    if ((scope[index] as number) <= (scope[index - 1] as number)) {
      fail('repair', 'patch scope must be sorted and de-duplicated');
    }
  }
  if (scope.length !== empty.length || scope.some((value, index) => value !== empty[index])) {
    fail('repair', `patch scope ${scope.join(',')} does not match the base's empty rows ${empty.join(',')}`);
  }
  if (patch.samples.length !== scope.length) {
    fail('repair', `patch carries ${String(patch.samples.length)} samples for ${String(scope.length)} scoped questions`);
  }
  const patched = new Map<number, RepairSample>(scope.map((index, position) => [index, patch.samples[position] as RepairSample]));
  const cases: Case[] = [];
  const samples: RepairReport['samples'][number][] = [];
  let produced = 0;
  for (let index = 0; index < base.samples.length; index += 1) {
    const source = patched.get(index) ?? (base.samples[index] as RepairSample);
    const row = options.rows[index] as SplitRow;
    const fieldTypes = options.types[source.csv] ?? {};
    // One constraint pass over every row, base and patch alike: the base was parsed before the
    // shipped constraints existed, and the patch was asked with `--constraints none` on purpose.
    const predictions = source.predictions.map((prediction) =>
      applyChartConstraints(prediction as DraftChart, source.question, fieldTypes, SHIPPED_CHART_CONSTRAINTS).chart);
    produced += predictions.length;
    // parseSplit has already parsed every gold_answer as JSON; the sample schema names that shape.
    const golds = row.golds as readonly Chart[];
    const item: Case = { predictions, golds, types: fieldTypes };
    cases.push(item);
    samples.push({
      csv: source.csv,
      question: source.question,
      predictions,
      golds,
      labels: labelsOf(item, base.k),
    });
  }
  const failureCodes = patch.failureCodes;
  return {
    split: base.split,
    model: base.model,
    k: base.k,
    ask: base.ask,
    promptVersion: base.promptVersion,
    rules: base.rules,
    constraints: SHIPPED_CHART_CONSTRAINTS,
    ...(patch.maxTokens === undefined ? {} : { maxTokens: patch.maxTokens }),
    questions: options.rows.length,
    asked: options.rows.length,
    produced,
    replayed: 0,
    unparsed: patch.unparsed,
    truncated: patch.truncated,
    failed: patch.failed,
    ...(failureCodes === undefined ? {} : { failureCodes }),
    reading: readingOf(cases, [1, 3, 5]),
    perQuestion: perQuestionOf(cases, [1, 3, 5]),
    diagnostic: diagnose(cases, base.k),
    facts: factsOf(options.rows),
    samples,
    cost: totalCost(base.cost, patch.cost),
    repair: {
      constraints: SHIPPED_CHART_CONSTRAINTS,
      reasked: scope.length,
      answeredBefore: options.rows.length - scope.length,
      base: { asked: base.asked, failed: base.failed, truncated: base.truncated, cost: base.cost },
      patch: {
        asked: patch.asked,
        failed: patch.failed,
        truncated: patch.truncated,
        ...(failureCodes === undefined ? {} : { failureCodes }),
        cost: patch.cost,
      },
    },
    digest,
  };
}

export interface RepairArgs {
  readonly base: string;
  readonly patch: string;
  readonly out: string;
  readonly cache: string;
  readonly split: string;
}

export function parseArgs(argv: readonly string[]): RepairArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined
      || !['--base', '--patch', '--out', '--cache', '--split'].includes(flag)) {
      throw new Error(
        `repair: bad argument '${String(flag)}' `
        + '(usage: --base <artifact> --patch <artifact> --out <path> [--cache <dir>] [--split <name>])',
      );
    }
    values.set(flag, value);
  }
  const base = values.get('--base');
  if (base === undefined) throw new Error('repair: --base <artifact> is required');
  const patch = values.get('--patch');
  if (patch === undefined) throw new Error('repair: --patch <artifact> is required');
  const out = values.get('--out');
  if (out === undefined) throw new Error('repair: --out <path> is required');
  return {
    base,
    patch,
    out,
    cache: values.get('--cache') ?? 'eval/.cache/nvbench2',
    split: values.get('--split') ?? 'test',
  };
}

export function main(argv: readonly string[], log: (line: string) => void = (line) => { console.log(line); }): number {
  const args = parseArgs(argv);
  const base = JSON.parse(readFileSync(args.base, 'utf8')) as unknown;
  const patch = JSON.parse(readFileSync(args.patch, 'utf8')) as unknown;
  const rows = parseSplit(readFileSync(`${args.cache}/${args.split}.json`, 'utf8'));
  const types = resolveTypes(JSON.parse(readFileSync(`${args.cache}/metadata.json`, 'utf8')));
  const report = repairArtifact({ base, patch, rows, types });
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 1)}\n`);
  const f1 = report.reading.f1[3] as number;
  log(
    `nvbench2 repair: ${String(report.asked)} questions, reasked ${String(report.repair.reasked)}, `
    + `F1@3 ${(f1 * 100).toFixed(2)}%, failed ${String(report.failed)}`,
  );
  if (report.failed * 100 > report.asked) {
    const share = (100 * report.failed) / report.asked;
    log(
      `nvbench2 repair: ${String(report.failed)} of ${String(report.asked)} questions failed to answer `
      + `(${share.toFixed(1)}%), above the 1% a reading of this split tolerates — the artifact was written and is a floor.`,
    );
    return 3;
  }
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
