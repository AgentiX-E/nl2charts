/**
 * The pre-registered readout of the generation arm (round 253).
 *
 * Progress report 2.282 fixed the criterion before the number was bought: pair generation against
 * LIDA 4.53 and advisor 4.04 on the same grader/decode/window with McNemar plus a paired t; a
 * significant positive result makes it the main line, an MDE-level result is a resolution-level tie,
 * a significant negative result is a closed lever. Three mutually exclusive branches, read once.
 *
 * Two denominators are reported because they answer different questions. *Conditioned* is the mean
 * over the figures the judge actually graded — the fair same-question pair, since both arms' scores
 * exist only for rows they drew. *Full-window* counts a row that failed to draw as zero correctness
 * — the product-facing view, where a figure that never rendered satisfies no user. A verdict has to
 * hold under both to be called a win; the artifact stores both so the reader can check.
 *
 * This module is pure: it reads nothing and calls no model. The CLI at the bottom reads the
 * committed artifact and prints the table. Every number is recomputed here, never copied from a log.
 */

/** One graded row: chart_correctness and readability on the 0–10 scale, in that order. */
export type Row = readonly [number, number];
export type RowMap = Readonly<Record<string, Row>>;

const mean = (xs: readonly number[]): number => xs.reduce((sum, x) => sum + x, 0) / xs.length;

/**
 * Turn a judge report's verdict list into the row map the pairing functions use.
 *
 * A non-numeric correctness would sort as a near-tie and quietly corrupt a paired difference, so it
 * is refused rather than coerced. The full row is kept because readability is reported alongside.
 */
export function judgeRows(
  verdicts: readonly { readonly id?: unknown; readonly chart_correctness?: unknown; readonly readability?: unknown }[],
): RowMap {
  const out: Record<string, Row> = {};
  for (const verdict of verdicts) {
    if (typeof verdict.id !== 'string' || typeof verdict.chart_correctness !== 'number' || typeof verdict.readability !== 'number') {
      throw new Error(`generation readout: verdict for ${String(verdict.id)} has no numeric correctness and readability`);
    }
    if (out[verdict.id] !== undefined) throw new Error(`generation readout: two verdicts for row ${verdict.id}`);
    out[verdict.id] = [verdict.chart_correctness, verdict.readability];
  }
  return out;
}

/** Paired difference on correctness over exactly the ids both maps hold. */
export function paired(
  first: RowMap,
  second: RowMap,
): { readonly n: number; readonly meanDiff: number; readonly sd: number; readonly t: number } {
  const ids = Object.keys(first).filter((id) => second[id] !== undefined);
  const diffs = ids.map((id) => (first[id] as Row)[0] - (second[id] as Row)[0]);
  const n = diffs.length;
  const m = n === 0 ? 0 : mean(diffs);
  const sd = n > 1 ? Math.sqrt(diffs.reduce((sum, d) => sum + (d - m) ** 2, 0) / (n - 1)) : 0;
  // A constant difference has no variance; t=0 says "no evidence from this statistic", which is
  // honest. Infinity would claim certainty the instrument cannot support.
  const t = sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
  return {
    n,
    meanDiff: Number(m.toFixed(4)),
    sd: Number(sd.toFixed(4)),
    t: Number(t.toFixed(4)),
  };
}

/** Exact two-sided McNemar on the good-chart (>= threshold) binary over shared ids. */
export function mcnemar(
  first: RowMap,
  second: RowMap,
  threshold = 8,
): { readonly firstOnly: number; readonly secondOnly: number; readonly p: number } {
  let firstOnly = 0;
  let secondOnly = 0;
  for (const id of Object.keys(first)) {
    const other = second[id];
    if (other === undefined) continue;
    const a = (first[id] as Row)[0] >= threshold;
    const b = other[0] >= threshold;
    if (a && !b) firstOnly += 1;
    else if (b && !a) secondOnly += 1;
  }
  const n = firstOnly + secondOnly;
  let p = 1;
  if (n > 0) {
    const tail = (k: number): number => {
      let sum = 0;
      for (let i = 0; i <= k; i += 1) sum += binomial(n, i);
      return sum / 2 ** n;
    };
    p = Math.min(1, 2 * tail(Math.min(firstOnly, secondOnly)));
  }
  return { firstOnly, secondOnly, p: Number(p.toFixed(6)) };
}

function binomial(n: number, k: number): number {
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - i + 1)) / i;
  return result;
}

/** Fill a window's ungraded ids with zero correctness, for the product-facing denominator. */
export function buildWindowRows(rows: RowMap, scored: number): RowMap {
  const out: Record<string, Row> = {};
  for (let id = 0; id < scored; id += 1) out[String(id)] = rows[String(id)] ?? [0, 0];
  for (const id of Object.keys(rows)) {
    if (out[id] === undefined) throw new Error(`generation readout: row ${id} is outside the ${String(scored)}-question window`);
  }
  return out;
}

export type Verdict = 'main-line' | 'tie' | 'closed-lever';
export interface Arbitration {
  readonly verdict: Verdict;
  readonly next: string;
}

/**
 * Apply the pre-registered branch. Both gates must clear for a directional claim: McNemar must be
 * significant and the paired effect must reach the MDE. Significance with a sub-MDE effect is a tie
 * — a large n can make a difference detectable that is too small to matter on a 0–10 ruler.
 */
