/**
 * Schema-driven graph-query generation.
 *
 * This is a deterministic generator, not a model: its whole job is to prove the
 * pipeline and the decoupling. Every class, predicate, label and property it emits is
 * read from the schema it is handed — and a property is read from the label that carries it,
 * not from the store's union of columns — so renaming the schema renames the query and no
 * rule carries a vocabulary of its own. When a question names nothing in the schema it
 * refuses with `NL2C_E_NOT_SUPPORTED` rather than inventing a table.
 *
 * A production generator may be an LLM; the tests here would then score it against
 * QALD-9 / LC-QuAD 2.0 / CypherBench. Until then this generator makes no quality claim
 * beyond "the five-layer pipeline runs end to end on real vocabulary".
 */
import { quoteCypherIdentifier, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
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
 * `+s` / `+es` / `y→ies` plural), never a substring.
 *
 * The whole-word rule is not decoration: until round 288 the first line of this function was
 * `lower.includes(word)`, which made "velocity" name the label `City` (v-e-l-o-**city**),
 * "capability" name `Cap`, and "popular" name the predicate `population`. Each of those produced
 * a confident query about a different question than the one asked — no refusal, no empty result,
 * nothing a status could notice. A generator whose vocabulary test is a substring test answers
 * questions it did not understand and says so nowhere.
 */
function namesWord(question: string, word: string): boolean {
  const lower = word.toLowerCase();
  const plural = lower.endsWith('y') ? `${lower.slice(0, -1)}ies` : `${lower}s`;
  const forms = [lower, plural, `${lower}es`];
  return new RegExp(`\\b(?:${forms.map(escapeRegExp).join('|')})\\b`, 'u').test(question.toLowerCase());
}

/**
 * The properties a label actually carries.
 *
 * `GraphSchema.properties` is one list for the whole store, and `labels` on an entry is the
 * schema's own record of which table has that column. Until round 293 the rules ignored it and
 * projected the schema's first non-numeric property onto whatever label the question named, so
 * seven of the twenty LDBC questions were answered with a statement of the shape
 *
 *     MATCH (n:`Post`) RETURN labels(n) AS `label`, n.`name` AS `name`, n.`pid` AS `pid`
 *
 * and Kuzu answered "Binder exception: Cannot find property name for n." — every one of them. A
 * column that does not exist is not an approximation of the one the question meant; it is a
 * statement the store cannot even parse, which is a worse failure than a refusal because it looks
 * like an answer until it is executed.
 *
 * A property that names no labels is *shared*: a hand-written schema declares a vocabulary rather
 * than a dataset, and the absence of `labels` there means "not stated", not "no table has it".
 */
function propertiesOf(schema: GraphSchema, label: string): readonly SchemaProperty[] {
  return schema.properties.filter((property) => property.labels === undefined || property.labels.includes(label));
}

/** The measures a label offers. A table needs two; a series needs one. */
function measuresOf(schema: GraphSchema, label: string): readonly SchemaProperty[] {
  return propertiesOf(schema, label).filter((property) => property.numeric);
}

/**
 * The property a label is named by, or none.
 *
 * A property called `name` is the name, whatever else the table carries. A label with exactly one
 * non-numeric property is named by it. A label with several — `firstName`, `lastName`,
 * `browserUsed` — has no single name, and picking one would answer "which persons" with their
 * first names: a different question, returned as rows, with nothing in the answer to say so. The
 * refusal is the only answer that is about the question that was asked.
 */
function nameOf(schema: GraphSchema, label: string): string | undefined {
  const candidates = propertiesOf(schema, label).filter((property) => !property.numeric);
  const literal = candidates.find((property) => property.name === 'name');
  if (literal !== undefined) return literal.name;
  return candidates.length === 1 ? candidates[0]?.name : undefined;
}

/**
 * `nameOf`, or a refusal that says which label had no single name.
 *
 * The refusal names the label because "the schema has no name column" would be false about a
 * `Person` table that has three, and a reader of the error is the person who has to decide whether
 * the schema or the question is the thing to change.
 */
function nameOfOrRefuse(question: string, schema: GraphSchema, label: string): string {
  const name = nameOf(schema, label);
  if (name === undefined) {
    throw toNl2ChartsError(
      'NL2C_E_NOT_SUPPORTED',
      `the ${schema.name} schema has no single name property for ${label}: ${question}`,
      undefined,
      { schema: schema.name, question, label },
    );
  }
  return name;
}

