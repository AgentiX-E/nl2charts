import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import {
  ARM,
  COMPLETION_ALLOWANCE,
  DEFAULT_CAP_CNY,
  DEFAULT_CONCURRENCY,
  DEFAULT_MODEL,
  DEFAULT_OUT,
  GRAPH_QUESTIONS,
  KIND,
  OFFICIAL_PROMPT_TEMPLATE,
  OUTCOMES,
  PROMPT_ID,
  SAFETY_MULTIPLE,
  SCHEMA_VERSION,
  TEMPERATURE,
  TOTAL,
  cleanOfficialReply,
  countOutcomes,
  estimateOfficialCny,
  graphCapFor,
  main,
  mergeOfficialReports,
  officialPrompt,
  officialSchemaString,
  parseArgs,
  resolveProvider,
  resolveTransport,
  roundFour,
  runCli,
  runOfficialGraph,
} from '../eval/graph/official-protocol.js';
import type {
  OfficialCase,
  OfficialProtocol,
  OfficialReport,
  OfficialTokens,
} from '../eval/graph/official-protocol.js';
import { CYPHERBENCH_GRAPHS } from '../eval/graph/cypherbench.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import { Neo4jError } from '../eval/graph/neo4j.js';
import type { Neo4jRow } from '../eval/graph/neo4j.js';

const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SCHEMA_OBJECT = {
  name: 'mini',
  entities: [
    { label: 'Beta', description: null, properties: { zeta: 'int', alpha: 'str' } },
    { label: 'Alpha', description: 'ignored' },
    { label: 'Café', properties: { b: 'float' } },
    { label: 'Alpha', description: null, properties: { a: 'str' } },
  ],
  relations: [
    { label: 'REL_B', subj_label: 'Beta', obj_label: 'Alpha', properties: { y: 'str', a: 'int' } },
    { label: 'REL_A', subj_label: 'Beta', obj_label: 'Alpha' },
    { label: 'REL_A', subj_label: 'Alpha', obj_label: 'Beta' },
    { label: 'REL_A', subj_label: 'Alpha', obj_label: 'Gamma' },
    { label: 'REL_A', subj_label: 'Beta', obj_label: 'Alpha' },
  ],
};

const SCHEMA_TEXT = JSON.stringify(SCHEMA_OBJECT);

const EXPECTED_SCHEMA = `{
  "name": "mini",
  "entities": [
    {
      "label": "Alpha",
      "properties": {
        "name": "str"
      }
    },
    {
      "label": "Alpha",
      "properties": {
        "a": "str",
        "name": "str"
      }
    },
    {
      "label": "Beta",
      "properties": {
        "alpha": "str",
        "name": "str",
        "zeta": "int"
      }
    },
    {
      "label": "Caf\\u00e9",
      "properties": {
        "b": "float",
        "name": "str"
      }
    }
  ],
  "relations": [
    {
      "label": "REL_A",
      "subj_label": "Alpha",
      "obj_label": "Beta",
      "properties": {}
    },
    {
      "label": "REL_A",
      "subj_label": "Alpha",
      "obj_label": "Gamma",
      "properties": {}
    },
    {
      "label": "REL_A",
      "subj_label": "Beta",
      "obj_label": "Alpha",
      "properties": {}
    },
    {
      "label": "REL_A",
      "subj_label": "Beta",
      "obj_label": "Alpha",
      "properties": {}
    },
    {
      "label": "REL_B",
      "subj_label": "Beta",
      "obj_label": "Alpha",
      "properties": {
        "a": "int",
        "y": "str"
      }
    }
  ]
}`;

function flightCases(count = 189): CypherBenchCase[] {
  return Array.from({ length: count }, (_, index) => {
    return {
      qid: `q${index}`,
      graph: 'flight_accident' as const,
      question: `Question ${index}`,
      gold: index === 5 ? 'MATCH (n) RETURN n ORDER BY n.x' : 'MATCH (n) RETURN n',
      answer: [[1]],
    };
  });
}

function corpusOf(cases: readonly CypherBenchCase[]): CypherBenchCorpus {
  return { cases, byGraph: new Map([['flight_accident', cases.length]]) };
}

function rowsOf(cellsList: readonly (readonly unknown[])[]): Neo4jRow[] {
  return cellsList.map((cells) => ({ columns: [], cells }));
}

function fakeProvider(handler: (request: LlmRequest) => Promise<LlmResponse> | LlmResponse): LlmProvider {
  return { id: 'fake', model: 'deepseek-chat', complete: async (request) => handler(request) } as LlmProvider;
}

