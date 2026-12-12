import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { GraphSchema, OntologySchema, ValueOwners } from '@agentix-e/nl2charts-spec';
import { createReplayProvider } from '../src/replay.js';
import {
  createGraphLlmGenerator,
  failedTurnMessages,
  isReadOnlyCypher,
  isReadOnlySparql,
  jsonObjectIn,
  planFromReply,
  schemaDdl,
  singleStatement,
  withoutLiterals,
} from '../src/graph-llm.js';

const GRAPH: GraphSchema = {
  name: 'ldbc',
  labels: ['Person', 'Post'],
  relationshipTypes: ['postHasCreator'],
  properties: [
    { name: 'firstName', numeric: false },
    { name: 'ID', numeric: true },
  ],
};

const ONTO: OntologySchema = {
  name: 'geo',
  classes: [],
  predicates: [
    { name: 'http://ex/population', numeric: true },
    { name: 'http://ex/name', numeric: false },
  ],
};

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (isNl2ChartsError(error)) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('withoutLiterals — the scan sees syntax, not values', () => {
  it('blanks a single-quoted value so a word inside it is not a keyword', () => {
    expect(withoutLiterals("MATCH (n) WHERE n.name = 'create drop' RETURN n")).toBe('MATCH (n) WHERE n.name =  RETURN n');
  });

  it('blanks a double-quoted value, which Cypher also accepts', () => {
    expect(withoutLiterals('MATCH (n) WHERE n.name = "delete" RETURN n')).toBe('MATCH (n) WHERE n.name =  RETURN n');
  });

  it('treats an escaped quote as part of the value, not as the end of it', () => {
    expect(withoutLiterals("RETURN 'a\\'b', n")).toBe('RETURN , n');
  });
});

