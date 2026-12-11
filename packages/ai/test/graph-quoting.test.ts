import { describe, expect, it } from 'vitest';
import { literalValue, maskLiterals, repairCypherQuoting } from '../src/graph-repair.js';

/**
 * The quoting a model brings from SQL, and the one Cypher has.
 *
 * The executable column of the released board counted nineteen statements the store rejected, and
 * five of them were this: a value with an apostrophe, written the way SQL writes it (`'King''s
 * Landing'`) or the way prose does (`'King's Landing'`). Neither is a Cypher statement — the dialect
 * escapes with a backslash — and both were counted as a model that cannot answer the question. The
 * repair below is not a rewrite an arm turns on: there is no arm under which `'King''s Landing'` is
 * a statement, so leaving it alone is not a control, it is a guaranteed engine error.
 */
describe('repairCypherQuoting — a doubled quote is SQL, and this dialect is not SQL', () => {
  it('respells a doubled quote inside a node map and says what it respelled', () => {
    // The statement the store rejected on `fictional_character` (question 0f65691e), verbatim.
    const broken = "MATCH (n:`Character`)-[r0:`diedIn`]->(m0:`Location` {`name`: 'King''s Landing'}) RETURN n.`name`";
    const repaired = repairCypherQuoting(broken);
    expect(repaired?.query).toBe(
      "MATCH (n:`Character`)-[r0:`diedIn`]->(m0:`Location` {`name`: 'King\\'s Landing'}) RETURN n.`name`",
    );
    expect(repaired?.requoted).toEqual(["'King''s Landing' to 'King\\'s Landing'"]);
  });

  it('respells every literal that needs it, and only those', () => {
    const repaired = repairCypherQuoting(
      "MATCH (c:`Company`)-[:`basedIn`]->(co:`Country` {`name`: 'People''s Republic of China'}) "
      + "WHERE c.`name` = 'Acme' RETURN c.`name`",
    );
    expect(repaired?.query).toContain("'People\\'s Republic of China'");
    expect(repaired?.query).toContain("'Acme'");
    expect(repaired?.requoted).toHaveLength(1);
  });

  it('leaves a literal the dialect already writes alone, and reports nothing', () => {
    // The inverse matters more than the repair: a transform that reported itself on every statement
    // would make its own effect unmeasurable, and this one runs on all of them.
    expect(repairCypherQuoting("MATCH (a) WHERE a.`name` = 'King\\'s Landing' RETURN a")).toBeUndefined();
    expect(repairCypherQuoting('MATCH (a) RETURN a.`name`')).toBeUndefined();
  });

  it('does not read two empty strings as one doubled quote', () => {
    // `['', '']` is a legal Cypher list, and the doubled-quote rule has to be about a literal that
    // already has content or this repair would join two values into one and change the question.
    const listed = "RETURN ['', '', 'a''b']";
    expect(maskLiterals(listed)).toBe('RETURN [  ,   ,       ]');
    expect(repairCypherQuoting(listed)?.query).toBe("RETURN ['', '', 'a\\'b']");
  });

  it('decodes both spellings to one value, so the index sees the value the store holds', () => {
    // The lookup half: a value is text, not source. Two spellings of one award are one award, and a
    // compare that said otherwise would report "the store does not have this" about a value it has.
    expect(literalValue("King''s Landing", "'")).toBe("King's Landing");
    expect(literalValue("King\\'s Landing", "'")).toBe("King's Landing");
    expect(literalValue('a\\nb', "'")).toBe('a\\nb');
    expect(literalValue('', "'")).toBe('');
  });

  it('keeps a doubled double-quote too, because the dialect has one rule for both quotes', () => {
    const repaired = repairCypherQuoting('MATCH (a) WHERE a.`name` = "The ""Blue"" House" RETURN a');
    expect(repaired?.query).toBe('MATCH (a) WHERE a.`name` = "The \\"Blue\\" House" RETURN a');
  });
});

describe('maskLiterals — the mask and the literal have to agree about where it ends', () => {
  it('blanks a literal that carries a doubled quote through to its real end', () => {
    // The mask is what every later match is checked against, so a mask that ended the literal at the
    // first of the two quotes would report the rest of the value as code — and a repair reading
    // `s Landing` as Cypher is a repair that says yes to a statement nobody can run.
    const statement = "MATCH (l:`Location` {`name`: 'King''s Landing'}) RETURN l";
    const masked = maskLiterals(statement);
    expect(masked).toHaveLength(statement.length);
    expect(masked).toBe("MATCH (l:`Location` {`name`:                  }) RETURN l");
  });

  it('blanks a doubled double-quote the same way', () => {
    const statement = 'RETURN "a""b" AS x';
    expect(maskLiterals(statement)).toBe('RETURN        AS x');
  });
});