function response(text: string, usage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number }): LlmResponse {
  return { text, model: 'deepseek-chat', ...(usage === undefined ? {} : { usage }) } as LlmResponse;
}

interface ProtocolFixtureOptions {
  readonly schemaVersion?: number;
  readonly kind?: string;
  readonly graph?: CypherBenchGraph;
  readonly total?: number;
  readonly caseCount?: number;
  readonly passed?: number;
  readonly outcomes?: { passed: number; wrong: number; engineError: number; empty: number };
  readonly tokens?: OfficialTokens;
  readonly costCny?: number;
  readonly gate?: { allowed: boolean; capCny: number; reason?: string };
  readonly protocol?: OfficialProtocol;
  readonly failureAt?: number;
}

function testProtocol(overrides: Partial<OfficialProtocol> = {}): OfficialProtocol {
  return {
    promptId: PROMPT_ID,
    promptTemplate: OFFICIAL_PROMPT_TEMPLATE,
    schemaFormat: 'official-json',
    model: DEFAULT_MODEL,
    temperature: TEMPERATURE,
    samples: 1,
    maxTokens: null,
    exemplars: 0,
    retries: 0,
    repairs: 0,
    engine: 'neo4j',
    ...overrides,
  };
}

function makeShard(graph: CypherBenchGraph, options: ProtocolFixtureOptions = {}): OfficialReport {
  const total = options.total ?? GRAPH_QUESTIONS[graph];
  const caseCount = options.caseCount ?? GRAPH_QUESTIONS[graph];
  const cases: OfficialCase[] = Array.from({ length: caseCount }, (_, index) => ({
    qid: `${graph}-${index}`,
    outcome: index === options.failureAt ? 'wrong' : 'passed',
  }));
  const outcomes = options.outcomes ?? countOutcomes(cases);
  const tokens = options.tokens ?? { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 0 };
  const passed = options.passed ?? outcomes.passed;
  return {
    schemaVersion: options.schemaVersion ?? SCHEMA_VERSION,
    kind: options.kind ?? KIND,
    arm: ARM,
    protocol: options.protocol ?? testProtocol(),
    graph: options.graph ?? graph,
    total,
    passed,
    accuracy: passed / total,
    accuracyPercent: (passed / total) * 100,
    outcomes,
    tokens,
    costCny: options.costCny ?? 0.001,
    estimateCny: 0.001,
    safetyEstimateCny: 0.0015,
    gate: options.gate ?? { allowed: true, capCny: graphCapFor(graph) },
    cases,
  };
}

function sevenShards(options: (graph: CypherBenchGraph) => ProtocolFixtureOptions = () => ({})): OfficialReport[] {
  return CYPHERBENCH_GRAPHS.map((graph) => makeShard(graph, options(graph)));
}

