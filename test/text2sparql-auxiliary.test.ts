/**
 * The second reading: same answers, the auxiliary column left out.
 *
 * The properties this file holds are the ones that decide whether the number means anything:
 *
 * 1. **A column both sides project is never shed.** The rule exists to explain a width difference,
 *    not to discard agreement — a pair that already matches cannot be made to match "more".
 * 2. **A column is shed only when the query bound it in a modifier.** A bare extra column is the
 *    answer showing something nobody asked for, and that is a different mistake.
 * 3. **`lost` is counted.** Names are not part of the board's comparison, so dropping one side's
 *    ordering column can break a pair that was equal; a reading that hid that would be reporting its
 *    own defect as a finding.
 * 4. **The graphs are real.** Every verdict below is the engine's answer to a statement, not a table
 *    the test wrote, so the comparison under test is the one the board uses.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auxiliaryOf,
  boundaryOfRows,
  compareIgnoringAuxiliary,
  describeAuxiliary,
  main,
  pairsByKg,
  parseAuxiliaryArgs,
  predictionsOf,
  project,
  reasonOf,
  readAuxiliary,
  shedFrom,
  tallyOfRows,
  type AuxiliaryRow,
} from '../eval/text2sparql/auxiliary.js';
import { modifierClauses } from '../eval/text2sparql/projection.js';
import { normaliseGold } from '../eval/text2sparql/corpus.js';
import type { SparqlPair } from '../eval/text2sparql/corpus.js';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" ;
    <http://valuenet/ontop/singer#age> "20" .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" ;
    <http://valuenet/ontop/singer#age> "30" .
`;

/** Every singer's name: two rows, one column. */
const GOLD = 'select ?name where { ?t1 a :singer . ?t1 :singer\\#name ?name . }';

/**
 * The same names, plus the count the query sorts by — the convention the board penalises.
 *
 * The prefix is declared because an answer file holds what the model wrote, and the model writes
 * full IRIs or its own header; `normaliseGold` is applied to the *gold* only, so a statement here
 * that leaned on it would be testing a normalisation the reading does not perform.
 */
const WIDER =
  'PREFIX : <http://valuenet/ontop/>\n'
  + 'select ?name (count(?age) as ?n) where { ?t1 a :singer . ?t1 :singer\\#name ?name . '
  + '?t1 :singer\\#age ?age . } group by ?name order by ?n';

/** A graph directory holding the two triples above under the corpus's name for it. */
function kgDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'auxiliary-kg-'));
  writeFileSync(join(dir, 'spider_concert_singer.ttl'), TTL);
  return dir;
}

/** A corpus file of pairs, numbered from one as `dev.json` is. */
function corpus(rows: readonly { kg: string; question: string; query: string }[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'auxiliary-corpus-'));
  const path = join(dir, 'dev.json');
  writeFileSync(path, JSON.stringify(rows.map((row) => ({
    kg_name: row.kg, question: row.question, query: row.query,
  }))));
  return path;
}

/** An answer file in the published shape. */
function answers(rows: readonly { index: number; sql?: string; refused?: boolean }[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'auxiliary-answers-'));
  const path = join(dir, 'arm.json');
  writeFileSync(path, JSON.stringify(rows.map((row) => ({
    index: row.index,
    predicted_sparql: row.sql ?? '',
    ...(row.refused === true ? { refused: true } : {}),
  }))));
  return path;
}

const row = (
  index: number,
  strict: boolean,
  loose: boolean,
  shed: AuxiliaryRow['shed'] = [],
  extra: AuxiliaryRow['extra'] = [],
): AuxiliaryRow => ({ index, kg: 'concert_singer', strict, loose, shed, extra });

