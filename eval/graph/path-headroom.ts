/**
 * The zero-call headroom of the two-hop relationship path block on the shipped CypherBench reading.
 *
 * Round 385 measured the path block's coverage by cap: at six paths it covers 254 of 2,348
 * questions and costs at most 575 characters. Coverage alone does not say whether a paid dispatch
 * can clear the registered +1.0pp bar (24 net wins), because a covered question the shipped arm
 * already answers cannot be won and only a covered failure is headroom. This tool joins the frozen
 * reading shards (`real-<graph>.json`, one per graph, from the shipped run) with the corpus and the
 * schemas and reports, for every cap, the covered questions split into already-correct and failed.
 *
 * The ceiling is the count of covered failures: fixing every one of them with no regression is the
 * most the block can win. The tool reads files only; it never asks a model and never re-runs the
 * harness.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runIfEntry } from './entry.js';
import { parseCypherBench } from './cypherbench.js';
import type { CypherBenchCase } from './cypherbench.js';
import { coveredByTypes, relationshipRefs, renderPathBlock, twoHopPaths } from './path-gap.js';
import { graphSchemaOfBench } from './schema.js';
import type { BenchSchema } from './schema.js';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** The snapshots of six paths is the registered block; the other caps price the trade. */
export const HEADROOM_CAPS = [1, 2, 4, 6, 8, 10, 12, 25] as const;

/** Default locations for the released corpus, schemas and reading shards. */
export const DEFAULT_CORPUS = resolve(ROOT, 'eval/.cache/cypherbench/test.json');
export const DEFAULT_SCHEMA_DIR = resolve(ROOT, 'eval/.cache/cypherbench');
export const DEFAULT_READINGS = resolve(ROOT, 'eval/.cache/cypherbench');

/** One scored case from a reading shard. */
export interface CaseOutcome {
  readonly qid: string;
  readonly correct: boolean;
}

/**
 * Parse one reading shard (`real-<graph>.json`).
 *
 * Only the two fields the join needs are read: a shard carries the whole case detail, and a
 * reader that depended on more of it would break when the detail grows. A record that is missing
 * either field is refused rather than defaulted, because a defaulted `correct` would invent a
 * headroom number.
 */
export function parseShard(text: string, label: string): readonly CaseOutcome[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label}: expected an object`);
  }
  const cases = (parsed as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) throw new Error(`${label}: cases must be a list`);
  return cases.map((raw, index) => {
    const item = raw as { qid?: unknown; correct?: unknown } | null;
    if (
      typeof item !== 'object' || item === null
      || typeof item.qid !== 'string' || typeof item.correct !== 'boolean'
    ) {
      throw new Error(`${label}: cases[${String(index)}] needs a string qid and a boolean correct`);
    }
    return { qid: item.qid, correct: item.correct };
  });
}

/** Whether a graph has a reading shard and what it scored, keyed by qid. */
export function readOutcomes(dir: string, graphs: Iterable<string>): Map<string, boolean> {
  const outcomes = new Map<string, boolean>();
  for (const graph of new Set(graphs)) {
    const path = join(dir, `real-${graph}.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`path-headroom: no reading for graph '${graph}' (${path})`);
      }
      throw error;
    }
    for (const one of parseShard(text, path)) {
      const previous = outcomes.get(one.qid);
      if (previous !== undefined && previous !== one.correct) {
        throw new Error(`path-headroom: qid '${one.qid}' disagrees across shards`);
      }
      outcomes.set(one.qid, one.correct);
    }
  }
  return outcomes;
}

/** One cap's covered questions and the headroom they contain. */
export interface HeadroomRow {
  readonly cap: number;
  readonly coveredQuestions: number;
  readonly coveredWrong: number;
  readonly coveredRight: number;
  readonly ceilingNetWins: number;
  readonly maxGraphChars: number;
  readonly meanCharsPerQuestion: number;
}

export interface HeadroomReport {
  readonly questions: number;
  readonly correct: number;
  readonly rows: readonly HeadroomRow[];
}

export interface HeadroomInput {
  readonly cases: readonly CypherBenchCase[];
  readonly schemas: Map<string, GraphSchema>;
  readonly outcomes: Map<string, boolean>;
  readonly caps?: readonly number[];
}

/**
 * Join the corpus, the schemas and the frozen outcomes for every cap.
 *
 * A missing schema or a missing outcome is an error rather than a zero: an undercounted ceiling
 * would quietly make a block look less promising than it is, and a covered question with no
 * outcome is a join that failed, not a question the model got wrong.
 */