describe('official schema serialization and prompt', () => {
  it('matches the released PropertyGraphSchema.to_str output byte for byte', () => {
    expect(officialSchemaString(SCHEMA_TEXT)).toBe(EXPECTED_SCHEMA);
  });

  it('matches the released prompt template', () => {
    expect(OFFICIAL_PROMPT_TEMPLATE.split('\n')).toHaveLength(11);
    expect(OFFICIAL_PROMPT_TEMPLATE.endsWith('Cypher: ')).toBe(true);
    expect(officialPrompt('SCHEMA', 'Question 7')).toBe(
      `${OFFICIAL_PROMPT_TEMPLATE.replace('{schema}', 'SCHEMA').replace('{question}', 'Question 7')}`,
    );
    const tricky = officialPrompt('schema $& $1', 'what is $& {x}?');
    expect(tricky).toContain('schema $& $1');
    expect(tricky).toContain('what is $& {x}?');
  });

  it('rejects malformed schemas with a named error', () => {
    expect(() => officialSchemaString('{')).toThrow(/schema is not JSON/);
    expect(() => officialSchemaString('[]')).toThrow(/schema: expected an object/);
    expect(() => officialSchemaString('null')).toThrow(/schema: expected an object/);
    expect(() => officialSchemaString(JSON.stringify({ entities: [], relations: [] }))).toThrow(/schema.name/);
    expect(() => officialSchemaString(JSON.stringify({ name: 'x', relations: [] }))).toThrow(/schema.entities/);
    expect(() => officialSchemaString(JSON.stringify({ name: 'x', entities: [] }))).toThrow(/schema.relations/);
    expect(() => officialSchemaString(JSON.stringify({ name: 'x', entities: [1], relations: [] }))).toThrow(/schema.entities\[0\]/);
    expect(() => officialSchemaString(JSON.stringify({ name: 'x', entities: [{}], relations: [] }))).toThrow(/schema.entities\[0\].label/);
    expect(() =>
      officialSchemaString(JSON.stringify({ name: 'x', entities: [{ label: 'A', properties: [] }], relations: [] })),
    ).toThrow(/schema.entities\[0\].properties/);
    expect(() =>
      officialSchemaString(JSON.stringify({ name: 'x', entities: [{ label: 'A', properties: { a: 1 } }], relations: [] })),
    ).toThrow(/schema.entities\[0\].properties.a/);
    expect(() =>
      officialSchemaString(JSON.stringify({ name: 'x', entities: [], relations: [1] })),
    ).toThrow(/schema.relations\[0\]/);
    expect(() =>
      officialSchemaString(JSON.stringify({ name: 'x', entities: [], relations: [{}] })),
    ).toThrow(/schema.relations\[0\].label/);
    expect(() =>
      officialSchemaString(JSON.stringify({ name: 'x', entities: [], relations: [{ label: 'R' }] })),
    ).toThrow(/schema.relations\[0\].subj_label/);
    expect(() =>
      officialSchemaString(JSON.stringify({ name: 'x', entities: [], relations: [{ label: 'R', subj_label: 'A' }] })),
    ).toThrow(/schema.relations\[0\].obj_label/);
    expect(() =>
      officialSchemaString(
        JSON.stringify({ name: 'x', entities: [], relations: [{ label: 'R', subj_label: 'A', obj_label: 'B', properties: { p: 2 } }] }),
      ),
    ).toThrow(/schema.relations\[0\].properties.p/);
  });

  it('cleans replies the way the released baseline does', () => {
    expect(cleanOfficialReply('  MATCH (n) RETURN n  ')).toBe('MATCH (n) RETURN n');
    expect(cleanOfficialReply('```cypher\nMATCH (n) RETURN n\n```')).toBe('MATCH (n) RETURN n');
    expect(cleanOfficialReply('MATCH (n) RETURN n\n```\nexplanation')).toBe('MATCH (n) RETURN n');
    expect(cleanOfficialReply('```MATCH (n) RETURN n```')).toBe('MATCH (n) RETURN n```');
    expect(cleanOfficialReply('   ')).toBe('');
  });
});

describe('official protocol accounting helpers', () => {
  it('allocates the pool cap across the seven graphs by question count', () => {
    expect(graphCapFor('flight_accident')).toBe(0.8049);
    expect(graphCapFor('politics')).toBe(1.6609);
    expect(graphCapFor('movie', 8)).toBe(1.3662);
    const pooled = CYPHERBENCH_GRAPHS.reduce((sum, graph) => sum + graphCapFor(graph), 0);
    expect(pooled).toBeLessThanOrEqual(DEFAULT_CAP_CNY);
    expect(pooled).toBeGreaterThan(DEFAULT_CAP_CNY - 0.01);
  });

  it('prices the pre-call estimate at miss rates with the completion allowance', () => {
    expect(estimateOfficialCny('deepseek-chat', 4000, 0)).toBe(0);
    expect(estimateOfficialCny('no-such-model', 4000, 2)).toBeUndefined();
    const estimate = estimateOfficialCny('deepseek-chat', 4000, 2) as number;
    expect(estimate).toBeCloseTo((1000 * 2 + 2 * COMPLETION_ALLOWANCE * 8) / 1_000_000, 12);
    expect(SAFETY_MULTIPLE).toBe(1.5);
    expect(roundFour(0.123456)).toBe(0.1235);
  });

  it('counts all four outcomes', () => {
    const cases: OfficialCase[] = [
      { qid: 'a', outcome: 'passed' },
      { qid: 'b', outcome: 'wrong' },
      { qid: 'c', outcome: 'engine-error' },
      { qid: 'd', outcome: 'empty' },
    ];
    expect(countOutcomes(cases)).toEqual({ passed: 1, wrong: 1, engineError: 1, empty: 1 });
    expect(OUTCOMES).toEqual(['passed', 'wrong', 'engine-error', 'empty']);
  });
});

