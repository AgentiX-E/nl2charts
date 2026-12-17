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
import type { LlmProvider } from '@agentix-e/nl2charts-ai/llm';
import { GRAPH_BENCH_CASES } from '../eval/graph/corpus.js';
import type { GraphBenchCase } from '../eval/graph/corpus.js';
import { LDBC_FIXTURE } from '../eval/graph/fixture.js';
import { planLoad } from '../eval/graph/load.js';
import type { Neo4jRow } from '../eval/graph/neo4j.js';
import { openSuite } from '../eval/graph/run.js';
import {
  ENDPOINT_ARMS,
  compareGolds,
  compareOutcomes,
  asEndpointArm,
  endpointNote,
  judge,
  kgOf,
  loadInto,
  main,
  measure,
  passedCount,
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

/**
 * The Cypher suite, opened once for the whole file.
 *
 * Each `openSuite` call builds a DuckDB instance that maps eight terabytes of address space, and a
 * file that opens one per test runs the process out of mappings before the last test — which is how
 * this memo came to exist: two tests failed with `Mmap for size 8796093022208 failed`, an error that
 * says nothing about the code under test. The suite is read-only and deterministic, so one is enough.
 */
let cachedSuite: Promise<Awaited<ReturnType<typeof openSuite>>> | undefined;
function suiteOnce(): Promise<Awaited<ReturnType<typeof openSuite>>> {
  cachedSuite ??= openSuite('cypher');
  return cachedSuite;
}

/** A store backed by the vendored engine: the two sides then agree by construction. */
async function engineStore() {
  const suite = await suiteOnce();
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
    expect(result.gold.identical).toBe(3);
    expect(result.agreement.identical).toBe(3);
    expect(result.agreement.differences).toEqual([]);
    // The golds are compared first and the two lines are separate on purpose: a reading whose gold
    // line is short is not a reading whose verdict line means anything.
    expect(lines).toEqual(['gold: 3 of 3 cases return the same rows', 'verdicts: 3 of 3 identical']);
  });

  it('catches a store that answers nothing in the gold column, which the verdict column misses', async () => {
    const suite = await suiteOnce();
    const empty = {
      async run(): Promise<Neo4jRow[]> {
        return [];
      },
    };
    const result = await measure({ store: empty, cases: GRAPH_BENCH_CASES });
    // The trap this test exists for, measured: a dead store returns zero rows for the gold and zero
    // for the answer, and `agrees` compares rows — so the verdict column credits it with ten passes
    // it did not earn. Only the gold column sees it: eighteen of the twenty questions have a gold
    // that returns rows, and all eighteen come back empty.
    expect(passedCount(result.real)).toBeGreaterThan(0);
    expect(passedCount(result.memory)).toBe(0);
    expect(result.gold.differences).toHaveLength(18);
    expect(result.gold.identical).toBe(2);
    expect(result.gold.differences.every((entry) => entry.real === 0 && entry.memory > 0)).toBe(true);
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
      arm: string;
      load: { stored: number };
      gold: { identical: number };
      agreement: { identical: number };
    };
    expect(written.note).toContain('instrument self-test, not a board reading');
    expect(written.arm).toBe('rules');
    expect(written.load.stored).toBe(57);
    expect(written.gold.identical).toBe(GRAPH_BENCH_CASES.length);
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

/**
 * The arm is asked once. This is the construction the instrument exists for.
 *
 * An earlier version asked each store for its own answer, which is invisible under the rule table —
 * it is deterministic, so two asks are one answer — and wrong the moment the arm names a model: a
 * difference would then be attributable to sampling as easily as to the endpoint, and the reading
 * would say "the stores disagree" about two rolls of one die.
 */
describe('one answer, executed on both stores', () => {
  /** A provider that answers with the question's gold, found by looking the question up in the prompt. */
  function goldProvider(cases: readonly GraphBenchCase[]): { provider: LlmProvider; calls: () => number } {
    let calls = 0;
    const provider: LlmProvider = {
      id: 'scripted',
      model: 'scripted-1',
      async complete(request) {
        calls += 1;
        const prompt = request.messages.map((message) => message.content).join('\n');
        const bench = cases.find((entry) => prompt.includes(entry.question));
        // The reply shape the generator asks for; a fenced statement is rejected as "no JSON object",
        // which is why this is the object and not the statement on its own.
        return { text: JSON.stringify({ query: bench?.gold ?? 'MATCH (n) RETURN count(n) AS n', kind: 'TABLE' }), model: 'scripted-1' };
      },
    };
    return { provider, calls: () => calls };
  }

  it('asks once per case and executes the same statement on both', async () => {
    const cases = GRAPH_BENCH_CASES.slice(0, 3);
    const store = await engineStore();
    const scripted = goldProvider(cases);
    const result = await measure({ store, cases, arm: 'llm-link', provider: scripted.provider });
    expect(scripted.calls()).toBe(cases.length);
    expect(result.memory.map((entry) => entry.query)).toEqual(result.real.map((entry) => entry.query));
    expect(result.memory.every((entry) => entry.outcome === 'passed')).toBe(true);
    expect(result.gold.differences).toEqual([]);
    expect(result.agreement.differences).toEqual([]);
  });

  it('judges an answer on the store it is given — including when that store answers nothing', async () => {
    // The half that knows nothing about generation: one answer, two runners, two verdicts. And the
    // reason `compareGolds` exists, in one assertion: the dead runner returns no rows for the *gold*
    // too, so a self-consistent store passes a question it cannot answer. `judge` cannot see that on
    // its own — a verdict is always relative to the store's own gold — which is why the reading
    // compares the golds first and refuses to license anything when they disagree.
    const bench = GRAPH_BENCH_CASES[0] as GraphBenchCase;
    const suite = await suiteOnce();
    const gold = envelopeOf(await suite.engine.run(bench.gold));
    const answer = { status: 'OK', query: bench.gold };
    const honest = await judge(bench, answer, async (statement: string) => envelopeOf(await suite.engine.run(statement)));
    const dead = await judge(bench, answer, async () => ({ form: 'rows' as const, columns: gold.columns, rows: [] }));
    expect(gold.rows.length).toBeGreaterThan(0);
    expect(honest.outcome).toBe('passed');
    expect(dead.outcome).toBe('passed');
    expect(dead.goldRows).toBe(0);
  });

  it('records the model in the reading, because 20/20 with a model unnamed is not reproducible', async () => {
    const cases = GRAPH_BENCH_CASES.slice(0, 1);
    const store = await shellStore();
    const scripted = goldProvider(cases);
    const reading = await runEndpoint({
      url: 'http://127.0.0.1:7474',
      user: 'neo4j',
      password: 'x',
      client: store,
      cases,
      arm: 'llm-link',
      provider: scripted.provider,
      model: 'deepseek-chat',
    });
    expect(reading.arm).toBe('llm-link');
    expect(reading.model).toBe('deepseek-chat');
    expect(endpointNote(reading.arm, reading.model)).toContain('`llm-link` arm (deepseek-chat)');
  });
});

describe('the arm name decides whether a key is needed', () => {
  it('defaults to the rule table, which names no endpoint', () => {
    expect(asEndpointArm(undefined)).toBe('rules');
    expect(asEndpointArm('rules')).toBe('rules');
    expect(asEndpointArm('llm-link')).toBe('llm-link');
    // The arm the product ships, accepted by name: a licence for `llm-link` is not a licence for the
    // construction that adds the literal fit, so the instrument has to be able to measure both.
    expect(asEndpointArm('llm-link-exemplar-mask-resolve')).toBe('llm-link-exemplar-mask-resolve');
    // The promoted arm, by the name `default-arm.json` carries: a licence for the literal fit is not a
    // licence for the construction that adds the second turn.
    expect(asEndpointArm('llm-link-exemplar-mask-resolve-retry')).toBe('llm-link-exemplar-mask-resolve-retry');
    // The newly promoted arm, by the name `default-arm.json` now carries: the probe is the one
    // construction this arm has that the previous one did not, and a licence for the turn is not a
    // licence for the probe.
    expect(asEndpointArm('llm-link-exemplar-mask-resolve-retry-arrow')).toBe('llm-link-exemplar-mask-resolve-retry-arrow');
    // The round-390 arm: the same prompt and probe plus the deterministic clause normaliser, and a
    // licence for the probe is not a licence for the clause pass.
    expect(asEndpointArm('llm-link-exemplar-mask-resolve-retry-arrow-clauses')).toBe('llm-link-exemplar-mask-resolve-retry-arrow-clauses');
    expect([...ENDPOINT_ARMS]).toEqual([
      'rules',
      'llm-link',
      'llm-link-exemplar-mask-resolve',
      'llm-link-exemplar-mask-resolve-retry',
      'llm-link-exemplar-mask-resolve-retry-arrow',
      'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
    ]);
  });

  it('refuses an arm it cannot build, naming the ones it can', () => {
    // A typo must not silently measure the default arm: `--arm llm-lnik` reading 20/20 as the rule
    // table is the exact confusion this function exists to prevent.
    expect(() => asEndpointArm('llm-lnik')).toThrow('--arm must be one of rules, llm-link, llm-link-exemplar-mask-resolve, llm-link-exemplar-mask-resolve-retry, llm-link-exemplar-mask-resolve-retry-arrow, llm-link-exemplar-mask-resolve-retry-arrow-clauses; got "llm-lnik"');
    // A name the *runner* knows but this instrument does not is refused too: `llm-pruned` is a real arm
    // of `run.ts` and measuring it here would be a new reading rather than a parameter.
    expect(() => asEndpointArm('llm-pruned')).toThrow('rules, llm-link');
  });

  it('fails before the store is touched when a model arm has no key', async () => {
    await expect(main(['--arm=llm-link'], { NEO4J_PASSWORD: 'x' })).rejects.toThrow('DEEPSEEK_API_KEY');
  });

  it('names the rule table in the note when no model answered', () => {
    const note = endpointNote('rules');
    expect(note).toContain('the rule table over the LDBC fixture');
    expect(note).toContain('not a board reading');
    expect(note).not.toContain('arm (');
  });
});

describe('the gold column is a comparison of its own', () => {
  const caseOf = (id: string, goldRows: number): EndpointCase => ({ id, outcome: 'passed', goldRows, answerRows: 1 });

  it('counts the cases whose gold returns the same number of rows', () => {
    const gold = compareGolds([caseOf('a', 1), caseOf('b', 2)], [caseOf('a', 1), caseOf('b', 0)]);
    expect(gold).toEqual({ identical: 1, total: 2, differences: [{ id: 'b', memory: 2, real: 0 }] });
  });

  it('reports a case the server never answered as minus one, not as a zero-row agreement', () => {
    // The distinction is the whole point of the column: "returned no rows" and "was never asked" are
    // different facts, and folding them would let a store that dropped a case read as one that
    // agreed it was empty.
    const gold = compareGolds([caseOf('a', 1)], []);
    expect(gold.differences).toEqual([{ id: 'a', memory: 1, real: -1 }]);
    expect(gold.total).toBe(1);
    expect(gold.identical).toBe(0);
  });

  it('counts a case only the server was asked as a difference, and keeps the total in step', () => {
    const gold = compareGolds([caseOf('a', 1)], [caseOf('a', 1), caseOf('b', 3)]);
    expect(gold.differences).toEqual([{ id: 'b', memory: -1, real: 3 }]);
    expect(gold.total).toBe(1);
    expect(gold.identical).toBe(1);
  });
});

/**
 * The committed reading, checked rather than decorated.
 *
 * `eval/baseline/graph-endpoint.json` is the artifact of a dispatch that costs money, and a file
 * nothing reads is a document that drifts — the failure this repository already paid for with a
 * metrics ledger nobody parsed. The assertions are the claims the file makes: the fixture loaded
 * whole, the golds agree, each arm's verdicts agree, and the sentence that keeps it from being quoted
 * as a score; plus the arms' *scores*, which is where the interesting part is.
 *
 * Round 357 changed what the file has to say. It used to hold three arms from one dispatch and one
 * earlier sample of the arm below them; now it holds the top of the ladder as the product ships it,
 * measured on the same fixture, and the samples that keep that number honest.
 */
describe('the committed reading says what it is', () => {
  const committed = JSON.parse(
    readFileSync(new URL('../eval/baseline/graph-endpoint.json', import.meta.url), 'utf8'),
  ) as {
    note: string;
    dispatch: { run: string; calls: number; neo4j: string };
    readings: {
      arm: string;
      model?: string;
      load: { stored: number; skipped: number };
      gold: { identical: number; total: number; differences: unknown[] };
      agreement: { identical: number; total: number; differences: unknown[] };
      memory: { outcome: string }[];
      real: { outcome: string }[];
    }[];
    history: { arm: string; model: string; passed: number; rejected: number; run: string; agreement: { identical: number; total: number } }[];
  };

  const passed = (arm: { memory: { outcome: string }[] }): number =>
    arm.memory.filter((entry) => entry.outcome === 'passed').length;

  it('holds the three arms of this dispatch, each naming what answered', () => {
    expect(committed.readings.map((entry) => entry.arm)).toEqual([
      'rules',
      'llm-link',
      'llm-link-exemplar-mask-resolve-retry',
    ]);
    expect(committed.readings[0]?.model).toBeUndefined();
    expect(committed.readings[1]?.model).toBe('deepseek-chat');
    // The arm that ships is named by the construction it is, not by a rung below it: an artifact that
    // said `llm-link` here would licence a prompt no user runs.
    expect(committed.readings[2]?.model).toBe('deepseek-chat');
    expect(committed.dispatch.run).toBe('49138231850');
    expect(committed.dispatch.calls).toBe(40);
    expect(committed.dispatch.neo4j).toBe('neo4j:5.26-community');
  });

  it('loaded the same fixture on every arm, whole, with no dropped edge', () => {
    for (const reading of committed.readings) {
      expect(reading.load.stored).toBe(57);
      expect(reading.load.skipped).toBe(0);
    }
  });

  it('records agreement in both columns, with no difference to explain away', () => {
    for (const reading of committed.readings) {
      expect(reading.gold.identical).toBe(reading.gold.total);
      expect(reading.gold.differences).toEqual([]);
      expect(reading.agreement.identical).toBe(reading.agreement.total);
      expect(reading.agreement.differences).toEqual([]);
    }
  });

  it('keeps the sentence that stops it being read as a score', () => {
    expect(committed.note).toContain('not a board reading');
  });

  it('separates the arms in what they achieved, which is the point of measuring three', () => {
    // 20/20 *agreement* on the rule table is not 20/20 correct: that arm answers nothing. Reading the
    // first column as accuracy is the confusion the note exists to prevent, and the artifact would
    // allow it if every arm carried the same outcome counts.
    const [rules, llm, shipped] = committed.readings;
    expect(passed(rules!)).toBe(0);
    expect(rules!.memory.filter((entry) => entry.outcome === 'rejected')).toHaveLength(10);
    // The shipped construction survives a real engine on every question, in both columns: the twelve
    // rows a `MATCH` returns here are Neo4j's, and the vendored interpreter returned the same twelve.
    expect(passed(shipped!)).toBe(20);
    expect(shipped!.real.filter((entry) => entry.outcome === 'passed')).toHaveLength(20);
    expect(shipped!.real.map((entry) => entry.outcome)).toEqual(shipped!.memory.map((entry) => entry.outcome));
    // The rung below it reads 20 in this sample too — which is precisely why the ladder is not what
    // licences the top rung. What licences it is this file having measured the top rung.
    expect(passed(llm!)).toBe(20);
  });

  it('holds the two rungs below as samples rather than as a lower bound', () => {
    // Rounds 355, 356 and 357 read 20, 19 and 20 with the same `llm-link` arm, the same model and the
    // same fixture, and the instrument agreed with itself 20/20 every time. A delta of one question on
    // a corpus of twenty is what a second sample looks like; a file that held only the best number
    // would be quoting a maximum as a rate.
    expect(committed.history.map((entry) => entry.arm)).toEqual([
      'llm-link-exemplar-mask-resolve',
      'llm-link',
      'llm-link',
    ]);
    const samples = [passed(committed.readings[1]!), ...committed.history.filter((entry) => entry.arm === 'llm-link').map((entry) => entry.passed)];
    expect(samples).toEqual([20, 19, 20]);
    for (const entry of committed.history) {
      expect(entry.agreement.identical).toBe(entry.agreement.total);
    }
    expect(committed.history[0]?.run).toBe('49136742492');
    expect(committed.history[2]?.run).toBe('49126953255');
  });

  it('names the ladder as a chain, so a rung cannot be claimed without the one below it', () => {
    // Every arm above `rules` is the name below it plus one construction, and the shipped arm is the
    // longest name in the file. This is the structural claim the prose makes: `-resolve-retry` is
    // `-resolve` is `llm-link`, and the reading of the top rung is a reading of all three.
    const rungs = ['llm-link', 'llm-link-exemplar-mask-resolve', 'llm-link-exemplar-mask-resolve-retry'];
    for (const [index, rung] of rungs.entries()) {
      if (index === 0) continue;
      expect(rung.startsWith(rungs[index - 1] as string)).toBe(true);
    }
    expect(committed.readings[2]?.arm).toBe(rungs[rungs.length - 1]);
  });
});

describe('the endpoint workflow measures the arm the ledger promotes', () => {
  it('runs the shipped step on the arm default-arm.json names', () => {
    // The workflow is a fourth place the default arm is written down (ledger, recipe, runner, YAML).
    // A promotion moves the first three through `promote.ts --adopt`; this case makes the step that
    // buys the endpoint licence follow, so a dispatch cannot silently measure the superseded rung.
    const workflow = readFileSync(new URL('../.github/workflows/graph-endpoint.yml', import.meta.url), 'utf8');
    const ledger = JSON.parse(
      readFileSync(new URL('../eval/graph/default-arm.json', import.meta.url), 'utf8'),
    ) as { arm: string };
    const shipped = workflow.slice(workflow.indexOf('name: Measure the shipped arm'));
    const arm = /--arm=([A-Za-z0-9-]+)/.exec(shipped)?.[1];
    expect(arm).toBe(ledger.arm);
  });

  it('measures only the arm the dispatch asks for, while the preflight still covers model arms', () => {
    // `rules` is the free baseline, `llm-link` and `shipped` are separate rungs. Selecting one arm
    // must not silently buy the arm below it: the earlier `!=` conditions made `arms=shipped` run
    // the rule table, `llm-link` and `shipped` together, spending calls nobody asked for.
    const workflow = readFileSync(new URL('../.github/workflows/graph-endpoint.yml', import.meta.url), 'utf8');
    const condition = (name: string): string | undefined =>
      /if: (.+)/.exec(workflow.slice(workflow.indexOf(`name: ${name}`)))?.[1]?.trim();
    expect(condition('Measure the rule-table arm')).toBe("inputs.arms == 'rules' || inputs.arms == 'all'");
    expect(condition('Measure the llm-link arm')).toBe("inputs.arms == 'llm-link' || inputs.arms == 'all'");
    expect(condition('Measure the shipped arm')).toBe("inputs.arms == 'shipped' || inputs.arms == 'all'");
    expect(condition('Refuse a model arm without a key')).toBe("inputs.arms != 'rules'");
    expect(condition('Probe the endpoint before paying for anything')).toBe("inputs.arms != 'rules'");
  });
});
