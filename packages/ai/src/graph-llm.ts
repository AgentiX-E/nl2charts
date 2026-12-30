/**
 * The delegated generator: a model writes the query the rule table could not place.
 *
 * Two facts about this module are the whole design.
 *
 * 1. **It never executes.** A plan is a proposal; the engine's gates and the classifier are what
 *    make it an answer. So the only checks here are the ones a bad string would waste a round trip
 *    on: it must be one statement, it must be read-only, and its declared kind must be a kind the
 *    classifier can observe. Vocabulary is left to the engine's binder, which names the missing
 *    table — a text-level word list here would be a second, weaker copy of the schema.
 * 2. **It is a provider, not a vendor.** `LlmProvider` is the contract, so the same generator
 *    serves a reasoning model and a chat model, and a deployment can inject either.
 *
 * The prompt is deliberately small: a DDL line per table plus one instruction. Measured against
 * the LDBC corpus, the full-schema arm is what this repository can afford to send on every
 * question the rule table refuses, and the pruned-schema arm is the ablation that says whether
 * the tokens bought anything.
 */
import { createCallbackRuntime, isNl2ChartsError, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { RESULT_KINDS, quoteCypherIdentifier } from '@agentix-e/nl2charts-spec';
import type {
  Dimensions,
  ExecutionStage,
  GraphPlan,
  GraphSchema,
  ObservabilityOptions,
  OntologySchema,
  PipelineCallbacks,
  RelationshipEnd,
  ResultKind,
  SchemaListElement,
} from '@agentix-e/nl2charts-spec';
import { emptyTurnMessages } from './empty.js';
import type { LlmMessage } from './provider.js';
import { pruneSchema } from './graph-prune.js';
import { renderPathBlock } from './graph-paths.js';
import { regroupByNode } from './graph-group.js';
import { regroupByAggregate } from './sparql-group.js';
import { repairCypherArrows } from './graph-repair.js';
import { trimUnaskedColumns } from './graph-columns.js';
import { relinkCypherLiterals } from './graph-link.js';
import { repairCypherQuoting } from './graph-repair.js';
import type { ValueOwners } from './graph-link.js';
import { listColumnsOf, rewriteListMembership, unwrapListProjection } from './graph-list.js';
import { applyClauseRewrites, clauseVocabularyOf } from './graph-clause.js';
import type { LlmProvider, LlmResponse, LlmUsage } from './provider.js';
import { observedComplete } from './observe.js';

/** The two dialects a delegated plan can be written in. */
export type DelegatedDialect = 'cypher' | 'sparql';

/**
 * How a Cypher relationship is written in the prompt: as the DDL that creates it, or as the pattern
 * the answer must contain.
 *
 * Both state the same two facts — the type's name and its direction — and neither is a guess. They
 * differ in how many steps a reader needs to get from the statement to the query: `FROM Comment TO
 * Person` has to be re-arranged into `(:Person)<-[:commentHasCreator]-(:Comment)`, while
 * `(:Comment)-[:commentHasCreator]->(:Person)` is the thing to write, already written.
 *
 * Round 293 measured why this is a question worth asking rather than a matter of taste: three of the
 * four Cypher questions the model missed were direction errors on the two `*HasCreator`
 * relationships, written backwards against a DDL line that said `FROM Post TO Person` in as many
 * words. A statement a reader can copy cannot be misread the way a statement a reader must
 * translate can. Which of the two actually costs fewer mistakes is measured, not assumed: the
 * `llm-pattern` arm is the same corpus and the same model with only this line changed.
 */
export type RelationshipForm = 'ddl' | 'pattern';

/**
 * What the prompt says about where a relationship row stores its link.
 *
 * `'unstated'` shows `CREATE REL TABLE t(FROM Post TO Person)` and leaves the reader to decide what
 * the direction means. `'stored'` adds one sentence saying the `FROM` row is the row that holds the
 * link — a fact about the storage model, true of every schema, and the one thing three rounds of
 * direction errors had in common. It is a *statement*, not a hint: whether a model acts on it is
 * measured by the `llm-stated` arm, and the default only moves if the arm wins.
 *
 * Cypher only, because the fact is about relationship tables. Asking for it on SPARQL is refused
 * rather than ignored: a prompt describing a table the store does not have is the false statement
 * this prompt has been cleaned of for three rounds.
 */
export type RelationshipDirection = 'unstated' | 'stored';

/**
 * What the prompt says about which columns to project.
 *
 * `'unstated'` says nothing and lets the model choose. `'asked'` states that a column the question
 * did not name is an extra column — which is the difference between "the persons" and "the persons,
 * with their identifiers", the shape that costs a correct answer one point under a comparison that
 * will not accept `RETURN *`. Dialect-agnostic: a projection is a projection in both.
 */
export type Projection = 'unstated' | 'asked';

export interface GraphLlmOptions {
  readonly provider: LlmProvider;
  /** Ceiling for the reply. A query is a few hundred tokens; a reasoning model needs more. */
  readonly maxTokens?: number;
  readonly temperature?: number | null;
  /**
   * Whether to ask for the schema's own words only, i.e. to carry the DDL in the prompt.
   *
   * Off is the ablation arm: the model sees the question and nothing else. It exists because
   * "the schema helped" is a claim that has to be measured on the same corpus, not assumed from
   * the fact that a schema is obviously useful.
   */
  readonly withSchema?: boolean;
  /**
   * Whether to prune the schema to the vocabulary the question reaches before writing the prompt.
   *
   * **On by default since round 292, because it was measured.** On the twenty-question SPARQL
   * corpus the pruned prompt scored 20/20 and the full one 20/20 — the same answers for 7,727
   * prompt tokens instead of 26,532, ¥0.025 instead of ¥0.062. The arm that showed the earlier
   * version of this rule losing three questions was measuring something else: those three were
   * questions about a chain the prompt never described, and the ranges fixed them, not the
   * individual list.
   *
   * `false` is still the ablation: it is what the `llm` arm runs, and it is the arm a deployment
   * wants when its schema is a vocabulary rather than a dataset (nothing to prune). See
   * `graph-prune.ts` for what is pruned, where it is refused, and the two rules that keep it safe.
   */
  readonly prune?: boolean;
  /**
   * How relationships are spelled in the Cypher prompt. Defaults to `ddl`.
   *
   * A product default is only ever set from a reading, so this one is `ddl` until the `llm-pattern`
   * arm has been scored against `llm` on the same twenty questions. Asking for the form explicitly
   * is what lets the two arms be different things; a runner that inherited the default would
   * measure one arm twice under two names.
   */
  readonly relationshipForm?: RelationshipForm;
  /** Defaults to `'unstated'`. Cypher only; refused on SPARQL. See `RelationshipDirection`. */
  readonly relationshipDirection?: RelationshipDirection;
  /** Defaults to `'unstated'`. See `Projection`. */
  readonly projection?: Projection;
  /**
   * Whether a plan's arrows are checked against the ends the schema declares. **On by default
   * since round 294, because it was measured.**
   *
   * `'arrows'` flips a relationship whose direction the store cannot have — see `graph-repair.ts`
   * for what that means and what it refuses to guess. Three samples per arm on the twenty LDBC
   * questions: **18.67 with the repair against 16.67 without**, at the same token cost and with no
   * second call, because the repair edits the statement rather than asking for another one.
   *
   * The aggregate difference is two questions, and one sigma on this corpus is 1.8, so the number
   * alone would not settle it. What settles it is that the two questions it fixes were fixed
   * *mechanically*: the prompt bytes were identical and only the executed statement changed.
   *
   * - `bool-justine-safari-post` wrote the reversed arrow in fifteen samples out of fifteen across
   *   the five arms without the repair, and the repaired arm flipped it in six out of six.
   * - `exact-long-comments-alfredo` wrote it in twelve of fifteen; the three that passed were one
   *   sample that guessed the direction right and two that reached for the undirected
   *   `-[:commentHasCreator]-`, which binds either way and is the same answer the repair computes.
   *   A habit that works two times in three is not a mechanism, and the repair makes it one.
   *
   * Sampling noise cannot turn twelve of fifteen into three of three on identical input, and the
   * remaining spread in the mean comes from other questions being flaky, not from this being
   * uncertain.
   *
   * `'none'` is the ablation and is what the `llm` arm runs.
   */
  readonly repair?: 'none' | 'arrows';
  /**
   * Whether a plan's projection drops identifier columns the question did not ask for. **On by
   * default since round 295, because it was measured.**
   *
   * `hop-johansson-knows-tallinn-graduate` was the last Cypher question no arm passed, in nine
   * samples out of nine: the model wrote the gold query's four hops, filter and row, and added
   * `p1.pid` to the projection. See `graph-columns.ts` for why the rule is structural and what it
   * refuses to touch.
   *
   * Three samples per arm on the same twenty questions: **20/20 with the trim against 19/20
   * without** (19, 19, 19), at the same prompt bytes and the same token count. The evidence is
   * mechanical rather than statistical: the two queries are byte-identical except for `p1.pid`,
   * so the pass is the column and nothing else. `false` is the ablation and is what the `llm`
   * and `llm-repair` arms run.
   */
  readonly trimIdentifiers?: boolean;
  /**
   * Where the store holds each value, when the caller has read it. Its presence is the switch.
   *
   * The two rewrites above read what the *schema* declares; this one reads what the *store* holds,
   * and no prompt can carry it. Round 308 measured the cost of not having it: on the second graph,
   * "the country where Mira Kestrel was born" was written as `(a:Actor) ... a.stageName` in fifteen
   * samples out of fifteen, and she is a `Director` whose name sits in `fullName`.
   *
   * A separate flag would be a second way to configure one thing, and the ways it could disagree
   * with the index are all silent — an index passed with the repair off, or a flag on with no
   * index, both report "nothing to relink" and look like a measured negative. Presence is the
   * switch, and `node`'s `valueOwnersOf` is what builds it from the same store the query runs on.
   *
   * It may also be a reader rather than a value, and that is the form a deployment wants: reading
   * every text column is a scan whose cost depends on the store, so a caller that can build one
   * says how and lets the generator decide when. The result is kept for the life of the generator,
   * so a thousand questions cost one scan — the first call pays, and the rest read the same map.
   */
  readonly valueOwners?: ValueOwners | (() => Promise<ValueOwners>);
  /**
   * Whether a projection that groups by a node's property is regrouped by the node. **Off by
   * default**, because the arm that measures it has not run yet.
   *
   * `RETURN p.name, COUNT(DISTINCT t)` and `WITH n, count(...) AS num RETURN n.name, num` traverse
   * the same graph, return the same columns and agree on every player whose name is unique; they
   * disagree by one row for every name two players share. Eight of the fifteen `structure` residuals
   * on `nba` that walk the human query's edges are this shape, and the rule rewrites 22 of the 69
   * residuals in all. See `graph-group.ts` for the rule and for what it declines to touch.
   */
  readonly groupByNode?: boolean;
  /**
   * Whether a list column's value is spelled as a list in the DDL. **Off by default**, because the
   * arm that measures it has not run yet.
   *
   * The DDL writer knew two types, so `owners` — a `list[str]` in the release — was written
   * `owners STRING`. A model told the column is a string writes `t.owners CONTAINS 'Joe Lacob'` and
   * `RETURN DISTINCT t.owners`, which are the two shapes the nine `nba` residuals in this family
   * have. `CONTAINS` on a list is not an error in Kuzu; it is false, so the statement runs and
   * returns nothing.
   *
   * This is the root-cause fix and `listColumns` is the guarantee: a prompt that says `STRING[]`
   * asks the model to get it right, and a rewrite gets it right whether or not the model did. They
   * are separate flags so the two can be priced apart; see `graph-list.ts`.
   */
  readonly listTypes?: boolean;
  /**
   * Worked examples to show beside the question, retrieved by the caller.
   *
   * A function rather than a list, because the list depends on the question: the caller is a
   * retriever over a corpus this package does not have, and passing the whole corpus in would make
   * every deployment pay for a decision it never makes. Returning `[]` is not a neutral variant of
   * returning nothing — it is the same bytes, which is what lets an empty retrieval be measured as
   * "no change" rather than as a new prompt.
   *
   * An example is a fact about the schema, so it is only admissible when it was answered against
   * the same schema; the product cannot check that, which is why the block's heading says what the
   * examples are rather than leaving a reader to infer it.
   */
  readonly exemplars?: (question: string) => readonly GraphExample[];

  /**
   * A sentence shown above the examples when they are *not* from this schema.
   *
   * The heading below claims "same schema", and a claim in a prompt is either true or it is a lie
   * the model is asked to reason from. A caller that retrieved across schemas — because it renamed
   * every name in the block, as `eval/graph/mask.ts` does — says so here, and the heading stops
   * claiming what is no longer the case. Absent, nothing changes: the bytes of every arm that shows
   * same-schema examples are the bytes it showed before this option existed.
   */
  readonly exemplarNote?: string;
  /**
   * Whether a list column is read as one, by rewriting the two shapes that are not. **Off by
   * default**, for the same reason.
   *
   * `x.p CONTAINS 'k'` becomes `'k' IN x.p`, and `RETURN [DISTINCT] x.p` becomes
   * `WITH [DISTINCT] x UNWIND x.p AS _u RETURN [DISTINCT] _u`. Both are text edits, so the prompt
   * bytes and the token count are identical to the arm this extends — the `llm-list` arm is
   * `llm-node` plus these two rules and nothing else. See `graph-list.ts` for what they refuse.
   */
  readonly listColumns?: boolean;
  /**
   * Whether the deterministic clause normaliser rewrites the generated statement. **Off by
   * default**, because the arm that measures it is the only place it is turned on.
   *
   * Round 389 pre-registered the pipeline and round 390 replayed it twice over the frozen
   * 2,348-question reading: 44 questions won, 5 lost, net +39 (exact McNemar p = 7.60e-9), with
   * zero model calls and identical outcomes on both replays. Each rewrite is closed-form from the
   * statement, the question and the schema — see `graph-clause.ts` for the seven rules and what
   * each refuses to touch. It edits the text after the model's reply, so the prompt bytes and the
   * token count are unchanged.
   */
  readonly clauseNormaliser?: boolean;
  /**
   * Whether a literal the store holds nowhere is fitted to the value the column holds one word
   * away. **Off by default**, for the reason every rewrite here is.
   *
   * The difference from `listColumns` is that this one is not always available: it needs
   * `valueOwners`, because "one word away" is a question only the store can answer. It is also the
   * only rewrite that can *change which entity a question names* — so it refuses whenever the
   * column has two answers, and reports itself apart (`resolved`) from a move and a respelling.
   * See `graph-link.ts` for the two justifications a differing word must have.
   */
  readonly resolveValues?: boolean;
  /**
   * Whether the prompt lists the schema's directed two-hop relationship paths after the DDL.
   * **Off by default**, because the arm that measures it is the only place it is turned on.
   *
   * Round 386 priced the block over the released 2,348-question CypherBench corpus: at the cap of
   * six paths it is at most 575 characters, covers 254 questions and 39 of their current failures,
   * against a +1.0pp bar of 24 net wins. The block is a set of schema facts — each chain composes
   * two declared endpoints — and carries no question or gold text. A store with no two-hop chain
   * (every relationship leaving a leaf label) contributes no block and no bytes. Refused on SPARQL:
   * an ontology has no FROM/TO relationship endpoints to compose.
   */
  readonly pathBlock?: boolean;
  /**
   * Real-time events for the generator's own calls and rewrites.
   *
   * The SQL and graph askers accept their own `observability`, and a host that builds the
   * generator directly — as `askGraph` does through `GraphToolOptions.observability` — passes
   * this here so the `llm` event for each generated statement is reported beside the asker's
   * `plan`/`execute`/`classify` stages.
   */
  readonly observability?: ObservabilityOptions;
  /** Pipeline node callbacks for the generate/repair node and the trace lifecycle. */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions attached to every event and node of this generator. */
  readonly dimensions?: Dimensions;
}

/** A plan and what it cost, kept together so a caller cannot report one without the other. */
export interface DelegatedPlan {
  readonly plan: GraphPlan;
  /** Absent when the endpoint did not report usage — which is not the same fact as zero. */
  readonly usage?: LlmUsage;
  readonly prompt: string;
  /**
   * What the model wrote, so a later turn can show it back to the model.
   *
   * The empty-result turn is a conversation, and this is the assistant half of it. Not recorded on
   * an answer: it is the model's words, and the statement it carries is already there. Optional
   * because a turn needs it and nothing else does: an implementation that cannot say what it wrote
   * simply has no empty-result turn, which is a smaller failure than an assistant message invented
   * from the statement.
   */
  readonly reply?: string;
  /** What the rewrite changed, when one ran. Absent means the plan is the model's own. */
  readonly repaired?: readonly string[];
  /** The identifier columns the projection dropped, when one ran. Absent means none were dropped. */
  readonly trimmed?: readonly string[];
  /** The constants the store moved to another label, when it moved any. Absent means none. */
  readonly linked?: readonly string[];
  /** The constants the store spelled differently, when it respelled any. Absent means none. */
  readonly recased?: readonly string[];
  /**
   * The constants fitted to the value their column holds one word away, when any was. Absent means
   * none — and it is a third list rather than part of `recased` because "the store holds this text
   * under another spelling" and "the store holds a *different* text that this one names" are two
   * claims a reader has to be able to tell apart.
   */
  readonly resolved?: readonly string[];
  /** The node variables the projection was regrouped by, when it was regrouped. Absent means not. */
  readonly regrouped?: readonly string[];
  /**
   * The plain projected variables a SPARQL statement's grouping clause was written from, when the
   * clause was added. Absent means the statement already grouped or did not aggregate.
   *
   * A separate field from `regrouped` because the two are different claims: that one says the
   * projection was split into a `WITH` and a `RETURN`, this one says a clause the grammar requires
   * was missing and is now there.
   */
  readonly grouped?: readonly string[];
  /** The `var.prop` operands whose list test was respelled `IN`, when any was. Absent means none. */
  readonly members?: readonly string[];
  /** The list columns whose projection was flattened, when one was. Absent means none. */
  readonly unwound?: readonly string[];
  /** The clause rewrites that fired, in order. Absent means the normaliser changed nothing. */
  readonly normalised?: readonly string[];
  /**
   * Every rewrite that changed the statement, in the order they ran, named by mechanism.
   *
   * The per-mechanism fields above say *what* each one touched; this says *that* it ran, in one
   * list, so an artifact can attribute a question to a mechanism without re-deriving it from a
   * statement that has already been edited. Absent when the statement is the model's own.
   */
  readonly rewrites?: readonly string[];
}

export interface GraphLlmGenerator {
  /**
   * One plan, or the reasons there is none.
   *
   * `followUp` is the second turn: the first reply plus the fact that its statement returned no
   * rows. Omitted is the ordinary case — one question, one call.
   */
  plan(
    dialect: DelegatedDialect,
    question: string,
    schema: GraphSchema | OntologySchema,
    followUp?: DelegatedFollowUp,
    dialogue?: string,
  ): Promise<DelegatedPlan>;
}

/**
 * Cypher statements that write. Matched after string literals are blanked, so a value may say `create`.
 *
 * `CALL` is a write only when it calls a *procedure* — `CALL apoc.create.node(…)` writes and cannot
 * be told from `CALL db.labels()` by syntax, so the conservative side is to refuse both. A `CALL`
 * followed by a brace is a **subquery**, not a procedure call, and its body is scanned by these same
 * keywords: `CALL { CREATE … }` is refused by the `CREATE` alternative. The distinction is worth the
 * lookahead because `CALL { … UNION … }` is the released corpus's most common multi-entity shape —
 * 310 of its 2,348 questions — and refusing it scored 28 of 270 `nba` questions as the model's
 * failure when the statement was one this product had itself prompted for.
 */
const CYPHER_WRITES = /\b(?:CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|ALTER|COPY|LOAD|INSTALL|ATTACH|CALL(?!\s*\{))\b/i;
/** SPARQL update forms. `SELECT`/`ASK`/`CONSTRUCT`/`DESCRIBE` are the read forms. */
const SPARQL_WRITES = /\b(?:INSERT|DELETE|LOAD|CLEAR|DROP|CREATE|ADD|MOVE|COPY|WITH)\b/i;

/**
 * The statement with every string literal blanked.
 *
 * A write-keyword scan over the raw text is wrong in both directions: it refuses a question whose
 * value contains "create" (`WHERE t.name = 'Create'`), and — worse — it is easy to write a scan
 * that a quoted keyword slips past. Blanking literals first makes the scan a statement about
 * syntax rather than about data, which is the same distinction round 289 drew for identifiers.
 */
export function withoutLiterals(statement: string): string {
  let out = '';
  let quote: string | undefined;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index] as string;
    if (quote !== undefined) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    out += char;
  }
  return out;
}

