/**
 * Red-first contract for the Text2Viz generation-arm reverse ablation (round 255).
 *
 * r254 won +3.57pp over LIDA under a pre-registered paired readout, and the verdict's `next` says
 * "run a reverse ablation removing one mechanism at a time". The standing methodology (design doc
 * 2666, audit 9462) is explicit: reproduce the whole machine, then remove one mechanism at a time and
 * read the delta in *action amount* (what fraction of rows the mechanism could have touched), not in
 * a raw score — because a single lever (0.5–1pp) sits below this instrument's MDE (2.0 on a 0–10
 * ruler) and would be misread as noise if scored alone.
 *
 * The generation arm has four removable mechanisms, each named after the LIDA component it came
 * from:
 *   1. `goal`    — the system turn's "write a brief plan, then a program" (LIDA VizGenerator goal);
 *   2. `data`    — the verbatim CSV in the user turn (LIDA's data summary);
 *   3. `guard`   — the static allowlist between model output and the sandbox (our safety addition);
 *   4. `scaffold`— the "full program, import-led, ends in plt.show()" scaffold contract.
 *
 * This file pins three things a reviewer can verify without a paid call:
 *   A. `ablatePrompt` removes exactly one named mechanism and leaves the others byte-identical;
 *   B. the committed r254 artifact lets us price `guard` (0 refusals ⇒ 0 correctness action) and the
 *      prompt-layer mechanisms' reach from data we already bought, with an honest "not priced here"
 *      for anything that needs a fresh dispatch;
 *   C. the readout refuses to invent a delta it did not measure and reports both denominators.
 */
import { describe, expect, it } from 'vitest';
import {
  ABLATION_MECHANISMS,
  ablatePrompt,
  computeAblation,
  entryAblationReadout,
  formatAblation,
  guardAction,
  promptReach,
} from '../eval/text2vis/generation-ablation.js';
import { buildGenerationPrompt } from '../eval/text2vis/generate.js';

const Q = 'Show total revenue by region as a bar chart.';
const DATA = 'Region,Revenue\nNorth,120\nSouth,95\nEast,140';
const FULL = buildGenerationPrompt(Q, DATA);

describe('ABLATION_MECHANISMS', () => {
  it('names exactly the four LIDA-derived mechanisms, in removal order', () => {
    expect([...ABLATION_MECHANISMS]).toEqual(['goal', 'data', 'guard', 'scaffold']);
  });

  it('accepts only a declared mechanism', () => {
    expect(ABLATION_MECHANISMS.every((m) => typeof m === 'string' && m.length > 0)).toBe(true);
  });
});

describe('ablatePrompt', () => {
  it('leaves the full prompt byte-identical when nothing is removed', () => {
    expect(ablatePrompt(Q, DATA, [])).toEqual(FULL);
  });

  it('removes the goal/plan sentence and nothing else', () => {
    const ablated = ablatePrompt(Q, DATA, ['goal']);
    expect(ablated.system).not.toContain('brief plan');
    expect(ablated.system).toContain('matplotlib');
    expect(ablated.user).toBe(FULL.user);
  });

  it('removes the verbatim CSV and marks its absence, keeping the question', () => {
    const ablated = ablatePrompt(Q, DATA, ['data']);
    expect(ablated.user).toContain(Q);
    expect(ablated.user).not.toContain('North,120');
    expect(ablated.user).toMatch(/not provided|withheld|unavailable/i);
  });

  it('removes the scaffold contract (fences, import-led, plt.show) from the system turn', () => {
    const ablated = ablatePrompt(Q, DATA, ['scaffold']);
    expect(ablated.system).not.toContain('plt.show()');
    expect(ablated.system).not.toContain('```python');
    expect(ablated.user).toBe(FULL.user);
  });

  it('is additive: removing two mechanisms removes both, leaves the rest', () => {
    const ablated = ablatePrompt(Q, DATA, ['goal', 'data']);
    expect(ablated.system).not.toContain('brief plan');
    expect(ablated.user).not.toContain('North,120');
    expect(ablated.user).toContain(Q);
  });

  it('is deterministic', () => {
    expect(ablatePrompt(Q, DATA, ['goal'])).toEqual(ablatePrompt(Q, DATA, ['goal']));
  });

  it('refuses to remove a goal sentence that moved, rather than silently no-op', () => {
    expect(() => ablatePrompt(Q, DATA, ['goal'], { system: 'renamed', user: FULL.user })).toThrow(/goal sentence moved/);
  });

  it('refuses to remove a scaffold contract that moved', () => {
    expect(() =>
      ablatePrompt(Q, DATA, ['scaffold'], {
        system: 'Use matplotlib. end with show().',
        user: FULL.user,
      }),
    ).toThrow(/scaffold contract moved/);
  });

  it('refuses to withhold a data block that moved', () => {
    expect(() => ablatePrompt(Q, DATA, ['data'], { system: FULL.system, user: 'Question only' })).toThrow(/data block moved/);
  });
});

