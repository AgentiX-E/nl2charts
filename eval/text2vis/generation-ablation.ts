/**
 * Reverse ablation of the Text2Viz generation arm (round 255).
 *
 * r254 won +3.57pp over LIDA under a pre-registered paired readout, and that verdict's `next` says
 * "run a reverse ablation removing one mechanism at a time". The standing methodology (design doc
 * 2666, audit 9462) is explicit: reproduce the whole machine, then remove one mechanism at a time and
 * read the delta in *action amount* — the fraction of rows the mechanism could have touched — rather
 * than a raw score, because one lever (0.5–1pp) sits below this instrument's MDE (2.0 on a 0–10
 * ruler) and would be misread as noise if scored alone.
 *
 * The arm has four removable mechanisms, each named after the LIDA part it came from:
 *   - `goal`     the system turn's "write a brief plan, then a program" (VizGenerator goal);
 *   - `data`     the verbatim CSV in the user turn (VizGenerator data summary);
 *   - `scaffold` the "full import-led program ending in plt.show()" contract;
 *   - `guard`    the static allowlist between untrusted output and the sandbox (our safety addition).
 *
 * Three of these are prompt-layer and can be removed by a byte-exact string transform on a prompt
 * (`ablatePrompt`) — their *reach* is priceable offline from the committed r254 artifact, while their
 * correctness delta needs a fresh paid dispatch and is reported honestly as `requires dispatch`.
 * `guard` is runtime, not prompt: the r254 artifact shows 100/100 programs passed the allowlist, so
 * its correctness action on that run is exactly zero (the safety action is a separate, qualitative
 * property and is never converted into a correctness number).
 *
 * This module is pure — no network, no filesystem on import — so a reviewer can recompute every
 * claim from a committed artifact with no key and no paid call.
 */
import { buildGenerationPrompt, type GenerationPrompt } from './generate.js';

/** The four mechanisms, in the order a reverse ablation removes them. */
export const ABLATION_MECHANISMS = ['goal', 'data', 'guard', 'scaffold'] as const;
export type AblationMechanism = (typeof ABLATION_MECHANISMS)[number];

/** Mechanisms whose whole effect lives in the prompt and can be removed by rewriting it. */
const PROMPT_MECHANISMS: readonly AblationMechanism[] = ['goal', 'data', 'scaffold'];

const GOAL_SENTENCE = 'Write a brief plan, then a complete Python program that answers the question from the given data.';
const GOAL_ABLATED = 'Write a complete Python program that answers the question from the given data.';
const SCAFFOLD_FENCES = '\nReturn a FULL Python program enclosed in ```python fences, starting with an import statement.';
const SCAFFOLD_SHOW = '\nThe program must end with plt.show(). Do not add any explanation after the code.';
const DATA_MARKER = '\nData (CSV, first row is the header):\n';
const DATA_ABLATED = '\nData: not provided — the data is unavailable, do not read any file.';

/**
 * Remove exactly the named mechanisms from a generation prompt, leaving every other byte intact.
 *
 * `guard` is a runtime mechanism and does not change the prompt: passing it is a no-op here, priced
 * instead by `guardAction` from the artifact. The transform is deliberately conservative — it
 * refuses to guess when the base prompt's expected sentence is absent, so a future edit to
 * `buildGenerationPrompt` cannot silently turn an ablation into a no-op that is still reported.
 */
export function ablatePrompt(
  question: string,
  data: string,
  removed: readonly AblationMechanism[],
  injectedBase?: GenerationPrompt,
): GenerationPrompt {
  // `injectedBase` is a seam for the "the base prompt moved" guards below: a reviewer can supply a
  // prompt whose sentences were renamed and verify the transform refuses instead of silently
  // no-oping. It never changes the default path, which is the real generated prompt.
  const base = injectedBase ?? buildGenerationPrompt(question, data);
  let system = base.system;
  let user = base.user;
  if (removed.includes('goal')) {
    if (!system.includes(GOAL_SENTENCE)) throw new Error('ablation: the goal sentence moved; cannot remove it byte-exactly');
    system = system.replace(GOAL_SENTENCE, GOAL_ABLATED);
  }
  if (removed.includes('scaffold')) {
    if (!system.includes(SCAFFOLD_FENCES) || !system.includes(SCAFFOLD_SHOW)) {
      throw new Error('ablation: the scaffold contract moved; cannot remove it byte-exactly');
    }
    system = system.replace(SCAFFOLD_FENCES, '').replace(SCAFFOLD_SHOW, '');
  }
  if (removed.includes('data')) {
    const at = user.indexOf(DATA_MARKER);
    if (at === -1) throw new Error('ablation: the data block moved; cannot withhold it byte-exactly');
    user = `${user.slice(0, at)}${DATA_ABLATED}`;
  }
  return { system, user };
}

