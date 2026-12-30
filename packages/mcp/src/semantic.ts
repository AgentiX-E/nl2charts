import { DEFAULT_IRI_BASE, compileQuery, deriveGraphMapping, renderSemanticGuide, targetCapabilities } from '@agentix-e/nl2charts-core/semantic';
import { conversationRefusal, describeMetricQuery, schemaDigest, semanticModelDigest } from '@agentix-e/nl2charts-core/conversation';
import type { ConversationTurn } from '@agentix-e/nl2charts-core/conversation';
import type { MetricQuery, QueryTarget, SemanticModel, TargetCapabilities } from '@agentix-e/nl2charts-core/semantic';
import type { Runner } from '@agentix-e/nl2charts-core';
import type { GraphDbPort, OntologyDbPort } from '@agentix-e/nl2charts-spec';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { ToolDefinition } from './server.js';
import { SESSION_ID_PROPERTY, failureOf, isFailure, notConfigured, sessionIdOf } from './session.js';
import type { SessionOptions } from './session.js';

/**
 * The semantic layer as tools.
 *
 * `run_sql` lets an agent write SQL, which means it can write the wrong SQL — the
 * failure this whole project exists to measure. These two tools move the decision
 * into the semantic model: the caller names a metric and dimensions, and the
 * compiler produces the statement. `explain_metric` returns the same compilation
 * without executing it, so an agent can inspect the plan before paying for rows.
 *
 * `target` selects the output language (`sql` default, `sparql` or `cypher`). A graph target is
 * compiled against the same model and capability profile; executing one requires a registered
 * graph port, which the host injects — this package never opens a database of its own.
 */

const TARGETS: readonly QueryTarget[] = ['sql', 'sparql', 'cypher'];

const TARGET_PROPERTY = {
  type: 'string',
  enum: ['sql', 'sparql', 'cypher'],
  description: 'Compilation target. Defaults to sql; sparql and cypher need a registered graph backend.',
} as const;

const BACKEND_PROPERTY = {
  type: 'string',
  description: 'Which registered graph backend to use. Required only when more than one speaks the target.',
} as const;

const MODEL_SCHEMA = {
  type: 'object',
  description: 'Semantic model: tables, relationships, dimensions and metrics.',
  properties: {
    name: { type: 'string' },
    tables: { type: 'array', items: { type: 'object' } },
    relationships: { type: 'array', items: { type: 'object' } },
    dimensions: { type: 'array', items: { type: 'object' } },
    metrics: { type: 'array', items: { type: 'object' } },
  },
  required: ['name', 'tables', 'metrics'],
  additionalProperties: false,
} as const;

const QUERY_SCHEMA = {
  type: 'object',
  description: 'Metric query: which measures, grouped by which dimensions.',
  properties: {
    metrics: { type: 'array', items: { type: 'string' }, minItems: 1 },
    dimensions: { type: 'array', items: { type: 'string' } },
    filters: { type: 'array', items: { type: 'object' } },
    limit: { type: 'integer', minimum: 1 },
  },
  required: ['metrics'],
  additionalProperties: false,
} as const;

