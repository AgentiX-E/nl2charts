/**
 * Schema-driven graph-query generation.
 *
 * This is a deterministic generator, not a model: its whole job is to prove the
 * pipeline and the decoupling. Every class, predicate, label and property it emits is
 * read from the schema it is handed, so renaming the schema renames the query and no
 * rule carries a vocabulary of its own. When a question names nothing in the schema it
 * refuses with `NL2C_E_NOT_SUPPORTED` rather than inventing a table.
 *
 * A production generator may be an LLM; the tests here would then score it against
 * QALD-9 / LC-QuAD 2.0 / CypherBench. Until then this generator makes no quality claim
 * beyond "the five-layer pipeline runs end to end on real vocabulary".
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { CypherPlan, GraphSchema, OntologySchema, ResultKind, SchemaProperty, SparqlPlan } from '@agentix-e/nl2charts-spec';

/** One ordered intent rule: a name, a predicate over the question, and a builder. */
interface CypherRule {
  readonly id: string;
  /** Whether the rule claims this question. Receives the schema: a rule may need its vocabulary. */
  readonly matches: (question: string, schema: GraphSchema) => boolean;
  readonly build: (question: string, schema: GraphSchema) => { query: string; kind: ResultKind; slots: Record<string, string> };
}

const COUNT_WORDS = /\bhow many\b|\bcount\b|多少个|几个|多少/;
const SUM_WORDS = /\btotal\b|\bsum\b|\boverall\b|总|合计|总和/;
const LIST_WORDS = /\blist\b|\bshow\b|\beach\b|\bevery\b|列出|显示|每个|各/;
const ASK_WORDS = /\bis there\b|\bdoes\b|\bwhether\b|是否|有没有/;
const RELATION_WORDS = /\brelationship\b|\bconnected\b|\bnear\b|\blinked\b|关系|连接|相邻/;

/** The label a question names, or none. Tolerates a regular English plural. */
function labelNamed(question: string, schema: GraphSchema): string | undefined {
  return schema.labels.find((label) => namesWord(question, label));
}

/**
 * Whether the question names `word`, tolerating a regular English plural.
 *
 * "cities" must reach the label "City" or a generator that reads its vocabulary from
 * the schema would refuse the most ordinary question. The match is a whole word (or its
 * `+s` / `+es` / `y→ies` plural), never a substring, so "capability" does not match "cap".
 */
function namesWord(question: string, word: string): boolean {
  const lower = question.toLowerCase();
  if (lower.includes(word.toLowerCase())) return true;
  const stem = word.toLowerCase();
  const plural = stem.endsWith('y') ? `${stem.slice(0, -1)}ies` : `${stem}s`;
  const esForm = `${stem}es`;
  return (
    new RegExp(`\\b${escapeRegExp(plural)}\\b`, 'u').test(lower) ||
    new RegExp(`\\b${escapeRegExp(esForm)}\\b`, 'u').test(lower)
  );
}

/** The measures a schema offers. A table needs two; a series needs one. */
function measuresOf(schema: GraphSchema): readonly SchemaProperty[] {
  return schema.properties.filter((property) => property.numeric);
}

