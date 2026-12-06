/**
 * The tool boundary: a whitelist of arguments, and a refusal for anything that looks like SQL.
 *
 * A generative-UI host exposes tools to a model, and the cheapest way to lose the guarantee this
 * product sells is to accept a `sql` argument "just for now": from that moment the model writes
 * statements again and the guard, the repair loop and the provenance all sit downstream of a
 * decision the model made. So the accepted arguments are a closed list, the denied ones are
 * named, and a *value* that looks like a statement is refused even under an accepted name —
 * `question: "SELECT * FROM orders"` is the same violation spelled politely.
 *
 * There is no `query` argument either: the caller passes a reference to a result set the server
 * already has, which is what keeps every number on the chart traceable to one executed query.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/** Argument names that would hand statement text to a tool. Refused by name, before values. */
export const DENIED_ARGS = ['sql', 'statement', 'query', 'ddl', 'script', 'exec'] as const;

/** The arguments a presentation tool accepts. Anything else is refused, not ignored. */
export interface QueryArgsValue {
  /** A reference to a result set the server holds, not the result set itself. */
  readonly queryRef: string;
  /** The question the caller asked, in its own words. Used for the title and the alt text. */
  readonly question?: string;
  /** How many rows the chart may carry; the server clamps it. */
  readonly limit?: number;
  /** The mark the caller would prefer. Recorded, never adopted — the server decides. */
  readonly preferredMark?: string;
}

export type QueryArgsResult = { readonly ok: true; readonly value: QueryArgsValue } | { readonly ok: false; readonly problem: string };

const STATEMENT_SHAPE = /\b(select|insert|update|delete|drop|create|alter|merge|truncate)\b/i;

/**
 * The whitelist, as a function.
 *
 * `QueryArgs` is exported as a value rather than only as a type because the host needs to
 * validate at the boundary it owns: a JSON-RPC server, a React callback and a test all have to
 * agree on what a valid call is, and three copies of that agreement is three behaviours.
 */
export const QueryArgs = {
  accept(value: unknown): QueryArgsResult {
    if (typeof value !== 'object' || value === null) return { ok: false, problem: 'arguments must be an object' };
    const record = value as Record<string, unknown>;
    for (const denied of DENIED_ARGS) {
      if (denied in record) return { ok: false, problem: `${denied} is not an accepted argument: pass a queryRef` };
    }
    const queryRef = record['queryRef'];
    if (typeof queryRef !== 'string' || queryRef.trim().length === 0) {
      return { ok: false, problem: 'queryRef is required and must be a non-empty string' };
    }
    if (STATEMENT_SHAPE.test(queryRef)) {
      return { ok: false, problem: 'queryRef looks like a statement: it must name a result set, not SQL' };
    }
    const question = record['question'];
    if (question !== undefined && typeof question !== 'string') {
      return { ok: false, problem: 'question must be a string when present' };
    }
    if (typeof question === 'string' && STATEMENT_SHAPE.test(question)) {
      return { ok: false, problem: 'question looks like a statement: ask a question in words' };
    }
    const limit = record['limit'];
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1)) {
      return { ok: false, problem: 'limit must be a finite number of at least 1' };
    }
    const preferredMark = record['preferredMark'];
    if (preferredMark !== undefined && typeof preferredMark !== 'string') {
      return { ok: false, problem: 'preferredMark must be a string when present' };
    }
    return {
      ok: true,
      value: {
        queryRef,
        ...(typeof question === 'string' ? { question } : {}),
        ...(typeof limit === 'number' ? { limit: Math.trunc(limit) } : {}),
        ...(typeof preferredMark === 'string' ? { preferredMark } : {}),
      },
    };
  },
} as const;

/** One tool as a host protocol states it. Structural, so no transport package is imported. */
export interface HostToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface HostToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

/**
 * Translate MCP tool definitions into the host's spec shape, preserving order.
 *
 * Order is preserved rather than sorted: a host's tool list is the prompt, and two deployments
 * whose lists differ only in order send different prompts — which makes an accuracy comparison
 * between them a comparison of two things at once.
 */
export function toToolSpecs(tools: readonly HostToolDefinition[]): readonly HostToolSpec[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
}

export interface ToolResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/**
 * Handle one tool call at the boundary.
 *
 * A 400 never echoes the offending value: the response is a place a model reads, and a body that
 * repeats the statement it refused is a second copy of the statement. The success body carries
 * the accepted arguments and nothing else, which is what makes "no SELECT leaves this function"
 * a property a test can check rather than a promise.
 */
export function handleToolRequest(request: unknown): ToolResponse {
  if (typeof request !== 'object' || request === null) {
    return { status: 400, body: { error: 'TOOL_ARGUMENT_DENIED', message: 'a tool call must be an object' } };
  }
  const record = request as Record<string, unknown>;
  const name = record['name'];
  if (typeof name !== 'string' || name.length === 0) {
    return { status: 400, body: { error: 'TOOL_ARGUMENT_DENIED', message: 'a tool call needs a tool name' } };
  }
  const accepted = QueryArgs.accept(record['arguments']);
  if (!accepted.ok) {
    return { status: 400, body: { error: 'TOOL_ARGUMENT_DENIED', message: accepted.problem } };
  }
  return { status: 200, body: { tool: name, arguments: accepted.value } };
}

/** Throw the boundary refusal, for a caller that would rather catch than branch on a status. */
export function assertQueryArgs(value: unknown): QueryArgsValue {
  const accepted = QueryArgs.accept(value);
  if (accepted.ok) return accepted.value;
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', accepted.problem, undefined, { arguments: Object.keys((value as object) ?? {}) });
}
