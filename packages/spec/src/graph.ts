/**
 * Frozen contract for the graph-query input side (SPARQL / OWL / Cypher).
 *
 * This module is the bottom of the import graph, like the rest of `spec`: it holds
 * value objects and port shapes only and names no backend. Its one import is the
 * error-code union next door, so a refusal cannot be spelled with a string the closed
 * set does not contain. A generator, a local reference engine and a remote adapter all
 * agree on these types, so an answer produced by one backend is shaped like an answer
 * produced by another.
 *
 * The contract is intentionally conservative. A lexically safe query is not a
 * semantically safe one; the port carries no privilege, and the four security gates
 * (boundary allow-list, lexical guard, execution constraints, presentation numeric
 * gate) are the layers that keep a read-only promise. Nothing here rewrites a query.
 */
import { toNl2ChartsError } from './errors.js';
import type { ErrorCode } from './errors.js';

/**
 * The closed set of result shapes a graph query can produce.
 *
 * The kind is decided from the *observed* execution result, not from the generator's
 * declared `expectedKind`: a declared TABLE that executes to zero rows is an EMPTY
 * refusal, never a fabricated table. SERIES and GRAPH render an image; the other four
 * render a text card.
 */
export const RESULT_KINDS = ['BOOLEAN', 'GRAPH', 'SCALAR', 'SERIES', 'TABLE', 'EMPTY'] as const;
export type ResultKind = (typeof RESULT_KINDS)[number];

/** Whether a kind renders a real image (`SERIES`/`GRAPH`) rather than a text card. */
export function isImageKind(kind: ResultKind): boolean {
  return kind === 'SERIES' || kind === 'GRAPH';
}

/** The fixed semirings a graph-algebra executor may evaluate over. */
export const FIXED_SEMIRINGS = ['LOR_LAND', 'MIN_PLUS', 'PLUS_TIMES'] as const;
export type FixedSemiring = (typeof FIXED_SEMIRINGS)[number];

/**
 * A semiring as a pure value object: `(zero, one, mul, add)`. `mul` distributes over
 * `add`, `zero` annihilates `mul` and `one` is neutral for it. Kept as values rather
 * than methods so a semiring is data a caller can register and a test can compare.
 */
export interface Semiring<T> {
  readonly name: string;
  readonly zero: T;
  readonly one: T;
  readonly mul: (left: T, right: T) => T;
  readonly add: (left: T, right: T) => T;
}

/**
 * What a list-valued column holds.
 *
 * Three cases rather than the release's five spellings (`int`, `float`, `str`, `bool`, `date`): the
 * question this answers is what the *store* holds, and the loader writes those five as `INT64`,
 * `DOUBLE`, `BOOL`, `STRING` and `STRING`. A date arrives as a string because the archive stores
 * one, and naming it a fourth kind would be describing the release's vocabulary rather than the
 * table a query runs against.
 */
export type SchemaListElement = 'number' | 'string' | 'boolean';

/** A property of a graph schema. `numeric` marks the measures a generator may aggregate. */
export interface SchemaProperty {
  readonly name: string;
  readonly numeric: boolean;
  readonly aliases?: readonly string[];
  /**
   * The element kind of a list-valued column, when the column is one. Presence is the fact.
   *
   * A list is a third thing beside a number and a string, and a schema that cannot say so leaves
   * two readers guessing in opposite directions: the prompt wrote `owners STRING` for a column the
   * store holds as `STRING[]`, and a model told `STRING` writes `owners CONTAINS 'x'` — which the
   * engine answers with no rows rather than with an error, because `CONTAINS` on a list is false.
   *
   * The element kind is carried rather than a bare flag because a `.len()` on a list of numbers and
   * a `CONTAINS` on a list of strings are different questions, and a field that flattened the two
   * would put a false type back into the one artefact whose job is to be true.
   *
   * Absent for every scalar column, and for every hand-written schema — which is what keeps a rule
   * that reads this fact from firing on a deployment that never mentioned a list.
   */
  readonly list?: SchemaListElement;
  /**
   * Whether every declaration of this column is a date.
   *
   * The released spellings carry `date` beside `int`/`float`/`str`/`bool`, and a query written
   * against a date column usually wants `.year` rather than the whole timestamp. The store keeps
   * the column as a string, so the boolean cannot be inferred from the value the way `numeric`
   * can; it has to come from the schema. Presence is the fact, like `list`: absent means "not
   * known to be a date", which is what keeps a hand-written vocabulary from being rewritten.
   */
  readonly date?: boolean;
  /**
   * The labels this property actually appears on, when the schema knows.
   *
   * Absent means "every label", which is what a hand-written schema usually means. A schema read
   * off a fixture can do better, and the difference matters to a prompt: a model told that `Post`
   * has a `firstName` column will write a query about a column that does not exist, and the
   * engine's answer is a binder error about a table rather than about the prompt that misled it.
   */
  readonly labels?: readonly string[];
}