/** The one statement in a reply, or a refusal naming what was found. */
export function singleStatement(statement: string, dialect: DelegatedDialect = 'cypher'): string {
  const trimmed = statement.trim().replace(/;+\s*$/, '');
  // Emptiness is a fact about the statement *after* the trailing punctuation is removed: `;` alone
  // is not a statement, and measuring the raw text instead let it through as an empty one.
  const bare = withoutLiterals(trimmed).trim();
  const statements = dialect === 'sparql' ? sparqlStatements(trimmed) : cypherStatements(trimmed);
  if (statements > 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a delegated query must be one statement', undefined, {
      statements,
    });
  }
  if (bare === '') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a delegated query is empty');
  }
  return trimmed;
}

/** How many statements a Cypher string holds: a `;` anywhere outside a literal ends one. */
function cypherStatements(statement: string): number {
  const inner = withoutLiterals(statement);
  return inner.includes(';') ? inner.split(';').filter((part) => part.trim() !== '').length : 1;
}

/**
 * How many statements a SPARQL string holds, counting only the semicolons outside a group pattern.
 *
 * The first version counted every `;` and refused four of twenty questions as "must be one
 * statement" — every one of them a multi-hop question, every one written with the ordinary
 * shorthand for two predicates on one subject:
 *
 *     ?film a <http://ex/Film> ; <http://ex/director> ?d ; <http://ex/name> ?name
 *
 * In SPARQL that `;` is syntax, in Cypher it only ever ends a statement, and one rule for both
 * languages refused the most idiomatic query in one of them. What separates statements is a
 * semicolon at group-pattern depth zero, which is also the position a SPARQL update could reach —
 * and an update after a query is exactly what this gate exists to stop.
 *
 * Two things are skipped, because both can contain a semicolon that is punctuation: string
 * literals, and IRIs (`<http://ex/a;b>` is a legal name). A `<` that does not begin an IRI is a
 * comparison and is left alone.
 */