describe('singleStatement — one statement, and the trailing semicolon is punctuation', () => {
  it('keeps the statement and drops a trailing semicolon', () => {
    expect(singleStatement('MATCH (n) RETURN n;')).toBe('MATCH (n) RETURN n');
  });

  it('refuses two statements', () => {
    expect(codeOf(() => singleStatement('MATCH (n) RETURN n; MATCH (m) RETURN m'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('does not count a semicolon inside a value as a statement boundary', () => {
    expect(singleStatement("MATCH (n) WHERE n.c = 'a;b' RETURN n")).toBe("MATCH (n) WHERE n.c = 'a;b' RETURN n");
  });

  it('refuses an empty statement', () => {
    expect(codeOf(() => singleStatement('  ;  '))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('reads a SPARQL predicate list as one statement, because there a semicolon is syntax', () => {
    // The reading that found this: four of twenty SPARQL questions were refused as "must be one
    // statement", every one of them a multi-hop question, and every one of them written with the
    // ordinary shorthand for two predicates on one subject. In SPARQL a `;` inside a group pattern
    // separates predicate-object pairs; in Cypher it only ever ends a statement. One rule for both
    // languages refused the most idiomatic query in one of them.
    const query =
      'SELECT ?film ?name WHERE { ?film a <http://ex/Film> ; <http://ex/director> ?d ; <http://ex/name> ?name }';
    expect(singleStatement(query, 'sparql')).toBe(query);
  });

  it('accepts PREFIX declarations before a SPARQL query, which are not statements', () => {
    const query = 'PREFIX ex: <http://ex/>\nSELECT ?n WHERE { ex:film_Hero ex:name ?n }';
    expect(singleStatement(query, 'sparql')).toBe(query);
  });

  it('still refuses two SPARQL statements', () => {
    expect(codeOf(() => singleStatement('SELECT ?s WHERE { ?s ?p ?o } ; SELECT ?x WHERE { ?x ?y ?z }', 'sparql'))).toBe(
      'NL2C_E_INVALID_INPUT',
    );
  });

  it('does not count a semicolon inside an IRI as a statement boundary', () => {
    const query = 'SELECT ?s WHERE { ?s <http://ex/a;b> ?o }';
    expect(singleStatement(query, 'sparql')).toBe(query);
  });

  it('does not count a semicolon inside a SPARQL string literal, escaped or not', () => {
    expect(singleStatement("SELECT ?s WHERE { ?s <http://ex/name> 'a;b' }", 'sparql')).toBe(
      "SELECT ?s WHERE { ?s <http://ex/name> 'a;b' }",
    );
    // The escape is skipped as part of the literal: a quote after a backslash does not close it,
    // and a reader that ended the literal there would see the `;` that follows as a boundary.
    const escaped = "SELECT ?s WHERE { ?s <http://ex/name> 'it\\'s; fine' }";
    expect(singleStatement(escaped, 'sparql')).toBe(escaped);
  });

  it('leaves a comparison alone, because a `<` that begins no scheme is not an IRI', () => {
    const query = 'SELECT ?s WHERE { ?s <http://ex/population> ?p FILTER(?p < 5) }';
    expect(singleStatement(query, 'sparql')).toBe(query);
  });

  it('survives an unterminated IRI instead of looping or throwing', () => {
    // A malformed reply is a refusal, not a crash: `indexOf` returns -1, the scan stops at the end,
    // and the statement counts as one. Whether the engine accepts it is the engine's answer.
    const query = 'SELECT ?s WHERE { ?s <http://ex/name ?o }';
    expect(singleStatement(query, 'sparql')).toBe(query);
  });

  it('counts a semicolon outside a group pattern as a boundary, even in SPARQL', () => {
    const query = 'SELECT ?s WHERE { ?s ?p ?o } ; DROP GRAPH <http://ex/g>';
    expect(codeOf(() => singleStatement(query, 'sparql'))).toBe('NL2C_E_INVALID_INPUT');
  });
});

describe('read-only — a delegated query may not write', () => {
  it('accepts a MATCH', () => {
    expect(isReadOnlyCypher('MATCH (p:Person) RETURN p.firstName')).toBe(true);
  });

  it('refuses every write keyword', () => {
    for (const statement of [
      'CREATE (n:Person)',
      'MERGE (n:Person {ID: 1})',
      'MATCH (n) DETACH DELETE n',
      'MATCH (n) SET n.ID = 1',
      'MATCH (n) REMOVE n.ID',
      'DROP TABLE Person',
      'LOAD FROM "x.csv" RETURN *',
      'CALL db.labels()',
    ]) {
      expect(isReadOnlyCypher(statement), statement).toBe(false);
    }
  });

  it('accepts a CALL subquery, which is 310 of the released corpus\'s 2,348 questions', () => {
    // The regex carried `CALL` as a write because a procedure call can write — and a subquery is not
    // a procedure call. On the released CypherBench pool 310 gold queries are `CALL { … UNION … }`,
    // the corpus's most common multi-entity shape; the mask arm wrote 28 of them on `nba` and every
    // one was refused as a write, which is 10.4% of the shard scored as the model's failure.
    expect(isReadOnlyCypher(
      "CALL { MATCH (n:Player)-[r0:playsFor]->(m0:Team {name: 'Kings'}) RETURN n, m0 as m UNION "
      + "MATCH (n:Player)-[r1:playsFor]->(m1:Team {name: 'Bulls'}) RETURN n, m1 as m } WITH DISTINCT n RETURN count(n)",
    )).toBe(true);
  });

  it('refuses a write inside a CALL subquery, because the brace is not a licence', () => {
    expect(isReadOnlyCypher('CALL { CREATE (n:Person) RETURN n } RETURN n')).toBe(false);
    expect(isReadOnlyCypher('CALL { MATCH (n) DETACH DELETE n } RETURN 1')).toBe(false);
  });

  it('does not refuse a value that happens to contain a keyword', () => {
    expect(isReadOnlyCypher("MATCH (t:Tag) WHERE t.name = 'Create' RETURN t.name")).toBe(true);
  });

  it('accepts a PREFIXed SELECT', () => {
    expect(isReadOnlySparql('PREFIX ex: <http://ex/> SELECT ?s WHERE { ?s ex:name ?o }')).toBe(true);
  });

  it('accepts ASK and CONSTRUCT', () => {
    expect(isReadOnlySparql('ASK { ?s <http://ex/name> ?o }')).toBe(true);
    expect(isReadOnlySparql('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }')).toBe(true);
  });

  it('refuses every SPARQL update form', () => {
    for (const statement of [
      'INSERT DATA { <http://ex/a> <http://ex/name> "a" }',
      'DELETE WHERE { ?s ?p ?o }',
      'DROP GRAPH <http://ex/g>',
      'LOAD <http://ex/data> INTO GRAPH <http://ex/g>',
      'WITH <http://ex/g> DELETE { ?s ?p ?o }',
    ]) {
      expect(isReadOnlySparql(statement), statement).toBe(false);
    }
  });
});

describe('jsonObjectIn — a fence is formatting, a sentence is not a plan', () => {
  it('finds the object inside a markdown fence', () => {
    expect(jsonObjectIn('```json\n{"query":"RETURN 1","kind":"SCALAR"}\n```')).toEqual({
      query: 'RETURN 1',
      kind: 'SCALAR',
    });
  });

  it('refuses a reply with no object', () => {
    expect(codeOf(() => jsonObjectIn('MATCH (n) RETURN n'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses a truncated object', () => {
    expect(codeOf(() => jsonObjectIn('{"query": "RETURN 1"'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses an array, which parses but is not a plan', () => {
    expect(codeOf(() => jsonObjectIn('[]'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses an object that is not JSON at all', () => {
    expect(codeOf(() => jsonObjectIn('{query: RETURN 1}'))).toBe('NL2C_E_INVALID_INPUT');
  });
});

describe('planFromReply — the two halves a plan needs', () => {
  it('reads a query and a kind', () => {
    expect(planFromReply('{"query":"MATCH (p:Person) RETURN p.ID","kind":"SERIES"}', 'cypher')).toEqual({
      query: 'MATCH (p:Person) RETURN p.ID',
      kind: 'SERIES',
    });
  });

  it('accepts the predicate-list shorthand a multi-hop SPARQL answer is written with', () => {
    // End to end, because the gate that refused this sits inside the plan parser: a query with a
    // `;` in it comes back as a plan and not as "must be one statement".
    const reply = JSON.stringify({
      query: 'SELECT ?film WHERE { ?film a <http://ex/Film> ; <http://ex/director> <http://ex/person_Nolan> }',
      kind: 'TABLE',
    });
    expect(planFromReply(reply, 'sparql').kind).toBe('TABLE');
  });

  it('refuses a missing query', () => {
    expect(codeOf(() => planFromReply('{"kind":"SERIES"}', 'cypher'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses an empty query', () => {
    expect(codeOf(() => planFromReply('{"query":"   ","kind":"SERIES"}', 'cypher'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses a kind the classifier could never observe', () => {
    expect(codeOf(() => planFromReply('{"query":"RETURN 1","kind":"CHART"}', 'cypher'))).toBe('NL2C_E_INVALID_INPUT');
  });

  it('refuses a write in the reply', () => {
    expect(codeOf(() => planFromReply('{"query":"CREATE (n:Person)","kind":"TABLE"}', 'cypher'))).toBe(
      'NL2C_E_INVALID_INPUT',
    );
  });
});

describe('schemaDdl — the prompt and the fixture spell names the same way', () => {
  it('quotes every Cypher name, so a keyword label survives', () => {
    const order: GraphSchema = { ...GRAPH, labels: ['Order'], properties: [{ name: 'order', numeric: false }] };
    const ddl = schemaDdl(order, 'cypher');
    expect(ddl).toContain('CREATE NODE TABLE `Order`(`order` STRING)');
    // The ends are unknown for a hand-written schema, and `*` says so. Until round 292 this line
    // wrote the first two labels of the schema — a guess presented as a fact, which is how a
    // prompt ends up describing a relationship the store does not have.
    expect(ddl).toContain('CREATE REL TABLE `postHasCreator`(FROM * TO *)');
  });

  it("gives each table its own columns, not every column in the schema", () => {
    const perLabel: GraphSchema = {
      name: 'ldbc',
      labels: ['Person', 'Post'],
      relationshipTypes: ['postHasCreator'],
      properties: [
        { name: 'firstName', numeric: false, labels: ['Person'] },
        { name: 'content', numeric: false, labels: ['Post'] },
        { name: 'pid', numeric: true },
      ],
    };
    const ddl = schemaDdl(perLabel, 'cypher');
    expect(ddl).toContain('CREATE NODE TABLE `Person`(`firstName` STRING, `pid` DOUBLE)');
    expect(ddl).toContain('CREATE NODE TABLE `Post`(`content` STRING, `pid` DOUBLE)');
    expect(ddl).not.toContain('`Person`(`content`');
  });

  it('writes what a predicate connects, because a name does not say it', () => {
    const withRange: OntologySchema = {
      ...ONTO,
      predicates: [
        { name: 'http://ex/birthPlace', numeric: false, from: ['Person'], to: ['City'] },
        { name: 'http://ex/population', numeric: true, from: ['City'] },
      ],
    };
    const ddl = schemaDdl(withRange, 'sparql');
    expect(ddl).toContain('# predicate <http://ex/birthPlace> from Person to City');
    // A literal-valued predicate has no `to`, and saying nothing is the honest form: the object is
    // not an individual, and `to` would have to name a class that does not exist.
    expect(ddl).toContain('# predicate <http://ex/population> (numeric) from City');
  });

  it('names the ontology predicates, numeric ones marked', () => {
    const ddl = schemaDdl(ONTO, 'sparql');
    expect(ddl).toContain('<http://ex/population> (numeric)');
    expect(ddl).toContain('<http://ex/name>');
  });

  it('names the individuals with the label a person would use, because an IRI is not a name', () => {
    // The reading that found this: twenty SPARQL questions, nine refused with "the query ran and
    // returned no rows", including every question that named a film. The prompt carried nine
    // predicate IRIs and no individuals, so `<http://ex/film_Inception>` was not knowable from it —
    // and an IRI alone would not have been enough either, because `film_Inception` does not say
    // "Inception" to anybody. A label is the part that makes the question answerable.
    const withEntities: OntologySchema = {
      ...ONTO,
      entities: [{ iri: 'http://ex/place_Beijing', label: 'Beijing' }],
    };
    const ddl = schemaDdl(withEntities, 'sparql');
    expect(ddl).toContain('# entity <http://ex/place_Beijing> "Beijing"');
    expect(ddl).toContain('<http://ex/population>');
  });

  it('writes a class, because a count with no named member needs one', () => {
    // "How many films" names nothing an individual could match. An ontology that cannot say
    // `?f a <http://ex/Film>` cannot be asked it, and the reading before this line answered it
    // about every named individual — 60 where the human said 16.
    const withClasses: OntologySchema = { ...ONTO, classes: ['http://ex/Film'] };
    expect(schemaDdl(withClasses, 'sparql')).toContain('# class <http://ex/Film>');
  });

  it('writes one relationship line per pair the schema holds, not the first two labels', () => {
    const withEnds: GraphSchema = {
      ...GRAPH,
      relationshipTypes: ['postHasCreator', 'KNOWS'],
      relationshipEnds: [
        { type: 'postHasCreator', from: 'Post', to: 'Person' },
        { type: 'KNOWS', from: 'Person', to: 'Person' },
      ],
    };
    const ddl = schemaDdl(withEnds, 'cypher');
    expect(ddl).toContain('CREATE REL TABLE `postHasCreator`(FROM `Post` TO `Person`)');
    expect(ddl).toContain('CREATE REL TABLE `KNOWS`(FROM `Person` TO `Person`)');
    expect(ddl).not.toContain('FROM `Person` TO `Post`');
  });

  it('writes a relationship\'s own columns, because an edge can carry a year', () => {
    // `nba`'s `playsFor` carries `start_year` and `end_year`, and a third of that graph's questions
    // are time-scoped: "which team did Robert Reid play for in 1983". Told only
    // `(FROM Player TO Team)`, a model has no column to constrain and answers the question about
    // every season — which is what thirteen of the ninety-two failing questions did.
    const withColumns: GraphSchema = {
      ...GRAPH,
      relationshipTypes: ['postHasCreator', 'KNOWS'],
      relationshipEnds: [
        { type: 'postHasCreator', from: 'Post', to: 'Person' },
        { type: 'KNOWS', from: 'Person', to: 'Person' },
      ],
      relationshipProperties: [
        { type: 'KNOWS', name: 'since', numeric: true },
        { type: 'KNOWS', name: 'source', numeric: false },
      ],
    };
    const ddl = schemaDdl(withColumns, 'cypher');
    expect(ddl).toContain('CREATE REL TABLE `KNOWS`(FROM `Person` TO `Person`, `since` DOUBLE, `source` STRING);');
    // A type with no declared columns is written exactly as before: a trailing comma would be a
    // syntax error in every engine, and a claim that the edge is bare is not one this schema made.
    expect(ddl).toContain('CREATE REL TABLE `postHasCreator`(FROM `Post` TO `Person`);');
  });

  it('writes a relationship\'s columns even when the schema cannot say where the type runs', () => {
    const noEnds: GraphSchema = {
      ...GRAPH,
      relationshipTypes: ['KNOWS'],
      relationshipProperties: [{ type: 'KNOWS', name: 'since', numeric: true }],
    };
    expect(schemaDdl(noEnds, 'cypher')).toContain('CREATE REL TABLE `KNOWS`(FROM * TO *, `since` DOUBLE);');
  });

  it('leaves the columns out of the pattern form, which has nowhere to put them', () => {
    const withColumns: GraphSchema = {
      ...GRAPH,
      relationshipTypes: ['KNOWS'],
      relationshipEnds: [{ type: 'KNOWS', from: 'Person', to: 'Person' }],
      relationshipProperties: [{ type: 'KNOWS', name: 'since', numeric: true }],
    };
    const pattern = schemaDdl(withColumns, 'cypher', 'pattern');
    expect(pattern).toContain('(:`Person`)-[:`KNOWS`]->(:`Person`)');
    expect(pattern).not.toContain('since');
  });

  it('writes every pair of one type in one statement, because two statements with one name is not DDL', () => {
    const twoPairs: GraphSchema = {
      ...GRAPH,
      relationshipTypes: ['replyOf'],
      relationshipEnds: [
        { type: 'replyOf', from: 'Post', to: 'Post' },
        { type: 'replyOf', from: 'Comment', to: 'Post' },
      ],
      labels: ['Person', 'Post', 'Comment'],
    };
    const lines = schemaDdl(twoPairs, 'cypher').split('\n').filter((line) => line.includes('replyOf'));
    // One statement, both clauses, in the order the schema lists them — the same shape the loader
    // builds. Two lines with one table name is a statement no engine accepts, and the second graph
    // showed what a reader does with it: asked about a director's birthplace, the model used the
    // other pair of the same type.
    expect(lines).toEqual(['CREATE REL TABLE `replyOf`(FROM `Post` TO `Post`, FROM `Comment` TO `Post`);']);
    // A pattern is not DDL, so the pattern spelling keeps one line per pair: a single pattern can
    // only name one pair.
    const patterns = schemaDdl(twoPairs, 'cypher', 'pattern').split('\n').filter((line) => line.includes('replyOf'));
    expect(patterns).toHaveLength(2);
  });

  it('omits the individual block entirely when the ontology declares none', () => {
    // A remote endpoint cannot enumerate DBpedia's four hundred million subjects, so "no entities"
    // has to stay a legal schema. It is stated as absence rather than as an empty header, because a
    // header with nothing under it invites a model to infer that the store is empty.
    expect(schemaDdl(ONTO, 'sparql')).not.toContain('# entity');
  });

  it('spells a relationship as the pattern an answer must contain when asked to', () => {
    // The same two facts — the type and its direction — written in the form the query will use, so
    // nothing has to be re-arranged between reading the prompt and writing the answer. That
    // re-arrangement is what three of twenty Cypher questions got backwards in round 292, against
    // a DDL line that stated the direction in as many words.
    const withEnds: GraphSchema = {
      ...GRAPH,
      relationshipEnds: [{ type: 'postHasCreator', from: 'Post', to: 'Person' }],
    };
    const pattern = schemaDdl(withEnds, 'cypher', 'pattern');
    expect(pattern).toContain('(:`Post`)-[:`postHasCreator`]->(:`Person`)');
    expect(pattern).not.toContain('CREATE REL TABLE');
    // The node tables keep their columns: a pattern cannot say what a table holds.
    expect(pattern).toContain('CREATE NODE TABLE `Post`(');
    // And the two spellings are the same length in facts, so an arm comparison is about form only.
    expect(schemaDdl(withEnds, 'cypher', 'ddl')).toContain('CREATE REL TABLE `postHasCreator`(FROM `Post` TO `Person`);');
  });

  it('keeps the unknown-ends line as DDL even under the pattern form', () => {
    // A pattern needs two endpoints. `postHasCreator` here has none declared, and inventing them to
    // keep the spelling uniform is exactly the guess `FROM * TO *` exists to refuse.
    expect(schemaDdl(GRAPH, 'cypher', 'pattern')).toContain('CREATE REL TABLE `postHasCreator`(FROM * TO *)');
  });
});

describe('createGraphLlmGenerator — a provider, measured', () => {
  it('turns a reply into a plan and reports what it cost', async () => {
    const provider = createReplayProvider([
      { match: 'names of people who live in Glasgow', response: '{"query":"MATCH (p:Person) RETURN p.firstName","kind":"SERIES"}' },
    ]);
    const generator = createGraphLlmGenerator({ provider });
    const delegated = await generator.plan('cypher', 'names of people who live in Glasgow', GRAPH);
    expect(delegated.plan).toEqual({
      dialect: 'cypher',
      query: 'MATCH (p:Person) RETURN p.firstName',
      intent: 'LLM',
      expectedKind: 'SERIES',
      slots: {},
    });
    expect(delegated.usage?.promptTokens).toBeGreaterThan(0);
    expect(delegated.usage?.completionTokens).toBeGreaterThan(0);
    expect(delegated.prompt).toContain('CREATE NODE TABLE `Person`');
  });

  it('the ablation arm carries no schema at all', async () => {
    const provider = createReplayProvider([{ match: 'how many people', response: '{"query":"MATCH (p:Person) RETURN count(p)","kind":"SCALAR"}' }]);
    const generator = createGraphLlmGenerator({ provider, withSchema: false });
    const delegated = await generator.plan('cypher', 'how many people', GRAPH);
    expect(delegated.prompt).not.toContain('CREATE NODE TABLE');
    expect(delegated.prompt).toContain('how many people');
  });

  it('prunes the prompt to the individuals the question names, and keeps the predicates', async () => {
    const ontology: OntologySchema = {
      ...ONTO,
      entities: [
        { iri: 'http://ex/place_Beijing', label: 'Beijing' },
        { iri: 'http://ex/film_Parasite', label: 'Parasite' },
      ],
    };
    const provider = createReplayProvider([
      { match: 'population of Beijing', response: '{"query":"SELECT ?p WHERE { <http://ex/place_Beijing> <http://ex/population> ?p }","kind":"SCALAR"}' },
    ]);
    const generator = createGraphLlmGenerator({ provider, prune: true });
    const delegated = await generator.plan('sparql', 'What is the population of Beijing?', ontology);
    expect(delegated.prompt).toContain('# entity <http://ex/place_Beijing> "Beijing"');
    expect(delegated.prompt).not.toContain('film_Parasite');
    // The predicates stay: a question that never says "population" by its IRI still needs it.
    expect(delegated.prompt).toContain('<http://ex/population>');
  });

  it('prunes by default, because 20/20 cost 7,727 prompt tokens pruned and 26,532 unpruned', async () => {
    const ontology: OntologySchema = {
      ...ONTO,
      entities: [
        { iri: 'http://ex/place_Beijing', label: 'Beijing' },
        { iri: 'http://ex/film_Parasite', label: 'Parasite' },
      ],
    };
    const provider = createReplayProvider([
      { match: 'population of Beijing', response: '{"query":"SELECT ?p WHERE { <http://ex/place_Beijing> <http://ex/population> ?p }","kind":"SCALAR"}' },
    ]);
    const delegated = await createGraphLlmGenerator({ provider }).plan('sparql', 'What is the population of Beijing?', ontology);
    expect(delegated.prompt).toContain('place_Beijing');
    expect(delegated.prompt).not.toContain('film_Parasite');
    const kept = await createGraphLlmGenerator({ provider, prune: false }).plan('sparql', 'What is the population of Beijing?', ontology);
    expect(kept.prompt).toContain('film_Parasite');
  });

  describe('what the prompt says about direction and projection', () => {
    const asked = 'Which posts did the person write?';
    const reply = { match: 'Which posts did the person write?', response: '{"query":"MATCH (p:Person)-[:postHasCreator]->(o:Post) RETURN o.content","kind":"SERIES"}' };

    it('says neither thing unless asked, so the two arms that add them are the only difference between them', async () => {
      const delegated = await createGraphLlmGenerator({ provider: createReplayProvider([reply]) }).plan('cypher', asked, GRAPH);
      expect(delegated.prompt).not.toContain('holds the link');
      expect(delegated.prompt).not.toContain('exactly the columns the question asks for');
    });

    it('states where a link is stored, and that the arrow follows the schema rather than the sentence', async () => {
      // The three questions the Cypher arm still misses are the same mistake: `FROM Post TO Person`
      // is written as `(p:Person)-[:postHasCreator]->(o:Post)`. A line that says where the link
      // lives is the missing fact; whether a model acts on it is what the arm measures.
      const delegated = await createGraphLlmGenerator({
        provider: createReplayProvider([reply]),
        relationshipDirection: 'stored',
      }).plan('cypher', asked, GRAPH);
      expect(delegated.prompt).toContain('`FROM A TO B` means the A row holds the link');
      expect(delegated.prompt).toContain('not the word order of the question');
      // Orthogonal: naming one option does not turn the other on.
      expect(delegated.prompt).not.toContain('exactly the columns the question asks for');
    });

    it('asks for exactly the columns the question names, and no identifier it did not', async () => {
      const delegated = await createGraphLlmGenerator({
        provider: createReplayProvider([reply]),
        projection: 'asked',
      }).plan('cypher', asked, GRAPH);
      expect(delegated.prompt).toContain('exactly the columns the question asks for');
      expect(delegated.prompt).toContain('extra column');
      expect(delegated.prompt).not.toContain('holds the link');
    });

    it('states the projection rule in a dialect that has no stored side', async () => {
      const sparql = { match: 'population', response: '{"query":"SELECT ?o WHERE { ?s <http://ex/population> ?o }","kind":"SERIES"}' };
      const delegated = await createGraphLlmGenerator({
        provider: createReplayProvider([sparql]),
        projection: 'asked',
      }).plan('sparql', 'population', ONTO);
      expect(delegated.prompt).toContain('exactly the columns the question asks for');
    });

    it('states the projection rule on every SPARQL prompt, whether or not the option is set', async () => {
      // This is the fact round 343 had to establish before spending a dispatch: the sentence a
      // question-side projection rule would add is **already in the prompt**, and has been since
      // d4a2c41. The 29 answers that project a column the question never asked for were written with
      // it in front of them, so they are not a missing rule — and a plan that priced them as one
      // would have spent a dispatch to learn nothing. The pin is here rather than in a document so
      // no later round can claim the sentence's absence as a finding: deleting it fails this test.
      const sparql = { match: 'population', response: '{"query":"SELECT ?o WHERE { ?s <http://ex/population> ?o }","kind":"SERIES"}' };
      const delegated = await createGraphLlmGenerator({ provider: createReplayProvider([sparql]) })
        .plan('sparql', 'population', ONTO);
      expect(delegated.prompt).toContain('Project exactly the variables the question names, in that order, and no identifier it did not name.');

      // Cypher's default stays the ablation: there the sentence is opt-in, and an arm that turned it
      // on is the only difference between two prompts.
      const cypher = await createGraphLlmGenerator({ provider: createReplayProvider([reply]) })
        .plan('cypher', asked, GRAPH);
      expect(cypher.prompt).not.toContain('Project exactly the variables');
    });

    it('refuses a stored-direction prompt where there is no stored side, before spending a call', async () => {
      // `FROM A TO B` is a fact about a relationship table. SPARQL has triples, and a sentence
      // describing a table it does not have is exactly the class of false statement the prompt
      // has been cleaned of for three rounds. The provider is empty, so a call would come back as
      // LLM_UNAVAILABLE — INVALID_INPUT is the proof that none was made.
      const generator = createGraphLlmGenerator({
        provider: createReplayProvider([]),
        relationshipDirection: 'stored',
      });
      await expect(generator.plan('sparql', 'population', ONTO)).rejects.toMatchObject({ code: 'NL2C_E_INVALID_INPUT' });
    });
  });

  describe('arrow repair', () => {
    const graphWithEnds: GraphSchema = {
      ...GRAPH,
      relationshipEnds: [{ type: 'postHasCreator', from: 'Post', to: 'Person' }],
    };
    const reversed = '{"query":"MATCH (p:Person)-[:postHasCreator]->(o:Post) RETURN o.content","kind":"SERIES"}';

    it('executes the arrow the store has, and the plan says what will run', async () => {
      const generator = createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: reversed }]),
        repair: 'arrows',
      });
      const delegated = await generator.plan('cypher', 'Which posts did the person write?', graphWithEnds);
      // The invariant is "the query in the answer is the query that ran", so the repair is visible
      // in the plan rather than in a note beside it.
      expect(delegated.plan.query).toBe('MATCH (o:Post)-[:postHasCreator]->(p:Person) RETURN o.content');
      expect(delegated.repaired).toEqual(['postHasCreator Person→Post to Post→Person']);
    });

    it('repairs by default, because the arm that turns it off is the ablation', async () => {
      // The default moved on the reading (18.67 against 16.67) and on the mechanism: the same prompt
      // text produced the reversed arrow in every sample of every arm without the repair. An option
      // that is on by default still has an off switch, and the off switch is the arm.
      const on = await createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: reversed }]),
      }).plan('cypher', 'Which posts did the person write?', graphWithEnds);
      expect(on.plan.query).toBe('MATCH (o:Post)-[:postHasCreator]->(p:Person) RETURN o.content');
      const off = await createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: reversed }]),
        repair: 'none',
      }).plan('cypher', 'Which posts did the person write?', graphWithEnds);
      expect(off.plan.query).toContain('(p:Person)-[:postHasCreator]->(o:Post)');
      expect(off.repaired).toBeUndefined();
    });

    it('is a no-op on a dialect with no arrows, rather than a refusal', async () => {
      // The option asks about a shape a triple store does not have; there is nothing false in the
      // prompt and no wrong answer to prevent, so there is nothing to refuse either.
      const generator = createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'population', response: '{"query":"SELECT ?o WHERE { ?s <http://ex/population> ?o }","kind":"SERIES"}' }]),
        repair: 'arrows',
      });
      const delegated = await generator.plan('sparql', 'population', ONTO);
      expect(delegated.plan.query).toContain('<http://ex/population>');
      expect(delegated.repaired).toBeUndefined();
    });
  });

  describe('column trimming', () => {
    const graphWithIdentifier: GraphSchema = {
      ...GRAPH,
      relationshipEnds: [{ type: 'postHasCreator', from: 'Post', to: 'Person' }],
      identifierProperties: ['ID'],
    };
    const withIdentifier =
      '{"query":"MATCH (p:Person)-[:postHasCreator]->(o:Post) WHERE p.firstName = \'Lei\' RETURN o.ID, o.firstName","kind":"SERIES"}';

    it('drops an identifier column the question did not ask for, and says which', async () => {
      const generator = createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: withIdentifier }]),
        trimIdentifiers: true,
      });
      const delegated = await generator.plan('cypher', 'Which posts did Lei write?', graphWithIdentifier);
      // The write order in the reply is Person→Post, and the schema says Post→Person, so the repair
      // flips it; the trim then removes the identifier from the projection of the flipped query.
      expect(delegated.plan.query).toBe(
        "MATCH (o:Post)-[:postHasCreator]->(p:Person) WHERE p.firstName = 'Lei' RETURN o.firstName",
      );
      expect(delegated.trimmed).toEqual(['ID']);
    });

    it('trims by default, because the arm that turns it off is the ablation', async () => {
      // The default moved on the reading (20/20 against 19/20, three samples each) and on the
      // mechanism: the two queries differ by one projected column, so the pass is that column.
      const on = await createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: withIdentifier }]),
      }).plan('cypher', 'Which posts did Lei write?', graphWithIdentifier);
      expect(on.plan.query).not.toContain('o.ID');
      expect(on.trimmed).toEqual(['ID']);
      const off = await createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: withIdentifier }]),
        trimIdentifiers: false,
      }).plan('cypher', 'Which posts did Lei write?', graphWithIdentifier);
      expect(off.plan.query).toContain('o.ID');
      expect(off.trimmed).toBeUndefined();
    });

    it('keeps the identifier when the question asks for it', async () => {
      const delegated = await createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which post IDs', response: withIdentifier }]),
      }).plan('cypher', 'Which post IDs did Lei write?', graphWithIdentifier);
      expect(delegated.plan.query).toContain('o.ID');
      expect(delegated.trimmed).toBeUndefined();
    });

    it('applies both rewrites to one plan, and reports each', async () => {
      // The two rewrites answer two different questions about one query — what the arrow means and
      // what the projection is — and a plan can be wrong about both at once.
      const both =
        '{"query":"MATCH (p:Person)-[:postHasCreator]->(o:Post) RETURN o.ID, o.firstName","kind":"SERIES"}';
      const delegated = await createGraphLlmGenerator({
        provider: createReplayProvider([{ match: 'Which posts', response: both }]),
        trimIdentifiers: true,
      }).plan('cypher', 'Which posts did Lei write?', graphWithIdentifier);
      expect(delegated.plan.query).toBe('MATCH (o:Post)-[:postHasCreator]->(p:Person) RETURN o.firstName');
      expect(delegated.repaired).toEqual(['postHasCreator Person→Post to Post→Person']);
      expect(delegated.trimmed).toEqual(['ID']);
    });

    it('is a no-op on a dialect whose projections are variables', async () => {
      const delegated = await createGraphLlmGenerator({
        provider: createReplayProvider([
          { match: 'population', response: '{"query":"SELECT ?o WHERE { ?s <http://ex/population> ?o }","kind":"SERIES"}' },
        ]),
        trimIdentifiers: true,
      }).plan('sparql', 'population', ONTO);
      expect(delegated.plan.query).toContain('<http://ex/population>');
      expect(delegated.trimmed).toBeUndefined();
    });
  });

  it('reports an unreachable provider as unavailable, not as a bad query', async () => {
    const provider = createReplayProvider([]);
    const generator = createGraphLlmGenerator({ provider });
    await expect(generator.plan('cypher', 'anything', GRAPH)).rejects.toMatchObject({ code: 'NL2C_E_LLM_UNAVAILABLE' });
  });

  it('refuses an empty question before spending a call', async () => {
    const provider = createReplayProvider([]);
    const generator = createGraphLlmGenerator({ provider });
    await expect(generator.plan('cypher', '  ', GRAPH)).rejects.toMatchObject({ code: 'NL2C_E_INVALID_INPUT' });
  });

  it('builds a SPARQL plan for a SPARQL dialect', async () => {
    const provider = createReplayProvider([
      { match: 'population', response: '{"query":"SELECT ?o WHERE { ?s <http://ex/population> ?o }","kind":"SERIES"}' },
    ]);
    const generator = createGraphLlmGenerator({ provider });
    const delegated = await generator.plan('sparql', 'population', ONTO);
    expect(delegated.plan.dialect).toBe('sparql');
    expect(delegated.plan.query).toContain('<http://ex/population>');
  });
});

