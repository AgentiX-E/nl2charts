/**
 * DPC re-ranking readout over a credentialed artifact.
 *
 * This is the instrument half of the DPC replication. The model-driven half —
 * building the independent "second paradigm" reference and executing candidates —
 * is a dispatched arm that writes an artifact carrying real result rows. This file
 * never generates a number on its own: it takes that artifact, re-ranks each question's
 * candidates by bipartite-set F1 against the reference, and reports the paired
 * difference against the SQL the shipped arm chose. A finding is printed; adopting a
 * mechanism remains a separate, evidence-gated decision.
 *
 * The scoring core lives in `@agentix-e/nl2charts-ai` (`bsF1`, `rankCandidates`) so
 * this file only reads artifacts, applies the core and aggregates — which is why it is
 * testable end to end with fixtures and no mock.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rankCandidates } from '@agentix-e/nl2charts-ai';

/** One executed SQL candidate with its correctness under the benchmark judge. */
export interface DpcCandidate {
  readonly sql: string;
  readonly rows: readonly (readonly unknown[])[];
  readonly correct: boolean;
}

/** Alias kept for callers that build rows programmatically. */
export type DpcRow = readonly (readonly unknown[])[]

/** One question: the reference result, the candidates, and the shipped arm's choice. */
export interface DpcCase {
  readonly id: string;
  readonly reference: readonly (readonly unknown[])[];
  readonly candidates: readonly DpcCandidate[];
  readonly shipped: string;
}

/**
 * Where the independent reference came from.
 *
 * `gold` executes the gold statement: it is a calibration upper bound and is NOT
 * reachable by a product, which has no gold statement to run. `derived` re-derives
 * the answer independently from schema + evidence through an injected provider and
 * executor, which a product CAN reproduce on its own data. Artifacts predating this
 * field are treated as `gold`, so the number never silently rises in credibility.
 */
export type DpcReferenceSource = 'gold' | 'derived';

/** The artifact a credentialed arm writes. */
export interface DpcArtifact {
  readonly kind: 'bird-dpc';
  readonly dataset: string;
  readonly recordedAt: string;
  readonly cases: readonly DpcCase[];
  readonly referenceSource?: DpcReferenceSource;
}

/** One per-question readout row. */
export interface DpcReadoutRow {
  readonly id: string;
  readonly chosen: string;
  readonly dpcCorrect: boolean;
  readonly shippedCorrect: boolean;
  /** +1 win, -1 loss, 0 tie, relative to the shipped arm. */
  readonly gain: -1 | 0 | 1;
}

/** The paired readout. */
export interface DpcReadout {
  readonly dataset: string;
  /** Where the reference came from; old artifacts read as `gold`. */
  readonly referenceSource: DpcReferenceSource;
  readonly cases: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly net: number;
  readonly rows: readonly DpcReadoutRow[];
}

/** Type guard for a well-formed case, used before any score is trusted. */
export function isDpcCase(value: unknown): value is DpcCase {
  if (value === null || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  if (typeof c.id !== 'string') return false;
  if (!Array.isArray(c.reference)) return false;
  // A result is a set of rows, and a row is an array of cells. Checking only the
  // outer array lets a scalar slip through as a "reference", which then reaches
  // rowSimilarity where Math.max(undefined, n) is NaN and the NaN f1 makes
  // rankCandidates silently keep its first candidate. Validate the row shape here
  // so a malformed artifact is rejected at the door, as its contract promises.
  if (!c.reference.every((row) => Array.isArray(row))) return false;
  if (!Array.isArray(c.candidates)) return false;
  if (typeof c.shipped !== 'string') return false;
  return c.candidates.every((candidate) => {
    if (candidate === null || typeof candidate !== 'object') return false;
    const entry = candidate as Record<string, unknown>;
    return (
      typeof entry.sql === 'string' &&
      Array.isArray(entry.rows) &&
      entry.rows.every((row) => Array.isArray(row)) &&
      typeof entry.correct === 'boolean'
    );
  });
}

/** Read and validate an artifact; an empty or malformed one is a broken instrument. */
export function readDpcArtifact(path: string): DpcArtifact {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as DpcArtifact;
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.cases)) {
    throw new Error('dpc artifact has no cases array');
  }
  if (parsed.cases.length === 0) throw new Error('dpc artifact has no cases');
  const bad = parsed.cases.findIndex((c) => !isDpcCase(c));
  if (bad >= 0) throw new Error(`dpc artifact case ${String(bad)} is malformed`);
  return parsed;
}

