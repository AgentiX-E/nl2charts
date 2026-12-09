import { describe, expect, it } from 'vitest';
import { regroupByNode } from '../src/graph-group.js';

/**
 * Grouping by a node instead of by one of its properties.
 *
 * The two statements below answer the same question with the same traversal and the same two
 * columns, and differ by one word of grouping:
 *
 *     RETURN p.name, COUNT(DISTINCT t)                      -- 1,520 rows
 *     WITH n, count(DISTINCT m0) AS num RETURN n.name, num  -- 1,524 rows
 *
 * Cypher has no `GROUP BY`: the grouping key is whatever the projection computes outside its
 * aggregates. `p.name` groups by a string, so two players who share a name become one row; `n`
 * groups by the node, so they stay two. On `nba` that is four rows out of 1,524 — and the release's
 * own human queries group by the node, every time.
 *
 * Whether that is worth a rewrite is measured, not argued: this is the `llm-node` arm.
 */
describe('regroupByNode — the grouping key is the thing the question counts', () => {
  it('splits a projection that groups by a property into a key on the node', () => {
    // `5d04cdc7`, verbatim from the round-316 artifact, is this exact statement: the question asks
    // how many teams each *player* played for, and the answer has one row per player.
    const regrouped = regroupByNode(
      'MATCH (`p`:`Player`)-[:`playsFor`]->(`t`:`Team`)-[:`partOfDivision`]->(`d`:`Division`) ' +
        "WHERE `d`.`name` = 'Central Division' RETURN `p`.`name`, COUNT(DISTINCT `t`)",
    );
    expect(regrouped?.query).toBe(
      'MATCH (`p`:`Player`)-[:`playsFor`]->(`t`:`Team`)-[:`partOfDivision`]->(`d`:`Division`) ' +
        "WHERE `d`.`name` = 'Central Division' WITH `p`, COUNT(DISTINCT `t`) AS _a0 RETURN `p`.`name`, _a0",
    );
    expect(regrouped?.keys).toEqual(['`p`']);
  });

  it('keeps every key the projection reads, and the order of the columns it returns', () => {
    // The comparison downstream is positional, so the final `RETURN` has to name the same items in
    // the same order: a rewrite that moved a column would score as a wrong answer that ran.
    const regrouped = regroupByNode(
      'MATCH (a:Player)-[:playsFor]->(t:Team)-[:partOfConference]->(c:Conference) ' +
        'RETURN a.name, c.name, COUNT(*)',
    );
    expect(regrouped?.query).toBe(
      'MATCH (a:Player)-[:playsFor]->(t:Team)-[:partOfConference]->(c:Conference) ' +
        'WITH a, c, COUNT(*) AS _a0 RETURN a.name, c.name, _a0',
    );
    expect(regrouped?.keys).toEqual(['a', 'c']);
  });

  it('keeps an alias the statement already wrote, and reads it back', () => {
    const regrouped = regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name AS name, COUNT(DISTINCT t) AS n');
    expect(regrouped?.query).toBe(
      'MATCH (p:Player)-[:playsFor]->(t:Team) WITH p, COUNT(DISTINCT t) AS n RETURN p.name AS name, n',
    );
  });

  it('leaves ORDER BY, SKIP and LIMIT on the statement that returns rows', () => {
    // `ORDER BY` may name either an alias or a key, and both are still in scope after the split: the
    // key is carried through `WITH`, and the alias is written by the new `RETURN`.
    const regrouped = regroupByNode(
      'MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name AS name, COUNT(*) AS n ORDER BY n DESC, p.name SKIP 1 LIMIT 5',
    );
    expect(regrouped?.query).toBe(
      'MATCH (p:Player)-[:playsFor]->(t:Team) WITH p, COUNT(*) AS n RETURN p.name AS name, n ' +
        'ORDER BY n DESC, p.name SKIP 1 LIMIT 5',
    );
  });

  it('rewrites the statement’s own RETURN, not one inside a subquery', () => {
    const regrouped = regroupByNode('CALL { MATCH (p:Player) RETURN p } MATCH (a)-[:x]->(b) RETURN a.name, COUNT(b)');
    expect(regrouped?.query).toBe(
      'CALL { MATCH (p:Player) RETURN p } MATCH (a)-[:x]->(b) WITH a, COUNT(b) AS _a0 RETURN a.name, _a0',
    );
  });

  it('declines a projection with no aggregate, because there is no grouping to change', () => {
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name, t.name')).toBeUndefined();
    expect(regroupByNode('MATCH (p:Player) RETURN p')).toBeUndefined();
  });

  it('declines a projection that already groups by the node', () => {
    // The release's own shape: the aggregate is computed in a `WITH`, and the final `RETURN` reads
    // a scalar. Rewriting that would be regrouping something that is not grouped by a value.
    expect(
      regroupByNode(
        'MATCH (n:Player)-[r0:playsFor]->(m0:Team) WITH n, count(DISTINCT m0) AS num RETURN n.name, num',
      ),
    ).toBeUndefined();
  });

  it('declines a projection that is already keyed by the node itself', () => {
    // `RETURN p, COUNT(*)` groups by `p` by construction: the property is what breaks identity, and
    // there is no property in the projection to break it.
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p, COUNT(*)')).toBeUndefined();
  });

  it('declines an item that is not a plain property read', () => {
    // An expression has no column to regroup, and rewriting half a projection is how a statement
    // ends up returning rows the original never returned. The whole statement is left alone.
    expect(regroupByNode("MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name + ' x', COUNT(*)")).toBeUndefined();
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN toString(p.name), COUNT(*)')).toBeUndefined();
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN *, COUNT(*)')).toBeUndefined();
  });

  it('declines a property read on something that is not a node', () => {
    // A relationship variable is bound by a bracket, not a node pattern; regrouping it would be a
    // claim about a binding this module has not checked.
    expect(regroupByNode('MATCH (a:Player)-[r:playsFor]->(b:Team) RETURN r.since, COUNT(*)')).toBeUndefined();
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN z.name, COUNT(*)')).toBeUndefined();
  });

  it('declines a projection the statement asked to deduplicate', () => {
    // `RETURN DISTINCT p.name, COUNT(*)` is a request for one row per distinct name. Regrouping it
    // would overturn the one thing the statement said out loud.
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN DISTINCT p.name, COUNT(*)')).toBeUndefined();
  });

  it('declines a union, where each branch is its own answer', () => {
    expect(
      regroupByNode('MATCH (p:Player) RETURN p.name, COUNT(*) UNION MATCH (t:Team) RETURN t.name, COUNT(*)'),
    ).toBeUndefined();
  });

  it('declines an aggregate that is the whole projection', () => {
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN COUNT(*)')).toBeUndefined();
    expect(regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN COUNT(DISTINCT p)')).toBeUndefined();
  });

  it('names its bookkeeping away from a name the statement already uses', () => {
    // A generated alias that shadows a name in scope is a statement that fails to compile, and a
    // failed compile is not a reading about grouping.
    const regrouped = regroupByNode(
      'MATCH (p:Player)-[:playsFor]->(t:Team) WITH p, t, count(*) AS _a0 RETURN p.name, COUNT(DISTINCT t)',
    );
    expect(regrouped?.query).toBe(
      'MATCH (p:Player)-[:playsFor]->(t:Team) WITH p, t, count(*) AS _a0 ' +
        'WITH p, COUNT(DISTINCT t) AS _a1 RETURN p.name, _a1',
    );
  });

  it('counts the aggregates it renamed', () => {
    const regrouped = regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name, COUNT(DISTINCT t), MAX(t.founded)');
    expect(regrouped?.renamed).toEqual(['COUNT(DISTINCT t) AS _a0', 'MAX(t.founded) AS _a1']);
  });

  it('leaves a literal that spells a keyword alone', () => {
    // The scan runs over the masked statement, so a `'RETURN'` in a value is data, not a clause.
    const regrouped = regroupByNode("MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.name <> 'RETURN p' RETURN p.name, COUNT(*)");
    expect(regrouped?.query).toBe(
      "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.name <> 'RETURN p' WITH p, COUNT(*) AS _a0 RETURN p.name, _a0",
    );
  });

  it('tolerates the whitespace a model actually writes', () => {
    // The projection is rebuilt from trimmed items, so a stray space before a comma does not travel
    // into the statement that runs — and a lower-case `return` is a clause like any other.
    const regrouped = regroupByNode('MATCH (p:Player)-[:playsFor]->(t:Team)\nreturn p.name ,  count(*)');
    expect(regrouped?.query).toBe('MATCH (p:Player)-[:playsFor]->(t:Team)\nWITH p, count(*) AS _a0 RETURN p.name, _a0');
  });
});