export function analysisOf(input: HeadroomInput): HeadroomReport {
  const caps = input.caps ?? HEADROOM_CAPS;
  const byGraph = new Map<string, { refs: readonly string[]; correct: boolean }[]>();
  let correct = 0;
  for (const one of input.cases) {
    if (!input.schemas.has(one.graph)) throw new Error(`path-headroom: no schema for graph '${one.graph}'`);
    const outcome = input.outcomes.get(one.qid);
    if (outcome === undefined) throw new Error(`path-headroom: no outcome for qid '${one.qid}'`);
    const entry = { refs: relationshipRefs(one.gold), correct: outcome };
    if (outcome) correct += 1;
    const entries = byGraph.get(one.graph);
    if (entries === undefined) byGraph.set(one.graph, [entry]);
    else entries.push(entry);
  }
  const rows: HeadroomRow[] = [];
  for (const cap of caps) {
    let coveredQuestions = 0;
    let coveredWrong = 0;
    let coveredRight = 0;
    let maxGraphChars = 0;
    let charsTotal = 0;
    for (const [graph, entries] of byGraph) {
      const schema = input.schemas.get(graph) as GraphSchema;
      const paths = twoHopPaths(schema, cap);
      const chars = renderPathBlock(schema, cap).length;
      if (chars > maxGraphChars) maxGraphChars = chars;
      charsTotal += chars * entries.length;
      for (const entry of entries) {
        if (!coveredByTypes(entry.refs, paths)) continue;
        coveredQuestions += 1;
        if (entry.correct) coveredRight += 1;
        else coveredWrong += 1;
      }
    }
    rows.push({
      cap,
      coveredQuestions,
      coveredWrong,
      coveredRight,
      ceilingNetWins: coveredWrong,
      maxGraphChars,
      meanCharsPerQuestion: input.cases.length === 0 ? 0 : charsTotal / input.cases.length,
    });
  }
  return { questions: input.cases.length, correct, rows };
}

/** The report as lines a terminal reads. */
export function describeHeadroom(report: HeadroomReport): readonly string[] {
  const pct = report.questions === 0 ? 0 : (report.correct / report.questions) * 100;
  const lines = [
    `path-headroom: ${String(report.questions)} questions, ${String(report.correct)} correct (${pct.toFixed(2)}%); coverage and failing headroom by path cap:`,
  ];
  for (const row of report.rows) {
    lines.push(
      `  cap ${String(row.cap)}: ${String(row.coveredQuestions)} covered, ${String(row.coveredWrong)} failed, `
      + `${String(row.coveredRight)} correct, ceiling +${String(row.ceilingNetWins)}; `
      + `block max ${String(row.maxGraphChars)} chars, mean ${row.meanCharsPerQuestion.toFixed(2)} chars/question`,
    );
  }
  return lines;
}

export interface HeadroomArgs {
  readonly corpus: string;
  readonly schemaDir: string;
  readonly readings: string;
  readonly out?: string;
}

/** Parse `--corpus`, `--schema-dir`, `--readings` and optional `--out`. */
export function parseHeadroomArgs(argv: readonly string[]): HeadroomArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--corpus', '--schema-dir', '--readings', '--out'].includes(flag)) {
      throw new Error(`path-headroom: bad argument '${String(flag)}'`);
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  return {
    corpus: values.get('--corpus') ?? DEFAULT_CORPUS,
    schemaDir: values.get('--schema-dir') ?? DEFAULT_SCHEMA_DIR,
    readings: values.get('--readings') ?? DEFAULT_READINGS,
    ...(out === undefined ? {} : { out }),
  };
}

/** Read the corpus, schemas and shards, and join them. */
export function runHeadroom(args: HeadroomArgs): HeadroomReport {
  const corpus = parseCypherBench(readFileSync(args.corpus, 'utf8'));
  const graphs = [...new Set(corpus.cases.map((one) => one.graph))];
  const schemas = new Map<string, GraphSchema>();
  for (const graph of graphs) {
    const path = join(args.schemaDir, `${graph}_schema.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`path-headroom: no schema for graph '${graph}'`);
      }
      throw error;
    }
    schemas.set(graph, graphSchemaOfBench(JSON.parse(text) as BenchSchema));
  }
  const outcomes = readOutcomes(args.readings, graphs);
  return analysisOf({ cases: corpus.cases, schemas, outcomes });
}

export interface HeadroomDeps {
  readonly log?: (line: string) => void;
}

/** The tool; returns zero on success. */
export function main(argv: readonly string[], deps: HeadroomDeps = {}): number {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseHeadroomArgs(argv);
  const report = runHeadroom(args);
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const line of describeHeadroom(report)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
