/**
 * The second reading of an answer: which column may be left out, and why that cannot flatter anyone.
 *
 * The properties this file holds are the ones that decide whether the number means anything:
 *
 * 1. **A column both sides project is never shed.** The rule exists to explain a width difference,
 *    not to discard agreement — a pair that already matches cannot be made to match "more".
 * 2. **A column is shed only when the query bound it in a modifier.** A bare extra column is the
 *    answer showing something nobody asked for, and that is a different mistake.
 * 3. **Equal width means no shedding at all.** The board compares position, not name, so a
 *    name-mismatched pair that is right must stay right: this is what makes `lost` structurally zero
 *    rather than a number the corpus happened to keep at zero.
 * 4. **The equality is the caller's.** `1` and `1.0` are equal in SPARQL and unequal as JSON, so the
 *    comparison is injected: a scorer that passes its own gets `strict` equal to the number it
 *    publishes, which is the only way this reading is a second view of one answer.
 *
 * The scanners are tested here too, against the texts a naive scan misreads: a literal, an IRI, a
 * comment, an escaped quote, and a prefixed name whose local part holds `\#`.
 */
import { describe, expect, it } from 'vitest';
import {
  auxiliaryOf,
  closeOfPattern,
  compareIgnoringAuxiliary,
  modifierClauses,
  modifierVariables,
  project,
  shedFrom,
  sparqlSyntaxOf,
} from '../src/index.js';

/** A gold answer: every singer's name, one column. */
const GOLD = 'select ?name where { ?t1 a :singer . ?t1 :singer\\#name ?name . }';

/** The same names, plus the count the query sorts by — the convention a board penalises. */
const WIDER =
  'PREFIX : <http://valuenet/ontop/>\n'
  + 'select ?name (count(?age) as ?n) where { ?t1 a :singer . ?t1 :singer\\#name ?name . '
  + '?t1 :singer\\#age ?age . } group by ?name order by ?n';

describe('sparqlSyntaxOf', () => {
  it('blanks the literal, the IRI and the comment, and keeps every offset where it was', () => {
    const query = 'SELECT ?a WHERE { ?s <http://x#y> "v" } # trailing ?hidden\nORDER BY ?a';
    const syntax = sparqlSyntaxOf(query);
    expect(syntax.length).toBe(query.length);
    expect(syntax).not.toContain('http');
    expect(syntax).not.toContain('hidden');
    expect(syntax).toContain('ORDER BY');
  });

  it('keeps reading past a `<` that never closes, rather than blanking the rest of the query', () => {
    // A truncated answer is a real input: the arm logs them. If an unclosed IRI swallowed the tail,
    // every modifier after it would go unread and the failure would look like a bare column.
    const syntax = sparqlSyntaxOf('SELECT ?a WHERE { ?s <http://x ?a } ORDER BY ?a');
    expect(syntax).toContain('ORDER BY');
  });
});

