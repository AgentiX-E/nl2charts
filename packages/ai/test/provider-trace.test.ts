import { describe, expect, it } from 'vitest';
import { formatTraceparent } from '@agentix-e/nl2charts-spec';
import type { ObservabilityEvent, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import { createHttpProvider } from '../src/provider.js';
import type { LlmProvider, LlmRequest } from '../src/provider.js';

function fetchReturning(body: Record<string, unknown>): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const COMPLETION = {
  model: 'served-model',
  choices: [{ message: { content: 'SELECT 1' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 12, completion_tokens: 3 },
};

describe('provider trace propagation and callbacks', () => {
  it('forwards a valid traceparent and tracestate header and drops invalid ones', async () => {
    const traceparent = formatTraceparent('a'.repeat(32), 'b'.repeat(16));
    const ok = fetchReturning(COMPLETION);
    const provider = createHttpProvider({ baseUrl: 'http://localhost', model: 'm', fetchImpl: ok.fetchImpl });
    await provider.complete({
      messages: [{ role: 'user', content: 'hi' }],
      trace: { traceparent, tracestate: 'vendor=opaque' },
    });
    const headers = ok.calls[0]?.init.headers as Record<string, string>;
    expect(headers.traceparent).toBe(traceparent);
    expect(headers.tracestate).toBe('vendor=opaque');

    const bad = fetchReturning(COMPLETION);
    const second = createHttpProvider({ baseUrl: 'http://localhost', model: 'm', fetchImpl: bad.fetchImpl });
    await second.complete({
      messages: [{ role: 'user', content: 'hi' }],
      trace: { traceparent: 'not-valid' },
    });
    expect((bad.calls[0]?.init.headers as Record<string, string>).traceparent).toBeUndefined();
  });

  it('runs a provider.call node around each call and parents transport events to it', async () => {
    const { fetchImpl } = fetchReturning(COMPLETION);
    const nodes: Record<string, unknown>[] = [];
    const events: ObservabilityEvent[] = [];
    let call = 0;
    const callbacks: PipelineCallbacks = {
      observe: {
        node: {
          'provider.call': [
            (ctx, phase) => {
              if (phase === 'start') {
                call += 1;
                nodes.push({ phase, node: ctx.node, spanId: ctx.spanId, payload: ctx.payload, traceId: ctx.traceId });
              } else {
                nodes.push({
                  phase,
                  node: ctx.node,
                  spanId: ctx.spanId,
                  status: ctx.status,
                  payload: ctx.payload,
                  traceId: ctx.traceId,
                });
              }
            },
          ],
        },
      },
    };
    const provider = createHttpProvider({
      baseUrl: 'http://localhost',
      model: 'm',
      fetchImpl,
      callbacks,
      dimensions: { 'app.tenant': 'acme' },
      observability: { onEvent: (event) => events.push(event) },
    });
    const traceparent = formatTraceparent('e'.repeat(32), 'f'.repeat(16));
    const response = await provider.complete({
      messages: [{ role: 'user', content: 'hi' }],
      purpose: 'generate',
      trace: { traceparent },
    });
    expect(response.text).toBe('SELECT 1');
    expect(call).toBe(1);
    expect(nodes.map((entry) => entry.phase)).toEqual(['start', 'end']);
    expect(nodes[0]).toMatchObject({ payload: { provider: 'http', model: 'm', purpose: 'generate' }, traceId: 'e'.repeat(32) });
    expect(nodes[1]).toMatchObject({ status: 'ok' });
    const nodeSpanId = nodes[0]?.spanId;
    expect(typeof nodeSpanId).toBe('string');
    const transports = events.filter((event) => event.kind === 'transport');
    expect(transports).toHaveLength(1);
    expect(transports[0]).toMatchObject({ traceId: 'e'.repeat(32), parentSpanId: nodeSpanId, status: 'ok' });
    expect(transports[0]?.dimensions).toEqual({ 'app.tenant': 'acme' });
  });

  it('passes LlmRequest.trace unchanged to a custom provider', async () => {
    const seen: LlmRequest[] = [];
    const custom: LlmProvider = {
      id: 'custom',
      model: 'custom-model',
      complete: async (request) => {
        seen.push(request);
        return { text: 'SELECT 1', model: 'custom-model' };
      },
    };
    const traceparent = formatTraceparent('1'.repeat(32), '2'.repeat(16));
    await custom.complete({ messages: [{ role: 'user', content: 'x' }], trace: { traceparent } });
    expect(seen[0]?.trace).toEqual({ traceparent });
  });
});
