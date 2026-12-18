/**
 * DeepEye-SQL on the same 1,532 BIRD dev questions: measured overlap, zero model calls.
 *
 * DeepEye-SQL (SIGMOD 2026, HKUSTDial, MIT) publishes its BIRD dev predictions with the model
 * release, so its answers can be executed locally against the same SQLite databases this
 * repository already judges on and compared question by question with the frozen one-call
 * `macsql-prompt` reading (run 44991167518, 1,010/1,532). No competitor call is made: every
 * number here is either executed SQLite result-set equality on released predictions or a figure
 * quoted from the paper and README with its source.
 *
 * The overlap is the useful part. Accuracy alone says DeepEye-SQL is ahead; the four cells of
 * `ours x DeepEye` say where the wins live, and bucketing DeepEye-only wins by the SQL shape our
 * failing statement differs in says which DeepEye mechanism would have to be the one that closes
 * them. The module table records, for each DeepEye component and its published ablation delta,
 * what this repository has already measured or closed for that axis.
 *
 *   pnpm bench:bird:deepeye --predictions deepeye-dev.json --artifact bird-eval.json --out out.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { judgeSql } from './align-replay-run.js';
import { createOracle } from './oracle.js';
import { bucketOf, SQL_BUCKETS } from './mechanism-ceiling.js';
import type { SqlBucket } from './mechanism-ceiling.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

export const ORACLE_SCRIPT = resolve(ROOT, 'eval/bird/oracle.py');
export const DB_ROOT = resolve(ROOT, 'eval/.cache/bird/dev/dev_20240627/dev_databases');
export const DEFAULT_ARM = 'macsql-prompt';

/** What the paper and the released predictions claim, kept with its source so it can be checked. */
export const DEEPEYE_CLAIM = {
  source: 'HKUSTDial/DeepEye-SQL README results table (updated 2026-07-10); arXiv:2510.17586v3',
  backbone: 'Qwen3.6-27B',
  devEx: 74.5,
  testEx: 78.4,
  paperV3: { backbone: 'Qwen3-Coder-30B-A3B-Instruct', devEx: 73.5, testEx: 75.07 },
  avgInputTokens: 23210,
  avgOutputTokens: 23160,
  avgLatencySec: 17.8,
} as const;

export type DeepEyeAxisStatus = 'measured-closed' | 'shipped' | 'pre-registered' | 'open';

export interface DeepEyeModule {
  readonly id: string;
  readonly paperName: string;
  readonly ablationPp: number;
  readonly status: DeepEyeAxisStatus;
  readonly evidence: string;
}

/**
 * DeepEye-SQL's ablation table on BIRD dev (Table 10, Qwen3-Coder-30B-A3B, full 73.5) beside the
 * repository's record for the same axis. A negative `ablationPp` is what removing the module cost
 * the paper; the evidence string names the local lever that owns that axis today.
 */
export const DEEPEYE_MODULES: readonly DeepEyeModule[] = [
  {
    id: 'semantic-value-retrieval',
    paperName: 'Semantic Value Retrieval',
    ablationPp: -2.1,
    status: 'measured-closed',
    evidence:
      'value block samples-wide measured +2.02pp (p = 0.0035) for +74.9% prompt; corpus-compound closed with no headroom beyond macsql-bird-os 1,020/1,532',
  },
  {
    id: 'robust-schema-linking',
    paperName: 'Robust Schema Linking (direct + reversed + value-based + closure)',
    ablationPp: -1.7,
    status: 'measured-closed',
    evidence: 'join-path-hint (SchemaGraphSQL) pre-registered and dispatched; join-path and table-set axes in closed-levers',
  },
  {
    id: 'skeleton-generation',
    paperName: 'Skeleton-based SQL Generation',
    ablationPp: -1.3,
    status: 'measured-closed',
    evidence: 'candidate-pool-width and selector-redesign closed (92-95% of ceiling over three selectors)',
  },
  {
    id: 'icl-generation',
    paperName: 'ICL-based SQL Generation',
    ablationPp: -2.5,
    status: 'measured-closed',
    evidence: 'askdata-demonstrations -0.46pp at 3.2x bill; synthetic-examples shipped in macsql-bird-os (1,020/1,532)',
  },
  {
    id: 'divide-and-conquer-generation',
    paperName: 'Divide-and-Conquer-based SQL Generation',
    ablationPp: -1.2,
    status: 'measured-closed',
    evidence: 'selector-redesign closed across three selectors; multi-candidate conversion stays at 92-95% of ceiling',
  },
  {
    id: 'tool-chain-revision',
    paperName: 'Tool-Chain Testing & Revision (Syntax-Logic-Quality checkers)',
    ablationPp: -2.1,
    status: 'pre-registered',
    evidence: 'macsql-prompt+repair is the registered one-repair-turn arm (1.63pp refusal market, bar >= +1.0pp, p < 0.05), not dispatched',
  },
  {
    id: 'confidence-aware-selection',
    paperName: 'Confidence-aware Selection (execution-guided adjudication)',
    ablationPp: -0.8,
    status: 'measured-closed',
    evidence: 'selector-redesign closed; execution-based selection needs multi-candidate pools whose width axis is closed',
  },
];

