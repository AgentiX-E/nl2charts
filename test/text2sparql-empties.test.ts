/**
 * The census that decides whether the empty-result turn is worth buying again.
 *
 * Round 347 emptied fourteen questions out of the `answer-returned-nothing` bucket for free, which
 * leaves 49 whose composition nobody knows. The plan refuses to spend on that turn until the
 * composition is known, so the assertions here are about the *classification*: a blank gold is not a
 * failure, a name the graph does not hold is a defect in a repair that was supposed to be free, a
 * literal the graph does not hold is the class a turn can plausibly fix, and a statement whose names
 * and literals all resolve but which returns nothing is a structural error.
 *
 * The order is asserted, not just the buckets. `nameAbsent` is tested on a row that also writes an
 * absent literal: if the literal test ran first, the row would be reported as the class a paid turn
 * fixes when the free repair should have caught it.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OntologySchema } from '@agentix-e/nl2charts-spec';
import {
  absentNamesIn,
  describeEmpties,
  emptyCensus,
  literalsWritten,
  main,
  namesWritten,
  onFailure,
  parseEmptiesArgs,
  readEmpties,
  rewriteToUniqueCandidates,
  type EmptyRow,
  type EmptySettings,
} from '../eval/text2sparql/empties.js';
import { readOntology, schemaOf } from '../eval/text2sparql/ontology.js';
import type { GraphRunner } from '../eval/text2sparql/repair.js';

const BASE = 'http://valuenet/ontop/';

const GRAPH = [
  `<${BASE}concert/1> a <${BASE}concert> .`,
  `<${BASE}concert/1> <${BASE}concert#concert_name> "Wacken" .`,
  `<${BASE}concert/1> <${BASE}concert#ref-stadium_id> <${BASE}stadium/1> .`,
  `<${BASE}stadium/1> a <${BASE}stadium> .`,
  '',
].join('\n');

const SCHEMA: OntologySchema = schemaOf(readOntology(GRAPH), 'concert_singer');

const GOLD = `SELECT ?s WHERE { ?s a <${BASE}stadium> }`;
const EMPTY_GOLD = `SELECT ?s WHERE { ?s a <${BASE}nothing> }`;
const EMPTY_ANSWER = `SELECT ?s WHERE { ?s a <${BASE}concert> . ?s <${BASE}concert#ref-stadium_id> <${BASE}stadium/9> }`;

/** A graph whose answers are set by the test, with the same shape `openerOf` returns. */
function fakeGraph(options: {
  readonly goldRows?: number;
  /** Rows the blank-gold query returns. Defaults to one, so a test must ask for a blank gold. */
  readonly blankGoldRows?: number;
  /** Further statements that are golds, so a row can be paired with a wider or narrower one. */
  readonly golds?: readonly string[];
  readonly answerRows?: number;
  readonly answerOk?: boolean;
  readonly held?: readonly string[];
}): GraphRunner {
  return {
    run: async (statement: string) => {
      if (statement.startsWith('ASK')) {
        const written = /"([^"]*)"/u.exec(statement)?.[1] ?? '';
        const holds = (options.held ?? []).includes(written);
        return { ok: true, rows: holds ? [{ held: { value: true } }] : [] };
      }
      if (statement === GOLD) {
        return { ok: true, rows: Array.from({ length: options.goldRows ?? 1 }, () => ({ s: { value: 'x' } })) };
      }
      if ((options.golds ?? []).includes(statement)) {
        return { ok: true, rows: Array.from({ length: options.goldRows ?? 1 }, () => ({ s: { value: 'x' } })) };
      }
      if (statement === EMPTY_GOLD) {
        return { ok: true, rows: Array.from({ length: options.blankGoldRows ?? 1 }, () => ({ s: { value: 'x' } })) };
      }
      if (options.answerOk === false) return { ok: false, why: 'parse error at line 1' };
      return { ok: true, rows: Array.from({ length: options.answerRows ?? 0 }, () => ({ s: { value: 'y' } })) };
    },
    close: async () => {},
  };
}

const row = (query: string, gold: string = GOLD, index = 1): EmptyRow => ({
  index, kg: 'concert_singer', question: 'Which concerts were in a stadium?', query, gold,
});