describe('value linking — the third rewrite, and the switch that turns it on', () => {
  const CINEMA: GraphSchema = {
    name: 'cinema',
    labels: ['Film', 'Director', 'Country', 'Actor'],
    relationshipTypes: ['bornIn', 'filmedIn'],
    properties: [
      { name: 'code', numeric: true },
      { name: 'fullName', numeric: false, labels: ['Director'] },
      { name: 'stageName', numeric: false, labels: ['Actor'] },
      { name: 'title', numeric: false, labels: ['Film'] },
      { name: 'name', numeric: false, labels: ['Country'] },
    ],
    relationshipEnds: [
      { type: 'bornIn', from: 'Actor', to: 'Country' },
      { type: 'bornIn', from: 'Director', to: 'Country' },
      { type: 'filmedIn', from: 'Film', to: 'Country' },
    ],
  };
  const WRONG = '{"query":"MATCH (a:Actor)-[:bornIn]->(c:Country), (f:Film)-[:filmedIn]->(c) WHERE a.stageName = \'Mira Kestrel\' RETURN f.title","kind":"TABLE"}';
  const QUESTION = 'Which films were filmed in the country where Mira Kestrel was born?';
  const OWNERS: ValueOwners = {
    at: new Map([['Mira Kestrel', [{ label: 'Director', property: 'fullName' }]]]),
    spelled: new Map([['mira kestrel', ['Mira Kestrel']]]),
    capped: new Set(),
  };

  it('moves the constant to the label the index holds it in, and says which', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Mira Kestrel', response: WRONG }]),
      valueOwners: OWNERS,
    });
    const delegated = await generator.plan('cypher', QUESTION, CINEMA);
    expect(delegated.plan.query).toBe(
      "MATCH (a:Director)-[:bornIn]->(c:Country), (f:Film)-[:filmedIn]->(c) WHERE a.fullName = 'Mira Kestrel' RETURN f.title",
    );
    expect(delegated.linked).toEqual(['Mira Kestrel Actor.stageName to Director.fullName']);
  });

  it('respells a constant the store holds under another case, and says which', async () => {
    // The `nba` shape, through the whole generator: the store holds `'mira kestrel'` and the model
    // writes `'Mira Kestrel'`. The rewrite is the same scan's other half, so the arm that reads the
    // index gets both — and the evidence keeps them apart, because moving a value and respelling one
    // are different claims about the store.
    const spelled: ValueOwners = {
      at: new Map([['mira kestrel', [{ label: 'Actor', property: 'stageName' }]]]),
      spelled: new Map([['mira kestrel', ['mira kestrel']]]),
      capped: new Set(),
    };
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Mira Kestrel', response: WRONG }]),
      valueOwners: spelled,
    });
    const delegated = await generator.plan('cypher', QUESTION, CINEMA);
    expect(delegated.plan.query).toContain("a.stageName = 'mira kestrel'");
    expect(delegated.recased).toEqual(["'Mira Kestrel' to 'mira kestrel' in Actor.stageName"]);
    expect(delegated.linked).toBeUndefined();
  });

  it('fits a literal to the value its column holds one word away, when the arm asks for it', async () => {
    // The released corpus's shape, through the whole generator: the store holds `'Iceland'`, the
    // model writes the question's words `'Iceland Country'`, and the column is `Country.name` —
    // which is where the extra word comes from. The switch is the arm's, because this is the only
    // rewrite that can change which entity a question names.
    const ice: ValueOwners = {
      at: new Map([['Iceland', [{ label: 'Country', property: 'name' }]]]),
      spelled: new Map([['iceland', ['Iceland']]]),
      capped: new Set(),
    };
    const fitted = '{"query":"MATCH (f:Film)-[:filmedIn]->(c:Country) WHERE c.name = \'Iceland Country\' RETURN f.title","kind":"TABLE"}';
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'the country Iceland', response: fitted }]),
      valueOwners: ice,
      resolveValues: true,
    });
    const delegated = await generator.plan('cypher', 'Which films were filmed in the country Iceland?', CINEMA);
    expect(delegated.plan.query).toContain("c.name = 'Iceland'");
    expect(delegated.resolved).toEqual(["'Iceland Country' to 'Iceland' in Country.name"]);
    // A fit is not a move and not a respelling, and the evidence says which one happened.
    expect(delegated.linked).toBeUndefined();
    expect(delegated.recased).toBeUndefined();
  });

  it('leaves the same statement alone on the arm that did not ask, because off is the promoted reading', async () => {
    const ice: ValueOwners = {
      at: new Map([['Iceland', [{ label: 'Country', property: 'name' }]]]),
      spelled: new Map([['iceland', ['Iceland']]]),
      capped: new Set(),
    };
    const fitted = '{"query":"MATCH (f:Film)-[:filmedIn]->(c:Country) WHERE c.name = \'Iceland Country\' RETURN f.title","kind":"TABLE"}';
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'the country Iceland', response: fitted }]),
      valueOwners: ice,
    });
    const delegated = await generator.plan('cypher', 'Which films were filmed in the country Iceland?', CINEMA);
    expect(delegated.plan.query).toContain("c.name = 'Iceland Country'");
    expect(delegated.resolved).toBeUndefined();
  });

  it('reads the index once however many questions are planned, when it is given a reader', async () => {
    // The form a deployment wants: reading every text column is a scan whose cost depends on the
    // store, so the caller says how and the generator decides when. One scan, then memory — a
    // generator that called the reader per question would make a thousand questions a thousand
    // scans of the same table.
    let reads = 0;
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([
        { match: 'Mira Kestrel', response: WRONG },
        { match: 'Mira Kestrel', response: WRONG },
      ]),
      valueOwners: async () => {
        reads += 1;
        return OWNERS;
      },
    });
    await generator.plan('cypher', QUESTION, CINEMA);
    await generator.plan('cypher', QUESTION, CINEMA);
    expect(reads).toBe(1);
  });

  it('leaves the statement alone when no index is offered', async () => {
    // The switch is presence. Without one the arm is `llm-trim`, which is the reading the paired
    // arms are compared against — a product default cannot silently become an ablation's opposite.
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Mira Kestrel', response: WRONG }]),
    });
    const delegated = await generator.plan('cypher', QUESTION, CINEMA);
    expect(delegated.plan.query).toContain('(a:Actor)');
    expect(delegated.linked).toBeUndefined();
  });

  it('regroups a projection by the node when the arm asks for it, and says which keys', async () => {
    // The wiring, not the rule: `graph-group.test.ts` owns what the rewrite does to a string. What
    // this pins down is that the switch reaches it at all — an arm that passed the flag to nothing
    // would be `llm-link` under a second name, which is the failure every arm table in this package
    // exists to prevent.
    const GROUPED = '{"query":"MATCH (f:Film)-[:filmedIn]->(c:Country) RETURN c.name, count(f) AS n","kind":"TABLE"}';
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Mira Kestrel', response: GROUPED }]),
      groupByNode: true,
    });
    const delegated = await generator.plan('cypher', QUESTION, CINEMA);
    expect(delegated.plan.query).toBe(
      'MATCH (f:Film)-[:filmedIn]->(c:Country) WITH c, count(f) AS n RETURN c.name, n',
    );
    expect(delegated.regrouped).toEqual(['c']);
  });

  it('leaves the grouping key alone when the arm does not ask, because that is the reading', async () => {
    // `llm-link` is the arm `llm-node` is paired against, so the flag is off unless it is named —
    // a default would make the pair one measurement under two names.
    const GROUPED = '{"query":"MATCH (f:Film)-[:filmedIn]->(c:Country) RETURN c.name, count(f) AS n","kind":"TABLE"}';
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Mira Kestrel', response: GROUPED }]),
    });
    const delegated = await generator.plan('cypher', QUESTION, CINEMA);
    expect(delegated.plan.query).toBe('MATCH (f:Film)-[:filmedIn]->(c:Country) RETURN c.name, count(f) AS n');
    expect(delegated.regrouped).toBeUndefined();
  });

  it('propagates a reader that cannot read, rather than answering as if the store said nothing', async () => {
    // A failed scan and an empty index would look the same downstream — both produce a statement
    // with no rewrite — and only one of them is a fact about the data. The error travels.
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Mira Kestrel', response: WRONG }]),
      valueOwners: async () => {
        throw new Error('the store is unreachable');
      },
    });
    await expect(generator.plan('cypher', QUESTION, CINEMA)).rejects.toThrow(/unreachable/);
  });
});

