/**
 * Zero-call ceiling of the next Text2SQL grounding mechanism, priced from the DeepEye overlap.
 *
 * Round 402 measured DeepEye-SQL's released predictions beside the frozen `macsql-prompt` artifact
 * and found that 197 questions are won by DeepEye alone; 160 of those 197 (81.22%) are failures of
 * our two grounding shapes, `predicate` (108) and `table-set` (52). That is the axis DeepEye's two
 * largest ablations act on (value retrieval and schema linking), so before any paid arm is asked
 * for, this tool prices every single-call grounding mechanism against that residual with no model
 * call and no database execution:
 *
 * - it reads a frozen overlap artifact and checks the bucket sum against the DeepEye-only count;
 * - it maps each candidate mechanism to the buckets it can act on and to the closed levers that
 *   own that axis today, refusing a citation the closed-lever registry does not hold;
 * - a candidate is `inadmissible` when it cites a closed lever or carries a blocker, `below-bar`
 *   when its reach misses the 16-net-win bar, and `candidate` otherwise.
 *
 * Only a unique candidate that clears the bar would be pre-registerable; zero or several leave
 * the round at `no-new-arm`. A bucket no candidate addresses is reported rather than hidden.
 *
 *   pnpm bench:bird:grounding-ceiling --overlap readings/402/bird-deepeye-402.json \
 *     --levers eval/baseline/closed-levers.json --out eval/out/bird-grounding-ceiling.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfEntry } from '../graph/entry.js';
import { SQL_BUCKETS } from './mechanism-ceiling.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

export const DEFAULT_LEVERS = resolve(ROOT, 'eval/baseline/closed-levers.json');

/** Net wins needed for +1.0pp of 1,532, the registered BIRD accuracy bar. */
export const GROUNDING_BAR_NET_WINS = 16;

/** The two shape buckets that make up the grounding axis. */
export const GROUNDING_BUCKETS = ['predicate', 'table-set'] as const;

export type GroundingBucket = (typeof GROUNDING_BUCKETS)[number];

export interface GroundingCandidate {
  readonly id: string;
  readonly source: string;
  readonly targetBuckets: readonly GroundingBucket[];
  readonly closedLevers: readonly string[];
  readonly blockers: readonly string[];
  readonly reason: string;
}

/** DeepEye's grounding modules beside the local registry entry that owns the same axis. */
export const GROUNDING_CANDIDATES: readonly GroundingCandidate[] = [
  {
    id: 'semantic-value-retrieval',
    source: 'DeepEye-SQL (arXiv:2510.17586v3) Semantic Value Retrieval',
    targetBuckets: ['predicate'],
    closedLevers: ['values-rewrite', 'corpus-compound'],
    blockers: [],
    reason: 'Value block measured +2.02pp (p = 0.0035) for +74.9% prompt; residual value rewrites closed below bar.',
  },
  {
    id: 'robust-schema-linking',
    source: 'DeepEye-SQL Robust Schema Linking (direct + reversed + value-based + closure)',
    targetBuckets: ['table-set', 'predicate'],
    closedLevers: ['join-path-hint', 'macsql-mschema'],
    blockers: [],
    reason: 'Join-path hint dispatched and below bar; M-Schema card paired; both axes in closed-levers.',
  },
  {
    id: 'join-path-closure',
    source: 'SchemaGraphSQL / DeepEye relationship closure',
    targetBuckets: ['table-set'],
    closedLevers: ['join-path-hint'],
    blockers: [],
    reason: 'The relationship-closure axis is owned by the dispatched join-path-hint lever.',
  },
  {
    id: 'schema-card-mschema',
    source: 'M-Schema structured schema card',
    targetBuckets: ['table-set'],
    closedLevers: ['macsql-mschema'],
    blockers: [],
    reason: 'The schema-card representation lever was paired and closed.',
  },
  {
    id: 'demonstration-retrieval',
    source: 'DeepEye-SQL ICL masked-retrieval',
    targetBuckets: ['predicate'],
    closedLevers: ['askdata-demonstrations'],
    blockers: [],
    reason: 'Retrieved demonstrations scored -0.46pp at 3.2x bill; the axis is closed.',
  },
  {
    id: 'multi-call-grounding-ensemble',
    source: 'DeepEye-SQL sampling budgets over value retrieval and schema linking',
    targetBuckets: ['predicate', 'table-set'],
    closedLevers: ['candidate-pool-width', 'selector-redesign'],
    blockers: ['multi-call'],
    reason: 'The released config samples several candidates a question and cannot fit a one-call shipped budget.',
  },
];

