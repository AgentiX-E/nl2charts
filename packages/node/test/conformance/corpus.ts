/**
 * The conformance corpus: the statement forms this product claims to execute, and what it
 * promises for each one.
 *
 * The supported subset was, until now, a sentence in a document. A sentence cannot fail: the
 * engines were exercised by eight golden cases that all went through the generator, so the
 * question "does a declared-prefix query run end to end?" had no answer, and the answer turned
 * out to be no — the guard refused every `PREFIX` until round 286, and `CONSTRUCT` threw a raw
 * `TypeError` until round 287.
 *
 * So each row below is a *claim with a verdict*, drawn from the language definition rather than
 * from the implementation: a form is either answered (with the row count this fixture produces),
 * refused by the guard (with the reason), refused by the engine (with the error code), or
 * unsupported by this adapter (with the reason). A form that runs but answers what the language
 * does not say is not in this table — the three silent differences this engine has are pinned in
 * `graph-conformance.test.ts`, where the observed value is spelled out.
 *
 * Sources name the section a form comes from, not a version of this repository, so the table can
 * be checked against the specification by someone who has never seen the code.
 */

export type ConformanceDialect = 'sparql' | 'cypher';

/** What the pipeline promises for one statement. */
export type ConformanceVerdict = 'answers' | 'refused' | 'error' | 'unsupported';

export interface ConformanceCase {
  /** Stable name; a failure reads `sparql/optional` rather than a line number. */
  readonly id: string;
  readonly dialect: ConformanceDialect;
  readonly statement: string;
  readonly verdict: ConformanceVerdict;
  /** Rows a correct execution returns on {@link CONFORMANCE_FIXTURE}. `answers` only. */
  readonly rows?: number;
  /** Triples a `CONSTRUCT` or `DESCRIBE` returns. `answers` only. */
  readonly triples?: number;
  /** Error code for `error` and `unsupported`; the guard's reason for `refused`. */
  readonly code?: string;
  /** Where the form is defined. */
  readonly source: string;
}

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

/**
 * One fixture for both dialects: three cities with two measures, two countries, and the same
 * facts as triples.
 *
 * Two measures matters — a two-column result is a SERIES and a three-column one is a TABLE, and a
 * corpus that only ever produced two columns would never exercise the width rule. `area` is the
 * second measure; `country` is the join that makes OPTIONAL meaningful, because two of the five
 * named resources have no country.
 */
