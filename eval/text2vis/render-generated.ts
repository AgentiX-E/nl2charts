/**
 * Render the generation arm's programs into the same artifact the rule renderer writes (round 251).
 *
 * The judge is deliberately not changed. Its denominator comes from a `RenderReport`, its job space
 * from `chartJobs(rows)`, and it reads only `String(index)`-named PNGs — never the source that drew
 * them. So if this arm writes a report that is *isomorphic* to the rule renderer's, the judge grades
 * generated figures with the same grader, on the same rows, at zero cost to its own code. This file is
 * that isomorphism: generated code in, a standard `RenderReport` out.
 *
 * A row whose generation was refused (`skip`) becomes a job that fails to draw, not a dropped row and
 * not a `refusal`. That distinction is deliberate: the judge's `renderScope` aligns an arm by
 * `rendered + failed` (see judge.ts:1601), never by refusals, so a skip booked as a refusal would make
 * every generated artifact ungradable. A failing job carries the reason in its error, so the reader
 * still sees why the row drew nothing. The identity `scored = rendered + failed + refused + declined`
 * stays intact, and the judge's partial scope pairs on `rendered + failed` as it does for the advisor.
 */
import type { ProfileInput } from './profile.js';
import {
  summarize,
  type ChartJob,
  type ChartJobs,
  type ChartRefusal,
  type ChartVerdict,
  type RenderReport,
} from './render.js';
import type { GenerationVerdict } from './generate.js';

/** One generation verdict joined to its row id, as recorded in the generation artifact. */
export interface GeneratedRowInput {
  readonly id: string;
  readonly verdict: GenerationVerdict;
}

/**
 * Convert generation verdicts into the job/refusal list the worker and the report expect.
 *
 * The id is the row's position in the scored corpus — the same `String(index)` `render.ts` uses — so
 * the judge rebuilds an identical job space. A verdict for an id outside that space, or two verdicts
 * for one row, is refused: a population the judge cannot account for is worse than a smaller arm.
 */
export function generatedChartJobs(
  rows: readonly ProfileInput[],
  verdicts: readonly GeneratedRowInput[],
): ChartJobs {
  const known = new Set(rows.map((_, index) => String(index)));
  const byId = new Map<string, GenerationVerdict>();
  for (const verdict of verdicts) {
    if (!known.has(verdict.id)) {
      throw new Error(`render generated: row ${verdict.id} is outside the ${String(rows.length)}-row corpus`);
    }
    if (byId.has(verdict.id)) {
      throw new Error(`render generated: two verdicts for row ${verdict.id}`);
    }
    byId.set(verdict.id, verdict.verdict);
  }
  const jobs: ChartJob[] = [];
  const refusals: ChartRefusal[] = [];
  rows.forEach((_row, index) => {
    const id = String(index);
    const verdict = byId.get(id) ?? { kind: 'skip' as const, reason: 'no generation verdict for this row' };
    if (verdict.kind === 'code') {
      // The mark is a label for the report only; the judge grades against `row.label`, never this
      // field, and a generated program chooses its own shapes. `bar` is the neutral, drawable name.
      jobs.push({ id, mark: 'bar', code: verdict.code });
      return;
    }
    // A skip becomes a job that raises, so the worker books it as a *failure* with the reason in its
    // error. Booking it as a refusal instead would break the judge's `rendered + failed` alignment.
    // The reason is JSON-escaped so a model-supplied message cannot break out of the string literal.
    const reason = JSON.stringify(`generation:skip: ${verdict.reason}`);
    jobs.push({ id, mark: 'bar', code: `raise RuntimeError(${reason})` });
  });
  return { jobs, refusals };
}

/**
 * Fold the worker's verdicts into a standard report, refusing one that does not add up.
 *
 * Both halves of `ChartJobs` are taken from `generatedChartJobs` so the refusals a generation skip
 * created are counted — dropping them would leave `rendered + failed` short of `scored`, and the
 * report's own identity would refuse to publish it.
 */
export function renderGeneratedReport(
  scored: number,
  charts: ChartJobs,
  verdicts: readonly ChartVerdict[],
): RenderReport {
  return summarize(scored, charts, verdicts);
}