/** Write a readout artifact to disk, creating parent directories. */
export function writeDpcArtifact(path: string, readout: DpcReadout): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(readout, null, 2)}\n`);
}

/** Re-rank one case and return its paired row. */
export function rankCase(dcase: DpcCase): DpcReadoutRow {
  const ranking = rankCandidates(
    dcase.reference,
    dcase.candidates.map((candidate) => ({ sql: candidate.sql, rows: candidate.rows })),
  );
  const chosen = ranking.sql;
  const chosenCandidate = dcase.candidates.find((candidate) => candidate.sql === chosen);
  const shippedCandidate = dcase.candidates.find((candidate) => candidate.sql === dcase.shipped);
  // A shipped statement that is not among the candidates is counted incorrect: the
  // arm's own artifact is the only source of correctness, and an unlisted choice is
  // a bookkeeping failure the readout must surface rather than reward.
  const dpcCorrect = chosenCandidate?.correct === true;
  const shippedCorrect = shippedCandidate?.correct === true;
  const gain: -1 | 0 | 1 = dpcCorrect && !shippedCorrect ? 1 : !dpcCorrect && shippedCorrect ? -1 : 0;
  return { id: dcase.id, chosen, dpcCorrect, shippedCorrect, gain };
}

/** Aggregate a full artifact into the paired readout. */
export function runDpc(artifact: DpcArtifact): DpcReadout {
  const rows = artifact.cases.map(rankCase);
  const wins = rows.filter((row) => row.gain === 1).length;
  const losses = rows.filter((row) => row.gain === -1).length;
  const ties = rows.filter((row) => row.gain === 0).length;
  return {
    dataset: artifact.dataset,
    referenceSource: artifact.referenceSource ?? 'gold',
    cases: rows.length,
    wins,
    losses,
    ties,
    net: wins - losses,
    rows,
  };
}

/** Instrument problems that make a readout unsafe to publish. */
export function dpcProblems(readout: DpcReadout): string[] {
  const problems: string[] = [];
  if (readout.cases === 0) problems.push('no-cases');
  if (readout.net !== 0) problems.push('nonzero-net');
  return problems;
}

/** Render the readout as lines of text. */
export function dpcTable(readout: DpcReadout): string[] {
  // Name the reference source so a reader can never mistake a gold-anchored
  // calibration number for a signal the product can reproduce.
  const source = readout.referenceSource === 'derived'
    ? 'derived (product-reachable)'
    : 'gold (calibration upper bound, NOT product-reachable)';
  const lines = [
    `DPC re-ranking · ${readout.dataset}`,
    `reference source: ${source}`,
    `cases: ${String(readout.cases)}  wins: ${String(readout.wins)}  losses: ${String(readout.losses)}  ties: ${String(readout.ties)}`,
    `paired net: ${readout.net >= 0 ? '+' : ''}${String(readout.net)} (DPC minus shipped)`,
    '',
  ];
  for (const row of readout.rows) {
    const verdict = row.gain === 1 ? 'win' : row.gain === -1 ? 'loss' : 'tie';
    lines.push(
      `${row.id}\t${verdict}\tdpc=${row.dpcCorrect ? 'correct' : 'wrong'}\tshipped=${row.shippedCorrect ? 'correct' : 'wrong'}\t${row.chosen}`,
    );
  }
  return lines;
}

/** `dpcLines` is the reporting alias used by the workflow readout step. */
export function dpcLines(readout: DpcReadout): string[] {
  return dpcTable(readout);
}

/** CLI options, injectable so the entry point is testable without touching argv. */
export interface DpcCliEnv {
  readonly cwd: string;
  readonly log: (line: string) => void;
}

/** CLI entry point. Returns an exit code rather than calling process.exit. */
export function main(argv: readonly string[], env: DpcCliEnv): number {
  const inIndex = argv.indexOf('--in');
  const outIndex = argv.indexOf('--out');
  const inPath = inIndex >= 0 ? argv[inIndex + 1] : undefined;
  const outPath = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  try {
    if (inPath === undefined) throw new Error('--in <artifact.json> is required');
    const readout = runDpc(readDpcArtifact(inPath));
    const lines = dpcLines(readout);
    for (const line of lines) env.log(line);
    if (outPath !== undefined) writeDpcArtifact(outPath, readout);
    return 0;
  } catch (error) {
    env.log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** True when this module is the process entry point, exported so it can be asserted. */
export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  return argv1 !== undefined && pathToFileURL(argv1).href === moduleUrl;
}

/** Run the CLI from argv with an injected log sink, returning the exit code. */
export function cli(argv: readonly string[], log: (line: string) => void): number {
  return main(argv, { cwd: process.cwd(), log });
}

if (isEntry(process.argv[1], import.meta.url)) {
  process.exitCode = cli(process.argv.slice(2), (line) => console.log(line));
}
