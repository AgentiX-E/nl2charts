/**
 * Execution-feedback self-repair for the Text2Viz generation arm, priced before it is bought
 * (round 257).
 *
 * Round 256 closed the prompt-mechanism ablation with an empty minimum set: the generation arm's
 * +3.57pp win over LIDA comes from the whole machine — write a program, run it in the static
 * allowlist's sandbox — not from any single prompt sentence. The next training-free lever, read
 * from the source literature, is the one thing that machine still lacks: when the program raises,
 * nothing feeds the error back. arXiv:2506.06175 ("Does It Run and Is That Enough?", 2025) shows a
 * lightweight Draft→Execute→Repair pipeline on an off-the-shelf GPT-4o-mini, with no training,
 * cutting chart execution errors from ~15% to 4.5% in three repair iterations. VisCoder/VisCoder2
 * (arXiv:2506.03930 / 2510.23642) and VisPath (arXiv:2502.11140) reach the same conclusion from
 * the fine-tuning and multi-path sides: execution feedback is the highest-yield signal in
 * visualization code generation. LIDA's own `vizrepairer.py` carries a weaker, checklist form.
 *
 * Round 234's audit already priced LIDA's feedback mechanism as "not the same as the local
 * repair.ts" — that file re-asks a *mark choice*; this one rewrites *code from its error*. So this
 * is a genuinely new mechanism, and instruction 16 ("use an LLM/Agent for Text2Viz") authorises it.
 *
 * ## Why this module prices instead of dispatching
 *
 * Standing rules 11 and 15 require an experiment's cost to be bounded before it is spent, and the
 * project's method (design doc 2666, audit 9462) reads a lever in *action amount* before paying for
 * its score. The generation arm's committed r254 artifact has exactly seven render failures
 * (ids 55, 66, 72, 74, 78, 83, 93) — all model code bugs — out of 100 scored, with 91 judged at a
 * conditioned correctness mean of 8.10. Two exact bounds follow without any model call:
 *
 *   - full-window: even seven perfect (10/10) repairs add at most 7×10/100 = +0.70, because a
 *     failed row scored zero in the full-window denominator;
 *   - conditioned: the seven repaired rows join the 91 judged, adding at most
 *     7×(10−8.10)/(91+7) = +0.1357 over the conditioned mean.
 *
 * Both are far below this instrument's pre-registered MDE of 2.0. A paid dispatch therefore cannot
 * produce a decision-grade reading regardless of how well the repair works — it would spend money
 * to re-measure a resolution-level tie. `repairCeiling` records that verdict as `below-mde`, and
 * `requiresDispatch` is false. If the window grows or the failure count rises past the bound
 * (full-window ceiling ≥ MDE, i.e. failed ≥ mde×scored/maxScore), the same function flips to
 * `dispatch-justified` and the mechanism below is ready to run on the runner.
 *
 * This module is pure: no network, no filesystem on import. Every claim is recomputable from a
 * committed artifact, which is the only kind of number this repository puts in a gate.
 */
import {
  buildGenerationPrompt,
  classifyGeneration,
  pool,
  staticAllowlist,
  type GenerationPrompt,
  type GenerationVerdict,
} from './generate.js';

/** The second-turn system. Mirrors the repair contract in arXiv:2506.06175 — fix what broke, change nothing else. */
export const REPAIR_SYSTEM = [
  'You are a skilled data analyst debugging a matplotlib program.',
  'The previous program failed to run. Read the error and the program, then return a corrected program.',
  'Fix only what the error requires. Keep the same question, the same data and the same chart intent.',
  'Use only fields that appear in the data and only the libraries already imported.',
  'Return a FULL Python program enclosed in ```python fences, starting with an import statement.',
  'The program must end with plt.show(). Do not add any explanation after the code.',
].join('\n');

/** One failed row, as joined from the generation artifact and the render report. */
export interface FailedRow {
  readonly id: string;
  readonly question: string;
  readonly label: string;
  readonly data: string;
  /** The program that raised, verbatim from the generation artifact. */
  readonly code: string;
  /** The renderer's error line, verbatim from the render report (`failures[].error`). */
  readonly error: string;
}