describe('modifierClauses', () => {
  it('attributes the sort column to ORDER BY', () => {
    const clauses = modifierClauses('SELECT ?name WHERE { ?s :name ?name ; :age ?age } ORDER BY ?age');
    expect([...(clauses.get('age') ?? [])]).toEqual(['order']);
  });

  it('separates the grouping from the filter in one tail', () => {
    // `GROUP BY ?town HAVING (COUNT(?x) > 1)` is two clauses in one tail, and a reader that split on
    // the keywords first would attribute `?x` to the grouping it does not appear in.
    const clauses = modifierClauses(
      'SELECT ?town WHERE { ?t :town ?town ; :teacher ?x } GROUP BY ?town HAVING (COUNT(?x) > 1)',
    );
    expect([...(clauses.get('town') ?? [])]).toEqual(['group']);
    expect([...(clauses.get('x') ?? [])]).toEqual(['filter']);
  });

  it('attributes a variable in the tail before any clause keyword to other', () => {
    // The tail is read textually, so a variable that no keyword introduced still lands somewhere —
    // and `other` is that somewhere. It is counted rather than dropped, because an unattributable
    // shed is exactly the case a reader has to see.
    const clauses = modifierClauses('SELECT ?name WHERE { ?s :name ?name } ?name');
    expect([...(clauses.get('name') ?? [])]).toEqual(['other']);
  });

  it('does not read a clause keyword inside a literal as a clause', () => {
    // A filter on a string that contains the words would otherwise attribute everything after it.
    const clauses = modifierClauses('SELECT ?name WHERE { ?s :name ?name } FILTER(?name != "ORDER BY ?b")');
    expect(clauses.has('b')).toBe(false);
  });

  it('finds nothing in a query with no group pattern, because there is no tail to read', () => {
    expect(modifierClauses('DESCRIBE ?x').size).toBe(0);
  });
});

describe('auxiliaryOf', () => {
  it('finds every projected column a modifier names, including one that is also grouped by', () => {
    // `?name` is the grouping key as well as a column, so it is a modifier. That does not make it
    // shedable: `shedFrom` refuses a column the other side projects too, and this function is
    // deliberately the narrower question ("was it used outside the projection").
    expect([...auxiliaryOf(WIDER, ['name', 'n'])]).toEqual(['name', 'n']);
  });

  it('leaves a column the query only projected', () => {
    expect([...auxiliaryOf(WIDER, ['nothing'])]).toEqual([]);
  });

  it('matches a variable spelled in another case in the query', () => {
    expect([...auxiliaryOf('SELECT ?name WHERE { ?s :name ?name } ORDER BY ?NAME', ['name'])]).toEqual(['name']);
  });
});

describe('shedFrom', () => {
  it('sheds an ordering column the other side does not project', () => {
    const shed = shedFrom('model', { columns: ['name', 'n'], rows: [] }, WIDER, ['name']);
    expect(shed).toEqual([{ column: 'n', side: 'model', clauses: ['order'] }]);
  });

  it('never sheds a column both sides project', () => {
    // Agreement is not the thing being explained: the gold sorting by a column it shows says nothing
    // about whether the model should have shown it too.
    expect(shedFrom('gold', { columns: ['name', 'n'], rows: [] }, WIDER, ['name', 'n'])).toEqual([]);
  });

  it('does not shed a column the query bound nowhere outside the projection', () => {
    expect(shedFrom('model', { columns: ['name', 'age'], rows: [] }, GOLD, ['name']))
      .toEqual([]);
  });
});

describe('reasonOf', () => {
  it('keeps the first line of an Error and passes a thrown string through', () => {
    expect(reasonOf(new Error('parser stopped\nat line 3'))).toBe('parser stopped');
    expect(reasonOf('the driver threw a string')).toBe('the driver threw a string');
  });
});

describe('project', () => {
  it('drops the column from the header and from every row, keeping place order', () => {
    const kept = project(
      { columns: ['name', 'n', 'age'], rows: [{ name: 'Alice', n: '1', age: '20' }] },
      ['N'],
    );
    expect(kept.columns).toEqual(['name', 'age']);
    expect(kept.rows).toEqual([{ name: 'Alice', age: '20' }]);
  });

  it('returns the table unchanged when there is nothing to drop', () => {
    expect(project({ columns: ['a'], rows: [{ a: 1 }] }, []).rows).toEqual([{ a: 1 }]);
  });
});

