/**
 * The zero-call ceiling of the next training-free Text2SQL mechanism on the frozen BIRD dev reading.
 *
 * Round 369 closed the residual audit: all 535 failing questions of the `macsql-prompt` arm (run
 * 49462063252, 997/1,532) fall into five shapes, and every shape is already owned by a closed
 * lever whose deterministic replay stayed below the 16-net-win bar. What remains to be tried is the
 * generation side: the 2025-2026 training-free systems (Memo-SQL, APEX-SQL, DPC, AttnLink, PASCAL,
 * plus two trained systems recorded for completeness). This tool prices them before any dispatch.
 *
 * It computes, with no model call and no database execution:
 *
 * - the SQL-shape bucket of every failure, from the frozen predicted and gold statements alone:
 *   `empty`, `same-statement`, `table-set`, `predicate`, `aggregate`, `grain`, `projection`,
 *   `window`, `other`;
 * - the reach of every surveyed mechanism, as the sum of the buckets it can act on;
 * - its status: `inadmissible` when it cites a closed lever in the registry or carries a blocker
 *   (multi-call cost, decoder attention, history corpus, user interaction, training), `below-bar`
 *   when an admissible mechanism's reach misses 16 net wins, `candidate` otherwise.
 *
 * The round pre-registers only a unique candidate: zero candidates or several retire it with
 * `no-new-arm`. A mechanism that cites a closed lever the registry does not hold is a refusal, not
 * a silent row, because that is exactly how a closed axis comes back under a new name.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { normaliseSql, statementShape } from './sql-shape.js';

/** The arm the frozen dev artifact was scored under; asserted against `SHIPPED_SQL.arm` by the tests. */
export const DEFAULT_ARM = 'macsql-prompt';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default closed-lever registry. */
export const DEFAULT_LEVERS = resolve(ROOT, 'eval/baseline/closed-levers.json');

/** Net wins needed for +1.0pp of 1,532, the registered accuracy bar. */
export const BIRD_BAR_NET_WINS = 16;

/** The fixed order every report prints the SQL-shape buckets in. */
export const SQL_BUCKETS = [
  'empty',
  'same-statement',
  'table-set',
  'predicate',
  'aggregate',
  'grain',
  'projection',
  'window',
  'other',
] as const;

export type SqlBucket = (typeof SQL_BUCKETS)[number];

/** One case of the frozen artifact, restricted to the fields this tool reads. */
export interface ArtifactCase {
  readonly arm: string;
  readonly id: string | number;
  readonly passed?: boolean;
  readonly sql?: string;
  readonly gold?: string;
}

/** The part of the frozen artifact this tool reads. */
export interface Artifact {
  readonly split?: string;
  readonly cases: readonly ArtifactCase[];
}

/** One mechanism from the 2025-2026 survey and what it would need. */
export interface MechanismSpec {
  readonly id: string;
  readonly source: string;
  readonly year: number;
  readonly mechanism: string;
  readonly buckets: readonly SqlBucket[];
  readonly closedLevers: readonly string[];
  readonly blockers: readonly string[];
  readonly decision: 'no-new-arm' | 'not-applicable' | 'blocked';
  readonly reason: string;
}

/** A mechanism priced against one census. */
export interface MechanismRow extends MechanismSpec {
  readonly reach: number;
  readonly bar: number;
  readonly clearsBar: boolean;
  readonly status: 'inadmissible' | 'below-bar' | 'candidate';
}

/** The failure buckets of one arm. */
export interface BucketCensus {
  readonly split: string;
  readonly arm: string;
  readonly scored: number;
  readonly passed: number;
  readonly failures: number;
  readonly buckets: Readonly<Record<SqlBucket, number>>;
}

/** The round verdict over the priced mechanisms. */
export interface CeilingDecision {
  readonly action: 'no-new-arm' | 'preregister';
  readonly candidate: string | null;
  readonly reason: string;
}

/** The full report the CLI writes. */
export interface MechanismCeilingReport extends BucketCensus {
  readonly rows: readonly MechanismRow[];
  readonly decision: CeilingDecision;
}