describe('closeOfPattern', () => {
  it('finds the brace that closes the pattern, not the last brace in the query', () => {
    // The defect this replaces: `lastIndexOf('}')` reads a trailing VALUES block's own braces, so the
    // tail is empty and every modifier is reported absent — silently, and in the direction that makes
    // an answer look like it shows a helper column for nothing.
    const query = 'SELECT ?name WHERE { ?s :name ?name } VALUES ?name { "Alice" }';
    expect(query[closeOfPattern(query)]).toBe('}');
    expect(closeOfPattern(query)).toBe(query.indexOf('}'));
  });

  it('counts depth, so a nested group inside the pattern does not close it', () => {
    const query = 'SELECT ?x WHERE { { ?s :p ?x } UNION { ?s :q ?x } } ORDER BY ?x';
    expect(query.slice(closeOfPattern(query))).toBe('} ORDER BY ?x');
  });

  it('says there is no pattern when the braces never balance', () => {
    expect(closeOfPattern('SELECT ?x WHERE { ?s :p ?x')).toBe(-1);
  });
});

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

  it('names every clause a variable was consumed by, and the order they appear in', () => {
    const clauses = modifierClauses(
      'SELECT ?name WHERE { ?s :name ?name ; :age ?age } '
      + 'GROUP BY ?name HAVING (COUNT(?age) > 1) ORDER BY ?name LIMIT 5',
    );
    expect([...(clauses.get('name') ?? [])].sort()).toEqual(['group', 'order']);
    expect([...(clauses.get('age') ?? [])].sort()).toEqual(['filter']);
  });

  it('attributes a variable in the tail before any clause keyword to other', () => {
    // The tail is read textually, so a variable that no keyword introduced still lands somewhere —
    // and `other` is that somewhere. It is counted rather than dropped, because an unattributable
    // shed is exactly the case a reader has to see.
    expect([...(modifierClauses('SELECT ?name WHERE { ?s :name ?name } ?name').get('name') ?? [])])
      .toEqual(['other']);
  });

  it('attributes a variable inside a VALUES block to other, not to the clause before it', () => {
    const clauses = modifierClauses('SELECT ?name WHERE { ?s :name ?name } VALUES ?name { "Alice" }');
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

describe('modifierVariables', () => {
  it('finds the variable the answer sorts by', () => {
    expect([...modifierVariables('SELECT ?name WHERE { ?s :name ?name ; :age ?age } ORDER BY ?age')])
      .toEqual(['age']);
  });

  it('reads an IRI as one token, so a `#` inside it is not the start of a comment', () => {
    // This is the archive's own spelling: `<http://valuenet/ontop/cars_data#year>`. A scan that does
    // not mask the IRI blanks the rest of the line at that `#` and loses the ORDER BY variable with
    // it, which turns every key into a `bare` column.
    const query = 'SELECT ?a WHERE { ?s <http://valuenet/ontop/cars_data#year> ?a } ORDER BY ?a';
    expect(modifierVariables(query).has('a')).toBe(true);
  });

  it('skips a quote escaped inside a literal rather than ending the literal at it', () => {
    expect(modifierVariables('SELECT ?a WHERE { ?s :p "a\\"b" } ORDER BY ?a').has('a')).toBe(true);
  });

  it('finds one used by GROUP BY and by HAVING', () => {
    const query = 'SELECT ?town WHERE { ?t :town ?town ; :teacher ?x } GROUP BY ?town HAVING (COUNT(?x) > 1)';
    expect([...modifierVariables(query)].sort()).toEqual(['town', 'x']);
  });

  it('does not call a variable a key just because the pattern binds it', () => {
    // Every projected variable is bound inside the braces. Reading "outside the projection" instead
    // of "after the pattern" would make every extra column a key, which is the mistake this test
    // exists to make impossible.
    const query = 'SELECT ?city ?population WHERE { ?c :city ?city ; :pop ?population }';
    expect(modifierVariables(query).size).toBe(0);
  });

  it('does not read a variable name out of a literal or a comment', () => {
    const found = modifierVariables('SELECT ?a WHERE { ?s :p ?a } # ?hidden\nORDER BY ?a');
    expect(found.has('hidden')).toBe(false);
    expect(found.has('a')).toBe(true);
  });

  it('keeps a prefixed name whose local part holds an escaped hash', () => {
    // `\#` is not a comment; an unescaped `#` is, and everything after it is not read.
    expect(modifierVariables('SELECT ?n { ?s :singer\\#name ?n } ORDER BY ?n').has('n')).toBe(true);
    expect(modifierVariables('SELECT ?n { ?s :singer#name ?n } ORDER BY ?n').has('n')).toBe(false);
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
    expect(shedFrom('model', { columns: ['name', 'age'], rows: [] }, GOLD, ['name'])).toEqual([]);
  });
});

describe('project', () => {
  it('drops the column from the header and from every row, keeping place order', () => {
    const kept = project({ columns: ['name', 'n', 'age'], rows: [{ name: 'Alice', n: '1', age: '20' }] }, ['N']);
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
    // The comparison is positional: `[a b]` and `[a c]` with the same values are equal, and `a`'s
    // partner is a name mismatch it ignores. Shedding by name here would remove one column from one
    // side only and turn a right answer into a wrong one — which is why equal width returns before
    // the rule is consulted at all, and why `lost` cannot be non-zero.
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

  it('compares with the kit’s own equality unless the caller passes one', () => {
    // The default is a shape-preserving comparison: `1` and `'1'` are different cells, and this pair
    // is unequal here even though both rows are one column wide.
    const verdict = compareIgnoringAuxiliary(
      { columns: ['n'], rows: [{ n: 1 }] },
      GOLD,
      { columns: ['n'], rows: [{ n: '1' }] },
      GOLD,
    );
    expect(verdict).toMatchObject({ strict: false, loose: false, shed: [] });
  });

  it('takes the caller’s equality, so a SPARQL scorer can make `strict` its own number', () => {
    // 1 against '1' is the same value to a SPARQL engine that prints untyped literals as strings.
    // A caller who says so gets `strict` equal to the verdict they publish; a caller who does not
    // keeps the kit's. Neither is wrong, and the difference is a parameter rather than a fork.
    const loose = (left: { readonly columns: readonly string[]; readonly rows: readonly Record<string, unknown>[] },
      right: { readonly columns: readonly string[]; readonly rows: readonly Record<string, unknown>[] }): boolean =>
      left.columns.length === right.columns.length && left.rows.length === right.rows.length;
    const verdict = compareIgnoringAuxiliary(
      { columns: ['n'], rows: [{ n: 1 }] },
      GOLD,
      { columns: ['n'], rows: [{ n: '1' }] },
      GOLD,
      loose,
    );
    expect(verdict.strict).toBe(true);
    expect(verdict.loose).toBe(true);
  });
});
