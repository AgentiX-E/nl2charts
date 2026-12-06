/**
 * The invariant that makes pruning safe to ship: a pruned prompt still contains every word the
 * human query uses.
 *
 * Pruning is a prompt-side change, so a mistake in it does not throw — the model reads a smaller
 * vocabulary, answers with a query about something the prompt never mentioned, and the arm's score
 * falls by an amount nobody can attribute. This test asks the question in the one form that can be
 * answered offline: take the human query, take every symbol in it that the schema knows, and check
 * the pruned DDL still names it. A pruning rule that made a question unanswerable fails here
 * rather than in a paid dispatch.
 */
import { describe, expect, it } from 'vitest';
import { pruneSchema, schemaDdl } from '@agentix-e/nl2charts-ai/graph';
import type { GraphSchema, OntologySchema } from '@agentix-e/nl2charts-spec';
import { openSuite } from '../eval/graph/run.js';

/** Every `http://ex/…` IRI a SPARQL statement names, without brackets. */
function exIris(query: string): readonly string[] {
  return [...new Set([...query.matchAll(/<(http:\/\/ex\/[^>]*)>/gu)].map((match) => match[1] as string))];
}

describe('a pruned prompt still names what the human query uses', () => {
  it('does not touch a Cypher prompt at all, because a value is not a label', async () => {
    // The rule was written for both schema types first, and the first LDBC question refuted it:
    // "people who live in Glasgow" needs `Place` and names no word of it. So the promise this file
    // makes for Cypher is the opposite one — the prompt is byte-identical, and a future change that
    // starts pruning it has to say so here.
    const { engine, port, cases } = await openSuite('cypher');
    try {
      const schema = port.schema as GraphSchema;
      for (const bench of cases) {
        expect(schemaDdl(pruneSchema(schema, bench.question), 'cypher'), bench.id).toBe(
          schemaDdl(schema, 'cypher'),
        );
      }
    } finally {
      await engine.close();
    }
  });

  it('holds for every SPARQL question', async () => {
    const { engine, port, cases } = await openSuite('sparql');
    try {
      const schema = port.schema as OntologySchema;
      for (const bench of cases) {
        const ddl = schemaDdl(pruneSchema(schema, bench.question), 'sparql');
        const needed = exIris(bench.gold);
        expect(needed.length, bench.id).toBeGreaterThan(0);
        for (const iri of needed) {
          // A gold query's IRIs are predicates, classes and individuals, and all three are
          // vocabulary: a pruned prompt that dropped one would be asking a question with a word
          // missing.
          expect(ddl, `${bench.id} needs ${iri}`).toContain(iri);
        }
      }
    } finally {
      await engine.close();
    }
  });

  it('never grows a prompt, and shrinks most of them', async () => {
    // Pruning removes words and adds none. The second half of the assertion is what says the rule
    // is doing something: a suite where every question kept every individual would pass a
    // monotonicity check and buy nothing.
    const { engine, port, cases } = await openSuite('sparql');
    try {
      let shrank = 0;
      for (const bench of cases) {
        const full = schemaDdl(port.schema, 'sparql').length;
        const pruned = schemaDdl(pruneSchema(port.schema, bench.question), 'sparql').length;
        expect(pruned, bench.id).toBeLessThanOrEqual(full);
        if (pruned < full) shrank += 1;
      }
      expect(shrank).toBeGreaterThanOrEqual(15);
    } finally {
      await engine.close();
    }
  });
});
