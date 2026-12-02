/**
 * Red-first contract for pricing the three paid ablation variants (round 256).
 *
 * Round 255 could price `guard` offline (0 refusals) and report prompt-mechanism reach (93/100), but
 * the correctness deltas were honestly `requires dispatch`. Round 256 wires the variants into the
 * runner; this module reads the three dispatched judge artifacts against the committed full arm and
 * answers the only question the ablation exists to answer: which mechanisms are *necessary* (removing
 * one drops correctness by at least the instrument's MDE on a paired, same-coordinate test) and which
 * are dead weight (removing one changes nothing measurable).
 *
 * A mechanism is necessary when full-minus-variant is significant (McNemar p<alpha) AND reaches the
 * MDE on the paired correctness mean. Otherwise it is droppable. The verdict is per mechanism, and
 * the minimum mechanism set is exactly the necessary ones — computed, never asserted by hand.
 */
import { describe, expect, it } from 'vitest';
import {
  ablationDelta,
  classifyMechanism,
  formatAblationReadout,
  minimumMechanismSet,
  computeAblationReadout,
  fullArmRows,
  parseAblationReadoutArgs,
  entryAblationReadout,
  ablationDeltaFullWindow,
  PRICED_MECHANISMS,
  type MechanismDelta,
} from '../eval/text2vis/generation-ablation-readout.js';
import type { RowMap } from '../eval/text2vis/generation-readout.js';

const full: RowMap = {
  '0': [10, 9], '1': [9, 8], '2': [10, 10], '3': [8, 7], '4': [9, 9],
  '5': [10, 8], '6': [7, 7], '7': [9, 9], '8': [10, 10], '9': [8, 8],
};

describe('ablationDelta — full minus one variant, paired on shared ids', () => {
  it('reports zero delta when the variant equals the full arm', () => {
    const d = ablationDelta('goal', full, full);
    expect(d.mechanism).toBe('goal');
    expect(d.meanDiff).toBe(0);
    expect(d.mcnemar.firstOnly).toBe(0);
    expect(d.mcnemar.secondOnly).toBe(0);
  });

  it('reports a positive delta when removing the mechanism hurts correctness', () => {
    // Remove ~4 points from rows 0-4 of the variant: full should beat it.
    const noGoal: RowMap = { ...full, '0': [6, 9], '1': [5, 8], '2': [5, 10], '3': [4, 7], '4': [5, 9] };
    const d = ablationDelta('goal', full, noGoal);
    expect(d.meanDiff).toBeGreaterThan(0);
    expect(d.n).toBe(10);
  });

  it('full-window counts an ungraded row as zero for both arms', () => {
    const partial: RowMap = { '0': [6, 9], '1': [5, 8] };
    const d = ablationDeltaFullWindow('data', full, partial, 10);
    expect(d.n).toBe(10);
    // rows 2-9 present in full but missing in the variant become 0 on the variant side.
    expect(d.meanDiff).toBeGreaterThan(ablationDelta('data', full, partial).meanDiff);
  });

  it('pairs only on ids the variant actually graded', () => {
    const partial: RowMap = { '0': [6, 9], '1': [5, 8] };
    const d = ablationDelta('data', full, partial);
    expect(d.n).toBe(2);
  });

  it('refuses an empty overlap rather than reporting a spurious delta', () => {
    expect(() => ablationDelta('scaffold', full, {})).toThrow(/no graded row/);
  });
});

describe('classifyMechanism — significance AND MDE', () => {
  const necessary: MechanismDelta = {
    mechanism: 'goal', n: 10, meanDiff: 3.2, sd: 2, t: 5,
    mcnemar: { firstOnly: 8, secondOnly: 0, p: 0.004 },
  };
  const droppable: MechanismDelta = {
    mechanism: 'data', n: 10, meanDiff: 0.2, sd: 2, t: 0.3,
    mcnemar: { firstOnly: 1, secondOnly: 1, p: 1 },
  };
  const significantButTiny: MechanismDelta = {
    mechanism: 'scaffold', n: 100, meanDiff: 0.3, sd: 0.5, t: 6,
    mcnemar: { firstOnly: 40, secondOnly: 5, p: 0.001 },
  };

  it('marks a large significant drop necessary', () => {
    expect(classifyMechanism(necessary, { alpha: 0.05, mde: 2.0 })).toBe('necessary');
  });

  it('marks a non-significant near-zero drop droppable', () => {
    expect(classifyMechanism(droppable, { alpha: 0.05, mde: 2.0 })).toBe('droppable');
  });

  it('refuses to call a significant but sub-MDE drop necessary (resolution-level)', () => {
    expect(classifyMechanism(significantButTiny, { alpha: 0.05, mde: 2.0 })).toBe('droppable');
  });
});

