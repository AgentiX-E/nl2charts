import { describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine } from '@agentix-e/nl2charts-core';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import type {
  GraphDbPort,
  LlmCallEvent,
  ObservabilityEvent,
  ObservabilityOptions,
  StageEvent,
} from '@agentix-e/nl2charts-spec';
import { createMcpServer } from '../src/index.js';
import { graphAskOptionsFor, graphGeneratorOptions } from '../src/graph-tools.js';
import type { GraphToolOptions } from '../src/graph-tools.js';

function fakeEngine(): Engine {
  return {
    id: 'fake',
    dialect: 'sqlite',
    streaming: false,
    async run() {
      return { columns: ['word'], rows: [{ word: 'hello' }] };
    },
    async close() {},
  };
}

function scripted(text: string): LlmProvider & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  return {
    id: 'scripted',
    model: 'scripted-1',
    requests,
    async complete(request: LlmRequest): Promise<LlmResponse> {
      requests.push(request);
      return { text, model: 'scripted-1' };
    },
  };
}

function recorder(): { events: ObservabilityEvent[]; options: ObservabilityOptions } {
  const events: ObservabilityEvent[] = [];
  return { events, options: { onEvent: (event) => events.push(event) } };
}

const SCHEMA = [
  {
    table: 'greetings',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'word', type: 'VARCHAR' },
    ],
  },
];

describe('mcp ask_question observability forwarding', () => {
  it('forwards the callbacks into the pipeline built for each question', async () => {
    const observed = recorder();
    const provider = scripted('SELECT word FROM greetings');
    const runner = createRunner({ engine: fakeEngine() });
    const server = createMcpServer({
      runner,
      ask: { provider, schema: SCHEMA, observability: observed.options },
    });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'list the greetings' } },
    });
    const result = response?.result as { content: { text: string }[]; isError?: boolean };
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as { sql?: string };
    expect(payload.sql).toBe('SELECT word FROM greetings');
    expect(provider.requests).toHaveLength(1);

    const stages = observed.events
      .filter((event): event is StageEvent => event.kind === 'stage')
      .map((event) => `${event.stage}:${event.phase}:${event.phase === 'end' ? (event.status ?? '') : ''}`);
    expect(stages).toContain('prompt:start:');
    expect(stages).toContain('prompt:end:ok');
    expect(stages).toContain('generate:start:');
    expect(stages).toContain('generate:end:ok');
    expect(stages).toContain('guard:end:ok');
    expect(stages).toContain('execute:end:ok');
    const llm = observed.events.find((event): event is LlmCallEvent => event.kind === 'llm');
    expect(llm).toMatchObject({ purpose: 'generate', provider: 'scripted', status: 'ok', chars: expect.any(Number) });
  });
});

describe('mcp graph observability forwarding', () => {
  const port: GraphDbPort = {
    name: 'memory',
    schema: {
      name: 'city',
      labels: ['City'],
      relationshipTypes: ['NEAR'],
      properties: [{ name: 'name', numeric: false }],
    },
    cypher: async () => ({ form: 'rows', columns: ['name'], rows: [['Beijing']] }),
  };

  it('puts the same callbacks on the generator and the asker options', () => {
    const observed = recorder();
    const context: GraphToolOptions = { ports: [port], provider: scripted('{}'), observability: observed.options };
    const generator = graphGeneratorOptions(context);
    expect(generator?.observability).toBe(observed.options);
    const asker = graphAskOptionsFor(context, [port]);
    expect(asker.observability).toBe(observed.options);
    expect(asker.delegate).toBeDefined();

    const plain = graphAskOptionsFor({ ports: [port], provider: scripted('{}') }, [port]);
    expect(plain.observability).toBeUndefined();
    expect(graphGeneratorOptions({ ports: [port], provider: scripted('{}') })?.observability).toBeUndefined();
    expect(graphGeneratorOptions({ ports: [] })).toBeUndefined();
  });

  it('delivers both asker stages and generator llm events to one sink', async () => {
    const observed = recorder();
    const provider = scripted(JSON.stringify({ query: 'MATCH (c:City) RETURN c.name', kind: 'TABLE' }));
    const runner = createRunner({ engine: fakeEngine() });
    const server = createMcpServer({
      runner,
      graph: { ports: [port], provider, observability: observed.options },
    });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ask_cypher', arguments: { question: 'which cities are there?' } },
    });
    const result = response?.result as { content: { text: string }[]; isError?: boolean };
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as { status?: string };
    expect(payload.status).toBe('OK');

    const stages = observed.events
      .filter((event): event is StageEvent => event.kind === 'stage')
      .map((event) => `${event.stage}:${event.phase}:${event.phase === 'end' ? (event.status ?? '') : ''}`);
    for (const expected of [
      'validate:end:ok',
      'plan:start:',
      'generate:end:ok',
      'plan:end:ok',
      'execute:end:ok',
      'classify:end:ok',
      'render:end:ok',
    ]) {
      expect(stages).toContain(expected);
    }
    const llm = observed.events.find((event): event is LlmCallEvent => event.kind === 'llm');
    expect(llm).toMatchObject({ purpose: 'plan', provider: 'scripted', status: 'ok' });
  });
});
