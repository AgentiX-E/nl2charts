/**
 * Red-first contract for the generation-arm readout (round 253).
 *
 * The pre-registered criterion (progress report 2.282) says: pair the generation arm against LIDA
 * 4.53 and advisor 4.04 on the same grader/decode/window, with McNemar plus a paired t; a significant
 * positive result makes it the main line, an MDE result is a resolution-level tie, a significant
 * negative result is a closed lever. Three mutually exclusive branches, read once and never tuned
 * after seeing the number. The instrument must compute both denominators: conditioned-on-rendered
 * (what the judge graded) and full-window (a failed row counts as zero correctness).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  arbitrate,
  buildWindowRows,
  computeGenerationPair,
  entryGenerationReadout,
  formatGenerationPair,
  judgeRows,
  mcnemar,
  paired,
  type RowMap,
} from '../eval/text2vis/generation-readout.js';

describe('formatGenerationPair', () => {
  it('prints the verdict, both denominators, the cost and the next step', () => {
    const artifact = JSON.parse(readFileSync('eval/baseline/text2vis-generation-pair.json', 'utf8'));
    const text = formatGenerationPair(computeGenerationPair(artifact));
    expect(text).toContain('Generation-arm readout');
    expect(text).toContain('glm-4.6v');
    expect(text).toContain('conditioned means');
    expect(text).toContain('full-window means');
    expect(text).toContain('verdict            : main-line');
    expect(text).toContain('reverse ablation');
    expect(text).toMatch(/cost.*¥/);
  });
});

describe('generation readout command', () => {
  const ENTRY = resolve('eval/text2vis/generation-readout.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;

  it('returns undefined when imported, so the CLI does not run on import', async () => {
    expect(await entryGenerationReadout(undefined, MODULE_URL, () => {})).toBeUndefined();
  });

  it('reads the committed artifact with the default path through an injected seam', async () => {
    const lines: string[] = [];
    const code = await entryGenerationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['eval/baseline/text2vis-generation-pair.json'],
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('verdict');
  });

  it('uses the default artifact path when no argv is given', async () => {
    const lines: string[] = [];
    const code = await entryGenerationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      read: async (path) => {
        expect(path).toBe('eval/baseline/text2vis-generation-pair.json');
        return readFileSync(path, 'utf8');
      },
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('verdict');
  });

  it('reports a bad artifact path as code 1, not a crash', async () => {
    const lines: string[] = [];
    const code = await entryGenerationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['/no/such/generation-pair.json'],
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('generation readout:');
  });

  it('reports a non-Error throw from the seam as code 1', async () => {
    const lines: string[] = [];
    const code = await entryGenerationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['x.json'],
      read: async () => { throw 'plain string failure'; },
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('plain string failure');
  });
});

describe('judgeRows', () => {
  it('maps a judge verdict list to [correctness, readability] keyed by id', () => {
    const rows = judgeRows([
      { id: '1', chart_correctness: 9, readability: 8 },
      { id: '2', chart_correctness: 0, readability: 6 },
    ]);
    expect(rows).toEqual({ 1: [9, 8], 2: [0, 6] });
  });

  it('refuses a verdict with a non-numeric correctness — a string would sort as a near-tie', () => {
    expect(() => judgeRows([{ id: '1', chart_correctness: '9', readability: 8 }])).toThrow(/numeric/);
  });

  it('refuses two verdicts for one row rather than letting the last silently win', () => {
    expect(() => judgeRows([
      { id: '1', chart_correctness: 9, readability: 8 },
      { id: '1', chart_correctness: 3, readability: 4 },
    ])).toThrow(/two verdicts/);
  });
});

describe('paired and mcnemar', () => {
  const a: RowMap = { 1: [10, 9], 2: [8, 8], 3: [6, 7], 4: [9, 9] };
  const b: RowMap = { 1: [5, 6], 2: [8, 8], 3: [6, 7], 4: [4, 5] };

  it('pairs only on ids both arms graded', () => {
    const p = paired(a, { 1: [5, 6], 99: [0, 0] });
    expect(p.n).toBe(1);
    expect(p.meanDiff).toBe(5);
  });

  it('computes a paired t on the correctness differences', () => {
    const p = paired(a, b); // diffs 5, 0, 0, 5
    expect(p.n).toBe(4);
    expect(p.meanDiff).toBe(2.5);
    expect(p.t).toBeGreaterThan(0);
  });

  it('returns t=0 for a constant difference (no variance is not infinite evidence)', () => {
    const p = paired(a, {
      1: [9, 9], 2: [7, 8], 3: [5, 7], 4: [8, 9],
    });
    expect(p.meanDiff).toBe(1);
    expect(p.t).toBe(0);
  });

  it('pairs nothing when the arms share no id, without dividing by zero', () => {
    const p = paired(a, { 99: [1, 1] });
    expect(p).toEqual({ n: 0, meanDiff: 0, sd: 0, t: 0 });
  });

  it('McNemar counts only discordant good-chart pairs and returns an exact two-sided p', () => {
    // good-chart >=8: a={1,2,4}, b={2}; discordant: a-only {1,4}=2, b-only none=0 => n=2, p=0.5
    const m = mcnemar(a, b, 8);
    expect(m.firstOnly).toBe(2);
    expect(m.secondOnly).toBe(0);
    expect(m.p).toBeCloseTo(0.5, 5);
  });
});

describe('buildWindowRows', () => {
  const rows: RowMap = { 1: [9, 8], 3: [4, 5] };

  it('fills ungraded ids with zero correctness for the full-window denominator', () => {
    const full = buildWindowRows(rows, 4);
    expect(full).toEqual({ 0: [0, 0], 1: [9, 8], 2: [0, 0], 3: [4, 5] });
  });

  it('keeps ids that exceed the declared window (the artifact is wrong, not silently dropped)', () => {
    expect(() => buildWindowRows({ 9: [1, 1] }, 4)).toThrow(/outside/);
  });
});

describe('arbitrate — the pre-registered three mutually exclusive branches', () => {
  const strong = { n: 87, meanDiff: 3.57, sd: 5.5, t: 6.05 };
  const strongMc = { firstOnly: 35, secondOnly: 4, p: 0.0001 };
  const tieMc = { firstOnly: 2, secondOnly: 2, p: 0.69 };
  const config = { alpha: 0.05, mde: 2.0 };

  it('significant positive -> main-line with a reverse-ablation mandate', () => {
    const v = arbitrate(strong, strongMc, config);
    expect(v.verdict).toBe('main-line');
    expect(v.next).toMatch(/reverse ablation/i);
  });

  it('significant negative -> closed lever, not adopted', () => {
    const v = arbitrate(
      { ...strong, meanDiff: -3, t: -5 },
      { firstOnly: 4, secondOnly: 35, p: 0.0001 },
      config,
    );
    expect(v.verdict).toBe('closed-lever');
    expect(v.next).toMatch(/do not adopt/i);
  });

  it('inside MDE or non-significant -> resolution-level tie, form difference registered', () => {
    const v = arbitrate({ n: 87, meanDiff: 1.0, sd: 5.5, t: 1.5 }, tieMc, config);
    expect(v.verdict).toBe('tie');
    expect(v.next).toMatch(/form difference/i);
  });

  it('a significant but sub-MDE effect is still a tie — significance alone does not clear the bar', () => {
    const v = arbitrate({ n: 400, meanDiff: 1.2, sd: 5, t: 3.4 }, { firstOnly: 40, secondOnly: 20, p: 0.01 }, config);
    expect(v.verdict).toBe('tie');
  });
});

describe('computeGenerationPair — the committed artifact', () => {
  it('reads the r253 artifact and returns the pre-registered verdict', () => {
    const artifact = JSON.parse(readFileSync('eval/baseline/text2vis-generation-pair.json', 'utf8'));
    const table = computeGenerationPair(artifact);
    expect(table.conditioned.means.generation).toBeGreaterThan(table.conditioned.means.lida);
    expect(table.conditioned.arbitration.vsLida.verdict).toBe('main-line');
    expect(table.fullWindow.arbitration.vsLida.verdict).toBe('main-line');
    expect(table.instrument.model).toBe('glm-4.6v');
    expect(table.cost.totalYuan).toBeGreaterThan(0);
  });
});