/**
 * The list arm, through the whole generator.
 *
 * Two switches, and both are off unless named: `listColumns` rewrites the statement after the call
 * and `listTypes` changes the DDL before it. They are separate measurements because they are
 * separate claims — one says a text edit is right, the other says the prompt was saying something
 * false — and an arm that turned both on at once could not tell which of the two bought a question.
 */
describe('createGraphLlmGenerator — a list column is read as one', () => {
  const NBA: GraphSchema = {
    name: 'nba',
    labels: ['Player', 'Team'],
    relationshipTypes: ['playsFor'],
    properties: [
      { name: 'name', numeric: false },
      { name: 'owners', numeric: false, labels: ['Team'], list: 'string' },
      { name: 'schools_attended', numeric: false, labels: ['Player'], list: 'string' },
      { name: 'inception_year', numeric: true, labels: ['Team'] },
    ],
    relationshipEnds: [{ type: 'playsFor', from: 'Player', to: 'Team' }],
  };
  const QUESTION = 'Which owners do the teams of the Southeast Division have?';
  // One statement that needs both rules: a string test on a list in the filter, and a projection of
  // the same list. It is the shape of `54f574bd` with `eec765d7`'s predicate attached to it.
  const BOTH =
    '{"query":"MATCH (t:Team)-[:partOfDivision]->(d:Division) WHERE d.name = \'Southeast\' AND t.owners CONTAINS \'Joe Lacob\' RETURN DISTINCT t.owners AS owners","kind":"TABLE"}';

  it('rewrites both list shapes when the arm asks, and names both mechanisms', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Southeast', response: BOTH }]),
      listColumns: true,
    });
    const delegated = await generator.plan('cypher', QUESTION, NBA);
    expect(delegated.plan.query).toBe(
      'MATCH (t:Team)-[:partOfDivision]->(d:Division) WHERE d.name = \'Southeast\' AND \'Joe Lacob\' IN t.owners ' +
        'WITH DISTINCT t UNWIND t.owners AS _u RETURN DISTINCT _u AS owners',
    );
    expect(delegated.members).toEqual(['t.owners']);
    expect(delegated.unwound).toEqual(['t.owners']);
    expect(delegated.rewrites).toEqual(['list-member', 'list-unwind']);
  });

  it('leaves the statement alone when the arm does not ask, because that is the reading', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Southeast', response: BOTH }]),
    });
    const delegated = await generator.plan('cypher', QUESTION, NBA);
    expect(delegated.plan.query).toBe(
      'MATCH (t:Team)-[:partOfDivision]->(d:Division) WHERE d.name = \'Southeast\' AND t.owners CONTAINS \'Joe Lacob\' RETURN DISTINCT t.owners AS owners',
    );
    expect(delegated.members).toBeUndefined();
    expect(delegated.unwound).toBeUndefined();
    expect(delegated.rewrites).toBeUndefined();
  });

  it('names every mechanism that ran, in the order they ran', async () => {
    // Three rewrites on one statement: the trim drops an identifier column the question did not ask
    // for, the list test is respelled, and the list projection is flattened. The order is the order
    // of the chain, which is what a reader of an artifact needs to reproduce it.
    const SPECIFIC =
      '{"query":"MATCH (t:Team)-[:partOfDivision]->(d:Division) WHERE t.owners CONTAINS \'Joe Lacob\' RETURN t.name, t.inception_year AS id, DISTINCT t.owners","kind":"TABLE"}';
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Southeast', response: SPECIFIC }]),
      listColumns: true,
    });
    const delegated = await generator.plan('cypher', QUESTION, NBA);
    // The projection has two items, so the flatten refuses — and the test is about the array, not
    // about the flatten: what it pins is that a rewrite that declined is not named.
    expect(delegated.rewrites).toEqual(['list-member']);
    expect(delegated.unwound).toBeUndefined();
  });

  it('spells a list column as a list in the DDL, and only when the arm asks', async () => {
    const asked = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Southeast', response: BOTH }]),
      listTypes: true,
    });
    const typed = await asked.plan('cypher', QUESTION, NBA);
    expect(typed.prompt).toContain('`owners` STRING[]');
    expect(typed.prompt).toContain('`inception_year` DOUBLE');
    const unasked = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'Southeast', response: BOTH }]),
    });
    const flat = await unasked.plan('cypher', QUESTION, NBA);
    expect(flat.prompt).toContain('`owners` STRING, `inception_year` DOUBLE');
    // Same bytes everywhere else: the arm is one type spelling on the two list columns, not a
    // rewritten prompt. Two characters each — `[]` — and nothing else.
    expect(flat.prompt.length - typed.prompt.length).toBe(-4);
  });
});