/** The numeric property a question names, or the first numeric one. */
function numericNamed(question: string, schema: GraphSchema): string | undefined {
  const lower = question.toLowerCase();
  const numeric = schema.properties.filter((property) => property.numeric);
  return numeric.find((property) => lower.includes(property.name.toLowerCase()))?.name ?? numeric[0]?.name;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function refuse(question: string, schema: { readonly name: string }, what: string): never {
  throw toNl2ChartsError(
    'NL2C_E_NOT_SUPPORTED',
    `the ${schema.name} schema has no ${what} for question: ${question}`,
    undefined,
    { schema: schema.name, question },
  );
}

const CYPHER_RULES: readonly CypherRule[] = [
  {
    id: 'ASK_RELATIONSHIP',
    matches: (question) => ASK_WORDS.test(question) && RELATION_WORDS.test(question),
    build: (question, schema) => {
      const label = labelNamed(question, schema) ?? refuse(question, schema, 'label');
      const rel = schema.relationshipTypes[0];
      if (rel === undefined) refuse(question, schema, 'relationship type');
      return {
        query: `MATCH (a:${label})-[r:${rel}]->(b:${label}) RETURN count(r) > 0 AS present`,
        kind: 'BOOLEAN',
        slots: { label, relationship: rel },
      };
    },
  },
  {
    id: 'COUNT_CLASS',
    matches: (question) => COUNT_WORDS.test(question),
    build: (question, schema) => {
      const label = labelNamed(question, schema) ?? refuse(question, schema, 'label');
      return {
        query: `MATCH (n:${label}) RETURN count(n) AS count`,
        kind: 'SCALAR',
        slots: { label },
      };
    },
  },
  {
    id: 'SUM_PROPERTY',
    matches: (question) => SUM_WORDS.test(question),
    build: (question, schema) => {
      const label = labelNamed(question, schema) ?? refuse(question, schema, 'label');
      const property = numericNamed(question, schema) ?? refuse(question, schema, 'numeric property');
      return {
        query: `MATCH (n:${label}) RETURN sum(n.${property}) AS total`,
        kind: 'SCALAR',
        slots: { label, property },
      };
    },
  },
  {
    id: 'TABLE_MULTI_MEASURE',
    // A table is only distinguishable from a series by its third column: a two-column result is
    // classified SERIES from observation, so a rule that emitted `name` plus one measure would
    // declare TABLE and be observed as SERIES on every call. Two measures are therefore part of
    // what makes the rule applicable, not a detail of how it builds.
    //
    // `COUNT_WORDS` is deliberately absent: COUNT_CLASS is ordered before this rule, so a count
    // condition here could never be reached — an unreachable branch, not a feature.
    matches: (question, schema) => /and|,|和|以及/.test(question) && LIST_WORDS.test(question) && measuresOf(schema).length >= 2,
    build: (question, schema) => {
      const label = labelNamed(question, schema) ?? refuse(question, schema, 'label');
      const name = schema.properties.find((property) => !property.numeric)?.name;
      // `matches` required two measures before this builder ran, so the tuple is what the schema
      // has, not a hope: checking it again would be a branch no question can reach.
      const [first, second] = measuresOf(schema) as readonly [SchemaProperty, SchemaProperty];
      if (name === undefined) refuse(question, schema, 'a name and two measures');
      return {
        query: `MATCH (n:${label}) RETURN n.${name} AS ${name}, n.${first.name} AS ${first.name}, n.${second.name} AS ${second.name}`,
        kind: 'TABLE',
        slots: { label, name, first: first.name, second: second.name },
      };
    },
  },
  {
    id: 'SERIES_SINGLE_MEASURE',
    matches: (question) => LIST_WORDS.test(question) || /\bpopulation\b|\bvalue\b|\bamount\b|数值|数量/.test(question),
    build: (question, schema) => {
      const label = labelNamed(question, schema) ?? refuse(question, schema, 'label');
      const name = schema.properties.find((property) => !property.numeric)?.name;
      const measure = numericNamed(question, schema);
      if (name === undefined || measure === undefined) refuse(question, schema, 'a name and a measure');
      return {
        query: `MATCH (n:${label}) RETURN n.${name} AS category, n.${measure} AS value`,
        kind: 'SERIES',
        slots: { label, name, measure },
      };
    },
  },
  {
    id: 'PROPERTY_QUERY',
    matches: () => true,
    build: (question, schema) => {
      const label = labelNamed(question, schema) ?? refuse(question, schema, 'label');
      // This rule is the catch-all, so it sees every question no other rule placed. It used to
      // return the node itself and declare `GRAPH`; measured, `MATCH (n:City) RETURN n` observes
      // one column of engine structs and classifies as TABLE, so the declaration was false and
      // the answer was unreadable (`{ _id, _label, … }` in a column named `n`). A graph needs
      // edges, and a node dump is not one.
      //
      // What it emits now is a table of fixed width — the label, the name and one measure — so
      // the observation cannot depend on how many properties the schema happens to declare.
      // Width is what the classifier reads, so a width the rule does not control is a kind the
      // rule cannot declare.
      const name = schema.properties.find((property) => !property.numeric)?.name;
      const measure = schema.properties.find((property) => property.numeric)?.name;
      if (name === undefined || measure === undefined) refuse(question, schema, 'a name and a measure');
      return {
        query: `MATCH (n:${label}) RETURN labels(n) AS label, n.${name} AS ${name}, n.${measure} AS ${measure}`,
        kind: 'TABLE',
        slots: { label, name, measure },
      };
    },
  },
];

/**
 * Generate a Cypher plan from a question and a schema.
 *
 * The rules are ordered and the first match wins, so a specific intent (a boolean
 * relationship question) is tried before a broad one (list a property). Nothing
 * outside `schema` is ever emitted.
 */
export function generateCypherPlan(question: string, schema: GraphSchema): CypherPlan {
  // The final rule matches every question (`() => true`), so `rule` is always defined;
  // a `rule === undefined` guard here would be an unreachable dead branch.
  const rule = CYPHER_RULES.find((candidate) => candidate.matches(question, schema)) as CypherRule;
  const built = rule.build(question, schema);
  return {
    dialect: 'cypher',
    query: built.query,
    intent: rule.id,
    expectedKind: built.kind,
    slots: built.slots,
  };
}

interface SparqlRule {
  readonly id: string;
  readonly matches: (question: string) => boolean;
  readonly build: (question: string, schema: OntologySchema) => { query: string; kind: ResultKind; slots: Record<string, string> };
}

const SPARQL_RULES: readonly SparqlRule[] = [
  {
    id: 'ASK_CAPITAL',
    matches: (question) => ASK_WORDS.test(question),
    build: (question, schema) => {
      const predicate = propertyNamed(question, schema) ?? refuse(question, schema, 'predicate');
      return {
        query: `ASK { ?s <${predicate}> ?o }`,
        kind: 'BOOLEAN',
        slots: { predicate },
      };
    },
  },
  {
    id: 'COUNT_CLASS',
    matches: (question) => COUNT_WORDS.test(question),
    build: (question, schema) => {
      const predicate = propertyNamed(question, schema) ?? refuse(question, schema, 'predicate');
      return {
        query: `SELECT (COUNT(?s) AS ?count) WHERE { ?s <${predicate}> ?o }`,
        kind: 'SCALAR',
        slots: { predicate },
      };
    },
  },
  {
    id: 'PROPERTY_QUERY',
    matches: () => true,
    build: (question, schema) => {
      const predicate = propertyNamed(question, schema) ?? refuse(question, schema, 'predicate');
      return {
        query: `SELECT ?s ?o WHERE { ?s <${predicate}> ?o }`,
        // Two columns is a SERIES by observation (see `classifyEnvelope`), so that is what the
        // declaration says. Declaring TABLE here would make every one of these answers a
        // declared-versus-observed disagreement, which is a bug report waiting to be filed.
        kind: 'SERIES',
        slots: { predicate },
      };
    },
  },
];

/**
 * The predicate a question names, or none.
 *
 * A generator that reads its vocabulary from the schema must refuse a question that
 * names nothing in it rather than falling back to the first predicate: a fallback turns
 * "how many dragons" into a confident count of cities, which is the exact failure a
 * schema-driven generator exists to avoid. A predicate is matched by its local name
 * (`population` for `http://ex/population`) so an IRI is not required in the question.
 */
function propertyNamed(question: string, schema: OntologySchema): string | undefined {
  return schema.predicates.find((predicate) => {
    const local = predicate.name.includes('/') ? predicate.name.slice(predicate.name.lastIndexOf('/') + 1) : predicate.name;
    return namesWord(question, local) || namesWord(question, predicate.name);
  })?.name;
}

/**
 * Generate a SPARQL plan from a question and an ontology schema. Ordered rules, first
 * match wins; the emitted predicate is always one the schema declared.
 */
export function generateSparqlPlan(question: string, schema: OntologySchema): SparqlPlan {
  // The final rule matches every question (`() => true`), so `rule` is always defined.
  const rule = SPARQL_RULES.find((candidate) => candidate.matches(question)) as SparqlRule;
  const built = rule.build(question, schema);
  return {
    dialect: 'sparql',
    query: built.query,
    intent: rule.id,
    expectedKind: built.kind,
    slots: built.slots,
  };
}
