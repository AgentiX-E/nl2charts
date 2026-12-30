import type { Runner } from '@agentix-e/nl2charts-core';
import { createCallbackRuntime, isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Dimensions, ObservabilityOptions, PipelineCallbacks } from '@agentix-e/nl2charts-spec';
import type { JsonRpcRequest, JsonRpcResponse } from './jsonrpc.js';
import { encodeMessage } from './jsonrpc.js';
import { askToolFor, askQuestion } from './ask.js';
import type { AskOptions } from './ask.js';
import { SEMANTIC_TOOLS, describeModel, explainMetric, runQueryMetric } from './semantic.js';
import { askGraph, graphToolsFor } from './graph-tools.js';
import type { GraphToolOptions } from './graph-tools.js';
import { explainLintRule, explainMark, knowledgeToolsFor } from './knowledge.js';
import type { KnowledgeTables } from './knowledge.js';
import type { ToolFailure } from './semantic.js';
import type { SessionOptions } from './session.js';

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpServerOptions {
  readonly runner: Runner;
  readonly name?: string;
  readonly version?: string;
  /**
   * The question-to-SQL pipeline, when the deployment has an endpoint to call.
   *
   * Absent means the server offers the three tools it can answer without a model, which is
   * a real deployment: a server configured with no key must not advertise a tool whose
   * every call would fail. Present means `ask_question` is listed and callable, and the
   * list is built from the same value that dispatches the call so the two cannot disagree.
   */
  readonly ask?: AskOptions;
  /**
   * The graph backends this deployment may reach, when it has any.
   *
   * Absent means the server offers no graph tool — a server with no SPARQL endpoint must not
   * advertise `ask_sparql`. Present means the two tools are listed per the languages the
   * ports actually speak: `ask_sparql` needs a port with `sparql`, `ask_cypher` a port with
   * `cypher`, and the list is built from the same value that dispatches the call.
   */
  readonly graph?: GraphToolOptions;
  /**
   * The sentences behind the closed sets, when this deployment has them to hand.
   *
   * Absent means the server offers neither knowledge tool, which is a real deployment: a host that
   * cannot name the marks must not advertise a tool whose every answer is "unknown". Present means
   * `explain_mark` and `explain_lint_rule` are listed and callable, and the list is built from the
   * same value the dispatcher reads — the property `ask` and `graph` already rely on.
   *
   * The tables arrive here rather than from an import because this package may not depend on
   * `chart` (PLT4): the server's bundle would then carry the renderer. The host injects them.
   */
  readonly knowledge?: KnowledgeTables;
  /**
   * The conversation store that turns a `sessionId` argument into a session, when this deployment
   * keeps sessions.
   *
   * One value serves every session-aware tool (`ask_question`, `ask_sparql`, `ask_cypher`,
   * `query_metric`) so a session's turns are one fold regardless of which tool produced them.
   * Absent means a call that carries `sessionId` is refused with `SESSION_NOT_CONFIGURED`,
   * never silently answered as a standalone question.
   */
  readonly conversation?: SessionOptions;
  /** Observability options attached to the tool-call surface. */
  readonly observability?: ObservabilityOptions;
  /** Callbacks for the tool.call/validate nodes and trace lifecycle of this server. */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions attached to every tool call's events and nodes. */
  readonly dimensions?: Dimensions;
}

const BASE_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'run_sql',
    description: 'Run one read-only SQL statement and return rows.',
    inputSchema: {
      type: 'object',
      properties: { sql: { type: 'string' } },
      required: ['sql'],
      additionalProperties: false,
    },
  },
  {
    name: 'engine_info',
    description: 'Return the engine id, dialect and row cap.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  ...SEMANTIC_TOOLS,
];

/**
 * The tool list, and the only place the list is built.
 *
 * `ask_question` is first-class rather than always-present-with-an-error: a client reads
 * `tools/list` to decide what it may call, so a tool that is listed and then fails on every
 * call is a capability the server claimed and does not have. The list is derived from the
 * same `options` the dispatcher reads, which is the property a second array would lose.
 */
