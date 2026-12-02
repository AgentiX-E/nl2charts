/**
 * Red-first contract for wiring the reverse-ablation mechanisms into the runner (round 256).
 *
 * Round 255 shipped `ablatePrompt` as an offline pure function, but the paid `generate.ts` entry
 * still hard-coded `buildGenerationPrompt(row.question, row.data)`. Dispatching a "no-goal" arm
 * under that code would silently re-buy the full prompt three times and report a zero delta — a
 * paid no-op dressed as an ablation. This file pins the seam that makes a mechanism variant a real,
 * distinct prompt the runner can put on the wire.
 *
 * Properties:
 *   1. `buildAblatedPrompt` byte-exactly removes one named mechanism from a real generated prompt;
 *   2. `parseGenerateArgs` accepts `--ablate <mechanism>` and rejects anything not prompt-layer;
 *   3. `generateArm` sends the ablated prompt to the provider and records the variant in its report;
 *   4. the runner transform and the offline pricer stay in lockstep (one constant source).
 */
import { describe, expect, it } from 'vitest';
import {
  buildAblatedPrompt,
  buildGenerationPrompt,
  generateArm,
  parseGenerateArgs,
  type AblationMechanism,
} from '../eval/text2vis/generate.js';
import { ablatePrompt } from '../eval/text2vis/generation-ablation.js';

const Q = 'Show total revenue by region as a bar chart.';
const DATA = 'Region,Revenue\nNorth,120\nSouth,95\nEast,140';
const FULL = buildGenerationPrompt(Q, DATA);

describe('buildAblatedPrompt — the runner-side transform', () => {
  it('returns the full prompt byte-identically with no mechanism removed', () => {
    expect(buildAblatedPrompt(FULL, [])).toEqual(FULL);
  });

  it('removes the goal/plan sentence and leaves the user turn intact', () => {
    const ablated = buildAblatedPrompt(FULL, ['goal']);
    expect(ablated.system).not.toContain('brief plan');
    expect(ablated.system).toContain('matplotlib');
    expect(ablated.user).toBe(FULL.user);
  });

  it('withholds the verbatim CSV but keeps the question', () => {
    const ablated = buildAblatedPrompt(FULL, ['data']);
    expect(ablated.user).toContain(Q);
    expect(ablated.user).not.toContain('North,120');
    expect(ablated.user).toMatch(/not provided|withheld|unavailable/i);
  });

  it('removes the scaffold contract from the system turn', () => {
    const ablated = buildAblatedPrompt(FULL, ['scaffold']);
    expect(ablated.system).not.toContain('plt.show()');
    expect(ablated.system).not.toContain('```python');
    expect(ablated.user).toBe(FULL.user);
  });

  it('refuses a base prompt whose expected sentence moved, instead of a silent no-op', () => {
    expect(() => buildAblatedPrompt({ system: 'renamed', user: FULL.user }, ['goal'])).toThrow(/goal sentence moved/);
    expect(() => buildAblatedPrompt({ system: 'Use matplotlib. end with show().', user: FULL.user }, ['scaffold'])).toThrow(/scaffold contract moved/);
    expect(() => buildAblatedPrompt({ system: FULL.system, user: 'Question only' }, ['data'])).toThrow(/data block moved/);
  });

  it('is deterministic', () => {
    expect(buildAblatedPrompt(FULL, ['goal', 'data'])).toEqual(buildAblatedPrompt(FULL, ['goal', 'data']));
  });
});

describe('runner and offline pricer share one transform', () => {
  for (const mechanism of ['goal', 'data', 'scaffold'] as const) {
    it(`${mechanism}: buildAblatedPrompt equals ablatePrompt`, () => {
      const viaRunner = buildAblatedPrompt(buildGenerationPrompt(Q, DATA), [mechanism]);
      const viaPricer = ablatePrompt(Q, DATA, [mechanism]);
      expect(viaRunner).toEqual(viaPricer);
    });
  }
});

