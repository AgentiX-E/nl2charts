/**
 * Fidelity: can an engine reproduce the answers the benchmark published?
 *
 * This is not an accuracy measurement and must never be reported as one. It runs the **human**
 * query, not a generated one, and asks whether the result equals the answer shipped with the
 * question. Two different findings come out of it, and they are the reason it exists:
 *
 * - a query the engine cannot run at all is a **dialect gap** — the arm that would have been scored
 *   on this question cannot be, so any rate over the corpus silently excludes it;
 * - a query that runs and disagrees with the shipped answer is a **semantics gap** — the engine
 *   parsed the same text and produced a different bag of rows, which is the more dangerous of the
 *   two, because it looks like a correct measurement.
 *
 * Both are properties of the engine/fixture pair, not of the model, and both are measured with zero
 * model calls. That is what makes this the cheapest instrument in the repository: before a single
 * question is dispatched, the corpora's own answers say whether the instrument can carry the
 * benchmark at all.
 */
import { readFileSync } from 'node:fs';
import { rowsAgree } from './ex.js';
import { runIfEntry } from './entry.js';
import type { CypherBenchCase } from './cypherbench.js';

/** The shape the pipeline's engine returns, and the only thing this module needs from it. */
export interface EngineRows {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

export type Runner = (statement: string) => Promise<EngineRows>;

export type FidelityOutcome = 'agreed' | 'disagreed' | 'refused' | 'failed';

export interface FidelitySample {
  readonly qid: string;
  readonly outcome: FidelityOutcome;
  /** The first line of the refusal or failure; absent when the query ran. */
  readonly detail?: string;
}

export interface FidelityReport {
  readonly graph: string;
  readonly total: number;
  /** Queries the engine accepted and ran, whatever they returned. */
  readonly executed: number;
  /** Executed **and** equal to the shipped answer. */
  readonly agreed: number;
  /** Refused for a reason the pipeline states (a construct it does not support). */
  readonly refused: number;
  /** Failed for a reason the engine states (parse, bind, type). */
  readonly failed: number;
  readonly samples: readonly FidelitySample[];
}

/** A driver or pipeline error, as much of it as the report needs. */
function describe(error: unknown): { outcome: FidelityOutcome; detail: string } {
  const record = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const message = typeof record.message === 'string' ? record.message : String(error);
  // `split` always yields at least one element, so there is no `?? message` here: a fallback nothing
  // can reach is a branch no test can cover, and a guard that cannot fire is not a guard.
  const detail = message.split('\n')[0] as string;
  const code = typeof record.code === 'string' ? record.code : '';
  return { outcome: code === 'NL2C_E_NOT_SUPPORTED' ? 'refused' : 'failed', detail };
}

/** Project a row object into the column order the engine reported. */
function rowToArray(row: Readonly<Record<string, unknown>>, columns: readonly string[]): unknown[] {
  return columns.map((column) => row[column]);
}

/**
 * Run every gold query of one shard and compare it with the shipped answer.
 *
 * `orderMatters` is read from the gold text rather than assumed: the released answers are ordered
 * exactly when the human query asked for an order, and comparing ordered rows as bags would hide a
 * wrong `ORDER BY` in the one place it is the answer.
 */
export async function measureFidelity(
  graph: string,
  cases: readonly CypherBenchCase[],
  run: Runner,
): Promise<FidelityReport> {
  const samples: FidelitySample[] = [];
  let executed = 0;
  let agreed = 0;
  let refused = 0;
  let failed = 0;
  for (const item of cases) {
    let rows: EngineRows;
    try {
      rows = await run(item.gold);
    } catch (error) {
      const { outcome, detail } = describe(error);
      if (outcome === 'refused') refused += 1;
      else failed += 1;
      samples.push({ qid: item.qid, outcome, detail });
      continue;
    }
    executed += 1;
    const projected = rows.rows.map((row) => rowToArray(row, rows.columns));
    const verdict = rowsAgree(projected, item.answer, {
      orderMatters: /\border\s+by\b/i.test(item.gold),
    });
    if (verdict.agree) {
      agreed += 1;
      samples.push({ qid: item.qid, outcome: 'agreed' });
    } else {
      samples.push({ qid: item.qid, outcome: 'disagreed', detail: verdict.reason });
    }
  }
  return { graph, total: cases.length, executed, agreed, refused, failed, samples };
}

/** The rates a report carries, kept out of the report so a reader sees raw counts first. */
export function fidelityRates(report: FidelityReport): { cover: number; agreement: number } {
  return {
    cover: report.total === 0 ? 0 : report.executed / report.total,
    agreement: report.executed === 0 ? 0 : report.agreed / report.executed,
  };
}

/* -------------------------------------------------------------------------------------------- */
/* CLI: measure one shard against one graph archive, with no model calls                          */
/* -------------------------------------------------------------------------------------------- */

function argument(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

/** What a caller can substitute, so the Neo4j path is testable without a container. */
export interface FidelityDeps {
  readonly env?: NodeJS.ProcessEnv;
  /** A store, in the shape `createNeo4jClient` returns; the CLI builds the real one when absent. */
  readonly transport?: { run(statement: string): Promise<readonly { readonly columns: readonly string[]; readonly cells: readonly unknown[] }[]> };
}

export async function main(
  argv: readonly string[],
  log: (line: string) => void = (line) => console.log(line),
  deps: FidelityDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const corpusPath = argument(argv, '--corpus');
  const kgPath = argument(argv, '--kg');
  const graph = argument(argv, '--graph');
  const password = env.NEO4J_PASSWORD ?? '';
  const storeReady = password !== '';
  if (corpusPath === undefined || graph === undefined || (kgPath === undefined && !storeReady)) {
    log('usage: fidelity --corpus test.json --kg nba_simplekg.json --graph nba [--floor 0.4]');
    return 2;
  }
  // The exit code answers two different questions and they must not be conflated. With no floor it
  // asks "is this shard perfectly faithful" — right for a regression run, wrong for a dispatch: the
  // released corpus has known dialect gaps, so a dispatch would go red on its first question and the
  // rate, which is why the step exists, would be buried. `--floor` turns the same measurement into a
  // fixture-health gate: the run fails when the engine reproduces less than the caller says it must.
  const floor = argument(argv, '--floor');
  const target = floor === undefined ? undefined : Number(floor);
  if (target !== undefined && (Number.isNaN(target) || target < 0 || target > 1)) {
    log('--floor must be a rate between 0 and 1');
    return 2;
  }
  const { parseCypherBench, casesForGraph, toCypherFixture, CYPHERBENCH_GRAPHS } = await import('./cypherbench.js');
  const corpus = parseCypherBench(readFileSync(corpusPath, 'utf8'));
  if (!(CYPHERBENCH_GRAPHS as readonly string[]).includes(graph)) {
    log(`not a released graph: ${graph}`);
    return 2;
  }
  const cases = casesForGraph(corpus, graph);
  // Two stores, one measurement. `--kg` builds the graph in this process, which is the zero-cost
  // regression arm; a dispatch already paid to load the same archive into Neo4j, and measuring the
  // store the reading ran on is the difference between a property of the corpus and a property of a
  // second engine that happens to accept the same Cypher.
  let close = async (): Promise<void> => undefined;
  let run: Runner;
  if (kgPath === undefined) {
    const { asRunResult } = await import('./real.js');
    const transport = deps.transport ?? await (async () => {
      const { createNeo4jClient } = await import('./neo4j.js');
      return createNeo4jClient({
        url: env.NEO4J_URL ?? 'http://127.0.0.1:7474',
        user: env.NEO4J_USER ?? 'neo4j',
        password,
      });
    })();
    run = async (statement: string) => asRunResult(await transport.run(statement));
  } else {
    const archive = JSON.parse(readFileSync(kgPath, 'utf8')) as Parameters<typeof toCypherFixture>[0];
    const { createCypherEngine } = await import('@agentix-e/nl2charts-node/graph');
    const engine = await createCypherEngine(toCypherFixture(archive));
    run = (statement: string) => engine.run(statement);
    close = () => engine.close();
  }
  try {
    const report = await measureFidelity(graph, cases, run);
    const rates = fidelityRates(report);
    log(`graph ${graph}: ${report.agreed}/${report.total} agreed with the released answers`);
    log(`  executed ${report.executed}/${report.total} (${(rates.cover * 100).toFixed(1)}%)`
      + `, agreement ${(rates.agreement * 100).toFixed(1)}% of executed`);
    log(`  refused ${report.refused}, failed ${report.failed}`);
    const reasons = new Map<string, number>();
    for (const sample of report.samples) {
      if (sample.detail === undefined) continue;
      const key = `${sample.outcome}: ${sample.detail}`;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    for (const [reason, count] of [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      log(`  ${String(count).padStart(4)}  ${reason}`);
    }
    if (target === undefined) return report.total === report.agreed ? 0 : 1;
    log(`  agreement ${(rates.agreement * 100).toFixed(1)}% against a floor of ${(target * 100).toFixed(1)}%`);
    return rates.agreement >= target ? 0 : 1;
  } finally {
    await close();
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