/**
 * Retrieved worked examples, as an injected input rather than a mechanism.
 *
 * The retriever is not in this package on purpose: choosing which examples to show is a decision
 * about a corpus, and the product has no corpus. What the product owns is the sentence that says
 * what the block is, and the rule that the block appears only when there is something in it —
 * because an empty `Examples:` heading is a promise the prompt does not keep.
 */
describe('createGraphLlmGenerator — worked examples, when the caller has them', () => {
  const asked = 'names of people who live in Glasgow';
  const reply = '{"query":"MATCH (p:Person) RETURN p.firstName","kind":"SERIES"}';

  it('renders the examples as question/query pairs before the question', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: asked, response: reply }]),
      exemplars: () => [
        { question: 'names of people in Paris', query: 'MATCH (p:Person)-[:livesIn]->(c:City) WHERE c.name = \'Paris\' RETURN p.firstName' },
      ],
    });
    const delegated = await generator.plan('cypher', asked, GRAPH);
    expect(delegated.prompt).toContain('Examples (same schema');
    expect(delegated.prompt).toContain("Question: names of people in Paris");
    expect(delegated.prompt).toContain("WHERE c.name = 'Paris'");
    // Before the question, because a reader that met the question first would read the examples as
    // a correction of what it just answered.
    expect(delegated.prompt.indexOf('Examples (same schema')).toBeLessThan(delegated.prompt.indexOf(`Question: ${asked}`));
  });

  it('drops the same-schema claim when the caller says the examples came from elsewhere', async () => {
    const note = 'The examples below come from other graphs: their labels are renamed N1, N2, ...';
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: asked, response: reply }]),
      exemplarNote: note,
      exemplars: () => [{ question: 'names of people in Paris', query: 'MATCH (p:N1)-[:R1]->(c:N2) RETURN p' }],
    });
    const delegated = await generator.plan('cypher', asked, GRAPH);
    // The heading is a claim, and the claim is now false: the note replaces it rather than sitting
    // beside it, or the prompt would assert two contradictory things about the same block.
    expect(delegated.prompt).not.toContain('same schema');
    expect(delegated.prompt).toContain(`Examples:\n${note}`);
    expect(delegated.prompt.indexOf(note)).toBeLessThan(delegated.prompt.indexOf('Question: names of people in Paris'));
  });

  it('adds nothing at all when the caller has none, so an empty retrieval is not a prompt change', async () => {
    const plain = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: asked, response: reply }]),
    }).plan('cypher', asked, GRAPH);
    const empty = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: asked, response: reply }]),
      exemplars: () => [],
    }).plan('cypher', asked, GRAPH);
    expect(empty.prompt).toBe(plain.prompt);
    expect(plain.prompt).not.toContain('Examples');
  });

  it('asks the caller with the question it is about to send', async () => {
    const seen: string[] = [];
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: asked, response: reply }]),
      exemplars: (question) => {
        seen.push(question);
        return [];
      },
    });
    await generator.plan('cypher', asked, GRAPH);
    expect(seen).toEqual([asked]);
  });

  it('refuses an example with no query, because a blank line teaches a blank', async () => {
    const generator = createGraphLlmGenerator({
      provider: createReplayProvider([{ match: asked, response: reply }]),
      exemplars: () => [{ question: 'names of people in Paris', query: '   ' }],
    });
    await expect(generator.plan('cypher', asked, GRAPH)).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT',
    );
  });
});

