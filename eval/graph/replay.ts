/**
 * Replay a rewrite over the statements a paid run already produced.
 *
 * A rewrite is a function from statement to statement, and the answers to the questions it rewrites
 * are already on disk: every arm's artifact records the query each case produced. So the question
 * "would value linking have changed anything" is answerable **without a single model call** — run
 * the rewrite over the recorded statements, execute both versions, and compare each against the
 * same gold.
 *
 * That ordering is the point. The alternative is to dispatch the new arm and read the difference,
 * which costs money and — worse on twenty questions — cannot separate the rewrite's effect from
 * sampling noise, because a fresh dispatch is a fresh sample. A replay holds the model's output
 * fixed and varies only the rewrite, which is the same construction the paired readings use, with
 * the sampling third held constant by not sampling at all.
 *
 * ## What it refuses
 *
 * Only value linking is replayed, and only over artifacts whose arm already ran the two rewrites
 * before it (`llm-trim`, or `llm-link` itself). Value linking is the last step, so a replay over
 * `llm-trim` is exactly the `llm-link` pipeline; a replay over `llm` would be value linking on a
 * statement whose arrows were never repaired, which is not an arm this repository has and not one
 * this tool should invent. The refusal says so by name rather than quietly producing a number for a
 * pipeline nobody defined.
 *
 * Replaying an `llm-link` artifact is not a no-op by accident: relinking a statement that has
 * already been relinked finds the constant where the store holds it and changes nothing. That makes
 * the second replay a test of the rewrite's own idempotence, which is worth having.
 */
