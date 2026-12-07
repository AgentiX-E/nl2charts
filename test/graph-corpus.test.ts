/**
 * The Text2Cypher instrument, checked against the graph it claims to measure.
 *
 * A benchmark's failure mode is not a wrong score; it is a score computed over a corpus whose gold
 * queries do not run, or whose comparison cannot tell two answers apart. So the tests below are
 * about the instrument rather than about the pipeline: every gold query executes, the yes/no cases
 * carry both answers, a multiset comparison ignores row and column order and nothing else, and the
 * rule arm still produces readings at all.
 *
 * The last of those deliberately does *not* pin the score. A number in a test is a number nobody
 * can improve without editing the test, and this corpus exists to be improved on.
 */
import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { cypherSchemaOf, createCypherEngine, envelopeOf } from '@agentix-e/nl2charts-node/graph';
import { generateCypherPlan } from '../packages/ai/src/graph-generate.js';
import type { ResultEnvelope } from '@agentix-e/nl2charts-spec';
import { GRAPH_BENCH_CASES, GRAPH_BENCH_FIXTURE } from '../eval/graph/corpus.js';
import { agrees, canonicalRows, runArm, truthOf } from '../eval/graph/run.js';

function rows(...body: readonly (readonly unknown[])[]): ResultEnvelope {
  return { form: 'rows', columns: [], rows: body };
}

describe('the corpus is a corpus', () => {
  it('has unique ids and both answers among the yes/no cases', () => {
    const ids = GRAPH_BENCH_CASES.map((bench) => bench.id);
    expect(new Set(ids).size).toBe(ids.length);
    const yesNo = GRAPH_BENCH_CASES.filter((bench) => bench.yesNo === true);
    expect(yesNo.length).toBeGreaterThanOrEqual(5);
    // A yes/no suite made only of "yes" questions can be passed by a generator that answers "yes",
    // which is the constant-baseline failure a corpus exists to prevent.
    expect(GRAPH_BENCH_CASES.filter((bench) => bench.category === 'boolean').length).toBeGreaterThanOrEqual(4);
  });

  it('covers four categories, each with more than one case', () => {
    for (const category of ['exact', 'aggregation', 'boolean', 'multi-hop'] as const) {
      expect(GRAPH_BENCH_CASES.filter((bench) => bench.category === category).length, category).toBeGreaterThan(1);
    }
  });

  it('every gold query runs, and an empty one is only ever a yes/no answer', async () => {
    const engine = await createCypherEngine(GRAPH_BENCH_FIXTURE);
    try {
      const empty: string[] = [];
      for (const bench of GRAPH_BENCH_CASES) {
        const result = envelopeOf(await engine.run(bench.gold));
        if (result.rows.length === 0) empty.push(bench.id);
      }
      // For a row-shaped question an empty gold would make "returned nothing" score as correct, so
      // every empty gold must be a yes/no case, where the emptiness *is* the answer "No". Round 293
      // moved the second one here: `bool-amit-knows-mit-student`'s published query asked whether a
      // person who studies at MIT knows anybody, which is not the question, and on this fixture it
      // returned a row and so answered "Yes" to a case annotated "No".
      const byId = new Map(GRAPH_BENCH_CASES.map((bench) => [bench.id, bench]));
      for (const id of empty) {
        expect(byId.get(id)?.yesNo, `${id} returns no rows and is not a yes/no case`).toBe(true);
      }
      expect(empty).toContain('bool-paris-cate-interest');
    } finally {
      await engine.close();
    }
  });

  it('holds both answers among the yes/no cases, read from the fixture rather than from prose', async () => {
    // A yes/no suite that is all "No" can be passed by a generator that always says no, and one
    // that is all "Yes" by a generator that always says yes. Counting the truths the gold queries
    // actually return is the only check that cannot drift from the annotation.
    const engine = await createCypherEngine(GRAPH_BENCH_FIXTURE);
    try {
      const truths: boolean[] = [];
      for (const bench of GRAPH_BENCH_CASES) {
        if (bench.yesNo !== true) continue;
        truths.push(truthOf(envelopeOf(await engine.run(bench.gold)).rows));
      }
      expect(truths).toContain(true);
      expect(truths).toContain(false);
    } finally {
      await engine.close();
    }
  });

  it('generates no statement the engine cannot bind, for every label it agrees to describe', async () => {
    // Seven of the rules arm's twenty questions were answered with `RETURN n.name` on a label with
    // no such column, and the failure arrived as a binder exception at execution time. This is that
    // defect as a property rather than as a count: a rule that claims a question either emits a
    // statement this store can run or refuses the question.
    const engine = await createCypherEngine(GRAPH_BENCH_FIXTURE);
    const schema = cypherSchemaOf(GRAPH_BENCH_FIXTURE);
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
        const result = await engine.run(query);
        expect(result.rows.length, label).toBeGreaterThan(0);
      }
      // The property is vacuous if nothing is claimed, which would be a different defect.
      expect(claimed).toBeGreaterThan(0);
    } finally {
      await engine.close();
    }
  });

  it('the schema reports every label and the properties each one has', () => {
    const schema = cypherSchemaOf(GRAPH_BENCH_FIXTURE);
    for (const label of ['Person', 'Post', 'Comment', 'Forum', 'Tag', 'Place', 'Organisation', 'Tagclass']) {
      expect(schema.labels, label).toContain(label);
    }
    const firstName = schema.properties.find((property) => property.name === 'firstName');
    expect(firstName?.labels).toEqual(['Person']);
    const content = schema.properties.find((property) => property.name === 'content');
    expect(content?.labels).toEqual(['Comment', 'Post']);
  });

  it('carries the identifier the fixture declares, and says nothing when it declares none', () => {
    // A loaded graph has no primary key; `pid` is a column like any other until someone says which
    // column addresses a row. The fixture says so, and the schema it produces repeats the fact —
    // without it, a pipeline could only guess from the column's spelling.
    const schema = cypherSchemaOf(GRAPH_BENCH_FIXTURE);
    expect(schema.identifierProperties).toEqual(['pid']);
    const anonymous = cypherSchemaOf({ nodes: GRAPH_BENCH_FIXTURE.nodes, edges: GRAPH_BENCH_FIXTURE.edges });
    expect(anonymous.identifierProperties).toBeUndefined();
  });
});