function zeroBuckets(): Record<SqlBucket, number> {
  const counts = {} as Record<SqlBucket, number>;
  for (const bucket of SQL_BUCKETS) counts[bucket] = 0;
  return counts;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The first SQL-shape stage where the two statements differ.
 *
 * The order is the order a fix would touch the statement: the tables it reads, the predicates it
 * filters on, the aggregate it calls, the grain it groups by, what it projects, and the window it
 * cuts. A pair that differs in no stage but still is not the same text (a qualifier dropped, a
 * spelling of one instruction) lands in `other` rather than being forced into a fix it does not
 * need.
 */
export function bucketOf(predicted: string | undefined, gold: string): SqlBucket {
  if (predicted === undefined || predicted.trim() === '') return 'empty';
  if (normaliseSql(predicted) === normaliseSql(gold)) return 'same-statement';
  const mine = statementShape(predicted);
  const theirs = statementShape(gold);
  if (!sameList(mine.tables, theirs.tables)) return 'table-set';
  if (!sameList(mine.predicates, theirs.predicates)) return 'predicate';
  if (!sameList(mine.aggregates, theirs.aggregates)) return 'aggregate';
  if (!sameList(mine.groups, theirs.groups)) return 'grain';
  if (!sameList(mine.projection, theirs.projection)) return 'projection';
  if (mine.window !== theirs.window) return 'window';
  return 'other';
}

/** Score one arm of the frozen artifact and bucket every failure. */
export function censusOf(artifact: Artifact, arm: string): BucketCensus {
  const buckets = zeroBuckets();
  let scored = 0;
  let passed = 0;
  let failures = 0;
  for (const row of artifact.cases) {
    if (row.arm !== arm) continue;
    scored += 1;
    if (row.passed === true) {
      passed += 1;
      continue;
    }
    const gold = row.gold;
    if (typeof gold !== 'string' || gold.trim() === '') {
      throw new Error(`case ${String(row.id)} has no gold SQL to bucket against`);
    }
    failures += 1;
    buckets[bucketOf(row.sql, gold)] += 1;
  }
  if (scored === 0) throw new Error(`the artifact holds no case for arm ${arm}`);
  return { split: artifact.split ?? 'unknown', arm, scored, passed, failures, buckets };
}

/**
 * The 2025-2026 training-free systems surveyed this round and their mapping onto the buckets.
 *
 * Every row is one of two facts: its mechanism's axis is closed by a registered lever (and the id
 * must exist in the registry), or the mechanism needs a capability the one-call, provider-agnostic
 * dev board does not provide. Nothing here is a prompt sentence that could be tried for free.
 */
export const SURVEYED: readonly MechanismSpec[] = [
  {
    id: 'memo-structured-decomposition',
    source: 'Memo-SQL (arXiv:2601.10011)',
    year: 2026,
    mechanism: 'Three explicit decomposition strategies (entity, hierarchy, atomic sequence) generating diverse candidate SQL for ensemble selection.',
    buckets: SQL_BUCKETS,
    closedLevers: ['selector-redesign', 'candidate-pool-width'],
    blockers: ['requires-multi-call'],
    decision: 'no-new-arm',
    reason: 'Selection over a widened pool is closed (92-95% of ceiling, three selectors); a multi-call ensemble also breaks the one-call budget bar.',
  },
  {
    id: 'memo-error-fix-memory',
    source: 'Memo-SQL (arXiv:2601.10011)',
    year: 2026,
    mechanism: 'Retrieval-augmented memory of historical error-fix pairs used to revise the candidate at inference time.',
    buckets: SQL_BUCKETS,
    closedLevers: ['askdata-demonstrations'],
    blockers: ['requires-history-corpus'],
    decision: 'no-new-arm',
    reason: 'Retrieved training demonstrations scored -0.46pp (p = 0.636) and the error-fix corpus is the same train split; dev gold as examples would leak the board.',
  },
  {
    id: 'apex-hypothesis-verify-linking',
    source: 'APEX-SQL (arXiv:2602.16720)',
    year: 2026,
    mechanism: 'Agentic hypothesis-verify loop over the database: logical-plan grounding, dual-path pruning and parallel data profiling before SQL synthesis.',
    buckets: ['table-set', 'predicate'],
    closedLevers: [],
    blockers: ['requires-multi-call'],
    decision: 'no-new-arm',
    reason: 'The EXPLORE loop needs several database probes and model calls per question; the product ships it as an optional module, not the one-call BIRD arm.',
  },
  {
    id: 'dpc-dual-paradigm-consistency',
    source: 'DPC (arXiv:2604.15163)',
    year: 2026,
    mechanism: 'Independent second paradigm (Python) recomputing the answer and selecting the SQL candidate whose result agrees.',
    buckets: ['predicate', 'aggregate', 'grain', 'projection', 'window'],
    closedLevers: ['selector-redesign'],
    blockers: ['ships-as-optional-module'],
    decision: 'no-new-arm',
    reason: 'A candidate selector over a multi-candidate pool; the selector axis is closed and the module is already in the product.',
  },
  {
    id: 'attnlink-attention-linking',
    source: 'AttnLink (arXiv:2608.00693)',
    year: 2026,
    mechanism: 'Continuous schema-link relevance scores read from the decoder attention at the generation start position.',
    buckets: ['table-set'],
    closedLevers: [],
    blockers: ['requires-decoder-attention'],
    decision: 'not-applicable',
    reason: 'The provider-agnostic chat contract exposes no token-level attention weights.',
  },
  {
    id: 'pascal-interactive-clarification',
    source: 'PASCAL (EMNLP 2026)',
    year: 2026,
    mechanism: 'Cost-aware interactive acquisition on BIRD-Interact: proactive clarification, refined questions and retry interruption.',
    buckets: SQL_BUCKETS,
    closedLevers: [],
    blockers: ['requires-user-interaction'],
    decision: 'not-applicable',
    reason: 'The static BIRD dev board answers a question in one shot with no user in the loop.',
  },
  {
    id: 'sql-zero-self-play',
    source: 'SQL-Zero (arXiv:2609.04697)',
    year: 2026,
    mechanism: 'Proposer-solver self-play updated with GRPO from database execution feedback.',
    buckets: SQL_BUCKETS,
    closedLevers: [],
    blockers: ['requires-training'],
    decision: 'blocked',
    reason: 'Training a model is outside the training-free constraint.',
  },
  {
    id: 'luthorsql-system1',
    source: 'LuthorSQL (arXiv:2611.17780)',
    year: 2026,
    mechanism: 'Non-autoregressive 7B plan generator with a trained validator selecting among up to 32 candidate plans.',
    buckets: SQL_BUCKETS,
    closedLevers: [],
    blockers: ['requires-training'],
    decision: 'blocked',
    reason: 'A trained model and validator, outside the training-free constraint.',
  },
  {
    id: 'alpha-sql-mcts',
    source: 'Alpha-SQL (ICML 2025, HKUSTDial/Alpha-SQL)',
    year: 2025,
    mechanism: 'Monte Carlo tree search over progressive SQL construction with a self-supervised reward.',
    buckets: SQL_BUCKETS,
    closedLevers: [],
    blockers: ['replicated-negative'],
    decision: 'no-new-arm',
    reason: 'Replicated in an earlier round: 46.00% vs 46.60% (-0.60pp, p = 0.791) at +15% cost on the same 500 questions.',
  },
];

/**
 * Price each mechanism against the census.
 *
 * A mechanism citing a closed lever the registry does not hold is refused: the registry is the
 * single record of what was closed, and a stale citation would quietly resurrect an axis.
 */
export function mechanismTable(
  census: BucketCensus,
  closedLeverIds: ReadonlySet<string>,
  specs: readonly MechanismSpec[] = SURVEYED,
): readonly MechanismRow[] {
  return specs.map((spec) => {
    for (const lever of spec.closedLevers) {
      if (!closedLeverIds.has(lever)) {
        throw new Error(`${spec.id} cites closed lever ${lever}, which the registry does not hold`);
      }
    }
    const reach = spec.buckets.reduce((sum, bucket) => sum + census.buckets[bucket], 0);
    const clearsBar = reach >= BIRD_BAR_NET_WINS;
    const status: MechanismRow['status'] = spec.blockers.length > 0 || spec.closedLevers.length > 0
      ? 'inadmissible'
      : (clearsBar ? 'candidate' : 'below-bar');
    return { ...spec, reach, bar: BIRD_BAR_NET_WINS, clearsBar, status };
  });
}

/** A unique admissible candidate that clears the bar is pre-registered; anything else retires. */
export function decide(rows: readonly MechanismRow[]): CeilingDecision {
  const candidates = rows.filter((row) => row.status === 'candidate');
  if (candidates.length === 1) {
    const chosen = candidates[0] as MechanismRow;
    return {
      action: 'preregister',
      candidate: chosen.id,
      reason: `Only ${chosen.id} is admissible and clears the ${String(BIRD_BAR_NET_WINS)}-net-win bar (reach ${String(chosen.reach)}).`,
    };
  }
  if (candidates.length > 1) {
    return {
      action: 'no-new-arm',
      candidate: null,
      reason: `More than one admissible mechanism clears the bar (${candidates.map((row) => row.id).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  return {
    action: 'no-new-arm',
    candidate: null,
    reason: `No admissible mechanism clears the ${String(BIRD_BAR_NET_WINS)}-net-win bar on the frozen 535-failure census; no arm is pre-registered and no dispatch is requested.`,
  };
}

/** Read the closed-lever registry's text2sql ids. */
export function readClosedLevers(path: string): ReadonlySet<string> {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { levers?: unknown };
  if (!Array.isArray(parsed.levers)) throw new Error('mechanism-ceiling: the registry levers must be a list');
  return new Set(
    (parsed.levers as readonly { readonly id?: unknown; readonly domain?: unknown }[])
      .filter((entry) => entry.domain === 'text2sql' && typeof entry.id === 'string')
      .map((entry) => entry.id as string),
  );
}

/** The report: census, priced rows and the round decision. */
export function runMechanismCeiling(settings: {
  readonly artifact: string;
  readonly arm: string;
  readonly levers: string;
}): MechanismCeilingReport {
  const artifact = JSON.parse(readFileSync(settings.artifact, 'utf8')) as Artifact;
  const census = censusOf(artifact, settings.arm);
  const rows = mechanismTable(census, readClosedLevers(settings.levers));
  return { ...census, rows, decision: decide(rows) };
}

/** The table as text: a header, one line per mechanism, and the decision. */
export function formatTable(report: MechanismCeilingReport): readonly string[] {
  const lines = [
    `mechanism-ceiling: ${report.split} · ${report.arm}: ${String(report.scored)} scored, `
    + `${String(report.passed)} passed, ${String(report.failures)} failing; buckets `
    + SQL_BUCKETS.map((bucket) => `${bucket} ${String(report.buckets[bucket])}`).join(', '),
  ];
  for (const row of report.rows) {
    lines.push(
      `  ${row.id}: reach ${String(row.reach)} / bar ${String(row.bar)} · ${row.status} · `
      + `${row.source} (${String(row.year)}): ${row.reason}`,
    );
  }
  lines.push(`decision: ${report.decision.action}; candidate ${String(report.decision.candidate)}; ${report.decision.reason}`);
  return lines;
}

/** The command line. */
export interface MechanismArgs {
  readonly artifact: string;
  readonly arm: string;
  readonly levers: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): MechanismArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--artifact', '--arm', '--levers', '--out'].includes(flag)) {
      throw new Error(
        `mechanism-ceiling: bad argument '${String(flag)}' `
        + '(usage: --artifact <path> [--arm <name>] [--levers <path>] --out <path>)',
      );
    }
    values.set(flag, value);
  }
  const artifact = values.get('--artifact');
  if (artifact === undefined) throw new Error('mechanism-ceiling: --artifact <path> is required');
  const out = values.get('--out');
  if (out === undefined) throw new Error('mechanism-ceiling: --out <path> is required');
  return {
    artifact,
    arm: values.get('--arm') ?? DEFAULT_ARM,
    levers: values.get('--levers') ?? DEFAULT_LEVERS,
    out,
  };
}

export interface CeilingDeps {
  readonly log?: (line: string) => void;
}

/** The tool; returns zero on success. */
export function main(argv: readonly string[], deps: CeilingDeps = {}): number {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const settings = parseArgs(argv);
  const report = runMechanismCeiling(settings);
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of formatTable(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
