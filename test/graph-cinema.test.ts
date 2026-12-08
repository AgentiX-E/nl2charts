/**
 * The second corpus, checked against the graph it claims to measure.
 *
 * `graph-corpus.test.ts` is the same set of questions asked of the first corpus: does every gold
 * run, is an empty gold always a "No", does the corpus hold both truths, can a rule that claims a
 * label actually bind its statement. Those are properties of a *corpus*, so they are asked of the
 * second one too — a second benchmark that is not held to the first one's standards is a benchmark
 * that was added to raise a number.
 *
 * Three checks are this file's own:
 *
 * 1. **No vocabulary in common.** The point of a second graph is that a rule reading LDBC's spellings
 *    from memory cannot pass it. That is only true if the spellings differ, so it is asserted rather
 *    than promised: the label sets are disjoint, no gold names an LDBC label, and no question uses
 *    an LDBC constant.
 * 2. **The multi-pair relationship type is really in the graph.** `bornIn` runs from an `Actor` and
 *    from a `Director` to a `Country`, and both ends are queried by different questions. If the
 *    loader ever drops one pair again, the schema would still list it — the assertion is a query
 *    that crosses both.
 * 3. **The rules arm measures something, and its floor is the same shape as the first corpus's.**
 *    Not the same number: a count is a number nobody can improve without editing the test. What is
 *    pinned is that the arm answers every question with either a statement or a named refusal.
 */
import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { cypherSchemaOf, createCypherEngine, envelopeOf } from '@agentix-e/nl2charts-node/graph';
import { generateCypherPlan } from '../packages/ai/src/graph-generate.js';
import { CINEMA_BENCH_CASES, CINEMA_BENCH_FIXTURE } from '../eval/graph/corpus-cinema.js';
import { GRAPH_BENCH_CASES, GRAPH_BENCH_FIXTURE } from '../eval/graph/corpus.js';
import { runArm, truthOf } from '../eval/graph/run.js';

describe('the second corpus is a corpus', () => {
  it('has unique ids and every category populated', () => {
    const ids = CINEMA_BENCH_CASES.map((bench) => bench.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const category of ['exact', 'aggregation', 'boolean', 'multi-hop'] as const) {
      expect(CINEMA_BENCH_CASES.filter((bench) => bench.category === category).length, category).toBeGreaterThan(1);
    }
    expect(CINEMA_BENCH_CASES).toHaveLength(20);
    // Category counts match the first corpus's, because a cross-schema comparison between corpora
    // with different mixes would be a comparison of the mixes.
    for (const category of ['exact', 'aggregation', 'boolean', 'multi-hop'] as const) {
      expect(
        CINEMA_BENCH_CASES.filter((bench) => bench.category === category).length,
        category,
      ).toBe(GRAPH_BENCH_CASES.filter((bench) => bench.category === category).length);
    }
  });

  it('shares no vocabulary with the first corpus', () => {
    const ldbc = cypherSchemaOf(GRAPH_BENCH_FIXTURE);
    const cinema = cypherSchemaOf(CINEMA_BENCH_FIXTURE);
    expect(cinema.labels.filter((label) => ldbc.labels.includes(label))).toEqual([]);
    expect(cinema.relationshipTypes.filter((type) => ldbc.relationshipTypes.includes(type))).toEqual([]);
    for (const bench of CINEMA_BENCH_CASES) {
      for (const label of ldbc.labels) {
        expect(bench.gold, bench.id).not.toMatch(new RegExp(`:${label}(?![A-Za-z])`));
      }
    }
    // A constant carried across from the published corpus would make the two readings overlap at
    // exactly the points where a memorised answer would help.
    for (const constant of ['Glasgow', 'Paris', 'Napoleon', 'Cate_Blanchett', 'Mumbai', 'Zulu', 'Lei']) {
      for (const bench of CINEMA_BENCH_CASES) {
        expect(bench.question, bench.id).not.toContain(constant);
      }
    }
  });

  it('every gold query runs, and an empty one is only ever a yes/no answer', async () => {
    const engine = await createCypherEngine(CINEMA_BENCH_FIXTURE);
    try {
      const empty: string[] = [];
      for (const bench of CINEMA_BENCH_CASES) {
        expect(envelopeOf(await engine.run(bench.gold)).rows.length > 0 || bench.yesNo === true, bench.id).toBe(true);
        if (envelopeOf(await engine.run(bench.gold)).rows.length === 0) empty.push(bench.id);
      }
      // The three negatives are the three empty golds: a corpus where "No" is only ever said by a
      // boolean cell would let a generator that never returns rows look perfect.
      expect(empty.sort()).toEqual(['bool-ferris-northlight', 'bool-nadar-budget', 'bool-nell-in-salt-road']);
    } finally {
      await engine.close();
    }
  });

  it('holds both answers among the yes/no cases, read from the fixture rather than from prose', async () => {
    const engine = await createCypherEngine(CINEMA_BENCH_FIXTURE);
    try {
      const truths: boolean[] = [];
      for (const bench of CINEMA_BENCH_CASES) {
        if (bench.yesNo !== true) continue;
        truths.push(truthOf(envelopeOf(await engine.run(bench.gold)).rows));
      }
      expect(truths).toContain(true);
      expect(truths).toContain(false);
      expect(truths.filter((value) => value).length).toBeGreaterThanOrEqual(2);
    } finally {
      await engine.close();
    }
  });
});