/**
 * A schema word as a Cypher identifier: always backtick-quoted.
 *
 * This is the contract between the two vocabularies in the system — the one a caller wrote into
 * their schema and the one the Cypher grammar fixes — and it is one function rather than two
 * because the generator and the fixture loader must agree: a query is only executable if the
 * fixture's tables were named the same way.
 *
 * Quoting *always*, not only when needed, is the deliberate part. A rule of the form "quote unless
 * the word looks ordinary" needs a complete list of reserved words to be correct, and the list
 * belongs to the engine version rather than to this library: `order` reads as an ordinary column
 * name and is a parser error in Kuzu 0.11.3. Measured, unquoted:
 *
 *     Parser exception: mismatched input 'order' expecting PRIMARY (line: 1, offset: 61)
 *
 * Two names are refused rather than quoted. An empty name is not an identifier; and Kuzu has no
 * escape for a backtick inside one — `Weird``Name` creates a table whose name contains the doubled
 * backticks, so a quoter emitting it would be naming something the caller did not write.
 */
export function quoteCypherIdentifier(name: string): string {
  if (name.length === 0) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a Cypher identifier cannot be empty');
  }
  if (name.includes('`')) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `a Cypher identifier cannot contain a backtick: ${name}`, undefined, {
      identifier: name,
    });
  }
  return `\`${name}\``;
}

/**
 * One relationship type and the labels it actually connects.
 *
 * A relationship type's name does not say where it may be used, and a prompt that guesses is a
 * prompt that lies: until round 292 the generated DDL wrote every edge as running between the
 * first two labels of the schema, so `KNOWS` was described as `FROM Place TO Place` in a fixture
 * where it only ever connects two persons. A model that reads that writes a query the binder
 * rejects, and the rejection names the table rather than the prompt that misled it.
 */
export interface RelationshipEnd {
  readonly type: string;
  readonly from: string;
  readonly to: string;
}

/**
 * A column a relationship carries, and whether the store holds numbers there.
 *
 * A relationship is not only a name. CypherBench's `nba` graph puts `start_year` and `end_year` on
 * every `playsFor` edge, and a third of its questions are time-scoped because of it: "which team did
 * Robert Reid play for in 1983" is answerable only through the edge's own column. The released
 * schema declares those columns; a reader that dropped them left the prompt saying
 * `CREATE REL TABLE playsFor(FROM Player TO Team)` — a true statement about which types connect
 * which labels, and a false one about what the edge holds.
 *
 * It is a list per type rather than a map keyed by type because the DDL is written per type and the
 * order is the schema's own: two orders of one set of columns produce two prompts, and a reading is
 * only comparable with one produced under the prompt it was measured on.
 */
export interface RelationshipProperty {
  readonly type: string;
  readonly name: string;
  readonly numeric: boolean;
}

/** The vocabulary a Cypher generator may use. Nothing outside it may be emitted. */
export interface GraphSchema {
  readonly name: string;
  readonly labels: readonly string[];
  readonly relationshipTypes: readonly string[];
  readonly properties: readonly SchemaProperty[];
  /**
   * Where each relationship type runs, when the schema knows.
   *
   * Absent for a hand-written schema, which usually declares a vocabulary rather than a dataset.
   * A schema read off a fixture can do better, and a prompt that cannot name the ends says `*`
   * rather than inventing a pair — the same rule `SchemaProperty.labels` follows for columns.
   */
  readonly relationshipEnds?: readonly RelationshipEnd[];
  /**
   * The columns each relationship type carries, when the schema knows.
   *
   * Absent rather than empty when nothing declares them: a schema that says nothing about an edge's
   * columns is not a schema that says the edge has none, and the prompt writes the two differently
   * (no columns at all versus a claim that the edge is bare).
   */
  readonly relationshipProperties?: readonly RelationshipProperty[];
  /**
   * The properties that address a row rather than describe it, when the schema knows.
   *
   * A business identifier — LDBC's `pid` — is how the store finds a node and how one node is told
   * from another. It is not usually what a question about the node asks for: "which persons know
   * someone who studied in Tallinn" wants the names, and a `pid` beside them is an address printed
   * on the answer. Declaring the identifier is what lets the pipeline tell those two apart without
   * guessing from a column's name, which would be a second, weaker copy of the schema.
   *
   * Absent for a hand-written schema that does not distinguish the two, which is the honest state
   * of a vocabulary: nothing is known to be an address, so nothing is treated as one.
   */
  readonly identifierProperties?: readonly string[];
}