export interface OverlapInput {
  readonly arm: string;
  readonly deepEyeOnly: number;
  readonly buckets: Readonly<Record<string, number>>;
}

export interface GroundingRow extends GroundingCandidate {
  readonly reach: number;
  readonly bar: number;
  readonly clearsBar: boolean;
  readonly status: 'inadmissible' | 'below-bar' | 'candidate';
}

export interface GroundingDecision {
  readonly action: 'no-new-arm' | 'preregister';
  readonly candidate: string | null;
  readonly reason: string;
}

export interface GroundingCeilingReport {
  readonly arm: string;
  readonly deepEyeOnly: number;
  readonly groundingTotal: number;
  readonly groundingSharePct: number;
  readonly buckets: readonly GroundingBucket[];
  readonly uncoveredBuckets: readonly GroundingBucket[];
  readonly rows: readonly GroundingRow[];
  readonly closedLeversCited: readonly string[];
  readonly decision: GroundingDecision;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Read and validate the parts of a DeepEye overlap artifact this tool prices. */
export function overlapOf(raw: unknown): OverlapInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('overlap artifact must be an object');
  const measured = (raw as Record<string, unknown>).measured;
  if (typeof measured !== 'object' || measured === null || Array.isArray(measured)) {
    throw new Error('overlap artifact.measured must be an object');
  }
  const record = measured as Record<string, unknown>;
  if (typeof record.arm !== 'string' || record.arm.length === 0) throw new Error('measured.arm must be a non-empty string');
  if (typeof record.deepEyeOnly !== 'number' || !Number.isInteger(record.deepEyeOnly) || record.deepEyeOnly <= 0) {
    throw new Error('measured.deepEyeOnly must be a positive integer');
  }
  const rawBuckets = record.deepEyeOnlyBuckets;
  if (typeof rawBuckets !== 'object' || rawBuckets === null || Array.isArray(rawBuckets)) {
    throw new Error('measured.deepEyeOnlyBuckets must be an object');
  }
  const buckets: Record<string, number> = {};
  let sum = 0;
  for (const bucket of SQL_BUCKETS) {
    const value = (rawBuckets as Record<string, unknown>)[bucket];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error(`measured.deepEyeOnlyBuckets.${bucket} must be a non-negative integer`);
    }
    buckets[bucket] = value;
    sum += value;
  }
  if (sum !== record.deepEyeOnly) {
    throw new Error(`deepEyeOnlyBuckets sum to ${sum}, not the DeepEye-only count ${String(record.deepEyeOnly)}`);
  }
  return { arm: record.arm, deepEyeOnly: record.deepEyeOnly, buckets };
}

/** Read the closed-lever ids from the registry file; a malformed registry is refused. */
export function leverIdsOf(raw: unknown): ReadonlySet<string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('closed-lever registry must be an object');
  const levers = (raw as Record<string, unknown>).levers;
  if (!Array.isArray(levers)) throw new Error('closed-lever registry.levers must be an array');
  const ids = new Set<string>();
  for (let index = 0; index < levers.length; index += 1) {
    const entry = levers[index];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`closed-lever registry.levers[${index}] must be an object`);
    }
    const id = (entry as Record<string, unknown>).id;
    if (typeof id !== 'string' || id.length === 0) throw new Error(`closed-lever registry.levers[${index}].id must be a non-empty string`);
    ids.add(id);
  }
  return ids;
}