/**
 * The numeric property a question names, or none.
 *
 * The fallback to the schema's first measure was removed in round 290: "what is the total of
 * cities?" has no answer that is about the question, and a rule that returned the first numeric
 * column produced a number about a column nobody mentioned. That is the same failure the substring
 * vocabulary test had — a confident answer to a different question — and the SPARQL side already
 * refused it, so the two generators disagreed about what "unnamed" means.
 */
function numericNamed(question: string, schema: GraphSchema, label: string): string | undefined {
  return measuresOf(schema, label).find((property) => namesWord(question, property.name))?.name;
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

/**
 * The label a question names, or a refusal naming the missing vocabulary.
 *
 * A separate function from `labelNamed` because the two callers want different things: a rule's
 * `matches` wants "is there one?" and a rule's `build` wants one or a refusal. Written as
 * `labelNamed(...) ?? refuse(...)` inside the builder, the refusal was unreachable — `matches` had
 * already established the label — and an unreachable branch is a line that no test can ever cover.
 */
function labelOfOrRefuse(question: string, schema: GraphSchema): string {
  const label = labelNamed(question, schema);
  if (label === undefined) refuse(question, schema, 'label');
  return label;
}

/** A schema word as a Cypher identifier. Every word the generator emits goes through this. */
const id = quoteCypherIdentifier;

/**
 * `wanted`, or the first free variant of it, so two projected columns never share a name.
 *
 * The catch-all derives a column called `label` from `labels(n)`; a schema whose own non-numeric
 * property is `label` then projected two columns with one name, and Kuzu answers "Binder
 * exception: Multiple result column with the same name label are not supported" — on every call,
 * for a schema that is legal. Renaming the *derived* column (and never the caller's) is the rule:
 * a reader recognises their own column names in an answer, and a positional suffix is the price of
 * naming one after the other.
 */
function uniqueAlias(wanted: string, taken: readonly string[]): string {
  if (!taken.includes(wanted)) return wanted;
  let suffix = 1;
  while (taken.includes(`${wanted}_${suffix}`)) suffix += 1;
  return `${wanted}_${suffix}`;
}

const CYPHER_RULES: readonly CypherRule[] = [
  {
    id: 'ASK_RELATIONSHIP',
    matches: (question) => ASK_WORDS.test(question) && RELATION_WORDS.test(question),
    build: (question, schema) => {
      const label = labelOfOrRefuse(question, schema);
      const rel = schema.relationshipTypes[0];
      if (rel === undefined) refuse(question, schema, 'relationship type');
      return {
        query: `MATCH (a:${id(label)})-[r:${id(rel)}]->(b:${id(label)}) RETURN count(r) > 0 AS ${id('present')}`,
        kind: 'BOOLEAN',
        slots: { label, relationship: rel },
      };
    },
  },
  {
    id: 'COUNT_CLASS',
    matches: (question) => COUNT_WORDS.test(question),
    build: (question, schema) => {
      const label = labelOfOrRefuse(question, schema);
      return {
        query: `MATCH (n:${id(label)}) RETURN count(n) AS ${id('count')}`,
        kind: 'SCALAR',
        slots: { label },
      };
    },
  },
  {
    id: 'SUM_PROPERTY',
    matches: (question) => SUM_WORDS.test(question),
    build: (question, schema) => {
      const label = labelOfOrRefuse(question, schema);
      const property = numericNamed(question, schema, label) ?? refuse(question, schema, 'numeric property');
      return {
        query: `MATCH (n:${id(label)}) RETURN sum(n.${id(property)}) AS ${id('total')}`,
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
    // The two measures are the *label's* — read from the same list the builder projects, so the
    // precondition and the statement cannot disagree about which table has which column.
    //
    // `COUNT_WORDS` is deliberately absent: COUNT_CLASS is ordered before this rule, so a count
    // condition here could never be reached — an unreachable branch, not a feature.
    matches: (question, schema) => {
      if (!/and|,|和|以及/.test(question) || !LIST_WORDS.test(question)) return false;
      const label = labelNamed(question, schema);
      return label !== undefined && measuresOf(schema, label).length >= 2;
    },
    build: (question, schema) => {
      const label = labelOfOrRefuse(question, schema);
      const name = nameOfOrRefuse(question, schema, label);
      // The two measures the question *names*, in schema order. `matches` only requires that the
      // label offers two, which is not the same claim: "list city name and area" offers two and
      // names one, and projecting the other answers a question that was not asked.
      const named = measuresOf(schema, label).filter((property) => namesWord(question, property.name));
      if (named.length < 2) refuse(question, schema, `two named measures on ${label}`);
      // `named.length >= 2` was checked above, so both are present; indexing keeps the types
      // honest without an assertion that claims more than the check did.
      const first = named[0] as SchemaProperty;
      const second = named[1] as SchemaProperty;
      return {
        query: `MATCH (n:${id(label)}) RETURN n.${id(name)} AS ${id(name)}, n.${id(first.name)} AS ${id(first.name)}, n.${id(second.name)} AS ${id(second.name)}`,
        kind: 'TABLE',
        slots: { label, name, first: first.name, second: second.name },
      };
    },
  },
  {
    id: 'SERIES_SINGLE_MEASURE',
    matches: (question) => LIST_WORDS.test(question) || /\bpopulation\b|\bvalue\b|\bamount\b|数值|数量/.test(question),
    build: (question, schema) => {
      const label = labelOfOrRefuse(question, schema);
      const name = nameOfOrRefuse(question, schema, label);
      const measure = numericNamed(question, schema, label);
      if (measure === undefined) refuse(question, schema, `named numeric property on ${label}`);
      return {
        query: `MATCH (n:${id(label)}) RETURN n.${id(name)} AS ${id('category')}, n.${id(measure)} AS ${id('value')}`,
        kind: 'SERIES',
        slots: { label, name, measure },
      };
    },
  },
  {
    id: 'PROPERTY_QUERY',
    matches: () => true,
    build: (question, schema) => {
      const label = labelOfOrRefuse(question, schema);
      // This rule is the catch-all, so it sees every question no other rule placed. It used to
      // return the node itself and declare `GRAPH`; measured, `MATCH (n:City) RETURN n` observes
      // one column of engine structs and classifies as TABLE, so the declaration was false and
      // the answer was unreadable (`{ _id, _label, … }` in a column named `n`). A graph needs
      // edges, and a node dump is not one.
      //
      // What it emits now is a table of fixed width — the label, the name and one measure — so
      // the observation cannot depend on how many properties the schema happens to declare.
      // Width is what the classifier reads, so a width the rule does not control is a kind the
      // rule cannot declare. All three columns are the *label's* own: a table missing one of them
      // is a question this rule cannot answer, and it refuses rather than describing a column the
      // store does not have.
      const name = nameOfOrRefuse(question, schema, label);
      const measure = measuresOf(schema, label)[0]?.name;
      if (measure === undefined) refuse(question, schema, `numeric property on ${label}`);
      return {
        query: `MATCH (n:${id(label)}) RETURN labels(n) AS ${id(uniqueAlias('label', [name, measure]))}, n.${id(name)} AS ${id(name)}, n.${id(measure)} AS ${id(measure)}`,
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
    // Named for what it does: it asks whether any triple carries the named predicate. The
    // original name (`ASK_CAPITAL`) described the one question it was written for, which is how
    // a rule ends up looking narrower than it is — and how a golden set ends up with a case for a
    // rule that no longer exists.
    id: 'ASK_PREDICATE',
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
 * The local name of an IRI: what follows the last `/` or `#`.
 *
 * A schema may spell a predicate as a full IRI or as a bare local name, and both are legitimate:
 * `http://ex/population` and `http://example.org/onto#population` are the same word to a reader.
 * Splitting on `/` alone left `onto#population` as the word to look for, so a vocabulary using
 * the fragment form was unnameable — every question about it refused.
 */
function localName(predicate: string): string {
  const cut = Math.max(predicate.lastIndexOf('/'), predicate.lastIndexOf('#'));
  return cut === -1 ? predicate : predicate.slice(cut + 1);
}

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
  // One call, not two. The second used to search the question for the whole IRI, which no
  // question contains when the name has a `/` and which is the same search as the first when it
  // does not — a branch that could never change an answer.
  return schema.predicates.find((predicate) => namesWord(question, localName(predicate.name)))?.name;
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

/** The dialects a generator rule list belongs to. */
export type GraphGenerationDialect = 'cypher' | 'sparql';

/**
 * The intent ids a generator can emit for a dialect, in the order it tries them.
 *
 * This exists for one question that coverage cannot answer: *is every rule asked?* A rule is a
 * predicate over questions, and a rule that no question ever reaches is invisible to a line, a
 * branch and a function count — it looks exactly like a rule that works. Round 287 shipped a
 * catch-all that declared `GRAPH` while observing `TABLE` on every call it ever received, and it
 * received none from the golden set. The gate in `devkit` reads this list and requires a case per
 * entry, so adding a rule without a case is a red build rather than a claim nobody tested.
 */
export function graphGeneratorRules(dialect: GraphGenerationDialect): readonly string[] {
  return (dialect === 'cypher' ? CYPHER_RULES : SPARQL_RULES).map((rule) => rule.id);
}
