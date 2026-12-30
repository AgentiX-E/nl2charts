/**
 * The graph-query tools: `ask_sparql` and `ask_cypher`.
 *
 * A server that can answer "run this SQL" and cannot answer "what does this question mean
 * over the graph" has one of its two capabilities missing, so these tools sit beside
 * `ask_question` rather than behind a separate server. Four decisions are load-bearing:
 *
 * 1. **The backend is the host's, not the server's.** `mcp` may not import `node` (PLT4), so
 *    the ports arrive in the options. That is also the boundary allow-list: a deployment
 *    hands the server the two databases it may read, and there is no code path that opens a
 *    third.
 * 2. **A refusal is a result, not an error.** `status: 'REJECTED'` with a code from the
 *    closed set travels as tool content, because an MCP client that sees `isError` treats the
 *    call as broken and retries it; a question the vocabulary cannot place is not broken, it
 *    is answered with "not supported".
 * 3. **A tool is listed only when it can run.** `ask_sparql` appears when a SPARQL port is
 *    registered, `ask_cypher` when a Cypher port is, and `toolsFor` builds the list from the
 *    same options the dispatcher reads, so a listed tool cannot fail for absence of a backend.
 * 4. **With a model, the server runs the shipped recipe.** The benchmark promoted a combination
 *    (`GRAPH_RECIPE`, 85.90% on the 2,348-question pool with the deterministic clause normaliser) by turning on switches the library leaves
 *    off. Before round 365 this module passed no generator at all, so `ask_cypher` and
 *    `ask_sparql` could only run the rule table (0.00/20 on the LDBC fixture) — the best
 *    combination the experiment found was unreachable from the product surface. When `provider`
 *    is set the options come from `shippedGraphOptions()`; `emptyRetry` and `arrowProbe` are the
 *    asker's switches and are handed to `createGraphAsk`, while the generator receives only the
 *    generator switches. A deployment with no provider keeps the rule-table behaviour unchanged,
 *    because the model-free configuration was never measured as that arm.
 */
