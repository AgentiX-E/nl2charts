/**
 * The graph-query tools: `ask_sparql` and `ask_cypher`.
 *
 * A server that can answer "run this SQL" and cannot answer "what does this question mean
 * over the graph" has one of its two capabilities missing, so these tools sit beside
 * `ask_question` rather than behind a separate server. Three decisions are load-bearing:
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
 */
import { createGraphAsk } from '@agentix-e/nl2charts-ai/graph';
import type { GraphRenderer } from '@agentix-e/nl2charts-ai/graph';
import type { GraphDbPort, OntologyDbPort } from '@agentix-e/nl2charts-spec';
import type { ToolDefinition } from './server.js';
import type { ToolFailure } from './semantic.js';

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
    'Turn a question into one read-only SPARQL query against the registered ontology, execute it, and return the answer with its query. The query is generated from the ontology schema only, so a question that names nothing in it is refused with a named code instead of being answered against the wrong predicate.',
  inputSchema: {
    type: 'object',
    properties: { question: QUESTION_PROPERTY, backend: BACKEND_PROPERTY },
    required: ['question'],
    additionalProperties: false,
  },
};

export const ASK_CYPHER_TOOL: ToolDefinition = {
  name: 'ask_cypher',
  description:
    'Turn a question into one read-only Cypher query against the registered property graph, execute it, and return the answer with its query. The query is generated from the graph schema only, so a question that names nothing in it is refused with a named code instead of being answered against the wrong label.',
  inputSchema: {
    type: 'object',
    properties: { question: QUESTION_PROPERTY, backend: BACKEND_PROPERTY },
    required: ['question'],
    additionalProperties: false,
  },
};

/** What a server needs to answer graph questions. The ports are the host's own. */
export interface GraphToolOptions {
  readonly ports: readonly (GraphDbPort | OntologyDbPort)[];
  readonly render?: GraphRenderer;
  readonly maxRows?: number;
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
  const ask = createGraphAsk({
    ports,
    ...(context.maxRows === undefined ? {} : { maxRows: context.maxRows }),
    ...(context.render === undefined ? {} : { render: context.render }),
  });
  const backend = typeof args.backend === 'string' ? args.backend : undefined;
  const answer = await ask.ask(question, backend === undefined ? {} : { backend });
  return { ...answer };
}