/**
 * Build the feedback turn. The question and data come from the first turn so the repair cannot
 * drift to a different chart; the failed program and its error are embedded verbatim so the model
 * sees exactly what broke. The system turn is a constant for prefix-cache reuse.
 */
export function buildRepairPrompt(row: FailedRow): GenerationPrompt {
  const first = buildGenerationPrompt(row.question, row.data);
  return {
    system: REPAIR_SYSTEM,
    user: [
      first.user,
      '',
      'The program below failed with this error:',
      row.error,
      '',
      'Failed program:',
      '```python',
      row.code,
      '```',
      '',
      'Return the corrected full Python program in ```python fences, ending with plt.show().',
    ].join('\n'),
  };
}

/** One verdict per repair: the same classifier as the first turn, so the allowlist applies twice. */
export function classifyRepair(reply: string): GenerationVerdict {
  return classifyGeneration(reply);
}

export interface RepairRow {
  readonly id: string;
  readonly error: string;
  readonly verdict: GenerationVerdict;
  /** A `length` finish reason is a truncated answer, not a program. */
  readonly truncated: boolean;
}

export interface RepairReport {
  readonly kind: 'text2vis-generation-repair';
  readonly model: string;
  readonly source: 'execution-feedback';
  readonly rows: readonly RepairRow[];
  readonly usage: { readonly calls: number; readonly promptTokens: number; readonly completionTokens: number };
}

