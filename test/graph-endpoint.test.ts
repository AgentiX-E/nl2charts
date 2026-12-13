/**
 * The endpoint instrument: what it loads, what it compares, and the three ways it can mislead.
 *
 * The live reading needs a Neo4j container, and a test that needed one would not run on a laptop or
 * in the quality job. So the instrument takes its store as a dependency, and these tests hand it the
 * in-memory engine the rest of the suite already uses: the *comparison* is then trivially equal, and
 * what is actually being tested is the orchestration — the load's statement order, the report's
 * counts, the outcome classification, and the difference between "the two stores disagree" (a
 * finding) and "the store answered nothing" (a broken dispatch).
 *
 * The one claim these tests deliberately do not make is that Neo4j agrees with the vendored store.
 * That reading needs a server, it is taken by `eval/graph/endpoint.ts` against a container, and
 * asserting it here with a fake store would be asserting that a fake equals an engine.
 */
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { envelopeOf } from '@agentix-e/nl2charts-node/graph';
import { GRAPH_BENCH_CASES } from '../eval/graph/corpus.js';
import type { GraphBenchCase } from '../eval/graph/corpus.js';
import { LDBC_FIXTURE } from '../eval/graph/fixture.js';
import { planLoad } from '../eval/graph/load.js';
import type { Neo4jRow } from '../eval/graph/neo4j.js';
import { openSuite } from '../eval/graph/run.js';
import {
  compareOutcomes,
  kgOf,
  loadInto,
  main,
  measure,
  runEndpoint,
  verdictOf,
} from '../eval/graph/endpoint.js';
import type { EndpointCase } from '../eval/graph/endpoint.js';

/** A store that records statements and answers the ones the loader asks. */
function recordingStore(stored = 57): { run: (statement: string, params?: unknown) => Promise<Neo4jRow[]>; seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    async run(statement: string): Promise<Neo4jRow[]> {
      seen.push(statement);
      if (statement.includes('count(n)')) return [{ columns: ['nodes'], cells: [stored] }];
      return [];
    },
  };
}

/** A store backed by the vendored engine: the two sides then agree by construction. */
async function engineStore() {
  const suite = await openSuite('cypher');
  return {
    suite,
    async run(statement: string): Promise<Neo4jRow[]> {
      const envelope = envelopeOf(await suite.engine.run(statement));
      return envelope.rows.map((row) => ({ columns: envelope.columns, cells: row }));
    },
  };
}

/**
 * A store that accepts writes and answers reads.
 *
 * The vendored engine refuses `CREATE` and `DETACH DELETE` on purpose — that gate is what keeps a
 * read-only runner read-only — so a load cannot be driven through it. This wrapper writes nothing,
 * reports the fixture's row count, and delegates every read to the engine, which is enough to
 * exercise the orchestration without pretending the engine is a server.
 */
async function shellStore(stored = 57) {
  const inner = await engineStore();
  return {
    async run(statement: string): Promise<Neo4jRow[]> {
      if (statement.includes('count(n)')) return [{ columns: ['nodes'], cells: [stored] }];
      if (/^(MATCH \(n\) DETACH|CREATE CONSTRAINT|UNWIND)/.test(statement)) return [];
      return inner.run(statement);
    },
  };
}

describe('the fixture is what the released loader expects', () => {
  it('maps every entity and relationship, with no dangling endpoint', () => {
    const kg = kgOf(LDBC_FIXTURE);
    expect(kg.entities).toHaveLength(LDBC_FIXTURE.nodes.length);
    expect(kg.relations).toHaveLength(LDBC_FIXTURE.edges.length);
    expect(new Set(kg.entities.map((entity) => entity.eid)).size).toBe(kg.entities.length);
    for (const relation of kg.relations) {
      expect(kg.entities.some((entity) => entity.eid === relation.subj_id)).toBe(true);
      expect(kg.entities.some((entity) => entity.eid === relation.obj_id)).toBe(true);
    }
    // The loader reports a dropped edge rather than failing, so the zero is checked here: a fixture
    // that lost one would make a question answerable in memory and not on the endpoint.
    expect(planLoad(kg).skipped.edges).toBe(0);
  });

  it('keeps the identifier the corpus addresses rows by', () => {
    const kg = kgOf(LDBC_FIXTURE);
    const person = kg.entities.find((entity) => entity.label === 'Person');
    expect(person?.eid).toBe('thomas_brown');
    expect(person?.properties).toMatchObject({ pid: expect.any(Number) as number });
  });
});

