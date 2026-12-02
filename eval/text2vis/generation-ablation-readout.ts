/**
 * Price the three paid ablation variants against the committed full arm (round 256).
 *
 * Round 255 priced `guard` offline (zero refusals) and reported prompt-mechanism reach (93/100),
 * but the correctness deltas were honestly `requires dispatch`. Round 256 wired the variants into
 * the runner; this module reads their judge artifacts and answers the ablation's only question:
 * which mechanisms are *necessary* (removing one costs at least the instrument's MDE on a paired,
 * same-coordinate correctness test) and which are droppable.
 *
 * The statistic is full-minus-variant on the ids both arms graded (conditioned), with McNemar on the
 * good-chart binary. A mechanism is necessary only when the drop is significant AND reaches the MDE;
 * a significant but sub-MDE drop is a resolution-level tie, recorded as droppable rather than
 * promoted to a claim the instrument cannot support. The minimum mechanism set is the necessary ones.
 *
 * This module is pure — it reads no file and calls no model. The CLI reads committed artifacts and
 * recomputes every number, so a reviewer can reproduce the verdict without a key.
 */
import { paired, mcnemar, buildWindowRows, type RowMap } from './generation-readout.js';

export interface MechanismDelta {
  readonly mechanism: 'goal' | 'data' | 'scaffold';
  readonly n: number;
  readonly meanDiff: number;
  readonly sd: number;
  readonly t: number;
  readonly mcnemar: { readonly firstOnly: number; readonly secondOnly: number; readonly p: number };
}

/** The three prompt-layer mechanisms, in declaration order (guard is runtime, priced offline). */
export const PRICED_MECHANISMS = ['goal', 'data', 'scaffold'] as const;

/**
 * Full minus one variant, paired on the ids both graded. `full` is the committed main arm's row map;
 * `variant` is the dispatched ablated arm's row map. A missing overlap is refused: a delta over zero
 * shared rows is not a measurement.
 */
export function ablationDelta(
  mechanism: MechanismDelta['mechanism'],
  full: RowMap,
  variant: RowMap,
): MechanismDelta {
  const p = paired(full, variant);
  if (p.n === 0) throw new Error(`ablation readout: ${mechanism} shares no graded row with the full arm`);
  return {
    mechanism,
    n: p.n,
    meanDiff: p.meanDiff,
    sd: p.sd,
    t: p.t,
    mcnemar: mcnemar(full, variant),
  };
}

/**
 * Full-window variant: a row that never drew counts as zero correctness. This is the product-facing
 * denominator — a figure that never rendered satisfies no user. If a mechanism's conditioned delta
 * is driven only by which rows drew, this read catches it.
 */
export function ablationDeltaFullWindow(
  mechanism: MechanismDelta['mechanism'],
  full: RowMap,
  variant: RowMap,
  scored: number,
): MechanismDelta {
  return ablationDelta(mechanism, buildWindowRows(full, scored), buildWindowRows(variant, scored));
}

export type MechanismClass = 'necessary' | 'droppable';

/**
 * A mechanism is necessary only when removing it is statistically significant AND the drop reaches
 * the MDE. Significance with a sub-MDE effect is a resolution-level tie — a large n cannot promote a
 * difference too small to matter on a 0–10 ruler into a claim.
 */
export function classifyMechanism(
  delta: MechanismDelta,
  config: { readonly alpha: number; readonly mde: number },
): MechanismClass {
  const significant = delta.mcnemar.p < config.alpha;
  const largeEnough = delta.meanDiff >= config.mde;
  return significant && largeEnough ? 'necessary' : 'droppable';
}

/** The minimum mechanism set: exactly the necessary ones, in declaration order. */
export function minimumMechanismSet(
  deltas: readonly MechanismDelta[],
  config: { readonly alpha: number; readonly mde: number },
): readonly MechanismDelta['mechanism'][] {
  return PRICED_MECHANISMS.filter((mechanism) => {
    const delta = deltas.find((d) => d.mechanism === mechanism);
    return delta !== undefined && classifyMechanism(delta, config) === 'necessary';
  });
}

