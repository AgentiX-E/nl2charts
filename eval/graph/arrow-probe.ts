/**
 * Arrow probe: does a deterministic arrow reversal recover an empty answer before a model call?
 *
 * Registered in `docs/benchmarks.md` (round 362) against CypherGuard's execution loop: when a
 * statement returns EMPTY, reverse every directed relationship pattern, run it once, and adopt the
 * reversed statement only if it returns rows. Zero additional model calls, so a replay over frozen
 * statements prices the mechanism without a dispatch.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { maskLiterals } from '../../packages/ai/src/graph-repair.js';
import { parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase } from './cypherbench.js';
import { rowsAgree } from './ex.js';
import { openStore } from './store.js';
import type { Runner } from './fidelity.js';
import { runIfEntry } from './entry.js';

/** The relationship-pattern shape the reversal reads, in either direction or undirected. */
const SEGMENT = /(\([^()]*\))\s*(<--|<-|-)\s*\[([^\]]*)\]\s*(-->|->|-)\s*(\([^()]*\))/g;

/**
 * Every directed relationship pattern reversed, or `undefined` when the statement has none.
 *
 * Only the connectors are edited, so a chain `(a)-[:R]->(b)-[:S]->(c)` gets both arrows flipped and
 * the shared node `(b)` is matched again on the next scan. A pattern inside a string literal is
 * masked before the scan and applied to the original text, so a literal stays data. Undirected
 * patterns already match either side and are left alone; a pattern with both arrows is not Cypher
 * and is skipped.
 */
export function reverseDirectedArrows(statement: string): string | undefined {
  const masked = maskLiterals(statement);
  const regex = new RegExp(SEGMENT.source, 'g');
  const edits: { start: number; end: number; text: string }[] = [];
  let position = 0;
  while (position < masked.length) {
    regex.lastIndex = position;
    const match = regex.exec(masked);
    if (match === null) break;
    const whole = match[0];
    const node1 = match[1] as string;
    const leftConn = match[2] as string;
    const rightConn = match[4] as string;
    // The next scan starts at the end of node1 so a shared node in a chain can open the next match.
    position = match.index + node1.length;
    const leftArrow = leftConn.includes('<');
    const rightArrow = rightConn.includes('>');
    if (leftArrow === rightArrow) continue;
    const leftStart = whole.indexOf(leftConn, node1.length);
    const bracketStart = whole.indexOf('[', leftStart + leftConn.length);
    const bracketEnd = whole.indexOf(']', bracketStart);
    const afterBracket = whole.slice(bracketEnd + 1);
    const lead = afterBracket.length - afterBracket.replace(/^\s+/, '').length;
    const rightStart = bracketEnd + 1 + lead;
    const base = match.index;
    edits.push({
      start: base + leftStart,
      end: base + leftStart + leftConn.length,
      text: rightArrow ? '<-' : '-',
    });
    edits.push({
      start: base + rightStart,
      end: base + rightStart + rightConn.length,
      text: rightArrow ? '-' : '->',
    });
  }
  if (edits.length === 0) return undefined;
  let reversed = statement;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    reversed = `${reversed.slice(0, edit.start)}${edit.text}${reversed.slice(edit.end)}`;
  }
  return reversed;
}

/** One case record from a frozen shard artifact, in the fields the probe reads. */
export interface ArrowProbeDetail {
  readonly qid: string;
  readonly outcome?: string;
  readonly errorCode?: string;
  readonly statement?: string;
  readonly query?: string;
}

/** One graph's frozen reading. */
export interface ArrowProbeReading {
  readonly graph: string;
  readonly details: readonly ArrowProbeDetail[];
}

export type ArrowProbeStatus = 'fixed' | 'adopted-wrong' | 'still-empty' | 'error' | 'no-arrows' | 'absent';

export interface ArrowProbeOutcome {
  readonly graph: string;
  readonly qid: string;
  readonly status: ArrowProbeStatus;
  readonly rows?: number;
  readonly detail?: string;
}

export interface ArrowProbeSummary {
  readonly total: number;
  readonly empties: number;
  readonly attempted: number;
  readonly adopted: number;
  readonly fixed: number;
  readonly adoptedWrong: number;
  readonly stillEmpty: number;
  readonly errors: number;
  readonly noArrows: number;
  readonly absent: number;
  readonly gainPp: number;
  readonly p: number;
  readonly coveredGraphs: readonly string[];
  readonly uncoveredGraphs: readonly string[];
  readonly uncoveredEmpties: number;
}

export interface ArrowProbeResult {
  readonly outcomes: readonly ArrowProbeOutcome[];
  readonly summary: ArrowProbeSummary;
}

/** Count what the probe did over a denominator that stays the benchmark's own. */
export function summarizeArrowProbe(
  outcomes: readonly ArrowProbeOutcome[],
  context: {
    readonly total: number;
    readonly empties: number;
    readonly coveredGraphs: readonly string[];
    readonly uncoveredGraphs: readonly string[];
    readonly uncoveredEmpties: number;
  },
): ArrowProbeSummary {
  let fixed = 0;
  let adoptedWrong = 0;
  let stillEmpty = 0;
  let errors = 0;
  let noArrows = 0;
  let absent = 0;
  for (const outcome of outcomes) {
    if (outcome.status === 'fixed') fixed += 1;
    else if (outcome.status === 'adopted-wrong') adoptedWrong += 1;
    else if (outcome.status === 'still-empty') stillEmpty += 1;
    else if (outcome.status === 'error') errors += 1;
    else if (outcome.status === 'no-arrows') noArrows += 1;
    else absent += 1;
  }
  const adopted = fixed + adoptedWrong;
  const attempted = adopted + stillEmpty + errors;
  return {
    total: context.total,
    empties: context.empties,
    attempted,
    adopted,
    fixed,
    adoptedWrong,
    stillEmpty,
    errors,
    noArrows,
    absent,
    gainPp: context.total === 0 ? 0 : (fixed / context.total) * 100,
    p: mcnemarExact(fixed, 0),
    coveredGraphs: context.coveredGraphs,
    uncoveredGraphs: context.uncoveredGraphs,
    uncoveredEmpties: context.uncoveredEmpties,
  };
}

