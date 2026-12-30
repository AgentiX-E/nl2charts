import { describe, expect, it } from 'vitest';
import type { NodeHookContext, ObservabilityEvent, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { validateModel } from '../src/validate.js';
import type { MdlModel } from '../src/validate.js';

const VALID: MdlModel = {
  tables: ['orders'],
  metrics: [
    {
      name: 'revenue',
      expr: 'SUM(orders.amount)',
      table: 'orders',
      grain: ['day'],
      rationale: 'revenue is the sum of order amounts',
      additivity: 'additive',
      aliases: ['sales'],
    },
  ],
};

const INVALID: MdlModel = {
  tables: ['orders'],
  metrics: [
    { name: 'Bad Name', expr: '', table: 'missing', grain: [], rationale: '' },
    { name: 'Bad Name', expr: 'COUNT(*)', table: 'orders', grain: ['day'], rationale: 'dup' },
  ],
};

function recorder(): {
  callbacks: PipelineCallbacks;
  nodes: Record<string, unknown>[];
  traces: Record<string, unknown>[];
  validations: ObservabilityEvent[];
} {
  const nodes: Record<string, unknown>[] = [];
  const traces: Record<string, unknown>[] = [];
  const validations: ObservabilityEvent[] = [];
  const hook = (ctx: NodeHookContext, phase: 'start' | 'end') => {
    const typed = ctx as unknown as { node: string; payload: Record<string, unknown>; status?: string };
    nodes.push({
      node: typed.node,
      phase,
      payload: typed.payload,
      ...(typed.status === undefined ? {} : { status: typed.status }),
    });
  };
  return {
    nodes,
    traces,
    validations,
    callbacks: {
      trace: {
        start: (ctx) => traces.push({ phase: 'start', surface: ctx.surface }),
        end: (ctx) => traces.push({ phase: 'end', status: ctx.status }),
      },
      observe: {
        node: { 'semantic.lint': [hook], validate: [hook] },
        validation: (event) => validations.push(event),
      },
    },
  };
}

describe('validateModel observability', () => {
  it('emits semantic.lint and semantic.model validation for a valid model', () => {
    const { callbacks, nodes, traces, validations } = recorder();
    const diagnostics = validateModel(VALID, { callbacks, dimensions: { 'app.model': 'orders' } });
    expect(diagnostics).toEqual([]);
    expect(traces.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(traces[1]).toMatchObject({ status: 'ok' });
    expect(nodes.filter((entry) => entry.node === 'semantic.lint').map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(nodes.find((entry) => entry.node === 'semantic.lint' && entry.phase === 'end')?.payload).toMatchObject({
      errors: 0,
      warnings: 0,
    });
    expect(validations).toHaveLength(1);
    expect(validations[0]).toMatchObject({
      kind: 'validation',
      validator: 'semantic.model',
      target: 'semantic_model',
      ok: true,
    });
  });

  it('reports errors and warnings and refuses the trace for an invalid model', () => {
    const { callbacks, traces, validations } = recorder();
    const diagnostics = validateModel(INVALID, { callbacks });
    expect(diagnostics.some((diagnostic) => diagnostic.severity === 'error')).toBe(true);
    expect(traces[1]).toMatchObject({ status: 'refused' });
    const validation = validations.find((event) => event.kind === 'validation');
    expect(validation).toMatchObject({ validator: 'semantic.model', ok: false });
    if (validation?.kind === 'validation') {
      expect(validation.issues?.length).toBeGreaterThan(0);
    }
  });

  it('keeps the old one-argument call working with no observers', () => {
    expect(validateModel(VALID)).toEqual([]);
    expect(validateModel(INVALID).length).toBeGreaterThan(0);
  });

  it('emits validation events to a plain ObservabilityOptions observer', () => {
    const events: ObservabilityEvent[] = [];
    const diagnostics = validateModel(VALID, { observability: { onEvent: (event) => events.push(event) } });
    expect(diagnostics).toEqual([]);
    const validation = events.find((event) => event.kind === 'validation');
    expect(validation).toMatchObject({ validator: 'semantic.model', target: 'semantic_model', ok: true });
  });

  it('finishes the trace with an error status when validation itself throws', () => {
    const { callbacks, traces } = recorder();
    const broken = {
      tables: [],
      metrics: [
        {
          name: 'revenue',
          expr: 'SUM(orders.amount)',
          table: 'orders',
          grain: ['day'],
          rationale: 'revenue is the sum of order amounts',
          additivity: 'additive',
        },
      ],
    } as MdlModel;
    Object.defineProperty(broken.metrics[0] as object, 'name', {
      get() {
        throw new Error('name exploded');
      },
    });
    expect(() => validateModel(broken, { callbacks })).toThrow('name exploded');
    expect(traces.at(-1)).toMatchObject({ phase: 'end', status: 'error' });
  });
});