export function toolsFor(options: McpServerOptions): readonly ToolDefinition[] {
  const tools: ToolDefinition[] = [BASE_TOOLS[0] as ToolDefinition];
  if (options.ask !== undefined) tools.push(askToolFor(options.ask.schema !== undefined));
  tools.push(...BASE_TOOLS.slice(1));
  if (options.graph !== undefined) tools.push(...graphToolsFor(options.graph.ports));
  if (options.knowledge !== undefined) tools.push(...knowledgeToolsFor(options.knowledge));
  return tools;
}

/** A tool error becomes a JSON-RPC error, never a thrown exception. */
function failureResponse(id: JsonRpcResponse['id'], failed: ToolFailure): JsonRpcResponse {
  return failed.data === undefined
    ? errorResponse(id, failed.code, failed.message)
    : errorResponse(id, failed.code, failed.message, failed.data);
}

function isFailure(value: unknown): value is ToolFailure {
  return typeof value === 'object' && value !== null && 'code' in value && 'message' in value;
}

function errorResponse(id: JsonRpcResponse['id'], code: number, message: string, data?: unknown): JsonRpcResponse {
  return data === undefined
    ? { jsonrpc: '2.0', id, error: { code, message } }
    : { jsonrpc: '2.0', id, error: { code, message, data } };
}

