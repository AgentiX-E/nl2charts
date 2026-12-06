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
import { cypherSchemaOf, createCypherEngine, envelopeOf } from '@agentix-e/nl2charts-node/graph';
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

  it('every gold query runs, and the only empty one is the annotated "No"', async () => {
    const engine = await createCypherEngine(GRAPH_BENCH_FIXTURE);
    try {
      const empty: string[] = [];
      for (const bench of GRAPH_BENCH_CASES) {
        const result = envelopeOf(await engine.run(bench.gold));
        if (result.rows.length === 0) empty.push(bench.id);
      }
      // One empty result is the corpus's negative control (Paris + Cate_Blanchett, annotated "No").
      // More than one means a gold query stopped matching its fixture, which silently converts the
      // case into "returns nothing" and rewards any wrong query that also returns nothing.
      expect(empty).toEqual(['bool-paris-cate-interest']);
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
});

describe('the comparison is about the answer', () => {
  it('ignores row order and column order', () => {
    expect(canonicalRows([['a', 1], ['b', 2]] as unknown as readonly (readonly unknown[])[])).toBe(canonicalRows([[2, 'b'], [1, 'a']]));
  });

  it('does not ignore a missing or extra value', () => {
    expect(canonicalRows([['a', 1]])).not.toBe(canonicalRows([['a']]));
    expect(canonicalRows([['a', 1]])).not.toBe(canonicalRows([['a', 2]]));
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