/** One place a store found a value: a label, and the column on it. */
export interface ValueOwner {
  readonly label: string;
  readonly property: string;
}

/**
 * The case a value is compared under when the exact spelling found nothing.
 *
 * One function rather than two, for the reason `columnKey` gives: the side that builds the index
 * (`node`, from a scan) and the side that reads it (`ai`, deciding whether a constant is a value the
 * store holds) must fold the same way, and a second `toLowerCase()` call in the other module is a
 * fold that agrees until one of them changes.
 *
 * It is deliberately not a locale-aware fold. A store's values are bytes, the question's words are
 * bytes, and a locale fold would make the answer depend on the machine that read it — the one thing
 * a reading may not do. Folding only ever *finds* a candidate; the text written back is the store's
 * own spelling, so a fold that misses costs a rewrite, never a wrong answer.
 */
export function foldValue(value: string): string {
  return value.toLowerCase();
}

/**
 * What a store answers about the values in its columns, built once and read many times.
 *
 * This is the other half of a schema, and the half a prompt cannot carry. A schema says `Director`
 * has a `fullName`; only the store says that `'Mira Kestrel'` is a `Director.fullName` and not an
 * `Actor.stageName`. A generator that reads a name out of a question has to map it onto a label,
 * and without this it maps it with the model's own prior — which is how "Mira Kestrel" became an
 * actor in every one of fifteen samples.
 *
 * `capped` names the columns whose read hit a limit. It is not an optimisation detail: a value
 * missing from a column that was read whole is a value that is not there, and a value missing from
 * a column that was read in part is a value nobody has looked for yet. Only the first is evidence,
 * and a caller that dropped the distinction would rewrite on the strength of what it never read.
 *
 * `spelled` is the same scan read the other way: `foldValue` of a value, and the exact texts the
 * store holds under it. A question says "Shooting Guard" and the store holds `'shooting guard'`;
 * that is not a value the store lacks, it is the same value in the store's own spelling, and which
 * of the two a database compares equal is a fact about the database. Two spellings under one fold
 * are two values — 'Apple' and 'apple' can both be in a column — so a caller that rewrites must
 * refuse the ambiguous case rather than pick the first.
 */
export interface ValueOwners {
  readonly at: ReadonlyMap<string, readonly ValueOwner[]>;
  readonly spelled: ReadonlyMap<string, readonly string[]>;
  readonly capped: ReadonlySet<string>;
}

/**
 * The name a column goes by in `ValueOwners.capped`.
 *
 * One function rather than two spellings: the side that writes the key (`node`, from a scan) and
 * the side that reads it (`ai`, deciding whether a scan is evidence) must agree on the string, and
 * a `${label}.${property}` written in both places is a key that agrees until one of them changes.
 */
export function columnKey(label: string, property: string): string {
  return `${label}.${property}`;
}

/**
 * One individual a question may name, with the label a person would use for it.
 *
 * The label is not decoration. A SPARQL question that says "Inception" has to become
 * `<http://ex/film_Inception>`, and no reader — human or model — can derive that IRI from the word:
 * the mapping is data. A schema that carries the IRI alone carries the half of the fact that cannot
 * be guessed.
 */
export interface OntologyEntity {
  readonly iri: string;
  readonly label: string;
}

/**
 * A predicate, with the classes it runs between when the store knows them.
 *
 * A predicate name does not say what it connects, and a model that guesses writes
 * `?person <birthPlace> <country_UK>` where the data has a city in between: the query runs, returns
 * nothing, and the reading counts a refusal as the model failing to answer. The classes are the
 * same fact for a predicate that `SchemaProperty.labels` is for a column.
 */