async function censusOf(rows: readonly EmptyRow[], graph: GraphRunner) {
  const settings: EmptySettings = {
    rows,
    schemas: new Map([['concert_singer', SCHEMA]]),
    open: async () => graph,
  };
  return emptyCensus(settings);
}

describe('reading the names a statement writes', () => {
  it('resolves a prefixed name through the statement`s own declaration', () => {
    const names = namesWritten(`PREFIX c: <${BASE}concert#> SELECT ?n WHERE { ?x c:concert_name ?n }`);
    expect(names.map((name) => name.iri)).toEqual([`${BASE}concert#concert_name`]);
  });

  it('reports a prefixed name the statement never declared, rather than dropping it', () => {
    const names = namesWritten('SELECT ?n WHERE { ?x zz:concert_name ?n }');
    expect(names).toEqual([{ iri: undefined, written: 'zz:concert_name' }]);
  });

  it('leaves literals and comments alone, because neither is a name', () => {
    const names = namesWritten(`SELECT ?s WHERE { ?s <${BASE}concert> "${BASE}concert" } # <${BASE}x>`);
    expect(names.map((name) => name.written)).toEqual([`${BASE}concert`]);
  });
});

describe('reading the literals a statement writes', () => {
  it('returns the value without the quotes it was written in', () => {
    expect(literalsWritten(`FILTER(?n = 'Anguilla')`)).toEqual(['Anguilla']);
    expect(literalsWritten('FILTER(?n = """two words""")')).toEqual(['two words']);
  });

  it('keeps an escaped quote inside one value', () => {
    expect(literalsWritten(`FILTER(?n = "a\\"b")`)).toEqual(['a\\"b']);
  });

  it('keeps an unterminated literal as the rest of the statement rather than dropping it', () => {
    // A statement the model cut short is one the engine will reject; the census must still see the
    // value so the row is classified by what it wrote, not by the scanner's recovery.
    expect(literalsWritten(`FILTER(?n = "cut`)).toEqual(['cut']);
  });

  it('finds no literal where the filter wrote a bare number, and that is the stated blind spot', () => {
    expect(literalsWritten('FILTER(?year = 2014)')).toEqual([]);
  });
});

describe('the names the archive does not declare', () => {
  const vocabulary = [`${BASE}concert`, `${BASE}concert#concert_name`];

  it('names the archive`s own spelling that the schema does not hold', () => {
    const query = `SELECT ?c WHERE { ?c a <${BASE}concert#concert> }`;
    expect(absentNamesIn(query, vocabulary)).toEqual([`${BASE}concert#concert`]);
  });

  it('leaves a foreign namespace out of it, because xsd is not the graph`s vocabulary', () => {
    const query = `SELECT ?c WHERE { ?c <${BASE}concert#concert_name> ?n FILTER(DATATYPE(?n) = <http://www.w3.org/2001/XMLSchema#string>) }`;
    expect(absentNamesIn(query, [...vocabulary, 'http://www.w3.org/2001/XMLSchema#string'])).toEqual([]);
  });

  it('unescapes a local name, because the escape is spelling and not part of the IRI', () => {
    // `PN_LOCAL_ESC` writes a `#` inside a local name as `\#`. Left in, the name resolves to an IRI
    // the schema cannot hold, and a correct answer is reported as a name the graph does not have.
    const query = 'PREFIX : <http://valuenet/ontop/> SELECT ?d WHERE { ?x :degree_programs\\#ref-department_id ?d }';
    const vocabulary = ['http://valuenet/ontop/degree_programs#ref-department_id'];
    expect(namesWritten(query).map((name) => name.iri)).toEqual(vocabulary);
    expect(absentNamesIn(query, vocabulary)).toEqual([]);
  });

  it('reports a prefixed name with no declaration as the spelling to search for', () => {
    expect(absentNamesIn('SELECT ?x WHERE { ?x zz:name ?n }', [])).toEqual(['zz:name']);
  });

  it('counts a name once, however many triple patterns repeat it', () => {
    const query = `SELECT ?c WHERE { ?c a <${BASE}concert#concert> . ?d a <${BASE}concert#concert> }`;
    expect(absentNamesIn(query, vocabulary)).toHaveLength(1);
  });
});

