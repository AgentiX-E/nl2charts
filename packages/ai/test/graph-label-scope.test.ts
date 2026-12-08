import { describe, expect, it } from 'vitest';
import { labelLookup } from '../src/graph-repair.js';

/**
 * A variable's label is a fact about a *place in the statement*, not about the statement.
 *
 * The first version of this table read the whole text and refused every statement that opened a
 * subquery, because `CALL { MATCH (q:Person) … }` hands the outer query a `q` whose label came from
 * a scope that has ended. Round 315's census found what that rule cost: of the nine questions whose
 * only defect was a constant spelled the way a question spells it and not the way the store does,
 * eight write the constant inside `EXISTS { … }`. The recasing repair asked for the label of the
 * variable inside that block, was told "this statement has a subquery", and declined — so a repair
 * that had been measured at ten questions was silently switched off on the questions it fit best.
 *
 * The scope is real, and it points one way: a label declared outside a block is visible inside it,
 * a label declared inside is not visible outside, and the two branches of a `UNION` never see each
 * other's declarations because they are not the same variable.
 */

/** Where `text.slice(0, index)` ends — the offsets a caller has when it found a match. */
function at(query: string, needle: string, occurrence = 0): number {
  let index = -1;
  for (let seen = 0; seen <= occurrence; seen += 1) index = query.indexOf(needle, index + 1);
  if (index === -1) throw new Error(`${needle} is not in the statement`);
  return index;
}

describe('labelLookup', () => {
  it('reads a label stated in the same pattern as the variable', () => {
    const query = 'MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name';
    const label = labelLookup(query);
    expect(label('p', at(query, 'p:Player'))).toBe('Player');
    expect(label('t', at(query, 't:Team'))).toBe('Team');
  });

  it('carries a label forward to a bare use of the same variable', () => {
    const query = 'MATCH (p:Player), (p)-[:playsFor]->(t:Team) RETURN p.name';
    expect(labelLookup(query)('p', at(query, '(p)-['))).toBe('Player');
  });

  it('reads a label stated inside the block the variable is used in', () => {
    // The statement that started this: the label and the use are both inside one `EXISTS`.
    const query =
      "MATCH (p:Player) WHERE EXISTS { MATCH (p)-[:playsPosition]->(pos:Position) WHERE pos.name = 'x' } RETURN p";
    expect(labelLookup(query)('pos', at(query, 'pos.name'))).toBe('Position');
  });

  it('does not carry a label out of the block that stated it', () => {
    // `CALL { MATCH (q:Person) RETURN q }` gives the outer query a `q` whose label came from a scope
    // that has ended; the outer `q` is a different variable that happens to be spelled the same.
    const query = 'MATCH (c:Comment) CALL { MATCH (q:Person) RETURN q } MATCH (q)-[:x]->(c) RETURN 1';
    expect(labelLookup(query)('q', at(query, 'q)-[:x]'))).toBeUndefined();
  });

  it('still reads the outer label for a use inside a block, because scope flows in', () => {
    // A subquery imports the variables around it; that is what makes `MATCH (n:Player) CALL {
    // MATCH (n)-[:x]->() }` one statement rather than two.
    const query = 'MATCH (n:Player) CALL { MATCH (n)-[:playsFor]->(t:Team) RETURN t } RETURN n';
    expect(labelLookup(query)('n', at(query, 'n)-[:'))).toBe('Player');
    expect(labelLookup(query)('t', at(query, 't:Team'))).toBe('Team');
  });

  it('does not let one branch of a UNION answer for another', () => {
    // The two branches are two queries; a name in one is not a claim about the name in the other.
    const query =
      'CALL { MATCH (m:Position) RETURN m AS m UNION MATCH (m:Team) RETURN m AS m } ' +
      'WITH m MATCH (m)-[:x]->(n) RETURN m';
    expect(labelLookup(query)('m', at(query, 'm)-[:x]'))).toBeUndefined();
  });

  it('keeps two labels for one variable apart when both are visible', () => {
    const query = 'MATCH (p:Person), (p:Comment) RETURN p';
    expect(labelLookup(query)('p', at(query, 'p:Person'))).toBeUndefined();
  });

  it('treats a map literal’s braces as data rather than as a scope', () => {
    // `{name: 'x'}` follows a node pattern, not `EXISTS`; reading its brace as a block would put
    // every constraint written after a map into a scope that never closes.
    const query = "MATCH (p:Player {name: 'Jim Burns'})-[:playsFor]->(t:Team) RETURN t.name";
    expect(labelLookup(query)('t', at(query, 't.name'))).toBe('Team');
  });

  it('reads a label through a nested block', () => {
    const query =
      'MATCH (p:Player) WHERE EXISTS { MATCH (p)-[:x]->(a:Team) WHERE EXISTS { MATCH (a)-[:y]->(b:Division) } } RETURN b';
    expect(labelLookup(query)('a', at(query, 'a)-[:y]'))).toBe('Team');
    expect(labelLookup(query)('b', at(query, 'b:Division'))).toBe('Division');
  });

  it('finds nothing for a variable the statement never labels', () => {
    const query = 'MATCH (p)-[:x]->(q) RETURN p';
    expect(labelLookup(query)('p', at(query, 'p)-['))).toBeUndefined();
  });

  it('ignores a label written inside a string literal', () => {
    const query = "MATCH (p) WHERE p.note = '(q:Person)' RETURN p";
    expect(labelLookup(query)('q', at(query, '(q:'))).toBeUndefined();
  });
});