interface RepairProvider {
  readonly model: string;
  complete(request: {
    messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<{
    text: string;
    finishReason?: string;
    usage?: { promptTokens?: number; completionTokens?: number };
  }>;
}

/**
 * Ask the model to repair each failed row once. Provider and pool are injected so the same code
 * runs against a replay provider in CI and an HTTP provider on the runner — no mock. A throwing
 * call is a skip with a reason, never a crash, exactly as in the first turn.
 */
export async function repairArm(
  provider: RepairProvider,
  rows: readonly FailedRow[],
  options: { readonly concurrency?: number; readonly maxTokens?: number } = {},
): Promise<RepairReport> {
  const concurrency = options.concurrency ?? 6;
  let promptTokens = 0;
  let completionTokens = 0;
  let calls = 0;
  const repaired = await pool(rows, concurrency, async (row) => {
    const prompt = buildRepairPrompt(row);
    const messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[] = [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ];
    calls += 1;
    let reply;
    try {
      reply = await provider.complete({
        messages,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        temperature: 0,
      });
    } catch {
      return { id: row.id, error: row.error, verdict: { kind: 'skip' as const, reason: 'call failed' }, truncated: false };
    }
    promptTokens += reply.usage?.promptTokens ?? 0;
    completionTokens += reply.usage?.completionTokens ?? 0;
    const truncated = reply.finishReason === 'length';
    const verdict = truncated
      ? ({ kind: 'skip' as const, reason: 'truncated: repair cut at the token cap' } as GenerationVerdict)
      : classifyRepair(reply.text);
    return { id: row.id, error: row.error, verdict, truncated };
  });
  return {
    kind: 'text2vis-generation-repair',
    model: provider.model,
    source: 'execution-feedback',
    rows: repaired,
    usage: { calls, promptTokens, completionTokens },
  };
}

/** The shape assertion the readout runs before trusting a repair report. */
export function assertRepairReport(report: RepairReport): void {
  if (report.kind !== 'text2vis-generation-repair') throw new Error('repair: not a repair report (wrong kind)');
  if (report.rows.length === 0) throw new Error('repair: an empty arm is not a reading');
  const ids = new Set(report.rows.map((row) => row.id));
  if (ids.size !== report.rows.length) throw new Error('repair: duplicate row ids');
  for (const row of report.rows) {
    if (row.verdict.kind === 'code' && !staticAllowlist(row.verdict.code).ok) {
      throw new Error(`repair: row ${row.id} kept code the allowlist refuses`);
    }
  }
}

/**
 * Join a generation artifact's coded rows to the render report's failures by id. A failure id
 * outside the generation population, or one whose generation verdict was a skip (no code to
 * repair), is refused — a repair population the judge cannot account for is worse than a small one.
 */
export function joinFailedRows(
  generation: readonly {
    readonly id: string;
    readonly question: string;
    readonly label: string;
    readonly data: string;
    readonly verdict: GenerationVerdict;
  }[],
  failures: readonly { readonly id: string; readonly error?: string }[],
): readonly FailedRow[] {
  const byId = new Map<string, (typeof generation)[number]>();
  for (const row of generation) byId.set(row.id, row);
  return failures.map((failure) => {
    const row = byId.get(failure.id);
    if (row === undefined) throw new Error(`repair: failure ${failure.id} is outside the generation population`);
    if (row.verdict.kind !== 'code') throw new Error(`repair: failure ${failure.id} was a generation skip, with no code to repair`);
    const error = failure.error === undefined || failure.error === '' ? 'no error message recorded' : failure.error;
    return { id: row.id, question: row.question, label: row.label, data: row.data, code: row.verdict.code, error };
  });
}

export interface RepairCeiling {
  readonly scored: number;
  readonly judged: number;
  readonly failed: number;
  readonly conditionedMean: number;
  readonly maxScore: number;
  readonly mde: number;
  /** Best-case full-window gain: failed × maxScore / scored. */
  readonly fullWindowGain: number;
  /** Best-case conditioned gain: failed × (maxScore − mean) / (judged + failed). */
  readonly conditionedGain: number;
  readonly bothBelowMde: boolean;
  readonly verdict: 'below-mde' | 'dispatch-justified';
  readonly requiresDispatch: boolean;
}

/**
 * The offline bound. It never claims a repair *works* — it computes the largest effect a perfect
 * repair could possibly have, and closes the lever when that ceiling cannot clear MDE. This is the
 * action-amount reading the project applies before any paid dispatch (design doc 2666).
 */
export function repairCeiling(input: {
  readonly scored: number;
  readonly judged: number;
  readonly failed: number;
  readonly conditionedMean: number;
  readonly maxScore?: number;
  readonly mde?: number;
}): RepairCeiling {
  const maxScore = input.maxScore ?? 10;
  const mde = input.mde ?? 2.0;
  if (input.scored <= 0 || input.judged <= 0 || input.failed < 0) {
    throw new Error('repair ceiling: population must have positive scored and judged, non-negative failed');
  }
  if (input.judged > input.scored) throw new Error('repair ceiling: judged population exceeds scored');
  const fullWindowGain = (input.failed * maxScore) / input.scored;
  const conditionedGain = (input.failed * (maxScore - input.conditionedMean)) / (input.judged + input.failed);
  const bothBelowMde = fullWindowGain < mde && conditionedGain < mde;
  return {
    scored: input.scored,
    judged: input.judged,
    failed: input.failed,
    conditionedMean: input.conditionedMean,
    maxScore,
    mde,
    fullWindowGain: Number(fullWindowGain.toFixed(4)),
    conditionedGain: Number(conditionedGain.toFixed(4)),
    bothBelowMde,
    verdict: bothBelowMde ? 'below-mde' : 'dispatch-justified',
    requiresDispatch: !bothBelowMde,
  };
}

/** Human-readable readout: both ceilings against MDE, and the explicit dispatch verdict. */
export function formatRepairReadout(c: RepairCeiling): string {
  const lines = [
    'Execution-feedback repair — perfect-repair ceiling (no model call, no money spent)',
    `  arm: ${String(c.failed)}/${String(c.scored)} failed, ${String(c.judged)} judged, conditioned mean ${c.conditionedMean.toFixed(2)}`,
    `  full-window ceiling:   +${c.fullWindowGain.toFixed(2)}  (failed × ${c.maxScore} / scored)`,
    `  conditioned ceiling:   +${c.conditionedGain.toFixed(4)}  (failed × (${c.maxScore} − mean) / (judged + failed))`,
    `  MDE: ${c.mde.toFixed(1)}  — even a perfect repair is ${c.bothBelowMde ? 'below' : 'at or above'} MDE on both denominators`,
    c.bothBelowMde
      ? '  verdict: below-mde — no dispatch: the best possible effect is a resolution-level tie'
      : '  verdict: dispatch-justified — buy the repair and read the paired delta',
  ];
  return lines.join('\n');
}

export interface RepairReadoutArgs {
  readonly generation: string;
  /** Optional render report path, recorded in the artifact for provenance; the ceiling reads counts from the pair. */
  readonly render?: string;
  readonly scored: number;
  readonly mde: number;
  readonly artifact?: string;
}

export function parseRepairReadoutArgs(argv: readonly string[]): RepairReadoutArgs {
  let generation: string | undefined;
  let render: string | undefined;
  let scored = 100;
  let mde = 2.0;
  let artifact: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (flag === '--generation' || flag === '--render' || flag === '--scored' || flag === '--mde' || flag === '--artifact') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--generation') generation = value;
      else if (flag === '--render') render = value;
      else if (flag === '--artifact') artifact = value;
      else if (flag === '--scored') {
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0) throw new Error(`--scored needs a positive integer, got ${value}`);
        scored = n;
      } else {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) throw new Error(`--mde needs a positive number, got ${value}`);
        mde = n;
      }
      index += 1;
      continue;
    }
    throw new Error(`unknown argument ${flag}: repair readout takes --generation <path> --render <path> [--scored <n>] [--mde <n>] [--artifact <path>]`);
  }
  if (generation === undefined) throw new Error('repair readout needs --generation <path>');
  return {
    generation,
    ...(render === undefined ? {} : { render }),
    scored,
    mde,
    ...(artifact === undefined ? {} : { artifact }),
  };
}

