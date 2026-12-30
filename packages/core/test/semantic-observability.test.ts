import { describe, expect, it } from 'vitest';
import type { NodeHookContext, ObservabilityEvent, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { compileQuery } from '../src/semantic/index.js';
import { salesModel } from '../../../eval/fixtures/semantic-model.js';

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
        start: (ctx) => traces.push({ phase: 'start', traceId: ctx.traceId, surface: ctx.surface, dimensions: ctx.dimensions }),
        end: (ctx) => traces.push({ phase: 'end', status: ctx.status }),
      },
      observe: {
        node: { 'semantic.compile': [hook], validate: [hook] },
        validation: (event) => validations.push(event),
      },
    },
  };
}

describe('compileQuery observability', () => {
  it('emits semantic.compile and semantic.query validation on success', () => {
    const { callbacks, nodes, traces, validations } = recorder();
    const compiled = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'] },
      salesModel,
      { callbacks, dimensions: { 'app.semantic': 'orders' } },
    );
    expect(compiled.statement).toContain('SELECT');
    expect(traces[0]).toMatchObject({ phase: 'start', surface: 'semantic_compile' });
    expect(traces[0]?.dimensions).toEqual({ 'app.semantic': 'orders' });
    expect(traces[1]).toMatchObject({ phase: 'end', status: 'ok' });
    expect(nodes.filter((entry) => entry.node === 'semantic.compile').map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(nodes.find((entry) => entry.node === 'semantic.compile' && entry.phase === 'end')?.payload).toMatchObject({
      ok: true,
      statementChars: compiled.statement.length,
    });
    expect(validations).toHaveLength(1);
    expect(validations[0]).toMatchObject({ validator: 'semantic.query', target: 'semantic_query', ok: true });
  });

  it('reports a refused compile through validation and trace, and keeps the error', () => {
    const { callbacks, nodes, traces, validations } = recorder();
    expect(() =>
      compileQuery({ metrics: ['ghost_metric'] }, salesModel, { callbacks }),
    ).toThrow();
    expect(traces[1]).toMatchObject({ phase: 'end', status: 'refused' });
    expect(nodes.find((entry) => entry.node === 'semantic.compile' && entry.phase === 'end')).toMatchObject({
      status: 'error',
    });
    expect(validations[0]).toMatchObject({ validator: 'semantic.query', ok: false });
  });

  it('compiles identically without options', () => {
    const plain = compileQuery({ metrics: ['revenue'] }, salesModel);
    expect(plain.target).toBe('sql');
  });
});
