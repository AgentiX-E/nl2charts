import { describe, expect, it } from 'vitest';
import type { GraphSchema } from '@agentix-e/nl2charts-spec';
import { trimUnaskedColumns } from '../src/graph-columns.js';

/**
 * A store whose rows are addressed by `pid`. That identifier is how the adapter finds a node, not
 * what a question about the node is usually asking for — which is the whole distinction this module
 * exists to make.
 */
const SCHEMA: GraphSchema = {
  name: 'ldbc',
  labels: ['Person', 'Place'],
  relationshipTypes: ['personIsLocatedIn'],
  properties: [
    { name: 'pid', numeric: true },
    { name: 'firstName', numeric: false },
    { name: 'lastName', numeric: false },
    { name: 'name', numeric: false },
  ],
  identifierProperties: ['pid'],
};

describe('trimUnaskedColumns — an identifier is an address, not an answer', () => {
  it('drops an identifier the question did not ask for, and keeps the columns it did', () => {
    // Round 294's repaired arm missed this question in three samples out of three, and the query it
    // wrote was otherwise the gold query: same four hops, same filter, same result row. The extra
    // `pid` was the difference between a pass and a miss.
    const trimmed = trimUnaskedColumns(
      'MATCH (p:Person)-[:knows]->(p2:Person) WHERE p.lastName = \'Johansson\' ' +
        'RETURN DISTINCT p.pid, p.firstName, p.lastName',
      'Which persons with the last name Johansson know a person who studied at a university located in Tallinn?',
      SCHEMA,
    );
    expect(trimmed?.query).toBe(
      'MATCH (p:Person)-[:knows]->(p2:Person) WHERE p.lastName = \'Johansson\' ' +
        'RETURN DISTINCT p.firstName, p.lastName',
    );
    expect(trimmed?.dropped).toEqual(['pid']);
  });

  it('keeps an identifier the question does name, because then it is the answer', () => {
    // "Show me the IDs of all posts" asks for the identifier. Dropping it would answer a different
    // question, and the corpus has four of these.
    const query = 'MATCH (p:Post) RETURN p.pid';
    expect(trimUnaskedColumns(query, 'Show me the IDs of all posts by Lei Zhang', SCHEMA)).toBeUndefined();
    expect(trimUnaskedColumns(query, 'List the ids of persons', SCHEMA)).toBeUndefined();
    expect(trimUnaskedColumns(query, 'Give me the identifier of that person', SCHEMA)).toBeUndefined();
  });

  it('reads the question case-insensitively and only as a word', () => {
    // `Indian` starts with the same three letters as `Id` and is not a question about identifiers.
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.name', 'Persons from Indian_Institute', SCHEMA)).toBeDefined();
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.name', 'Persons from India', SCHEMA)).toBeDefined();
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.name', 'Persons by ID', SCHEMA)).toBeUndefined();
  });

  it('leaves a lone identifier alone, because a query must return something', () => {
    // `RETURN p.pid` is the whole answer to "does such a person exist": the row's presence is the
    // truth. Trimming it would leave a projection with no columns.
    const query = 'MATCH (p:Person)-[:personIsLocatedIn]->(l:Place) WHERE l.name = \'Paris\' RETURN p.pid';
    expect(trimUnaskedColumns(query, 'Is there a person who lives in Paris?', SCHEMA)).toBeUndefined();
  });

  it('leaves a projection with no identifier untouched', () => {
    const query = 'MATCH (p:Person) RETURN p.firstName, p.lastName';
    expect(trimUnaskedColumns(query, 'Which persons are there?', SCHEMA)).toBeUndefined();
  });

  it('leaves `RETURN *` alone, because it names no column to judge', () => {
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN *', 'Which persons are there?', SCHEMA)).toBeUndefined();
  });

  it('reads a backticked column and a quoted alias', () => {
    const trimmed = trimUnaskedColumns(
      'MATCH (`p`:`Person`) RETURN `p`.`pid` AS `personId`, `p`.`firstName`',
      'Which persons are there?',
      SCHEMA,
    );
    expect(trimmed?.query).toBe('MATCH (`p`:`Person`) RETURN `p`.`firstName`');
    expect(trimmed?.dropped).toEqual(['pid']);
  });

  it('stops the projection at ORDER BY, and leaves the rest byte-identical', () => {
    const trimmed = trimUnaskedColumns(
      'MATCH (p:Person) RETURN p.pid, p.firstName ORDER BY p.firstName LIMIT 3',
      'Which persons are there?',
      SCHEMA,
    );
    expect(trimmed?.query).toBe('MATCH (p:Person) RETURN p.firstName ORDER BY p.firstName LIMIT 3');
  });

  it('does not split a projection on a comma inside a call', () => {
    // `coalesce(a, b)` is one column. Splitting it would turn one projection into two fragments and
    // then judge the fragments as if they were columns.
    const query = 'MATCH (p:Person) RETURN p.pid, coalesce(p.firstName, p.lastName) AS label';
    const trimmed = trimUnaskedColumns(query, 'Which persons are there?', SCHEMA);
    expect(trimmed?.query).toBe('MATCH (p:Person) RETURN coalesce(p.firstName, p.lastName) AS label');
  });

  it('leaves an aggregate alone, even when it counts the identifier', () => {
    // `COUNT(DISTINCT p.pid)` is a number, and the number is the answer; the identifier inside it is
    // the argument of a function, not a projected column.
    const query = 'MATCH (p:Person) RETURN count(DISTINCT p.pid) AS n';
    expect(trimUnaskedColumns(query, 'How many persons are there?', SCHEMA)).toBeUndefined();
  });

  it('ignores the word RETURN inside a string literal', () => {
    const query = "MATCH (p:Person) WHERE p.name = 'RETURN p.pid' RETURN p.pid, p.firstName";
    const trimmed = trimUnaskedColumns(query, 'Which persons are there?', SCHEMA);
    expect(trimmed?.query).toBe("MATCH (p:Person) WHERE p.name = 'RETURN p.pid' RETURN p.firstName");
  });

  it('does nothing when the schema declares no identifier, because then nothing is an address', () => {
    const bare: GraphSchema = { ...SCHEMA, identifierProperties: undefined };
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.firstName', 'Which persons?', bare)).toBeUndefined();
  });

  it('is idempotent: a trimmed query has nothing left to trim', () => {
    const once = trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.firstName', 'Which persons?', SCHEMA);
    expect(once).toBeDefined();
    expect(trimUnaskedColumns((once as { query: string }).query, 'Which persons?', SCHEMA)).toBeUndefined();
  });

  it('drops several identifiers at once and reports each', () => {
    const trimmed = trimUnaskedColumns(
      'MATCH (p:Person) RETURN p.pid, p.firstName, p.pid AS again, p.lastName',
      'Which persons?',
      SCHEMA,
    );
    expect(trimmed?.query).toBe('MATCH (p:Person) RETURN p.firstName, p.lastName');
    expect(trimmed?.dropped).toEqual(['pid', 'pid']);
  });

  it('does nothing when the schema that declares an empty identifier list declares none', () => {
    const empty: GraphSchema = { ...SCHEMA, identifierProperties: [] };
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.firstName', 'Which persons?', empty)).toBeUndefined();
  });

  it('does nothing to a statement with no projection to read', () => {
    expect(trimUnaskedColumns('MATCH (p:Person) WHERE p.pid = 1', 'Which persons?', SCHEMA)).toBeUndefined();
  });

  it('reads a lowercase `return`, which is the same keyword', () => {
    const trimmed = trimUnaskedColumns('MATCH (p:Person) return p.pid, p.firstName', 'Which persons?', SCHEMA);
    expect(trimmed?.query).toBe('MATCH (p:Person) return p.firstName');
  });

  it('does not mistake a longer word for the keyword', () => {
    // `returned` begins with `return`; a scanner that matched on the prefix would start a
    // projection in the middle of a column name.
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.returned', 'Which persons?', SCHEMA)).toBeUndefined();
  });

  it('reads a projection that contains a list index, and does not split inside it', () => {
    const trimmed = trimUnaskedColumns(
      'MATCH (p:Person) RETURN p.pid, p.names[0] AS first',
      'Which persons?',
      SCHEMA,
    );
    expect(trimmed?.query).toBe('MATCH (p:Person) RETURN p.names[0] AS first');
  });

  it('refuses an empty projection item rather than guessing what was meant', () => {
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, ', 'Which persons?', SCHEMA)).toBeUndefined();
  });

  it('keeps an item it cannot read as a column', () => {
    // `p.` is not a column reference; it is a fragment the model wrote. The rule judges columns, so
    // a fragment is left for the binder, which names it.
    const trimmed = trimUnaskedColumns('MATCH (p:Person) RETURN p.pid, p.', 'Which persons?', SCHEMA);
    expect(trimmed?.query).toBe('MATCH (p:Person) RETURN p.');
  });

  it('reads a statement whose first word is the projection', () => {
    // `RETURN` at offset zero: the character before it does not exist, and a scanner that read it
    // would read outside the string.
    const trimmed = trimUnaskedColumns('RETURN p.pid, p.firstName', 'Which persons?', SCHEMA);
    expect(trimmed?.query).toBe('RETURN p.firstName');
  });

  it('does nothing when the projection is missing or empty', () => {
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN', 'Which persons?', SCHEMA)).toBeUndefined();
    expect(trimUnaskedColumns('MATCH (p:Person) RETURN DISTINCT', 'Which persons?', SCHEMA)).toBeUndefined();
  });

  it('reads a literal with an escaped quote, and still finds the projection after it', () => {
    const query = "MATCH (p:Person) WHERE p.name = 'it\\'s RETURN p.pid' RETURN p.pid, p.firstName";
    const trimmed = trimUnaskedColumns(query, 'Which persons?', SCHEMA);
    expect(trimmed?.query).toBe("MATCH (p:Person) WHERE p.name = 'it\\'s RETURN p.pid' RETURN p.firstName");
  });
});
