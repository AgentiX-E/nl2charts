/**
 * The opt-in judge advisor render mode (Z.66 P1).
 *
 * The judge's 1.72 correctness reading (r238b) described the product's *default* rule-based form,
 * because `render.ts` hardcodes `recommendChart`. The product ships a stronger opt-in form — a
 * cached LLM choice decides the mark — but the judge could not measure it. This instrument lets the
 * judge render that opt-in form with the cached choices and **zero model calls**, on the same rows
 * with the same judge. The default path must stay byte-for-byte identical so historical floors and
 * the nine leaderboards do not move.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  chartJobs,
  chartJobsWithAdvisor,
  choicesAdvisor,
  entryRender,
  parseRenderArgs,
} from '../eval/text2vis/render.js';
import type { ProfileInput } from '../eval/text2vis/profile.js';

const input = (prompt: string, label: string, tableData: string): ProfileInput => ({ prompt, label, tableData });

const bars = input('Top products by revenue', 'Bar Chart', 'product,revenue\nalpha,10\nbeta,20\ngamma,30\ndelta,40');
const matrix = input(
  'Revenue by region and quarter',
  'Heatmap',
  'region,quarter,revenue\nnorth,q1,1\nnorth,q2,2\nsouth,q1,3\nsouth,q2,4\neast,q1,5\neast,q2,6',
);

describe('the opt-in advisor changes the mark only when asked', () => {
  it('is byte-identical to the default when no advisor is passed', () => {
    const rows = [bars, matrix];
    expect(chartJobsWithAdvisor(rows, undefined)).toEqual(chartJobs(rows));
  });

  it('redraws a heatmap row as a bar when the cached choice names an admissible mark', () => {
    // The matrix fixture admits several marks; the cached choice overrides the product's heatmap.
    const advisor = (question: string) => (question === matrix.prompt ? 'bar' : undefined);
    const { jobs, refusals } = chartJobsWithAdvisor([matrix], advisor);
    expect(refusals).toEqual([]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.mark).toBe('bar');
    expect(jobs[0]?.code).toContain('plt.bar(');
  });

  it('falls back to the product mark when the advisor names a null or an unknown mark', () => {
    const nullAdvisor = () => undefined;
    const unknownAdvisor = () => 'not-a-mark';
    const product = chartJobs([bars]);
    expect(chartJobsWithAdvisor([bars], nullAdvisor)).toEqual(product);
    expect(chartJobsWithAdvisor([bars], unknownAdvisor)).toEqual(product);
  });

  it('falls back to the product mark when the chosen mark cannot be drawn on this table', () => {
    // `gauge` throws NL2C_E_NOT_SUPPORTED on the bars fixture; naming it must not turn a drawable
    // chart into a refusal — the product keeps its own answer, exactly as assistedChartIR does.
    const advisor = () => 'gauge';
    const result = chartJobsWithAdvisor([bars], advisor);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]?.mark).toBe('bar');
  });
});

describe('cached choices become a synchronous, drift-guarded advisor', () => {
  it('maps each question to its cached choice', () => {
    const rows = [bars, matrix];
    const advisor = choicesAdvisor(rows, ['heatmap', 'bar']);
    expect(advisor(bars.prompt)).toBe('heatmap');
    expect(advisor(matrix.prompt)).toBe('bar');
  });

  it('maps a null choice to no advice', () => {
    const advisor = choicesAdvisor([bars], [null]);
    expect(advisor(bars.prompt)).toBeUndefined();
  });

  it('refuses a question that is not in the cached population', () => {
    const advisor = choicesAdvisor([bars], ['bar']);
    expect(() => advisor('a question never cached')).toThrow(/not in the cached/);
  });

  it('refuses a choice list whose length does not match the rows', () => {
    expect(() => choicesAdvisor([bars, matrix], ['bar'])).toThrow(/entries but the corpus has/);
  });
});

describe('the CLI opt-in flag', () => {
  it('defaults to no advisor and keeps the existing argument shape', () => {
    expect(parseRenderArgs([])).toEqual({ outDir: 'eval/.cache/text2vis/png', keep: false, json: false });
  });

  it('accepts --advisor <path> and surfaces it parsed', () => {
    expect(parseRenderArgs(['--advisor', 'eval/out/llm-choices.json'])).toMatchObject({
      advisor: 'eval/out/llm-choices.json',
    });
  });

  it('requires a path after --advisor', () => {
    expect(() => parseRenderArgs(['--advisor'])).toThrow(/--advisor needs a path/);
  });
});

describe('the --advisor entry path runs with zero model calls', () => {
  const FIELDS = ['Question', 'Prompt', 'Answer', 'Visualization Code', 'Chart Type', 'Table Data'];
  const corpus = `${FIELDS.join(',')}\nTop products by revenue,You are a data science assistant.,Widget,"plt.bar([1], [2])",Bar Chart,"product,revenue\nalpha,10\nbeta,20\ngamma,30\ndelta,40"\n`;
  const ENTRY = resolve('eval/text2vis/render.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;

  async function serve(): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/csv' });
      response.end(corpus);
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${String(port)}/Text2Vis.csv`, close: () => new Promise<void>((done) => server.close(() => done())) };
  }

  async function okWorker(): Promise<string> {
    const path = join(mkdtempSync(join(tmpdir(), 'nl2charts-adv-')), 'worker.mjs');
    await writeFile(path, `
      import { writeFileSync } from 'node:fs';
      let pending = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split('\\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const job = JSON.parse(line);
          writeFileSync(job.png, 'png');
          process.stdout.write(JSON.stringify({ id: job.id, ok: true, ms: 2, bytes: 3 }) + '\\n');
        }
      });
    `);
    return path;
  }

  it('reads cached choices, renders, and needs no provider', async () => {
    const server = await serve();
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-adv-entry-'));
    try {
      const cachePath = join(root, 'choices.json');
      writeFileSync(cachePath, `${JSON.stringify({ choices: ['bar'] })}\n`);
      const code = await entryRender(ENTRY, MODULE_URL, () => undefined, {
        argv: ['--advisor', cachePath, '--json', '--out', join(root, 'png')],
        load: { url: server.url, cacheDir: join(root, 'cache') },
        python: process.execPath,
        worker: await okWorker(),
      });
      expect(code).toBe(0);
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a cached artifact with no choices array', async () => {
    const server = await serve();
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-adv-bad-'));
    const lines: string[] = [];
    try {
      const cachePath = join(root, 'choices.json');
      writeFileSync(cachePath, `${JSON.stringify({ answers: [] })}\n`);
      const code = await entryRender(ENTRY, MODULE_URL, (line) => lines.push(line), {
        argv: ['--advisor', cachePath, '--out', join(root, 'png')],
        load: { url: server.url, cacheDir: join(root, 'cache') },
        python: process.execPath,
        worker: await okWorker(),
      });
      expect(code).toBe(1);
      expect(lines.join('\n')).toMatch(/no choices array/);
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