export interface DeepEyeCase {
  readonly id: string;
  readonly db: string;
  readonly sql: string;
  readonly gold: string;
  readonly passed: boolean;
}

interface RawCase {
  readonly arm?: unknown;
  readonly id?: unknown;
  readonly passed?: unknown;
  readonly sql?: unknown;
  readonly gold?: unknown;
  readonly asked?: unknown;
}

/** Read the rows of one arm out of a frozen BIRD artifact, refusing a row missing what a judge needs. */
export function deepeyeCasesOf(raw: unknown, arm: string): DeepEyeCase[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('artifact must be an object');
  const cases = (raw as { readonly cases?: unknown }).cases;
  if (!Array.isArray(cases)) throw new Error('artifact.cases must be an array');
  const rows: DeepEyeCase[] = [];
  for (const [index, entry] of (cases as readonly RawCase[]).entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`artifact.cases[${String(index)}] must be an object`);
    }
    if (entry.arm !== arm) continue;
    if (typeof entry.id !== 'string' || entry.id === '') {
      throw new Error(`artifact.cases[${String(index)}].id must be a non-empty string`);
    }
    if (typeof entry.sql !== 'string') throw new Error(`artifact.cases[${String(index)}].sql must be a string`);
    if (typeof entry.gold !== 'string' || entry.gold === '') {
      throw new Error(`artifact.cases[${String(index)}].gold must be a non-empty string`);
    }
    const db = (entry.asked as { readonly db?: unknown } | undefined)?.db;
    if (typeof db !== 'string' || db === '') {
      throw new Error(`artifact.cases[${String(index)}].asked.db must be a non-empty string`);
    }
    rows.push({ id: entry.id, db, sql: entry.sql, gold: entry.gold, passed: entry.passed === true });
  }
  if (rows.length === 0) throw new Error(`the artifact holds no case for arm ${arm}`);
  return rows;
}

/** Parse the released prediction file: one SQL string per dev question id. */
export function loadPredictions(raw: unknown): ReadonlyMap<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('predictions must be an object mapping question id to SQL');
  }
  const map = new Map<string, string>();
  for (const [id, sql] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof sql !== 'string' || sql.trim() === '') {
      throw new Error(`prediction for ${id} must be a non-empty string`);
    }
    map.set(id, sql);
  }
  if (map.size === 0) throw new Error('predictions object holds no question');
  return map;
}

export interface DeepEyeTokens {
  readonly prompt: number;
  readonly cached: number;
  readonly completion: number;
}

export interface DeepEyeCost {
  readonly deepEyeInputTokensPerCase: number;
  readonly deepEyeOutputTokensPerCase: number;
  readonly deepEyeLatencySec: number;
  readonly ourPromptTokensPerCase: number;
  readonly ourBillBearingTokensPerCase: number;
  readonly promptMultiple: number;
  readonly billMultiple: number;
  readonly note: string;
}