describe('the second graph is the one the corpus asks about', () => {
  it('carries a relationship type that joins two different label pairs, and both pairs answer', async () => {
    const schema = cypherSchemaOf(CINEMA_BENCH_FIXTURE);
    const ends = (schema.relationshipEnds ?? []).filter((end) => end.type === 'bornIn');
    expect(ends.map((end) => `${end.from}->${end.to}`).sort()).toEqual(['Actor->Country', 'Director->Country']);
    const engine = await createCypherEngine(CINEMA_BENCH_FIXTURE);
    try {
      // One query per pair, because a loader that kept only the first pair would still list both in
      // the schema and would answer the first of these.
      const actor = envelopeOf(await engine.run('MATCH (a:Actor)-[:bornIn]->(c:Country) RETURN count(a)'));
      const director = envelopeOf(await engine.run('MATCH (d:Director)-[:bornIn]->(c:Country) RETURN count(d)'));
      expect(actor.rows).toEqual([[4]]);
      expect(director.rows).toEqual([[1]]);
      // And one pattern that needs both ends at once, which is what a shared node looks like.
      const shared = envelopeOf(
        await engine.run(
          "MATCH (d:Director)-[:bornIn]->(c:Country), (f:Film)-[:filmedIn]->(c) WHERE d.fullName = 'Mira Kestrel' RETURN count(f)",
        ),
      );
      expect(shared.rows).toEqual([[2]]);
    } finally {
      await engine.close();
    }
  });

  it('declares the identifier the fixture names, and the measure the question names is not the first one', () => {
    const schema = cypherSchemaOf(CINEMA_BENCH_FIXTURE);
    expect(schema.identifierProperties).toEqual(['code']);
    const film = schema.properties.filter((property) => property.labels?.includes('Film') === true && property.numeric);
    // `budget` before `runtime`: a rule that projected the first numeric column would answer a
    // question about runtime with budget, and this is the schema that makes that visible.
    expect(film.map((property) => property.name)).toEqual(['code', 'budget', 'runtime', 'year']);
  });

  it('generates no statement the engine cannot bind, for every label it agrees to describe', async () => {
    const engine = await createCypherEngine(CINEMA_BENCH_FIXTURE);
    const schema = cypherSchemaOf(CINEMA_BENCH_FIXTURE);
    try {
      let claimed = 0;
      for (const label of schema.labels) {
        let query: string | undefined;
        try {
          query = generateCypherPlan(`describe the ${label}`, schema).query;
        } catch (error) {
          expect(isNl2ChartsError(error), label).toBe(true);
        }
        if (query === undefined) continue;
        claimed += 1;
        expect((await engine.run(query)).rows.length, label).toBeGreaterThan(0);
      }
      expect(claimed).toBeGreaterThan(0);
    } finally {
      await engine.close();
    }
  });
});

describe('the rule arm still measures something on the second graph', () => {
  it('answers every question with a statement or a named refusal, and spends nothing', async () => {
    const reading = await runArm('rules', { suite: 'cinema' });
    expect(reading.suite).toBe('cinema');
    expect(reading.total).toBe(CINEMA_BENCH_CASES.length);
    expect(reading.cases).toHaveLength(CINEMA_BENCH_CASES.length);
    expect(reading.answered + reading.cases.filter((item) => item.outcome === 'rejected').length).toBe(reading.total);
    for (const item of reading.cases) {
      if (item.outcome !== 'rejected') continue;
      expect(item.errorCode?.startsWith('NL2C_E_'), item.id).toBe(true);
    }
    expect(reading.yuan).toBe(0);
  });
});