export function createMcpServer(options: McpServerOptions): {
  tools: readonly ToolDefinition[];
  handle(request: JsonRpcRequest): Promise<JsonRpcResponse | null>;
  handleLine(line: string): Promise<JsonRpcResponse | null>;
} {
  const name = options.name ?? 'nl2charts';
  const version = options.version ?? '0.1.0';
  const tools = toolsFor(options);

  const dispatch = async (toolName: string, args: Record<string, unknown>, id: JsonRpcResponse['id']): Promise<JsonRpcResponse> => {
    if (toolName === 'ask_question') {
      // Unreachable while the list is built from `options`, and checked anyway: a client
      // may call a tool it never listed, and the alternative to this branch is a call
      // that falls through to `unknown tool` and reads like the tool does not exist.
      if (options.ask === undefined) return errorResponse(id, -32602, 'ask_question requires a configured endpoint');
      const payload = await askQuestion(
        { runner: options.runner, ask: options.conversation === undefined ? options.ask : { ...options.ask, conversation: options.conversation } },
        args,
      );
      if (isFailure(payload)) return failureResponse(id, payload);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } };
    }
    if (toolName === 'engine_info') {
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(options.runner.capabilities) }] },
      };
    }
    if (toolName === 'query_metric') {
      const payload = await runQueryMetric(
        {
          runner: options.runner,
          ports: options.graph?.ports ?? [],
          ...(options.conversation === undefined ? {} : { conversation: options.conversation }),
        },
        args,
      );
      if (isFailure(payload)) return failureResponse(id, payload);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } };
    }
    if (toolName === 'explain_metric') {
      const payload = explainMetric(args);
      if (isFailure(payload)) return failureResponse(id, payload);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } };
    }
    if (toolName === 'describe_model') {
      const payload = describeModel(args);
      if (isFailure(payload)) return failureResponse(id, payload);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } };
    }
    if (toolName === 'explain_mark' || toolName === 'explain_lint_rule') {
      // Unreachable while the list is built from `options`, and checked anyway: a client may call a
      // tool it never listed, and this reads better than `unknown tool`.
      if (options.knowledge === undefined) return errorResponse(id, -32602, `${toolName} requires injected knowledge tables`);
      const payload = toolName === 'explain_mark' ? explainMark(options.knowledge, args) : explainLintRule(options.knowledge, args);
      if (isFailure(payload)) return failureResponse(id, payload);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } };
    }
    if (toolName === 'ask_sparql' || toolName === 'ask_cypher') {
      // Unreachable while the list is built from `options`, and checked anyway: a client may
      // call a tool it never listed, and this reads better than `unknown tool`.
      if (options.graph === undefined) return errorResponse(id, -32602, `${toolName} requires a registered graph backend`);
      const graph = options.conversation === undefined ? options.graph : { ...options.graph, conversation: options.conversation };
      const payload = await askGraph(graph, args, toolName === 'ask_sparql' ? 'sparql' : 'cypher');
      if (isFailure(payload)) return failureResponse(id, payload);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } };
    }
    if (toolName !== 'run_sql') return errorResponse(id, -32602, `unknown tool: ${toolName}`);
    const sql = args.sql;
    if (typeof sql !== 'string') return errorResponse(id, -32602, 'run_sql requires a string sql argument');
    try {
      const result = await options.runner.sql(sql);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ columns: result.columns, rows: result.rows, truncated: result.truncated }),
            },
          ],
          isError: false,
        },
      };
    } catch (error) {
      // A runner failure is reported as a tool error, never as a transport crash.
      return isNl2ChartsError(error)
        ? errorResponse(id, -32000, `${error.code}: ${error.message}`, error.details)
        : errorResponse(id, -32000, String(error));
    }
  };

  const callTool = async (
    toolName: string,
    args: Record<string, unknown>,
    id: JsonRpcResponse['id'],
  ): Promise<JsonRpcResponse> => {
    const runtime = createCallbackRuntime({
      ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
      ...(options.observability === undefined ? {} : { observability: options.observability }),
      ...(options.dimensions === undefined ? {} : { dimensions: options.dimensions }),
      surface: 'mcp_tool',
    });
    const trace = runtime.startTrace('mcp_tool', { attrs: { 'nl2charts.tool': toolName } });
    const callNode = runtime.startNode('tool.call', { tool: toolName });
    const inputOk = args !== null && typeof args === 'object' && !Array.isArray(args);
    const validateNode = runtime.startNode('validate', { validator: 'tool.input', target: 'tool_input' });
    runtime.validation({
      stage: 'validate',
      validator: 'tool.input',
      target: 'tool_input',
      ok: inputOk,
      ...(inputOk ? {} : { reason: 'invalid-arguments' }),
    });
    validateNode.end({
      payload: { ok: inputOk, ...(inputOk ? {} : { reason: 'invalid-arguments' }) },
      status: inputOk ? 'ok' : 'skipped',
    });
    try {
      const response = await dispatch(toolName, args, id);
      const failed = response.error !== undefined;
      const errorCode = failed
        ? ((): string | undefined => {
            const data = response.error?.data;
            return typeof data === 'object' && data !== null && 'code' in data && typeof (data as { code?: unknown }).code === 'string'
              ? (data as { code: string }).code
              : undefined;
          })()
        : undefined;
      callNode.end({
        payload: { ok: !failed, ...(errorCode === undefined ? {} : { errorCode }) },
        status: failed ? 'error' : 'ok',
      });
      runtime.finishTrace(trace, { status: failed ? 'error' : 'ok', ...(errorCode === undefined ? {} : { errorCode: errorCode as never }) });
      return response;
    } catch (error) {
      callNode.end({
        payload: { ok: false },
        status: 'error',
        ...(isNl2ChartsError(error) ? { errorCode: error.code } : {}),
      });
      runtime.finishTrace(trace, {
        status: 'error',
        ...(isNl2ChartsError(error) ? { errorCode: error.code } : {}),
      });
      throw error;
    }
  };

  return {
    tools,
    async handle(request) {
      if (request.jsonrpc !== '2.0') return errorResponse(request.id ?? null, -32600, 'jsonrpc must be "2.0"');
      const id = request.id ?? null;
      if (id === null && request.method.startsWith('notifications/')) return null;

      switch (request.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-06-18',
              serverInfo: { name, version },
              capabilities: { tools: {} },
            },
          };
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools } };
        case 'tools/call': {
          const params = (request.params ?? {}) as { name?: unknown; arguments?: unknown };
          if (typeof params.name !== 'string') return errorResponse(id, -32602, 'tools/call requires a tool name');
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          return callTool(params.name, args, id);
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        default:
          return errorResponse(id, -32601, `method not found: ${request.method}`);
      }
    },
    async handleLine(line) {
      const request = JSON.parse(line) as JsonRpcRequest;
      return this.handle(request);
    },
  };
}

/** Wire a server to newline-delimited streams (stdio, socket, test pipeline). */
export async function attachStreams(
  server: ReturnType<typeof createMcpServer>,
  input: AsyncIterable<string>,
  write: (chunk: string) => void,
): Promise<void> {
  let buffer = '';
  for await (const chunk of input) {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        const response = await server.handleLine(line);
        if (response) write(encodeMessage(response));
      }
      index = buffer.indexOf('\n');
    }
  }
}