function sparqlStatements(statement: string): number {
  let depth = 0;
  let count = 1;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index];
    if (char === '"' || char === "'") {
      index += 1;
      while (index < statement.length && statement[index] !== char) {
        if (statement[index] === '\\') index += 1;
        index += 1;
      }
      continue;
    }
    if (char === '<' && /^<[A-Za-z][A-Za-z0-9+.-]*:/u.test(statement.slice(index, index + 32))) {
      const close = statement.indexOf('>', index);
      index = close === -1 ? statement.length : close;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === ';' && depth === 0) count += 1;
  }
  return count;
}

/** Whether a Cypher statement is read-only, decided on syntax rather than on its values. */
export function isReadOnlyCypher(statement: string): boolean {
  return !CYPHER_WRITES.test(withoutLiterals(statement));
}

/** Whether a SPARQL statement is a query form rather than an update. */
export function isReadOnlySparql(statement: string): boolean {
  const bare = withoutLiterals(statement).trim().replace(/^(?:PREFIX\s+\S*\s*<[^>]*>\s*)+/i, '');
  if (SPARQL_WRITES.test(bare)) return false;
  return /^(?:SELECT|ASK|CONSTRUCT|DESCRIBE)\b/i.test(bare);
}

/** A kind the model declared, or a refusal: the classifier can only observe the closed set. */
function kindOf(value: unknown): ResultKind {
  if (typeof value === 'string' && (RESULT_KINDS as readonly string[]).includes(value)) return value as ResultKind;
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `a delegated plan declared an unknown kind: ${String(value)}`, undefined, {
    kind: value,
  });
}