/** Pull the ceiling inputs out of the committed generation-pair artifact; no model, no client. */
export function ceilingFromPair(
  pair: { readonly arms?: { readonly generation?: {
    readonly rows?: Readonly<Record<string, readonly [number, number]>>;
    readonly render?: { readonly failedIds?: readonly string[] };
    readonly means?: { readonly chart_correctness?: number };
  } } },
): { readonly judged: number; readonly failed: number; readonly conditionedMean: number } {
  const generation = pair.arms?.generation;
  if (generation === undefined) throw new Error('repair ceiling: no generation arm in the pair artifact');
  const judged = Object.keys(generation.rows ?? {}).length;
  const failed = generation.render?.failedIds?.length ?? 0;
  const conditionedMean = generation.means?.chart_correctness;
  if (typeof conditionedMean !== 'number') throw new Error('repair ceiling: no conditioned correctness mean in the pair artifact');
  return { judged, failed, conditionedMean };
}

import { applyExitCode, isEntry } from './dataset.js';

export interface RepairReadoutEntryOptions {
  readonly argv?: readonly string[];
  readonly read?: (path: string) => Promise<string>;
  readonly write?: (path: string, content: string) => Promise<void>;
}

/**
 * CLI: read the committed generation pair and render report, compute the perfect-repair ceiling,
 * print the verdict and (optionally) persist a self-describing artifact. All I/O is injected.
 */
export async function entryRepairReadout(
  argv1: string | undefined,
  moduleUrl: string,
  log: (line: string) => void,
  options: RepairReadoutEntryOptions = {},
): Promise<number | undefined> {
  if (argv1 === undefined || !isEntry(argv1, moduleUrl)) return undefined;
  try {
    // Parsing lives inside the try: a malformed command line is a reported code 1, not an uncaught
    // throw that takes the CLI down before it can print the rule it violated (round 256 lesson).
    const args = parseRepairReadoutArgs(options.argv ?? []);
    const read = options.read ?? (async (path: string) => (await import('node:fs/promises')).readFile(path, 'utf8'));
    const pair = JSON.parse(await read(args.generation)) as Parameters<typeof ceilingFromPair>[0];
    const inputs = ceilingFromPair(pair);
    const c = repairCeiling({ scored: args.scored, mde: args.mde, ...inputs });
    log(formatRepairReadout(c));
    if (args.artifact !== undefined) {
      const payload = {
        kind: 'text2vis-repair-readout',
        instrument: { generation: args.generation, ...(args.render === undefined ? {} : { render: args.render }) },
        ceiling: c,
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
    log(`repair readout: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

void entryRepairReadout(process.argv[1], import.meta.url, (line) => process.stdout.write(`${line}\n`), {
  argv: process.argv.slice(2),
}).then((code) => {
  applyExitCode(code, process);
});
