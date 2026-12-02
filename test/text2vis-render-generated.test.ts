/**
 * Red-first contract for rendering the generation arm (round 251).
 *
 * The generation arm produces a Python program per row. To be graded by the existing judge with zero
 * changes to that instrument, its render artifact must be *isomorphic* to the rule renderer's: same
 * `RenderReport` shape, same `String(index)` ids, same rendered/failed/failures identity. A skip is
 * a failure with a name, not a dropped row — that is how the judge's partial scope stays aligned.
 */
import { describe, expect, it } from 'vitest';
import {
  generatedChartJobs,
  renderGeneratedReport,
  type GeneratedRowInput,
} from '../eval/text2vis/render-generated.js';
import type { ProfileInput } from '../eval/text2vis/profile.js';

const input = (prompt: string, label: string): ProfileInput => ({ prompt, label, tableData: '' });

const rows: readonly ProfileInput[] = [
  input('Bar of revenue by region', 'Bar Chart'),
  input('Line of visits over time', 'Line Chart'),
  input('Scatter of price vs size', 'Scatter Chart'),
];

const gen = (id: string, code?: string, reason?: string): GeneratedRowInput => ({
  id,
  verdict: code === undefined ? { kind: 'skip', reason: reason ?? 'skipped' } : { kind: 'code', code },
});

describe('generatedChartJobs', () => {
  it('keeps one job per coded row with a String(index) id aligned to the corpus', () => {
    const { jobs } = generatedChartJobs(rows, [
      gen('0', 'import matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()'),
      gen('1', 'import matplotlib.pyplot as plt\nplt.plot([1],[2])\nplt.show()'),
    ]);
    expect(jobs.map((job) => job.id)).toEqual(['0', '1', '2']);
    expect(jobs[0]?.code).toContain('plt.bar');
    // Every scored row is a job: the un-generated third row draws nothing but stays countable.
    expect(jobs[2]?.code).toContain('raise RuntimeError');
  });

  it('turns a skip into a failing job so rendered+failed stays aligned for the judge', () => {
    const { jobs } = generatedChartJobs(rows, [
      gen('0', 'import matplotlib.pyplot as plt\nplt.show()'),
      gen('1', undefined, 'call failed'),
    ]);
    expect(jobs).toHaveLength(3);
    const skip = jobs.find((j) => j.id === '1');
    expect(skip?.code).toContain('raise RuntimeError');
    expect(skip?.code).toContain('call failed');
  });

  it('books a truncated row as a failing job with the reason', () => {
    const { jobs } = generatedChartJobs(rows, [gen('2', undefined, 'truncated: reply cut')]);
    expect(jobs.find((j) => j.id === '0')?.code).toContain('raise RuntimeError');
    expect(jobs.find((j) => j.id === '2')?.code).toContain('truncated');
  });

  it('rejects a verdict for an id outside the corpus population', () => {
    expect(() => generatedChartJobs(rows, [gen('99', 'x')])).toThrow(/outside/);
  });

  it('rejects two verdicts for the same row', () => {
    expect(() => generatedChartJobs(rows, [gen('0', 'a'), gen('0', 'b')])).toThrow(/two verdicts/);
  });
});

describe('renderGeneratedReport', () => {
  it('folds worker verdicts into a report whose rendered+failed equals scored', () => {
    const charts = generatedChartJobs(rows, [
      gen('0', 'code0'),
      gen('1', 'code1'),
    ]);
    const report = renderGeneratedReport(rows.length, charts, [
      { id: '0', ok: true, bytes: 100, ms: 1 },
      { id: '1', ok: false, error: 'SyntaxError: bad code' },
      { id: '2', ok: false, error: 'RuntimeError: generation:skip' },
    ]);
    expect(report.rendered).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.refused).toBe(0);
    expect(report.failures[0]?.id).toBe('1');
    expect(report.scored).toBe(3);
    expect(report.rendered + report.failed).toBe(3);
  });
});

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { entryRenderGenerated, parseRenderGeneratedArgs } from '../eval/text2vis/render-generated.js';