/**
 * The JSON object in a reply.
 *
 * A model that was asked for JSON sometimes wraps it in a fence, and the fence is not a defect
 * worth refusing: the object is there, at a known depth. Anything else — a sentence, a query with
 * no kind — is refused, because the plan needs both halves and guessing the missing one would be
 * this module inventing an answer.
 */
export function jsonObjectIn(reply: string): Record<string, unknown> {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a delegated reply carried no JSON object', undefined, {
      replyLength: reply.length,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch (error) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a delegated reply was not valid JSON', error);
  }
  // A slice that begins at the first `{` and ends at the last `}` parses to an object or throws:
  // it cannot be `null`, an array or a scalar, so a shape check here would be a branch no reply
  // can reach. The refusal above is where every non-object reply lands.
  return parsed as Record<string, unknown>;
}

/** How many of a predicate's spellings a prompt shows, and how long one may be. */
const VALUES_SHOWN = 6;
const VALUE_CHARS = 24;

/**
 * The literals a predicate holds, when a caller profiled them, as a clause on its line.
 *
 * Quoted with `JSON.stringify` rather than by hand, because a value may hold the quote and the
 * backslash that a hand-written `"${value}"` would leave in the prompt as a literal the store does
 * not have. Clipped and capped, because this is a prompt and a free-text property has more
 * spellings than one holds; the count of what was left out is printed, so the block stays a true
 * statement rather than a list that silently looks complete.
 */
function spellings(values: readonly string[] | undefined): string {
  if (values === undefined || values.length === 0) return '';
  const shown = values.slice(0, VALUES_SHOWN).map((value) =>
    JSON.stringify(value.length <= VALUE_CHARS ? value : `${value.slice(0, VALUE_CHARS - 1)}…`),
  );
  const rest = values.length - shown.length;
  return ` values ${shown.join('|')}${rest === 0 ? '' : ` (+${String(rest)} more)`}`;
}

/**
 * The schema as a statement about the store, in the spelling that measured best per fact.
 *
 * Node tables are DDL, because a column list is what DDL says best and nothing else says at all.
 * Relationships are DDL `FROM a TO b` by default, which the Kuzu Text2Cypher study found to be the
 * schema form that scores best; `relationshipForm: 'pattern'` writes the same facts as the pattern
 * an answer has to contain, for the reason recorded on `RelationshipForm`.
 *
 * Every name goes through `quoteCypherIdentifier`, the same function the fixture loader uses, so
 * the prompt a model reads and the tables an engine has are spelled identically. That agreement is
 * the difference between "the model wrote the right query" and "the model wrote a query about a
 * table that does not exist".
 */
export function schemaDdl(
  schema: GraphSchema | OntologySchema,
  dialect: DelegatedDialect,
  relationshipForm: RelationshipForm = 'ddl',
  listTypes = false,
): string {
  if (dialect === 'sparql') {
    const ontology = schema as OntologySchema;
    // The range is written beside the name because a name does not say what it connects, and the
    // reading paid for the lesson: asked for films directed by people born in the United Kingdom,
    // the model wrote `?director <birthPlace> <country_UK>` — a person's birth place is a city, and
    // the country is one hop further — so the query ran, returned nothing, and the arm was scored
    // as a wrong answer. `from`/`to` are local class names because the class block above carries
    // the IRIs; a range is read at a glance, not resolved.
    const lines = ontology.predicates.map((predicate) => {
      const numeric = predicate.numeric ? ' (numeric)' : '';
      const from = predicate.from === undefined ? '' : ` from ${predicate.from.join('|')}`;
      const to = predicate.to === undefined ? '' : ` to ${predicate.to.join('|')}`;
      return `# predicate <${predicate.name}>${numeric}${from}${to}${spellings(predicate.values)}`;
    });
    // Classes before individuals, because a class is what a count without a named member needs:
    // "how many films" has no constant to match, and until round 292 the ontology had a `classes`
    // field that no caller ever filled, so the question was inexpressible and the model answered
    // it about every named individual instead — 60 rather than 16, with nothing in the prompt able
    // to say which was wrong.
    for (const iri of ontology.classes) lines.push(`# class <${iri}>`);
    // The individuals come last and only when the store declares them. Without them a question that
    // names a thing has nothing to translate the name into: the prompt says `<http://ex/population>`
    // and the question says "Beijing", and the IRI that means Beijing appears nowhere. Nine of
    // twenty questions were refused as empty for exactly this, so the label is written beside the
    // IRI — `place_Beijing` is not the word "Beijing" either, and a model cannot be expected to
    // invert a spelling that was never derived from it.
    for (const entity of ontology.entities ?? []) lines.push(`# entity <${entity.iri}> "${entity.label}"`);
    return [`# ontology ${ontology.name}`, ...lines].join('\n');
  }
  const graph = schema as GraphSchema;
  const lines: string[] = [`# graph ${graph.name}`];
  /**
   * One column, typed as the store has it.
   *
   * `listTypes` is the arm, not a style: with it off this says `STRING` for a list column, which is
   * what every reading before round 319 was taken against. On, the type is the one the loader
   * creates — `STRING[]`, `DOUBLE[]`, `BOOL[]` — because a prompt that called a list a string asked
   * the model for `CONTAINS` and for a projection of lists, and got both.
   */
  const column = (property: { name: string; numeric: boolean; list?: SchemaListElement }): string => {
    const element = listTypes ? property.list : undefined;
    const type =
      element === undefined
        ? property.numeric ? 'DOUBLE' : 'STRING'
        : element === 'number' ? 'DOUBLE[]' : element === 'boolean' ? 'BOOL[]' : 'STRING[]';
    return `${quoteCypherIdentifier(property.name)} ${type}`;
  };
  const shared = graph.properties.filter((property) => property.labels === undefined);
  for (const label of graph.labels) {
    // A property whose `labels` names this label, plus every property that named none. Listing the
    // whole schema on every table was the first version, and it is a false statement about the
    // fixture: `Post` has no `firstName` column, and a model told otherwise writes against one.
    const own = graph.properties.filter((property) => property.labels?.includes(label) === true);
    const columns = [...own, ...shared];
    lines.push(`CREATE NODE TABLE ${quoteCypherIdentifier(label)}(${columns.map(column).join(', ')});`);
  }
  const ends = new Map<string, readonly RelationshipEnd[]>();
  for (const end of graph.relationshipEnds ?? []) {
    ends.set(end.type, [...(ends.get(end.type) ?? []), end]);
  }
  for (const type of graph.relationshipTypes) {
    const pairs = ends.get(type);
    // The edge's own columns, in the order the schema declares them — the form the loader builds and
    // every engine accepts. A prompt that named only the endpoints described an edge that cannot
    // hold a year, and a question that asks "in 1983" then has no column to constrain: thirteen of
    // `nba`'s questions were unanswerable for exactly this.
    //
    // Only the DDL form carries them. A pattern (`(:A)-[:T]->(:B)`) has nowhere to put a column, and
    // inventing a syntax for it would be inventing a dialect rather than describing one.
    const columns = (graph.relationshipProperties ?? [])
      .filter((entry) => entry.type === type)
      .map((entry) => `${quoteCypherIdentifier(entry.name)} ${entry.numeric ? 'DOUBLE' : 'STRING'}`);
    if (pairs === undefined) {
      // A hand-written schema declares a vocabulary, not a dataset, so the ends are unknown. `*`
      // says so. The previous version wrote the first two labels of the schema, which is a guess
      // presented as a fact: `KNOWS` was described as Place → Place in a graph where it only ever
      // joins two persons, and a model that believed it wrote a query the binder rejects.
      //
      // This line stays DDL under either form: a pattern needs two endpoints, and inventing them
      // to keep the spelling uniform is exactly the guess `*` exists to refuse.
      const tail = columns.length === 0 ? '' : `, ${columns.join(', ')}`;
      lines.push(`CREATE REL TABLE ${quoteCypherIdentifier(type)}(FROM * TO *${tail});`);
      continue;
    }
    // One statement per type, with every endpoint pair in one clause list — the form the loader
    // builds. It used to be one statement per pair, on the argument that this is a prompt and not
    // DDL to be executed. A prompt's rule is that every sentence in it is true, and two
    // `CREATE REL TABLE bornIn` lines are not: no engine accepts the second, and a reader deciding
    // which pair a type runs between has two same-named tables to guess from. Measured on the
    // second graph: "the country where Mira Kestrel was born" was answered with `bornIn` from
    // `Actor`, which is one of the two pairs and not the one the question named.
    if (relationshipForm === 'pattern') {
      for (const pair of pairs) {
        lines.push(`(:${quoteCypherIdentifier(pair.from)})-[:${quoteCypherIdentifier(type)}]->(:${quoteCypherIdentifier(pair.to)})`);
      }
      continue;
    }
    const clauses = pairs.map(
      (pair) => `FROM ${quoteCypherIdentifier(pair.from)} TO ${quoteCypherIdentifier(pair.to)}`,
    );
    lines.push(`CREATE REL TABLE ${quoteCypherIdentifier(type)}(${[...clauses, ...columns].join(', ')});`);
  }
  return lines.join('\n');
}