describe('minimumMechanismSet', () => {
  it('keeps exactly the necessary mechanisms, in declaration order', () => {
    const deltas: MechanismDelta[] = [
      { mechanism: 'scaffold', n: 10, meanDiff: 2.5, sd: 2, t: 4, mcnemar: { firstOnly: 7, secondOnly: 0, p: 0.008 } },
      { mechanism: 'goal', n: 10, meanDiff: 0.1, sd: 2, t: 0.2, mcnemar: { firstOnly: 0, secondOnly: 0, p: 1 } },
      { mechanism: 'data', n: 10, meanDiff: 3.0, sd: 2, t: 5, mcnemar: { firstOnly: 8, secondOnly: 0, p: 0.004 } },
    ];
    expect(minimumMechanismSet(deltas, { alpha: 0.05, mde: 2.0 })).toEqual(['goal', 'data', 'scaffold'].filter((m) => m === 'data' || m === 'scaffold'));
  });
});

describe('fullArmRows / computeAblationReadout — real artifact shapes', () => {
  it('reads the committed full arm rows and refuses a pair with none', () => {
    expect(fullArmRows({ arms: { generation: { rows: full } } })).toEqual(full);
    expect(() => fullArmRows({ arms: {} })).toThrow(/no generation arm rows/);
    expect(() => fullArmRows({ arms: { generation: { rows: null } } })).toThrow(/no generation arm rows/);
  });

  it('computes all three deltas from judge-style verdicts, skipping undispatched variants', () => {
    const verdicts = (scale: number) =>
      Object.entries(full).map(([id, row]) => ({ id, chart_correctness: (row as readonly number[])[0]! - scale, readability: 8 }));
    const result = computeAblationReadout(
      full,
      {
        goal: { verdicts: verdicts(0) },       // identical -> droppable
        data: { verdicts: verdicts(3) },       // -3 -> needs MDE; significance depends on McNemar
      },
      { alpha: 0.05, mde: 2.0 },
      10,
    );
    expect(result.deltas.map((d) => d.mechanism)).toEqual(['goal', 'data']);
    expect(result.deltas[0]?.meanDiff).toBe(0);
    expect(result.deltas[1]?.meanDiff).toBe(3);
    expect(result.fullWindow).toHaveLength(2);
    expect(result.config).toEqual({ alpha: 0.05, mde: 2.0 });
  });

  it('refuses a non-numeric verdict rather than coercing it', () => {
    expect(() =>
      computeAblationReadout(full, { goal: { verdicts: [{ id: '0', chart_correctness: 'high' }] } }),
    ).toThrow(/numeric/);
  });

  it('treats a variant artifact without verdicts as an empty overlap, not a crash', () => {
    expect(() => computeAblationReadout(full, { goal: {} })).toThrow(/no graded row/);
  });
});

describe('formatAblationReadout', () => {
  it('prints each delta with its verdict and the minimum set', () => {
    const deltas: MechanismDelta[] = [
      { mechanism: 'goal', n: 10, meanDiff: 3.2, sd: 2, t: 5, mcnemar: { firstOnly: 8, secondOnly: 0, p: 0.004 } },
      { mechanism: 'data', n: 10, meanDiff: 0.2, sd: 2, t: 0.3, mcnemar: { firstOnly: 1, secondOnly: 1, p: 1 } },
    ];
    const text = formatAblationReadout(deltas, { alpha: 0.05, mde: 2.0 }, deltas);
    expect(text).toContain('goal');
    expect(text).toContain('necessary');
    expect(text).toContain('droppable');
    expect(text).toContain('full-window');
    expect(text).toMatch(/minimum mechanism set.*goal/i);
  });

  it('names an undispatched mechanism instead of inventing its delta', () => {
    const deltas: MechanismDelta[] = [
      { mechanism: 'goal', n: 10, meanDiff: 3.2, sd: 2, t: 5, mcnemar: { firstOnly: 8, secondOnly: 0, p: 0.004 } },
    ];
    const text = formatAblationReadout(deltas, { alpha: 0.05, mde: 2.0 });
    expect(text).toContain('data      not dispatched');
    expect(text).toContain('scaffold  not dispatched');
  });

  it('reports an empty minimum set when every mechanism is droppable', () => {
    const deltas: MechanismDelta[] = PRICED_MECHANISMS.map((mechanism) => ({
      mechanism,
      n: 10,
      meanDiff: 0.1,
      sd: 2,
      t: 0.2,
      mcnemar: { firstOnly: 0, secondOnly: 0, p: 1 },
    }));
    const text = formatAblationReadout(deltas, { alpha: 0.05, mde: 2.0 });
    expect(text).toContain('(none necessary)');
  });
});