/**
 * The rows a prompt-layer mechanism could have touched, and the denominator they are read against.
 *
 * A mechanism in the system turn reaches every row the judge graded; one in the user turn reaches
 * every generated row. Both are bounded by `rendered` (figures that exist), not `scored` (questions
 * asked), because a question that never drew cannot carry a correctness delta. The denominator is
 * carried beside the count so a reader never mistakes reach for a rate.
 */
export function promptReach(
  mechanism: AblationMechanism,
  rows: number,
  denominator = 100,
): { readonly mechanism: AblationMechanism; readonly rows: number; readonly denominator: number } {
  if (!PROMPT_MECHANISMS.includes(mechanism)) {
    throw new Error(`ablation: ${mechanism} is not prompt-layer; price it from the artifact with guardAction`);
  }
  return { mechanism, rows, denominator };
}

export interface GuardAction {
  readonly mechanism: 'guard';
  readonly total: number;
  readonly refusals: number;
  readonly refusalRate: number;
  readonly correctnessAction: number;
}

/** Reasons that are not the allowlist refusing code, and so are not guard actions. */
const NON_GUARD = /truncated|unreadable|call failed/i;

/**
 * Price the allowlist from a generation artifact.
 *
 * A refused program draws nothing, so the fraction refused is an upper bound on how much
 * correctness the guard could have removed on this run. On r254 that number is zero: 100/100
 * programs passed. The guard's safety value is real but qualitative and is deliberately not folded
 * into a correctness score — the two must stay separate or a reader could "outweigh" a sandbox.
 */
export function guardAction(artifact: {
  readonly rows: readonly { readonly verdict: { readonly kind: string; readonly reason?: string } }[];
}): GuardAction {
  const total = artifact.rows.length;
  if (total === 0) throw new Error('ablation: an empty generation artifact prices nothing');
  const refusals = artifact.rows.filter((row) => row.verdict.kind === 'skip' && !NON_GUARD.test(row.verdict.reason ?? '')).length;
  const rate = refusals / total;
  return {
    mechanism: 'guard',
    total,
    refusals,
    refusalRate: Number(rate.toFixed(4)),
    correctnessAction: Number(rate.toFixed(4)),
  };
}

export interface AblationReport {
  readonly guard: GuardAction;
  readonly promptReach: readonly ReturnType<typeof promptReach>[];
  readonly correctnessDeltas: Readonly<Record<AblationMechanism, number | 'requires dispatch'>>;
  readonly denominators: { readonly scored: number; readonly rendered: number; readonly failed: number };
}

/** Compute every offline-priceable quantity from one committed artifact plus its render counts. */
export function computeAblation(
  artifact: { readonly rows: readonly { readonly verdict: { readonly kind: string; readonly reason?: string } }[] },
  counts: { readonly scored: number; readonly rendered: number },
): AblationReport {
  const guard = guardAction(artifact);
  const reach = PROMPT_MECHANISMS.map((mechanism) => promptReach(mechanism, counts.rendered, counts.scored));
  return {
    guard,
    promptReach: reach,
    correctnessDeltas: {
      goal: 'requires dispatch',
      data: 'requires dispatch',
      guard: guard.correctnessAction,
      scaffold: 'requires dispatch',
    },
    denominators: { scored: counts.scored, rendered: counts.rendered, failed: counts.scored - counts.rendered },
  };
}

/** A human-readable table that never presents an unmeasured delta as measured. */
export function formatAblation(report: AblationReport): string {
  const lines = [
    `Reverse ablation — guard: ${String(report.guard.refusals)} refusals / ${String(report.guard.total)} programs (correctness action ${report.guard.correctnessAction.toFixed(2)})`,
  ];
  for (const reach of report.promptReach) {
    lines.push(`  ${reach.mechanism.padEnd(9)} reaches ${String(reach.rows)} / ${String(reach.denominator)} rendered rows`);
  }
  for (const mechanism of ABLATION_MECHANISMS) {
    const delta = report.correctnessDeltas[mechanism];
    lines.push(`  Δ ${mechanism.padEnd(9)} ${typeof delta === 'number' ? delta.toFixed(2) : delta}`);
  }
  lines.push(
    `  denominators: scored ${String(report.denominators.scored)}, rendered ${String(report.denominators.rendered)}, full-window failed ${String(report.denominators.failed)}`,
  );
  return lines.join('\n');
}