describe('the four classes, in the order they are tested', () => {
  it('says a blank gold is not a failure, before asking anything about the answer', async () => {
    const census = await censusOf([row(EMPTY_ANSWER, EMPTY_GOLD)], fakeGraph({ blankGoldRows: 0 }));
    expect(census.counts.blankGold).toBe(1);
    expect(census.counts.nameAbsent).toBe(0);
  });

  it('blames the free repair, not the paid turn, when a name is still absent', async () => {
    // The row writes both an absent name and an absent literal. The name must win: the schema holds
    // the spelling, so this is a lookup that did not happen, not a value the model got wrong.
    const query = `SELECT ?s WHERE { ?s a <${BASE}concert#concert> FILTER(?n = "Nowhere") }`;
    const census = await censusOf([row(query)], fakeGraph({ held: [] }));
    expect(census.counts.nameAbsent).toBe(1);
    expect(census.rows[0]?.absentNames).toEqual([`${BASE}concert#concert`]);
    expect(census.rows[0]?.absentLiterals).toEqual([]);
  });

  it('names the literal class when every name resolves and a value does not occur in the graph', async () => {
    const query = `SELECT ?s WHERE { ?s a <${BASE}concert> FILTER(?n = "Nowhere") }`;
    const census = await censusOf([row(query)], fakeGraph({ held: [] }));
    expect(census.counts.literalAbsent).toBe(1);
    expect(census.rows[0]?.absentLiterals).toEqual(['Nowhere']);
    expect(census.absentLiterals).toEqual(['Nowhere']);
  });

  it('keeps a row in the structural class when the graph holds the literal it wrote', async () => {
    const query = `SELECT ?s WHERE { ?s a <${BASE}concert> FILTER(?n = "Wacken") }`;
    const census = await censusOf([row(query)], fakeGraph({ held: ['Wacken'] }));
    expect(census.counts.structure).toBe(1);
    expect(census.rows[0]?.absentLiterals).toEqual([]);
  });

  it('does not count an answer that returned rows, because it is not in this population', async () => {
    // The first run of this tool reported 950 "empty" answers on a board whose empty bucket holds 49,
    // because it classified every row of the answer file instead of the rows that returned nothing.
    const census = await censusOf([row(EMPTY_ANSWER), row(EMPTY_ANSWER, GOLD, 2)], fakeGraph({ answerRows: 2 }));
    expect(census.rows).toEqual([]);
    expect(census.counts.structure).toBe(0);
  });

  it('gives a gold the engine rejected its own class, so a gold failure is not read as an answer one', async () => {
    const census = await censusOf([row(EMPTY_ANSWER, GOLD)], { ...fakeGraph({}), run: async (statement: string) => (
      statement === GOLD ? { ok: false, why: 'gold parse error' } : { ok: true, rows: [] }
    ) });
    expect(census.counts.goldWouldNotRun).toBe(1);
    expect(census.counts.blankGold).toBe(0);
  });

  it('gives a statement the engine rejected its own class rather than calling it structural', async () => {
    const census = await censusOf([row(EMPTY_ANSWER)], fakeGraph({ answerOk: false }));
    expect(census.counts.wouldNotRun).toBe(1);
    expect(census.counts.structure).toBe(0);
  });

  it('treats an empty answer as one that would not run, because it is not a statement', async () => {
    const census = await censusOf([row('   ')], fakeGraph({}));
    expect(census.counts.wouldNotRun).toBe(1);
  });
});