describe('running one graph under the official protocol', () => {
  function behaviorProvider(calls: { count: number }, usageMode: 'normal' | 'absent' = 'normal'): LlmProvider {
    return fakeProvider((request) => {
      calls.count += 1;
      const content = request.messages[0]?.content ?? '';
      const match = /Question (\d+)/.exec(content);
      const index = match === null ? -1 : Number(match[1]);
      const text =
        index === 1
          ? 'WRONG_QUERY'
          : index === 2
            ? 'ENGINE_ERROR_QUERY'
            : index === 3
              ? '   '
              : index === 4
                ? 'STRING_ERROR_QUERY'
                : index === 5
                  ? 'ORDER_QUERY'
                  : index === 6
                    ? 'BAG_QUERY'
                    : 'MATCH (n) RETURN n';
      if (usageMode === 'absent') return response(text);
      // q10 omits cachedPromptTokens to exercise the undefined fallback.
      return response(
        text,
        index === 10
          ? { promptTokens: 100, completionTokens: 10 }
          : { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 2 },
      );
    });
  }

  function behaviorTransport(calls: { count: number }): { run: (cypher: string) => Promise<Neo4jRow[]> } {
    return {
      async run(cypher: string): Promise<Neo4jRow[]> {
        calls.count += 1;
        if (cypher === 'WRONG_QUERY') return rowsOf([[2]]);
        if (cypher === 'ENGINE_ERROR_QUERY') throw new Neo4jError('Neo.ClientError.Statement.SyntaxError', 'bad query');
        if (cypher === 'STRING_ERROR_QUERY') throw 'boom';
        if (cypher === 'ORDER_QUERY' || cypher === 'BAG_QUERY') return rowsOf([[2], [1]]);
        return rowsOf([[1]]);
      },
    };
  }

  it('runs one call per question and classifies every outcome', async () => {
    const providerCalls = { count: 0 };
    const transportCalls = { count: 0 };
    const log = vi.fn();
    const report = await runOfficialGraph({
      graph: 'flight_accident',
      corpus: corpusOf(flightCases().map((item) => (item.qid === 'q5' || item.qid === 'q6' ? { ...item, answer: [[1], [2]] } : item))),
      schemaText: SCHEMA_TEXT,
      model: DEFAULT_MODEL,
      provider: behaviorProvider(providerCalls),
      transport: behaviorTransport(transportCalls),
      concurrency: 2,
      log,
    });
    expect(providerCalls.count).toBe(189);
    // Every question that returned a statement is executed once; the blank reply is not executed.
    expect(transportCalls.count).toBe(188);
    expect(report.graph).toBe('flight_accident');
    expect(report.total).toBe(189);
    expect(report.passed).toBe(184);
    expect(report.outcomes).toEqual({ passed: 184, wrong: 2, engineError: 2, empty: 1 });
    expect(report.accuracy).toBeCloseTo(184 / 189, 12);
    expect(report.accuracyPercent).toBeCloseTo((184 / 189) * 100, 10);
    expect(report.tokens).toEqual({ promptTokens: 18_900, completionTokens: 1_890, cachedPromptTokens: 376 });
    expect(report.costCny).toBe(0.0522);
    expect(report.gate).toEqual({ allowed: true, capCny: graphCapFor('flight_accident') });
    expect(report.protocol).toMatchObject({
      promptId: PROMPT_ID,
      schemaFormat: 'official-json',
      model: DEFAULT_MODEL,
      temperature: 0,
      samples: 1,
      maxTokens: null,
      exemplars: 0,
      retries: 0,
      repairs: 0,
      engine: 'neo4j',
    });
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('q0')).toEqual({ qid: 'q0', outcome: 'passed', query: 'MATCH (n) RETURN n' });
    expect(byQid.get('q1')).toEqual({ qid: 'q1', outcome: 'wrong', query: 'WRONG_QUERY' });
    expect(byQid.get('q2')).toEqual({
      qid: 'q2',
      outcome: 'engine-error',
      query: 'ENGINE_ERROR_QUERY',
      error: 'bad query',
    });
    expect(byQid.get('q3')).toEqual({ qid: 'q3', outcome: 'empty' });
    expect(byQid.get('q4')).toEqual({ qid: 'q4', outcome: 'engine-error', query: 'STRING_ERROR_QUERY', error: 'boom' });
    expect(byQid.get('q5')).toEqual({ qid: 'q5', outcome: 'wrong', query: 'ORDER_QUERY' });
    expect(byQid.get('q6')).toEqual({ qid: 'q6', outcome: 'passed', query: 'BAG_QUERY' });
    expect(log).toHaveBeenCalledWith('flight_accident: 184/189 = 97.35% EX, cost ¥0.052 of ¥0.805');
  });

  it('uses the documented defaults when concurrency, cap and log are omitted', async () => {
    const observed: LlmRequest[] = [];
    const report = await runOfficialGraph({
      graph: 'flight_accident',
      corpus: corpusOf(flightCases()),
      schemaText: SCHEMA_TEXT,
      model: DEFAULT_MODEL,
      provider: fakeProvider((request) => {
        observed.push(request);
        return response('MATCH (n) RETURN n', { promptTokens: 1, completionTokens: 1 });
      }),
      transport: { run: async () => rowsOf([[1]]) },
    });
    expect(report.passed).toBe(189);
    expect(observed).toHaveLength(189);
    expect(observed[0]?.messages).toHaveLength(1);
    expect(observed[0]?.messages[0]?.role).toBe('user');
    expect(observed[0]?.temperature).toBe(0);
    expect(observed[0]?.messages[0]?.content.startsWith('Translate the question to Cypher query based on the schema of a Neo4j knowledge graph.\n')).toBe(true);
    expect(observed[0]?.messages[0]?.content).toContain(EXPECTED_SCHEMA);
    expect(observed[0]?.messages[0]?.content.endsWith('\n\nQuestion: Question 0\nCypher: ')).toBe(true);
    expect(report.gate.capCny).toBe(graphCapFor('flight_accident'));
    expect(DEFAULT_CONCURRENCY).toBe(4);
  });

  it('records zero tokens when the provider reports no usage', async () => {
    const calls = { count: 0 };
    const report = await runOfficialGraph({
      graph: 'flight_accident',
      corpus: corpusOf(flightCases()),
      schemaText: SCHEMA_TEXT,
      model: DEFAULT_MODEL,
      provider: behaviorProvider(calls, 'absent'),
      transport: behaviorTransport(calls),
    });
    expect(report.tokens).toEqual({ promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 });
    expect(report.costCny).toBe(0);
    expect(report.gate.allowed).toBe(true);
  });

  it('marks the graph over budget when measured cost exceeds its allocation', async () => {
    const providerCalls = { count: 0 };
    const report = await runOfficialGraph({
      graph: 'flight_accident',
      corpus: corpusOf(flightCases()),
      schemaText: SCHEMA_TEXT,
      model: DEFAULT_MODEL,
      provider: fakeProvider(() => {
        providerCalls.count += 1;
        return response('MATCH (n) RETURN n', { promptTokens: 100_000, completionTokens: 10_000 });
      }),
      transport: { run: async () => rowsOf([[1]]) },
    });
    expect(providerCalls.count).toBe(189);
    expect(report.gate.allowed).toBe(false);
    expect(report.gate.reason).toContain('exceeds the graph allocation');
    expect(report.costCny).toBeGreaterThan(report.gate.capCny);
  });

  it('refuses an unpriced model before any call', async () => {
    let called = 0;
    await expect(
      runOfficialGraph({
        graph: 'flight_accident',
        corpus: corpusOf(flightCases()),
        schemaText: SCHEMA_TEXT,
        model: 'unpriced-model',
        provider: fakeProvider(() => {
          called += 1;
          return response('MATCH (n) RETURN n');
        }),
        transport: { run: async () => rowsOf([[1]]) },
      }),
    ).rejects.toThrow(/no price on file for model unpriced-model/);
    expect(called).toBe(0);
  });

  it('refuses before any call when the safety estimate exceeds the allocation', async () => {
    let called = 0;
    await expect(
      runOfficialGraph({
        graph: 'flight_accident',
        corpus: corpusOf(flightCases()),
        schemaText: SCHEMA_TEXT,
        model: DEFAULT_MODEL,
        provider: fakeProvider(() => {
          called += 1;
          return response('MATCH (n) RETURN n');
        }),
        transport: { run: async () => rowsOf([[1]]) },
        capCny: 0.01,
      }),
    ).rejects.toThrow(/safety estimate .* exceeds the graph allocation/);
    expect(called).toBe(0);
  });

  it('refuses a corpus whose per-graph count differs from the released split', async () => {
    await expect(
      runOfficialGraph({
        graph: 'flight_accident',
        corpus: corpusOf(flightCases(3)),
        schemaText: SCHEMA_TEXT,
        model: DEFAULT_MODEL,
        provider: fakeProvider(() => response('MATCH (n) RETURN n')),
        transport: { run: async () => rowsOf([[1]]) },
      }),
    ).rejects.toThrow(/corpus has 3 questions, the released test split has 189/);
  });

  it('aborts on an unreachable store instead of scoring it as an engine error', async () => {
    await expect(
      runOfficialGraph({
        graph: 'flight_accident',
        corpus: corpusOf(flightCases()),
        schemaText: SCHEMA_TEXT,
        model: DEFAULT_MODEL,
        provider: fakeProvider(() => response('MATCH (n) RETURN n', { promptTokens: 1, completionTokens: 1 })),
        transport: {
          run: async () => {
            throw new Neo4jError('NL2C_E_ENGINE_UNREACHABLE', 'neo4j is down');
          },
        },
      }),
    ).rejects.toThrow('neo4j is down');
  });

  it('scores a statement timeout as an engine error instead of aborting the graph', async () => {
    const calls = { count: 0 };
    const report = await runOfficialGraph({
      graph: 'flight_accident',
      corpus: corpusOf(flightCases()),
      schemaText: SCHEMA_TEXT,
      model: DEFAULT_MODEL,
      provider: fakeProvider(() => {
        calls.count += 1;
        return response('SLOW_QUERY', { promptTokens: 1, completionTokens: 1 });
      }),
      transport: {
        run: async (cypher: string) => {
          if (cypher === 'SLOW_QUERY') throw new Neo4jError('NL2C_E_ENGINE_TIMEOUT', 'did not answer: timed out');
          return rowsOf([[1]]);
        },
      },
    });
    expect(calls.count).toBe(189);
    expect(report.passed).toBe(0);
    expect(report.outcomes).toEqual({ passed: 0, wrong: 0, engineError: 189, empty: 0 });
    expect(report.cases[0]).toEqual({ qid: 'q0', outcome: 'engine-error', query: 'SLOW_QUERY', error: 'did not answer: timed out' });
  });

  it('rejects a graph name outside the corpus type at runtime through the schema guard', async () => {
    expect(() => officialSchemaString(JSON.stringify({ name: 'x', entities: [{ label: 'A', properties: { p: '' } }], relations: [] }))).toThrow(
      /schema.entities\[0\].properties.p/,
    );
  });
});

