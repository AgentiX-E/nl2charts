/**
 * The census, tested against statements whose difference is known.
 *
 * Every case here is a pair of texts, so a test can state what the shapes are without a store, a
 * model or a run. The one test that matters most is the order: a question that both misspells a
 * constant and omits a `DISTINCT` has to come out as `case`, because the census is claiming to name
 * *the first reason a statement is wrong*, not every reason it is wrong.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RESIDUAL_KINDS,
  censusOf,
  constantsOf,
  edgeColumnsOf,
  formatCensus,
  main,
  parseResidualArgs,
  residualOf,
  unquoteLiteral,
} from '../eval/graph/residual.js';

const GOLD = "MATCH (n:Player)-[r0:playsPosition]->(m0:Position {name: 'shooting guard'}) WITH DISTINCT n RETURN n.name";

describe('unquoteLiteral — the escapes a literal defines, and nothing else', () => {
  it('decodes an escaped quote so two spellings of one award compare equal', () => {
    expect(unquoteLiteral("L\\'Équipe Champion of Champions")).toBe("L'Équipe Champion of Champions");
    expect(unquoteLiteral('a\\\\b')).toBe('a\\b');
    expect(unquoteLiteral('a\\"b')).toBe('a"b');
  });

  it('leaves an escape the dialect does not define as written', () => {
    // Guessing at `\d` would be inventing a decoding the engine does not perform.
    expect(unquoteLiteral('a\\db')).toBe('a\\db');
  });
});

describe('constantsOf — every string a statement binds', () => {
  it('reads both quote styles and decodes both', () => {
    expect(constantsOf('WHERE a.name = \'x\' AND b.name = "y"')).toEqual(['x', 'y']);
  });

  it('is empty for a statement that binds nothing', () => {
    expect(constantsOf('MATCH (n) RETURN count(n)')).toEqual([]);
  });

  it('skips a backticked identifier, which is a name rather than a value', () => {
    expect(constantsOf('MATCH (n:`Player`) RETURN n.`name`')).toEqual([]);
  });
});

describe('edgeColumnsOf — the columns a statement reads off a relationship', () => {
  it('names them as written', () => {
    expect(edgeColumnsOf('WHERE r0.start_year <= 1983 AND r1.year > 1990')).toEqual(['start_year', 'year']);
  });

  it('finds none in a statement that reads only nodes', () => {
    expect(edgeColumnsOf('MATCH (n:Player) RETURN n.name')).toEqual([]);
  });
});

describe('residualOf — the first reason a statement is wrong', () => {
  it('names a constant that differs only in case, with both spellings in the receipt', () => {
    const result = residualOf("MATCH (n:Player)-[:playsPosition]->(p:Position) WHERE p.name = 'Shooting Guard' RETURN n.name", GOLD);
    expect(result.kind).toBe('case');
    expect(result.evidence).toBe("'Shooting Guard' where the human query writes 'shooting guard'");
  });

  it('names a constant the statement binds and the human query does not', () => {
    const result = residualOf("MATCH (n) WHERE n.name = 'Robert Parish' RETURN n.name", GOLD);
    expect(result.kind).toBe('constant');
    expect(result.evidence).toBe("the statement binds 'Robert Parish', which the human query does not");
  });

  it('names a constant the human query binds and the statement omits', () => {
    const result = residualOf('MATCH (n:Player) RETURN n.name', GOLD);
    expect(result.kind).toBe('constant');
    expect(result.evidence).toBe("the human query binds 'shooting guard', which the statement does not");
  });

  it('does not call an escaped constant a different constant', () => {
    const gold = "MATCH (n:Award {name: 'L\\'Équipe'}) RETURN n.name";
    const statement = 'MATCH (n:Award) WHERE n.name = "L\'Équipe" RETURN n.name';
    // Same constant, different quote style and escaping: whatever this is, it is not a constant
    // difference, and a census that said so would send a reader to the escaping rather than the shape.
    expect(residualOf(statement, gold).kind).toBe('structure');
  });

  it('names a relationship column the human query constrains and the statement never reads', () => {
    const gold = "MATCH (n:Team)<-[r0:playsFor]-(m0:Player {name: 'Robert Reid'}) WHERE r0.start_year <= 1983 RETURN n.name";
    const result = residualOf("MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = 'Robert Reid' RETURN t.name", gold);
    expect(result.kind).toBe('edge-property');
    expect(result.evidence).toBe(
      'the human query constrains the relationship column start_year, which the statement does not',
    );
  });

  it('claims the relationship column even when the statement reads a different one', () => {
    // Reading `year` where the schema says `start_year` is the same missing constraint: the column
    // the human query names is not constrained, and the receipt says which one.
    const gold = "MATCH (n)<-[r0:playsFor]-(m0) WHERE r0.start_year <= 1983 RETURN n.name";
    const statement = 'MATCH (n)<-[r:playsFor]-(m) WHERE r.year <= 1983 RETURN n.name';
    const result = residualOf(statement, gold);
    expect(result.kind).toBe('edge-property');
    expect(result.evidence).toContain('start_year');
  });

  it('does not claim the relationship column when the statement constrains it too', () => {
    const gold = "MATCH (n)<-[r0:playsFor]-(m0) WHERE r0.start_year <= 1983 WITH DISTINCT n RETURN n.name";
    const statement = 'MATCH (n)<-[r:playsFor]-(m) WHERE r.start_year <= 1983 RETURN n.name';
    expect(residualOf(statement, gold).kind).toBe('distinct');
  });

  it('names a missing deduplication', () => {
    const gold = 'MATCH (n:Player)-[:playsFor]->(m:Team) WITH DISTINCT n RETURN n.name';
    expect(residualOf('MATCH (n:Player)-[:playsFor]->(m:Team) RETURN n.name', gold).kind).toBe('distinct');
  });

  it('does not claim deduplication when the statement deduplicates too', () => {
    const gold = 'MATCH (n:Player)-[:playsFor]->(m:Team) WITH DISTINCT n RETURN n.name';
    expect(residualOf('MATCH (n:Player)-[:playsFor]->(m:Team) WITH DISTINCT n RETURN n.name', gold).kind).toBe('structure');
  });

  it('reports a refusal as the absence of a statement rather than as a shape', () => {
    expect(residualOf(undefined, GOLD)).toEqual({ kind: 'no-statement', evidence: 'the pipeline refused before writing a statement' });
    expect(residualOf('   ', GOLD).kind).toBe('no-statement');
  });

  it('checks case before deduplication, because the case is why the rows never existed', () => {
    const gold = "MATCH (n)-[r0:playsPosition]->(m0 {name: 'shooting guard'}) WITH DISTINCT n RETURN n.name";
    const statement = "MATCH (n)-[:playsPosition]->(m {name: 'Shooting Guard'}) RETURN n.name";
    expect(residualOf(statement, gold).kind).toBe('case');
  });

  it('does not count a cast\'s type name as a constant the question could bind', () => {
    const gold = 'MATCH (n) WHERE n.date_of_death.year < 2019 RETURN n.name';
    const statement = "MATCH (n) WHERE CAST(substring(n.date_of_death, 1, 4), 'INT64') < 2019 RETURN n.name";
    // `'INT64'` is a type argument. Calling it a constant difference would send a reader to the
    // prompt's vocabulary for a number that is not about vocabulary at all.
    expect(residualOf(statement, gold).kind).toBe('structure');
  });

  it('still counts a real constant that happens to look like a type name', () => {
    const gold = "MATCH (n {name: 'A'}) RETURN n.name";
    expect(residualOf("MATCH (n) WHERE n.name = 'INT64' RETURN n.name", gold).kind).toBe('constant');
  });

  it('falls through to the shape when the constants and the vocabulary agree', () => {
    const gold = "MATCH (n {name: 'Jim Burns'}), (m {name: 'Jean Prioleau'}) RETURN CASE WHEN n.d > m.d THEN n.name ELSE m.name END";
    const statement = "MATCH (n) WHERE n.name IN ['Jim Burns', 'Jean Prioleau'] RETURN n.name";
    expect(residualOf(statement, gold).kind).toBe('structure');
  });
});

const CORPUS = {
  cases: [
    { qid: 'q-case', gold: GOLD },
    { qid: 'q-ok', gold: GOLD },
    { qid: 'q-edge', gold: "MATCH (n)<-[r0:playsFor]-(m) WHERE r0.start_year <= 1983 RETURN n.name" },
    { qid: 'q-refused', gold: GOLD },
    { qid: 'q-broken', gold: GOLD },
  ],
};

describe('censusOf — counts by shape and by outcome', () => {
  const reading = {
    graph: 'nba',
    details: [
      { qid: 'q-case', outcome: 'failed', query: "MATCH (n)-[:p]->(m {name: 'Shooting Guard'}) RETURN n.name" },
      { qid: 'q-ok', outcome: 'passed', query: 'whatever' },
      { qid: 'q-edge', outcome: 'failed', query: 'MATCH (n)<-[:playsFor]-(m) RETURN n.name' },
      { qid: 'q-refused', outcome: 'rejected', query: "MATCH (n)-[:p]->(m {name: 'Shooting Guard'}) RETURN n.name" },
      { qid: 'q-broken', outcome: 'unexecutable', query: "MATCH (n)-[:p]->(m {name: 'Shooting Guard'}) RETURN n.name" },
    ],
  };

  it('counts each shape once, splits it by outcome, and ignores the questions that passed', () => {
    const census = censusOf(reading, CORPUS);
    expect(census.total).toBe(4);
    expect(census.questions).toBe(5);
    const caseRow = census.rows.find((row) => row.kind === 'case');
    expect(caseRow).toMatchObject({ failed: 1, rejected: 1, unexecutable: 1, total: 3 });
    expect(census.rows.find((row) => row.kind === 'edge-property')).toMatchObject({ failed: 1, total: 1 });
    // The rows are the kinds that occurred, in the order they are checked.
    expect(census.rows.map((row) => row.kind)).toEqual(['case', 'edge-property']);
  });

  it('keeps the first receipt per shape, so the table can be argued with', () => {
    const census = censusOf(reading, CORPUS);
    expect(census.rows[0]?.example).toMatchObject({ qid: 'q-case', outcome: 'failed' });
    expect(census.rows[0]?.example?.evidence).toContain("'Shooting Guard'");
  });

  it('refuses a reading scored against another corpus rather than skipping the row', () => {
    expect(() => censusOf({ graph: 'nba', details: [{ qid: 'not-here', outcome: 'failed' }] }, CORPUS)).toThrow(
      /the corpus holds no question not-here/,
    );
  });

  it('refuses an outcome it does not know rather than counting it as a shape', () => {
    expect(() => censusOf({ graph: 'nba', details: [{ qid: 'q-case', outcome: 'skipped' }] }, CORPUS)).toThrow(
      /outcome this census does not know: skipped/,
    );
  });

  it('counts a refusal with no statement as an absence, not as a shape', () => {
    const census = censusOf({ graph: 'nba', details: [{ qid: 'q-refused', outcome: 'rejected' }] }, CORPUS);
    expect(census.rows[0]).toMatchObject({ kind: 'no-statement', rejected: 1 });
  });

  it('holds every kind name the mechanism can produce in one list', () => {
    expect(RESIDUAL_KINDS).toEqual(['no-statement', 'constant', 'case', 'edge-property', 'distinct', 'structure']);
  });
});

describe('formatCensus — the table, largest class first', () => {
  it('orders by count and prints a receipt per row', () => {
    const text = formatCensus(censusOf({
      graph: 'nba',
      details: [
        { qid: 'q-case', outcome: 'failed', query: "MATCH (n)-[:p]->(m {name: 'Shooting Guard'}) RETURN n.name" },
        { qid: 'q-refused', outcome: 'rejected', query: "MATCH (n)-[:p]->(m {name: 'Shooting Guard'}) RETURN n.name" },
        { qid: 'q-edge', outcome: 'failed', query: 'MATCH (n)<-[:playsFor]-(m) RETURN n.name' },
      ],
    }, CORPUS));
    const lines = text.split('\n');
    expect(lines[0]).toBe('nba: 3 of 3 questions did not pass, in 2 shapes');
    // `case` is 2 of 3 and comes first even though `edge-property` is checked later in the mechanism.
    expect(lines[4]).toContain('| `case` | 1 | 1 | 0 | 2 |');
    expect(lines[5]).toContain('| `edge-property` | 1 | 0 | 0 | 1 |');
  });

  it('breaks a tie by the order the mechanism checks, not by the order it heard of them', () => {
    // Two shapes with one question each: the table has to be deterministic, or two readers of the
    // same artifact would describe it differently.
    const text = formatCensus({
      graph: 'nba',
      questions: 2,
      total: 2,
      rows: [
        { kind: 'structure', failed: 1, rejected: 0, unexecutable: 0, total: 1, example: { qid: 'b', outcome: 'failed', kind: 'structure', evidence: 'e' } },
        { kind: 'case', failed: 1, rejected: 0, unexecutable: 0, total: 1, example: { qid: 'a', outcome: 'failed', kind: 'case', evidence: 'e' } },
      ],
    });
    expect(text.split('\n')[4]).toContain('`case`');
    expect(text.split('\n')[5]).toContain('`structure`');
  });

  it('says so when there is nothing to count', () => {
    expect(formatCensus({ graph: 'nba', questions: 270, rows: [], total: 0 })).toBe(
      'nba: all 270 questions passed, so there is no residual to count',
    );
  });
});

describe('the CLI — a dispatch that prints its own diagnosis', () => {
  it('requires a reading and a corpus', () => {
    expect(() => parseResidualArgs(['--reading', 'x.json'])).toThrow(/--reading and --corpus are required/);
    expect(parseResidualArgs(['--reading', 'x.json', '--corpus', 'y.json'])).toEqual({ reading: 'x.json', corpus: 'y.json' });
  });

  it('reads the released corpus as a list of questions and filters it by the reading\'s graph', () => {
    const dir = mkdtempSync(join(tmpdir(), 'residual-'));
    const reading = join(dir, 'reading.json');
    const corpus = join(dir, 'test.json');
    writeFileSync(reading, JSON.stringify({
      graph: 'nba',
      details: [{ qid: 'q1', outcome: 'failed', query: "MATCH (n) WHERE n.name = 'A b' RETURN n.name" }],
    }));
    writeFileSync(corpus, JSON.stringify([
      { qid: 'q1', graph: 'nba', nl_question: 'q', gold_cypher: "MATCH (n) WHERE n.name = 'a b' RETURN DISTINCT n.name" },
      { qid: 'q2', graph: 'movie', nl_question: 'q', gold_cypher: 'MATCH (n) RETURN n' },
    ]));
    const lines: string[] = [];
    expect(main(['--reading', reading, '--corpus', corpus], (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('| `case` | 1 | 0 | 0 | 1 |');
  });

  it('prints to the console when no log is handed to it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'residual-'));
    const reading = join(dir, 'reading.json');
    const corpus = join(dir, 'corpus.json');
    writeFileSync(reading, JSON.stringify({ graph: 'nba', details: [] }));
    writeFileSync(corpus, JSON.stringify({ cases: [] }));
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // The dispatch calls this with one argument, so the default sink is what a green job exercises.
      expect(main(['--reading', reading, '--corpus', corpus])).toBe(0);
      expect(printed).toHaveBeenCalledWith('nba: all 0 questions passed, so there is no residual to count');
    } finally {
      printed.mockRestore();
    }
  });

  it('reads a corpus that has already been parsed into cases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'residual-'));
    const reading = join(dir, 'reading.json');
    const corpus = join(dir, 'corpus.json');
    writeFileSync(reading, JSON.stringify({ graph: 'nba', details: [{ qid: 'q1', outcome: 'rejected' }] }));
    writeFileSync(corpus, JSON.stringify({ cases: [{ qid: 'q1', gold: 'MATCH (n) RETURN n' }] }));
    const lines: string[] = [];
    main(['--reading', reading, '--corpus', corpus], (line) => lines.push(line));
    expect(lines.join('\n')).toContain('| `no-statement` | 0 | 1 | 0 | 1 |');
  });
});