/** Price every grounding candidate against the overlap residual and decide whether any is open. */
export function priceGrounding(
  overlap: OverlapInput,
  leverIds: ReadonlySet<string>,
  candidates: readonly GroundingCandidate[] = GROUNDING_CANDIDATES,
  bar: number = GROUNDING_BAR_NET_WINS,
): GroundingCeilingReport {
  const rows: GroundingRow[] = candidates.map((candidate) => {
    for (const lever of candidate.closedLevers) {
      if (!leverIds.has(lever)) throw new Error(`${candidate.id} cites closed lever ${lever}, which the registry does not hold`);
    }
    const reach = candidate.targetBuckets.reduce((sum, bucket) => sum + overlap.buckets[bucket]!, 0);
    const clearsBar = reach >= bar;
    const status: GroundingRow['status'] = candidate.closedLevers.length > 0 || candidate.blockers.length > 0
      ? 'inadmissible'
      : clearsBar
        ? 'candidate'
        : 'below-bar';
    return { ...candidate, reach, bar, clearsBar, status };
  });
  const admissible = rows.filter((row) => row.status === 'candidate');
  const candidate = admissible.length === 1 ? (admissible[0] as GroundingRow).id : null;
  const action: GroundingDecision['action'] = candidate === null ? 'no-new-arm' : 'preregister';
  const reason = candidate === null
    ? admissible.length === 0
      ? 'every single-call grounding mechanism cites a closed lever or a blocker; no admissible candidate clears the bar'
      : `${admissible.length} admissible candidates clear the bar; the round requires a unique candidate`
    : `unique admissible candidate ${candidate} clears the bar`;
  const groundingTotal = GROUNDING_BUCKETS.reduce((sum, bucket) => sum + overlap.buckets[bucket]!, 0);
  const covered = new Set(candidates.flatMap((entry) => entry.targetBuckets));
  const uncoveredBuckets = GROUNDING_BUCKETS.filter((bucket) => !covered.has(bucket));
  const closedLeversCited = [...new Set(rows.flatMap((row) => row.closedLevers))].sort();
  return {
    arm: overlap.arm,
    deepEyeOnly: overlap.deepEyeOnly,
    groundingTotal,
    groundingSharePct: round2((groundingTotal / overlap.deepEyeOnly) * 100),
    buckets: [...GROUNDING_BUCKETS],
    uncoveredBuckets,
    rows,
    closedLeversCited,
    decision: { action, candidate, reason },
  };
}

export function describeGrounding(report: GroundingCeilingReport): readonly string[] {
  const lines = [
    `grounding ceiling: ${report.groundingTotal} of ${report.deepEyeOnly} DeepEye-only wins (${report.groundingSharePct}%) fall in ${report.buckets.join('/')}`,
  ];
  for (const row of report.rows) {
    const owned = row.closedLevers.length === 0 ? '' : ` [closed: ${row.closedLevers.join(', ')}]`;
    const blocked = row.blockers.length === 0 ? '' : ` [blocked: ${row.blockers.join(', ')}]`;
    lines.push(`  ${row.id}: reach ${row.reach} vs bar ${row.bar} -> ${row.status}${owned}${blocked}`);
  }
  if (report.uncoveredBuckets.length > 0) {
    lines.push(`  uncovered buckets: ${report.uncoveredBuckets.join(', ')}`);
  }
  lines.push(`decision: ${report.decision.action}${report.decision.candidate === null ? '' : ` (${report.decision.candidate})`} — ${report.decision.reason}`);
  return lines;
}

export interface GroundingOptions {
  readonly overlap: string;
  readonly levers: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): GroundingOptions {
  const takesValue = new Set(['--overlap', '--levers', '--out']);
  let overlap: string | undefined;
  let levers = DEFAULT_LEVERS;
  let out = resolve(ROOT, 'eval/out/bird-grounding-ceiling.json');
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!takesValue.has(token)) throw new Error(`unrecognized argument ${token}: this harness takes --overlap, --levers and --out`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--overlap') overlap = value;
    else if (token === '--levers') levers = value;
    else out = value;
    index += 1;
  }
  if (overlap === undefined) throw new Error('--overlap <bird-deepeye.json> is required');
  return { overlap, levers, out };
}

export interface GroundingMainDeps {
  readonly log?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: GroundingMainDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const overlap = overlapOf(JSON.parse(readFileSync(options.overlap, 'utf8')) as unknown);
  const leverIds = leverIdsOf(JSON.parse(readFileSync(options.levers, 'utf8')) as unknown);
  const report = priceGrounding(overlap, leverIds);
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeGrounding(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