import { createHeuristicFollowUpResolver, looksLikeFollowUp, shippedGraphOptions } from '@agentix-e/nl2charts-ai';
import { conversationRefusal, dialogueStateOf } from '@agentix-e/nl2charts-core/conversation';
import type { ConversationTurn, FollowUpInput } from '@agentix-e/nl2charts-core/conversation';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { createGraphAsk, createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import type { GraphAskOptions, GraphLlmOptions, GraphRenderer } from '@agentix-e/nl2charts-ai/graph';
import type { ObservabilityOptions } from '@agentix-e/nl2charts-spec';
import type { GraphDbPort, OntologyDbPort } from '@agentix-e/nl2charts-spec';
import type { ToolDefinition } from './server.js';
import type { ToolFailure } from './semantic.js';
import {
  SESSION_ID_PROPERTY,
  dialogueCardFor,
  failureOf,
  graphScopeDigest,
  isFailure,
  notConfigured,
  sessionIdOf,
} from './session.js';
import type { SessionOptions } from './session.js';

export type GraphDialect = 'sparql' | 'cypher';

const QUESTION_PROPERTY = {
  type: 'string',
  description: 'The question, in the words the user used.',
} as const;

const BACKEND_PROPERTY = {
  type: 'string',
  description: 'Which registered backend to use. Required only when more than one speaks this language.',
} as const;

export const ASK_SPARQL_TOOL: ToolDefinition = {
  name: 'ask_sparql',
  description:
    'Turn a question into one read-only SPARQL query against the registered ontology, execute it, and return the answer with its query. The query is generated from the ontology schema only, so a question that names nothing in it is refused with a named code instead of being answered against the wrong predicate. When the server is configured with a model, the query is written by that model under the shipped graph recipe (name repair, fitted literals and one diagnosed turn); without one it comes from the rule table.',
  inputSchema: {
    type: 'object',
    properties: { question: QUESTION_PROPERTY, backend: BACKEND_PROPERTY, sessionId: SESSION_ID_PROPERTY },
    required: ['question'],
    additionalProperties: false,
  },
};

export const ASK_CYPHER_TOOL: ToolDefinition = {
  name: 'ask_cypher',
  description:
    'Turn a question into one read-only Cypher query against the registered property graph, execute it, and return the answer with its query. The query is generated from the graph schema only, so a question that names nothing in it is refused with a named code instead of being answered against the wrong label. When the server is configured with a model, the query is written by that model under the shipped graph recipe (deterministic arrow repair, identifier trim, stored-value linking, an empty-result arrow probe and one diagnosed turn); without one it comes from the rule table.',
  inputSchema: {
    type: 'object',
    properties: { question: QUESTION_PROPERTY, backend: BACKEND_PROPERTY, sessionId: SESSION_ID_PROPERTY },
    required: ['question'],
    additionalProperties: false,
  },
};

/** What a server needs to answer graph questions. The ports are the host's own. */
export interface GraphToolOptions {
  readonly ports: readonly (GraphDbPort | OntologyDbPort)[];
  readonly render?: GraphRenderer;
  readonly maxRows?: number;
  /**
   * The model that writes the statement, when this deployment has one.
   *
   * Absent means the rule table only, which is the configuration the graph docstring measured at
   * 0.00/20 on the LDBC fixture and is kept unchanged. Present means the shipped recipe
   * (`GRAPH_RECIPE`): its generator switches (including the clause normaliser), its empty-result turn and its arrow probe, with the
   * caller's key and model. `emptyRetry` and `arrowProbe` are handed to `createGraphAsk` here;
   * the generator ignores them, so this module is where the two halves meet.
   */
  readonly provider?: LlmProvider;
  /**
   * Worked examples retrieved from the caller's corpus, handed to the generator.
   *
   * The recipe's coordinates are three examples (`GRAPH_RECIPE.shots`) with masked names
   * (`GRAPH_RECIPE.maskedExamples`); the retrieval is the caller's because this package has no
   * corpus and cannot check the masking. A caller that shows cross-schema examples passes
   * `exemplarNote` too, so the prompt does not claim what is no longer true.
   */
  readonly exemplars?: GraphLlmOptions['exemplars'];
  /** The sentence above examples that were renamed to cross a schema boundary. */
  readonly exemplarNote?: string;
  /**
   * Where the store holds each value, when the host read it.
   *
   * The recipe says `linkValues: true`; in the library the switch is the presence of this index
   * (see `GraphLlmOptions.valueOwners`), and `node`'s `valueOwnersOf` builds it from the store the
   * query runs on.
   */
  readonly valueOwners?: GraphLlmOptions['valueOwners'];
  /** Ceiling for the model's reply, when the deployment sets one. Not a recipe switch. */
  readonly maxTokens?: number;
  /** Sampling temperature, when the deployment sets one. Not a recipe switch. */
  readonly temperature?: number | null;
  /**
   * Real-time events for the graph asker and its model generator.
   *
   * Forwarded to both `createGraphAsk` (validate/plan/execute/rewrite/classify/retry/render) and
   * `createGraphLlmGenerator` (generate/repair LLM calls and rewrite events), so one sink sees the
   * whole graph question. Absent means none are created.
   */
  readonly observability?: ObservabilityOptions;
  /**
   * The conversation store and follow-up port, when this deployment keeps sessions.
   *
   * Present means a call may carry `sessionId`; the bounded dialogue card of the session's turns is
   * passed to the graph asker as its `dialogue` slot and the resolved turn is appended. Absent means
   * a call that carries `sessionId` is refused with `SESSION_NOT_CONFIGURED`.
   */
  readonly conversation?: SessionOptions;
}

/**
 * The generator options for one deployment: the shipped recipe's generator switches plus the
 * values only the caller can hold (provider, examples, store index, sampling knobs).
 *
 * Module-level rather than inlined so the parity test can require the keys and values to be
 * `shippedGraphOptions()` rather than a hand-written subset: a generator assembled with its own
 * switches would be a prompt nobody measured, which is the split this recipe closes. `undefined`
 * when the deployment has no model, so the rule table stays exactly what it was.
 */
export function graphGeneratorOptions(context: GraphToolOptions): GraphLlmOptions | undefined {
  if (context.provider === undefined) return undefined;
  const { emptyRetry: _emptyRetry, arrowProbe: _arrowProbe, ...switches } = shippedGraphOptions();
  return {
    ...switches,
    provider: context.provider,
    ...(context.exemplars === undefined ? {} : { exemplars: context.exemplars }),
    ...(context.exemplarNote === undefined ? {} : { exemplarNote: context.exemplarNote }),
    ...(context.valueOwners === undefined ? {} : { valueOwners: context.valueOwners }),
    ...(context.maxTokens === undefined ? {} : { maxTokens: context.maxTokens }),
    ...(context.temperature === undefined ? {} : { temperature: context.temperature }),
    ...(context.observability === undefined ? {} : { observability: context.observability }),
  };
}

/**
 * The options `askGraph` hands to `createGraphAsk` for one deployment.
 *
 * With a provider the asker gets the recipe's `emptyRetry` and `arrowProbe` alongside the
 * `delegate`; without one it gets neither, because there is no model-written statement for the
 * turn to diagnose and the rule-table deployment was never measured with the probe. `strategy` is
 * stated explicitly as the measured `llm-first`, the same way the benchmark names it.
 */
export function graphAskOptionsFor(
  context: GraphToolOptions,
  ports: readonly (GraphDbPort | OntologyDbPort)[],
): GraphAskOptions {
  const generator = graphGeneratorOptions(context);
  const delegate = generator === undefined ? undefined : createGraphLlmGenerator(generator);
  const shipped = shippedGraphOptions();
  return {
    ports,
    ...(context.maxRows === undefined ? {} : { maxRows: context.maxRows }),
    ...(context.render === undefined ? {} : { render: context.render }),
    ...(context.observability === undefined ? {} : { observability: context.observability }),
    ...(delegate === undefined
      ? {}
      : { delegate, strategy: 'llm-first' as const, emptyRetry: shipped.emptyRetry, arrowProbe: shipped.arrowProbe }),
  };
}

/** Whether a port speaks `dialect`. A port carries exactly one executor, by contract. */
function speaks(port: GraphDbPort | OntologyDbPort, dialect: GraphDialect): boolean {
  return dialect === 'sparql'
    ? typeof (port as OntologyDbPort).sparql === 'function'
    : typeof (port as GraphDbPort).cypher === 'function';
}

/** The graph tools this deployment can actually run. */
export function graphToolsFor(ports: readonly (GraphDbPort | OntologyDbPort)[]): readonly ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  if (ports.some((port) => speaks(port, 'sparql'))) tools.push(ASK_SPARQL_TOOL);
  if (ports.some((port) => speaks(port, 'cypher'))) tools.push(ASK_CYPHER_TOOL);
  return tools;
}

