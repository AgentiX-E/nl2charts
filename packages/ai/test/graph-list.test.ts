import { describe, expect, it } from 'vitest';
import { listColumnsOf, rewriteListMembership, unwrapListProjection } from '../src/graph-list.js';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';

/**
 * A list column is a list.
 *
 * `nba`'s `owners`, `nicknames`, `schools_attended` and `country_of_citizenship` hold lists, and the
 * release's own human queries say so: `UNWIND n.owners AS prop`, `'Joe Lacob' IN n.owners`. The
 * prompt said `owners STRING` — the DDL writer knew two types, a number and a string — so a model
 * told the column is a string wrote a string test (`t.owners CONTAINS 'Joe Lacob'`) and a string
 * projection (`RETURN DISTINCT t.owners`), and both are wrong about the store in a way no prompt
 * sentence could recover from.
 *
 * Two rewrites, and each is a statement about the *rows* rather than about the question:
 *
 * - `x.p CONTAINS 'k'` becomes `'k' IN x.p`: the same predicate, spelled for a list.
 * - `RETURN [DISTINCT] x.p` becomes `WITH [DISTINCT] x UNWIND x.p AS _u RETURN [DISTINCT] _u`: the
 *   same rows, one per element, with the list-ness removed. `UNWIND` over a scalar yields that
 *   scalar once, so the transform does not need the column to be a list to be a no-op — but the
 *   rule still only fires on a column the schema declares as one, because a rewrite that fires
 *   everywhere cannot be measured.
 */
describe('rewriteListMembership — the same predicate, spelled for a list', () => {
  const columns = new Set(['owners', 'schools_attended']);

  it('turns a string test on a list column into a membership test', () => {
    // `eec765d7` verbatim: the model wrote `NOT t.owners CONTAINS 'Joe Lacob'`, which the store
    // answered with no rows where the answer has two — `CONTAINS` is a string operator.
    const rewritten = rewriteListMembership(
      "MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE p.`name` = 'Walt Hazzard' " +
        "AND NOT t.`owners` CONTAINS 'Joe Lacob' RETURN t.`name`",
      columns,
    );
    expect(rewritten?.query).toBe(
      "MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE p.`name` = 'Walt Hazzard' " +
        "AND NOT 'Joe Lacob' IN t.`owners` RETURN t.`name`",
    );
    expect(rewritten?.members).toEqual(['t.`owners`']);
  });

  it('keeps the literal byte for byte, escapes included', () => {
    const rewritten = rewriteListMembership(
      "MATCH (p:Player) WHERE p.schools_attended CONTAINS 'O\\'Brien Academy' RETURN p.name",
      columns,
    );
    expect(rewritten?.query).toBe(
      "MATCH (p:Player) WHERE 'O\\'Brien Academy' IN p.schools_attended RETURN p.name",
    );
  });

  it('rewrites every list test in the statement, not the first', () => {
    const rewritten = rewriteListMembership(
      "MATCH (p:Player) WHERE p.schools_attended CONTAINS 'A' AND p.owners contains 'B' RETURN p.name",
      columns,
    );
    expect(rewritten?.query).toBe(
      "MATCH (p:Player) WHERE 'A' IN p.schools_attended AND 'B' IN p.owners RETURN p.name",
    );
    expect(rewritten?.members).toEqual(['p.schools_attended', 'p.owners']);
  });

  it('leaves a string column alone, because `IN` on a string is the opposite mistake', () => {
    expect(rewriteListMembership("MATCH (t:Team) WHERE t.name CONTAINS 'Heat' RETURN t.name", columns))
      .toBeUndefined();
  });

  it('refuses a test whose right side is not a literal', () => {
    // `x.p CONTAINS y.q` has no list spelling this rule knows: `y.q IN x.p` asks whether an object
    // is an element of a list, which is a different question from the one the model asked.
    expect(rewriteListMembership('MATCH (p:Player), (q:Team) WHERE p.owners CONTAINS q.name RETURN p.name', columns))
      .toBeUndefined();
  });

  it('refuses a variable the statement never binds in a node pattern', () => {
    // The property is a fact about a node, so `owners` on something that is not one of the
    // statement's nodes is a column of some other kind, and this rule has not checked which.
    expect(rewriteListMembership("WITH 'x' AS s WHERE s.owners CONTAINS 'a' RETURN s", columns)).toBeUndefined();
  });

  it('is not confused by a literal that spells CONTAINS', () => {
    const rewritten = rewriteListMembership(
      "MATCH (p:Player) WHERE p.name = 'x CONTAINS y' AND p.schools_attended CONTAINS 'A' RETURN p.name",
      columns,
    );
    expect(rewritten?.query).toBe(
      "MATCH (p:Player) WHERE p.name = 'x CONTAINS y' AND 'A' IN p.schools_attended RETURN p.name",
    );
  });

  it('does nothing when there is no list test at all', () => {
    expect(rewriteListMembership('MATCH (p:Player) RETURN p.name', columns)).toBeUndefined();
  });
});