describe('merging the seven graph reports', () => {
  it('pools the seven shards with four-way invariants and keeps failures tagged by graph', () => {
    const reports = sevenShards((graph) => (graph === 'movie' ? { failureAt: 0 } : {}));
    const merged = mergeOfficialReports(reports);
    expect(merged.total).toBe(TOTAL);
    expect(merged.passed).toBe(TOTAL - 1);
    expect(merged.outcomes).toEqual({ passed: TOTAL - 1, wrong: 1, engineError: 0, empty: 0 });
    expect(merged.accuracyPercent).toBeCloseTo(((TOTAL - 1) / TOTAL) * 100, 10);
    expect(merged.perGraph.map((item) => item.graph)).toEqual([...CYPHERBENCH_GRAPHS]);
    expect(merged.perGraph.reduce((sum, item) => sum + item.total, 0)).toBe(TOTAL);
    expect(merged.failures).toEqual([{ qid: 'movie-0', outcome: 'wrong', graph: 'movie' }]);
    expect(merged.gate.allowed).toBe(true);
    expect(merged.gate.reason).toBeUndefined();
    expect(merged.tokens).toEqual({ promptTokens: 700, completionTokens: 70, cachedPromptTokens: 0 });
    expect(merged.costCny).toBe(roundFour((700 * 2 + 70 * 8) / 1_000_000));
    expect(merged.arm).toBe(ARM);
    expect(merged.protocol.model).toBe(DEFAULT_MODEL);
  });

  it('rejects an empty merge, wrong schema/kind, unknown graph and duplicates', () => {
    expect(() => mergeOfficialReports([])).toThrow(/merge needs at least one shard report/);
    const movie = makeShard('movie');
    expect(() => mergeOfficialReports([{ ...movie, schemaVersion: 2 }])).toThrow(/not an official-protocol report/);
    expect(() => mergeOfficialReports([{ ...movie, kind: 'other' }])).toThrow(/not an official-protocol report/);
    expect(() => mergeOfficialReports([{ ...movie, graph: 'mars' as unknown as CypherBenchGraph }])).toThrow(/unknown graph: mars/);
    expect(() => mergeOfficialReports([movie, movie])).toThrow(/duplicate shard for graph movie/);
  });

  it('rejects count drift, inconsistent outcome counts and protocol disagreement', () => {
    const movie = makeShard('movie');
    expect(() => mergeOfficialReports([{ ...movie, total: 1 }])).toThrow(/declared \/ .* questions/);
    expect(() => mergeOfficialReports([makeShard('movie', { caseCount: 1 })])).toThrow(/declared \/ 1 recorded questions/);
    const inconsistent = makeShard('movie', { failureAt: 0, passed: GRAPH_QUESTIONS.movie });
    expect(() => mergeOfficialReports([inconsistent])).toThrow(/counts do not match its cases/);
    const mutinous = sevenShards((graph) => (graph === 'politics' ? { protocol: testProtocol({ model: 'other-model' }) } : {}));
    expect(() => mergeOfficialReports(mutinous)).toThrow(/protocol differs from the first shard/);
  });

  it('rejects a merge missing any graph', () => {
    const partial = CYPHERBENCH_GRAPHS.filter((graph) => graph !== 'nba').map((graph) => makeShard(graph));
    expect(() => mergeOfficialReports(partial)).toThrow(/merge is missing graph\(s\): nba/);
  });

  it('rejects a pool over its cap and a shard that exceeded its own allocation', () => {
    const expensive = sevenShards(() => ({
      tokens: { promptTokens: 1_000_000, completionTokens: 100_000, cachedPromptTokens: 0 },
    }));
    const overPool = mergeOfficialReports(expensive, { capCny: 0.01 });
    expect(overPool.gate.allowed).toBe(false);
    expect(overPool.gate.reason).toMatch(/exceeds the pooled cap/);

    const shardWithReason = makeShard('movie', {
      gate: { allowed: false, capCny: 0.1, reason: 'measured cost ¥0.20 exceeds the graph allocation ¥0.10' },
    });
    const withReason = mergeOfficialReports(
      [shardWithReason, ...CYPHERBENCH_GRAPHS.filter((graph) => graph !== 'movie').map((graph) => makeShard(graph))],
      { capCny: DEFAULT_CAP_CNY },
    );
    expect(withReason.gate.allowed).toBe(false);
    expect(withReason.gate.reason).toContain('shard movie exceeded its allocation');
    expect(withReason.gate.reason).toContain('¥0.20');

    const shardWithoutReason = makeShard('movie', { gate: { allowed: false, capCny: 0.1 } });
    const withoutReason = mergeOfficialReports([
      shardWithoutReason,
      ...CYPHERBENCH_GRAPHS.filter((graph) => graph !== 'movie').map((graph) => makeShard(graph)),
    ]);
    expect(withoutReason.gate.allowed).toBe(false);
    expect(withoutReason.gate.reason).toContain('no reason recorded');
  });
});