/** A human-readable table that names each verdict and the resulting minimum set, on both denominators. */
export function formatAblationReadout(
  deltas: readonly MechanismDelta[],
  config: { readonly alpha: number; readonly mde: number },
  fullWindow: readonly MechanismDelta[] = [],
): string {
  const lines = [
    `Ablation readout — full minus variant, paired on shared ids (alpha=${config.alpha.toFixed(2)}, MDE=${config.mde.toFixed(1)})`,
  ];
  for (const mechanism of PRICED_MECHANISMS) {
    const delta = deltas.find((d) => d.mechanism === mechanism);
    if (delta === undefined) {
      lines.push(`  ${mechanism.padEnd(9)} not dispatched`);
      continue;
    }
    const verdict = classifyMechanism(delta, config);
    lines.push(
      `  ${mechanism.padEnd(9)} Δ=${delta.meanDiff.toFixed(2).padStart(6)} n=${String(delta.n).padStart(3)} ` +
        `t=${delta.t.toFixed(2).padStart(6)} McNemar ${String(delta.mcnemar.firstOnly)}:${String(delta.mcnemar.secondOnly)} ` +
        `p=${delta.mcnemar.p.toFixed(4)} -> ${verdict}`,
    );
  }
  if (fullWindow.length > 0) {
    lines.push('  full-window (failed rows = 0):');
    for (const delta of fullWindow) {
      lines.push(
        `    ${delta.mechanism.padEnd(9)} Δ=${delta.meanDiff.toFixed(2).padStart(6)} n=${String(delta.n).padStart(3)} ` +
          `t=${delta.t.toFixed(2).padStart(6)} McNemar ${String(delta.mcnemar.firstOnly)}:${String(delta.mcnemar.secondOnly)} ` +
          `p=${delta.mcnemar.p.toFixed(4)} -> ${classifyMechanism(delta, config)}`,
      );
    }
  }
  const minimum = minimumMechanismSet(deltas, config);
  lines.push(`  minimum mechanism set: ${minimum.length === 0 ? '(none necessary)' : minimum.join(', ')}`);
  return lines.join('\n');
}

import { judgeRows } from './generation-readout.js';

/** The committed full arm's graded rows, keyed by id. */
export function fullArmRows(committedPair: {
  readonly arms?: { readonly generation?: { readonly rows?: unknown } };
}): RowMap {
  const rows = committedPair.arms?.generation?.rows;
  if (rows === undefined || typeof rows !== 'object' || rows === null) {
    throw new Error('ablation readout: committed pair has no generation arm rows');
  }
  return rows as RowMap;
}

/**
 * Compute all three deltas from the committed full arm and the dispatched variant judge artifacts.
 * Each variant artifact is a judge report whose `verdicts` are read with the same `judgeRows` the
 * main readout uses, so a non-numeric verdict is refused rather than coerced. Variants that were not
 * dispatched are simply absent from `variants`, and the table reports them as such.
 */
export function computeAblationReadout(
  full: RowMap,
  variants: Readonly<Partial<Record<MechanismDelta['mechanism'], {
    readonly verdicts?: readonly { readonly id?: unknown; readonly chart_correctness?: unknown; readonly readability?: unknown }[];
  }>>>,
  config = { alpha: 0.05, mde: 2.0 },
  scored?: number,
): {
  readonly deltas: readonly MechanismDelta[];
  readonly fullWindow: readonly MechanismDelta[];
  readonly minimum: readonly MechanismDelta['mechanism'][];
  readonly config: { readonly alpha: number; readonly mde: number };
} {
  const deltas: MechanismDelta[] = [];
  const fullWindow: MechanismDelta[] = [];
  for (const mechanism of PRICED_MECHANISMS) {
    const artifact = variants[mechanism];
    if (artifact === undefined) continue;
    const rows = judgeRows(artifact.verdicts ?? []);
    deltas.push(ablationDelta(mechanism, full, rows));
    if (scored !== undefined) fullWindow.push(ablationDeltaFullWindow(mechanism, full, rows, scored));
  }
  return { deltas, fullWindow, minimum: minimumMechanismSet(deltas, config), config };
}

import { applyExitCode, isEntry } from './dataset.js';