describe('unwrapListProjection — the same rows, one per element', () => {
  const columns = new Set(['owners', 'nicknames', 'country_of_citizenship']);

  it('flattens a projection of one list column into a `WITH` and an `UNWIND`', () => {
    // `54f574bd` verbatim. The answer is the distinct set of owner names; the statement returned one
    // row per team, each cell a list, and no bag comparison can call that the same answer.
    const unwrapped = unwrapListProjection(
      "MATCH (t:`Team`)-[:`partOfDivision`]->(d:`Division`) WHERE d.`name` = 'Southeast Division' " +
        'RETURN DISTINCT t.`owners` AS owners',
      columns,
    );
    expect(unwrapped?.query).toBe(
      "MATCH (t:`Team`)-[:`partOfDivision`]->(d:`Division`) WHERE d.`name` = 'Southeast Division' " +
        'WITH DISTINCT t UNWIND t.`owners` AS _u RETURN DISTINCT _u AS owners',
    );
    expect(unwrapped?.column).toBe('t.`owners`');
  });

  it('refuses a projection that is not DISTINCT, because the answer key keeps the list there', () => {
    // `35d4cf0b` is the counter-example the first dispatch found: "What is Scott Padgett's country of
    // citizenship?" is answered with one row whose single cell is the list, and the model's
    // `RETURN p.country_of_citizenship` is right. Flattening it returns two rows and scores zero. The
    // six questions this rule earns all write `DISTINCT`; the one it lost did not.
    expect(unwrapListProjection("MATCH (p:Player) WHERE p.name = 'Scott Padgett' RETURN p.country_of_citizenship", columns))
      .toBeUndefined();
    // The same statement with the marker is a set question, and is flattened.
    const unwrapped = unwrapListProjection(
      "MATCH (p:Player) WHERE p.name = 'Scott Padgett' RETURN DISTINCT p.country_of_citizenship",
      columns,
    );
    expect(unwrapped?.query).toBe(
      "MATCH (p:Player) WHERE p.name = 'Scott Padgett' WITH DISTINCT p UNWIND p.country_of_citizenship AS _u RETURN DISTINCT _u",
    );
  });

  it('leaves a projection of two columns alone', () => {
    // Two columns means the question asked for a pairing, and a flattened pairing is a different
    // table — `UNWIND` would multiply the other column by the list's length.
    expect(unwrapListProjection('MATCH (p:Player) RETURN DISTINCT p.nicknames, p.name', columns)).toBeUndefined();
  });

  it('leaves a projection of a column that is not a list alone', () => {
    expect(unwrapListProjection('MATCH (p:Player) RETURN DISTINCT p.name', columns)).toBeUndefined();
  });

  it('leaves a projection that carries an aggregate alone', () => {
    expect(unwrapListProjection('MATCH (p:Player) RETURN DISTINCT count(p.nicknames)', columns)).toBeUndefined();
  });

  it('refuses a statement that orders its rows, because the order was theirs', () => {
    // `ORDER BY owners` ordered lists; after flattening there is no such value to order by, and
    // dropping the clause would return the right rows in an order the answer key may read.
    expect(unwrapListProjection('MATCH (p:Player) RETURN DISTINCT p.nicknames ORDER BY p.nicknames', columns))
      .toBeUndefined();
  });

  it('refuses a UNION, whose other branch it cannot see', () => {
    expect(unwrapListProjection(
      'MATCH (p:Player) RETURN p.nicknames UNION MATCH (t:Team) RETURN t.owners',
      columns,
    )).toBeUndefined();
  });

  it('refuses a variable the statement never binds in a node pattern', () => {
    expect(unwrapListProjection("WITH ['a','b'] AS row RETURN row.nicknames", columns)).toBeUndefined();
  });

  it('picks a bookkeeping name the statement does not already use', () => {
    const unwrapped = unwrapListProjection(
      'MATCH (p:Player) WITH p, _u AS scratch RETURN DISTINCT p.nicknames',
      columns,
    );
    expect(unwrapped?.query).toBe(
      'MATCH (p:Player) WITH p, _u AS scratch WITH DISTINCT p UNWIND p.nicknames AS _u1 RETURN DISTINCT _u1',
    );
  });

  it('does nothing when the projection is the variable itself', () => {
    expect(unwrapListProjection('MATCH (p:Player) RETURN p', columns)).toBeUndefined();
  });

  it('does not read a RETURN out of a string literal', () => {
    expect(unwrapListProjection("MATCH (p:Player) WHERE p.name = 'RETURN p.nicknames' RETURN DISTINCT p.name", columns))
      .toBeUndefined();
  });
});

describe('listColumnsOf — the names the schema declares as lists', () => {
  const schema: GraphSchema = {
    name: 'nba',
    labels: ['Team', 'Player'],
    relationshipTypes: ['playsFor'],
    properties: [
      { name: 'owners', numeric: false, labels: ['Team'], list: 'string' },
      { name: 'teams', numeric: false, labels: ['Player'], list: 'number' },
      { name: 'name', numeric: false, labels: ['Team', 'Player'] },
      { name: 'height_cm', numeric: true, labels: ['Player'] },
    ],
  };

  it('names every property the schema calls a list, and only those', () => {
    expect([...listColumnsOf(schema)].sort()).toEqual(['owners', 'teams']);
  });

  it('is empty for a schema that declares no lists', () => {
    // Every hand-written schema is this case, which is what keeps this rule from firing on a
    // deployment whose vocabulary never mentioned a list.
    expect(listColumnsOf({ ...schema, properties: schema.properties.filter((item) => item.list === undefined) }).size)
      .toBe(0);
  });
});

describe('an unterminated literal disables the membership rewrite', () => {
  it('leaves the statement untouched when the literal never closes', () => {
    expect(
      rewriteListMembership("MATCH (p:Player) WHERE p.owners CONTAINS 'Open", new Set(['owners'])),
    ).toBeUndefined();
  });
});