describe('render-generated command', () => {
  const ENTRY = resolve('eval/text2vis/render-generated.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;
  const generation = {
    kind: 'text2vis-generation-arm', model: 'm', window: 'first 2',
    rows: [
      { id: '0', question: 'Bar', label: 'Bar Chart', verdict: { kind: 'code', code: 'c0' }, truncated: false },
      { id: '1', question: 'Line', label: 'Line Chart', verdict: { kind: 'skip', reason: 'call failed' }, truncated: false },
    ],
    usage: { calls: 2, promptTokens: 0, completionTokens: 0 },
  };

  it('parses the required paths and rejects a bad argument', () => {
    expect(parseRenderGeneratedArgs(['--generation', 'g.json', '--artifact', 'r.json'])).toEqual({
      generation: 'g.json', artifact: 'r.json', outDir: 'eval/.cache/text2vis/png-generated',
    });
    expect(() => parseRenderGeneratedArgs(['--generation', 'g.json'])).toThrow(/--artifact/);
    expect(() => parseRenderGeneratedArgs(['--bogus'])).toThrow(/unknown argument/);
    expect(() => parseRenderGeneratedArgs(['--artifact'])).toThrow(/needs a path/);
  });

  it('renders a generation artifact into a standard report via injected seams', async () => {
    const writes = new Map<string, string>();
    const lines: string[] = [];
    const code = await entryRenderGenerated(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['--generation', 'g.json', '--artifact', '/tmp/r.json'],
      read: async () => JSON.stringify(generation),
      mkdir: async () => {},
      write: async (path, text) => { writes.set(path, text); },
      render: async (jobs) => jobs.map((job) => ({
        id: job.id,
        ok: !job.code.includes('raise'),
        ...(job.code.includes('raise') ? { error: 'RuntimeError: generation:skip' } : { bytes: 10, ms: 1 }),
      })),
    });
    expect(code).toBe(0); // a failed figure is data; the report is complete and gradable
    const report = JSON.parse(writes.get('/tmp/r.json') ?? '{}');
    expect(report).toMatchObject({ scored: 2, rendered: 1, refused: 0, failed: 1 });
    expect(lines.join('\n')).toContain('render-generated: 1/2 rendered');
  });

  it('returns code 0 when a drawn chart fails — the report is still complete', async () => {
    const code = await entryRenderGenerated(ENTRY, MODULE_URL, () => {}, {
      argv: ['--generation', 'g.json', '--artifact', '/tmp/r.json'],
      read: async () => JSON.stringify(generation),
      mkdir: async () => {},
      write: async () => {},
      render: async (jobs) => jobs.map((job) => ({ id: job.id, ok: false, error: 'bad' })),
    });
    expect(code).toBe(0);
  });

  it('reports a bad generation artifact as code 1', async () => {
    const lines: string[] = [];
    const code = await entryRenderGenerated(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['--generation', 'g.json', '--artifact', '/tmp/r.json'],
      read: async () => 'not json',
      mkdir: async () => {},
      write: async () => {},
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('render-generated:');
  });

  it('returns undefined when imported', async () => {
    expect(await entryRenderGenerated(undefined, MODULE_URL, () => {})).toBeUndefined();
  });
});

import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('render-generated command — real filesystem defaults', () => {
  const ENTRY = resolve('eval/text2vis/render-generated.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;
  const generation = {
    kind: 'text2vis-generation-arm', model: 'm', window: 'first 1',
    rows: [{ id: '0', question: 'Bar', label: 'Bar Chart', verdict: { kind: 'code', code: 'c0' }, truncated: false }],
    usage: { calls: 1, promptTokens: 0, completionTokens: 0 },
  };

  it('uses the real read/mkdir/write seams and a fake worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rgen-'));
    const genPath = join(root, 'gen.json');
    const artifact = join(root, 'sub', 'render.json');
    writeFileSync(genPath, JSON.stringify(generation));
    try {
      const code = await entryRenderGenerated(ENTRY, MODULE_URL, () => {}, {
        argv: ['--generation', genPath, '--artifact', artifact, '--out', join(root, 'png')],
        render: async (jobs) => jobs.map((job) => ({ id: job.id, ok: true, bytes: 10 })),
      });
      expect(code).toBe(0);
      const report = JSON.parse(readFileSync(artifact, 'utf8'));
      expect(report).toMatchObject({ scored: 1, rendered: 1, failed: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the real render worker on a generated program', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rgen-real-'));
    const genPath = join(root, 'gen.json');
    const artifact = join(root, 'render.json');
    const code0 = 'import matplotlib.pyplot as plt\nplt.bar(["a","b"],[1,2])\nplt.show()';
    writeFileSync(genPath, JSON.stringify({
      ...generation,
      rows: [{ id: '0', question: 'Bar', label: 'Bar Chart', verdict: { kind: 'code', code: code0 }, truncated: false }],
    }));
    try {
      const code = await entryRenderGenerated(ENTRY, MODULE_URL, () => {}, {
        argv: ['--generation', genPath, '--artifact', artifact, '--out', join(root, 'png')],
      });
      expect(code).toBe(0);
      const report = JSON.parse(readFileSync(artifact, 'utf8'));
      expect(report).toMatchObject({ rendered: 1, failed: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a generated program that prints keeps the worker line protocol clean', async () => {
    // The generation arm feeds LLM-written code to the shared worker. A print() in that code used to
    // land on the same stdout the worker uses for its JSON verdicts; render.ts then JSON.parse'd the
    // prose as a verdict and the whole batch crashed. The worker must capture the program's stdout
    // so that only verdicts ever leave it. The static allowlist already blocks os.write(1, ...), so
    // redirecting sys.stdout closes the realistic channel without weakening the sandbox.
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-rgen-print-'));
    const genPath = join(root, 'gen.json');
    const artifact = join(root, 'render.json');
    const code0 = [
      'import matplotlib.pyplot as plt',
      'print("Percentage increase from first to third child: 48.77%")',
      'plt.bar(["a","b"],[1,2])',
      'plt.show()',
    ].join('\n');
    writeFileSync(genPath, JSON.stringify({
      ...generation,
      rows: [{ id: '0', question: 'Bar', label: 'Bar Chart', verdict: { kind: 'code', code: code0 }, truncated: false }],
    }));
    try {
      const code = await entryRenderGenerated(ENTRY, MODULE_URL, () => {}, {
        argv: ['--generation', genPath, '--artifact', artifact, '--out', join(root, 'png')],
      });
      expect(code).toBe(0);
      const report = JSON.parse(readFileSync(artifact, 'utf8'));
      expect(report).toMatchObject({ rendered: 1, failed: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { renderScope } from '../eval/text2vis/judge.js';

describe('generated artifact aligns with the judge scope', () => {
  it('the judge accepts a generated artifact as a declared prefix', () => {
    // renderGeneratedReport books skips as failures, so rendered+failed equals the scored rows the
    // generation arm drew. The judge's partial branch needs exactly that sum to equal --limit.
    const scope = renderScope({ rendered: 1, failed: 1, jobsLength: 1439, limit: 2 });
    expect(scope).toEqual({ rows: 2, partial: true });
  });

  it('a skip booked as a refusal would NOT align (the bug this design avoids)', () => {
    // If the skip were a refusal, rendered+failed would be 1, not the declared limit 2.
    expect(() => renderScope({ rendered: 1, failed: 0, jobsLength: 1439, limit: 2 })).toThrow(/not the same row set/);
  });
});