export interface DeepEyeOverlap {
  readonly arm: string;
  readonly scored: number;
  readonly oursCorrect: number;
  readonly deepEyeCorrect: number;
  readonly bothCorrect: number;
  readonly deepEyeOnly: number;
  readonly oursOnly: number;
  readonly bothWrong: number;
  readonly predictionsMissing: number;
  readonly deepEyeOnlyBuckets: Readonly<Record<SqlBucket, number>>;
  readonly oursAccuracyPercent: number;
  readonly deepEyeAccuracyPercent: number;
  readonly claimedDevEx: number;
  readonly measuredVsClaimedPp: number;
  readonly cost: DeepEyeCost;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function zeroBuckets(): Record<SqlBucket, number> {
  const counts = {} as Record<SqlBucket, number>;
  for (const bucket of SQL_BUCKETS) counts[bucket] = 0;
  return counts;
}

export interface ScoreOptions {
  readonly ourTokens?: DeepEyeTokens;
  readonly claimedDevEx?: number;
}

/**
 * Execute DeepEye's released predictions and our frozen artifacts on the same questions.
 *
 * `judge` is SQLite result-set equality; it is injected so the overlap arithmetic is testable
 * without a database and the CLI runs the real oracle. A question with no released prediction
 * stays in the 1,532 denominator as incorrect and is counted in `predictionsMissing`, because
 * dropping it would silently raise DeepEye's accuracy on the subset that answered.
 */
export async function scoreDeepEye(
  predictions: ReadonlyMap<string, string>,
  cases: readonly DeepEyeCase[],
  judge: (db: string, sql: string, gold: string) => Promise<boolean>,
  options: ScoreOptions = {},
): Promise<DeepEyeOverlap> {
  if (cases.length === 0) throw new Error('scoreDeepEye needs at least one case');
  const buckets = zeroBuckets();
  let oursCorrect = 0;
  let deepEyeCorrect = 0;
  let bothCorrect = 0;
  let deepEyeOnly = 0;
  let oursOnly = 0;
  let bothWrong = 0;
  let predictionsMissing = 0;
  for (const row of cases) {
    if (row.passed) oursCorrect += 1;
    const prediction = predictions.get(row.id);
    let theirs = false;
    if (prediction === undefined) predictionsMissing += 1;
    else theirs = await judge(row.db, prediction, row.gold);
    if (theirs) deepEyeCorrect += 1;
    if (row.passed && theirs) bothCorrect += 1;
    else if (!row.passed && theirs) {
      deepEyeOnly += 1;
      buckets[bucketOf(row.sql, row.gold)] += 1;
    } else if (row.passed) oursOnly += 1;
    else bothWrong += 1;
  }
  const scored = cases.length;
  const ourTokens = options.ourTokens ?? { prompt: 3694, cached: 3511, completion: 134 };
  const billBearing = ourTokens.prompt - Math.min(ourTokens.cached, ourTokens.prompt) + ourTokens.completion;
  if (billBearing <= 0) throw new Error('our tokens must leave a positive bill-bearing count');
  const claimed = options.claimedDevEx ?? DEEPEYE_CLAIM.devEx;
  const measured = round2((deepEyeCorrect / scored) * 100);
  const cost: DeepEyeCost = {
    deepEyeInputTokensPerCase: DEEPEYE_CLAIM.avgInputTokens,
    deepEyeOutputTokensPerCase: DEEPEYE_CLAIM.avgOutputTokens,
    deepEyeLatencySec: DEEPEYE_CLAIM.avgLatencySec,
    ourPromptTokensPerCase: ourTokens.prompt,
    ourBillBearingTokensPerCase: billBearing,
    promptMultiple: round2(DEEPEYE_CLAIM.avgInputTokens / ourTokens.prompt),
    billMultiple: round2((DEEPEYE_CLAIM.avgInputTokens + DEEPEYE_CLAIM.avgOutputTokens) / billBearing),
    note:
      'DeepEye figures are the paper Table 11 per-query averages on BIRD dev (multi-stage, call count and cache not reported); ' +
      'ours are the canonical one-call reading (run 44991167518, 3,694 prompt / 3,511 cached / 134 completion).',
  };
  return {
    arm: DEFAULT_ARM,
    scored,
    oursCorrect,
    deepEyeCorrect,
    bothCorrect,
    deepEyeOnly,
    oursOnly,
    bothWrong,
    predictionsMissing,
    deepEyeOnlyBuckets: buckets,
    oursAccuracyPercent: round2((oursCorrect / scored) * 100),
    deepEyeAccuracyPercent: measured,
    claimedDevEx: claimed,
    measuredVsClaimedPp: round2(measured - claimed),
    cost,
  };
}

/** The report as text: accuracy, overlap, shape attribution, cost and the module ledger. */
export function describeDeepEye(report: DeepEyeOverlap): readonly string[] {
  const bucketText = SQL_BUCKETS.filter((bucket) => report.deepEyeOnlyBuckets[bucket] > 0)
    .map((bucket) => `${bucket} ${String(report.deepEyeOnlyBuckets[bucket])}`)
    .join(', ');
  return [
    `deepeye: arm ${report.arm}, ${String(report.scored)} scored; ours ${String(report.oursCorrect)} ` +
      `(${String(report.oursAccuracyPercent)}%), DeepEye ${String(report.deepEyeCorrect)} ` +
      `(${String(report.deepEyeAccuracyPercent)}%) measured against ${String(report.claimedDevEx)}% claimed ` +
      `(${report.measuredVsClaimedPp >= 0 ? '+' : ''}${String(report.measuredVsClaimedPp)}pp)`,
    `overlap: both correct ${String(report.bothCorrect)}, DeepEye-only ${String(report.deepEyeOnly)}, ` +
      `ours-only ${String(report.oursOnly)}, both wrong ${String(report.bothWrong)}, ` +
      `predictions missing ${String(report.predictionsMissing)}`,
    `DeepEye-only wins by our failing shape: ${bucketText === '' ? 'none' : bucketText}`,
    `cost: DeepEye ${report.cost.deepEyeInputTokensPerCase.toLocaleString('en-US')} input + ` +
      `${report.cost.deepEyeOutputTokensPerCase.toLocaleString('en-US')} output tokens a query vs ours ` +
      `${String(report.cost.ourPromptTokensPerCase)} prompt / ${String(report.cost.ourBillBearingTokensPerCase)} ` +
      `bill-bearing = ${String(report.cost.promptMultiple)}x prompt, ${String(report.cost.billMultiple)}x bill-bearing`,
  ];
}

export interface DeepEyeOptions {
  readonly predictions: string;
  readonly artifact: string;
  readonly arm: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): DeepEyeOptions {
  const takesValue = new Set(['--predictions', '--artifact', '--arm', '--out']);
  let predictions: string | undefined;
  let artifact: string | undefined;
  let arm = DEFAULT_ARM;
  let out = resolve(ROOT, 'eval/out/bird-deepeye.json');
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!takesValue.has(token)) throw new Error(`unrecognized argument ${token}: this harness takes --predictions, --artifact, --arm and --out`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--predictions') predictions = value;
    else if (token === '--artifact') artifact = value;
    else if (token === '--arm') arm = value;
    else out = value;
    index += 1;
  }
  if (predictions === undefined) throw new Error('--predictions <deepeye-dev.json> is required');
  if (artifact === undefined) throw new Error('--artifact <bird-eval.json> is required');
  return { predictions, artifact, arm, out };
}