export function arbitrate(
  pair: { readonly n: number; readonly meanDiff: number; readonly sd: number; readonly t: number },
  mc: { readonly firstOnly: number; readonly secondOnly: number; readonly p: number },
  config: { readonly alpha: number; readonly mde: number },
): Arbitration {
  const significant = mc.p < config.alpha;
  const directional = Math.abs(pair.meanDiff) >= config.mde;
  if (!significant || !directional) {
    return { verdict: 'tie', next: 'resolution-level tie; register the form difference, do not move the main line' };
  }
  if (pair.meanDiff > 0) {
    return { verdict: 'main-line', next: 'promote the generation arm to the main line; run a reverse ablation removing one mechanism at a time' };
  }
  return { verdict: 'closed-lever', next: 'record the negative result as a closed lever; do not adopt' };
}

const meanOf = (rows: RowMap): number => Number(mean(Object.values(rows).map((row) => row[0])).toFixed(4));

export interface GenerationPairTable {
  readonly instrument: { readonly model: string };
  readonly conditioned: {
    readonly means: { readonly generation: number; readonly lida: number; readonly advisor: number; readonly rule: number };
    readonly vsLida: ReturnType<typeof paired>;
    readonly vsAdvisor: ReturnType<typeof paired>;
    readonly mcnemarVsLida: ReturnType<typeof mcnemar>;
    readonly arbitration: { readonly vsLida: Arbitration; readonly vsAdvisor: Arbitration };
  };
  readonly fullWindow: {
    readonly means: { readonly generation: number; readonly lida: number };
    readonly vsLida: ReturnType<typeof paired>;
    readonly arbitration: { readonly vsLida: Arbitration };
  };
  readonly cost: { readonly totalYuan: number };
  readonly config: { readonly alpha: number; readonly mde: number };
}

interface PairArtifact {
  readonly instrument: { readonly model: string; readonly decode?: string };
  readonly arms: {
    readonly generation: { readonly rows: RowMap };
    readonly lida: { readonly rows: RowMap };
    readonly advisor: { readonly rows: RowMap };
    readonly rule: { readonly rows: RowMap };
  };
  readonly cost: { readonly totalYuan: number };
}

/** Recompute every statistic in the table from the committed artifact. */
export function computeGenerationPair(artifact: PairArtifact, config = { alpha: 0.05, mde: 2.0 }): GenerationPairTable {
  const arms = artifact.arms;
  const scored = 100;
  const g = arms.generation.rows;
  const conditionedMean = {
    generation: meanOf(g),
    lida: meanOf(arms.lida.rows),
    advisor: meanOf(arms.advisor.rows),
    rule: meanOf(arms.rule.rows),
  };
  const vsLida = paired(g, arms.lida.rows);
  const vsAdvisor = paired(g, arms.advisor.rows);
  const mcLida = mcnemar(g, arms.lida.rows);
  const mcAdvisor = mcnemar(g, arms.advisor.rows);
  const gFull = buildWindowRows(g, scored);
  const lFull = buildWindowRows(arms.lida.rows, scored);
  const fullVsLida = paired(gFull, lFull);
  return {
    instrument: { model: artifact.instrument.model },
    conditioned: {
      means: conditionedMean,
      vsLida,
      vsAdvisor,
      mcnemarVsLida: mcLida,
      arbitration: { vsLida: arbitrate(vsLida, mcLida, config), vsAdvisor: arbitrate(vsAdvisor, mcAdvisor, config) },
    },
    fullWindow: {
      means: { generation: meanOf(gFull), lida: meanOf(lFull) },
      vsLida: fullVsLida,
      arbitration: { vsLida: arbitrate(fullVsLida, mcLida, config) },
    },
    cost: { totalYuan: artifact.cost.totalYuan },
    config,
  };
}

export function formatGenerationPair(table: GenerationPairTable): string {
  const c = table.conditioned;
  const f = table.fullWindow;
  const line = (label: string, p: { readonly n: number; readonly meanDiff: number; readonly t: number }): string =>
    `  ${label.padEnd(18)} n=${String(p.n).padStart(3)}  diff=${p.meanDiff.toFixed(2).padStart(6)}  t=${p.t.toFixed(2).padStart(6)}`;
  return [
    `Generation-arm readout — ${table.instrument.model}, default decode, first 100 (pre-registered r251)`,
    `  conditioned means  : generation ${c.means.generation.toFixed(2)} / LIDA ${c.means.lida.toFixed(2)} / advisor ${c.means.advisor.toFixed(2)} / rule ${c.means.rule.toFixed(2)}`,
    line('gen - LIDA', c.vsLida),
    line('gen - advisor', c.vsAdvisor),
    `  McNemar gen>LIDA   : ${String(c.mcnemarVsLida.firstOnly)} : ${String(c.mcnemarVsLida.secondOnly)} (p=${c.mcnemarVsLida.p.toFixed(6)})`,
    `  full-window means  : generation ${f.means.generation.toFixed(2)} / LIDA ${f.means.lida.toFixed(2)} (failed rows = 0)`,
    line('gen - LIDA (full)', f.vsLida),
    `  verdict            : ${c.arbitration.vsLida.verdict} (LIDA) / ${c.arbitration.vsAdvisor.verdict} (advisor) / ${f.arbitration.vsLida.verdict} (full)`,
    `  next               : ${c.arbitration.vsLida.next}`,
    `  cost               : ¥${table.cost.totalYuan.toFixed(4)} for 100 generated + graded rows`,
  ].join('\n');
}

import { applyExitCode, isEntry } from './dataset.js';

export async function entryGenerationReadout(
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
    const artifact = JSON.parse(await read(artifactPath)) as PairArtifact;
    log(formatGenerationPair(computeGenerationPair(artifact)));
    return 0;
  } catch (error) {
    log(`generation readout: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

void entryGenerationReadout(process.argv[1], import.meta.url, (line) => process.stdout.write(`${line}\n`), {
  argv: process.argv.slice(2),
}).then((code) => {
  applyExitCode(code, process);
});
