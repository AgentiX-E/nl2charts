/**
 * Red-first contract for the execution-feedback repair lever (round 257).
 *
 * Progress report 2.285 closed the prompt-mechanism ablation with an empty minimum set: the
 * generation arm's win comes from the whole machine (write a program, run it in a sandbox), not
 * from any prompt sentence. The literature then points at the one remaining training-free lever —
 * execution-feedback self-repair (arXiv:2506.06175 draft→execute→repair; VisCoder/VisCoder2
 * self-debug; LIDA VizRepairer): feed the renderer's error back and ask the model to rewrite the
 * program. The generation arm has exactly seven such failures, all model code bugs.
 *
 * This file pins two things before any implementation exists:
 *   1. the *mechanism* — a second-turn repair prompt carrying the failed code and error verbatim,
 *      the same allowlist/classifier as the first turn, and a provider-injected arm; and
 *   2. the *pricing* — an offline ceiling bound proving that even a perfect repair of all seven
 *      rows is below this instrument's MDE on both denominators, so no paid dispatch is justified.
 *
 * Pricing is the load-bearing part. Standing rules 11 and 15 require the cost of an experiment to
 * be bounded before it is bought; a lever whose best possible effect cannot clear the MDE is a
 * resolution-level non-result and must be closed on paper, not on the runner.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REPAIR_SYSTEM,
  assertRepairReport,
  buildRepairPrompt,
  classifyRepair,
  formatRepairReadout,
  joinFailedRows,
  parseRepairReadoutArgs,
  repairArm,
  repairCeiling,
  ceilingFromPair,
  entryRepairReadout,
  type FailedRow,
} from '../eval/text2vis/generation-repair.js';

const GOOD = 'import matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()';

describe('buildRepairPrompt — the feedback turn carries failed code and its error verbatim', () => {
  const row: FailedRow = {
    id: '55',
    question: 'Bar of revenue by region',
    label: 'Bar Chart',
    data: 'Region,Revenue\nN,1',
    code: GOOD,
    error: 'KeyError: "presidents_names"',
  };

  it('uses the repair system turn, not the first-turn generation system', () => {
    const prompt = buildRepairPrompt(row);
    expect(prompt.system).toBe(REPAIR_SYSTEM);
    expect(prompt.system).toMatch(/fix|repair|correct/i);
  });

  it('embeds the question, data, failed program and exact error', () => {
    const user = buildRepairPrompt(row).user;
    expect(user).toContain(row.question);
    expect(user).toContain(row.data);
    expect(user).toContain(row.code);
    expect(user).toContain('KeyError: "presidents_names"');
  });

  it('asks for a full program ending in plt.show(), same contract as the first turn', () => {
    const user = buildRepairPrompt(row).user;
    expect(user).toMatch(/plt\.show\(\)/);
    expect(user).toMatch(/```python/);
  });
});

describe('classifyRepair — one classifier, shared with the first turn', () => {
  it('accepts a corrected coded program', () => {
    expect(classifyRepair(`\`\`\`python\n${GOOD}\n\`\`\``).kind).toBe('code');
  });

  it('records an unreadable reply as a skip', () => {
    expect(classifyRepair('sorry, I cannot').kind).toBe('skip');
  });

  it('refuses a program the shared allowlist rejects', () => {
    expect(classifyRepair('import os\nos.system("x")\nplt.show()').kind).toBe('skip');
  });
});

describe('repairArm — one repair call per failed row, provider injected', () => {
  const rows: FailedRow[] = [
    { id: '55', question: 'q1', label: 'Bar Chart', data: 'A,B\n1,2', code: GOOD, error: 'KeyError: x' },
    { id: '66', question: 'q2', label: 'Line Chart', data: 'A,B\n3,4', code: GOOD, error: 'ValueError: shape' },
  ];
  const provider = {
    model: 'replay-repair',
    async complete(request: { messages: readonly { readonly role: string; readonly content: string }[] }) {
      const user = request.messages.find((m) => m.role === 'user')?.content ?? '';
      const code = user.includes('q1') ? GOOD : 'import matplotlib.pyplot as plt\nplt.plot([1],[2])\nplt.show()';
      return { text: `\`\`\`python\n${code}\n\`\`\``, usage: { promptTokens: 12, completionTokens: 30 } };
    },
  };

  it('repairs every row, meters calls, and records the original error', async () => {
    const report = await repairArm(provider, rows, { concurrency: 2 });
    expect(report.kind).toBe('text2vis-generation-repair');
    expect(report.source).toBe('execution-feedback');
    expect(report.rows).toHaveLength(2);
    expect(report.rows.every((r) => r.verdict.kind === 'code')).toBe(true);
    expect(report.rows[0]?.error).toBe('KeyError: x');
    expect(report.usage).toEqual({ calls: 2, promptTokens: 24, completionTokens: 60 });
    expect(() => assertRepairReport(report)).not.toThrow();
  });

  it('turns a throwing provider into a skip, not a crash', async () => {
    const down = { model: 'down', async complete(): Promise<{ text: string }> { throw new Error('offline'); } };
    const report = await repairArm(down, [rows[0] as FailedRow]);
    expect(report.rows[0]?.verdict.kind).toBe('skip');
    expect(() => assertRepairReport(report)).not.toThrow();
  });

  it('marks a truncated repair as a skip with a truncation reason', async () => {
    const cut = { model: 'cut', async complete() { return { text: `\`\`\`python\n${GOOD}`, finishReason: 'length' }; } };
    const report = await repairArm(cut, [rows[0] as FailedRow]);
    expect(report.rows[0]?.verdict.kind).toBe('skip');
    expect(report.rows[0]?.truncated).toBe(true);
  });

  it('passes maxTokens through to the provider when asked', async () => {
    let seen: number | undefined;
    const spy = {
      model: 'spy',
      async complete(request: { maxTokens?: number }) {
        seen = request.maxTokens;
        return { text: `\`\`\`python\n${GOOD}\n\`\`\`` };
      },
    };
    await repairArm(spy, [rows[0] as FailedRow], { maxTokens: 512 });
    expect(seen).toBe(512);
  });
});

describe('assertRepairReport — refuse a report the readout cannot trust', () => {
  const base = {
    kind: 'text2vis-generation-repair' as const,
    model: 'm',
    source: 'execution-feedback' as const,
    rows: [{ id: '0', error: 'KeyError: x', verdict: { kind: 'code' as const, code: GOOD }, truncated: false }],
    usage: { calls: 1, promptTokens: 1, completionTokens: 1 },
  };

  it('accepts a clean report', () => {
    expect(() => assertRepairReport(base)).not.toThrow();
  });

  it('refuses a different report kind', () => {
    expect(() => assertRepairReport({ ...base, kind: 'other' as never })).toThrow(/kind/);
  });

  it('refuses an empty report', () => {
    expect(() => assertRepairReport({ ...base, rows: [] })).toThrow(/empty/);
  });

  it('refuses duplicate ids', () => {
    expect(() => assertRepairReport({ ...base, rows: [base.rows[0] as never, base.rows[0] as never] })).toThrow(/duplicate/);
  });

  it('refuses code that the shared allowlist would reject', () => {
    const bad = {
      ...base,
      rows: [{ id: '0', error: 'x', verdict: { kind: 'code' as const, code: 'import os\nos.system("x")\nplt.show()' }, truncated: false }],
    };
    expect(() => assertRepairReport(bad)).toThrow(/allowlist/);
  });
});

describe('joinFailedRows — join render failures to the code that failed', () => {
  const generation = [
    { id: '0', question: 'q0', label: 'Bar Chart', data: 'A,B\n1,2', verdict: { kind: 'code' as const, code: GOOD }, truncated: false },
    { id: '1', question: 'q1', label: 'Bar Chart', data: 'A,B\n3,4', verdict: { kind: 'code' as const, code: GOOD }, truncated: false },
    { id: '2', question: 'q2', label: 'Bar Chart', data: 'A,B\n5,6', verdict: { kind: 'skip' as const, reason: 'unreadable' }, truncated: false },
  ];
  const failures = [{ id: '1', error: 'ValueError: shape' }];

  it('joins by id, carrying the failed code and its exact error', () => {
    const joined = joinFailedRows(generation, failures);
    expect(joined).toHaveLength(1);
    expect(joined[0]?.id).toBe('1');
    expect(joined[0]?.question).toBe('q1');
    expect(joined[0]?.error).toBe('ValueError: shape');
    expect(joined[0]?.code).toBe(GOOD);
  });

  it('refuses a failure id outside the generation population', () => {
    expect(() => joinFailedRows(generation, [{ id: '99', error: 'x' }])).toThrow(/outside/);
  });

  it('refuses a failure whose generation verdict was a skip (no code to repair)', () => {
    expect(() => joinFailedRows(generation, [{ id: '2', error: 'x' }])).toThrow(/skip/);
  });

  it('uses a placeholder when the render failure carries no error message', () => {
    const joined = joinFailedRows(generation, [{ id: '1', error: '' }]);
    expect(joined[0]?.error).toMatch(/no error|unknown/i);
  });
});

describe('repairCeiling — the offline bound that decides whether a dispatch is worth buying', () => {
  // The committed r254 generation arm: 100 scored, 91 judged, 7 render failures, conditioned 8.10.
  const instrument = { scored: 100, judged: 91, failed: 7, conditionedMean: 8.1, maxScore: 10, mde: 2.0 };

  it('bounds the full-window gain by failed × maxScore / scored', () => {
    const c = repairCeiling(instrument);
    expect(c.fullWindowGain).toBeCloseTo(0.7, 6);
  });

  it('bounds the conditioned gain by the repaired rows joining the judged set', () => {
    const c = repairCeiling(instrument);
    // 7 × (10 − 8.1) / (91 + 7) = 0.1357
    expect(c.conditionedGain).toBeCloseTo(0.1357, 4);
  });

  it('closes the lever when even a perfect repair is below MDE on both denominators', () => {
    const c = repairCeiling(instrument);
    expect(c.bothBelowMde).toBe(true);
    expect(c.verdict).toBe('below-mde');
    expect(c.requiresDispatch).toBe(false);
  });

  it('opens a dispatch only when the full-window ceiling reaches MDE', () => {
    // A hypothetical 40 failures makes the ceiling 4.0, which clears MDE.
    const c = repairCeiling({ ...instrument, failed: 40 });
    expect(c.bothBelowMde).toBe(false);
    expect(c.verdict).toBe('dispatch-justified');
    expect(c.requiresDispatch).toBe(true);
  });

  it('reports zero gain and a closed lever when nothing failed', () => {
    const c = repairCeiling({ ...instrument, failed: 0 });
    expect(c.fullWindowGain).toBe(0);
    expect(c.conditionedGain).toBe(0);
    expect(c.verdict).toBe('below-mde');
  });

  it('refuses a population that does not add up', () => {
    expect(() => repairCeiling({ ...instrument, judged: 110 })).toThrow(/population|judged/i);
  });

  it('defaults maxScore to 10 and mde to 2.0', () => {
    const c = repairCeiling({ scored: 100, judged: 91, failed: 7, conditionedMean: 8.1 });
    expect(c.maxScore).toBe(10);
    expect(c.mde).toBe(2.0);
    expect(c.fullWindowGain).toBeCloseTo(0.7, 6);
  });

  it('refuses a negative failed count', () => {
    expect(() => repairCeiling({ ...instrument, failed: -1 })).toThrow(/population/);
  });

  it('refuses a non-positive scored population', () => {
    expect(() => repairCeiling({ ...instrument, scored: 0 })).toThrow(/population/);
  });
});

describe('formatRepairReadout — a reader can see both ceilings and the verdict', () => {
  it('prints the MDE, both gains and the below-mde verdict', () => {
    const c = repairCeiling({ scored: 100, judged: 91, failed: 7, conditionedMean: 8.1, maxScore: 10, mde: 2.0 });
    const text = formatRepairReadout(c);
    expect(text).toMatch(/MDE/i);
    expect(text).toMatch(/0\.70/);
    expect(text).toMatch(/below-mde/i);
    expect(text).toMatch(/no dispatch/i);
  });

  it('prints the at-or-above branch when the ceiling clears MDE', () => {
    const c = repairCeiling({ scored: 100, judged: 91, failed: 40, conditionedMean: 8.1, maxScore: 10, mde: 2.0 });
    const text = formatRepairReadout(c);
    expect(text).toMatch(/at or above/i);
    expect(text).toMatch(/dispatch-justified/i);
    expect(text).toMatch(/buy the repair/i);
  });
});

describe('parseRepairReadoutArgs — CLI parsing is strict', () => {
  it('reads the generation artifact and optional scored/mde/artifact', () => {
    const args = parseRepairReadoutArgs([
      '--generation', 'g.json', '--render', 'r.json', '--scored', '100', '--mde', '2.0', '--artifact', 'out.json',
    ]);
    expect(args).toEqual({ generation: 'g.json', render: 'r.json', scored: 100, mde: 2.0, artifact: 'out.json' });
  });

  it('defaults scored to 100, mde to 2.0, and render to absent', () => {
    const args = parseRepairReadoutArgs(['--generation', 'g.json']);
    expect(args.scored).toBe(100);
    expect(args.mde).toBe(2.0);
    expect(args.render).toBeUndefined();
  });

  it('refuses a missing value', () => {
    expect(() => parseRepairReadoutArgs(['--generation'])).toThrow(/needs a value/);
  });

  it('refuses an unknown flag', () => {
    expect(() => parseRepairReadoutArgs(['--generation', 'g', '--render', 'r', '--bogus'])).toThrow(/unknown/);
  });

  it('refuses a missing generation path', () => {
    expect(() => parseRepairReadoutArgs(['--render', 'r.json'])).toThrow(/--generation/);
  });

  it('refuses non-positive scored and non-positive mde', () => {
    expect(() => parseRepairReadoutArgs(['--generation', 'g', '--scored', '0'])).toThrow(/positive/);
    expect(() => parseRepairReadoutArgs(['--generation', 'g', '--mde', '0'])).toThrow(/positive/);
  });
});

describe('ceilingFromPair — read ceiling inputs from a committed artifact', () => {
  it('extracts judged, failed and conditioned mean from the generation arm', () => {
    const pair = { arms: { generation: {
      rows: { 0: [10, 10], 1: [8, 9], 2: [0, 7] } as const,
      render: { failedIds: ['2'] },
      means: { chart_correctness: 6.0 },
    } } };
    expect(ceilingFromPair(pair)).toEqual({ judged: 3, failed: 1, conditionedMean: 6.0 });
  });

  it('defaults a missing render block to zero failures', () => {
    const pair = { arms: { generation: { rows: { 0: [10, 10] } as const, means: { chart_correctness: 10 } } } };
    expect(ceilingFromPair(pair)).toEqual({ judged: 1, failed: 0, conditionedMean: 10 });
  });

  it('refuses a pair with no generation arm', () => {
    expect(() => ceilingFromPair({})).toThrow(/no generation arm/);
  });

  it('refuses a generation arm with no correctness mean', () => {
    expect(() => ceilingFromPair({ arms: { generation: { rows: { 0: [10, 10] } as const } } })).toThrow(/mean/);
  });
});

describe('entryRepairReadout — CLI reads the pair, prints the verdict, optionally writes an artifact', () => {
  const pair = { arms: { generation: {
    rows: { 0: [10, 10], 1: [8, 9] },
    render: { failedIds: [] },
    means: { chart_correctness: 9.0 },
  } } };

  it('does nothing when not invoked as an entry point', async () => {
    expect(await entryRepairReadout(undefined, 'file:///m.ts', () => {})).toBeUndefined();
  });

  it('prints the below-mde verdict and returns 0', async () => {
    const logs: string[] = [];
    const read = async () => JSON.stringify(pair);
    const code = await entryRepairReadout('/m.ts', 'file:///m.ts', (line) => logs.push(line), {
      argv: ['--generation', 'g.json'], read,
    });
    expect(code).toBe(0);
    expect(logs.join('\n')).toMatch(/below-mde/);
  });

  it('writes a self-describing artifact through an injected write', async () => {
    let written = '';
    await entryRepairReadout('/m.ts', 'file:///m.ts', () => {}, {
      argv: ['--generation', 'g.json', '--render', 'r.json', '--artifact', 'out.json'],
      read: async () => JSON.stringify(pair),
      write: async (_path, content) => { written = content; },
    });
    const payload = JSON.parse(written);
    expect(payload.kind).toBe('text2vis-repair-readout');
    expect(payload.instrument.generation).toBe('g.json');
    expect(payload.instrument.render).toBe('r.json');
    expect(payload.ceiling.verdict).toBe('below-mde');
  });

  it('reports code 1 on malformed arguments instead of throwing', async () => {
    const logs: string[] = [];
    const code = await entryRepairReadout('/m.ts', 'file:///m.ts', (line) => logs.push(line), {
      argv: ['--bogus'], read: async () => JSON.stringify(pair),
    });
    expect(code).toBe(1);
    expect(logs.join('\n')).toMatch(/repair readout:/);
  });

  it('uses the real filesystem read/write when no seams are injected', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-repair-'));
    const input = join(root, 'pair.json');
    const artifact = join(root, 'out', 'readout.json');
    try {
      const fs = await import('node:fs/promises');
      await fs.writeFile(input, JSON.stringify(pair));
      const logs: string[] = [];
      const code = await entryRepairReadout('/m.ts', 'file:///m.ts', (line) => logs.push(line), {
        argv: ['--generation', input, '--artifact', artifact],
      });
      expect(code).toBe(0);
      const saved = JSON.parse(readFileSync(artifact, 'utf8'));
      expect(saved.kind).toBe('text2vis-repair-readout');
      expect(saved.instrument.generation).toBe(input);
      expect(saved.instrument.render).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports code 1 when the injected read throws', async () => {
    const logs: string[] = [];
    const code = await entryRepairReadout('/m.ts', 'file:///m.ts', (line) => logs.push(line), {
      argv: ['--generation', 'missing.json'],
      read: async () => { throw new Error('file not found'); },
    });
    expect(code).toBe(1);
    expect(logs.join('\n')).toMatch(/file not found/);
  });
});
