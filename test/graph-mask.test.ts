/**
 * The mask, exercised on the statements the released corpora actually contain.
 *
 * Every case below is a query shape counted in `train.json` (8,534 rows) or `test.json` (2,348):
 * a label, a relationship type, a property after a dot, a map key with a literal beside it, an
 * escaped quote. Shapes neither corpus contains — a backticked identifier, a `|` type union, a
 * comment — are not branches in the mask, because a branch no input can take is a line the
 * coverage ledger would record as measured and nobody could ever check.
 */
import { describe, expect, it } from 'vitest';
import { MASKED_CYPHER_PREAMBLE, createMask, maskExamples } from '../eval/graph/mask.js';

describe('maskCypher — what an example from another graph has to lose', () => {
  it('leaves a statement that names nothing exactly as written', () => {
    expect(createMask()('MATCH (n) RETURN count(n)')).toBe('MATCH (n) RETURN count(n)');
  });

  it('masks the label and the properties, and keeps the number and the variable', () => {
    const masked = createMask()('MATCH (n:Lake) WHERE n.area_km2 < 390000 RETURN n.name');
    expect(masked).toBe('MATCH (n:N1) WHERE n.p1 < 390000 RETURN n.p2');
  });

  it('masks a relationship type on both directions without touching the variables', () => {
    const masked = createMask()(
      'MATCH (n:A)-[r0:locatedIn]->(m0:B)<-[r1:flowsThrough]-(m1:C) RETURN n',
    );
    expect(masked).toBe('MATCH (n:N1)-[r0:R1]->(m0:N2)<-[r1:R2]-(m1:N3) RETURN n');
  });

  it('masks a map key and the literal beside it', () => {
    const masked = createMask()("MATCH (n:Lake {name: 'Natara'}) RETURN n.name");
    expect(masked).toBe("MATCH (n:N1 {p1: 'v1'}) RETURN n.p1");
  });

  it('keeps a number where a number is the binding', () => {
    expect(createMask()('MATCH (n:Game) WHERE n.year = 1996 RETURN n LIMIT 10'))
      .toBe('MATCH (n:N1) WHERE n.p1 = 1996 RETURN n LIMIT 10');
  });

  it('reads a decimal as one number rather than a number and a property', () => {
    expect(createMask()('MATCH (n:Game) WHERE n.score > 0.5 RETURN n'))
      .toBe('MATCH (n:N1) WHERE n.p1 > 0.5 RETURN n');
  });

  it('keeps the keywords and the variables of a CALL subquery', () => {
    // 310 of the released 2,348 test questions and 947 of the 8,534 training rows are `CALL {}`.
    // The first version of this file masked every word inside a brace and turned this into
    // `p6 (p7:p21)-[p9:p22]->(p11:p23 {...})`; the corpus check found it before a dispatch did.
    const masked = createMask()(
      "CALL { MATCH (n:Player)-[r0:playsFor]->(m0:Team {name: 'Kings'}) RETURN n, m0 as m UNION "
      + 'MATCH (n:Player)-[r1:playsFor]->(m1:Team) RETURN n, m1 as m } WITH DISTINCT n RETURN count(n)',
    );
    expect(masked).toBe(
      "CALL { MATCH (n:N1)-[r0:R1]->(m0:N2 {p1: 'v1'}) RETURN n, m0 as m UNION "
      + 'MATCH (n:N1)-[r1:R1]->(m1:N2) RETURN n, m1 as m } WITH DISTINCT n RETURN count(n)',
    );
  });

  it('reads a map key across the space before its colon', () => {
    expect(createMask()("MATCH (n:Lake {name : 'Natara'}) RETURN n")).toBe("MATCH (n:N1 {p1 : 'v1'}) RETURN n");
  });

  it('leaves a statement that ends inside a map alone rather than guessing', () => {
    expect(createMask()('MATCH (n:Lake {name')).toBe('MATCH (n:N1 {name');
  });

  it('reads an escaped quote as part of the literal, not as its end', () => {
    const masked = createMask()(
      "MATCH (n:Museum)<-[r0:displayedAt]-(m0:Painting {name: 'L\\'art pompier'}) RETURN m0.name",
    );
    expect(masked).toBe(
      "MATCH (n:N1)<-[r0:R1]-(m0:N2 {p1: 'v1'}) RETURN m0.p1",
    );
  });

  it('gives a repeated name one placeholder and a different name the next', () => {
    const masked = createMask()('MATCH (n:Person)-[r:knows]->(m:Person)-[:likes]->(o:Team) RETURN o');
    expect(masked).toBe('MATCH (n:N1)-[r:R1]->(m:N1)-[:R2]->(o:N2) RETURN o');
  });

  it('numbers two literals apart and keeps a repeated one bound to the same placeholder', () => {
    const masked = createMask()("MATCH (n:X) WHERE n.a = 'p' OR n.b = 'q' OR n.c = 'p' RETURN n");
    expect(masked).toBe("MATCH (n:N1) WHERE n.p1 = 'v1' OR n.p2 = 'v2' OR n.p3 = 'v1' RETURN n");
  });

  it('keeps a function name and a distinct inside it', () => {
    const masked = createMask()('MATCH (n:Player) RETURN count(DISTINCT n) AS c');
    expect(masked).toBe('MATCH (n:N1) RETURN count(DISTINCT n) AS c');
  });
});

describe('maskExamples — one vocabulary for the block', () => {
  it('gives two examples the same placeholder for the same name', () => {
    const masked = maskExamples([
      { question: 'who coaches this team', query: 'MATCH (p:Person)-[:coaches]->(t:Team) RETURN p.name' },
      { question: 'which team has most players', query: 'MATCH (p:Person)-[:playsFor]->(t:Team) RETURN t.name' },
    ]);
    expect(masked.map((example) => example.query)).toEqual([
      'MATCH (p:N1)-[:R1]->(t:N2) RETURN p.p1',
      'MATCH (p:N1)-[:R2]->(t:N2) RETURN t.p1',
    ]);
  });

  it('keeps the question as it was asked', () => {
    const [example] = maskExamples([{ question: 'which lake is in Natara', query: "MATCH (n:Lake {name: 'Natara'}) RETURN n" }]);
    expect(example?.question).toBe('which lake is in Natara');
  });

  it('returns nothing for a block with no examples', () => {
    expect(maskExamples([])).toEqual([]);
  });

  it('names the placeholders in the sentence that precedes the block', () => {
    expect(MASKED_CYPHER_PREAMBLE).toContain('N1');
    expect(MASKED_CYPHER_PREAMBLE).toContain('R1');
    expect(MASKED_CYPHER_PREAMBLE).toContain('p1');
    expect(MASKED_CYPHER_PREAMBLE).toContain("'v1'");
  });
});