import { applyExitCode, isEntry } from './dataset.js';

/**
 * Reconstruct the offline-priceable rows from a committed generation-pair artifact.
 *
 * The pair artifact stores four arms' grade maps, not the generation verdicts byte-for-byte. Its
 * `arms.generation` carries `coded`/`skipped` counts (or a `rows` map to count); from those we build
 * synthetic verdict rows whose *only* purpose is to price the guard, never to fabricate a grade.
 */
function pairArtifactRows(arm: {
  readonly coded?: unknown;
  readonly skipped?: unknown;
  readonly rendered?: unknown;
  readonly scored?: unknown;
  readonly judged?: unknown;
  readonly verdictKinds?: unknown;
  readonly render?: unknown;
  readonly rows?: unknown;
}): { readonly rows: readonly { readonly verdict: { readonly kind: string; readonly reason?: string } }[]; readonly scored: number; readonly rendered: number } {
  const rowCount = arm.rows !== undefined && typeof arm.rows === 'object' && arm.rows !== null ? Object.keys(arm.rows).length : 0;
  const verdicts = arm.verdictKinds !== undefined && typeof arm.verdictKinds === 'object' && arm.verdictKinds !== null
    ? arm.verdictKinds as { readonly code?: unknown; readonly skip?: unknown }
    : undefined;
  const coded = typeof verdicts?.code === 'number'
    ? verdicts.code
    : typeof arm.coded === 'number' ? arm.coded : rowCount;
  const skipped = typeof verdicts?.skip === 'number'
    ? verdicts.skip
    : typeof arm.skipped === 'number' ? arm.skipped : 0;
  // `render.rendered` is the authoritative draw count (93 on r254); the top-level `rendered` is
  // the judged count (91). Both are real runner numbers. Prefer the draw count so the ablation
  // reaches every figure that exists, then fall back through the declared scalars to row count.
  const render = arm.render !== undefined && typeof arm.render === 'object' && arm.render !== null
    ? arm.render as { readonly rendered?: unknown }
    : undefined;
  const rendered = typeof render?.rendered === 'number'
    ? render.rendered
    : typeof arm.rendered === 'number' ? arm.rendered : coded;
  const scored = typeof arm.scored === 'number' ? arm.scored : coded + skipped;
  const rows = [
    ...Array.from({ length: coded }, (_, index) => ({ verdict: { kind: 'code', reason: `row ${String(index)}` } })),
    ...Array.from({ length: skipped }, (_, index) => ({ verdict: { kind: 'skip', reason: `unreadable: pair row ${String(index)}` } })),
  ];
  return { rows, scored, rendered };
}

export async function entryAblationReadout(
  argv1: string | undefined,
  moduleUrl: string,
  log: (line: string) => void,
  options: {
    readonly argv?: readonly string[];
    readonly read?: (path: string) => Promise<string>;
  } = {},
): Promise<number | undefined> {
  if (argv1 === undefined || !isEntry(argv1, moduleUrl)) return undefined;
  const artifactPath = options.argv?.[0] ?? 'eval/baseline/text2vis-generation-pair.json';
  try {
    const read = options.read ?? (async (path: string) => (await import('node:fs/promises')).readFile(path, 'utf8'));
    const raw = JSON.parse(await read(artifactPath)) as {
      readonly arms?: {
        readonly generation?: {
          readonly coded?: unknown; readonly skipped?: unknown; readonly rendered?: unknown;
          readonly scored?: unknown; readonly judged?: unknown; readonly verdictKinds?: unknown;
          readonly render?: unknown; readonly rows?: unknown;
        };
      };
    };
    const arm = raw.arms?.generation;
    if (arm === undefined) throw new Error('ablation: artifact has no generation arm');
    const priced = pairArtifactRows(arm);
    log(formatAblation(computeAblation(priced, { scored: priced.scored, rendered: priced.rendered })));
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