import { applyExitCode, isEntry } from './dataset.js';
import { renderJobs, type RenderOptions } from './render.js';
import type { GenerationReport } from './generate.js';

export interface RenderGeneratedArgs {
  readonly generation: string;
  readonly artifact: string;
  readonly outDir: string;
}

export function parseRenderGeneratedArgs(argv: readonly string[]): RenderGeneratedArgs {
  let generation: string | undefined;
  let artifact: string | undefined;
  let outDir = 'eval/.cache/text2vis/png-generated';
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (flag === '--generation' || flag === '--artifact' || flag === '--out') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a path`);
      if (flag === '--generation') generation = value;
      else if (flag === '--artifact') artifact = value;
      else outDir = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument ${flag}: generation render takes --generation <path> --artifact <path> [--out <dir>]`);
  }
  if (generation === undefined || artifact === undefined) {
    throw new Error('generation render needs --generation <path> and --artifact <path>');
  }
  return { generation, artifact, outDir };
}

export interface RenderGeneratedEntryOptions {
  readonly argv?: readonly string[];
  readonly read?: (path: string) => Promise<string>;
  readonly render?: (jobs: readonly ChartJob[], options: RenderOptions) => Promise<readonly ChartVerdict[]>;
  readonly write?: (path: string, text: string) => Promise<void>;
  readonly mkdir?: (path: string) => Promise<void>;
  readonly scored?: number;
}

/**
 * Render a generation artifact into a standard render report and the PNGs the judge reads.
 *
 * The seams are injected so the whole command runs against an in-memory worker in CI. On the runner
 * the defaults read a real artifact, run `render_worker.py`, and write a real report — no mock.
 */
export async function entryRenderGenerated(
  argv1: string | undefined,
  moduleUrl: string,
  log: (line: string) => void,
  options: RenderGeneratedEntryOptions = {},
): Promise<number | undefined> {
  if (argv1 === undefined || !isEntry(argv1, moduleUrl)) return undefined;
  try {
    const args = parseRenderGeneratedArgs(options.argv ?? []);
    const readFile = options.read ?? (async (path: string) => (await import('node:fs/promises')).readFile(path, 'utf8'));
    const writeFile = options.write ?? (async (path: string, text: string) => {
      await (await import('node:fs/promises')).writeFile(path, text, 'utf8');
    });
    const mkdir = options.mkdir ?? (async (path: string) => {
      await (await import('node:fs/promises')).mkdir(path, { recursive: true });
    });
    const generation = JSON.parse(await readFile(args.generation)) as GenerationReport;
    const inputs = generation.rows.map((row) => ({ prompt: row.question, label: row.label, tableData: '' }));
    const verdictInputs = generation.rows.map((row) => ({ id: row.id, verdict: row.verdict }));
    const charts = generatedChartJobs(inputs, verdictInputs);
    const render = options.render ?? renderJobs;
    await mkdir(args.outDir);
    const verdicts = await render(charts.jobs, { outDir: args.outDir });
    const scored = options.scored ?? inputs.length;
    const report = renderGeneratedReport(scored, charts, verdicts);
    const { dirname } = await import('node:path');
    await mkdir(dirname(args.artifact));
    await writeFile(args.artifact, `${JSON.stringify(report, null, 2)}\n`);
    // A failed figure here is data, not a crash: `generateArm` books a refused or truncated row as a
    // failing job on purpose, and the report is still complete and gradable. Exit 0 whenever the
    // report was written; only a failure to produce the report (the catch) is non-zero. This is the
    // same rule `render_worker.py` applies to a Python exception, and it never needs a `|| true`.
    log(`text2vis render-generated: ${String(report.rendered)}/${String(report.scored)} rendered, ${String(report.failed)} failed, ${String(report.refused)} refused → ${args.artifact}`);
    return 0;
  } catch (error) {
    log(`text2vis render-generated: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

void entryRenderGenerated(process.argv[1], import.meta.url, (line) => process.stdout.write(`${line}\n`), {
  argv: process.argv.slice(2),
}).then((code) => {
  applyExitCode(code, process);
});
