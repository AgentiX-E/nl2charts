/**
 * A truncated Turtle document through the product's own loader, not through an injected seam.
 *
 * The seam test says the policy is right; this one says the policy is *wired*. They are different
 * claims and only the second one would have caught the failure that made this work: an engine that
 * refused the whole document because its last IRI never ended.
 */
import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { createSparqlEngine } from '../src/graph-engines.js';

const TRUNCATED = [
  '<http://ex/a> <http://ex/p> "1" .',
  '<http://ex/b> <http://ex/q> "2',
].join('\n');

const WHOLE = [
  '<http://ex/a> <http://ex/p> "1" .',
  '<http://ex/b> <http://ex/q> "2" .',
].join('\n');

describe('createSparqlEngine on a document that stops mid-statement', () => {
  it('loads every statement that ended, and says how much it dropped', async () => {
    const cuts: { text: string; dropped: number }[] = [];
    const engine = await createSparqlEngine({
      data: [TRUNCATED],
      format: 'ttl',
      onTruncated: (cut) => cuts.push({ ...cut }),
    });
    try {
      expect(cuts).toHaveLength(1);
      expect(cuts[0]?.text).toBe('<http://ex/a> <http://ex/p> "1" .');
      expect(cuts[0]?.dropped).toBe(TRUNCATED.length - '<http://ex/a> <http://ex/p> "1" .'.length);
      // The retained statement is queryable: a load that reported success and held nothing would
      // pass a "did it throw" check and fail every question on the graph.
      const result = await engine.run('SELECT ?o WHERE { <http://ex/a> <http://ex/p> ?o }');
      expect(result.rows).toEqual([{ o: '1' }]);
    } finally {
      await engine.close();
    }
  });

  it('does not count the retained statements twice', async () => {
    // The first store read the statements before the cut and then rejected the document. Reusing it
    // for the prefix would hand back two rows where the file holds one, and a count question would
    // be answered with a number the graph does not support.
    const engine = await createSparqlEngine({ data: [TRUNCATED], format: 'ttl' });
    try {
      const result = await engine.run('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }');
      expect(result.rows).toEqual([{ n: '1' }]);
    } finally {
      await engine.close();
    }
  });

  it('leaves a complete document alone, and calls nothing', async () => {
    const cuts: unknown[] = [];
    const engine = await createSparqlEngine({
      data: [WHOLE],
      format: 'ttl',
      onTruncated: (cut) => cuts.push(cut),
    });
    try {
      expect(cuts).toEqual([]);
      const result = await engine.run('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }');
      expect(result.rows).toEqual([{ n: '2' }]);
    } finally {
      await engine.close();
    }
  });

  it('still refuses a document whose defect is not the end of the file', async () => {
    // A missing object is a malformed triple, not a cut one. Cutting here would load the first
    // statement, drop the defect, and report a clean read of a file that has a hole in it.
    const malformed = '<http://ex/a> <http://ex/p> "1" .\n<http://ex/b> <http://ex/p> .';
    await expect(createSparqlEngine({ data: [malformed], format: 'ttl' })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT',
    );
  });

  it('refuses a document with no ended statement to keep', async () => {
    // Cutting to nothing would load an empty graph and answer every question on it wrongly, which
    // is worse than saying the file could not be read: a wrong answer looks like a measurement.
    await expect(createSparqlEngine({ data: ['<http://ex/a> <http://ex/p> "1"'], format: 'ttl' }))
      .rejects.toSatisfy((error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT');
  });
});