describe('compareIgnoringAuxiliary', () => {
  it('recovers a pair whose only difference is the column the model sorted by', () => {
    const verdict = compareIgnoringAuxiliary(
      { columns: ['name'], rows: [{ name: 'Alice' }, { name: 'Bob' }] },
      GOLD,
      { columns: ['name', 'n'], rows: [{ name: 'Alice', n: '1' }, { name: 'Bob', n: '1' }] },
      WIDER,
    );
    expect(verdict.strict).toBe(false);
    expect(verdict.loose).toBe(true);
    expect(verdict.shed.map((each) => each.column)).toEqual(['n']);
  });

  it('leaves a pair alone when the extra column was not bound in a modifier', () => {
    const verdict = compareIgnoringAuxiliary(
      { columns: ['name'], rows: [{ name: 'Alice' }] },
      GOLD,
      { columns: ['name', 'age'], rows: [{ name: 'Alice', age: '20' }] },
      'select ?name ?age where { ?t1 a :singer . ?t1 :singer\\#name ?name . ?t1 :singer\\#age ?age . }',
    );
    expect(verdict.shed).toEqual([]);
    expect(verdict.loose).toBe(false);
  });

  it('does not touch a pair that was already equal', () => {
    const verdict = compareIgnoringAuxiliary(
      { columns: ['name'], rows: [{ name: 'Alice' }] },
      GOLD,
      { columns: ['name'], rows: [{ name: 'Alice' }] },
      GOLD,
    );
    expect(verdict).toMatchObject({ strict: true, loose: true, shed: [] });
  });

  it('leaves a pair of equal width alone, even when the two sides name the columns differently', () => {
    // The board compares position, not name: `[a b]` and `[a c]` with the same values are equal, and
    // `a`'s partner is a name mismatch it ignores. Shedding by name here would remove one column from
    // one side only and turn a right answer into a wrong one — which is why equal width returns
    // before the rule is consulted at all, and why `lost` cannot be non-zero.
    const verdict = compareIgnoringAuxiliary(
      { columns: ['a', 'b'], rows: [{ a: 'x', b: 'y' }] },
      'SELECT ?a ?b WHERE { ?s :p ?a ; :q ?b } ORDER BY ?b',
      { columns: ['a', 'c'], rows: [{ a: 'x', c: 'y' }] },
      'SELECT ?a ?c WHERE { ?s :p ?a ; :q ?c }',
    );
    expect(verdict).toMatchObject({ strict: true, loose: true, shed: [] });
  });

  it('sheds from the gold when the gold is the wider side', () => {
    const verdict = compareIgnoringAuxiliary(
      { columns: ['name', 'n'], rows: [{ name: 'Alice', n: '1' }] },
      'SELECT ?name (COUNT(?age) AS ?n) WHERE { ?s :name ?name ; :age ?age } GROUP BY ?name ORDER BY ?n',
      { columns: ['name'], rows: [{ name: 'Alice' }] },
      GOLD,
    );
    expect(verdict).toMatchObject({ strict: false, loose: true });
    expect(verdict.shed.map((each) => each.side)).toEqual(['gold']);
  });
});

describe('tallyOfRows', () => {
  const order = [{ column: 'n', side: 'model', clauses: ['order'] }] as const;

  it('counts recovered, lost and the pairs a shed did not settle', () => {
    const counts = tallyOfRows([
      row(1, true, true),
      row(2, false, true, [...order]),
      row(3, false, false, [{ column: 'age', side: 'model', clauses: ['filter'] }]),
      row(4, false, false),
      row(5, true, false, [{ column: 'b', side: 'gold', clauses: ['order'] }]),
    ]);
    expect(counts).toMatchObject({
      strict: 2,
      loose: 2,
      recovered: [2],
      lost: [5],
      shedButDifferent: 1,
      bySide: { model: 1, gold: 0 },
      byClause: { order: 2, group: 0, filter: 1, other: 0 },
    });
  });

  it('credits a recovery to the gold when the gold was the wider side', () => {
    const counts = tallyOfRows([row(1, false, true, [{ column: 'age', side: 'gold', clauses: ['group'] }])]);
    expect(counts.bySide).toEqual({ model: 0, gold: 1 });
  });

  it('counts a shed column with no clause under other rather than losing it', () => {
    const counts = tallyOfRows([row(1, false, true, [{ column: 'n', side: 'gold', clauses: [] }])]);
    expect(counts.byClause.other).toBe(1);
    expect(counts.bySide.gold).toBe(1);
  });
});

describe('boundaryOfRows', () => {
  it('counts the extra columns this reading could not shed, by where they are bound', () => {
    expect(boundaryOfRows([
      row(1, false, false, [], [{ column: 'age', bound: 'pattern' }, { column: 'n', bound: 'bare' }]),
      row(2, false, false, [], [{ column: 'age', bound: 'pattern' }]),
      row(3, false, true),
    ])).toEqual({ pattern: 2, bare: 1 });
  });
});

describe('predictionsOf', () => {
  it('keeps a statement and drops a refused or blank row', () => {
    const predicted = predictionsOf([
      { index: 1, predicted_sparql: 'SELECT ?x' },
      { index: 2, predicted_sparql: '', refused: true },
      { index: 3, predicted_sparql: '   ' },
      { index: 4 },
    ]);
    expect([...predicted.keys()]).toEqual([1]);
  });

  it('refuses a file that is not an array of rows with positive indexes', () => {
    expect(() => predictionsOf({})).toThrow('expected a JSON array of predictions');
    expect(() => predictionsOf([null])).toThrow('every row must be an object');
    expect(() => predictionsOf([{ index: 0 }])).toThrow('index must be a positive whole number, not 0');
    expect(() => predictionsOf([{ index: 1.5 }])).toThrow('1.5');
  });
});