describe('what the census refuses to guess', () => {
  it('leaves a graph it cannot open out of the counts, and says so in the log', async () => {
    const lines: string[] = [];
    const census = await emptyCensus({
      rows: [row(EMPTY_ANSWER)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => { throw new Error('the graph did not load'); },
      log: (line) => lines.push(line),
    });
    expect(census.rows).toEqual([]);
    expect(census.graphsUnreadable).toEqual(['concert_singer']);
    expect(lines.join('\n')).toContain('did not load');
  });

  it('leaves out a graph it has no schema for, rather than testing against an empty vocabulary', async () => {
    const census = await emptyCensus({
      rows: [row(EMPTY_ANSWER)],
      schemas: new Map(),
      open: async () => fakeGraph({}),
      log: () => {},
    });
    expect(census.rows).toEqual([]);
    expect(census.graphsUnreadable).toEqual(['concert_singer']);
  });

  it('counts the structural answers that wrote no quoted literal, so the blind spot has a size', async () => {
    // Three structural answers: a filter with a bare number, a statement with no literal at all, and
    // one whose literal the graph holds. Only the first two are invisible to the literal class.
    const bare = `SELECT ?s WHERE { ?s a <${BASE}concert> FILTER(?year = 2014) }`;
    const quoted = `SELECT ?s WHERE { ?s a <${BASE}concert> FILTER(?n = "Wacken") }`;
    const census = await censusOf([row(bare), row(EMPTY_ANSWER), row(quoted, GOLD, 3)], fakeGraph({ held: ['Wacken'] }));
    expect(census.counts.structure).toBe(3);
    expect(census.noQuotedLiteral).toBe(2);
  });
});

  it('finds the schema by the lower-cased name the archive keys it under', async () => {
    // `graphsOf` lower-cases the graph name; the corpus keeps the published spelling. Reading with
    // the corpus spelling left `cre_Doc_Template_Mgt`'s 84 answers out of the first real run.
    const census = await emptyCensus({
      rows: [{ index: 1, kg: 'Concert_Singer', question: 'q', query: EMPTY_ANSWER, gold: GOLD }],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => fakeGraph({}),
      log: () => {},
    });
    expect(census.graphsUnreadable).toEqual([]);
    expect(census.counts.structure).toBe(1);
  });

  it('keeps a relation table per class, not one total printed six times', async () => {
    // A shared object here printed the same cumulative relation counts under every verdict, and the
    // numbers looked plausible: the structural rows outnumber everything else, so the total looked
    // like a distribution with one large row.
    const nameRow = `SELECT ?n WHERE { ?s a <${BASE}concert#concert> . ?s <${BASE}concert#concert_name> ?n }`;
    const wideGold = `SELECT ?n WHERE { ?s a <${BASE}concert> . ?s <${BASE}concert#concert_name> ?n }`;
    const census = await censusOf(
      [row(nameRow), row(`SELECT ?s WHERE { ?s a <${BASE}concert> }`, wideGold, 2)],
      fakeGraph({ golds: [wideGold] }),
    );
    expect(census.relations.nameAbsent).toEqual({ equal: 0, subset: 0, superset: 1, mixed: 0 });
    expect(census.relations.structure).toEqual({ equal: 0, subset: 1, superset: 0, mixed: 0 });
    expect(census.relations.nameAbsent).not.toBe(census.relations.structure);
  });

describe('asking the free repair what it could still buy', () => {
  it('rewrites only a name that has exactly one same-leaf candidate, and says which', () => {
    const query = `SELECT ?e WHERE { ?s <${BASE}email_address> ?e }`;
    const attempt = rewriteToUniqueCandidates(query, [`${BASE}student#email_address`, `${BASE}concert`]);
    // A table-level spelling whose leaf matches exactly one column is rewritten. The class-with-a-
    // fragment spelling (`…/concert#concert`) is the other rule's business and is left alone here,
    // which is what makes this probe a bound on *this* question rather than on every name repair.
    expect(attempt.rewritten).toEqual([`${BASE}email_address -> ${BASE}student#email_address`]);
    expect(attempt.query).toBe(`SELECT ?e WHERE { ?s <${BASE}student#email_address> ?e }`);
  });

  it('rewrites a name written twice in one statement once, and leaves the second pass nothing to do', () => {
    const query = `SELECT ?e ?f WHERE { ?s <${BASE}email_address> ?e . ?t <${BASE}email_address> ?f }`;
    const attempt = rewriteToUniqueCandidates(query, [`${BASE}student#email_address`]);
    expect(attempt.rewritten).toEqual([`${BASE}email_address -> ${BASE}student#email_address`]);
    expect(attempt.query.split(`<${BASE}student#email_address>`)).toHaveLength(3);
  });

  it('leaves a name with two candidates alone, because choosing one is a different question', () => {
    const query = `SELECT ?e WHERE { ?s <${BASE}email_address> ?e }`;
    const attempt = rewriteToUniqueCandidates(query, [`${BASE}student#email_address`, `${BASE}instructor#email_address`]);
    expect(attempt.rewritten).toEqual([]);
    expect(attempt.query).toBe(query);
  });

  it('leaves a foreign name and a name the vocabulary already holds alone', () => {
    const query = `SELECT ?x WHERE { ?x <http://www.w3.org/2001/XMLSchema#string> ?y . ?x <${BASE}email_address> ?e }`;
    const attempt = rewriteToUniqueCandidates(query, [`${BASE}email_address`, `${BASE}student#email_address`]);
    // The xsd name is not the archive's to rewrite, and the table-level one is already declared, so
    // neither is touched: a rewriter that took either would be editing a correct statement.
    expect(attempt.rewritten).toEqual([]);
    expect(attempt.query).toBe(query);
  });

  it('rewrites a name the statement wrote as a prefixed term, not only one written as an IRI', () => {
    const query = 'PREFIX : <http://valuenet/ontop/> SELECT ?e WHERE { ?s :email_address ?e }';
    const attempt = rewriteToUniqueCandidates(query, [`${BASE}student#email_address`]);
    expect(attempt.rewritten).toEqual([`${BASE}email_address -> ${BASE}student#email_address`]);
    expect(attempt.query).toContain(`<${BASE}student#email_address>`);
  });

  it('counts a probe rewrite that did return rows, so the number is not always zero', async () => {
    const query = `SELECT ?n WHERE { ?s <${BASE}concert_name> ?n }`;
    const census = await emptyCensus({
      rows: [row(query)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => ({
        run: async (statement: string) => {
          if (statement.startsWith('ASK')) return { ok: true, rows: [] };
          if (statement === query) return { ok: true, rows: [] };
          if (statement === GOLD) return { ok: true, rows: [{ s: { value: 'x' } }] };
          // The rewritten statement is the only one that returns a row.
          return { ok: true, rows: [{ n: { value: 'Wacken' } }] };
        },
        close: async () => {},
      }),
      probeNames: true,
      log: () => {},
    });
    expect(census.nameProbe?.returnedRows).toBe(1);
    expect(census.nameProbe?.returned).toEqual([1]);
  });

  it('counts a probe rewrite the engine refused as not recovered, rather than as a row', async () => {
    const query = `SELECT ?n WHERE { ?s <${BASE}concert_name> ?n }`;
    const census = await emptyCensus({
      rows: [row(query)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => ({
        run: async (statement: string) => (statement === query || statement === GOLD
          ? { ok: true, rows: statement === GOLD ? [{ s: { value: 'x' } }] : [] }
          : { ok: false, why: 'refused' }),
        close: async () => {},
      }),
      probeNames: true,
      log: () => {},
    });
    expect(census.nameProbe).toEqual({ rewrites: 1, rows: 1, returnedRows: 0, returned: [] });

    // And an outcome that omits `rows` entirely, which is a shape a port may return: the probe must
    // read it as "no row" rather than crashing on `undefined.length`.
    const silent = await emptyCensus({
      rows: [row(query)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => ({
        run: async (statement: string) => (statement === GOLD ? { ok: true, rows: [{ s: { value: 'x' } }] } : { ok: true }),
        close: async () => {},
      }),
      probeNames: true,
      log: () => {},
    });
    expect(silent.nameProbe?.returnedRows).toBe(0);
  });

  it('reports the rows the rewrite recovered, and stays silent when it was not asked', async () => {
    const query = `SELECT ?n WHERE { ?s <${BASE}concert_name> ?n }`;
    const asked = await emptyCensus({
      rows: [row(query)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => fakeGraph({ held: [] }),
      probeNames: true,
      log: () => {},
    });
    // `…/concert_name` has one same-leaf candidate (`…/concert#concert_name`) in this schema, and the
    // fake graph returns no rows for the rewrite: the probe's recovered count is zero, which is the
    // finding the real archive produced too.
    expect(asked.nameProbe).toEqual({ rewrites: 1, rows: 1, returnedRows: 0, returned: [] });
    expect(describeEmpties(asked).join('\n')).toContain('empties probe: 1 names rewritten');

    const unasked = await censusOf([row(query)], fakeGraph({ held: [] }));
    expect(unasked.nameProbe).toBeUndefined();
    expect(describeEmpties(unasked).join('\n')).not.toContain('empties probe:');
  });
});

  it('counts what each missing predicate was for, so a dropped hop is not read as a dropped filter', async () => {
    // The answer traverses the class and a name; the gold traverses the class and a join to another
    // entity. The missing predicate is the join, and nothing in the answer's own text says so.
    const joinGold = `SELECT ?n WHERE { ?c a <${BASE}concert> . ?c <${BASE}concert#ref-stadium_id> ?st }`;
    const classOnly = `SELECT ?n WHERE { ?c a <${BASE}concert> . ?c <${BASE}concert#concert_name> ?n }`;
    const census = await censusOf([row(classOnly, joinGold)], fakeGraph({ golds: [joinGold] }));
    expect(census.shapes).toEqual({ class: 0, literal: 0, join: 1, path: 0 });
    expect(describeEmpties(census).join('\n'))
      .toContain('1 predicates only the gold used — class 0, literal 0, join 1, path 0');
  });

  it('prints no shape line when the answer uses every predicate the gold does', async () => {
    const census = await censusOf([row(EMPTY_ANSWER)], fakeGraph({}));
    expect(census.shapes).toEqual({ class: 0, literal: 0, join: 0, path: 0 });
    expect(describeEmpties(census).join('\n')).not.toContain('empties shapes:');
  });

  it('says why a graph did not load even when the loader threw something that is not an Error', async () => {
    const lines: string[] = [];
    const census = await emptyCensus({
      rows: [row(EMPTY_ANSWER)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => { throw 'no store'; },
      log: (line) => lines.push(line),
    });
    expect(census.graphsUnreadable).toEqual(['concert_singer']);
    expect(lines.join('\n')).toContain('no store');
  });

  it('treats an outcome with no rows field as zero rows, because a port may omit it', async () => {
    const census = await censusOf([row(EMPTY_ANSWER, EMPTY_GOLD)], {
      run: async () => ({ ok: true }),
      close: async () => {},
    });
    expect(census.counts.blankGold).toBe(1);
  });

  it('logs through the default sink when the caller gave none and a graph did not load', async () => {
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    try {
      const census = await emptyCensus({
        rows: [row(EMPTY_ANSWER)],
        schemas: new Map([['concert_singer', SCHEMA]]),
        open: async () => { throw new Error('gone'); },
      });
      expect(census.graphsUnreadable).toEqual(['concert_singer']);
    } finally {
      spy.mockRestore();
    }
    // The sink a library caller gets is silent on purpose: `readEmpties` supplies the console one, so
    // a pass driven by the tool prints and a pass driven by a test or another harness does not.
    expect(printed).toEqual([]);
  });

  it('gives a statement the graph refused to execute the would-not-run class, not a crash', async () => {
    const census = await censusOf([row(EMPTY_ANSWER)], {
      run: async (statement: string) => {
        if (statement.startsWith('ASK')) return { ok: true, rows: [] };
        throw new Error('the store went away');
      },
      close: async () => {},
    });
    expect(census.counts.wouldNotRun).toBe(1);
  });

describe('the report', () => {
  it('adds up to the population it read, and prints the classes rather than a total', async () => {
    const census = await censusOf(
      [row(EMPTY_ANSWER, EMPTY_GOLD), row(EMPTY_ANSWER), row(`SELECT ?s WHERE { ?s a <${BASE}concert#concert> }`)],
      fakeGraph({ blankGoldRows: 0 }),
    );
    const lines = describeEmpties(census).join('\n');
    expect(census.counts.structure).toBe(1);
    expect(census.counts.nameAbsent).toBe(1);
    expect(lines).toContain('3 answers returned nothing');
    expect(lines).toContain('blank gold 1');
    // A class nothing landed in is described rather than printed as a ratio over zero.
    expect(lines).toContain('no answer is in the literal class');
  });

  it('describes the literal class by a ratio once something lands in it', async () => {
    const query = `SELECT ?s WHERE { ?s a <${BASE}concert> FILTER(?n = "Nowhere") }`;
    const census = await censusOf([row(query)], fakeGraph({ held: [] }));
    expect(census.counts.literalAbsent).toBe(1);
    const lines = describeEmpties(census).join('\n');
    // The other shape of the sentence, and the only place `equalShare` is used: a literal answer whose
    // predicate set equals the gold's is the one a turn can fix, so it is printed as a count over the
    // class rather than as a total.
    expect(lines).toContain('1 of the 1 literal answers write the gold');
    expect(lines).not.toContain('no answer is in the literal class');
  });

  it('omits the names line when no name was absent, rather than printing an empty list', async () => {
    const census = await censusOf([row(EMPTY_ANSWER)], fakeGraph({}));
    expect(census.absentNames).toEqual([]);
    expect(describeEmpties(census).join('\n')).not.toContain('empties names:');
  });

  it('lists the absent names it found, so the repair`s remaining work has a spelling', async () => {
    const query = `SELECT ?s WHERE { ?s a <${BASE}concert#concert> }`;
    const census = await censusOf([row(query), row(query, GOLD, 2)], fakeGraph({}));
    expect(census.absentNames).toEqual([{ name: `${BASE}concert#concert`, times: 2 }]);
    expect(describeEmpties(census).join('\n')).toContain('empties names:');
  });
});

describe('the entry point a script calls', () => {
  function fixture(rows: readonly { query: string; gold: string; question: string }[]) {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-empties-'));
    const kgDir = join(dir, 'kg');
    const corpus = join(dir, 'corpus.json');
    const answers = join(dir, 'answers.json');
    const kg = join(kgDir, 'spider4sparql', 'kg');
    mkdirSync(kg, { recursive: true });
    writeFileSync(join(kg, 'spider_concert_singer.ttl'), GRAPH);
    writeFileSync(corpus, JSON.stringify(rows.map((entry) => ({
      kg_name: 'concert_singer', question: entry.question, query: entry.gold,
    }))));
    writeFileSync(answers, JSON.stringify(rows.map((entry, offset) => ({
      index: offset + 1,
      db_id: 'concert_singer',
      natural_language_question: entry.question,
      predicted_sparql: entry.query,
      refused: entry.query.trim() === '',
    }))));
    return { dir, kgDir, corpus, answers, out: join(dir, 'empties.json') };
  }

  // The first answer must return nothing on this graph, or it is not in the population: an empty
  // class would have returned a row and been filtered out, and the fixture would then be asserting
  // the population filter rather than the classification.
  const rows = [
    { question: 'Which stadiums exist?', gold: GOLD, query: `SELECT ?s WHERE { ?s <${BASE}concert#ref-stadium_id> <${BASE}stadium/9> }` },
    { question: 'Which stadiums are missing?', gold: EMPTY_GOLD, query: `SELECT ?s WHERE { ?s <${BASE}concert#ref-stadium_id> <${BASE}stadium/9> }` },
    { question: 'Which concerts happened?', gold: GOLD, query: `SELECT ?s WHERE { ?s a <${BASE}concert#concert> }` },
  ];

  it('classifies a real store, writes the census and its reading, and returns zero', async () => {
    const files = fixture(rows);
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    try {
      const code = await main([
        '--kg-dir', files.kgDir, '--corpus', files.corpus, '--answers', files.answers, '--out', files.out,
      ]);
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const written = JSON.parse(readFileSync(files.out, 'utf8')) as { counts: Record<string, number>; rows: { verdict: string }[] };
    // The gold of the second row names a class this graph does not hold, so its empty answer is what
    // the board scores correct — the class a paid turn spends a call on and loses.
    expect(written.counts.blankGold).toBe(1);
    expect(written.counts.nameAbsent).toBe(1);
    expect(written.counts.structure).toBe(1);
    expect(written.rows).toHaveLength(2);
    expect(printed.join('\n')).toContain('empties: 3 answers returned nothing');
    const reading = JSON.parse(readFileSync(files.out.replace(/\.json$/u, '-reading.json'), 'utf8')) as { rows?: unknown };
    expect(reading.rows).toBeUndefined();
  });

  it('turns the probe on from the command line, so the measurement is reproducible', async () => {
    const files = fixture(rows);
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    try {
      const code = await main([
        '--kg-dir', files.kgDir, '--corpus', files.corpus, '--answers', files.answers,
        '--out', files.out, '--probe-names',
      ]);
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(printed.join('\n')).toContain('empties probe:');
  });

  it('turns a thrown message into one line and a non-zero exit', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(onFailure(new Error('boom'))).toBe(1);
      expect(onFailure('boom')).toBe(1);
      expect(error).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });
});

describe('parsing the census`s arguments', () => {
  const base = ['--kg-dir', 'kg', '--answers', 'a.json', '--out', 'o.json'];

  it('requires the three paths it cannot invent', () => {
    expect(() => parseEmptiesArgs(base.slice(2))).toThrow(/--kg-dir is required/u);
    expect(() => parseEmptiesArgs(['--kg-dir', 'kg', '--out', 'o.json'])).toThrow(/--answers is required/u);
    expect(() => parseEmptiesArgs(['--kg-dir', 'kg', '--answers', 'a.json'])).toThrow(/--out is required/u);
  });

  it('reads the budget in the unit a person writes it in, and refuses a flag it does not take', () => {
    expect(parseEmptiesArgs([...base, '--statement-budget', '2']).statementMs).toBe(2000);
    expect(() => parseEmptiesArgs([...base, '--concurrency', '4'])).toThrow(/unknown flag/u);
    expect(() => parseEmptiesArgs([...base, '--statement-budget', 'soon'])).toThrow(/statement-budget/u);
    // A switch carries no value: `--probe-names --out x` must not read `--out` as the switch's value.
    expect(parseEmptiesArgs([...base, '--probe-names']).probeNames).toBe(true);
    expect(parseEmptiesArgs(base).probeNames).toBeUndefined();
    expect(() => parseEmptiesArgs(['--kg-dir'])).toThrow(/needs a value/u);
    expect(() => parseEmptiesArgs(['extra'])).toThrow(/unexpected argument/u);
  });
});

describe('emitting the population a paid turn would be spent on', () => {
  it('writes one target per answer a turn can address, with the statement it returned nothing with', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-empties-plan-'));
    const kgDir = join(dir, 'kg');
    const kg = join(kgDir, 'spider4sparql', 'kg');
    mkdirSync(kg, { recursive: true });
    writeFileSync(join(kg, 'spider_concert_singer.ttl'), GRAPH);
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Which stadiums host a concert?', query: GOLD },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { index: 1, db_id: 'concert_singer', natural_language_question: 'Which stadiums host a concert?', predicted_sparql: EMPTY_ANSWER, refused: false },
    ]));
    const planPath = join(dir, 'plan.json');
    const lines: string[] = [];
    await readEmpties({
      kgDir,
      corpus,
      answers,
      out: join(dir, 'out.json'),
      emitPlan: planPath,
      log: (line) => lines.push(line),
    });
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as {
      population: number;
      targets: { index: number; kg: string; previous: string }[];
    };
    expect(plan.population).toBe(1);
    expect(plan.targets).toEqual([
      { index: 1, kg: 'concert_singer', previous: EMPTY_ANSWER, class: 'structure' },
    ]);
    expect(lines.join('\n')).toContain('1 answers a turn could be spent on');
  });

  it('reads --emit-plan as a path, and leaves it unset when the flag is absent', () => {
    const args = ['--kg-dir', 'kg', '--answers', 'a.json', '--out', 'o.json'];
    expect(parseEmptiesArgs([...args, '--emit-plan', 'plan.json']).emitPlan).toBe('plan.json');
    expect(parseEmptiesArgs(args).emitPlan).toBeUndefined();
  });
});

describe('reading an answer file whose rows disagree with the corpus', () => {
  it('pairs by question, and says how many did not meet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-empties-odd-'));
    const kgDir = join(dir, 'kg');
    const kg = join(kgDir, 'spider4sparql', 'kg');
    mkdirSync(kg, { recursive: true });
    writeFileSync(join(kg, 'spider_concert_singer.ttl'), GRAPH);
    const corpus = join(dir, 'corpus.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Which stadiums exist?', query: GOLD },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { index: 99, db_id: 'concert_singer', natural_language_question: 'A question nobody asked', predicted_sparql: GOLD, refused: false },
    ]));
    const lines: string[] = [];
    const census = await readEmpties({
      kgDir, corpus, answers, out: join(dir, 'out.json'), log: (line) => lines.push(line),
    });
    expect(census.rows).toEqual([]);
    expect(lines.join('\n')).toContain('1 questions have no answer');
  });
});
