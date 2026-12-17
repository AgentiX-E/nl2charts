import { describe, expect, it } from 'vitest';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { labelLookup, literalEnd, repairCypherArrows, repairCypherQuoting } from '../src/graph-repair.js';

/**
 * One store, declared as it is: a comment is written by a person, a post carries a tag, and a
 * person knows a person. The fourth type is declared in both directions, which is the case a
 * repair must refuse rather than guess about.
 */
const SCHEMA: GraphSchema = {
  name: 'ldbc',
  labels: ['Person', 'Comment', 'Post', 'Tag'],
  relationshipTypes: ['commentHasCreator', 'postHasTag', 'knows', 'likes'],
  properties: [
    { name: 'pid', numeric: true },
    { name: 'name', numeric: false },
  ],
  relationshipEnds: [
    { type: 'commentHasCreator', from: 'Comment', to: 'Person' },
    { type: 'postHasTag', from: 'Post', to: 'Tag' },
    { type: 'knows', from: 'Person', to: 'Person' },
    { type: 'likes', from: 'Person', to: 'Comment' },
    { type: 'likes', from: 'Comment', to: 'Person' },
  ],
};

describe('repairCypherArrows — an arrow the store cannot have is a typo, not a question', () => {
  it('flips an arrow whose direction the schema never declares, and says what it flipped', () => {
    // The three questions the Cypher arm still misses are this shape: `FROM Comment TO Person`
    // written as `(p:Person)-[:commentHasCreator]->(c:Comment)`. That pattern matches nothing in
    // any dataset this store can hold, so the only reading of the question it can serve is the one
    // the store does have.
    const repaired = repairCypherArrows(
      'MATCH (p:Person)-[:commentHasCreator]->(c:Comment) RETURN c.pid',
      SCHEMA,
    );
    expect(repaired?.query).toBe('MATCH (c:Comment)-[:commentHasCreator]->(p:Person) RETURN c.pid');
    expect(repaired?.flipped).toEqual(['commentHasCreator Person→Comment to Comment→Person']);
  });

  it('leaves the declared direction alone, backticks and all', () => {
    const query = 'MATCH (c:`Comment`)-[:`commentHasCreator`]->(`p`:`Person`) RETURN p.pid';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('leaves an arrow pointing at a person from a person alone, because both ends are the same label', () => {
    // `knows` runs Person → Person. The pattern is written in the declared direction and there is
    // nothing to flip; the symmetric case (a reverse arrow between the same two labels) is not
    // distinguishable from a question about the other direction, and is left as it was.
    const query = 'MATCH (a:Person)-[:knows]->(b:Person) RETURN b.pid';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('leaves a type declared in both directions alone, because the arrow is then a real choice', () => {
    const query = 'MATCH (p:Person)-[:likes]->(c:Comment) RETURN c.pid';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('leaves an undirected pattern alone, because it already matches either side', () => {
    const query = 'MATCH (p:Person)-[:commentHasCreator]-(c:Comment) RETURN c.pid';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('refuses to decide when a node has no label', () => {
    // Without two labels there is no pair to compare against the schema, and a repair that guessed
    // would be the same mistake as a prompt that guessed.
    expect(repairCypherArrows('MATCH (p)-[:commentHasCreator]->(c:Comment) RETURN c.pid', SCHEMA)).toBeUndefined();
    expect(repairCypherArrows('MATCH (c:Comment)-[:commentHasCreator]->(p) RETURN p.pid', SCHEMA)).toBeUndefined();
  });

  it('reads a backticked variable, which is how the model writes most of its patterns', () => {
    // Round 294's first repair arm scored 17.33 and left two questions untouched: both were written
    // with every identifier quoted, variable included — ``(`p`:`Person`)``. The first version of
    // this file accepted only a bare variable, so the two questions the repair existed for were the
    // two it silently skipped. A quoting habit is not a different pattern.
    const repaired = repairCypherArrows(
      'MATCH (`p`:`Person`)-[:`commentHasCreator`]->(`c`:`Comment`) RETURN `c`.`pid`',
      SCHEMA,
    );
    expect(repaired?.query).toBe(
      'MATCH (`c`:`Comment`)-[:`commentHasCreator`]->(`p`:`Person`) RETURN `c`.`pid`',
    );
    expect(repaired?.flipped).toEqual(['commentHasCreator Person→Comment to Comment→Person']);
  });

  it('reads both spellings in one query, because a model mixes them', () => {
    const repaired = repairCypherArrows(
      'MATCH (`p`:`Person`)-[:`postHasTag`]->(t:`Tag`) RETURN t.`name`',
      SCHEMA,
    );
    // `postHasTag` runs Post → Tag: Person→Tag is undeclared in both directions, so there is
    // nothing to flip here — the assertion is that the quoted variable did not hide the segment.
    expect(repaired).toBeUndefined();
    expect(
      repairCypherArrows('MATCH (`t`:`Tag`)-[:`postHasTag`]->(`p`:`Post`) RETURN `p`.`pid`', SCHEMA)?.query,
    ).toBe('MATCH (`p`:`Post`)-[:`postHasTag`]->(`t`:`Tag`) RETURN `p`.`pid`');
  });

  it('leaves a hop between labels the type does not join alone, because there is no evidence either way', () => {
    // `postHasTag` runs Post → Tag. A chain that writes it between a Comment and a Tag is wrong,
    // but it is not *reversed*: both directions are undeclared, and inventing one would be the
    // guess this module refuses. The binder will say the same thing, one round trip later.
    const query =
      'MATCH (p:Person)<-[:commentHasCreator]-(c:Comment)-[:postHasTag]->(t:Tag) RETURN t.name';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('flips only the hop that contradicts the schema in a longer chain', () => {
    // The first hop is written as `Comment → Person`, which the schema declares, so it stays. The
    // second is written `Tag → Post` where the store holds `Post → Tag`. One edit, and the other
    // hop is byte-identical afterwards.
    const query =
      'MATCH (p:Person)<-[:commentHasCreator]-(c:Comment), (t:Tag)-[:postHasTag]->(p:Post) RETURN c.pid';
    const repaired = repairCypherArrows(query, SCHEMA);
    expect(repaired?.query).toBe(
      'MATCH (p:Person)<-[:commentHasCreator]-(c:Comment), (p:Post)-[:postHasTag]->(t:Tag) RETURN c.pid',
    );
    expect(repaired?.flipped).toEqual(['postHasTag Tag→Post to Post→Tag']);
  });

  it('leaves a type the schema does not declare alone, because the binder has the last word', () => {
    expect(repairCypherArrows('MATCH (p:Person)-[:invented]->(c:Comment) RETURN c.pid', SCHEMA)).toBeUndefined();
  });

  it('does not repair text inside a string literal', () => {
    // A value is data. A store that holds a comment whose body looks like a pattern must not have
    // its query rewritten because of it.
    const query =
      "MATCH (c:Comment) WHERE c.body = '(p:Person)-[:commentHasCreator]->(c:Comment)' RETURN c.pid";
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('reads a literal with an escaped quote, and still repairs the pattern after it', () => {
    // The mask has to know that `\'` does not end the literal, or the rest of the string would be
    // read as syntax. This is the one path through the scanner a query without an escape never takes.
    const query =
      "MATCH (p:Person)-[:commentHasCreator]->(c:Comment) WHERE c.body = 'it\\'s fine' RETURN c.pid";
    const repaired = repairCypherArrows(query, SCHEMA);
    expect(repaired?.query).toBe(
      "MATCH (c:Comment)-[:commentHasCreator]->(p:Person) WHERE c.body = 'it\\'s fine' RETURN c.pid",
    );
  });

  it('leaves a node with an empty label alone, which is what an unreadable segment looks like', () => {
    // The pattern cannot produce one, but the defaults that keep the six-way guard out of the code
    // let an empty string through, and the label comparison is what refuses it. If this ever
    // started flipping, an empty label would be read as a match for a real one.
    expect(repairCypherArrows('MATCH ()-[:commentHasCreator]->(c:Comment) RETURN 1', SCHEMA)).toBeUndefined();
  });

  it('is idempotent: a repaired query has nothing left to repair', () => {
    const once = repairCypherArrows('MATCH (p:Person)-[:commentHasCreator]->(c:Comment) RETURN c.pid', SCHEMA);
    expect(once).toBeDefined();
    expect(repairCypherArrows((once as { query: string }).query, SCHEMA)).toBeUndefined();
  });

  it('does nothing when the schema declares no ends, because "not stated" is not "the other way"', () => {
    const bare: GraphSchema = { ...SCHEMA, relationshipEnds: undefined };
    expect(repairCypherArrows('MATCH (p:Person)-[:commentHasCreator]->(c:Comment) RETURN c.pid', bare)).toBeUndefined();
  });

  it('reads a label a variable was given elsewhere in the same statement', () => {
    // Round 294's repaired arm missed `hop-toronto-churchill-comment` in one of three samples with
    // this shape: `(`p`:`Person`)` in the first pattern and `(`p`)` in the second. A variable is the
    // same variable across the whole statement, so the second pattern's `p` is a Person and
    // `commentHasCreator` cannot run into a Comment. The evidence was in the query all along.
    const query =
      'MATCH (`p`:`Person`)-[:`personIsLocatedIn`]->(`pl`:`Place`), ' +
      '(`p`)-[:`commentHasCreator`]->(`c`:`Comment`), (`c`)-[:`postHasTag`]->(`t`:`Tag`) RETURN 1';
    const repaired = repairCypherArrows(query, SCHEMA);
    expect(repaired?.query).toBe(
      'MATCH (`p`:`Person`)-[:`personIsLocatedIn`]->(`pl`:`Place`), ' +
        '(`c`:`Comment`)-[:`commentHasCreator`]->(`p`), (`c`)-[:`postHasTag`]->(`t`:`Tag`) RETURN 1',
    );
    expect(repaired?.flipped).toEqual(['commentHasCreator Person→Comment to Comment→Person']);
  });

  it('reads the label before the pattern that needs it, in either order', () => {
    const query = 'MATCH (`p`)-[:`commentHasCreator`]->(`c`:`Comment`), (`p`:`Person`)-[:`knows`]->(`q`:`Person`) RETURN 1';
    expect(repairCypherArrows(query, SCHEMA)?.query).toBe(
      'MATCH (`c`:`Comment`)-[:`commentHasCreator`]->(`p`), (`p`:`Person`)-[:`knows`]->(`q`:`Person`) RETURN 1',
    );
  });

  it('refuses when one variable carries two labels, because then the statement is not about one node', () => {
    // `(p:Person)` and `(p:Comment)` cannot both bind the same variable to a match, so a query that
    // says both is already empty. Inferring either label would make the repair depend on which one
    // it read first.
    const query = 'MATCH (p:Person), (p:Comment), (p)-[:commentHasCreator]->(c:Comment) RETURN 1';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('does not carry a label out of a subquery, where the scope ends', () => {
    // `CALL { MATCH (q:Person) RETURN q }` gives the outer query a `q` that is a person only
    // because of the inner match; a variable declared inside a subquery is not visible outside it.
    const query =
      'MATCH (c:Comment) CALL { MATCH (q:Person) RETURN q } ' +
      'MATCH (q)-[:commentHasCreator]->(c:Comment) RETURN 1';
    expect(repairCypherArrows(query, SCHEMA)).toBeUndefined();
  });

  it('still repairs an explicit label inside a statement that has a subquery', () => {
    const query =
      'MATCH (p:Person)-[:commentHasCreator]->(c:Comment) CALL { MATCH (x:Tag) RETURN x } RETURN c.pid';
    expect(repairCypherArrows(query, SCHEMA)?.query).toBe(
      'MATCH (c:Comment)-[:commentHasCreator]->(p:Person) CALL { MATCH (x:Tag) RETURN x } RETURN c.pid',
    );
  });

  it('keeps the text of each node as it was written, quoted or not', () => {
    const repaired = repairCypherArrows(
      'MATCH (p:`Person`)-[:`commentHasCreator`]->(c : `Comment` ) RETURN count(*) AS n',
      SCHEMA,
    );
    // Verbatim: the node text is moved, not re-printed, so a repair cannot change what a query
    // says beyond the arrow it was asked to change.
    expect(repaired?.query).toBe(
      'MATCH (c : `Comment` )-[:`commentHasCreator`]->(p:`Person`) RETURN count(*) AS n',
    );
  });
});

describe('literals, quoting repair and unclosed subquery bodies', () => {
  it('reports -1 for a literal that never closes', () => {
    expect(literalEnd("'unterminated", 1, "'")).toBe(-1);
    expect(literalEnd("'closed'", 1, "'")).toBe(7);
  });

  it('leaves an unterminated literal at the end of a statement as it found it', () => {
    // A literal that opens and never closes is not a value the rewrite can canonicalise; the rewrite
    // rewrites the literals it can parse and appends the rest unchanged rather than dropping it.
    const repaired = repairCypherQuoting("MATCH (n) WHERE n.x = 'a''b' AND n.y = 'open");
    expect(repaired).toBeDefined();
    expect(repaired?.requoted).toHaveLength(1);
    expect(repaired?.query.endsWith("'open")).toBe(true);
    expect(repairCypherQuoting("MATCH (n) WHERE n.x = 'open")).toBeUndefined();
  });

  it('skips an unclosed CALL subquery body instead of treating the rest as nested', () => {
    // An unclosed brace has no end to use as a scope boundary; the statement is read flat so a
    // declaration before the brace still resolves.
    const lookup = labelLookup('MATCH (n:Person) CALL { MATCH (m:Person) RETURN m');
    expect(lookup('n', 3)).toBe('Person');
  });
});

describe('repairCypherArrows — a relationship variable does not hide the pattern', () => {
  it('flips a contradictory arrow written with a relationship variable and keeps the variable', () => {
    // Round 390: every CypherBench generation spells its relationships `-[r0:type]->`, and the
    // segment pattern used to require `[:type]` with no variable, so the shipped repair was a no-op
    // on 1,320 relation slots of the frozen reading. A variable names the same relationship.
    const repaired = repairCypherArrows(
      'MATCH (p:Person)-[r0:commentHasCreator]->(c:Comment) RETURN r0.pid, c.pid',
      SCHEMA,
    );
    expect(repaired?.query).toBe('MATCH (c:Comment)-[r0:commentHasCreator]->(p:Person) RETURN r0.pid, c.pid');
    expect(repaired?.flipped).toEqual(['commentHasCreator Person→Comment to Comment→Person']);
  });

  it('reads a backticked relationship variable the way the generator writes it', () => {
    const repaired = repairCypherArrows(
      'MATCH (p:`Person`)-[r0:`commentHasCreator`]->(c:`Comment`) RETURN c.`pid`',
      SCHEMA,
    );
    expect(repaired?.query).toBe(
      'MATCH (c:`Comment`)-[r0:`commentHasCreator`]->(p:`Person`) RETURN c.`pid`',
    );
  });

  it('leaves a variable-bound pattern in the declared direction alone', () => {
    expect(
      repairCypherArrows('MATCH (c:Comment)-[r0:commentHasCreator]->(p:Person) RETURN p.pid', SCHEMA),
    ).toBeUndefined();
  });
});