describe('ablation readout args', () => {
  it('parses --full, variant flags, an optional artifact and --scored', () => {
    expect(parseAblationReadoutArgs(['--full', 'pair.json', '--goal', 'g.json', '--data', 'd.json', '--artifact', 'out.json', '--scored', '100'])).toEqual({
      full: 'pair.json',
      variants: { goal: 'g.json', data: 'd.json' },
      artifact: 'out.json',
      scored: 100,
    });
  });

  it('refuses a missing --full, a valueless flag, an unknown flag and a bad --scored', () => {
    expect(() => parseAblationReadoutArgs([])).toThrow(/--full/);
    expect(() => parseAblationReadoutArgs(['--full', 'p', '--goal'])).toThrow(/needs a value/);
    expect(() => parseAblationReadoutArgs(['--full', 'p', '--bogus'])).toThrow(/unknown argument/);
    expect(() => parseAblationReadoutArgs(['--full', 'p', '--scored', '0'])).toThrow(/positive integer/);
  });
});

describe('ablation readout command', () => {
  const ENTRY = new URL('../eval/text2vis/generation-ablation-readout.ts', import.meta.url).pathname;
  const MODULE_URL = new URL('../eval/text2vis/generation-ablation-readout.ts', import.meta.url).href;
  const pair = JSON.stringify({ arms: { generation: { rows: full } } });
  const verdicts = (scale: number) =>
    JSON.stringify({ verdicts: Object.entries(full).map(([id, row]) => ({ id, chart_correctness: (row as readonly number[])[0]! - scale, readability: 8 })) });

  it('returns undefined when imported', async () => {
    expect(await entryAblationReadout(undefined, MODULE_URL, () => {})).toBeUndefined();
  });

  it('treats absent argv as empty and reports the missing --full as code 1', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), { read: async () => pair });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('--full');
  });

  it('prints the table without writing when no --artifact is given', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['--full', 'pair.json'],
      read: async () => pair,
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('not dispatched');
  });

  it('reads real bytes, prints the table and writes a self-describing artifact via injected seams', async () => {
    const lines: string[] = [];
    const written: Record<string, string> = {};
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['--full', 'pair.json', '--goal', 'g.json', '--artifact', 'out.json'],
      read: async (path) => path === 'pair.json' ? pair : verdicts(3),
      write: async (path, content) => { written[path] = content; },
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('Ablation readout');
    const saved = JSON.parse(written['out.json'] as string) as { kind: string; minimum: unknown; deltas: unknown[] };
    expect(saved.kind).toBe('text2vis-ablation-readout');
    expect(saved.deltas).toHaveLength(1);
    expect(saved.minimum).toBeDefined();
  });

  it('reports a bad artifact as code 1', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['--full', 'pair.json'],
      read: async () => '{}',
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('ablation readout:');
  });

  it('reports a non-Error throw as its string spelling', async () => {
    const lines: string[] = [];
    const code = await entryAblationReadout(ENTRY, MODULE_URL, (line) => lines.push(line), {
      argv: ['--full', 'pair.json'],
      read: async () => { throw 'a string, not an Error'; },
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('a string, not an Error');
  });

  it('writes with the real filesystem seam when no write seam is injected', async () => {
    const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-ablread-'));
    try {
      const pairPath = join(root, 'pair.json');
      const goalPath = join(root, 'goal.json');
      writeFileSync(pairPath, pair);
      writeFileSync(goalPath, verdicts(2));
      const out = join(root, 'nested', 'out.json');
      // No read seam: exercise the real filesystem read for both the full arm and a variant.
      const code = await entryAblationReadout(ENTRY, MODULE_URL, () => {}, {
        argv: ['--full', pairPath, '--goal', goalPath, '--artifact', out],
      });
      expect(code).toBe(0);
      const saved = JSON.parse(readFileSync(out, 'utf8')) as { deltas: unknown[] };
      expect(saved.deltas).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