/**
 * A second turn on the same question: the reply the first turn produced, and one fact the first turn
 * did not have — that the statement ran and returned nothing, or that it did not run at all.
 *
 * The generator does not decide what to say. It is handed a `mode` and builds the message with
 * `emptyRetryMessages`, the module the SQL pipeline uses, so the two dialects are diagnosed by one
 * text rather than two that drift. `previous` is the assistant turn verbatim: a model shown its own
 * reply reads the exchange as a conversation, which is what makes "write it again" a different
 * request from "write it".
 *
 * Why the empty turn is not a repair: the statement it replaces was accepted by every gate — it is
 * one statement, read-only, and it named only real tables. It ran. What is wrong with it is
 * something only its result says, and the result is the one fact the first turn did not have. A
 * statement that did not run is the other case, and `failure` is where its reason goes.
 */
export interface DelegatedFollowUp {
  /** The reply the first turn produced, in full. Becomes the assistant turn. */
  readonly previous: string;
  /** The statement that ran and returned no rows. */
  readonly statement: string;
  /** `diagnosed` names the causes; `blind` says only "write it again" and is the control. */
  readonly mode: 'diagnosed' | 'blind';
  /**
   * The engine's own sentence, when the statement did not run.
   *
   * Present means a different second turn: not "it ran and found nothing", which the caller could
   * diagnose, but "it did not run, and here is the parser's reason". The two are different
   * populations and a caller that folded one into the other would be pricing a parse error as an
   * empty result. `mode` is unused when this is set, because a sentence that says what is wrong is
   * the diagnosis — a blind variant of it would not be a control, it would be a different turn.
   */
  readonly failure?: string;
}

/**
 * The turn that asks for a statement which runs, given the one that did not and the engine's reason.
 *
 * The reason is clipped at 300 characters because an engine message names the position and the token
 * it wanted at the front and continues into a parser trace, and the whole of the value is in the
 * front. The grammar sentence is SPARQL's, and it is a fact about the specification rather than a
 * hint: an aggregate in `SELECT` requires every plain projected variable in `GROUP BY`, and a
 * subquery belongs in the group pattern. Both were measured — 135 and 66 of 487 wrong answers — and
 * both are the shape a model writing SPARQL from memory gets wrong.
 */
export function failedTurnMessages(
  failure: string,
  previous: string,
  dialect: DelegatedDialect,
): LlmMessage[] {
  const grammar = dialect === 'sparql'
    ? ' Obey the SPARQL grammar: an aggregate in SELECT needs every plain projected variable in GROUP BY,'
      + ' a subquery belongs in the WHERE clause rather than inside an expression, and a `#` inside the'
      + ' local part of a prefixed name is written `\\#` or the rest of the line becomes a comment.'
    : ' Obey the dialect the schema declares.';
  return [
    { role: 'assistant', content: previous },
    {
      role: 'user',
      content: `That query did not run: ${failure.slice(0, 300)}\n\n`
        + `Write the query again so that it runs. Use only the classes and properties named in the schema.${grammar}`
        + ' Answer with the same JSON object as before, and no explanation.',
    },
  ];
}

/** One retrieved question and the query a human (or the release) wrote for it. */
export interface GraphExample {
  readonly question: string;
  readonly query: string;
}

/** The instruction block. Short on purpose: a longer prompt is a tax on every refused question. */
/** Everything the instruction block varies on. An object, because four positional booleans read as noise. */
interface InstructionOptions {
  readonly withSchema: boolean;
  readonly relationshipForm: RelationshipForm;
  readonly relationshipDirection: RelationshipDirection;
  readonly projection: Projection;
  readonly listTypes: boolean;
  /** Already-rendered examples, or absent when there is nothing to show. */
  readonly examples?: string;
  /** The rendered two-hop path block, or absent when the arm is off or the schema has none. */
  readonly paths?: string;
  /** Bounded dialogue card carried on a follow-up; absent or empty leaves the prompt unchanged. */
  readonly dialogue?: string;
}