describe('--ablate argument', () => {
  it('parses a prompt-layer mechanism and defaults to full when omitted', () => {
    expect(parseGenerateArgs(['--artifact', 'x.json', '--ablate', 'goal'])).toEqual({ artifact: 'x.json', ablate: 'goal' });
    expect(parseGenerateArgs(['--artifact', 'x.json'])).toEqual({ artifact: 'x.json' });
  });

  it('rejects guard (runtime, not prompt-layer) and unknown values', () => {
    expect(() => parseGenerateArgs(['--artifact', 'x', '--ablate', 'guard'])).toThrow(/--ablate/);
    expect(() => parseGenerateArgs(['--artifact', 'x', '--ablate', 'bogus'])).toThrow(/--ablate/);
    expect(() => parseGenerateArgs(['--artifact', 'x', '--ablate'])).toThrow(/needs a value/);
  });
});

describe('generateArm with an ablated mechanism', () => {
  const rows = [{ id: '0', question: Q, label: 'Bar Chart', data: DATA }];

  it('sends the ablated prompt to the provider and records the variant', async () => {
    let seenSystem = '';
    const provider = {
      model: 'replay-chat',
      async complete(request: { messages: readonly { readonly role: string; readonly content: string }[] }) {
        seenSystem = request.messages.find((m) => m.role === 'system')?.content ?? '';
        return { text: '```python\nimport matplotlib.pyplot as plt\nplt.show()\n```' };
      },
    };
    const report = await generateArm(provider, rows, { ablate: 'goal' as AblationMechanism });
    expect(seenSystem).not.toContain('brief plan');
    expect(seenSystem).toContain('matplotlib');
    expect(report.ablated).toBe('goal');
  });

  it('records "full" when no mechanism is ablated', async () => {
    const provider = {
      model: 'replay-chat',
      async complete() { return { text: '```python\nimport matplotlib.pyplot as plt\nplt.show()\n```' }; },
    };
    const report = await generateArm(provider, rows, {});
    expect(report.ablated).toBe('full');
  });
});

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entryGenerate } from '../eval/text2vis/generate.js';

describe('entryGenerate --ablate end to end', () => {
  const ENTRY = resolve('eval/text2vis/generate.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;
  const rows = [{ id: '0', question: Q, label: 'Bar Chart', data: DATA }];

  it('writes the variant label into the artifact and sends the ablated prompt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-ablate-'));
    const artifact = join(root, 'gen.json');
    let seenSystem = '';
    const provider = {
      model: 'replay-chat',
      async complete(request: { messages: readonly { readonly role: string; readonly content: string }[] }) {
        seenSystem = request.messages.find((m) => m.role === 'system')?.content ?? '';
        return { text: '```python\nimport matplotlib.pyplot as plt\nplt.show()\n```' };
      },
    };
    try {
      const code = await entryGenerate(ENTRY, MODULE_URL, () => {}, {
        argv: ['--artifact', artifact, '--ablate', 'scaffold'],
        rows,
        provider,
      });
      expect(code).toBe(0);
      const saved = JSON.parse(readFileSync(artifact, 'utf8')) as { ablated: string };
      expect(saved.ablated).toBe('scaffold');
      expect(seenSystem).not.toContain('plt.show()');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('generate workflow wires the ablation variant end to end', () => {
  const workflow = readFileSync(resolve('.', '.github/workflows/text2vis-generate.yml'), 'utf8');
  const commands = workflow.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');

  it('declares ablate as a prompt-layer choice, excluding the runtime guard', () => {
    expect(workflow).toMatch(/ablate:/);
    for (const mechanism of ['goal', 'data', 'scaffold']) {
      expect(commands).toContain(mechanism);
    }
    expect(commands).toMatch(/options:[\s\S]*none[\s\S]*goal[\s\S]*data[\s\S]*scaffold/);
  });

  it('forwards --ablate to the generate command', () => {
    expect(commands).toContain('--ablate');
  });

  it('separates each variant in the cache key and the uploaded artifact name', () => {
    // Without a variant in the key, three dispatches on one commit share a judge cache and a upload
    // name; the readings would overwrite each other and the ablation could not be reconstructed.
    expect(commands).toContain('steps.variant.outputs.slug');
    expect(commands).toMatch(/name: text2vis-generate-\$\{\{ steps\.variant\.outputs\.slug \}\}/);
  });
});