describe('promptReach', () => {
  it('reports how many rows a prompt-layer mechanism could touch', () => {
    expect(promptReach('data', 100)).toEqual({ mechanism: 'data', rows: 100, denominator: 100 });
    expect(promptReach('goal', 93)).toEqual({ mechanism: 'goal', rows: 93, denominator: 100 });
  });

  it('rejects a mechanism that is not prompt-layer', () => {
    expect(() => promptReach('guard', 100)).toThrow(/not prompt-layer|guard/i);
  });

  it('defaults the denominator to 100 when none is supplied', () => {
    expect(promptReach('data', 7)).toEqual({ mechanism: 'data', rows: 7, denominator: 100 });
  });
});

describe('guardAction', () => {
  it('reads a real generation artifact and prices guard at zero when nothing was refused', () => {
    const artifact = {
      rows: [
        { id: '0', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt\nplt.show()' } },
        { id: '1', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt\nplt.show()' } },
      ],
    };
    const action = guardAction(artifact);
    expect(action).toEqual({ mechanism: 'guard', total: 2, refusals: 0, refusalRate: 0, correctnessAction: 0 });
  });

  it('counts refusals as correctness action (a refused program draws nothing)', () => {
    const artifact = {
      rows: [
        { id: '0', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt' } },
        { id: '1', verdict: { kind: 'skip', reason: 'import of os is not allowed' } },
      ],
    };
    const action = guardAction(artifact);
    expect(action.refusals).toBe(1);
    expect(action.refusalRate).toBeCloseTo(0.5);
    expect(action.correctnessAction).toBeCloseTo(0.5);
  });

  it('treats a skip with no reason as a guard refusal (it still drew nothing)', () => {
    const artifact = {
      rows: [
        { id: '0', verdict: { kind: 'skip' } },
        { id: '1', verdict: { kind: 'skip', reason: 'truncated: reply cut at the token cap' } },
      ],
    };
    const action = guardAction(artifact);
    expect(action.refusals).toBe(1); // first has no reason; second is excluded by NON_GUARD
    expect(action.refusalRate).toBeCloseTo(0.5);
  });

  it('rejects an empty artifact', () => {
    expect(() => guardAction({ rows: [] })).toThrow(/empty/i);
  });
});

describe('computeAblation', () => {
  const artifact = {
    rows: [
      { id: '0', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt' } },
      { id: '1', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt' } },
      { id: '2', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt' } },
      { id: '3', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt' } },
    ],
  };
  const report = computeAblation(artifact, { scored: 4, rendered: 3 });

  it('prices guard from the artifact and reports zero correctness action when there were no refusals', () => {
    expect(report.guard.refusals).toBe(0);
    expect(report.guard.correctnessAction).toBe(0);
  });

  it('reports prompt-layer reach with the rendered denominator, not the scored one', () => {
    expect(report.promptReach).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mechanism: 'goal', rows: 3, denominator: 4 }),
        expect.objectContaining({ mechanism: 'data', rows: 3, denominator: 4 }),
        expect.objectContaining({ mechanism: 'scaffold', rows: 3, denominator: 4 }),
      ]),
    );
  });

  it('marks correctness deltas as not priced offline rather than inventing them', () => {
    expect(report.correctnessDeltas).toEqual({
      goal: 'requires dispatch',
      data: 'requires dispatch',
      guard: 0,
      scaffold: 'requires dispatch',
    });
  });

  it('carries the full-window caveat beside the conditioned read', () => {
    expect(report.denominators).toEqual({ scored: 4, rendered: 3, failed: 1 });
  });
});

describe('formatAblation', () => {
  it('prints the guard price, prompt reach, and the honest unpriced deltas', () => {
    const artifact = {
      rows: [
        { id: '0', verdict: { kind: 'code', code: 'import matplotlib.pyplot as plt' } },
        { id: '1', verdict: { kind: 'skip', reason: 'truncated' } },
      ],
    };
    const report = computeAblation(artifact, { scored: 2, rendered: 1 });
    const text = formatAblation(report);
    expect(text).toContain('Reverse ablation');
    expect(text).toContain('guard');
    expect(text).toMatch(/refusal/);
    expect(text).toContain('requires dispatch');
    expect(text).toMatch(/full-window|denominator/i);
  });
});

describe('ablation readout command', () => {
  const ENTRY = new URL('../eval/text2vis/generation-ablation.ts', import.meta.url).pathname;
  const MODULE_URL = new URL('../eval/text2vis/generation-ablation.ts', import.meta.url).href;

  it('returns undefined when imported', async () => {
    expect(await entryAblationReadout(undefined, MODULE_URL, () => {})).toBeUndefined();
  });

  it('reads the committed r254 artifact when no argv is given', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      read: async (path) => {
        expect(path).toBe('eval/baseline/text2vis-generation-pair.json');
        return JSON.stringify({
          arms: {
            generation: { rows: {}, coded: 100, skipped: 0 },
          },
          instrument: {},
        });
      },
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('Reverse ablation');
  });

  it('reports a bad artifact as code 1', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['/no/such/ablation.json'],
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('ablation readout:');
  });

  it('falls back to counting a rows map when coded/skipped counts are absent', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['any.json'],
      read: async () =>
        JSON.stringify({
          arms: { generation: { rows: { a: [8, 8], b: [7, 7], c: [9, 9] } } },
        }),
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('scored 3, rendered 3');
  });

  it('counts zero rows when the generation arm has no rows map', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['any.json'],
      read: async () => JSON.stringify({ arms: { generation: {} } }),
    });
    expect(code).toBe(1); // no rows and no counts ⇒ empty artifact ⇒ guardAction refuses
    expect(lines.join('\n')).toContain('empty generation artifact');
  });

  it('uses injected rendered and skipped counts when present', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['any.json'],
      read: async () =>
        JSON.stringify({
          arms: { generation: { rows: { a: [8, 8], b: [7, 7] }, coded: 2, skipped: 1, rendered: 2 } },
        }),
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('scored 3, rendered 2, full-window failed 1');
  });

  it('reads the real r254 scalar counts: verdictKinds, render.rendered, scored', async () => {
    const lines: string[] = [];
    const artifact = JSON.parse(
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (await import('node:fs')).readFileSync('eval/baseline/text2vis-generation-pair.json', 'utf8'),
    );
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['any.json'],
      read: async () => JSON.stringify(artifact),
    });
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('0 refusals / 100 programs'); // verdictKinds.code = 100
    expect(text).toContain('scored 100, rendered 93, full-window failed 7'); // render.rendered=93, scored=100
  });

  it('reports an artifact with no generation arm as code 1', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['any.json'],
      read: async () => JSON.stringify({ arms: {} }),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('no generation arm');
  });

  it('reports a non-Error throw from the seam as code 1', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['any.json'],
      read: async () => {
        throw 'a string, not an Error';
      },
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('a string, not an Error');
  });
});