describe('the load is ordered, counted and repeatable', () => {
  it('empties the store, adds a constraint per label, writes nodes then edges, and counts', async () => {
    const store = recordingStore();
    const plan = planLoad(kgOf(LDBC_FIXTURE));
    const lines: string[] = [];
    const report = await loadInto(store, plan, (line) => lines.push(line));
    expect(store.seen[0]).toBe('MATCH (n) DETACH DELETE n');
    expect(store.seen[1]).toContain('CREATE CONSTRAINT IF NOT EXISTS');
    expect(store.seen.at(-1)).toContain('count(n)');
    expect(report).toEqual({
      constraints: plan.constraints.length,
      nodes: plan.nodes.length,
      edges: plan.edges.length,
      skipped: 0,
      stored: 57,
    });
    expect(lines[0]).toContain('loaded 57 nodes');
  });

  it('reads a store that answers nothing about its own size as zero, not as a crash', async () => {
    const store = {
      async run(): Promise<Neo4jRow[]> {
        return [];
      },
    };
    const report = await loadInto(store, planLoad(kgOf(LDBC_FIXTURE)));
    expect(report.stored).toBe(0);
  });

  it('reports what the store holds, not what the plan intended', async () => {
    // The distinction is the point: a load that planned eight batches and wrote nothing returns a
    // zero here, and `main` turns that into a non-zero exit rather than a successful dispatch.
    const report = await loadInto(recordingStore(0), planLoad(kgOf(LDBC_FIXTURE)));
    expect(report.stored).toBe(0);
    expect(report.nodes).toBeGreaterThan(0);
  });
});

describe('a case is one of four outcomes, and only one of them is agreement', () => {
  const bench: GraphBenchCase = {
    id: 'q1',
    category: 'exact',
    question: 'How many people are there?',
    gold: 'MATCH (p:Person) RETURN count(p) AS n',
    source: 'this suite',
  };
  const answer = (status: string, extra: Record<string, unknown> = {}) => ({
    ask: async () => ({ status, ...extra }),
  });
  const run = async () => ({ form: 'rows' as const, columns: ['n'], rows: [[3]] });

  it('passes an answer the store agrees with', async () => {
    const result = await verdictOf(bench, answer('OK', { query: 'MATCH (p:Person) RETURN count(p) AS n' }), run);
    expect(result).toEqual({
      id: 'q1',
      outcome: 'passed',
      goldRows: 1,
      answerRows: 1,
      query: 'MATCH (p:Person) RETURN count(p) AS n',
    });
  });

  it('records a wrong answer with the query that produced it', async () => {
    const other = async (statement: string) =>
      statement === bench.gold
        ? { form: 'rows' as const, columns: ['n'], rows: [[3]] }
        : { form: 'rows' as const, columns: ['total'], rows: [[4]] };
    const result = await verdictOf(bench, answer('OK', { query: 'MATCH (p:Person) RETURN count(p) AS total' }), other);
    expect(result.outcome).toBe('wrong');
    expect(result.answerRows).toBe(1);
  });

  it('keeps a refusal with no code and no statement, which is what a generator that says nothing produces', async () => {
    const result = await verdictOf(bench, answer('DECLINED'), run);
    expect(result.outcome).toBe('rejected');
    expect('query' in result).toBe(false);
    expect('errorCode' in result).toBe(false);
  });

  it('keeps the statement of a refusal that carries no code', async () => {
    const result = await verdictOf(bench, answer('DECLINED', { query: 'MATCH (p:Person) RETURN p' }), run);
    expect(result).toMatchObject({ outcome: 'rejected', query: 'MATCH (p:Person) RETURN p' });
    expect('errorCode' in result).toBe(false);
  });

  it('separates a declined question from a statement the store refused', async () => {
    const declined = await verdictOf(bench, answer('REJECTED', { errorCode: 'NL2C_E_UNSUPPORTED_QUESTION' }), run);
    const refused = await verdictOf(bench, answer('REJECTED', { errorCode: 'NL2C_E_ENGINE_FAILED', query: 'MATCH' }), run);
    expect(declined.outcome).toBe('rejected');
    expect(declined.query).toBeUndefined();
    expect(refused.outcome).toBe('unexecutable');
    expect(refused.query).toBe('MATCH');
  });
});