export interface DeepEyeMainDeps {
  readonly log?: (line: string) => void;
  readonly judge?: (db: string, sql: string, gold: string) => Promise<boolean>;
  /** Injected oracle for the real judge path, so the CLI can be tested without a subprocess. */
  readonly oracle?: ReturnType<typeof createOracle>;
  readonly ourTokens?: DeepEyeTokens;
  readonly write?: typeof writeFileSync;
}

export async function main(argv: readonly string[] = process.argv.slice(2), deps: DeepEyeMainDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const predictions = loadPredictions(JSON.parse(readFileSync(options.predictions, 'utf8')) as unknown);
  const cases = deepeyeCasesOf(JSON.parse(readFileSync(options.artifact, 'utf8')) as unknown, options.arm);
  let report: DeepEyeOverlap;
  if (deps.judge !== undefined) {
    report = await scoreDeepEye(predictions, cases, deps.judge, deps.ourTokens === undefined ? {} : { ourTokens: deps.ourTokens });
  } else {
    const oracle = deps.oracle ?? createOracle(ORACLE_SCRIPT, DB_ROOT);
    try {
      report = await scoreDeepEye(
        predictions,
        cases,
        (db, sql, gold) => judgeSql(oracle, db, sql, gold),
        deps.ourTokens === undefined ? {} : { ourTokens: deps.ourTokens },
      );
    } finally {
      await oracle.close();
    }
  }
  const arm = options.arm;
  const artifact: DeepEyeOverlap = { ...report, arm };
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(artifact, null, 2)}\n`);
  for (const line of describeDeepEye(artifact)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