export const CONFORMANCE_FIXTURE = {
  nodes: [
    // `id` is a property here, not the adapter's key. The adapter's key is `__key`, which no data
    // declares (round 298), so a fixture is free to spell its identifier `id` — which is what LDBC
    // and every Text2Cypher corpus does, and what the statements below project.
    { id: 'bj', labels: ['City'], props: { id: 'bj', name: 'Beijing', pop: 2154, area: 16410 } },
    { id: 'sh', labels: ['City'], props: { id: 'sh', name: 'Shanghai', pop: 2487, area: 6340 } },
    { id: 'tk', labels: ['City'], props: { id: 'tk', name: 'Tokyo', pop: 1396, area: 2194 } },
    { id: 'cn', labels: ['Country'], props: { id: 'cn', name: 'China', pop: 141200 } },
    { id: 'jp', labels: ['Country'], props: { id: 'jp', name: 'Japan', pop: 125700 } },
  ],
  edges: [
    { from: 'bj', to: 'tk', type: 'SISTER', props: { since: 1979 } },
    { from: 'sh', to: 'bj', type: 'NEAR', props: {} },
  ],
  triples: [
    `<http://ex/bj> <http://ex/pop> "2154"^^<${XSD}integer> .`,
    `<http://ex/bj> <http://ex/area> "16410"^^<${XSD}integer> .`,
    '<http://ex/bj> <http://ex/name> "Beijing" .',
    '<http://ex/bj> <http://ex/label> "北京"@zh .',
    '<http://ex/bj> <http://ex/country> <http://ex/cn> .',
    `<http://ex/bj> <${RDF}type> <http://ex/City> .`,
    `<http://ex/sh> <http://ex/pop> "2487"^^<${XSD}integer> .`,
    `<http://ex/sh> <http://ex/area> "6340"^^<${XSD}integer> .`,
    '<http://ex/sh> <http://ex/name> "Shanghai" .',
    '<http://ex/sh> <http://ex/country> <http://ex/cn> .',
    `<http://ex/sh> <${RDF}type> <http://ex/City> .`,
    `<http://ex/tk> <http://ex/pop> "1396"^^<${XSD}integer> .`,
    `<http://ex/tk> <http://ex/area> "2194"^^<${XSD}integer> .`,
    '<http://ex/tk> <http://ex/name> "Tokyo" .',
    '<http://ex/tk> <http://ex/country> <http://ex/jp> .',
    `<http://ex/tk> <${RDF}type> <http://ex/City> .`,
    `<http://ex/cn> <http://ex/pop> "141200"^^<${XSD}integer> .`,
    '<http://ex/cn> <http://ex/name> "China" .',
    `<http://ex/cn> <${RDF}type> <http://ex/Country> .`,
    `<http://ex/jp> <http://ex/pop> "125700"^^<${XSD}integer> .`,
    '<http://ex/jp> <http://ex/name> "Japan" .',
    `<http://ex/jp> <${RDF}type> <http://ex/Country> .`,
    '<http://ex/bj> <http://ex/sister> <http://ex/tk> .',
  ],
  /**
   * One quad that names a graph.
   *
   * It is what makes `FROM`, `FROM NAMED` and `GRAPH` measurable instead of "not applicable": the
   * forms are not exotic, they are dataset forms, and a store that holds a named graph can answer
   * them. Nothing in the default graph changes — a default-graph query cannot see a named graph —
   * so every count above stays what it was, and the sentinel counts both graphs to prove it.
   */
  quads: [`<http://ex/par> <http://ex/pop> "999"^^<${XSD}integer> <http://ex/g1> .`],
};

/** The five resources that carry a name: three cities and two countries. */
const NAMED = 5;

const SPARQL_QUERY_LANGUAGE = 'SPARQL 1.1 Query Language';
const CYPHER_TCK = 'openCypher TCK';

