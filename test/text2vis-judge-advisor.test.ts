/**
 * The judge must rebuild the charts with the same advisor the renderer used (Z.67 failure fix).
 *
 * Dispatch `46679382633` spent one colour probe and then died at the `renderScope` guard before any
 * grading call: the render artifact had 1436 charts, but the judge rebuilt `chartJobs` with the
 * DEFAULT rule and got 1439 — the advisor had chosen marks whose matplotlib compilation failed on
 * three rows, so those rows became refusals and no PNG was written for them. A judge that rebuilds
 * rule charts for an advisor artifact looks for three PNGs that do not exist; the two id/mark spaces
 * must be built the same way.
 *
 * The fix is symmetric: `--advisor <choices>` on the judge, the same committed choices artifact the
 * renderer used. With it the judge rebuilds charts via `chartJobsWithAdvisor`, so the chart space
 * matches the artifact and `renderScope` accepts a full render. With no flag the original
 * `chartJobs` path is byte-for-byte unchanged, so published floors stay put. This file pins the
 * contract at the argv boundary and at the charts-rebuild decision; the real compile-driven count
 * difference is verified by the dispatch on a real worker, not simulated with a fake one.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseJudgeArgs, renderScope, type JudgeArgs } from '../eval/text2vis/judge.js';
import { chartJobs, chartJobsWithAdvisor, choicesAdvisor } from '../eval/text2vis/render.js';
import type { ProfileInput } from '../eval/text2vis/profile.js';

const CHOICES = 'eval/baseline/text2vis-advisor-choices.json';
const input = (prompt: string, label: string, tableData: string): ProfileInput => ({ prompt, label, tableData });

type ArgsWithAdvisor = JudgeArgs & { advisor?: string };

describe('the judge accepts the matching advisor choices', () => {
  it('parses --advisor <path> into the args', () => {
    expect((parseJudgeArgs(['--advisor', CHOICES]) as ArgsWithAdvisor).advisor).toBe(CHOICES);
  });

  it('leaves the default args without an advisor key', () => {
    expect((parseJudgeArgs([]) as ArgsWithAdvisor).advisor).toBeUndefined();
  });

  it('requires a path after --advisor', () => {
    expect(() => parseJudgeArgs(['--advisor'])).toThrow(/--advisor needs/);
  });
});

describe('chartsForScope rebuilds the same space the renderer wrote', () => {
  const rows: readonly ProfileInput[] = [
    input('Top products by revenue', 'Bar Chart', 'product,revenue\nalpha,10\nbeta,20\ngamma,30\ndelta,40'),
    input('Monthly signups', 'Line Chart', 'month,signups\njan,1\nfeb,2\nmar,3\napr,4'),
  ];

  it('with no advisor it is exactly the rule chartJobs (the published-floor path)', () => {
    const rebuilt = chartJobsWithAdvisor(rows, undefined);
    expect(rebuilt).toEqual(chartJobs(rows));
    expect(renderScope({ rendered: rebuilt.jobs.length, failed: 0, jobsLength: rebuilt.jobs.length, limit: undefined })).toEqual({
      rows: rebuilt.jobs.length,
      partial: false,
    });
  });

  it('with an advisor it rebuilds through chartJobsWithAdvisor, not chartJobs', () => {
    const advisor = choicesAdvisor(rows, ['funnel', 'line']);
    const rebuilt = chartJobsWithAdvisor(rows, advisor);
    // The chosen marks are carried into the rebuild, so a reader of an advisor artifact sees the
    // same mark per id the renderer used — the precondition for grading the PNG at that id.
    expect(rebuilt.jobs.map((job) => job.mark)).toEqual(['funnel', 'line']);
    expect(rebuilt.jobs.map((job) => job.mark)).not.toEqual(chartJobs(rows).jobs.map((job) => job.mark));
    expect(renderScope({ rendered: rebuilt.jobs.length, failed: 0, jobsLength: rebuilt.jobs.length, limit: undefined })).toEqual({
      rows: rebuilt.jobs.length,
      partial: false,
    });
  });

  it('the committed choices artifact aligns with the corpus row order', () => {
    const artifact = JSON.parse(readFileSync(resolve(CHOICES), 'utf8')) as { choices: readonly (string | null)[] };
    expect(artifact.choices).toHaveLength(1470);
    const advisor = choicesAdvisor(
      artifact.choices.map((_choice, index) => input(`q${String(index)}`, 'Bar Chart', 'a,b\nx,1\ny,2')),
      artifact.choices,
    );
    expect(advisor('q0')).toBe(artifact.choices[0]);
    expect(() => advisor('a question never cached')).toThrow(/not in the cached/);
  });
});

/**
 * The advisor branch inside entryJudge, over a real socket and a real PNG.
 *
 * Unit tests above pin the argv and the charts-rebuild decision, but the branch that reads the
 * committed choices file and its two refusals live in `entryJudge`. A fake worker cannot reproduce
 * the compile-driven chart-count difference, but it can prove the branch runs, rebuilds with the
 * advisor, grades the row and refuses a malformed artifact before spending a row call.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import { entryJudge } from '../eval/text2vis/judge.js';

const FIELDS = ['Question', 'Prompt', 'Answer', 'Visualization Code', 'Chart Type', 'Table Data'];
const CORPUS = `${FIELDS.join(',')}\nTop products by revenue,You are a data science assistant.,Widget,"plt.bar([1], [2])",Bar Chart,"product,revenue\nalpha,10\nbeta,20\ngamma,30\ndelta,40"\n`;
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
const SAW = 'red, blue, yellow, green';
const ENTRY = join(process.cwd(), 'eval/text2vis/judge.ts');
const MODULE_URL = pathToFileURL(ENTRY).href;

async function serve(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/csv' });
    response.end(CORPUS);
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${String(port)}/Text2Vis.csv`, close: () => new Promise<void>((done) => server.close(() => done())) };
}

function grader(): { provider: ReturnType<typeof createHttpProvider> } {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      const text = body.includes('Name the colour of each quadrant') ? SAW : '{"chart_correctness": 7, "readability": 8}';
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: 'grade', choices: [{ message: { content: text } }], usage: { prompt_tokens: 800, completion_tokens: 12 } }));
    });
  });
  const listening = new Promise<number>((ready) => server.listen(0, '127.0.0.1', () => ready((server.address() as AddressInfo).port)));
  return {
    provider: createHttpProvider({
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'grade',
      capabilities: { vision: true, thinkingSwitch: true },
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const port = await listening;
        return fetch(`http://127.0.0.1:${String(port)}/v1/chat/completions`, init);
      }) as typeof fetch,
    }),
  };
}

describe('the entryJudge advisor branch', () => {
  it('rebuilds with the advisor, grades the row, and writes a report', async () => {
    const server = await serve();
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-judge-advisor-e2e-'));
    try {
      writeFileSync(join(root, '0.png'), PIXEL_PNG);
      writeFileSync(join(root, 'render.json'), JSON.stringify({ rendered: 1, failed: 0, failures: [] }));
      writeFileSync(join(root, 'choices.json'), `${JSON.stringify({ choices: ['bar'] })}\n`);
      const { provider } = grader();
      const lines: string[] = [];
      const code = await entryJudge(ENTRY, MODULE_URL, (line) => lines.push(line), {
        argv: ['--no-cache', '--render', join(root, 'render.json'), '--png', root, '--artifact', join(root, 'judge.json'), '--advisor', join(root, 'choices.json')],
        load: { url: server.url, cacheDir: join(root, 'cache') },
        provider,
      });
      expect(code).toBe(0);
      const report = JSON.parse(readFileSync(join(root, 'judge.json'), 'utf8')) as { judged: number };
      expect(report.judged).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
      await server.close();
    }
  });

  it('refuses an advisor artifact with no choices array before grading', async () => {
    const server = await serve();
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-judge-advisor-bad-'));
    const lines: string[] = [];
    try {
      writeFileSync(join(root, '0.png'), PIXEL_PNG);
      writeFileSync(join(root, 'render.json'), JSON.stringify({ rendered: 1, failed: 0, failures: [] }));
      writeFileSync(join(root, 'choices.json'), JSON.stringify({ answers: [] }));
      const { provider } = grader();
      const code = await entryJudge(ENTRY, MODULE_URL, (line) => lines.push(line), {
        argv: ['--no-cache', '--render', join(root, 'render.json'), '--png', root, '--artifact', join(root, 'judge.json'), '--advisor', join(root, 'choices.json')],
        load: { url: server.url, cacheDir: join(root, 'cache') },
        provider,
      });
      expect(code).toBe(1);
      expect(lines.join('\n')).toMatch(/no choices array/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      await server.close();
    }
  });

  it('refuses an advisor artifact whose length disagrees with the corpus', async () => {
    const server = await serve();
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-judge-advisor-len-'));
    const lines: string[] = [];
    try {
      writeFileSync(join(root, '0.png'), PIXEL_PNG);
      writeFileSync(join(root, 'render.json'), JSON.stringify({ rendered: 1, failed: 0, failures: [] }));
      writeFileSync(join(root, 'choices.json'), JSON.stringify({ choices: ['bar', 'line'] }));
      const { provider } = grader();
      const code = await entryJudge(ENTRY, MODULE_URL, (line) => lines.push(line), {
        argv: ['--no-cache', '--render', join(root, 'render.json'), '--png', root, '--artifact', join(root, 'judge.json'), '--advisor', join(root, 'choices.json')],
        load: { url: server.url, cacheDir: join(root, 'cache') },
        provider,
      });
      expect(code).toBe(1);
      expect(lines.join('\n')).toMatch(/scored rows/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      await server.close();
    }
  });
});