describe('createGraphLlmGenerator — the grouping clause a SPARQL reply is missing', () => {
  /** A reply of the shape 135 of the benchmark's wrong answers had: aggregation, no clause. */
  const UNGROUPED = '{"query":"SELECT ?country (COUNT(?singer) AS ?n) WHERE { ?singer <http://ex/country> ?country }","kind":"TABLE"}';

  it('adds the clause a SPARQL reply needs to be a query, and says which variables it grouped by', async () => {
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many singers each country has', response: UNGROUPED }]),
    }).plan('sparql', 'how many singers each country has', ONTO);
    expect(delegated.plan.query).toBe(
      'SELECT ?country (COUNT(?singer) AS ?n) WHERE { ?singer <http://ex/country> ?country } GROUP BY ?country',
    );
    expect(delegated.grouped).toEqual(['country']);
    expect(delegated.rewrites).toEqual(['group']);
    // The reply is what the model wrote, unchanged: the empty-result turn shows it back, and a turn
    // that showed the edited statement would be answering a conversation that did not happen.
    expect(delegated.reply).toContain(JSON.parse(UNGROUPED).query);
    expect(delegated.reply).not.toContain('GROUP BY');
  });

  it('leaves a reply that already groups alone, and reports no rewrite', async () => {
    const grouped = '{"query":"SELECT ?country (COUNT(?singer) AS ?n) WHERE { ?singer <http://ex/country> ?country } GROUP BY ?country","kind":"TABLE"}';
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many singers each country has', response: grouped }]),
    }).plan('sparql', 'how many singers each country has', ONTO);
    expect(delegated.plan.query).toBe(JSON.parse(grouped).query);
    expect(delegated.grouped).toBeUndefined();
    expect(delegated.rewrites).toBeUndefined();
  });

  it('does not apply a SPARQL rule to a Cypher reply, where grouping is the projection itself', async () => {
    // The same words in the other dialect are a complete statement: Cypher groups by whatever the
    // projection computes outside its aggregates. A rewrite that fired here would add a clause the
    // language does not have.
    const reply = '{"query":"MATCH (p:Person) RETURN p.firstName, count(*)","kind":"TABLE"}';
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many people share each name', response: reply }]),
    }).plan('cypher', 'how many people share each name', GRAPH);
    expect(delegated.plan.query).toBe(JSON.parse(reply).query);
    expect(delegated.grouped).toBeUndefined();
  });

  it('keeps a solution modifier after the clause it added', async () => {
    const reply = '{"query":"SELECT ?c (COUNT(?s) AS ?n) WHERE { ?s <http://ex/country> ?c } ORDER BY DESC(?n) LIMIT 3","kind":"TABLE"}';
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'the three countries with the most singers', response: reply }]),
    }).plan('sparql', 'the three countries with the most singers', ONTO);
    expect(delegated.plan.query).toBe(
      'SELECT ?c (COUNT(?s) AS ?n) WHERE { ?s <http://ex/country> ?c } GROUP BY ?c ORDER BY DESC(?n) LIMIT 3',
    );
  });
});

