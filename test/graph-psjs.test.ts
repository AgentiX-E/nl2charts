/**
 * PSJS, and the two ways a faithful port can be wrong.
 *
 * The metric is one line of arithmetic — Jaccard over two sets of node identities — and 236 lines of
 * rewriting that decide *which* nodes those are. So the tests here are mostly about the rewriting,
 * and each one names the shape it pins:
 *
 * 1. **The official quirks are kept, not tidied.** `add_variables` only names *anonymous* nodes and
 *    relationships (`(:Team)`, `[:playsFor]`); a named one already has a name. `extract_match_cypher`
 *    stops at an aliased `WITH` but tolerates a bare one. A port that "fixed" either would produce a
 *    number that is not comparable to the published one, which is the only reason to have the metric.
 * 2. **A port that cannot run is a zero, not a skip.** The reference implementation catches the
 *    exception and returns 0.0, so a question whose provenance query the engine rejects still sits in
 *    the denominator. The report keeps that behaviour and adds the count of exceptions beside it, so a
 *    reading that is mostly zeros for a dialect reason cannot be mistaken for a wrong subgraph.
 *
 * The rewriting tests use string fixtures because that is what the official function takes. The
 * arithmetic tests use a stub runner: the subject is the set logic, not the engine.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  addVariables,
  collectExpr,
  statementOf,
  extractMatchCypher,
  main,
  nodeVariables,
  provenanceCypher,
  psjsOf,
  psjsOfReading,
  psjsRates,
  relationshipVariables,
  splitByUnion,
  splitIntoClauses,
} from '../eval/graph/psjs.js';
import type { CypherBenchCase } from '../eval/graph/cypherbench.js';

describe('splitIntoClauses', () => {
  it('splits on clause keywords and keeps each clause with its header', () => {
    expect(splitIntoClauses("MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.name = 'Chicago Bulls' RETURN p.name"))
      .toEqual([
        'MATCH (p:Player)-[:playsFor]->(t:Team)',
        "WHERE t.name = 'Chicago Bulls'",
        'RETURN p.name',
      ]);
  });

  it('treats a two-word clause header as one clause, not as a trailing MATCH', () => {
    expect(splitIntoClauses('OPTIONAL MATCH (p:Player) RETURN p.name'))
      .toEqual(['OPTIONAL MATCH (p:Player)', 'RETURN p.name']);
  });

  it('does not split inside an identifier that merely contains a keyword', () => {
    expect(splitIntoClauses('MATCH (n:Match) RETURN n.returnValue'))
      .toEqual(['MATCH (n:Match)', 'RETURN n.returnValue']);
  });
});

describe('splitByUnion', () => {
  it('splits a top-level UNION into one query per branch', () => {
    expect(splitByUnion('MATCH (a) RETURN a.name UNION MATCH (b) RETURN b.name'))
      .toEqual(['MATCH (a) RETURN a.name', 'MATCH (b) RETURN b.name']);
  });

  it('splits the inside of a CALL block, because the union lives there', () => {
    expect(splitByUnion('CALL { MATCH (a) RETURN a.name UNION MATCH (b) RETURN b.name } RETURN name'))
      .toEqual(['MATCH (a) RETURN a.name', 'MATCH (b) RETURN b.name']);
  });

  it('leaves a CALL block alone when nothing follows the braces to split against', () => {
    expect(splitByUnion('CALL { MATCH (a) RETURN a }')).toEqual(['CALL { MATCH (a) RETURN a }']);
  });

  it('returns the query unchanged when there is no union to split', () => {
    expect(splitByUnion('  MATCH (a) RETURN a.name  ')).toEqual(['MATCH (a) RETURN a.name']);
  });
});

describe('extractMatchCypher', () => {
  it('keeps MATCH and WHERE, and drops the RETURN', () => {
    expect(extractMatchCypher("MATCH (p:Player) WHERE p.age > 30 RETURN p.name"))
      .toBe('MATCH (p:Player) WHERE p.age > 30');
  });

  it('returns nothing when the query does not open with MATCH', () => {
    expect(extractMatchCypher('WITH 1 AS one MATCH (p) RETURN p')).toBeUndefined();
  });

  it('stops at an aliased WITH, because the variables after it are not the ones bound before', () => {
    expect(extractMatchCypher('MATCH (p:Player) WITH p AS q MATCH (q)-[:x]->(t) RETURN t'))
      .toBe('MATCH (p:Player)');
  });

  it('keeps a bare WITH as `WITH *`, which is what carries the bindings forward', () => {
    expect(extractMatchCypher('MATCH (p:Player) WITH p MATCH (p)-[:x]->(t) RETURN t'))
      .toBe('MATCH (p:Player) WITH * MATCH (p)-[:x]->(t)');
  });

  it('drops a trailing WITH rather than leaving it dangling before the collect', () => {
    expect(extractMatchCypher('MATCH (p:Player) WITH p')).toBe('MATCH (p:Player)');
  });
});

describe('addVariables', () => {
  it('names an anonymous relationship and an anonymous node, and leaves named ones alone', () => {
    expect(addVariables('MATCH (p:Player)-[:playsFor]-(:Team {name:"Sacramento Kings"})'))
      .toBe('MATCH (p:Player)-[rtmp0:playsFor]-(ntmp0:Team {name:"Sacramento Kings"})');
  });

  it('numbers variables across clauses, so two clauses never collide', () => {
    expect(addVariables('MATCH (:A)-[:x]->(:B) MATCH (:C)-[:y]->(:D)'))
      .toBe('MATCH (ntmp0:A)-[rtmp0:x]->(ntmp1:B) MATCH (ntmp2:C)-[rtmp1:y]->(ntmp3:D)');
  });

  it('leaves a property block on a named node untouched', () => {
    expect(addVariables('MATCH (p:Player {name: "LeBron James"})')).toBe('MATCH (p:Player {name: "LeBron James"})');
  });
});

describe('collectExpr', () => {
  it('collects one expression per variable, joined so the ids form one list', () => {
    expect(collectExpr(['p', 't'], (v) => `elementId(${v})`))
      .toBe('collect(distinct elementId(p)) + collect(distinct elementId(t))');
  });

  it('is an empty list rather than nothing, because `WITH  AS elemIds` is a syntax error', () => {
    expect(collectExpr([], (v) => `elementId(${v})`)).toBe('[]');
  });
});

describe('nodeVariables and relationshipVariables', () => {
  it('lists the node variables bound by MATCH clauses, after naming the anonymous ones', () => {
    expect(nodeVariables(addVariables('MATCH (p:Player)-[:playsFor]->(:Team)'))).toEqual(['ntmp0', 'p']);
  });

  it('lists the relationship variables, sorted and deduplicated', () => {
    expect(relationshipVariables(addVariables('MATCH (:A)-[:x]->(:B)-[:y]->(:C)')))
      .toEqual(['rtmp0', 'rtmp1']);
  });

  it('reads no variables out of a clause that binds none', () => {
    expect(nodeVariables('RETURN 1')).toEqual([]);
    expect(relationshipVariables('RETURN 1')).toEqual([]);
  });

  it('reads an OPTIONAL MATCH clause too, because a subgraph fetched optionally is still fetched', () => {
    const named = addVariables('OPTIONAL MATCH (:A)-[:x]->(:B)');
    expect(nodeVariables(named)).toEqual(['ntmp0', 'ntmp1']);
    expect(relationshipVariables(named)).toEqual(['rtmp0']);
  });

  it('ignores variables that are only bound after the MATCH, which the subgraph does not touch', () => {
    expect(nodeVariables(addVariables('MATCH (p:Player) WITH * MATCH (p)-[:x]->(t:Team)'))).toEqual(['p', 't']);
  });
});

describe('provenanceCypher', () => {
  it('collects the element ids of every node the MATCH binds, and unwinds them into one column', () => {
    expect(provenanceCypher("MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.name = 'Chicago Bulls' RETURN p.name"))
      .toBe("MATCH (p:Player)-[rtmp0:playsFor]->(t:Team) WHERE t.name = 'Chicago Bulls'"
        + ' WITH collect(distinct elementId(p)) + collect(distinct elementId(t)) AS elemIds'
        + ' UNWIND elemIds AS elemId RETURN elemId AS elemId');
  });

  it('names the returned column after the caller, because two provenance queries are unioned', () => {
    expect(provenanceCypher('MATCH (p:Player) RETURN p.name', { returnVar: 'elemId1' }))
      .toContain('RETURN elemId AS elemId1');
  });

  it('unions one provenance query per union branch rather than one subgraph for the whole text', () => {
    expect(provenanceCypher('MATCH (a:A) RETURN a UNION MATCH (b:B) RETURN b')).toBe(
      'MATCH (a:A) WITH collect(distinct elementId(a)) AS elemIds UNWIND elemIds AS elemId RETURN elemId AS elemId'
      + ' UNION '
      + 'MATCH (b:B) WITH collect(distinct elementId(b)) AS elemIds UNWIND elemIds AS elemId RETURN elemId AS elemId',
    );
  });

  it('returns an empty column when there is no MATCH at all, which is a legitimate zero', () => {
    expect(provenanceCypher('RETURN 1 AS one')).toBe('UNWIND [] AS elemId RETURN elemId AS elemId');
  });

  it('takes the identity expression from the caller, because the two engines spell it differently', () => {
    expect(provenanceCypher('MATCH (p:Player) RETURN p.name', { idOf: (variable) => `id(${variable})` }))
      .toContain('WITH collect(distinct id(p)) AS elemIds');
  });
});

describe('psjsOf', () => {
  const rows = (...ids: string[]) => ({ columns: ['elemId'], rows: ids.map((id) => ({ elemId: id })) });

  it('is one when the two statements are the same text, without touching the engine', async () => {
    const run = vi.fn();
    const score = await psjsOf('MATCH (a) RETURN a', 'MATCH (a) RETURN a', run);
    expect(score).toEqual({ value: 1, outcome: 'identical' });
    expect(run).not.toHaveBeenCalled();
  });

  it('is the Jaccard index of the two subgraphs', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce(rows('1', '2'))
      .mockResolvedValueOnce(rows('2', '3'));
    const score = await psjsOf('MATCH (a) RETURN a', 'MATCH (b) RETURN b', run);
    expect(score).toEqual({ value: 1 / 3, outcome: 'scored' });
  });

  it('is zero when the two subgraphs are disjoint, and when both are empty', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce(rows('1')).mockResolvedValueOnce(rows('2'))
      .mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows());
    expect((await psjsOf('MATCH (a) RETURN a', 'MATCH (b) RETURN b', run)).value).toBe(0);
    expect((await psjsOf('MATCH (c) RETURN c', 'MATCH (d) RETURN d', run)).value).toBe(0);
  });

  it('is one when both sides bind the same nodes by different routes', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce(rows('7', '8')).mockResolvedValueOnce(rows('8', '7'));
    expect((await psjsOf('MATCH (a)-->(b) RETURN a', 'MATCH (b)<--(a) RETURN a', run)).value).toBe(1);
  });

  it('takes a struct identity as a value, because Kuzu returns `{table, offset}` rather than a string', async () => {
    const struct = { columns: ['elemId'], rows: [{ elemId: { table: 0, offset: 1 } }, { elemId: { table: 0, offset: 2 } }] };
    const run = vi.fn().mockResolvedValueOnce(struct).mockResolvedValueOnce(struct);
    expect((await psjsOf('MATCH (a) RETURN a', 'MATCH (b) RETURN b', run)).value).toBe(1);
  });

  it('reads a result whose driver reported no columns, which is what an empty answer looks like', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ columns: [], rows: [] })
      .mockResolvedValueOnce({ columns: [], rows: [] });
    expect(await psjsOf('MATCH (a) RETURN a', 'MATCH (b) RETURN b', run)).toEqual({ value: 0, outcome: 'scored' });
  });

  it('is zero with an exception outcome when the engine refuses the predicted statement', async () => {
    const run = vi.fn().mockResolvedValueOnce(rows('1')).mockRejectedValueOnce(new Error('no such function'));
    expect(await psjsOf('MATCH (a) RETURN a', 'MATCH (b) RETURN b', run))
      .toEqual({ value: 0, outcome: 'exception' });
  });

  it('asks the engine for the target first, so a question can be dropped for a dialect gap once', async () => {
    const run = vi.fn().mockResolvedValueOnce(rows('1')).mockResolvedValueOnce(rows('1'));
    await psjsOf('MATCH (a) RETURN a', 'MATCH (b) RETURN b', run);
    expect(run.mock.calls[0]?.[0]).toContain('elemId1');
    expect(run.mock.calls[1]?.[0]).toContain('elemId2');
  });
});

describe('statementOf — the three places a statement can be', () => {
  it('prefers the first pass, falls back to the failing sample, then to a failure on a passed question', () => {
    expect(statementOf({ qid: 'a', statement: 's', query: 'q' })).toBe('s');
    expect(statementOf({ qid: 'a', query: 'q', firstFailure: { query: 'f' } })).toBe('q');
    expect(statementOf({ qid: 'a', firstFailure: { query: 'f' } })).toBe('f');
    expect(statementOf({ qid: 'a' })).toBeUndefined();
  });
});

describe('psjsRates', () => {
  it('divides by every question, not by the ones that scored, because that is what the paper does', () => {
    const rates = psjsRates([
      { qid: 'a', psjs: 1, outcome: 'identical' },
      { qid: 'b', psjs: 0.5, outcome: 'scored' },
      { qid: 'c', psjs: 0, outcome: 'exception' },
    ]);
    expect(rates).toEqual({ psjs: 0.5, scored: 1, exceptions: 1, absent: 0, total: 3, identical: 1 });
  });

  it('reports zero rather than NaN over no questions at all', () => {
    expect(psjsRates([])).toEqual({ psjs: 0, scored: 0, exceptions: 0, absent: 0, total: 0, identical: 0 });
  });
});

describe('psjsOfReading — the denominator is the corpus', () => {
  const cases: CypherBenchCase[] = [
    { qid: 'a', graph: 'nba', question: '', gold: 'MATCH (p:Player) RETURN p.name', answer: [['Kareem']] },
    { qid: 'b', graph: 'nba', question: '', gold: 'MATCH (p:Player) RETURN p.name', answer: [['Kareem']] },
    { qid: 'c', graph: 'nba', question: '', gold: 'MATCH (p:Player) RETURN p.name', answer: [['Kareem']] },
  ];
  const rows = { columns: ['elemId'], rows: [{ elemId: 'x' }] };

  it('scores a question whose statement the artifact recorded', async () => {
    const result = await psjsOfReading({
      graph: 'nba',
      corpus: [cases[0]!],
      reading: { cases: [{ qid: 'a' }], details: [{ qid: 'a', outcome: 'passed', statement: 'MATCH (p:Player) RETURN p.name' }] },
      run: async () => rows,
    });
    expect(result.rates).toEqual({ psjs: 1, scored: 0, exceptions: 0, absent: 0, total: 1, identical: 1 });
    expect(result.missing).toEqual([]);
  });

  it('counts a refusal as a zero, because answering nothing fetched no subgraph', async () => {
    const result = await psjsOfReading({
      graph: 'nba',
      corpus: [cases[0]!],
      reading: { cases: [{ qid: 'a' }], details: [{ qid: 'a', outcome: 'rejected' }] },
      run: async () => rows,
    });
    expect(result.rates).toEqual({ psjs: 0, scored: 0, exceptions: 0, absent: 1, total: 1, identical: 0 });
    expect(result.missing).toEqual([]);
  });

  it('handles a reading with no details at all, which is what an empty artifact looks like', async () => {
    const result = await psjsOfReading({
      graph: 'nba',
      corpus: [cases[0]!],
      reading: { cases: [{ qid: 'a' }] },
      run: async () => rows,
    });
    expect(result.missing).toEqual(['a']);
  });

  it('reports a pass with no statement as missing, because that is an artifact gap and not a zero', async () => {
    const result = await psjsOfReading({
      graph: 'nba',
      corpus: [cases[0]!],
      reading: { cases: [{ qid: 'a' }], details: [{ qid: 'a', outcome: 'passed' }] },
      run: async () => rows,
    });
    expect(result.missing).toEqual(['a']);
    expect(result.rates.total).toBe(0);
  });

  it('carries the coordinate of the reading it was computed from, so a pool can refuse to mix runs', async () => {
    const result = await psjsOfReading({
      graph: 'nba',
      corpus: [cases[0]!],
      reading: {
        commit: 'abc1234', arm: 'llm-link', samples: 3,
        cases: [{ qid: 'a' }],
        details: [{ qid: 'a', outcome: 'passed', statement: 'MATCH (p:Player) RETURN p.name' }],
      },
      run: async () => rows,
    });
    expect(result).toMatchObject({ commit: 'abc1234', arm: 'llm-link', passes: 3 });
  });

  it('drops an unrecognised question from the denominator only by reporting it, never silently', async () => {
    const result = await psjsOfReading({
      graph: 'nba',
      corpus: cases,
      reading: {
        cases: [{ qid: 'a' }],
        details: [
          { qid: 'a', outcome: 'passed', statement: 'MATCH (p:Player) RETURN p.name' },
          { qid: 'b', outcome: 'rejected' },
        ],
      },
      run: async () => rows,
    });
    expect(result.rates.total).toBe(2);
    expect(result.missing).toEqual(['c']);
  });
});

describe('main — the CLI', () => {
  const archive = {
    entities: [
      { eid: 'Player#1', label: 'Player', name: 'Kareem', properties: {} },
      { eid: 'Player#2', label: 'Player', name: 'Magic', properties: {} },
    ],
    relations: [],
  };
  const corpus = [{
    qid: 'q-1',
    graph: 'nba',
    nl_question: 'Which players are there?',
    gold_cypher: 'MATCH (p:Player) RETURN p.name AS name',
    answer_json: '[["Kareem"],["Magic"]]',
  }];

  function fixtures(reading: unknown): { corpusPath: string; kgPath: string; readingPath: string } {
    const directory = mkdtempSync(join(tmpdir(), 'psjs-'));
    const corpusPath = join(directory, 'test.json');
    const kgPath = join(directory, 'nba_simplekg.json');
    const readingPath = join(directory, 'real-nba.json');
    writeFileSync(corpusPath, JSON.stringify(corpus));
    writeFileSync(kgPath, JSON.stringify(archive));
    writeFileSync(readingPath, JSON.stringify(reading));
    return { corpusPath, kgPath, readingPath };
  }

  it('prints usage when an argument is missing rather than throwing', async () => {
    const lines: string[] = [];
    expect(await main(['--corpus', 'x.json'], {}, (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('usage: psjs');
  });

  it('refuses a graph the released test set does not cover', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({ cases: [], details: [] });
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'wikidata'], {}, (line) => lines.push(line))).toBe(2);
    expect(lines).toEqual(['not a released graph: wikidata']);
  });

  it('prints through the console when a caller passes no sink', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({
      cases: [{ qid: 'q-1', correct: true }],
      details: [{ qid: 'q-1', outcome: 'passed', statement: 'MATCH (p:Player) RETURN p.name AS name' }],
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'nba'])).toBe(0);
      expect(spy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('PSJS 1.0000');
    } finally {
      spy.mockRestore();
    }
  });

  it('runs the real engine, prints the rate, and writes the report', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({
      graph: 'nba',
      cases: [{ qid: 'q-1', correct: true }],
      // Not the gold text: the point of this case is that the in-process engine is really asked.
      details: [{ qid: 'q-1', outcome: 'passed', statement: "MATCH (p:Player) WHERE p.name = 'Kareem' RETURN p.name AS name" }],
    });
    const out = join(mkdtempSync(join(tmpdir(), 'psjs-out-')), 'psjs-nba.json');
    const lines: string[] = [];
    const code = await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'nba', '--out', out], {}, (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines[0]).toContain('PSJS 0.5000 over 1 of 1 questions');
    const written = JSON.parse(readFileSync(out, 'utf8')) as { rates: { psjs: number } };
    expect(written.rates.psjs).toBe(0.5);
  });

  it('refuses an empty password the same way it refuses a missing one', async () => {
    const { corpusPath, readingPath } = fixtures({ cases: [{ qid: 'q-1' }], details: [] });
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--graph', 'nba'], { NEO4J_PASSWORD: '' }, (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('NEO4J_PASSWORD is required');
  });

  it('refuses to run against nothing when no store was named', async () => {
    const { corpusPath, readingPath } = fixtures({ cases: [{ qid: 'q-1' }], details: [] });
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--graph', 'nba'], { env_placeholder: '' } as unknown as NodeJS.ProcessEnv, (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain('NEO4J_PASSWORD is required');
  });

  it('measures the dispatch store when only NEO4J_PASSWORD is set, and counts an unreachable one as a refusal', async () => {
    const { corpusPath, readingPath } = fixtures({
      cases: [{ qid: 'q-1', correct: true }],
      // Deliberately not the gold text: identical statements short-circuit to one without a query,
      // and this test is about the store being reached (and failing to answer).
      details: [{ qid: 'q-1', outcome: 'passed', statement: "MATCH (p:Player) WHERE p.name = 'Kareem' RETURN p.name AS name" }],
    });
    const lines: string[] = [];
    const code = await main(
      ['--corpus', corpusPath, '--reading', readingPath, '--graph', 'nba'],
      { NEO4J_PASSWORD: 'benchpass', NEO4J_URL: 'http://127.0.0.1:1' },
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    expect(lines[0]).toContain('1 refused');
  });

  it('uses the documented host when the environment names only a password', async () => {
    const { corpusPath, readingPath } = fixtures({
      cases: [{ qid: 'q-1', correct: true }],
      details: [{ qid: 'q-1', outcome: 'passed', statement: "MATCH (p:Player) WHERE p.name = 'Kareem' RETURN p.name AS name" }],
    });
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--graph', 'nba'], { NEO4J_PASSWORD: 'benchpass' }, (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toContain('1 refused');
  });

  it('exits one when the artifact cannot be asked about every question', async () => {
    const { corpusPath, kgPath, readingPath } = fixtures({ cases: [{ qid: 'q-1', correct: true }], details: [] });
    const lines: string[] = [];
    expect(await main(['--corpus', corpusPath, '--reading', readingPath, '--kg', kgPath, '--graph', 'nba'], {}, (line) => lines.push(line))).toBe(1);
    expect(lines[1]).toContain('carry no statement');
  });
});

/**
 * Backticked identifiers, which cost this repository a wrong number before they were recognised.
 *
 * The reference implementation's variable extractor is `\((\w+)`, and this pipeline writes
 * `` (`p`:`Person`) `` — so every node a backticked pattern binds was read as *no node at all*, its
 * provenance set was the empty set, and the Jaccard was zero. Two thirds of one graph's questions
 * scored zero for a reason that had nothing to do with the model: the metric could not see the
 * variables. The fix is intent-preserving — a backticked variable is the same variable — and the
 * tests below pin both halves of that claim: the quoted spelling is collected, and the unquoted
 * spelling is still collected exactly as before, so a corpus written without backticks keeps the
 * number it had.
 */
