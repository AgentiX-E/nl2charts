import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPipeline } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, LlmRequest } from '@agentix-e/nl2charts-ai';
import type { PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { createMicrogliaPromptCallbacks } from './recall.js';

const schema = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'region', type: 'TEXT' },
    ],
  },
];

function scripted(): { provider: LlmProvider; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let index = 0;
  const responses = ['DELETE FROM orders', 'SELECT COUNT(*) AS total FROM orders'];
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'scripted-model',
    complete: async (request) => {
      requests.push({ ...request, messages: [...request.messages] });
      const text = responses[Math.min(index, responses.length - 1)] ?? '';
      index += 1;
      return { text, model: 'scripted-model' };
    },
  };
  return { provider, requests };
}

async function run(callbacks?: PipelineCallbacks): Promise<{ requests: LlmRequest[] }> {
  const { provider, requests } = scripted();
  const pipeline = createPipeline({
    provider,
    maxRepairs: 2,
    ...(callbacks === undefined ? {} : { callbacks }),
  });
  await pipeline.ask({ question: 'How many orders?', schema });
  return { requests };
}

const emptyBridge = {
  recallOnFailure: async () => undefined,
  recallForReason: async () => undefined,
};

function turnBytes(requests: LlmRequest[], turn: number): string {
  return requests[turn]?.messages.map((message) => `${message.role}:${message.content}`).join('\n---\n') ?? '';
}

describe('microglia prompt callbacks keep prompt bytes stable when memory is silent', () => {
  it('leaves both turns byte-identical for absent, empty, throwing and timed-out repair hints', async () => {
    const baseline = await run();
    expect(baseline.requests).toHaveLength(2);
    const baselineFirst = turnBytes(baseline.requests, 0);
    const baselineRepair = turnBytes(baseline.requests, 1);

    const silent = createMicrogliaPromptCallbacks(emptyBridge);
    const emptyRun = await run(silent);
    expect(turnBytes(emptyRun.requests, 0)).toBe(baselineFirst);
    expect(turnBytes(emptyRun.requests, 1)).toBe(baselineRepair);

    const whitespace = createMicrogliaPromptCallbacks({
      recallOnFailure: async () => '   ',
      recallForReason: async () => undefined,
    });
    expect(turnBytes((await run(whitespace)).requests, 1)).toBe(baselineRepair);

    const throwing = createMicrogliaPromptCallbacks({
      recallOnFailure: async () => {
        throw new Error('recall offline');
      },
      recallForReason: async () => undefined,
    });
    expect(turnBytes((await run(throwing)).requests, 1)).toBe(baselineRepair);

    const hanging = createMicrogliaPromptCallbacks({
      recallOnFailure: () => new Promise<string | undefined>(() => {}),
      recallForReason: async () => undefined,
    });
    const timedOut = await run({ ...hanging, timeoutMs: 15 });
    expect(timedOut.requests).toHaveLength(2);
    expect(turnBytes(timedOut.requests, 1)).toBe(baselineRepair);

    // The prompts carried no memory heading when the hint was absent.
    expect(baselineRepair).not.toContain('## ');
    expect(baselineRepair).not.toContain('<microglia-knowledge');
  });

  it('installs no pre-answer callback by default and keeps the first prompt unchanged when enabled empty or slow', async () => {
    const baseline = await run();
    const baselineFirst = turnBytes(baseline.requests, 0);

    const disabled = createMicrogliaPromptCallbacks(emptyBridge);
    expect(disabled).not.toHaveProperty('prompt');
    expect(turnBytes((await run(disabled)).requests, 0)).toBe(baselineFirst);

    const enabledEmpty = createMicrogliaPromptCallbacks(emptyBridge, { promptAugment: true });
    expect(enabledEmpty).toHaveProperty('prompt');
    expect(turnBytes((await run(enabledEmpty)).requests, 0)).toBe(baselineFirst);

    const enabledSlow = createMicrogliaPromptCallbacks(
      { ...emptyBridge, recallForReason: () => new Promise<string | undefined>(() => {}) },
      { promptAugment: true },
    );
    const slow = await run({ ...enabledSlow, timeoutMs: 15 });
    expect(slow.requests).toHaveLength(2);
    expect(turnBytes(slow.requests, 0)).toBe(baselineFirst);

    const enabledThrowing = createMicrogliaPromptCallbacks(
      {
        ...emptyBridge,
        recallForReason: async () => {
          throw new Error('augment offline');
        },
      },
      { promptAugment: true },
    );
    expect(turnBytes((await run(enabledThrowing)).requests, 0)).toBe(baselineFirst);
  });

  it('renders a recalled pack as a quoted block only when prompt augmentation is explicitly enabled', async () => {
    const baseline = await run();
    const pack = 'Use net_revenue for revenue net of tax.\nDo not sum refunds.';
    const enabled = createMicrogliaPromptCallbacks(
      {
        recallOnFailure: async () => undefined,
        recallForReason: async () => pack,
      },
      { promptAugment: true },
    );
    const augmented = await run({ ...enabled, timeoutMs: 500 });
    expect(augmented.requests).toHaveLength(2);
    const first = turnBytes(augmented.requests, 0);
    expect(first).not.toBe(turnBytes(baseline.requests, 0));
    expect(first).toContain('## Recalled context\n\n> Use net_revenue for revenue net of tax.\n> Do not sum refunds.');
    // The augmented block belongs to the first prompt the repair turn carries in its history.
    expect(turnBytes(augmented.requests, 1)).toContain('## Recalled context');
    expect(turnBytes(baseline.requests, 1)).not.toContain('## Recalled context');
  });
});

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) found.push(path);
  }
  return found;
}

describe('product packages carry no microglia dependency or vocabulary', () => {
  it('keeps every published package free of microglia imports and dependencies', () => {
    const packages = resolve(process.cwd(), 'packages');
    const packageDirs = readdirSync(packages, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(packageDirs.length).toBeGreaterThanOrEqual(11);
    for (const name of packageDirs) {
      const manifest = readFileSync(join(packages, name, 'package.json'), 'utf8');
      expect(manifest).not.toMatch(/microglia/i);
      expect(manifest).not.toContain('@agentix-e/microglia');
      const src = join(packages, name, 'src');
      for (const file of sourceFiles(src)) {
        const text = readFileSync(file, 'utf8');
        expect(`${file}:${/(?:@agentix-e\/microglia|from\s+['"]microglia)/i.test(text)}`).toBe(`${file}:false`);
        expect(`${file}:${/microglia/i.test(text)}`).toBe(`${file}:false`);
      }
    }
  });
});