describe('the spellings a predicate holds — the fact a filter needs', () => {
  const VALUED: OntologySchema = {
    name: 'valunet',
    classes: ['http://valuenet/ontop/singer'],
    predicates: [
      {
        name: 'http://valuenet/ontop/singer#country',
        numeric: false,
        from: ['http://valuenet/ontop/singer'],
        values: ['SUI', 'CHE', 'FRA'],
      },
      { name: 'http://valuenet/ontop/singer#age', numeric: true },
    ],
  };

  it('writes the values on the predicate line, and nothing on a line that has none', () => {
    const ddl = schemaDdl(VALUED, 'sparql');
    expect(ddl).toContain('# predicate <http://valuenet/ontop/singer#country> from http://valuenet/ontop/singer values "SUI"|"CHE"|"FRA"');
    expect(ddl).toContain('# predicate <http://valuenet/ontop/singer#age> (numeric)\n');
  });

  it('caps the list and says how many it left out, so the block is still a true statement', () => {
    // Six are shown and the rest are counted: a prompt that printed the first six and said nothing
    // would be a list that reads as complete when it is not.
    const many = { ...VALUED, predicates: [{ name: 'http://ex/p', numeric: false, values: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }] };
    const ddl = schemaDdl(many, 'sparql');
    expect(ddl).toContain('values "a"|"b"|"c"|"d"|"e"|"f" (+2 more)');
    expect(ddl).not.toContain('"g"');
  });

  it('quotes through JSON, so a value holding a quote does not break the line it is on', () => {
    const quoted = { ...VALUED, predicates: [{ name: 'http://ex/p', numeric: false, values: ['say "hi"', 'back\\slash'] }] };
    expect(schemaDdl(quoted, 'sparql')).toContain('values "say \\"hi\\""|"back\\\\slash"');
  });

  it('clips a long value, because one paragraph of free text is not a spelling', () => {
    const long = { ...VALUED, predicates: [{ name: 'http://ex/p', numeric: false, values: ['x'.repeat(60)] }] };
    const line = schemaDdl(long, 'sparql').split('\n').find((entry) => entry.startsWith('# predicate <http://ex/p>'))!;
    expect(line).toContain('…');
    expect(line.length).toBeLessThan(80);
  });

  it('leaves the prompt byte-identical when nothing was profiled', () => {
    // The condition is what makes this a capability rather than a tax on every SPARQL deployment: an
    // ontology without values sends exactly the prompt it sent before the field existed.
    const before = schemaDdl(ONTO, 'sparql');
    expect(before).not.toContain('values');
    expect(schemaDdl({ ...ONTO, predicates: ONTO.predicates.map((p) => ({ ...p, values: [] })) }, 'sparql')).toBe(before);
  });

  it('tells the model what the list means, and only when there is a list', async () => {
    const valued = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many singers from Switzerland', response: '{"query":"SELECT (COUNT(*) AS ?n) WHERE { ?s <http://valuenet/ontop/singer#country> \\"SUI\\" }","kind":"SCALAR"}' }]),
    }).plan('sparql', 'how many singers from Switzerland', VALUED);
    expect(valued.prompt).toContain('filter with one of them, copied exactly');
    // And not for an ontology that was never profiled: a rule about a line that is not there is a
    // sentence about nothing.
    const plain = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many countries', response: '{"query":"SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/population> ?n }","kind":"SCALAR"}' }]),
    }).plan('sparql', 'how many countries', ONTO);
    expect(plain.prompt).not.toContain('filter with one of them');
  });
});