describe('CLI argument parsing and environment resolution', () => {
  it('parses graph and merge invocations with defaults and explicit flags', () => {
    expect(parseArgs(['--graph', 'movie', '--corpus', 'c.json', '--schema', 's.json'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      corpus: 'c.json',
      schema: 's.json',
      out: DEFAULT_OUT,
      model: DEFAULT_MODEL,
      concurrency: DEFAULT_CONCURRENCY,
      capCny: DEFAULT_CAP_CNY,
    });
    expect(
      parseArgs([
        '--graph', 'nba',
        '--corpus', 'c.json',
        '--schema', 's.json',
        '--out', 'o.json',
        '--model', 'deepseek-chat',
        '--concurrency', '2',
        '--cap', '3.5',
      ]),
    ).toEqual({
      kind: 'graph',
      graph: 'nba',
      corpus: 'c.json',
      schema: 's.json',
      out: 'o.json',
      model: 'deepseek-chat',
      concurrency: 2,
      capCny: 3.5,
    });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'm.json', '--cap', '4'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'm.json',
      capCny: 4,
    });
  });

  it('rejects malformed invocations', () => {
    expect(() => parseArgs(['--graph'])).toThrow(/--graph requires a value/);
    expect(() => parseArgs(['--bogus'])).toThrow(/unrecognized argument: --bogus/);
    expect(() => parseArgs(['--graph', 'movie'])).toThrow(/--graph, --corpus and --schema are required/);
    expect(() => parseArgs(['--graph', 'mars', '--corpus', 'c', '--schema', 's'])).toThrow(/--graph must be one of/);
    expect(() => parseArgs(['--graph', 'movie', '--corpus', 'c', '--schema', 's', '--concurrency', '0'])).toThrow(
      /--concurrency must be a positive integer, got 0/,
    );
    expect(() => parseArgs(['--graph', 'movie', '--corpus', 'c', '--schema', 's', '--concurrency', 'x'])).toThrow(
      /--concurrency must be a positive integer, got x/,
    );
    expect(() => parseArgs(['--graph', 'movie', '--corpus', 'c', '--schema', 's', '--cap', '0'])).toThrow(
      /--cap must be a positive yuan amount, got 0/,
    );
    expect(() => parseArgs(['--graph', 'movie', '--corpus', 'c', '--schema', 's', '--cap', 'x'])).toThrow(
      /--cap must be a positive yuan amount, got x/,
    );
    expect(() => parseArgs(['--merge', ''])).toThrow(/--merge needs at least one path/);
  });

  it('resolves injected or environment-backed transport and provider', () => {
    const injected = { run: async () => [] };
    expect(resolveTransport(injected, {})).toBe(injected);
    expect(() => resolveTransport(undefined, {})).toThrow(/NEO4J_PASSWORD is required/);
    expect(() => resolveTransport(undefined, { NEO4J_PASSWORD: '' })).toThrow(/NEO4J_PASSWORD is required/);
    const fromEnv = resolveTransport(undefined, { NEO4J_PASSWORD: 'pw' }) as { run?: unknown };
    expect(typeof fromEnv.run).toBe('function');
    const fromExplicit = resolveTransport(undefined, {
      NEO4J_PASSWORD: 'pw',
      NEO4J_URL: 'http://127.0.0.1:7474',
      NEO4J_USER: 'neo4j',
    }) as { run?: unknown };
    expect(typeof fromExplicit.run).toBe('function');

    const provider = fakeProvider(() => response('MATCH (n) RETURN n'));
    expect(resolveProvider(provider, {}, DEFAULT_MODEL)).toBe(provider);
    const built = resolveProvider(undefined, { DEEPSEEK_API_KEY: 'test-key' }, DEFAULT_MODEL);
    expect(built.model).toBe(DEFAULT_MODEL);
  });
});