function instruction(
  dialect: DelegatedDialect,
  schema: GraphSchema | OntologySchema,
  options: InstructionOptions,
): string {
  const header =
    dialect === 'cypher'
      ? 'Translate the question into exactly one read-only Kuzu Cypher query.'
      : 'Translate the question into exactly one read-only SPARQL query.';
  const shape = options.withSchema ? `\nSchema:\n${schemaDdl(schema, dialect, options.relationshipForm, options.listTypes)}` : '';
  // The path block is appended after the DDL it derives from, so the model reads the endpoints and
  // then their composition. Absent on every arm that does not ask for it, which keeps the bytes of
  // every earlier reading identical.
  const paths = options.paths === undefined ? '' : `\n${options.paths}`;
  // Two sentences, each true of every schema, each absent unless asked for. Neither names a table:
  // a prompt that carried `postHasCreator` as an example would be a lie in the next deployment, and
  // the DDL is the only place a name belongs.
  const stored =
    options.relationshipDirection === 'stored'
      ? '\nEach relationship line says where the link is stored: `FROM A TO B` means the A row holds the link, so the arrow follows the schema and not the word order of the question.'
      : '';
  const columns =
    options.projection === 'asked'
      ? '\nProject exactly the columns the question asks for, and nothing else: a column the question did not name is an extra column, and an answer with one is a different answer.'
      : '';
  const examples = options.examples === undefined ? '' : options.examples;
  // The values sentence is conditional for the same reason the stored-direction one is: an ontology
  // that was never profiled has no value line to point at, and a rule about a line that is not
  // there is a sentence about nothing. It is not an arm — a model told the spellings the store
  // holds is being told the data, and writing `"Switzerland"` for `"SUI"` is not a stylistic
  // choice the model made.
  const filtered =
    dialect === 'sparql' && (schema as OntologySchema).predicates.some((predicate) => (predicate.values?.length ?? 0) > 0)
      ? '\nA predicate line that lists values shows spellings the store actually holds: filter with one of them, copied exactly, rather than with a word from the question.'
      : '';
  // The escape rule is conditional on the vocabulary, and it is measured rather than defensive: of the
  // 144 statements this board failed to run after the prompt became the product's, 118 were a prefix
  // abbreviation with a bare `#` in the local part (`:has_pet#ref-petid`), where the `#` starts a
  // comment and the rest of the line is not read. The sentence appears only when some predicate IRI
  // holds a `#`, because a vocabulary written under `/` cannot make this mistake.
  const hashed =
    dialect === 'sparql' && (schema as OntologySchema).predicates.some((predicate) => predicate.name.includes('#'));
  const escaped = hashed
    ? '\nIn a prefixed name, a `#` in the local part is written `\\#`: an unescaped `#` starts a comment and the rest of the line is not read.'
    : '';
  /**
   * A class is its own IRI, and a predicate's namespace is not a class's namespace.
   *
   * Measured on the 1,034-question board after the prompt became the product's: 126 answers parsed and
   * matched nothing, and the ones that were read all shared one line — `?s a ont:student` where the
   * ontology's class is `<http://valuenet/ontop/student>` and `ont:` abbreviates
   * `<http://valuenet/ontop/>`, so the class the query asks for is `student#student`, which no triple
   * mentions. The schema already says both IRIs; what it did not say is that they are different
   * things, and a model that abbreviated the class with the predicate's prefix got a query that runs
   * and returns nothing — the most expensive kind of wrong, because it looks like an answer.
   */
  const classed = hashed
    ? '\nA class is the IRI on its own `# class` line, written in angle brackets rather than abbreviated: a prefix that abbreviates a predicate here ends in `#`, so `p:x` expands to `<…#x>` and names no class.'
    : '';
  /**
   * A superlative is an ordering with one row, not an extreme computed and compared.
   *
   * Of the 126 answers that ran and matched nothing, "the youngest singer", "the year with the most
   * concerts" and "the country with the most makers" are the recurring shape: the model writes a
   * nested `SELECT (MIN(?a) AS ?x)` and then `FILTER(?age = ?x)`, and SPARQL's subquery scope means the
   * outer query never joins to `?x`, so the filter removes every row. The golds for these questions are
   * `ORDER BY … LIMIT 1`, which is also what the question means.
   */
  const superlative = dialect === 'sparql'
    ? '\nFor a superlative ("the youngest", "the one with the most") sort by the value and keep one row: `ORDER BY … LIMIT 1`. A subquery extreme does not join to the outer variables it does not project, and the filter then matches nothing.'
    : '';
  /**
   * A literal is written in the form the store writes it.
   *
   * `FILTER(?year IN (2014, 2015))` against a column that holds `"2014"` compares a number with a
   * string, which in SPARQL is an error rather than false, so the count comes back zero and the answer
   * is scored as a different answer. The schema's value lists are already quoted exactly as the store
   * spells them, so the rule is about the *form* of a value the list does not show: write it the way
   * the listed ones are written.
   */
  const literal =
    dialect === 'sparql' && (schema as OntologySchema).predicates.some((predicate) => (predicate.values?.length ?? 0) > 0)
      ? '\nWrite a literal as the store spells it: copy a listed value with its quotes, and quote a value no line lists. Comparing a number with a text value is an error here, not a false filter.'
      : '';
  /**
   * The thing that has the most, and how many it has.
   *
   * 78 answers returned the wrong columns, and the ones that were read fall into two groups: an
   * identifier the question did not ask for (`?stuid` beside `?major ?age`), which the projection
   * sentence covers, and a superlative question answered with only the thing — "the year that had the
   * most concerts" answered `SELECT ?year` where the gold carries the count beside it. The second is a
   * property of how this board states an answer, so it is stated: the count is part of the answer.
   */
  /**
   * The projection is what the question names, in the order it names it.
   *
   * 78 answers had the wrong columns and the recurring shape is an identifier the question never
   * asked for — `SELECT ?stuid ?major ?age` for "what major is every student … and how old are they".
   * This board compares columns positionally, so an extra leading column is not a cosmetic
   * difference: every row is compared against a gold it no longer aligns with. Cypher has the same
   * sentence behind `projection: 'asked'`; SPARQL needs it unconditionally because the comparison is
   * positional there and the golds are written to the question.
   */
  const projected = dialect === 'sparql'
    ? '\nProject exactly the variables the question names, in that order, and no identifier it did not name.'
    : '';
  const counted = dialect === 'sparql'
    ? '\nWhen it asks which thing has the most or fewest of something, project the thing and the count, order by the count, keep one row.'
    : '';
  const json = 'Reply with JSON only: {"query": "<the query>", "kind": "<TABLE|SCALAR|SERIES|BOOLEAN|GRAPH|EMPTY>"}.';
  const rules =
    dialect === 'cypher'
      ? 'Use only names from the schema and quote every identifier with backticks. No writes. No comments.'
      : 'Use only predicates from the ontology, in angle brackets, and write a class with `a`. When the question names a thing, use the entity whose label matches it, as the IRI given. No updates.';
  return `${header}${shape}${paths}${stored}${columns}${examples}\n${rules}${escaped}${classed}${filtered}${literal}${superlative}${projected}${counted}\n${json}`;
}

/**
 * The examples, rendered, or nothing at all.
 *
 * An empty list returns `undefined` rather than an empty heading: the block's first line is a claim
 * ("these are answered queries on this schema"), and a claim with nothing under it is the kind of
 * sentence this prompt is not allowed to contain. An example with no query is refused for the same
 * reason — it would print a `Query:` line with nothing after it, which teaches a shape the parser
 * then rejects.
 */
function examplesBlock(examples: readonly GraphExample[], note?: string): string | undefined {
  if (examples.length === 0) return undefined;
  const lines = examples.map((example) => {
    if (example.query.trim() === '') {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a worked example carried no query');
    }
    return `Question: ${example.question}\nQuery: ${example.query.trim()}`;
  });
  // The heading is a claim about the block, so it is the heading that changes when the claim does:
  // examples from another schema are headed by what they are and by the sentence that makes their
  // placeholders readable, never by "same schema".
  const heading = note === undefined
    ? '\nExamples (same schema, each answered as one read-only query):\n'
    : `\nExamples:\n${note}\n`;
  return `${heading}${lines.join('\n')}`;
}

/**
 * The whole prompt for one question, assembled in one place.
 *
 * One caller, and it stays one: a second copy of this concatenation would be a second place for
 * "the schema precedes the question" to be true or false.
 */
function graphPrompt(
  dialect: DelegatedDialect,
  question: string,
  schema: GraphSchema | OntologySchema,
  options: InstructionOptions,
): string {
  const dialogue = options.dialogue === undefined || options.dialogue.trim().length === 0 ? '' : `\nResolved dialogue:\n${options.dialogue.trim()}\n`;
  return `${instruction(dialect, schema, options)}${dialogue}\nQuestion: ${question}`;
}

/**
 * Parse and check a reply. Exported because the checks are the contract, and a contract that can
 * only be exercised through a network call is one that gets tested by accident.
 */