/**
 * Answer one graph question and return the payload the tool encodes as text.
 *
 * An argument error is a `ToolFailure` and becomes a JSON-RPC error; a refused answer is
 * content, because the pipeline answered — it just answered "no".
 */
export async function askGraph(
  context: GraphToolOptions,
  args: Record<string, unknown>,
  dialect: GraphDialect,
): Promise<Record<string, unknown> | ToolFailure> {
  const question = args.question;
  if (typeof question !== 'string' || question.trim().length === 0) {
    return { code: -32602, message: `ask_${dialect} needs a question` };
  }
  const ports = context.ports.filter((port) => speaks(port, dialect));
  if (ports.length === 0) {
    // Unreachable through a server built by `toolsFor`, and checked anyway: a client may call
    // a tool it never listed, and "no backend speaks this language" is a better answer than
    // a pipeline failure several layers down.
    return { code: -32602, message: `no ${dialect} backend is registered` };
  }
  const sessionId = sessionIdOf(args, `ask_${dialect}`);
  if (isFailure(sessionId)) return sessionId;
  if (sessionId !== undefined && context.conversation === undefined) return notConfigured(`ask_${dialect}`);
  const ask = createGraphAsk(graphAskOptionsFor(context, ports));
  const backend = typeof args.backend === 'string' ? args.backend : undefined;
  if (sessionId === undefined || context.conversation === undefined) {
    const answer = await ask.ask(question, backend === undefined ? {} : { backend });
    return { ...answer };
  }

  const conversation = context.conversation;
  const selected = backend === undefined ? (ports.length === 1 ? ports[0] : undefined) : ports.find((port) => port.name === backend);
  const scope = selected === undefined ? ports.map((port) => port.schema) : selected.schema;
  const scopeDigest = graphScopeDigest(dialect, scope);
  try {
    const turns = await conversation.store.load(sessionId);
    const last = turns[turns.length - 1];
    if (last !== undefined && last.schemaDigest !== scopeDigest) {
      throw conversationRefusal('SESSION_SCOPE_CHANGED', 'the session was started over a different graph schema', {
        expected: last.schemaDigest,
        got: scopeDigest,
      });
    }
    const card = dialogueCardFor(turns, conversation);
    const focus = dialogueStateOf(turns).focus;
    let questionText = question;
    let dialogue: string | undefined;
    let resolvedBy: 'rewrite' | 'standalone' = 'standalone';
    if (focus !== undefined) {
      const input: FollowUpInput = {
        question,
        focus,
        ...(card.length === 0 ? {} : { dialogue: card }),
      };
      const resolution = await (conversation.resolver ?? createHeuristicFollowUpResolver()).resolve(input);
      if (resolution !== undefined && resolution.edit !== undefined) {
        throw conversationRefusal('EDIT_NOT_APPLICABLE', 'a graph session has no edit algebra', {});
      }
      const standalone = resolution?.standalone.trim() ?? '';
      if (standalone.length > 0) {
        questionText = standalone;
        resolvedBy = 'rewrite';
        if (card.length > 0) dialogue = card;
      } else if (looksLikeFollowUp(question)) {
        throw conversationRefusal('UNRESOLVED_FOLLOWUP', 'the follow-up could not be resolved', {});
      }
    }
    const answer = await ask.ask(questionText, {
      ...(backend === undefined ? {} : { backend }),
      ...(dialogue === undefined ? {} : { dialogue }),
    });
    const index = last === undefined ? 0 : last.index + 1;
    const turn: ConversationTurn = {
      index,
      question,
      standalone: questionText,
      request: { language: dialect, statement: answer.query ?? '' },
      outcome:
        answer.status === 'OK' ? { status: 'ok', columns: [], rows: 0 } : { status: 'refused', code: answer.errorCode },
      schemaDigest: scopeDigest,
    };
    await conversation.store.append(sessionId, turn);
    return { ...answer, turnIndex: index, standaloneQuestion: questionText, resolvedBy };
  } catch (error) {
    return failureOf(error);
  }
}
