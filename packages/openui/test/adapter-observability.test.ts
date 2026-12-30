import { describe, expect, it } from 'vitest';
import type { NodeHookContext, ObservabilityEvent, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { compileChart } from '../src/adapter.js';

const ROWS = [
  { year: '2019', population: 2154 },
  { year: '2020', population: 2300 },
  { year: '2021', population: 2424 },
];

function recorder(): {
  callbacks: PipelineCallbacks;
  nodes: Record<string, unknown>[];
  traces: Record<string, unknown>[];
  validations: Record<string, unknown>[];
} {
  const nodes: Record<string, unknown>[] = [];
  const traces: Record<string, unknown>[] = [];
  const validations: Record<string, unknown>[] = [];
  const hook = (ctx: NodeHookContext, phase: 'start' | 'end') => {
    const typed = ctx as unknown as { node: string; payload: Record<string, unknown>; status?: string; spanId: string };
    nodes.push({ node: typed.node, phase, payload: typed.payload, ...(typed.status === undefined ? {} : { status: typed.status }) });
  };
  const callbacks: PipelineCallbacks = {
    trace: {
      start: (ctx) => traces.push({ phase: 'start', traceId: ctx.traceId, surface: ctx.surface, dimensions: ctx.dimensions }),
      end: (ctx) => traces.push({ phase: 'end', status: ctx.status }),
    },
    observe: {
      node: {
        'chart.recommend': [hook],
        'chart.lint': [hook],
        'chart.render': [hook],
        validate: [hook],
      },
      validation: (event) => validations.push(event as unknown as Record<string, unknown>),
      result: (ctx) => traces.push({ phase: 'result', traceId: ctx.traceId }),
    },
  };
  return { callbacks, nodes, traces, validations };
}

describe('compileChart observability and callbacks', () => {
  it('emits trace, chart nodes and validation events with dimensions', () => {
    const { callbacks, nodes, traces, validations } = recorder();
    const events: ObservabilityEvent[] = [];
    const compiled = compileChart({
      question: 'how did population change over the years?',
      rows: ROWS,
      callbacks,
      dimensions: { 'app.chart': 'inline' },
      observability: { onEvent: (event) => events.push(event) },
    });
    expect(compiled.mark).toBe('line');
    expect(traces[0]).toMatchObject({ phase: 'start', surface: 'chart_compile' });
    expect(traces[0]?.dimensions).toEqual({ 'app.chart': 'inline' });
    expect(traces[1]).toMatchObject({ phase: 'end', status: 'ok' });
    expect(traces.map((entry) => entry.phase)).toContain('result');
    for (const node of ['chart.recommend', 'chart.lint', 'chart.render']) {
      expect(nodes.filter((entry) => entry.node === node).map((entry) => entry.phase)).toEqual(['start', 'end']);
    }
    expect(nodes.find((entry) => entry.node === 'chart.lint' && entry.phase === 'end')?.payload).toMatchObject({
      lintCount: expect.any(Number),
    });
    expect(validations.map((event) => `${String(event.validator)}:${String(event.ok)}`)).toEqual([
      'chart.ir:true',
      'chart.renderable:true',
    ]);
    expect(events.some((event) => event.kind === 'trace')).toBe(true);
    expect(events.filter((event) => event.kind === 'validation')).toHaveLength(2);
  });

  it('ends the trace as refused when the result set is empty and emits nothing unconfigured', () => {
    const { callbacks, traces } = recorder();
    expect(() => compileChart({ question: 'x', rows: [], callbacks })).toThrow();
    expect(traces.find((entry) => entry.phase === 'end')).toMatchObject({
      status: 'refused',
    });
    const plain = compileChart({ question: 'how did population change over the years?', rows: ROWS });
    expect(plain.mark).toBe('line');
  });
});