export function planFromReply(
  reply: string,
  dialect: DelegatedDialect,
  intent = 'LLM',
): { query: string; kind: ResultKind } {
  const object = jsonObjectIn(reply);
  const rawQuery = object.query;
  if (typeof rawQuery !== 'string' || rawQuery.trim() === '') {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a delegated plan carried no query');
  }
  const query = singleStatement(rawQuery, dialect);
  if (dialect === 'cypher' ? !isReadOnlyCypher(query) : !isReadOnlySparql(query)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `a delegated ${dialect} statement is not read-only`, undefined, {
      intent,
    });
  }
  return { query, kind: kindOf(object.kind) };
}

/**
 * Build the delegated generator.
 *
 * A provider error is re-thrown as `NL2C_E_LLM_UNAVAILABLE` so a caller can tell "the model was
 * unreachable" from "the model wrote something unusable" without reading a vendor's sentence. The
 * original error is kept as `cause`, which is where the status code lives.
 */
export function createGraphLlmGenerator(options: GraphLlmOptions): GraphLlmGenerator {
  const withSchema = options.withSchema ?? true;
  const prune = options.prune ?? true;
  const relationshipForm = options.relationshipForm ?? 'ddl';
  const relationshipDirection = options.relationshipDirection ?? 'unstated';
  const projection = options.projection ?? 'unstated';
  const repairArrows = (options.repair ?? 'arrows') === 'arrows';
  const trimIdentifiers = options.trimIdentifiers ?? true;
  const listTypes = options.listTypes === true;
  const listColumns = options.listColumns === true;
  const clauseNormaliser = options.clauseNormaliser === true;
  // Read once, like every other arm option: a flag read inside the loop would be a second place for
  // "which pipeline produced this statement" to be stated.
  const resolveValues = options.resolveValues === true;
  // Read once, like every other arm option: the block is a prompt fact, not a per-question decision.
  const pathBlock = options.pathBlock === true;
  const valueOwners = options.valueOwners;
  // One scan per generator, not one per question: `??=` keeps the first promise, so a caller that
  // passed a reader pays for it once and every later plan reads the same index. A rejection is
  // kept too, deliberately — a store that could not be read is not going to be readable on the
  // next question, and retrying it would turn one failure into twenty.
  let valueOwnersPromise: Promise<ValueOwners> | undefined;
  const ownersFor = async (): Promise<ValueOwners | undefined> => {
    if (valueOwners === undefined) return undefined;
    valueOwnersPromise ??= Promise.resolve(typeof valueOwners === 'function' ? valueOwners() : valueOwners);
    return valueOwnersPromise;
  };
  return {
    async plan(dialect, question, schema, followUp, dialogue): Promise<DelegatedPlan> {
      // Before the empty check, because this one is a misconfiguration rather than a question: a
      // sentence about relationship tables in a prompt for a triple store would be false, and the
      // prompt's rule is that every sentence in it is true or absent.
      if (relationshipDirection === 'stored' && dialect !== 'cypher') {
        throw toNl2ChartsError(
          'NL2C_E_INVALID_INPUT',
          `a stored-direction prompt describes a relationship table; a ${dialect} store has no FROM/TO side`,
        );
      }
      if (pathBlock && dialect !== 'cypher') {
        throw toNl2ChartsError(
          'NL2C_E_INVALID_INPUT',
          `a two-hop path block composes relationship endpoints; a ${dialect} store has none`,
        );
      }
      if (question.trim() === '') {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'a delegated question is empty');
      }
      // The engine keeps the whole schema; only the prompt is narrowed. Pruning is a fact about
      // what a model was told, and a caller who narrows it cannot narrow what the store holds —
      // the binder is still the gate that decides whether the query names something real.
      const shown = prune ? pruneSchema(schema, question) : schema;
      const examples = options.exemplars === undefined ? undefined : examplesBlock(options.exemplars(question), options.exemplarNote);
      const paths = pathBlock ? renderPathBlock(shown as GraphSchema) : '';
      const prompt = graphPrompt(dialect, question, shown, {
        withSchema,
        relationshipForm,
        relationshipDirection,
        projection,
        listTypes,
        ...(examples === undefined ? {} : { examples }),
        ...(paths === '' ? {} : { paths }),
        ...(dialogue === undefined || dialogue.trim().length === 0 ? {} : { dialogue }),
      });
      const runtime = createCallbackRuntime({
        ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
        ...(options.observability === undefined ? {} : { observability: options.observability }),
        ...(options.dimensions === undefined ? {} : { dimensions: options.dimensions }),
        surface: 'graph_llm',
      });
      const observer = runtime.observer;
      const trace = runtime.startTrace('graph_llm', { question });
      const turnStage: ExecutionStage = followUp === undefined ? 'generate' : 'repair';
      const turnSpan = observer.start(turnStage, { 'nl2charts.dialect': dialect }, followUp === undefined ? { attempt: 1 } : { attempt: 2 });
      let endTurnNode: (ok: boolean, errorCode?: 'NL2C_E_LLM_UNAVAILABLE') => void;
      if (followUp === undefined) {
        const node = runtime.startNode(
          'generate',
          { attempt: 1, provider: options.provider.id, model: options.provider.model, promptChars: prompt.length },
          { attempt: 1 },
        );
        endTurnNode = (ok, errorCode) =>
          node.end({ status: ok ? 'ok' : 'error', ...(errorCode === undefined ? {} : { errorCode }) });
      } else {
        const node = runtime.startNode('repair', { attempt: 2 }, { attempt: 2 });
        endTurnNode = (ok, errorCode) =>
          node.end({ payload: { ok }, status: ok ? 'ok' : 'error', ...(errorCode === undefined ? {} : { errorCode }) });
      }
      let response: LlmResponse;
      try {
        response = await observedComplete(
          turnSpan,
          options.provider,
          {
            // The second turn is the same conversation continued: the model's own reply, then the one
            // fact the first turn could not have. `emptyRetryMessages` is the SQL pipeline's message,
            // shared on purpose — one diagnosis for both dialects, and a `blind` mode that is the
            // control for it.
            messages:
              followUp === undefined
                ? [{ role: 'user', content: prompt }]
                : [
                    { role: 'user', content: prompt },
                    ...(followUp.failure === undefined
                      ? emptyTurnMessages(followUp.mode, followUp.statement, followUp.previous)
                      : failedTurnMessages(followUp.failure, followUp.previous, dialect)),
                  ],
            temperature: options.temperature ?? 0,
            maxTokens: options.maxTokens ?? 512,
            json: true,
            // A second turn is a different thing to price: an arm that buys one on every empty result
            // has to be able to say what those calls cost, which one label would hide.
            purpose: followUp === undefined ? 'plan' : 'retry',
          },
          {
            purpose: followUp === undefined ? 'plan' : 'retry',
            ...(followUp === undefined ? {} : { attempt: 2 }),
          },
        );
      } catch (error) {
        turnSpan.end({ status: 'error', errorCode: 'NL2C_E_LLM_UNAVAILABLE', terminal: true });
        endTurnNode(false, 'NL2C_E_LLM_UNAVAILABLE');
        runtime.finishTrace(trace, { status: 'error', errorCode: 'NL2C_E_LLM_UNAVAILABLE' });
        throw toNl2ChartsError('NL2C_E_LLM_UNAVAILABLE', 'the delegated generator could not reach its provider', error, {
          provider: options.provider.id,
        });
      }
      turnSpan.end({
        status: 'ok',
        attrs: {
          'nl2charts.reply.chars': response.text.length,
          ...(response.finishReason === undefined ? {} : { 'nl2charts.reply.finish': response.finishReason }),
        },
      });
      endTurnNode(true);
      try {
      const parsed = planFromReply(response.text, dialect);
      // Each rewrite reads the text the previous one finished with, carried in one variable. The
      // alternative — a chain of `a?.query ?? b?.query ?? …` at every call site — is a second place
      // for "which rewrite saw which statement" to be stated, and the two can disagree: the trim
      // read `repair?.query ?? parsed.query` at one site and the link read a three-deep chain at
      // another, so inserting a rewrite meant editing every chain and one of them being missed was
      // a silent no-op measured as a negative.
      let current = parsed.query;
      // The dialect's quoting, before any rewrite that reads a literal. A model that writes SQL's
      // doubled quote (`'King''s Landing'`) has written a statement the store refuses, and every
      // later rewrite would be reading a literal that ends in the wrong place — the constraint
      // parser sees `'King'` and `s Landing` as a statement about the store rather than a value.
      // It is not an arm switch: no arm treats that text as a statement, so leaving it alone is not
      // a control, it is a guaranteed engine error.
      const requoted = dialect === 'cypher' ? repairCypherQuoting(current) : undefined;
      if (requoted !== undefined) current = requoted.query;
      // SPARQL's grouping clause, which the grammar requires rather than suggests — and the second
      // rewrite in this file that is not an arm. A statement that aggregates without it cannot run,
      // so leaving it alone is not a control, it is a guaranteed engine error; the clause it wants
      // is the plain variables the statement already projects, which is what `sparql-group.ts` adds.
      // It is placed with the quoting repair rather than with the arms because both answer "is this
      // the statement the grammar describes", and a statement that is not one has no rows to compare.
      const grouped = dialect === 'sparql' ? regroupByAggregate(current) : undefined;
      if (grouped !== undefined) current = grouped.query;
      // The repair reads the *store's* schema, not the pruned one the prompt was built from: what
      // a type's ends are is a fact about the data, and narrowing what the model was told cannot
      // narrow what the binder will accept.
      // `labels` is what makes a schema a graph schema; the dialect alone does not narrow the type,
      // and a cast would be a claim the compiler could not check.
      const repair =
        repairArrows && dialect === 'cypher' && 'labels' in schema
          ? repairCypherArrows(current, schema)
          : undefined;
      if (repair !== undefined) current = repair.query;
      // The trim runs after the repair and reads the same whole schema: an arrow flipped into the
      // declared direction does not change which columns are identifiers, so the two rewrites are
      // independent, and running the trim second keeps the repair's edit offsets meaningless in the
      // final text — it edits a string that is already complete.
      const trimmed =
        trimIdentifiers && dialect === 'cypher' && 'labels' in schema
          ? trimUnaskedColumns(current, question, schema)
          : undefined;
      if (trimmed !== undefined) current = trimmed.query;
      // Value linking runs after the two schema rewrites because it is the only rewrite that reads
      // the store rather than the schema, and it should judge the statement that will actually run.
      // Its own checks (the column the new label must have, the relationship the variable must be
      // declared in) are about that text too.
      const owners = await ownersFor();
      const linked =
        owners !== undefined && dialect === 'cypher' && 'labels' in schema
          ? relinkCypherLiterals(current, schema, owners, resolveValues ? { resolve: true } : {})
          : undefined;
      if (linked !== undefined) current = linked.query;
      // Regrouping runs after the in-place edits because it is the first rewrite that adds a clause:
      // a `WITH` inserted before them would move the offsets they compute.
      const regrouped =
        options.groupByNode === true && dialect === 'cypher' ? regroupByNode(current) : undefined;
      if (regrouped !== undefined) current = regrouped.query;
      // The two list rules run last for the same reason, and membership runs before the projection:
      // a statement that reads a list column in a `WHERE` and projects one is two independent edits,
      // and flattening the projection first would leave the predicate pointing at a variable the
      // `WITH` no longer carries.
      const columns = listColumns && dialect === 'cypher' && 'labels' in schema ? listColumnsOf(schema) : undefined;
      const membership = columns === undefined ? undefined : rewriteListMembership(current, columns);
      if (membership !== undefined) current = membership.query;
      const unwrapped = columns === undefined ? undefined : unwrapListProjection(current, columns);
      if (unwrapped !== undefined) current = unwrapped.query;
      // The clause normaliser runs last because it reads the statement as the caller will execute
      // it: every earlier rewrite has already moved the text it triggers on.
      const clauseRewritten =
        clauseNormaliser && dialect === 'cypher' && 'labels' in schema
          ? applyClauseRewrites(current, question, clauseVocabularyOf(schema))
          : undefined;
      const normalised =
        clauseRewritten !== undefined && clauseRewritten.rules.length > 0 ? clauseRewritten : undefined;
      if (normalised !== undefined) current = normalised.query;
      const query = current;
      const plan: GraphPlan =
        dialect === 'cypher'
          ? { dialect: 'cypher', query, intent: 'LLM', expectedKind: parsed.kind, slots: {} }
          : { dialect: 'sparql', query, intent: 'LLM', expectedKind: parsed.kind, slots: {} };
      // The mechanisms that changed the statement, in the order they ran. Built here rather than in
      // a reader, because a statement that has been edited no longer says what edited it: the two
      // `IN` operands and the `_u` are the rewrite's spelling, not the model's.
      const rewrites = [
        ...(requoted === undefined ? [] : ['quoting']),
        ...(grouped === undefined ? [] : ['group']),
        ...(repair === undefined ? [] : ['arrows']),
        ...(trimmed === undefined ? [] : ['trim']),
        ...(linked === undefined || linked.relinked.length === 0 ? [] : ['link']),
        ...(linked === undefined || linked.recased.length === 0 ? [] : ['recase']),
        ...(linked === undefined || linked.resolved.length === 0 ? [] : ['resolve']),
        ...(regrouped === undefined ? [] : ['node']),
        ...(membership === undefined ? [] : ['list-member']),
        ...(unwrapped === undefined ? [] : ['list-unwind']),
        ...(normalised === undefined ? [] : ['clause-normaliser']),
      ];
      if (rewrites.length > 0) {
        const rewriteSpan = observer.start('rewrite', { 'nl2charts.dialect': dialect });
        rewriteSpan.end({ status: 'ok', attrs: { 'nl2charts.rewrites': rewrites.join(',') } });
      }
      runtime.finishTrace(trace, { status: 'ok', stage: turnStage });
      return {
        plan,
        usage: response.usage,
        prompt,
        reply: response.text,
        ...(requoted === undefined ? {} : { requoted: requoted.requoted }),
        ...(grouped === undefined ? {} : { grouped: grouped.keys }),
        ...(repair === undefined ? {} : { repaired: repair.flipped }),
        ...(trimmed === undefined ? {} : { trimmed: trimmed.dropped }),
        // Both halves are reported the way every other rewrite in this file is: absent when nothing
        // happened. An arm that shipped `linked: []` would read as "a rewrite ran and moved nothing",
        // which is the one thing this evidence exists to tell apart.
        ...(linked === undefined || linked.relinked.length === 0 ? {} : { linked: linked.relinked }),
        ...(linked === undefined || linked.recased.length === 0 ? {} : { recased: linked.recased }),
        ...(linked === undefined || linked.resolved.length === 0 ? {} : { resolved: linked.resolved }),
        ...(regrouped === undefined ? {} : { regrouped: regrouped.keys }),
        ...(membership === undefined ? {} : { members: membership.members }),
        ...(unwrapped === undefined ? {} : { unwound: [unwrapped.column] }),
        ...(normalised === undefined ? {} : { normalised: normalised.rules }),
        ...(rewrites.length === 0 ? {} : { rewrites }),
      };
      } catch (error) {
        const code = isNl2ChartsError(error) ? error.code : undefined;
        runtime.finishTrace(trace, {
          status: 'error',
          ...(code === undefined ? {} : { errorCode: code }),
        });
        throw error;
      }
    },
  };
}