describe('agreement is a per-case fact, not a ratio', () => {
  const cases = (...outcomes: string[]): EndpointCase[] =>
    outcomes.map((outcome, index) => ({ id: `q${String(index)}`, outcome: outcome as EndpointCase['outcome'], goldRows: 1, answerRows: 1 }));

  it('counts identical verdicts and names the differences', () => {
    const agreement = compareOutcomes(cases('passed', 'wrong', 'rejected'), cases('passed', 'passed', 'rejected'));
    expect(agreement.identical).toBe(2);
    expect(agreement.total).toBe(3);
    expect(agreement.differences).toEqual([{ id: 'q1', left: 'wrong', right: 'passed' }]);
  });

  it('names a case the other side never asked', () => {
    const agreement = compareOutcomes(cases('passed', 'wrong'), cases('passed'));
    expect(agreement.differences).toEqual([{ id: 'q1', left: 'wrong', right: 'absent' }]);
    expect(agreement.identical).toBe(1);
  });

  it('treats a case only one side asked as a difference', () => {
    const agreement = compareOutcomes(cases('passed'), [...cases('passed'), ...cases('passed', 'passed').slice(1)]);
    expect(agreement.differences).toEqual([{ id: 'q1', left: 'absent', right: 'passed' }]);
    expect(agreement.identical).toBe(1);
  });
});

describe('the reading runs the same arm on two stores', () => {
  it('agrees with itself when both stores are the vendored engine', async () => {
    const store = await engineStore();
    const lines: string[] = [];
    const result = await measure({ store, cases: GRAPH_BENCH_CASES.slice(0, 3), log: (line) => lines.push(line) });
    expect(result.agreement.identical).toBe(3);
    expect(result.agreement.differences).toEqual([]);
    expect(lines[0]).toBe('3 of 3 verdicts identical');
  });

  it('reports a store that answers nothing as differences rather than as agreement', async () => {
    const suite = await openSuite('cypher');
    const empty = {
      async run(): Promise<Neo4jRow[]> {
        return [];
      },
    };
    const result = await measure({ store: empty, cases: GRAPH_BENCH_CASES.slice(0, 2) });
    // The memory side answers; the empty store returns no rows for gold or for the answer, so every
    // case that ran in memory disagrees. A reading that folded this into "0 passed" would report a
    // broken dispatch as an arm that got every question wrong.
    expect(result.agreement.differences.length).toBeGreaterThan(0);
    expect(result.real.every((entry) => entry.outcome !== 'passed')).toBe(true);
    expect(suite.port.name).toBeTruthy();
  });
});

describe('the dispatch writes a reading and fails only when the store is empty', () => {
  const tmp = (): string => mkdtempSync(join(tmpdir(), 'endpoint-'));

  it('refuses to run without a password, before touching a store', async () => {
    await expect(main([], {})).rejects.toThrow('NEO4J_PASSWORD is required');
  });

  it('writes the reading it produced', async () => {
    const store = await shellStore();
    const dir = tmp();
    const out = join(dir, 'nested', 'endpoint.json');
    const code = await main([`--out=${out}`], { NEO4J_PASSWORD: 'x' }, { client: store, log: () => undefined });
    expect(code).toBe(0);
    expect(existsSync(out)).toBe(true);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      note: string;
      load: { stored: number };
      agreement: { identical: number };
    };
    expect(written.note).toContain('instrument self-test, not a board reading');
    expect(written.load.stored).toBe(57);
    expect(written.agreement.identical).toBe(GRAPH_BENCH_CASES.length);
  });

  it('builds its own client when none is injected, and a store that is not there is a rejection', async () => {
    // Port 1 is the honest way to say "nothing is listening": the instrument must try, fail to
    // connect, and surface it, rather than reporting a reading about a store it never reached.
    await expect(
      runEndpoint({ url: 'http://127.0.0.1:1', user: 'neo4j', password: 'x' }),
    ).rejects.toThrow();
  });

  it('logs to the console when a caller names no sink', async () => {
    const store = await shellStore();
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      await main([], { NEO4J_PASSWORD: 'x' }, { client: store });
    } finally {
      console.log = original;
    }
    expect(lines.some((line) => line.startsWith('loaded 57 nodes'))).toBe(true);
  });

  it('exits non-zero when the load wrote nothing', async () => {
    const store = {
      async run(statement: string): Promise<Neo4jRow[]> {
        if (statement.includes('count(n)')) return [{ columns: ['nodes'], cells: [0] }];
        return [];
      },
    };
    const code = await main([], { NEO4J_PASSWORD: 'x' }, { client: store, log: () => undefined });
    expect(code).toBe(1);
  });

  it('carries the corpus and arm it measured, so the artifact cannot be mistaken for another', async () => {
    const store = await shellStore();
    const reading = await runEndpoint({ url: 'http://127.0.0.1:7474', user: 'neo4j', password: 'x', client: store, cases: GRAPH_BENCH_CASES.slice(0, 1) });
    expect(reading.corpus).toBe('ldbc / 20 questions');
    expect(reading.arm).toBe('rules');
    expect(reading.store).toBe('http://127.0.0.1:7474');
    expect(reading.load.stored).toBe(57);
    expect(reading.memory).toHaveLength(1);
  });
});