describe('CLI execution', () => {
  function writeJson(dir: string, name: string, value: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, `${JSON.stringify(value)}\n`);
    return path;
  }

  function writeCorpus(dir: string): string {
    const rows = Array.from({ length: 189 }, (_, index) => ({
      qid: `q${index}`,
      graph: 'flight_accident',
      nl_question: `Question ${index}`,
      gold_cypher: 'MATCH (n) RETURN n',
      answer_json: JSON.stringify([[1]]),
    }));
    return writeJson(dir, 'corpus.json', rows);
  }

  function passingProvider(): LlmProvider {
    return fakeProvider(() => response('MATCH (n) RETURN n', { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 1 }));
  }

  const passingTransport = { run: async (): Promise<Neo4jRow[]> => rowsOf([[1]]) };

  it('writes a graph report and exits 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'official-cli-'));
    temps.push(dir);
    const corpus = writeCorpus(dir);
    const schema = join(dir, 'schema.json');
    writeFileSync(schema, SCHEMA_TEXT);
    const out = join(dir, 'nested', 'out.json');
    const log = vi.fn();
    const code = await runCli(
      ['--graph', 'flight_accident', '--corpus', corpus, '--schema', schema, '--out', out, '--concurrency', '3', '--cap', '10'],
      { env: {}, provider: passingProvider(), transport: passingTransport, log },
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as OfficialReport;
    expect(report.passed).toBe(189);
    expect(report.graph).toBe('flight_accident');
    expect(log).toHaveBeenCalledWith('flight_accident: 189/189 = 100.00% EX, cost ¥0.011 of ¥0.805');
  });

  it('exits 3 when the measured bill exceeds the allocation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'official-cli-over-'));
    temps.push(dir);
    const corpus = writeCorpus(dir);
    const schema = join(dir, 'schema.json');
    writeFileSync(schema, SCHEMA_TEXT);
    const out = join(dir, 'out.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await runCli(
        ['--graph', 'flight_accident', '--corpus', corpus, '--schema', schema, '--out', out],
        {
          provider: fakeProvider(() => response('MATCH (n) RETURN n', { promptTokens: 500_000, completionTokens: 50_000 })),
          transport: passingTransport,
        },
      );
      expect(code).toBe(3);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const report = JSON.parse(readFileSync(out, 'utf8')) as OfficialReport;
    expect(report.gate.allowed).toBe(false);
  });

  it('merges seven shard files through the CLI and reports the pooled reading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'official-merge-'));
    temps.push(dir);
    const paths = sevenShards((graph) => (graph === 'company' ? { failureAt: 0 } : {})).map((report, index) =>
      writeJson(dir, `shard-${index}.json`, report),
    );
    const out = join(dir, 'merged.json');
    const log = vi.fn();
    const code = await main(['--merge', paths.join(','), '--out', out], { log });
    expect(code).toBe(0);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as OfficialReport & { failures: unknown[] };
    expect(merged.passed).toBe(TOTAL - 1);
    expect(merged.failures).toEqual([{ qid: 'company-0', outcome: 'wrong', graph: 'company' }]);
    expect(log).toHaveBeenCalledWith(
      `official protocol merged: ${TOTAL - 1}/${TOTAL} = ${(((TOTAL - 1) / TOTAL) * 100).toFixed(2)}% EX, cost ¥0.0020 of ¥10.00`,
    );

    const failOut = join(dir, 'merged-fail.json');
    const failCode = await runCli(['--merge', paths.join(','), '--out', failOut, '--cap', '0.0001'], { log });
    expect(failCode).toBe(3);
    const failed = JSON.parse(readFileSync(failOut, 'utf8')) as OfficialReport;
    expect(failed.gate.allowed).toBe(false);
  });
});