/** Args for the ablation readout command. Every variant flag is optional; missing ones are reported. */
export interface AblationReadoutArgs {
  readonly full: string;
  readonly variants: Readonly<Partial<Record<MechanismDelta['mechanism'], string>>>;
  readonly artifact?: string;
  readonly scored?: number;
}

export function parseAblationReadoutArgs(argv: readonly string[]): AblationReadoutArgs {
  let full: string | undefined;
  const variants: Partial<Record<MechanismDelta['mechanism'], string>> = {};
  let artifact: string | undefined;
  let scored: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (flag === '--full' || flag === '--artifact' || flag === '--goal' || flag === '--data' || flag === '--scaffold' || flag === '--scored') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--full') full = value;
      else if (flag === '--artifact') artifact = value;
      else if (flag === '--scored') {
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0) throw new Error(`--scored needs a positive integer, got ${value}`);
        scored = n;
      } else variants[flag.slice(2) as MechanismDelta['mechanism']] = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument ${flag}`);
  }
  if (full === undefined) throw new Error('ablation readout needs --full <pair.json>');
  return { full, variants, ...(artifact === undefined ? {} : { artifact }), ...(scored === undefined ? {} : { scored }) };
}

/**
 * The CLI: read the committed full arm and each dispatched judge artifact, recompute the deltas and
 * the minimum mechanism set, and (optionally) persist a self-describing artifact. All I/O is injected
 * so a test can supply real artifact bytes; no key and no model is involved.
 */
export async function entryAblationReadout(
  argv1: string | undefined,
  moduleUrl: string,
  log: (line: string) => void,
  options: {
    readonly argv?: readonly string[];
    readonly read?: (path: string) => Promise<string>;
    readonly write?: (path: string, content: string) => Promise<void>;
  } = {},
): Promise<number | undefined> {
  if (argv1 === undefined || !isEntry(argv1, moduleUrl)) return undefined;
  try {
    // Parsing lives inside the try: a malformed command line is a reported code 1, not an uncaught
    // throw that takes the CLI down before it can print the rule it violated.
    const args = parseAblationReadoutArgs(options.argv ?? []);
    const read = options.read ?? (async (path: string) => (await import('node:fs/promises')).readFile(path, 'utf8'));
    const full = fullArmRows(JSON.parse(await read(args.full)) as { arms?: { generation?: { rows?: unknown } } });
    const variants: Partial<Record<MechanismDelta['mechanism'], { verdicts?: unknown }>> = {};
    for (const mechanism of PRICED_MECHANISMS) {
      const path = args.variants[mechanism];
      if (path === undefined) continue;
      variants[mechanism] = JSON.parse(await read(path)) as { verdicts?: unknown };
    }
    // Cast through the published shape: judgeRows re-validates every verdict below.
    const result = computeAblationReadout(
      full,
      variants as Parameters<typeof computeAblationReadout>[1],
      { alpha: 0.05, mde: 2.0 },
      args.scored,
    );
    log(formatAblationReadout(result.deltas, result.config, result.fullWindow));
    if (args.artifact !== undefined) {
      const payload = {
        kind: 'text2vis-ablation-readout',
        instrument: { full: args.full, variants: args.variants, scored: args.scored ?? null },
        config: result.config,
        deltas: result.deltas,
        fullWindow: result.fullWindow,
        minimum: result.minimum,
      };
      if (options.write === undefined) {
        const { mkdir, writeFile, rename } = await import('node:fs/promises');
        const { dirname } = await import('node:path');
        await mkdir(dirname(args.artifact), { recursive: true });
        await writeFile(`${args.artifact}.part`, `${JSON.stringify(payload, null, 2)}\n`);
        await rename(`${args.artifact}.part`, args.artifact);
      } else {
        await options.write(args.artifact, JSON.stringify(payload, null, 2));
      }
    }
    return 0;
  } catch (error) {
    log(`ablation readout: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

void entryAblationReadout(process.argv[1], import.meta.url, (line) => process.stdout.write(`${line}\n`), {
  argv: process.argv.slice(2),
}).then((code) => {
  applyExitCode(code, process);
});