describe('pairsByKg', () => {
  const pair = (index: number, kg: string): SparqlPair => ({ index, kg, question: 'q', gold: GOLD });

  it('groups only the pairs the answer file answered, one list per graph', () => {
    const grouped = pairsByKg([pair(1, 'a'), pair(2, 'b'), pair(3, 'a')], new Map([[1, 'S'], [3, 'S']]));
    expect([...grouped.keys()]).toEqual(['a']);
    expect(grouped.get('a')?.map((each) => each.index)).toEqual([1, 3]);
  });
});

describe('readAuxiliary', () => {
  it('reads every answered pair twice and counts what could not be read', async () => {
    const lines: string[] = [];
    const reading = await readAuxiliary({
      kgDir: kgDir(),
      corpus: corpus([
        { kg: 'concert_singer', question: 'names', query: GOLD },
        { kg: 'concert_singer', question: 'names, filtered', query: GOLD },
        { kg: 'concert_singer', question: 'names, again', query: GOLD },
        { kg: 'concert_singer', question: 'refused', query: GOLD },
        { kg: 'absent_graph', question: 'no graph', query: GOLD },
      ]),
      answers: answers([
        { index: 1, sql: WIDER },
        // The same shape, but the answer keeps one row where the gold keeps two: the width was not
        // the whole difference, and shedding it must not be reported as a recovery.
        {
          index: 2,
          sql: 'PREFIX : <http://valuenet/ontop/>\n'
            + 'select ?name (count(?age) as ?n) where { ?t1 a :singer . ?t1 :singer\\#name ?name . '
            + '?t1 :singer\\#age ?age . FILTER(?name = "Alice") } group by ?name order by ?n',
        },
        { index: 3, sql: 'select ?x where { this is not sparql }' },
        { index: 4, sql: GOLD, refused: true },
        { index: 5, sql: GOLD },
      ]),
      log: (line) => lines.push(line),
    });
    // The answer that did not parse is in the population and wrong — the board counts it that way,
    // and a reading that dropped it would be quoting a different denominator.
    expect(reading).toMatchObject({
      population: 3,
      unanswered: 1,
      unreadable: 1,
      answerFailed: 1,
      strict: 0,
      loose: 1,
      recovered: [1],
      lost: [],
      shedButDifferent: 1,
    });
    expect(reading.byClause).toEqual({ order: 2, group: 0, filter: 0, other: 0 });
    expect(reading.bySide).toEqual({ model: 1, gold: 0 });
    expect(reading.widthOnly).toBe(2);
    // Both refusals are named, and the graph that is not on disk is named with its question count
    // rather than silently shrinking the population.
    expect(lines.some((line) => line.includes('no graph on disk for absent_graph'))).toBe(true);
    expect(lines.some((line) => line.includes('3 answer did not run'))).toBe(true);
    expect(reading.rows.map((each) => each.index)).toEqual([1, 2, 3]);
  });

  it('names a gold that will not run as the gold, not as the answer', async () => {
    const lines: string[] = [];
    const reading = await readAuxiliary({
      kgDir: kgDir(),
      corpus: corpus([{ kg: 'concert_singer', question: 'broken gold', query: 'select ?x { this is not sparql }' }]),
      answers: answers([{ index: 1, sql: GOLD }]),
      log: (line) => lines.push(line),
    });
    expect(reading).toMatchObject({ population: 0, unreadable: 1, unanswered: 0 });
    expect(lines.some((line) => line.includes('1 unreadable (gold)'))).toBe(true);
  });

  it('names a graph that is on disk and will not open, and keeps going', async () => {
    const lines: string[] = [];
    const dir = kgDir();
    writeFileSync(join(dir, 'spider_absent_graph.ttl'), 'this is not turtle at all @@@');
    const reading = await readAuxiliary({
      kgDir: dir,
      corpus: corpus([
        { kg: 'absent_graph', question: 'broken graph', query: GOLD },
        { kg: 'concert_singer', question: 'names', query: GOLD },
      ]),
      answers: answers([{ index: 1, sql: normaliseGold(GOLD) }, { index: 2, sql: normaliseGold(GOLD) }]),
      log: (line) => lines.push(line),
    });
    expect(reading.population).toBe(1);
    expect(reading.strict).toBe(1);
    expect(lines.some((line) => line.includes('absent_graph will not open'))).toBe(true);
  });

  it('prints its refusals itself when no log was handed in', async () => {
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    try {
      const reading = await readAuxiliary({
        kgDir: kgDir(),
        corpus: corpus([
          { kg: 'absent_graph', question: 'no graph', query: GOLD },
          { kg: 'concert_singer', question: 'names', query: GOLD },
        ]),
        answers: answers([{ index: 1, sql: normaliseGold(GOLD) }, { index: 2, sql: normaliseGold(GOLD) }]),
      });
      expect(reading.population).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(printed.some((line) => line.includes('no graph on disk for absent_graph'))).toBe(true);
  });

  it('says why it did not shed the extra column: bound in the pattern, or bound nowhere', async () => {
    // `?age` is a column the answer showed and the query used to filter inside the pattern — a join,
    // not a display convention, and the place this rule deliberately stops. `?n` is a count the answer
    // computed and then showed without sorting or filtering by it: bound nowhere but the projection.
    const reading = await readAuxiliary({
      kgDir: kgDir(),
      corpus: corpus([
        { kg: 'concert_singer', question: 'names and ages, filtered', query: GOLD },
        { kg: 'concert_singer', question: 'names and a count', query: GOLD },
        // The gold wider this time: it shows the age, the answer shows only the name. The extra column
        // is one the pattern binds, so it is a join column and not shed — the other end of the boundary.
        {
          kg: 'concert_singer',
          question: 'names and ages',
          query: 'select ?name ?age where { ?t1 a :singer . ?t1 :singer\\#name ?name . ?t1 :singer\\#age ?age . }',
        },
      ]),
      answers: answers([
        {
          index: 1,
          sql: 'PREFIX : <http://valuenet/ontop/>\nselect ?name ?age where { ?t1 a :singer . '
            + '?t1 :singer\\#name ?name . ?t1 :singer\\#age ?age . FILTER(?age = "20") }',
        },
        {
          index: 2,
          sql: 'PREFIX : <http://valuenet/ontop/>\nselect ?name (count(?age) as ?n) where '
            + '{ ?t1 a :singer . ?t1 :singer\\#name ?name . ?t1 :singer\\#age ?age . } group by ?name',
        },
        { index: 3, sql: 'PREFIX : <http://valuenet/ontop/>\nselect ?name where { ?t1 a :singer . ?t1 :singer\\#name ?name . }' },
      ]),
      log: () => { /* silence */ },
    });
    expect(reading.recovered).toEqual([]);
    expect(reading.boundary).toEqual({ pattern: 2, bare: 1 });
    expect(reading.rows.flatMap((each) => each.extra)).toEqual([
      { column: 'age', bound: 'pattern' },
      { column: 'n', bound: 'bare' },
      { column: 'age', bound: 'pattern' },
    ]);
  });

  it('says nothing about the width when the two sides are the same width and answer differently', async () => {
    // Equal width means there is no extra column to explain, so the boundary census stays empty even
    // though the answer is wrong: this reading explains width, and a content difference is not its
    // subject. Counting the columns here would put a wrong answer into a census about projection.
    const reading = await readAuxiliary({
      kgDir: kgDir(),
      corpus: corpus([{ kg: 'concert_singer', question: 'names', query: GOLD }]),
      answers: answers([
        { index: 1, sql: 'PREFIX : <http://valuenet/ontop/>\nselect ?age where { ?t1 a :singer . ?t1 :singer\\#age ?age . }' },
      ]),
      log: () => { /* silence */ },
    });
    expect(reading.rows).toEqual([
      { index: 1, kg: 'concert_singer', strict: false, loose: false, shed: [], extra: [] },
    ]);
    expect(reading.boundary).toEqual({ pattern: 0, bare: 0 });
  });

  it('passes the statement budget through, so a slow answer is stopped rather than waited for', async () => {
    const reading = await readAuxiliary({
      kgDir: kgDir(),
      corpus: corpus([{ kg: 'concert_singer', question: 'names', query: GOLD }]),
      answers: answers([{ index: 1, sql: WIDER }]),
      statementMs: 0,
      log: () => { /* silence: the budget refuses every statement, which is what this asserts */ },
    });
    expect(reading.population + reading.unreadable).toBe(1);
  });
});

describe('describeAuxiliary', () => {
  it('prints both readings side by side and the clause census', () => {
    const lines = describeAuxiliary({
      answers: 'arm.json',
      population: 3,
      unanswered: 1,
      unreadable: 2,
      answerFailed: 1,
      strict: 2,
      loose: 3,
      recovered: [7, 9],
      lost: [11],
      shedButDifferent: 0,
      widthOnly: 5,
      bySide: { model: 2, gold: 0 },
      byClause: { order: 1, group: 0, filter: 1, other: 0 },
      boundary: { pattern: 4, bare: 1 },
      failures: [],
      rows: [],
    });
    expect(lines[0]).toContain('3 answered pairs (1 blank, 2 unreadable, 1 answer did not run)');
    expect(lines[1]).toContain('board: 2 equal; this reading: 3 equal');
    expect(lines[2]).toContain('recovered 2, lost 1');
    expect(lines[3]).toContain('of 5 answers whose only difference is width, recovered is 2 (wider side: model 2, gold 0)');
    expect(lines[4]).toContain('filter 1');
    expect(lines[5]).toContain('bound in the pattern 4, bound nowhere 1');
    expect(lines.at(-2)).toBe('  recovered: 7, 9');
    expect(lines.at(-1)).toBe('  lost: 11');
  });

  it('omits the row lists when there is nothing to list', () => {
    const lines = describeAuxiliary({
      answers: 'arm.json',
      population: 0,
      unanswered: 0,
      unreadable: 0,
      answerFailed: 0,
      strict: 0,
      loose: 0,
      recovered: [],
      lost: [],
      shedButDifferent: 0,
      widthOnly: 0,
      bySide: { model: 0, gold: 0 },
      byClause: { order: 0, group: 0, filter: 0, other: 0 },
      boundary: { pattern: 0, bare: 0 },
      failures: [],
      rows: [],
    });
    expect(lines).toHaveLength(6);
  });
});

describe('parseAuxiliaryArgs', () => {
  const ok = ['--kg-dir', 'kg', '--answers', 'a.json', '--out', 'o.json'];

  it('reads the three required paths and defaults the corpus to the board\'s', () => {
    const parsed = parseAuxiliaryArgs(ok);
    expect(parsed).toMatchObject({ kgDir: 'kg', answers: 'a.json' });
    expect(typeof parsed === 'string' ? parsed : parsed.corpus).toContain('spider4sparql/dev.json');
  });

  it('turns a budget in seconds into milliseconds', () => {
    const parsed = parseAuxiliaryArgs([...ok, '--statement-budget', '0.5']);
    expect(typeof parsed === 'string' ? parsed : parsed.statementMs).toBe(500);
  });

  it('refuses a missing flag, an unknown flag and a value that is a flag', () => {
    expect(parseAuxiliaryArgs(['--answers', 'a.json', '--out', 'o.json'])).toContain('--kg-dir is required');
    expect(parseAuxiliaryArgs(['--kg-dir', 'kg', '--out', 'o.json'])).toContain('--answers is required');
    expect(parseAuxiliaryArgs(['--kg-dir', 'kg', '--answers', 'a.json'])).toContain('--out is required');
    expect(parseAuxiliaryArgs(['--kg-dir'])).toBe('--kg-dir needs a value');
    expect(parseAuxiliaryArgs([...ok, '--nope', '1'])).toBe('unknown flag --nope');
    expect(parseAuxiliaryArgs(['kg'])).toBe('unexpected argument kg');
  });

  it('refuses a budget that is not a number of seconds', () => {
    expect(parseAuxiliaryArgs([...ok, '--statement-budget', 'soon'])).toContain('must be a number of seconds');
    expect(parseAuxiliaryArgs([...ok, '--statement-budget', '-1'])).toContain('must be a number of seconds');
  });
});

describe('main', () => {
  it('writes the reading and prints the two numbers', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'auxiliary-out-')), 'reading.json');
    const written = await main([
      '--kg-dir', kgDir(),
      '--corpus', corpus([{ kg: 'concert_singer', question: 'names', query: GOLD }]),
      '--answers', answers([{ index: 1, sql: WIDER }]),
      '--out', out,
    ]);
    expect(written).toBe(0);
    const reading = JSON.parse(readFileSync(out, 'utf8')) as { population: number; loose: number };
    expect(reading).toMatchObject({ population: 1, loose: 1 });
  });

  it('reports a refusal as a usage error rather than an empty reading', async () => {
    await expect(main(['--kg-dir', 'kg'])).resolves.toBe(2);
  });
});