describe('the comparison is about the answer', () => {
  it('ignores row order and column order', () => {
    expect(canonicalRows([['a', 1], ['b', 2]] as unknown as readonly (readonly unknown[])[])).toBe(canonicalRows([[2, 'b'], [1, 'a']]));
  });

  it('does not ignore a missing or extra value', () => {
    expect(canonicalRows([['a', 1]])).not.toBe(canonicalRows([['a']]));
    expect(canonicalRows([['a', 1]])).not.toBe(canonicalRows([['a', 2]]));
  });

  it('spells every kind of cell one way, including the two a reader never sees', () => {
    // `cellText` promises "a number, a string, a null and a structure each get one spelling", and
    // nothing exercised the last two: `undefined` (a projection of a missing value) and an object
    // (a struct column). Both reach the comparison from a real engine, and a comparison that threw
    // on either would be a runner that fails on a legal answer.
    expect(canonicalRows([[null]])).toBe(canonicalRows([[undefined]]));
    expect(canonicalRows([[{ a: 1 }]])).toBe(canonicalRows([[{ a: 1 }]]));
    expect(canonicalRows([[{ a: 1 }]])).not.toBe(canonicalRows([[{ a: 2 }]]));
  });

  it('distinguishes duplicates, because a multiset is not a set', () => {
    expect(canonicalRows([['a'], ['a']])).not.toBe(canonicalRows([['a']]));
  });

  it('compares an individual by what it names, not by how it is spelled', () => {
    // The reading that found this: five multi-hop SPARQL questions were scored wrong while the
    // model had answered them exactly — it projected `?film` and the human projected the film's
    // name, and both returned the same seven films in the same order. Referential identity is the
    // answer to "which films"; the spelling is what a presentation layer is for.
    const label = (cell: string): string => (cell === 'http://ex/film_Hero' ? 'Hero' : cell);
    expect(canonicalRows([['http://ex/film_Hero']], label)).toBe(canonicalRows([['Hero']], label));
    // A different individual is still a different answer, which is the property that makes the
    // expansion a spelling rule rather than a relaxation of the comparison.
    expect(canonicalRows([['http://ex/film_Avatar']], label)).not.toBe(canonicalRows([['Hero']], label));
    // And with no vocabulary to expand, the strict comparison is what remains.
    expect(canonicalRows([['http://ex/film_Hero']])).not.toBe(canonicalRows([['Hero']]));
  });

  it('reads a truth from rows or from a single boolean', () => {
    expect(truthOf([])).toBe(false);
    expect(truthOf([[false]])).toBe(false);
    expect(truthOf([[true]])).toBe(true);
    expect(truthOf([['x']])).toBe(true);
  });

  it('compares a yes/no case by its truth rather than by its rows', () => {
    const bench = GRAPH_BENCH_CASES.find((candidate) => candidate.id === 'bool-paris-cate-interest');
    if (bench === undefined) throw new Error('the negative control left the corpus');
    // A correct implementation may answer with `count(...) > 0 AS present`, which returns one row
    // and the value false. Comparing rows would call that wrong against the annotated empty result.
    expect(agrees(bench, rows(), rows([false]))).toBe(true);
    expect(agrees(bench, rows(), rows([true]))).toBe(false);
  });

  it('does not accept any non-empty result as a yes', () => {
    // The rules arm scored 3/20 with one statement — `MATCH (n:Tag) RETURN n.name, n.pid` — for
    // three questions whose answer was "Yes". Nine tags do not answer "is there a person with the
    // last name Gurung who moderates a forum tagged Norah_Jones", and a ruler that reads any row as
    // a yes cannot tell the difference. A witness still passes; a different table does not.
    const bench = GRAPH_BENCH_CASES.find((candidate) => candidate.id === 'bool-gurung-moderates-norah-forum');
    if (bench === undefined) throw new Error('the witness case left the corpus');
    expect(agrees(bench, rows(['Gurung']), rows(['Gurung']))).toBe(true);
    expect(agrees(bench, rows(['Gurung']), rows(['Napoleon'], ['Zulu']))).toBe(false);
    // And a truth is always accepted, because a truth is a complete answer.
    expect(agrees(bench, rows(['Gurung']), rows([true]))).toBe(true);
    expect(agrees(bench, rows(['Gurung']), rows([false]))).toBe(false);
  });

  it('compares a row-shaped case by its values', () => {
    const bench = GRAPH_BENCH_CASES.find((candidate) => candidate.id === 'exact-post-ids-lei-zhang-zulu');
    if (bench === undefined) throw new Error('the case left the corpus');
    expect(agrees(bench, rows([962077547172]), rows([962077547172]))).toBe(true);
    expect(agrees(bench, rows([962077547172]), rows([1]))).toBe(false);
  });
});

describe('the rule arm still measures something', () => {
  it('answers some questions and refuses the rest by name', async () => {
    const reading = await runArm('rules');
    expect(reading.total).toBe(GRAPH_BENCH_CASES.length);
    expect(reading.answered).toBeGreaterThan(4);
    const codes = reading.cases
      .filter((item) => item.outcome === 'rejected')
      .map((item) => item.errorCode ?? '');
    for (const code of codes) {
      expect(code.startsWith('NL2C_E_'), code).toBe(true);
    }
    expect(reading.yuan).toBe(0);
  });
});