/**
 * Replay the probe over the EMPTY refusals of frozen readings, graph by graph.
 *
 * A graph with no local store is reported as uncovered rather than as zeros: a reversal nobody ran
 * is not evidence that reversals do nothing, and the denominator stays the full corpus.
 */
export async function runArrowProbe(options: {
  readonly readings: readonly ArrowProbeReading[];
  readonly corpus: readonly CypherBenchCase[];
  readonly runFor: (graph: string) => Runner | undefined;
  readonly log?: (line: string) => void;
}): Promise<ArrowProbeResult> {
  const log = options.log ?? (() => undefined);
  const byQid = new Map(options.corpus.map((bench) => [bench.qid, bench]));
  const outcomes: ArrowProbeOutcome[] = [];
  const covered = new Set<string>();
  const uncovered = new Set<string>();
  let empties = 0;
  let uncoveredEmpties = 0;
  for (const reading of options.readings) {
    const runner = options.runFor(reading.graph);
    for (const detail of reading.details) {
      if (detail.errorCode !== 'NL2C_E_EMPTY_RESULT') continue;
      empties += 1;
      if (runner === undefined) {
        uncovered.add(reading.graph);
        uncoveredEmpties += 1;
        continue;
      }
      covered.add(reading.graph);
      const statement = detail.statement ?? detail.query;
      if (statement === undefined) {
        outcomes.push({ graph: reading.graph, qid: detail.qid, status: 'absent' });
        continue;
      }
      const reversed = reverseDirectedArrows(statement);
      if (reversed === undefined) {
        outcomes.push({ graph: reading.graph, qid: detail.qid, status: 'no-arrows' });
        continue;
      }
      let rows: Awaited<ReturnType<Runner>>;
      try {
        rows = await runner(reversed);
      } catch (error) {
        outcomes.push({ graph: reading.graph, qid: detail.qid, status: 'error', detail: (error as Error).message });
        continue;
      }
      if (rows.rows.length === 0) {
        outcomes.push({ graph: reading.graph, qid: detail.qid, status: 'still-empty', rows: 0 });
        continue;
      }
      const cells = rows.rows.map((row) => rows.columns.map((column) => row[column]));
      const bench = byQid.get(detail.qid);
      if (bench === undefined) {
        outcomes.push({
          graph: reading.graph,
          qid: detail.qid,
          status: 'error',
          rows: cells.length,
          detail: 'the corpus carries no gold answer for this qid',
        });
        continue;
      }
      const agree = rowsAgree(cells, bench.answer, { orderMatters: /\border\s+by\b/i.test(bench.gold) }).agree;
      outcomes.push({
        graph: reading.graph,
        qid: detail.qid,
        status: agree ? 'fixed' : 'adopted-wrong',
        rows: cells.length,
      });
    }
  }
  const summary = summarizeArrowProbe(outcomes, {
    total: options.corpus.length,
    empties,
    coveredGraphs: [...covered].sort(),
    uncoveredGraphs: [...uncovered].sort(),
    uncoveredEmpties,
  });
  log(
    `arrow-probe: ${summary.fixed} fixed of ${summary.empties} empties ` +
      `(${summary.gainPp.toFixed(2)}pp on ${summary.total}); adopted ${summary.adopted}, ` +
      `wrong ${summary.adoptedWrong}, still-empty ${summary.stillEmpty}, errors ${summary.errors}, ` +
      `no-arrows ${summary.noArrows}, uncovered ${summary.uncoveredEmpties}`,
  );
  return { outcomes, summary };
}

function argument(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function allArguments(argv: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === flag && argv[index + 1] !== undefined) values.push(argv[index + 1] as string);
  }
  return values;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const shards = argument(argv, '--shards');
  const corpusPath = argument(argv, '--corpus');
  const out = argument(argv, '--out');
  if (shards === undefined || corpusPath === undefined) {
    throw new Error('usage: arrow-probe.ts --shards <dir> --corpus <test.json> [--kg graph=path]... [--out file]');
  }
  const kgs = allArguments(argv, '--kg').map((entry) => {
    const at = entry.indexOf('=');
    if (at <= 0) throw new Error(`--kg expects graph=path, got ${entry}`);
    return { graph: entry.slice(0, at), path: entry.slice(at + 1) };
  });
  const corpus = parseCypherBench(readFileSync(corpusPath, 'utf8'));
  const stores = new Map<string, Awaited<ReturnType<typeof openStore>>>();
  for (const kg of kgs) {
    stores.set(kg.graph, await openStore(['--kg', kg.path], process.env, () => undefined));
  }
  // Every frozen graph's reading is read, so graphs without a local store are reported as
  // uncovered instead of silently leaving the denominator. Only the ones with a store are run.
  const readings: ArrowProbeReading[] = readdirSync(shards)
    .filter((name) => /^real-.*\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(shards, name), 'utf8')) as ArrowProbeReading);
  const result = await runArrowProbe({
    readings,
    corpus: corpus.cases,
    runFor: (graph) => stores.get(graph)?.run,
    log: (line) => console.log(line),
  });
  for (const store of stores.values()) await store?.close();
  if (out !== undefined) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result.summary, null, 2));
}

runIfEntry(process.argv[1], import.meta.url, async () => {
  await main();
  return 0;
});