export interface OntologyPredicate extends SchemaProperty {
  /** The classes this predicate has been seen on as a subject, when the store knows. */
  readonly from?: readonly string[];
  /** The classes it has been seen to reach, when it reaches a named individual rather than a literal. */
  readonly to?: readonly string[];
  /**
   * Lexical spellings the store holds for this predicate, when a caller profiled them.
   *
   * The same fact `ValueOwners` carries for a Cypher store, stated for a triple store: a filter's
   * literal has to be a spelling the data uses, and no amount of grammar knowledge derives `"SUI"`
   * from the word Switzerland. Measured on Spider4SPARQL: the description that listed values per
   * property answered 46 more questions than one of the same classes and predicates without them.
   *
   * Absent means "not profiled", which is what every hand-written ontology means. A caller caps the
   * list, because the schema is a prompt and a free-text column has more spellings than one holds.
   */
  readonly values?: readonly string[];
}

/** The vocabulary a SPARQL generator may use: classes, predicates and entities. */
export interface OntologySchema {
  readonly name: string;
  readonly classes: readonly string[];
  readonly predicates: readonly OntologyPredicate[];
  /**
   * Individuals, for a store that can enumerate them.
   *
   * Optional because the common deployment cannot: DBpedia has four hundred million subjects, and a
   * caller that had to list them to construct a schema would have no schema. A store that can
   * enumerate a bounded set should, because a question naming an individual is unanswerable without
   * it — that is what the first SPARQL reading measured, and why its exact questions all returned
   * nothing.
   */
  readonly entities?: readonly OntologyEntity[];
}

/** A generated Cypher query plus the intent and the kind the generator expects to observe. */
export interface CypherPlan {
  readonly dialect: 'cypher';
  readonly query: string;
  readonly intent: string;
  readonly expectedKind: ResultKind;
  readonly slots: Readonly<Record<string, string>>;
}

/** A generated SPARQL query plus the intent and the kind the generator expects to observe. */
export interface SparqlPlan {
  readonly dialect: 'sparql';
  readonly query: string;
  readonly intent: string;
  readonly expectedKind: ResultKind;
  readonly slots: Readonly<Record<string, string>>;
}

/** Either plan; the dialect discriminates which port executes it. */
export type GraphPlan = CypherPlan | SparqlPlan;

/**
 * The normalized result envelope every backend must produce.
 *
 * `form` names the wire shape a decoder read (e.g. `rows`, `records`, `graph`); the
 * rest is the common projection. `sidecar` carries routing and generation metadata off
 * the top level so a decoder never has to pollute the rows to report how it read them.
 */
export interface ResultEnvelope {
  readonly form: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly entities?: readonly string[];
  readonly triples?: readonly (readonly [string, string, string])[];
  readonly stats?: Readonly<Record<string, number>>;
  /**
   * The rewrites that edited the statement, by mechanism, in the order they ran.
   *
   * Absent when the statement is the generator's own. A rewrite is a fact about the text that ran
   * rather than about the question, and the text is already edited by the time an answer exists —
   * so this is the only place a reader can learn that the `IN` was the rewrite's and not the
   * model's, or that a question passed *because* a mechanism fired on it.
   */
  readonly rewrites?: readonly string[];
  readonly sidecar?: Readonly<Record<string, unknown>>;
}

/**
 * The engine a graph answer is executed against.
 *
 * Exactly the members the pipeline reads, so a controlled-subset executor, an embedded
 * engine and a remote adapter are interchangeable. A port carries no privilege of its
 * own; a read-only account, a row cap and a timeout live at the execution boundary.
 */
export interface GraphDbPort {
  readonly name: string;
  readonly schema: GraphSchema;
  cypher(query: string): Promise<ResultEnvelope>;
}

/** The ontology port: the SPARQL counterpart of {@link GraphDbPort}. */
export interface OntologyDbPort {
  readonly name: string;
  readonly schema: OntologySchema;
  sparql(query: string): Promise<ResultEnvelope>;
}

/** A named decision rule that produced a classification, so a reading can be replayed. */
export interface Classification {
  readonly kind: ResultKind;
  readonly rule: string;
}

/** The two terminal states of an answer. A refusal is an answer, not an exception. */
export const ANSWER_STATUSES = ['OK', 'REJECTED'] as const;
export type AnswerStatus = (typeof ANSWER_STATUSES)[number];

/**
 * Evidence attached to every answer, so a reading can be replayed rather than trusted.
 *
 * `declaredKind` and `kindFromObservation` are kept apart on purpose: the generator
 * declares what it expects, the classification reads what came back, and an answer whose
 * two kinds disagree is the one case where the pipeline did not do what it said. Collapsing
 * them into one field would make that disagreement unrepresentable.
 *
 * Everything a refusal never reached is optional: a question the generator refused has no
 * query, no rule and no row count, and a required field filled with `''` would be a
 * statement about an execution that never happened.
 */
