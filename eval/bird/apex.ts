/**
 * APEX exploration readout over a credentialed artifact.
 *
 * This is the instrument half of the APEX-SQL replication. The loop itself lives in
 * `@agentix-e/nl2charts-ai` (`explore`): a bounded Hypothesis-Verification dialogue
 * (EXPLORE/REFINE/SQL/CONFIRM) over an injected provider and executor. A credentialed
 * arm records each trace; this file scores those traces on the two things a loop can
 * be judged on without a new model call — did it confirm, and did the candidate it
 * settled on pass the benchmark judge. It reports the paired difference against the
 * single-shot shipped arm; a finding is printed, never silently adopted.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

/** One recorded exploration trace. */
export interface ApexTrace {
  readonly id: string;
  /** Actions the loop took, in order. */
  readonly actions: readonly string[];
  /** True when the loop reached CONFIRM. */
  readonly confirmed: boolean;
  /** Why the loop stopped. */
  readonly reason: string;
  /** The candidate SQL the loop settled on. */
  readonly sql: string;
  /** Whether that candidate passed the benchmark judge. */
  readonly correct: boolean;
  /** Whether the single-shot shipped arm passed, for the paired comparison. */
  readonly shippedCorrect: boolean;
  /** Model turns the loop spent, for the cost column. */
  readonly steps: number;
}

/** The artifact a credentialed arm writes. */
export interface ApexArtifact {
  readonly kind: 'bird-apex';
  readonly dataset: string;
  readonly recordedAt: string;
  readonly traces: readonly ApexTrace[];
}

/** One per-trace readout row. */
export interface ApexReadoutRow {
  readonly id: string;
  readonly correct: boolean;
  readonly shippedCorrect: boolean;
  readonly confirmed: boolean;
  readonly reason: string;
  readonly steps: number;
  readonly gain: -1 | 0 | 1;
}

/** The paired readout. */
export interface ApexReadout {
  readonly dataset: string;
  readonly traces: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly net: number;
  readonly confirmedPct: number;
  readonly avgSteps: number;
  readonly rows: readonly ApexReadoutRow[];
}

/** Type guard for a well-formed trace. */
export function isApexTrace(value: unknown): value is ApexTrace {
  if (value === null || typeof value !== 'object') return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    Array.isArray(t.actions) &&
    t.actions.every((a) => typeof a === 'string') &&
    typeof t.confirmed === 'boolean' &&
    typeof t.reason === 'string' &&
    typeof t.sql === 'string' &&
    typeof t.correct === 'boolean' &&
    typeof t.shippedCorrect === 'boolean' &&
    typeof t.steps === 'number' &&
    Number.isFinite(t.steps)
  );
}

/** Read and validate an artifact; an empty or malformed one is a broken instrument. */
export function readApexArtifact(path: string): ApexArtifact {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ApexArtifact;
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.traces)) {
    throw new Error('apex artifact has no traces array');
  }
  if (parsed.traces.length === 0) throw new Error('apex artifact has no traces');
  const bad = parsed.traces.findIndex((t) => !isApexTrace(t));
  if (bad >= 0) throw new Error(`apex artifact trace ${String(bad)} is malformed`);
  return parsed;
}

/** Write a readout artifact to disk, creating parent directories. */
export function writeApexArtifact(path: string, readout: ApexReadout): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(readout, null, 2)}\n`);
}

/** Score one trace into a paired row. */
export function scoreTrace(trace: ApexTrace): ApexReadoutRow {
  const gain: -1 | 0 | 1 =
    trace.correct && !trace.shippedCorrect ? 1 : !trace.correct && trace.shippedCorrect ? -1 : 0;
  return {
    id: trace.id,
    correct: trace.correct,
    shippedCorrect: trace.shippedCorrect,
    confirmed: trace.confirmed,
    reason: trace.reason,
    steps: trace.steps,
    gain,
  };
}

/** Aggregate an artifact into the paired readout. */
export function runApex(artifact: ApexArtifact): ApexReadout {
  const rows = artifact.traces.map(scoreTrace);
  const wins = rows.filter((row) => row.gain === 1).length;
  const losses = rows.filter((row) => row.gain === -1).length;
  const ties = rows.filter((row) => row.gain === 0).length;
  const confirmed = rows.filter((row) => row.confirmed).length;
  const totalSteps = rows.reduce((sum, row) => sum + row.steps, 0);
  return {
    dataset: artifact.dataset,
    traces: rows.length,
    wins,
    losses,
    ties,
    net: wins - losses,
    confirmedPct: (100 * confirmed) / rows.length,
    avgSteps: totalSteps / rows.length,
    rows,
  };
}

/** Instrument problems that make a readout unsafe to publish. */
export function apexProblems(readout: ApexReadout): string[] {
  const problems: string[] = [];
  if (readout.traces === 0) problems.push('no-traces');
  if (readout.net !== 0) problems.push('nonzero-net');
  return problems;
}

/** Render the readout as lines of text. */
export function apexTable(readout: ApexReadout): string[] {
  const lines = [
    `APEX exploration · ${readout.dataset}`,
    `traces: ${String(readout.traces)}  wins: ${String(readout.wins)}  losses: ${String(readout.losses)}  ties: ${String(readout.ties)}`,
    `paired net: ${readout.net >= 0 ? '+' : ''}${String(readout.net)} (APEX minus shipped)`,
    `confirmed: ${readout.confirmedPct.toFixed(1)}%  avg steps: ${readout.avgSteps.toFixed(2)}`,
    '',
  ];
  for (const row of readout.rows) {
    const verdict = row.gain === 1 ? 'win' : row.gain === -1 ? 'loss' : 'tie';
    lines.push(
      `${row.id}\t${verdict}\tconfirmed=${row.confirmed ? 'yes' : 'no'}\t${row.reason}\tsteps=${String(row.steps)}`,
    );
  }
  return lines;
}

/** CLI entry point. Returns an exit code rather than calling process.exit. */
export function main(argv: readonly string[], log: (line: string) => void): number {
  const inIndex = argv.indexOf('--in');
  const outIndex = argv.indexOf('--out');
  const inPath = inIndex >= 0 ? argv[inIndex + 1] : undefined;
  const outPath = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  try {
    if (inPath === undefined) throw new Error('--in <artifact.json> is required');
    const readout = runApex(readApexArtifact(inPath));
    for (const line of apexTable(readout)) log(line);
    if (outPath !== undefined) writeApexArtifact(outPath, readout);
    return 0;
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** True when this module is the process entry point, exported so it can be asserted. */
export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  return argv1 !== undefined && pathToFileURL(argv1).href === moduleUrl;
}

if (isEntry(process.argv[1], import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), (line) => console.log(line));
}