describe('nodeVariables and relationshipVariables — quoted identifiers', () => {
  it('collects a node variable written with backticks, keeping its spelling', () => {
    expect(nodeVariables('MATCH (`p`:`Person`)-[:`playsFor`]->(`t`:`Team`)')).toEqual(['`p`', '`t`']);
    expect(relationshipVariables('MATCH (`p`:`Person`)-[`r`:`playsFor`]->(`t`:`Team`)')).toEqual(['`r`']);
  });

  it('gives a quoted statement and its unquoted twin the same bindings', () => {
    const plain = nodeVariables('MATCH (p:Person)-[:playsFor]->(t:Team)');
    const quoted = nodeVariables('MATCH (`p`:`Person`)-[:`playsFor`]->(`t`:`Team`)').map((name) => name.replace(/`/g, ''));
    expect(quoted).toEqual(plain);
  });

  it('names an anonymous node whose label is quoted, so it is collected', () => {
    // Without this, `` (`:`Person` {`name`: 'Russia'}) `` binds nothing and the anchor the question
    // is about leaves the subgraph.
    const named = addVariables('MATCH (:`Person` {`name`: \'Russia\'})-[`r`:`foundedBy`]-()');
    expect(named).toBe('MATCH (ntmp0:`Person` {`name`: \'Russia\'})-[`r`:`foundedBy`]-()'.replace('foundedBy', 'foundedBy'));
    expect(nodeVariables(named)).toEqual(['ntmp0']);
  });

  it('does not read a quoted property name as a node binding', () => {
    // The property block is masked before the pattern is read, and a quoted key is the case where a
    // naive `(\w+)` would otherwise find `name` inside `{`name`: 'Russia'}`.
    expect(nodeVariables('MATCH (p:Person {`name`: \'Russia\'})')).toEqual(['p']);
  });

  it('collects one binding when a pattern spells the same variable both ways', () => {
    // One variable, two spellings, one binding — and the spelling kept is the first one seen, because
    // that is the one the rest of the pattern was written against.
    expect(nodeVariables('MATCH (p:Person)-[:x]->(`p`:Person)')).toEqual(['p']);
  });
});