export interface AnswerEvidence {
  readonly question: string;
  readonly backend: string;
  readonly query?: string;
  readonly intent?: string;
  readonly generatorRule?: string;
  readonly classifyRule?: string;
  readonly declaredKind?: ResultKind;
  readonly kindFromObservation?: ResultKind;
  readonly rowCount?: number;
  readonly truncated?: boolean;
  /**
   * Where the statement came from, and what a model cost when it wrote it.
   *
   * The two are one field because a reading that says "an LLM answered" without saying what it
   * spent is the reading this repository keeps having to reconstruct. `rule` means the
   * deterministic generator placed the question and no call was made; the token counts are then
   * absent rather than zero, because zero would claim a call that never happened.
   */
  readonly generation?: {
    readonly source: 'rule' | 'llm';
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    /**
     * Prompt tokens the endpoint served from its own prefix cache, when it reported them.
     *
     * The second sample of a question sends the first sample's prompt again, so on a multi-sample
     * reading most of the prompt column is a hit and a bill computed from `promptTokens` alone is an
     * upper bound. This is the fact that bound was hiding; `promptTokens` stays the total, so a
     * reader who does not care about caching is not asked to add two numbers.
     */
    readonly cachedPromptTokens?: number;
  };
  /**
   * Whether a statement that returned nothing was given a second turn, and whether that turn
   * produced an answer.
   *
   * Absent when no turn was taken. `fired` with `recovered: false` is the column that prices a
   * mechanism that did not help: a reading that only counted the recoveries would make a turn that
   * fires on every empty result look free.
   */
  readonly retry?: { readonly fired: boolean; readonly recovered: boolean };
  /**
   * The rewrites that edited the statement, by mechanism, in the order they ran.
   *
   * Absent when the statement is the generator's own. A rewrite is a fact about the text that ran
   * rather than about the question, and the text is already edited by the time an answer exists —
   * so this is the only place a reader can learn that the `IN` was the rewrite's and not the
   * model's, or that a question passed *because* a mechanism fired on it.
   */
  readonly rewrites?: readonly string[];
  /**
   * The names an empty answer wrote that the schema does not hold, and the spelling it gives them.
   *
   * Present only when the repair ran *and* the statement it produced returned rows, so an entry here
   * is a question that would otherwise have been refused as empty. The names are whole IRIs rather
   * than local parts, because what a reading needs to know is which convention the model used — the
   * published ontology's `…/concert#concert` or the graph's `…/concert` — and a local part cannot
   * tell the two apart.
   */
  readonly vocabularyRepair?: readonly { readonly from: string; readonly to: string }[];
  readonly sidecar?: Readonly<Record<string, unknown>>;
}

/** The part of an answer both states share: what was asked, where, and what it reads as. */
export interface GraphAnswerBase {
  readonly question: string;
  readonly backend: string;
  readonly text: string;
  readonly evidence: AnswerEvidence;
}

/** An executed answer. `kind` here is the observed kind, never the declared one. */
export interface GraphAnswerOk extends GraphAnswerBase {
  readonly status: 'OK';
  readonly query: string;
  readonly kind: ResultKind;
  readonly image?: string;
}

/**
 * A named refusal. `kind` is present only when the result was observed to be empty — the
 * one refusal the pipeline made after executing, and therefore the only one it has a
 * shape to report.
 */
export interface GraphAnswerRefused extends GraphAnswerBase {
  readonly status: 'REJECTED';
  readonly errorCode: ErrorCode;
  readonly query?: string;
  readonly kind?: ResultKind;
}

/**
 * The single value `ask()` returns: a union of answered and refused, so a caller that
 * reads `kind` has already proven the answer was executed.
 */
export type GraphAnswer = GraphAnswerOk | GraphAnswerRefused;

/**
 * The port shape guard: a port must be exactly `{ name, schema, cypher }` or
 * `{ name, schema, sparql }`. Returning the missing members lets a caller refuse a
 * malformed port with a named code instead of failing on `undefined.query`.
 */
export function portShapeProblems(port: unknown): readonly string[] {
  if (typeof port !== 'object' || port === null) return ['port is not an object'];
  const record = port as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof record['name'] !== 'string' || record['name'].length === 0) problems.push('name');
  if (typeof record['schema'] !== 'object' || record['schema'] === null) problems.push('schema');
  const hasCypher = typeof record['cypher'] === 'function';
  const hasSparql = typeof record['sparql'] === 'function';
  if (hasCypher === hasSparql) problems.push('exactly one of cypher/sparql');
  return problems;
}