describe('the escape rule — a `#` in an abbreviated predicate is a comment', () => {
  it('tells the model how to abbreviate a predicate whose IRI holds a `#`', async () => {
    // Measured: 118 of the 144 statements this board failed to run wrote `:has_pet#ref-petid` after a
    // prefix declaration, and the `#` started a comment. The rule is the only thing that prevents it,
    // and it is about SPARQL rather than about this vocabulary.
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many singers', response: '{"query":"SELECT (COUNT(*) AS ?n) WHERE { ?s <http://valuenet/ontop/singer#age> ?a }","kind":"SCALAR"}' }]),
    }).plan('sparql', 'how many singers', { name: 'v', classes: [], predicates: [{ name: 'http://valuenet/ontop/singer#age', numeric: true }] });
    expect(delegated.prompt).toContain('a `#` in the local part is written `\\#`');
    expect(delegated.prompt).toContain('an unescaped `#` starts a comment');
  });

  it('leaves the prompt alone for a vocabulary written under a slash', async () => {
    // `http://ex/population` cannot be abbreviated into a comment, so the sentence is not true of
    // anything here and the prompt does not carry it.
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many', response: '{"query":"SELECT (COUNT(*) AS ?n) WHERE { ?s <http://ex/population> ?n }","kind":"SCALAR"}' }]),
    }).plan('sparql', 'how many', ONTO);
    expect(delegated.prompt).not.toContain('starts a comment');
  });

  it('is not carried into the Cypher prompt, where a `#` is an ordinary character', async () => {
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many people', response: '{"query":"MATCH (p:Person) RETURN count(*)","kind":"SCALAR"}' }]),
    }).plan('cypher', 'how many people', GRAPH);
    expect(delegated.prompt).not.toContain('starts a comment');
  });
});

describe('the rules the board paid for, and where each one applies', () => {
  /** A vocabulary written under `/`, so every `#`-conditional sentence is absent by construction. */
  const PLAIN = { name: 'plain', classes: ['http://ex/Thing'], predicates: [{ name: 'http://ex/kind', numeric: false }] };
  /** The archive's shape: a `#` vocabulary with one profiled value list. */
  const HASHED = {
    name: 'hashed',
    classes: ['http://valuenet/ontop/singer'],
    predicates: [
      { name: 'http://valuenet/ontop/singer#name', numeric: false, values: ['"Alice"', '"Bob"'] },
      { name: 'http://valuenet/ontop/singer#chartposition', numeric: true },
    ],
  };
  const answer = '{"query":"SELECT ?x WHERE { ?x <http://ex/kind> ?y }","kind":"TABLE"}';
  const promptOf = async (dialect: 'sparql' | 'cypher', schema: unknown, question: string): Promise<string> => {
    const delegated = await createGraphLlmGenerator({ provider: createReplayProvider([{ match: question, response: answer }]) })
      .plan(dialect, question, schema as never);
    return delegated.prompt;
  };

  it('names a class as its own IRI, because a predicate prefix is not a class namespace', async () => {
    // 126 answers parsed and matched nothing; the ones that were read wrote `?s a ont:student` where
    // the class is `<http://valuenet/ontop/student>`. The schema carries both IRIs; what it lacked was
    // the sentence that says they are different.
    const prompt = await promptOf('sparql', HASHED, 'who sings');
    expect(prompt).toContain('written in angle brackets rather than abbreviated');
    expect(prompt).toContain('and names no class');
    // A vocabulary under `/` cannot make this mistake, so the sentence is not in its prompt.
    expect(await promptOf('sparql', PLAIN, 'who sings')).not.toContain('rather than abbreviated');
  });

  it('answers a superlative with an ordering and one row, not with a nested extreme', async () => {
    const prompt = await promptOf('sparql', PLAIN, 'who is the youngest');
    expect(prompt).toContain('ORDER BY … LIMIT 1');
    expect(prompt).toContain('does not join to the outer variables it does not project');
    expect(await promptOf('cypher', GRAPH, 'who is the youngest')).not.toContain('ORDER BY … LIMIT 1');
  });

  it('writes a literal in the form the store writes it, and only when the schema shows one', async () => {
    // `FILTER(?year IN (2014, 2015))` against a text column is a SPARQL error, not a false filter, so
    // the count comes back zero and the answer is scored as a different answer.
    const prompt = await promptOf('sparql', HASHED, 'concerts in 2014');
    expect(prompt).toContain('Write a literal as the store spells it');
    expect(prompt).toContain('is an error here, not a false filter');
    // `PLAIN` holds no values, so there is no form to point at and the sentence would be about nothing.
    expect(await promptOf('sparql', PLAIN, 'concerts in 2014')).not.toContain('the way the store spells it');
  });

  it('asks for the thing and its count when the question asks which thing has most', async () => {
    const prompt = await promptOf('sparql', PLAIN, 'which country has the most makers');
    expect(prompt).toContain('project the thing and the count');
    expect(await promptOf('cypher', GRAPH, 'which country has the most makers')).not.toContain('project the thing and the count');
  });

  it('projects what the question names, in the order it names it, and no identifier it did not', async () => {
    // This board compares columns positionally, so an extra leading `?stuid` misaligns every row.
    const prompt = await promptOf('sparql', PLAIN, 'what major is each student');
    expect(prompt).toContain('in that order, and no identifier it did not name');
    // Cypher keeps its own sentence, which is behind `projection: 'asked'` and measured separately.
    expect(await promptOf('cypher', GRAPH, 'what major is each student')).not.toContain('and no identifier it did not name');
  });

  it('leaves the Cypher prompt byte-identical, so a SPARQL rule cannot move a Cypher reading', async () => {
    const plain = await promptOf('cypher', GRAPH, 'how many people');
    for (const sentence of [
      'its own `# class` line', 'ORDER BY … LIMIT 1', 'as the store spells it',
      'project the thing and the count', 'and no identifier it did not name',
    ]) {
      expect(plain).not.toContain(sentence);
    }
  });

  it('repeats the escape rule in the turn a statement that did not run earns', () => {
    // The rule is in the first-turn prompt and 52 answers still wrote a bare `#`: this is the turn
    // where the engine has already said the query did not run, so the rule is repeated there.
    const sparql = failedTurnMessages('error at 2:399: expected one of', 'q', 'sparql');
    expect(sparql[1]?.content).toContain('a `#` inside the');
    expect(sparql[1]?.content).toContain('the rest of the line becomes a comment');
    expect(failedTurnMessages('nope', 'q', 'cypher')[1]?.content).not.toContain('becomes a comment');
  });
});

describe('failedTurnMessages — the turn a statement that did not run earns', () => {
  it('puts the statement in the assistant turn and the engine sentence after it', () => {
    const messages = failedTurnMessages('error at 5:2: expected GROUP BY', 'SELECT ?c (COUNT(?s) AS ?n) WHERE { }', 'sparql');
    expect(messages[0]).toEqual({ role: 'assistant', content: 'SELECT ?c (COUNT(?s) AS ?n) WHERE { }' });
    expect(messages[1]?.content).toContain('That query did not run: error at 5:2: expected GROUP BY');
    expect(messages[1]?.content).toContain('every plain projected variable in GROUP BY');
  });

  it('cuts the sentence at 300 characters, because the position is the value', () => {
    const messages = failedTurnMessages(`${'y'.repeat(400)}TAIL`, 'q', 'sparql');
    expect(messages[1]?.content).not.toContain('TAIL');
  });

  it('is what the generator sends when a follow-up carries a failure', async () => {
    // The contract, exercised through the generator rather than the function: a caller with an engine
    // sentence gets the failure turn, a caller with an empty result gets the empty one.
    let sent: readonly { readonly role: string; readonly content: string }[] = [];
    const provider = {
      id: 'spy',
      model: 'm',
      complete: async (request: { messages: readonly { readonly role: string; readonly content: string }[] }) => {
        sent = request.messages;
        return { text: '{"query":"SELECT * WHERE { ?s ?p ?o }","kind":"TABLE"}', model: 'm' };
      },
    };
    await createGraphLlmGenerator({ provider }).plan('sparql', 'everything', ONTO, {
      previous: 'SELECT ?x WHERE { }',
      statement: 'SELECT ?x WHERE { }',
      mode: 'diagnosed',
      failure: 'expected a group pattern',
    });
    expect(sent).toHaveLength(3);
    expect(sent[2]?.content).toContain('That query did not run: expected a group pattern');
  });
});