export const SEMANTIC_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'query_metric',
    description:
      'Compile a metric query against a semantic model, run it read-only, and return rows. Prefer this over run_sql: the metric definition is applied here rather than remembered by the caller. The optional target compiles the same query to SQL, SPARQL or Cypher; a graph target executes on the registered backend.',
    inputSchema: {
      type: 'object',
      properties: {
        model: MODEL_SCHEMA,
        query: QUERY_SCHEMA,
        target: TARGET_PROPERTY,
        backend: BACKEND_PROPERTY,
        sessionId: SESSION_ID_PROPERTY,
      },
      required: ['model', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'explain_metric',
    description:
      'Compile a metric query and return the statement, the target capability profile and the plan before and after optimization, without running it. Use it to check what the metric means before spending a query.',
    inputSchema: {
      type: 'object',
      properties: {
        model: MODEL_SCHEMA,
        query: QUERY_SCHEMA,
        target: TARGET_PROPERTY,
        optimize: { type: 'boolean', description: 'Include the optimized plan. Defaults to true.' },
      },
      required: ['model', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'describe_model',
    description:
      'Describe a semantic model: its metric names, dimension names, each target capability profile and a readable guide with definitions, grains, join paths and rules. Call it before query_metric to learn the vocabulary and pick a target.',
    inputSchema: {
      type: 'object',
      properties: { model: MODEL_SCHEMA },
      required: ['model'],
      additionalProperties: false,
    },
  },
];

/** A tool failure the transport reports as an error response, never a crash. */
export interface ToolFailure {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

const INVALID = -32602;

function asModel(value: unknown): SemanticModel | ToolFailure {
  if (value === null || typeof value !== 'object') {
    return { code: INVALID, message: 'query_metric requires a model object' };
  }
  const candidate = value as Partial<SemanticModel>;
  if (typeof candidate.name !== 'string' || !Array.isArray(candidate.tables) || !Array.isArray(candidate.metrics)) {
    return { code: INVALID, message: 'a model needs a name, tables and metrics' };
  }
  return {
    name: candidate.name,
    tables: candidate.tables,
    relationships: Array.isArray(candidate.relationships) ? candidate.relationships : [],
    dimensions: Array.isArray(candidate.dimensions) ? candidate.dimensions : [],
    metrics: candidate.metrics,
  };
}

function asQuery(value: unknown): MetricQuery | ToolFailure {
  if (value === null || typeof value !== 'object') {
    return { code: INVALID, message: 'query_metric requires a query object' };
  }
  const candidate = value as Partial<MetricQuery>;
  if (!Array.isArray(candidate.metrics) || candidate.metrics.length === 0) {
    return { code: INVALID, message: 'a query needs at least one metric' };
  }
  return candidate as MetricQuery;
}

export interface SemanticContext {
  readonly runner: Runner;
  /**
   * The conversation store, when this deployment keeps sessions.
   *
   * Present means `query_metric` may carry `sessionId`: the resolved semantic turn is appended to
   * the session and its index is returned. Absent means a `sessionId` argument is refused with
   * `SESSION_NOT_CONFIGURED`.
   */
  readonly conversation?: SessionOptions;
  /** The semantic model of the last turn's dialogue card; read for the follow-up card only. */
  readonly dialogueContext?: never;
  /**
   * Registered graph backends, when this deployment registered any.
   *
   * A `sparql` target executes on a port with `sparql`, a `cypher` target on a port with `cypher`.
   * Compilation and `explain_metric` never need a port; execution does.
   */
  readonly ports?: readonly (GraphDbPort | OntologyDbPort)[];
}

function targetOf(args: Record<string, unknown>, tool: string): QueryTarget | ToolFailure {
  const raw = args.target;
  if (raw === undefined) return 'sql';
  if (typeof raw === 'string' && (TARGETS as readonly string[]).includes(raw)) return raw as QueryTarget;
  return { code: INVALID, message: `${tool} target must be one of sql, sparql or cypher` };
}

function backendOf(args: Record<string, unknown>, tool: string): string | undefined | ToolFailure {
  const raw = args.backend;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { code: INVALID, message: `${tool} backend must be a non-empty string` };
  }
  return raw;
}

function speaks(port: GraphDbPort | OntologyDbPort, target: 'sparql' | 'cypher'): boolean {
  return target === 'sparql'
    ? typeof (port as OntologyDbPort).sparql === 'function'
    : typeof (port as GraphDbPort).cypher === 'function';
}

function selectPort(
  ports: readonly (GraphDbPort | OntologyDbPort)[],
  target: 'sparql' | 'cypher',
  backend: string | undefined,
): GraphDbPort | OntologyDbPort | ToolFailure {
  const candidates = ports.filter((port) => speaks(port, target));
  const available = candidates.map((port) => port.name).join(', ');
  if (candidates.length === 0) return { code: INVALID, message: `no ${target} backend is registered` };
  if (backend === undefined) {
    if (candidates.length === 1) return candidates[0] as GraphDbPort | OntologyDbPort;
    return { code: INVALID, message: `name a backend: this deployment has ${available}` };
  }
  const match = candidates.find((port) => port.name === backend);
  return match ?? { code: INVALID, message: `no ${target} backend named ${backend}; available: ${available}` };
}

interface TargetDescription extends TargetCapabilities {
  readonly available: boolean;
  /** Tables a graph target cannot identify, when the mapping has no key for them. */
  readonly missingKeys?: readonly string[];
  readonly refusal?: { readonly code: string; readonly message: string };
}

function mappingOf(model: SemanticModel):
  | { readonly mapping: ReturnType<typeof deriveGraphMapping> }
  | { readonly refusal: { readonly code: string; readonly message: string } } {
  try {
    return { mapping: deriveGraphMapping(model, { iriBase: DEFAULT_IRI_BASE }) };
  } catch (error) {
    const detail = isNl2ChartsError(error) ? (error.details as { code?: string } | undefined)?.code : undefined;
    const message = error instanceof Error ? error.message : String(error);
    return { refusal: { code: detail ?? 'MAPPING_FAILED', message } };
  }
}

function describeTargets(model: SemanticModel): Readonly<Record<QueryTarget, TargetDescription>> {
  const mapped = mappingOf(model);
  if ('refusal' in mapped) {
    const unavailable = (target: 'sparql' | 'cypher'): TargetDescription => ({
      ...targetCapabilities(target),
      available: false,
      refusal: mapped.refusal,
    });
    return {
      sql: { ...targetCapabilities('sql'), available: true },
      sparql: unavailable('sparql'),
      cypher: unavailable('cypher'),
    };
  }
  const missingKeys = model.tables.map((table) => table.name).filter((name) => mapped.mapping.keys[name] === undefined);
  const graph = (target: 'sparql' | 'cypher'): TargetDescription => ({
    ...targetCapabilities(target),
    available: true,
    missingKeys,
  });
  return {
    sql: { ...targetCapabilities('sql'), available: true },
    sparql: graph('sparql'),
    cypher: graph('cypher'),
  };
}

async function recordSemanticTurn(
  conversation: SessionOptions,
  sessionId: string,
  model: SemanticModel,
  query: MetricQuery,
  request: ConversationTurn['request'],
  outcome: { readonly columns: readonly string[]; readonly rows: number },
): Promise<number | ToolFailure> {
  const scope = schemaDigest(
    model.tables.map((table) => ({
      table: table.name,
      columns: table.columns.map((column) => ({ name: column.name, type: column.type })),
    })),
  );
  const turns = await conversation.store.load(sessionId);
  const last = turns[turns.length - 1];
  if (last !== undefined && last.schemaDigest !== scope) {
    return failureOf(
      conversationRefusal('SESSION_SCOPE_CHANGED', 'the session was started over a different model scope', {
        expected: last.schemaDigest,
        got: scope,
      }),
    );
  }
  const index = last === undefined ? 0 : last.index + 1;
  const description = describeMetricQuery(query);
  const turn: ConversationTurn = {
    index,
    question: description,
    standalone: description,
    request,
    outcome: { status: 'ok', columns: outcome.columns, rows: outcome.rows },
    schemaDigest: scope,
  };
  await conversation.store.append(sessionId, turn);
  return index;
}

/** Compile and run. Returns the payload object the tool encodes as text. */
export async function runQueryMetric(
  context: SemanticContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | ToolFailure> {
  const model = asModel(args.model);
  if (isFailure(model)) return model;
  const query = asQuery(args.query);
  if (isFailure(query)) return query;
  const sessionId = sessionIdOf(args, 'query_metric');
  if (isFailure(sessionId)) return sessionId;
  if (sessionId !== undefined && context.conversation === undefined) return notConfigured('query_metric');
  const target = targetOf(args, 'query_metric');
  if (isFailure(target)) return target;
  const backend = backendOf(args, 'query_metric');
  if (isFailure(backend)) return backend;
  try {
    if (target === 'sql') {
      const compiled = compileQuery(query, model);
      // A client's limit is a request, not a permission. Passing it straight to the
      // runner would let a caller ask for 5,000 rows from a server configured for
      // 1,000 — the runner treats an explicit limit as the cap, so the clamp has to
      // happen here.
      const cap = context.runner.capabilities.maxRows;
      const requested = typeof query.limit === 'number' ? Math.trunc(query.limit) : cap;
      const result = await context.runner.sql(compiled.sql, { limit: Math.min(Math.max(1, requested), cap) });
      const payload: Record<string, unknown> = {
        sql: compiled.sql,
        columns: result.columns,
        rows: result.rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
      };
      if (sessionId !== undefined && context.conversation !== undefined) {
        const index = await recordSemanticTurn(
          context.conversation,
          sessionId,
          model,
          query,
          { language: 'semantic', query, modelDigest: semanticModelDigest(model) },
          { columns: result.columns, rows: result.rowCount },
        );
        if (isFailure(index)) return index;
        return { ...payload, turnIndex: index };
      }
      return payload;
    }
    const compiled = compileQuery(query, model, { target });
    const port = selectPort(context.ports ?? [], target, backend);
    if (isFailure(port)) return port;
    const envelope =
      target === 'sparql'
        ? await (port as OntologyDbPort).sparql(compiled.statement)
        : await (port as GraphDbPort).cypher(compiled.statement);
    const rows = envelope.rows.map((row) =>
      Object.fromEntries(envelope.columns.map((column, index) => [column, row[index]])),
    );
    const payload: Record<string, unknown> = {
      target,
      language: target,
      statement: compiled.statement,
      columns: envelope.columns,
      rows,
      rowCount: rows.length,
    };
    if (sessionId !== undefined && context.conversation !== undefined) {
      const index = await recordSemanticTurn(
        context.conversation,
        sessionId,
        model,
        query,
        { language: target, statement: compiled.statement },
        { columns: envelope.columns, rows: rows.length },
      );
      if (isFailure(index)) return index;
      return { ...payload, turnIndex: index };
    }
    return payload;
  } catch (error) {
    return failureOf(error);
  }
}

/** Compile, explain, do not run. */
export function explainMetric(
  args: Record<string, unknown>,
): Record<string, unknown> | ToolFailure {
  const model = asModel(args.model);
  if (isFailure(model)) return model;
  const query = asQuery(args.query);
  if (isFailure(query)) return query;
  const target = targetOf(args, 'explain_metric');
  if (isFailure(target)) return target;
  const optimize = args.optimize !== false;
  try {
    if (target === 'sql') {
      const optimized = compileQuery(query, model);
      const plain = compileQuery(query, model, { optimize: false });
      return {
        target,
        language: target,
        statement: optimized.sql,
        capabilities: targetCapabilities(target),
        sql: plain.sql,
        optimizedSql: optimized.sql,
        plan: plain.plan,
        nodeCount: optimized.plan.nodeCount,
        ...(optimize ? { optimizedPlan: optimized.optimizedPlan } : {}),
        stages: ['plan', 'optimize', 'lower', 'render'],
      };
    }
    const optimized = compileQuery(query, model, { target });
    const plain = compileQuery(query, model, { target, optimize: false });
    return {
      target,
      language: target,
      statement: optimized.statement,
      capabilities: targetCapabilities(target),
      columns: optimized.columns,
      plan: plain.plan,
      nodeCount: optimized.plan.nodeCount,
      ...(optimize ? { optimizedPlan: optimized.optimizedPlan } : {}),
      stages: ['plan', 'optimize', 'lower', 'render'],
    };
  } catch (error) {
    return failureOf(error);
  }
}

/** Describe a model without executing anything. */
export function describeModel(args: Record<string, unknown>): Record<string, unknown> | ToolFailure {
  const model = asModel(args.model);
  if (isFailure(model)) return model;
  return {
    metrics: model.metrics.map((metric) => metric.name),
    dimensions: model.dimensions.map((dimension) => dimension.name),
    guide: renderSemanticGuide(model),
    targets: describeTargets(model),
  };
}