import { readFileSync } from 'node:fs';
import { envelopeOf, valueOwnersOf } from '@agentix-e/nl2charts-node/graph';
import type { GraphSchema, ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { relinkCypherLiterals } from '../../packages/ai/src/graph-link.js';
import { applyExit, isEntry } from '../entry.js';
import { agrees, isSuite, openSuite, resolverOf } from './run.js';
import type { CaseReading, GraphBenchArm, GraphBenchSuite } from './run.js';

/** The arms whose statements have already had the arrow repair and the identifier trim. */
const REPLAYABLE: readonly GraphBenchArm[] = ['llm-trim', 'llm-link'];

/** One case, before and after the rewrite, with the statement that will be executed. */
export interface ReplayChange {
  readonly id: string;
  readonly before: CaseReading['outcome'];
  readonly after: CaseReading['outcome'];
  /** Whether the rewrite touched the statement at all. */
  readonly rewrote: boolean;
  /** What it moved, in the rewrite's own words. Empty when it rewrote nothing. */
  readonly relinked: readonly string[];
  /** The statement the replay executed: the rewritten one, or the original when nothing moved. */
  readonly query: string;
}

/** One arm's artifact, replayed. */
export interface ReplayReading {
  readonly suite: GraphBenchSuite;
  /** The arm that produced the statements. */
  readonly from: GraphBenchArm;
  readonly readings: number;
  readonly before: { readonly passed: number; readonly total: number };
  readonly after: { readonly passed: number; readonly total: number };
  /** Cases the rewrite turned from not-passed into passed. */
  readonly gained: readonly string[];
  /** Cases it turned the other way. Non-empty is a reason to read the code, not to average. */
  readonly lost: readonly string[];
  readonly changes: readonly ReplayChange[];
}

/** A refusal, so a caller reads why rather than a number for a pipeline nobody defined. */
export class ReplayRefused extends Error {}

/** The artifact as the runner wrote it, narrowed to what a replay needs. */
function readingOf(document: unknown, path: string): { suite: GraphBenchSuite; arm: GraphBenchArm; samples: readonly { cases: readonly CaseReading[] }[] } {
  if (typeof document !== 'object' || document === null) throw new ReplayRefused(`${path} is not an artifact`);
  const record = document as Record<string, unknown>;
  if (!isSuite(record['suite'])) throw new ReplayRefused(`${path} names no suite: ${String(record['suite'])}`);
  const arm = record['arm'];
  if (typeof arm !== 'string' || !REPLAYABLE.includes(arm as GraphBenchArm)) {
    throw new ReplayRefused(
      `${path} is arm ${String(arm)}; a value-linking replay needs one of ${REPLAYABLE.join(', ')} — ` +
        'the arms whose statements already carry the arrow repair and the identifier trim',
    );
  }
  const samples = record['readings'];
  if (!Array.isArray(samples) || samples.length === 0) throw new ReplayRefused(`${path} has no readings`);
  for (const sample of samples) {
    if (typeof sample !== 'object' || sample === null || !Array.isArray((sample as Record<string, unknown>)['cases'])) {
      throw new ReplayRefused(`${path} has a reading with no cases`);
    }
  }
  return { suite: record['suite'], arm: arm as GraphBenchArm, samples: samples as { cases: readonly CaseReading[] }[] };
}

/**
 * Replay value linking over one artifact.
 *
 * The gold comes from the corpus rather than from the artifact: the artifact records how many rows
 * the gold returned, not the rows, and a comparison against a count would pass a statement that
 * returns the right number of wrong rows.
 */
export async function replayValueLinking(path: string): Promise<ReplayReading> {
  const artifact = readingOf(JSON.parse(readFileSync(path, 'utf8')) as unknown, path);
  const { engine, port, cases } = await openSuite(artifact.suite);
  if (!('labels' in port.schema)) throw new ReplayRefused(`${path} names suite ${artifact.suite}, whose schema has no labels`);
  const schema: GraphSchema = port.schema;
  const resolve = resolverOf(schema);
  try {
    const owners = await valueOwnersOf(engine, schema);
    const byId = new Map(cases.map((bench) => [bench.id, bench]));
    const changes: ReplayChange[] = [];
    // Each gold is executed once and remembered: the same gold is compared against every sample,
    // and re-running it per sample would make the ruler a function of how many samples were bought.
    const gold = new Map<string, ResultEnvelope>();
    for (const sample of artifact.samples) {
      for (const recorded of sample.cases) {
        const bench = byId.get(recorded.id);
        if (bench === undefined) continue;
        let goldRows = gold.get(recorded.id);
        if (goldRows === undefined) {
          goldRows = envelopeOf(await engine.run(bench.gold));
          gold.set(recorded.id, goldRows);
        }
        // A case the paid run refused before writing a statement has nothing to rewrite. It is
        // still counted, in both columns: the arm could not place the question, and a rewrite over
        // a statement that does not exist cannot place it either.
        if (recorded.query === undefined) {
          changes.push({ id: recorded.id, before: recorded.outcome, after: recorded.outcome, rewrote: false, relinked: [], query: '' });
          continue;
        }
        const relinked = relinkCypherLiterals(recorded.query, schema, owners);
        const query = relinked?.query ?? recorded.query;
        // Re-executed rather than trusted: the recorded outcome is the arm's, and this column has to
        // be the same ruler. A statement the engine refuses here is `unexecutable`, which is what
        // the arm would have recorded for it too.
        let after: CaseReading['outcome'];
        try {
          const predicted = envelopeOf(await engine.run(query));
          after = agrees(bench, goldRows, predicted, resolve) ? 'passed' : 'failed';
        } catch {
          after = 'unexecutable';
        }
        changes.push({
          id: recorded.id,
          before: recorded.outcome,
          after,
          rewrote: relinked !== undefined,
          relinked: relinked?.relinked ?? [],
          query,
        });
      }
    }
    return summarise(artifact.suite, artifact.arm, artifact.samples.length, changes);
  } finally {
    await engine.close();
  }
}

/** The two columns, the flips, and nothing averaged. */
export function summarise(
  suite: GraphBenchSuite,
  from: GraphBenchArm,
  readings: number,
  changes: readonly ReplayChange[],
): ReplayReading {
  const passed = (outcome: CaseReading['outcome']) => outcome === 'passed';
  return {
    suite,
    from,
    readings,
    before: { passed: changes.filter((change) => passed(change.before)).length, total: changes.length },
    after: { passed: changes.filter((change) => passed(change.after)).length, total: changes.length },
    gained: changes.filter((change) => !passed(change.before) && passed(change.after)).map((change) => change.id),
    lost: changes.filter((change) => passed(change.before) && !passed(change.after)).map((change) => change.id),
    changes,
  };
}

/** A table a person reads. */
export function formatReplay(reading: ReplayReading): string {
  const lines = [
    `${reading.suite}: ${reading.from} replayed with value linking, ${reading.readings} reading(s), no calls`,
    `  before ${reading.before.passed}/${reading.before.total}  after ${reading.after.passed}/${reading.after.total}` +
      `  +${reading.gained.length}/-${reading.lost.length}`,
  ];
  const moved = reading.changes.filter((change) => change.rewrote);
  lines.push(`  rewrote ${moved.length} statement(s) of ${reading.changes.length}`);
  for (const change of moved) {
    lines.push(`  ${change.id}: ${change.before} -> ${change.after}  (${change.relinked.join('; ')})`);
  }
  for (const lost of reading.lost) lines.push(`  REGRESSION ${lost}`);
  return lines.join('\n');
}

/** The workflow's way in: replay each artifact named, and return 1 rather than throwing. */
export async function main(argv: readonly string[]): Promise<number> {
  const files = argv.filter((arg) => !arg.startsWith('--'));
  if (files.length === 0) {
    console.error('usage: pnpm bench:graph:replay <artifact> [...]');
    return 1;
  }
  for (const file of files) {
    try {
      console.log(formatReplay(await replayValueLinking(file)));
    } catch (error) {
      // A refusal is a fact about the artifact, not a crash: printing it and moving to the next file
      // means one mislabelled artifact does not hide the readings of the others.
      console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  return 0;
}

/** The workflow's way in: run only when this module is the entry point. */
export async function cli(argv1: string | undefined, moduleUrl: string, argv: readonly string[] = process.argv.slice(2)): Promise<number | undefined> {
  if (!isEntry(argv1, moduleUrl)) return undefined;
  return main(argv);
}

void cli(process.argv[1], import.meta.url).then(applyExit);