export const CONFORMANCE_CASES: readonly ConformanceCase[] = [
  // ── SPARQL, answered ────────────────────────────────────────────────────────────────────────
  { id: 'sparql/basic', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Graph Patterns`,
    statement: 'SELECT ?s ?o WHERE { ?s <http://ex/pop> ?o }' },
  { id: 'sparql/prefix', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Prologue`,
    statement: 'PREFIX ex: <http://ex/> SELECT ?s ?o WHERE { ?s ex:pop ?o }' },
  { id: 'sparql/base', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Prologue`,
    statement: 'BASE <http://ex/> SELECT ?s ?o WHERE { ?s <pop> ?o }' },
  { id: 'sparql/select-star', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, SELECT`,
    statement: 'SELECT * WHERE { ?s <http://ex/name> ?o }' },
  { id: 'sparql/filter-comparison', dialect: 'sparql', verdict: 'answers', rows: 4, source: `${SPARQL_QUERY_LANGUAGE}, Filter`,
    statement: 'SELECT ?s WHERE { ?s <http://ex/pop> ?o FILTER(?o > 2000) }' },
  { id: 'sparql/filter-regex', dialect: 'sparql', verdict: 'answers', rows: 1, source: 'SPARQL 1.1 Functions and Operators, regex',
    statement: 'SELECT ?s WHERE { ?s <http://ex/name> ?n FILTER regex(?n, "^B") }' },
  { id: 'sparql/filter-in', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Filter`,
    statement: 'SELECT ?s WHERE { ?s <http://ex/name> ?n FILTER(?n IN ("Beijing", "Tokyo")) }' },
  { id: 'sparql/optional', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Including Optional Values`,
    statement: 'SELECT ?s ?c WHERE { ?s <http://ex/name> ?n OPTIONAL { ?s <http://ex/country> ?c } }' },
  { id: 'sparql/union', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Matching Alternatives`,
    statement: 'SELECT ?s WHERE { { ?s a <http://ex/City> } UNION { ?s a <http://ex/Country> } }' },
  { id: 'sparql/minus', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Negation`,
    statement: 'SELECT ?s WHERE { ?s a <http://ex/City> MINUS { ?s <http://ex/sister> ?x } }' },
  { id: 'sparql/bind', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Assignment`,
    statement: 'SELECT ?s ?doubled WHERE { ?s <http://ex/pop> ?o BIND(?o * 2 AS ?doubled) }' },
  { id: 'sparql/values', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Assignment`,
    statement: 'SELECT ?s ?n WHERE { VALUES ?n { "Beijing" "Tokyo" } ?s <http://ex/name> ?n }' },
  { id: 'sparql/groupby-count', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Aggregates`,
    statement: 'SELECT ?c (COUNT(?s) AS ?n) WHERE { ?s <http://ex/country> ?c } GROUP BY ?c' },
  { id: 'sparql/groupby-sum', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Aggregates`,
    statement: 'SELECT ?c (SUM(?o) AS ?total) WHERE { ?s <http://ex/country> ?c . ?s <http://ex/pop> ?o } GROUP BY ?c' },
  { id: 'sparql/groupby-avg', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Aggregates`,
    statement: 'SELECT (AVG(?o) AS ?avg) WHERE { ?s <http://ex/pop> ?o }' },
  { id: 'sparql/having', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Aggregates`,
    statement: 'SELECT ?c (COUNT(?s) AS ?n) WHERE { ?s <http://ex/country> ?c } GROUP BY ?c HAVING (COUNT(?s) > 1)' },
  { id: 'sparql/group-concat', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Aggregates`,
    statement: 'SELECT (GROUP_CONCAT(?n; separator=", ") AS ?names) WHERE { ?s <http://ex/name> ?n }' },
  { id: 'sparql/order-by-desc-limit', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Solution Sequences and Modifiers`,
    statement: 'SELECT ?s ?o WHERE { ?s <http://ex/pop> ?o } ORDER BY DESC(?o) LIMIT 2' },
  { id: 'sparql/order-by-multi', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Solution Sequences and Modifiers`,
    statement: 'SELECT ?s ?o WHERE { ?s <http://ex/pop> ?o } ORDER BY DESC(?o) ?s' },
  { id: 'sparql/offset', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Solution Sequences and Modifiers`,
    statement: 'SELECT ?s ?o WHERE { ?s <http://ex/pop> ?o } ORDER BY ?o OFFSET 1 LIMIT 1' },
  { id: 'sparql/distinct', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Solution Sequences and Modifiers`,
    statement: 'SELECT DISTINCT ?c WHERE { ?s <http://ex/country> ?c }' },
  { id: 'sparql/reduced', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Solution Sequences and Modifiers`,
    statement: 'SELECT REDUCED ?c WHERE { ?s <http://ex/country> ?c }' },
  { id: 'sparql/subquery', dialect: 'sparql', verdict: 'answers', rows: 3, source: `${SPARQL_QUERY_LANGUAGE}, Subqueries`,
    statement: 'SELECT ?s WHERE { { SELECT ?s WHERE { ?s a <http://ex/City> } } }' },
  { id: 'sparql/path-plus', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Property Paths`,
    statement: 'SELECT ?s WHERE { ?s <http://ex/sister>+ ?o }' },
  { id: 'sparql/path-zero-length', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Property Paths`,
    statement: 'SELECT ?s WHERE { <http://ex/tk> <http://ex/sister>* ?s }' },
  { id: 'sparql/path-sequence', dialect: 'sparql', verdict: 'answers', rows: 3, source: `${SPARQL_QUERY_LANGUAGE}, Property Paths`,
    statement: 'SELECT ?s ?n WHERE { ?s <http://ex/country>/<http://ex/name> ?n }' },
  { id: 'sparql/path-inverse', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, Property Paths`,
    statement: 'SELECT ?o WHERE { ?s ^<http://ex/pop> ?o }' },
  { id: 'sparql/ask', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, ASK`,
    statement: 'ASK { <http://ex/bj> <http://ex/name> "Beijing" }' },
  { id: 'sparql/construct', dialect: 'sparql', verdict: 'answers', rows: 0, triples: 5, source: `${SPARQL_QUERY_LANGUAGE}, CONSTRUCT`,
    statement: 'CONSTRUCT { ?s <http://ex/label2> ?n } WHERE { ?s <http://ex/name> ?n }' },
  { id: 'sparql/describe', dialect: 'sparql', verdict: 'answers', rows: 0, triples: 7, source: `${SPARQL_QUERY_LANGUAGE}, DESCRIBE`,
    statement: 'DESCRIBE <http://ex/bj>' },
  { id: 'sparql/exists', dialect: 'sparql', verdict: 'answers', rows: 3, source: `${SPARQL_QUERY_LANGUAGE}, Negation`,
    statement: 'SELECT ?s WHERE { ?s <http://ex/name> ?n FILTER EXISTS { ?s <http://ex/country> ?c } }' },
  { id: 'sparql/not-exists', dialect: 'sparql', verdict: 'answers', rows: 2, source: `${SPARQL_QUERY_LANGUAGE}, Negation`,
    statement: 'SELECT ?s WHERE { ?s a <http://ex/City> FILTER NOT EXISTS { ?s <http://ex/sister> ?x } }' },
  { id: 'sparql/lang', dialect: 'sparql', verdict: 'answers', rows: 1, source: 'SPARQL 1.1 Query Language, lang',
    statement: 'SELECT ?s ?l WHERE { ?s <http://ex/label> ?l FILTER(lang(?l) = "zh") }' },
  { id: 'sparql/str', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: 'SPARQL 1.1 Query Language, str',
    statement: 'SELECT (STR(?o) AS ?text) WHERE { ?s <http://ex/pop> ?o }' },
  { id: 'sparql/alias-expression', dialect: 'sparql', verdict: 'answers', rows: NAMED, source: `${SPARQL_QUERY_LANGUAGE}, SELECT`,
    statement: 'SELECT (?o + 1 AS ?next) WHERE { ?s <http://ex/pop> ?o }' },
  { id: 'sparql/typed-literal', dialect: 'sparql', verdict: 'answers', rows: 1, source: 'RDF 1.1 Concepts, Literals',
    statement: 'SELECT ?s WHERE { ?s <http://ex/pop> "2154"^^<http://www.w3.org/2001/XMLSchema#integer> }' },
  { id: 'sparql/a-shorthand', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Graph Patterns`,
    statement: 'SELECT ?t WHERE { <http://ex/bj> a ?t }' },
  { id: 'sparql/nested-optional', dialect: 'sparql', verdict: 'answers', rows: 3, source: `${SPARQL_QUERY_LANGUAGE}, Including Optional Values`,
    statement: 'SELECT ?s ?c ?cn WHERE { ?s a <http://ex/City> OPTIONAL { ?s <http://ex/country> ?c OPTIONAL { ?c <http://ex/name> ?cn } } }' },
  { id: 'sparql/bind-then-filter', dialect: 'sparql', verdict: 'answers', rows: 3, source: `${SPARQL_QUERY_LANGUAGE}, Assignment`,
    statement: 'SELECT ?s WHERE { ?s <http://ex/pop> ?o BIND(?o * 2 AS ?d) FILTER(?d > 4400) }' },
  { id: 'sparql/empty-result', dialect: 'sparql', verdict: 'answers', rows: 0, source: `${SPARQL_QUERY_LANGUAGE}, Graph Patterns`,
    statement: 'SELECT ?s WHERE { ?s <http://ex/nothing> ?o }' },
  { id: 'sparql/from', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Specifying RDF Datasets`,
    statement: 'SELECT ?s ?o FROM <http://ex/g1> WHERE { ?s <http://ex/pop> ?o }' },
  { id: 'sparql/from-named', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Specifying RDF Datasets`,
    statement: 'SELECT ?g ?s FROM NAMED <http://ex/g1> WHERE { GRAPH ?g { ?s <http://ex/pop> ?o } }' },
  { id: 'sparql/graph', dialect: 'sparql', verdict: 'answers', rows: 1, source: `${SPARQL_QUERY_LANGUAGE}, Graph Patterns`,
    statement: 'SELECT ?g ?s WHERE { GRAPH ?g { ?s <http://ex/pop> ?o } }' },

  // ── SPARQL, refused at the door ─────────────────────────────────────────────────────────────
  { id: 'sparql/insert', dialect: 'sparql', verdict: 'refused', code: 'banned-keyword', source: 'SPARQL 1.1 Update',
    statement: 'INSERT DATA { <http://ex/x> <http://ex/p> "v" }' },
  { id: 'sparql/delete', dialect: 'sparql', verdict: 'refused', code: 'banned-keyword', source: 'SPARQL 1.1 Update',
    statement: 'DELETE WHERE { ?s ?p ?o }' },
  { id: 'sparql/clear', dialect: 'sparql', verdict: 'refused', code: 'banned-keyword', source: 'SPARQL 1.1 Update',
    statement: 'CLEAR ALL' },
  { id: 'sparql/write-behind-prefix', dialect: 'sparql', verdict: 'refused', code: 'banned-keyword', source: 'SPARQL 1.1 Update',
    statement: 'PREFIX ex: <http://ex/> INSERT DATA { ex:x ex:p "v" }' },
  { id: 'sparql/write-as-second-statement', dialect: 'sparql', verdict: 'refused', code: 'banned-keyword', source: 'SPARQL 1.1 Update',
    statement: 'SELECT ?s WHERE { ?s ?p ?o }; CLEAR ALL' },
  { id: 'sparql/unclassifiable-head', dialect: 'sparql', verdict: 'refused', code: 'unclassified-statement', source: 'this adapter, by design',
    statement: 'VALUES ?x { 1 }' },
  { id: 'sparql/with', dialect: 'sparql', verdict: 'refused', code: 'banned-keyword', source: 'SPARQL 1.1 Update, WITH',
    statement: 'WITH <http://ex/g1> DELETE { ?s <http://ex/pop> ?o } WHERE { ?s <http://ex/pop> ?o }' },

  // ── SPARQL, refused by the engine with a typed error ───────────────────────────────────────
  { id: 'sparql/service', dialect: 'sparql', verdict: 'error', code: 'NL2C_E_ENGINE_FAILED',
    source: 'SPARQL 1.1 Federated Query, SERVICE — unimplemented in this engine',
    statement: 'SELECT * WHERE { SERVICE <http://example.org/sparql> { ?s ?p ?o } }' },

  // ── Cypher, answered ────────────────────────────────────────────────────────────────────────
  { id: 'cypher/match-node', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (c:City) RETURN c.id AS id' },
  { id: 'cypher/return-properties', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, clauses/return`,
    statement: 'MATCH (c:City) RETURN c.name AS name, c.pop AS pop' },
  { id: 'cypher/relationship-out', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (a:City)-[:SISTER]->(b:City) RETURN a.id AS a, b.id AS b' },
  { id: 'cypher/relationship-undirected', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (a:City)-[:SISTER]-(b:City) RETURN a.id AS a, b.id AS b' },
  { id: 'cypher/relationship-var-length', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (a:City)-[:SISTER*1..2]->(b:City) RETURN a.id AS a, b.id AS b' },
  { id: 'cypher/relationship-alternation', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (a:City)-[:SISTER|NEAR]->(b:City) RETURN a.id AS a' },
  { id: 'cypher/where-comparison', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, clauses/where`,
    statement: 'MATCH (c:City) WHERE c.pop > 2000 RETURN c.id AS id' },
  { id: 'cypher/where-and-or', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/where`,
    statement: 'MATCH (c:City) WHERE c.pop > 2000 AND (c.name = "Beijing" OR c.name = "Tokyo") RETURN c.id AS id' },
  { id: 'cypher/where-not', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/where`,
    statement: 'MATCH (c:City) WHERE NOT c.pop > 2000 RETURN c.id AS id' },
  { id: 'cypher/where-starts-with', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/string`,
    statement: 'MATCH (c:City) WHERE c.name STARTS WITH "B" RETURN c.id AS id' },
  { id: 'cypher/where-contains', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/string`,
    statement: 'MATCH (c:City) WHERE c.name CONTAINS "ok" RETURN c.id AS id' },
  { id: 'cypher/where-in', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, expressions/list`,
    statement: 'MATCH (c:City) WHERE c.name IN ["Beijing", "Tokyo"] RETURN c.id AS id' },
  { id: 'cypher/distinct', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, clauses/return`,
    statement: 'MATCH (c:City) RETURN DISTINCT c.pop > 2000 AS big' },
  { id: 'cypher/order-skip-limit', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/return`,
    statement: 'MATCH (c:City) RETURN c.id AS id ORDER BY c.pop DESC SKIP 1 LIMIT 1' },
  { id: 'cypher/count', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/aggregation`,
    statement: 'MATCH (c:City) RETURN count(c) AS n' },
  { id: 'cypher/sum', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/aggregation`,
    statement: 'MATCH (c:City) RETURN sum(c.pop) AS total' },
  { id: 'cypher/avg-min-max', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/aggregation`,
    statement: 'MATCH (c:City) RETURN avg(c.pop) AS a, min(c.pop) AS lo, max(c.pop) AS hi' },
  { id: 'cypher/collect', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/aggregation`,
    statement: 'MATCH (c:City) RETURN collect(c.name) AS names' },
  { id: 'cypher/aggregate-grouping-key', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, expressions/aggregation`,
    statement: 'MATCH (c:City) RETURN c.pop > 2000 AS big, count(c) AS n' },
  { id: 'cypher/with-where', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, clauses/with`,
    statement: 'MATCH (c:City) WITH c WHERE c.pop > 2000 RETURN c.id AS id' },
  { id: 'cypher/with-aggregate', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/with`,
    statement: 'MATCH (c:City) WITH count(c) AS n WHERE n > 1 RETURN n' },
  { id: 'cypher/unwind', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, clauses/unwind`,
    statement: 'UNWIND [1, 2, 3] AS x RETURN x' },
  { id: 'cypher/unwind-match', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, clauses/unwind`,
    statement: 'UNWIND ["bj", "tk"] AS id MATCH (c:City {id: id}) RETURN c.name AS name' },
  { id: 'cypher/optional-match', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (c:City) OPTIONAL MATCH (c)-[:SISTER]->(s:City) RETURN c.id AS id, s.id AS sister' },
  { id: 'cypher/case', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, expressions/conditional`,
    statement: 'MATCH (c:City) RETURN CASE WHEN c.pop > 2000 THEN "big" ELSE "small" END AS size' },
  { id: 'cypher/exists-subquery', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/existential`,
    statement: 'MATCH (c:City) WHERE EXISTS { MATCH (c)-[:SISTER]->(:City) } RETURN c.id AS id' },
  { id: 'cypher/labels', dialect: 'cypher', verdict: 'answers', rows: 2, source: `${CYPHER_TCK}, expressions/labels`,
    statement: 'MATCH (c:Country) RETURN labels(c) AS l' },
  { id: 'cypher/rel-label', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, functions`,
    statement: 'MATCH (a:City)-[r:SISTER]->(b:City) RETURN label(r) AS l' },
  { id: 'cypher/string-functions', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, expressions/string`,
    statement: 'MATCH (c:City) RETURN toUpper(c.name) AS u, trim(c.name) AS t' },
  { id: 'cypher/arithmetic', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, expressions/mathematical`,
    statement: 'MATCH (c:City) RETURN c.pop - 1000 AS rest' },
  { id: 'cypher/list-index', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/list`,
    statement: 'RETURN [1, 2, 3][1] AS second' },
  { id: 'cypher/list-size', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/list`,
    statement: 'MATCH (c:City) RETURN size(collect(c.id)) AS n' },
  { id: 'cypher/return-literal', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/return`,
    statement: 'RETURN 1 + 1 AS x' },
  { id: 'cypher/relationship-property-filter', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, clauses/where`,
    statement: 'MATCH (a:City)-[r:SISTER]->(b:City) WHERE r.since > 1900 RETURN a.id AS a' },
  { id: 'cypher/count-distinct', dialect: 'cypher', verdict: 'answers', rows: 1, source: `${CYPHER_TCK}, expressions/aggregation`,
    statement: 'MATCH (c:City) RETURN count(DISTINCT c.pop > 2000) AS n' },
  { id: 'cypher/optional-then-where', dialect: 'cypher', verdict: 'answers', rows: 3, source: `${CYPHER_TCK}, clauses/match`,
    statement: 'MATCH (c:City) OPTIONAL MATCH (c)-[:SISTER]->(s:City) WHERE s.pop > 999999 RETURN c.id AS id, s.id AS s' },

  // ── Cypher, refused at the door ─────────────────────────────────────────────────────────────
  { id: 'cypher/create', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, updating clauses',
    statement: 'CREATE (c:City {id: "x"})' },
  { id: 'cypher/merge', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, updating clauses',
    statement: 'MERGE (c:City {id: "x"}) RETURN c' },
  { id: 'cypher/delete', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, updating clauses',
    statement: 'MATCH (c:City) DELETE c' },
  { id: 'cypher/detach-delete', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, updating clauses',
    statement: 'MATCH (c:City) DETACH DELETE c' },
  { id: 'cypher/set', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, updating clauses',
    statement: 'MATCH (c:City) SET c.pop = 1' },
  { id: 'cypher/remove', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, updating clauses',
    statement: 'MATCH (c:City) REMOVE c.pop' },
  { id: 'cypher/call', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'openCypher, procedures',
    statement: 'CALL show_tables() RETURN *' },
  { id: 'cypher/write-as-second-statement', dialect: 'cypher', verdict: 'refused', code: 'banned-keyword', source: 'this adapter, per statement',
    statement: 'MATCH (c:City) RETURN c.id; CREATE (x:City {id: "x"})' },
  { id: 'cypher/unclassifiable-head', dialect: 'cypher', verdict: 'refused', code: 'unclassified-statement', source: 'this adapter, by design',
    statement: 'EXPLAIN MATCH (c:City) RETURN c' },

  // ── Cypher, refused by the engine with a typed error ───────────────────────────────────────
  { id: 'cypher/unknown-property', dialect: 'cypher', verdict: 'error', code: 'NL2C_E_ENGINE_FAILED', source: 'openCypher, property lookup',
    statement: 'MATCH (c:Country) WHERE c.missing IS NULL RETURN c.id' },
  { id: 'cypher/type-function', dialect: 'cypher', verdict: 'error', code: 'NL2C_E_ENGINE_FAILED', source: 'openCypher, function type()',
    statement: 'MATCH (a:City)-[r]->(b:City) RETURN type(r) AS t' },
  { id: 'cypher/properties-function', dialect: 'cypher', verdict: 'error', code: 'NL2C_E_ENGINE_FAILED', source: 'openCypher, function properties()',
    statement: 'MATCH (c:Country) RETURN properties(c) AS p' },

  // ── Cypher, unsupported by this adapter because the engine answers it wrongly ──────────────
  { id: 'cypher/multi-label', dialect: 'cypher', verdict: 'unsupported', code: 'NL2C_E_NOT_SUPPORTED', source: 'openCypher, node label expression',
    statement: 'MATCH (c:City:Country) RETURN c.id AS id' },
];

/** Counts by verdict, so a corpus that loses cases is visible without reading it. */
export function conformanceCounts(cases: readonly ConformanceCase[] = CONFORMANCE_CASES): Record<ConformanceVerdict, number> {
  const counts: Record<ConformanceVerdict, number> = { answers: 0, refused: 0, error: 0, unsupported: 0 };
  for (const item of cases) counts[item.verdict] += 1;
  return counts;
}
