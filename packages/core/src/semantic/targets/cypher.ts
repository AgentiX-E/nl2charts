import { quoteCypherIdentifier, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { AggregateSpec, PlanNode } from '../plan.js';
import type { ExprAst } from '../expr.js';
import type { ResolvedPredicate, ScalarType, SemanticModel } from '../model.js';
import { columnOf } from '../model.js';
import type { GraphMapping } from './types.js';
import { relationshipId } from './mapping.js';

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const QUOTED_COLUMN = /^"((?:[^"]|"")*)"$/;
const DATE_TRUNC = /^date_trunc\('([a-z]+)', "((?:[^"]|"")*)"\)$/;

function badLiteral(message: string): never {
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', message, undefined, { code: 'BAD_LITERAL' });
}

function numberText(n: number): string {
  if (!Number.isFinite(n)) badLiteral(`"${String(n)}" is not a finite number`);
  return String(n);
}

function dateText(value: string | number | boolean | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) badLiteral('invalid date value');
    return value.toISOString().slice(0, 10);
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  if (match === null) badLiteral(`"${String(value)}" is not an ISO date`);
  return match[1] as string;
}

/** Escape a string for a single-quoted Cypher literal. */
export function escapeCypherString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/**
 * A literal value for the Cypher target, shaped from the column's declared type.
 *
 * Numbers are unquoted, booleans are `true`/`false`, dates are quoted ISO days (the graph
 * materialiser stores them as strings) and strings are single-quoted with backslash escapes.
 * The materialiser in `devkit` writes the same values, so a node property and a query literal
 * cannot disagree about their lexical form.
 */
export function cypherLiteral(value: string | number | boolean | Date, type: ScalarType): string {
  if (type === 'number') {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) badLiteral(`"${String(value)}" is not a finite number`);
    return numberText(n);
  }
  if (type === 'boolean') {
    const b = typeof value === 'boolean' ? value : value === 'true';
    return b ? 'true' : 'false';
  }
  if (type === 'date') return `'${dateText(value)}'`;
  return `'${escapeCypherString(String(value))}'`;
}

function unsupported(message: string, details: Record<string, unknown> = {}): never {
  throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', message, undefined, {
    code: 'TARGET_UNSUPPORTED_FEATURE',
    target: 'cypher',
    ...details,
  });
}

function maskedColumn(table: string, column: string): never {
  throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `column ${table}.${column} has no property mapping`, undefined, {
    code: 'TARGET_UNSUPPORTED_FEATURE',
    target: 'cypher',
    feature: 'maskedColumn',
    column: `${table}.${column}`,
  });
}

function checkIdent(name: string): string {
  if (!VAR_NAME.test(name)) {
    unsupported(`identifier "${name}" is not a Cypher variable name`, { feature: 'identifier', identifier: name });
  }
  return name;
}

function sanitizeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_]/g, '_');
}

function variable(prefix: string, nodeId: string, alias: string): string {
  return `v_${prefix}${sanitizeId(nodeId)}_${checkIdent(alias)}`;
}

function numericLiteral(n: number): string {
  return Number.isInteger(n) ? String(n) : numberText(n);
}

function quotedName(raw: string): string {
  return raw.replace(/""/g, '"');
}

function predicateValue(predicate: ResolvedPredicate, target: string, type: ScalarType): string {
  switch (predicate.op) {
    case 'is null':
      return `${target} IS NULL`;
    case 'is not null':
      return `${target} IS NOT NULL`;
    case 'in': {
      if (!Array.isArray(predicate.value)) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'IN requires a list value', undefined, { code: 'BAD_PREDICATE' });
      }
      return `${target} IN [${predicate.value.map((entry) => cypherLiteral(entry, type)).join(', ')}]`;
    }
    default: {
      const op = predicate.op === '!=' ? '<>' : predicate.op;
      return `${target} ${op} ${cypherLiteral(predicate.value as string | number | boolean, type)}`;
    }
  }
}

interface Correlation {
  readonly outerVar: string;
  readonly readAlias: string;
}

interface LowerContext {
  readonly model: SemanticModel;
  readonly mapping: GraphMapping;
  readonly carry: readonly string[];
  readonly correlation?: readonly Correlation[];
  readonly matchKind?: 'MATCH' | 'OPTIONAL MATCH';
}

interface OrderTerm {
  readonly variable: string;
  readonly direction: 'ASC' | 'DESC';
}

interface UnionBlock {
  readonly statement: string;
  readonly columns: readonly string[];
}

interface Block {
  readonly statements: readonly string[];
  /** Relation column -> Cypher variable in scope at the end of `statements`. */
  readonly vars: ReadonlyMap<string, string>;
  readonly orderBy?: readonly OrderTerm[];
  readonly limit?: number;
  readonly union?: UnionBlock;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function orderText(term: OrderTerm): string {
  return `${term.variable} ${term.direction}`;
}

/** Materialise a pending sort or limit as a clause before another node consumes the relation. */
function flush(block: Block, ctx: LowerContext): Block {
  if (block.union !== undefined) return block;
  const hasOrder = block.orderBy !== undefined && block.orderBy.length > 0;
  if (!hasOrder && block.limit === undefined) return block;
  const scope = unique([...ctx.carry, ...block.vars.values()]);
  const parts = [`WITH ${scope.join(', ')}`];
  if (hasOrder) parts.push(`ORDER BY ${(block.orderBy as readonly OrderTerm[]).map(orderText).join(', ')}`, 'SKIP 0');
  if (block.limit !== undefined) parts.push(`LIMIT ${Math.max(0, Math.trunc(block.limit))}`);
  return { statements: [...block.statements, parts.join(' ')], vars: block.vars };
}

function relationshipOfStep(
  env: { readonly model: SemanticModel; readonly mapping: GraphMapping },
  step: { readonly fromTable: string; readonly fromColumn: string; readonly toTable: string; readonly toColumn: string },
): { readonly type: string; readonly reversed: boolean } {
  for (const relationship of env.model.relationships) {
    if (
      relationship.from === step.fromTable &&
      relationship.on.from === step.fromColumn &&
      relationship.to === step.toTable &&
      relationship.on.to === step.toColumn
    ) {
      return { type: env.mapping.relationshipOf[relationshipId(relationship)] as string, reversed: false };
    }
    if (
      relationship.to === step.fromTable &&
      relationship.on.to === step.fromColumn &&
      relationship.from === step.toTable &&
      relationship.on.from === step.toColumn
    ) {
      return { type: env.mapping.relationshipOf[relationshipId(relationship)] as string, reversed: true };
    }
  }
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `no relationship joins ${step.fromTable}.${step.fromColumn} to ${step.toTable}.${step.toColumn}`, undefined, {
    code: 'UNKNOWN_RELATIONSHIP',
    from: `${step.fromTable}.${step.fromColumn}`,
    to: `${step.toTable}.${step.toColumn}`,
  });
}

function existsPattern(
  filter: NonNullable<ResolvedPredicate['exists']>,
  rowVar: string,
  index: number,
  prefix: string,
  nodeId: string,
  env: { readonly model: SemanticModel; readonly mapping: GraphMapping },
): string {
  const base = `${prefix}${sanitizeId(nodeId)}_x${index}`;
  let path = `(${rowVar})`;
  let current = rowVar;
  filter.steps.forEach((step, stepIndex) => {
    const next = `${base}_s${stepIndex}`;
    const relationship = relationshipOfStep(env, step);
    const edge = quoteCypherIdentifier(relationship.type);
    path += relationship.reversed ? `<-[:${edge}]-(${next})` : `-[:${edge}]->(${next})`;
    current = next;
  });
  const inner = filter.predicate;
  const type = columnOf(env.model, inner.table, inner.column).type;
  const property = env.mapping.propertyOf[inner.table]?.[inner.column];
  if (property === undefined) maskedColumn(inner.table, inner.column);
  const value = `${current}.${quoteCypherIdentifier(property)}`;
  return `EXISTS { MATCH ${path} WHERE ${predicateValue(inner, value, type)} }`;
}

function exprCypher(ast: ExprAst, vars: ReadonlyMap<string, string>): string {
  switch (ast.type) {
    case 'ref': {
      const variableName = vars.get(ast.name);
      if (variableName === undefined) throw new Error(`expression references unbound column "${ast.name}"`);
      return variableName;
    }
    case 'number':
      return numericLiteral(ast.value);
    case 'date_shift':
      unsupported('the Cypher target has no date arithmetic for date_shift', { feature: 'expression' });
    default: {
      const left = exprCypher(ast.left, vars);
      const right = exprCypher(ast.right, vars);
      if (ast.op === '/') return `(CAST(${left} AS DOUBLE) / CAST(${right} AS DOUBLE))`;
      return `(${left} ${ast.op} ${right})`;
    }
  }
}

function grainCypher(grain: string, variableName: string): string {
  if (grain === 'day') return variableName;
  if (grain === 'month') return `(left(${variableName}, 7) + '-01')`;
  if (grain === 'year') return `(left(${variableName}, 4) + '-01-01')`;
  unsupported(`the Cypher target cannot truncate a date to ${grain}`, { feature: 'timeGrain', grain });
}

function groupExprCypher(expr: string, vars: ReadonlyMap<string, string>): string {
  const quoted = QUOTED_COLUMN.exec(expr);
  if (quoted !== null) {
    const column = quotedName(quoted[1] as string);
    const variableName = vars.get(column);
    if (variableName === undefined) throw new Error(`group expression names unbound column "${column}"`);
    return variableName;
  }
  const trunc = DATE_TRUNC.exec(expr);
  if (trunc !== null) {
    const column = quotedName(trunc[2] as string);
    const variableName = vars.get(column);
    if (variableName === undefined) throw new Error(`group expression names unbound column "${column}"`);
    return grainCypher(trunc[1] as string, variableName);
  }
  unsupported(`the Cypher target cannot render group expression ${expr}`, { feature: 'groupExpression' });
}

const AGGREGATE_FUNCTIONS: Readonly<Record<string, string>> = {
  sum: 'sum',
  avg: 'avg',
  count: 'count',
  min: 'min',
  max: 'max',
};

function aggregateCypher(
  spec: AggregateSpec,
  input: Block,
  env: { readonly model: SemanticModel },
): string {
  if (spec.type === 'sum') {
    const source = input.vars.get(spec.source);
    if (source === undefined) throw new Error(`aggregate sums unbound column "${spec.source}"`);
    return `sum(${source})`;
  }
  if (spec.measure.kind === 'date_diff') {
    unsupported('the Cypher target has no date difference aggregate', { feature: 'expression', metric: spec.alias });
  }
  const column = spec.measure.column;
  if (spec.filter !== undefined && spec.filter.length > 0) {
    // Like SPARQL, a filtered aggregate is admitted only where SQL's `count(*) FILTER (WHERE ...)`
    // has no null ambiguity; any other filtered aggregate would turn NULL into zero.
    if (!(spec.fn === 'count' && column === '*')) {
      unsupported('the Cypher target cannot express a filtered aggregate other than count(*)', {
        feature: 'filteredAggregate',
        metric: spec.alias,
      });
    }
    const conditions = spec.filter.map((predicate) => {
      if (predicate.exists !== undefined || predicate.aggregate !== undefined) {
        unsupported('the Cypher target cannot express a nested predicate in an aggregate filter', {
          feature: 'filteredAggregate',
          metric: spec.alias,
        });
      }
      const variableName = input.vars.get(predicate.column);
      if (variableName === undefined) throw new Error(`aggregate filter names unbound column "${predicate.column}"`);
      const type = columnOf(env.model, predicate.table, predicate.column).type;
      return predicateValue(predicate, variableName, type);
    });
    return `count(CASE WHEN ${conditions.join(' AND ')} THEN 1 ELSE NULL END)`;
  }
  if (spec.fn === 'median') {
    unsupported('the Cypher target has no median aggregate', { feature: 'medianAggregate', metric: spec.alias });
  }
  if (spec.fn === 'count_distinct') {
    if (column === '*') unsupported('count_distinct over rows has no Cypher form', { feature: 'aggregation', metric: spec.alias });
    const source = input.vars.get(column);
    if (source === undefined) throw new Error(`aggregate counts unbound column "${column}"`);
    return `count(DISTINCT ${source})`;
  }
  const fn = AGGREGATE_FUNCTIONS[spec.fn];
  if (fn === undefined) unsupported(`the Cypher target has no aggregate ${spec.fn}`, { feature: 'aggregation', metric: spec.alias });
  if (column === '*') return `${fn}(*)`;
  const source = input.vars.get(column);
  if (source === undefined) throw new Error(`aggregate names unbound column "${column}"`);
  return `${fn}(${source})`;
}

/**
 * Trace a right-side join column back to the read alias that binds it. A join pair names a
 * column of the right relation; the correlation is applied where the right read materialises,
 * so the chain of projections and group keys has to resolve to that read.
 */
function traceReadAlias(node: PlanNode, name: string): string | undefined {
  switch (node.kind) {
    case 'read': {
      const columns = node.columns ?? node.outputs.map((column) => ({ column, alias: column }));
      return columns.find((column) => column.alias === name)?.alias;
    }
    case 'aggregate': {
      const group = node.groupBy.find((entry) => entry.alias === name);
      if (group === undefined) return undefined;
      const quoted = QUOTED_COLUMN.exec(group.expr);
      if (quoted === null) return undefined;
      return traceReadAlias(node.input, quotedName(quoted[1] as string));
    }
    case 'compute':
    case 'window':
      if (node.alias === name) return undefined;
      return traceReadAlias(node.input, name);
    case 'project': {
      const column = node.columns.find((entry) => entry.alias === name);
      if (column === undefined) return undefined;
      return traceReadAlias(node.input, column.source);
    }
    case 'filter':
    case 'sort':
    case 'limit':
      return traceReadAlias(node.input, name);
    default:
      return undefined;
  }
}

function lowerNode(node: PlanNode, prefix: string, ctx: LowerContext): Block {
  switch (node.kind) {
    case 'read': {
      const columns = node.columns ?? node.outputs.map((column) => ({ column, alias: column }));
      const rowVar = `r_${prefix}${sanitizeId(node.id)}`;
      const table = node.table;
      const properties = new Map<string, string>();
      const items: string[] = [...ctx.carry];
      const vars = new Map<string, string>();
      for (const column of columns) {
        const property = ctx.mapping.propertyOf[table]?.[column.column];
        if (property === undefined) maskedColumn(table, column.column);
        properties.set(column.column, property);
        const variableName = variable(prefix, node.id, column.alias);
        vars.set(column.alias, variableName);
        items.push(`${rowVar}.${quoteCypherIdentifier(property)} AS ${variableName}`);
      }
      const conditions: string[] = [];
      let existsIndex = 0;
      for (const predicate of node.predicates) {
        if (predicate.exists !== undefined) {
          conditions.push(existsPattern(predicate.exists, rowVar, existsIndex, prefix, node.id, ctx));
          existsIndex += 1;
          continue;
        }
        if (predicate.aggregate !== undefined) {
          unsupported('the Cypher target cannot express a correlated aggregate predicate', {
            feature: 'aggregatePredicate',
            table: predicate.table,
          });
        }
        const property = properties.get(predicate.column);
        if (property === undefined) {
          throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `predicate names unmapped column ${table}.${predicate.column}`, undefined, {
            code: 'TARGET_UNSUPPORTED_FEATURE',
            target: 'cypher',
            feature: 'maskedColumn',
            column: `${table}.${predicate.column}`,
          });
        }
        const type = columnOf(ctx.model, table, predicate.column).type;
        conditions.push(predicateValue(predicate, `${rowVar}.${quoteCypherIdentifier(property)}`, type));
      }
      for (const correlation of ctx.correlation ?? []) {
        const column = columns.find((entry) => entry.alias === correlation.readAlias);
        if (column === undefined) throw new Error(`join correlation names unbound column "${correlation.readAlias}"`);
        const property = properties.get(column.column) as string;
        conditions.push(`${rowVar}.${quoteCypherIdentifier(property)} = ${correlation.outerVar}`);
      }
      const kind = ctx.correlation !== undefined ? (ctx.matchKind ?? 'MATCH') : 'MATCH';
      const label = ctx.mapping.classOf[table] as string;
      const head = `${kind} (${rowVar}:${quoteCypherIdentifier(label)})`;
      const statements = [conditions.length === 0 ? head : `${head} WHERE ${conditions.join(' AND ')}`];
      if (items.length > 0) statements.push(`WITH ${items.join(', ')}`);
      return { statements, vars };
    }
    case 'aggregate': {
      const input = flush(lowerNode(node.input, `${prefix}i${sanitizeId(node.input.id)}_`, ctx), ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      const vars = new Map<string, string>();
      const items: string[] = [...ctx.carry];
      for (const group of node.groupBy) {
        const expression = groupExprCypher(group.expr, input.vars);
        const variableName = variable(prefix, node.id, group.alias);
        vars.set(group.alias, variableName);
        items.push(`${expression} AS ${variableName}`);
      }
      for (const spec of node.aggregates) {
        const expression = aggregateCypher(spec, input, ctx);
        const variableName = variable(prefix, node.id, spec.alias);
        vars.set(spec.alias, variableName);
        items.push(`${expression} AS ${variableName}`);
      }
      return { statements: [...input.statements, `WITH ${items.join(', ')}`], vars };
    }
    case 'join': {
      if (ctx.correlation !== undefined) unsupported('the Cypher target cannot correlate a join branch', { feature: 'join' });
      const left = flush(lowerNode(node.left, `${prefix}L${sanitizeId(node.left.id)}_`, ctx), ctx);
      if (left.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      const carry = unique([...ctx.carry, ...left.vars.values()]);
      const correlation: Correlation[] = node.pairs.map((pair) => {
        const outerVar = left.vars.get(pair.left);
        if (outerVar === undefined) throw new Error(`join pair ${pair.left} = ${pair.right} names an unbound column`);
        const readAlias = traceReadAlias(node.right, pair.right);
        if (readAlias === undefined) throw new Error(`join pair ${pair.left} = ${pair.right} names an unbound column`);
        return { outerVar, readAlias };
      });
      const right = flush(
        lowerNode(node.right, `${prefix}R${sanitizeId(node.right.id)}_`, {
          ...ctx,
          carry,
          correlation,
          matchKind: node.joinType === 'inner' ? 'MATCH' : 'OPTIONAL MATCH',
        }),
        {
          ...ctx,
          carry,
        },
      );
      const vars = new Map<string, string>();
      for (const column of node.outputs) {
        const source = left.vars.get(column) ?? right.vars.get(column);
        if (source === undefined) throw new Error(`join output names unbound column "${column}"`);
        vars.set(column, source);
      }
      return { statements: [...left.statements, ...right.statements], vars };
    }
    case 'compute': {
      const input = flush(lowerNode(node.input, `${prefix}i${sanitizeId(node.input.id)}_`, ctx), ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      // The input bindings are passed through under their own names: lbug's binder rejects a
      // `WITH` that both renames an aggregate-derived variable and computes an expression in the
      // same projection ("contains nested aggregation"), while leaving the variable in place and
      // adding only the computed alias is accepted.
      const vars = new Map<string, string>();
      const items: string[] = unique([...ctx.carry, ...input.vars.values()]);
      for (const column of node.input.outputs) {
        const source = input.vars.get(column);
        if (source === undefined) throw new Error(`compute input names unbound column "${column}"`);
        vars.set(column, source);
      }
      const variableName = variable(prefix, node.id, node.alias);
      vars.set(node.alias, variableName);
      items.push(`${exprCypher(node.expr, input.vars)} AS ${variableName}`);
      return { statements: [...input.statements, `WITH ${items.join(', ')}`], vars };
    }
    case 'window': {
      const spec = node.spec;
      if (spec.fn !== 'sum') unsupported(`the Cypher target has no window function ${spec.fn}`, { feature: 'window' });
      if (spec.column === undefined) unsupported('the Cypher target has no window function without a column', { feature: 'window' });
      if (
        (spec.partitionBy !== undefined && spec.partitionBy.length > 0) ||
        (spec.orderBy !== undefined && spec.orderBy.length > 0) ||
        spec.frame !== undefined
      ) {
        unsupported('the Cypher target has no partitioned or framed window', { feature: 'window' });
      }
      const input = flush(lowerNode(node.input, `${prefix}i${sanitizeId(node.input.id)}_`, ctx), ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      const source = input.vars.get(spec.column);
      if (source === undefined) throw new Error(`window window sums unbound column "${spec.column}"`);
      const rowsVar = `w_${prefix}${sanitizeId(node.id)}_rows`;
      const rowVar = `w_${prefix}${sanitizeId(node.id)}_r`;
      const totalVar = variable(prefix, node.id, `${node.alias}__total`);
      const entries = node.input.outputs.map((column, index) => {
        const value = input.vars.get(column);
        if (value === undefined) throw new Error(`window input names unbound column "${column}"`);
        return `c${String(index)}: ${value}`;
      });
      const vars = new Map<string, string>();
      const items: string[] = [...ctx.carry];
      node.input.outputs.forEach((column, index) => {
        const variableName = variable(prefix, node.id, column);
        vars.set(column, variableName);
        items.push(`${rowVar}.c${String(index)} AS ${variableName}`);
      });
      const variableName = variable(prefix, node.id, node.alias);
      vars.set(node.alias, variableName);
      items.push(`${totalVar} AS ${variableName}`);
      const statements = [
        ...input.statements,
        `WITH ${unique([...ctx.carry, `collect({${entries.join(', ')}}) AS ${rowsVar}`, `sum(${source}) AS ${totalVar}`]).join(', ')}`,
        `UNWIND ${rowsVar} AS ${rowVar}`,
        `WITH ${items.join(', ')}`,
      ];
      return { statements, vars };
    }
    case 'project': {
      const input = flush(lowerNode(node.input, `${prefix}p${sanitizeId(node.input.id)}_`, ctx), ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      const vars = new Map<string, string>();
      const items: string[] = [...ctx.carry];
      for (const column of node.columns) {
        const source = input.vars.get(column.source);
        if (source === undefined) throw new Error(`project names unbound column "${column.source}"`);
        const variableName = variable(prefix, node.id, column.alias);
        vars.set(column.alias, variableName);
        items.push(`${source} AS ${variableName}`);
      }
      return { statements: [...input.statements, `WITH ${items.join(', ')}`], vars };
    }
    case 'filter': {
      const input = flush(lowerNode(node.input, `${prefix}f${sanitizeId(node.input.id)}_`, ctx), ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      const conditions = node.predicates.map((predicate) => {
        const variableName = input.vars.get(predicate.column);
        if (variableName === undefined) throw new Error(`filter names unbound column "${predicate.column}"`);
        const op = predicate.op === '!=' ? '<>' : predicate.op;
        return `${variableName} ${op} ${numericLiteral(predicate.value)}`;
      });
      const scope = unique([...ctx.carry, ...input.vars.values()]);
      const clause = conditions.length === 0 ? `WITH ${scope.join(', ')}` : `WITH ${scope.join(', ')} WHERE ${conditions.join(' AND ')}`;
      return { statements: [...input.statements, clause], vars: input.vars };
    }
    case 'sort': {
      let input = lowerNode(node.input, `${prefix}s${sanitizeId(node.input.id)}_`, ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      if (input.limit !== undefined) input = flush(input, ctx);
      const orderBy = node.keys.map((key) => {
        const variableName = input.vars.get(key.column);
        if (variableName === undefined) throw new Error(`sort names unbound column "${key.column}"`);
        return { variable: variableName, direction: key.direction === 'desc' ? 'DESC' : 'ASC' } as const;
      });
      return { statements: input.statements, vars: input.vars, orderBy };
    }
    case 'limit': {
      let input = lowerNode(node.input, `${prefix}m${sanitizeId(node.input.id)}_`, ctx);
      if (input.union !== undefined) unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      if (input.limit !== undefined) input = flush(input, ctx);
      return { ...input, limit: node.count };
    }
    case 'setOp': {
      if (ctx.carry.length > 0 || ctx.correlation !== undefined) {
        unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      }
      if (node.op !== 'union') unsupported(`the Cypher target cannot express set operation ${node.op}`, { feature: 'setOp', op: node.op });
      if (node.left.outputs.length !== node.right.outputs.length) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `set operation ${node.op} needs matching column counts`, undefined, {
          code: 'SET_OP_ARITY',
          left: node.left.outputs.length,
          right: node.right.outputs.length,
        });
      }
      const left = lowerNode(node.left, `${prefix}U${sanitizeId(node.left.id)}_`, { ...ctx, carry: [], correlation: undefined });
      const right = lowerNode(node.right, `${prefix}V${sanitizeId(node.right.id)}_`, { ...ctx, carry: [], correlation: undefined });
      if (left.union !== undefined || right.union !== undefined) {
        unsupported('the Cypher target cannot nest a set operation', { feature: 'setOp' });
      }
      const leftBlock = flush(left, { ...ctx, carry: [] });
      const rightBlock = flush(right, { ...ctx, carry: [] });
      const names = node.outputs;
      if (names.length !== node.left.outputs.length) {
        throw new Error('set operation outputs do not match the branch arity');
      }
      const projection = (block: Block, branch: readonly string[]): string =>
        names
          .map((name, index) => {
            const source = block.vars.get(branch[index] as string);
            if (source === undefined) throw new Error(`set operation branch names unbound column "${branch[index] as string}"`);
            return `${source} AS ${quoteCypherIdentifier(name)}`;
          })
          .join(', ');
      const leftQuery = [...leftBlock.statements, `RETURN ${projection(leftBlock, node.left.outputs)}`].join('\n');
      const rightQuery = [...rightBlock.statements, `RETURN ${projection(rightBlock, node.right.outputs)}`].join('\n');
      const statement = `${leftQuery}\n${node.all ? 'UNION ALL' : 'UNION'}\n${rightQuery}`;
      return { statements: [], vars: new Map(names.map((name) => [name, quoteCypherIdentifier(name)])), union: { statement, columns: names } };
    }
    default: {
      const kind = (node as PlanNode).kind;
      unsupported(`the Cypher target cannot lower a ${String(kind)} node`, { feature: 'planNode' });
    }
  }
}

/**
 * Lower an optimized plan to one Cypher statement. The statement is a flat clause chain —
 * Cypher has no subquery block here — so each branch is threaded through `WITH`, and an inner
 * sort or limit that sits below another node is materialised before that node consumes it.
 */
export function renderCypherPlan(root: PlanNode, columns: readonly string[], model: SemanticModel, mapping: GraphMapping): string {
  const block = lowerNode(root, '', { model, mapping, carry: [] });
  if (block.union !== undefined) {
    for (const column of columns) {
      if (!block.union.columns.includes(column)) throw new Error(`Cypher plan does not project column "${column}"`);
    }
    return block.union.statement;
  }
  const aliasOf = new Map<string, string>();
  const projection = columns.map((column) => {
    const source = block.vars.get(column);
    if (source === undefined) throw new Error(`Cypher plan does not project column "${column}"`);
    aliasOf.set(source, quoteCypherIdentifier(column));
    return `${source} AS ${quoteCypherIdentifier(column)}`;
  });
  const parts = [`RETURN ${projection.join(', ')}`];
  if (block.orderBy !== undefined && block.orderBy.length > 0) {
    parts.push(
      `ORDER BY ${block.orderBy
        .map((term) => `${aliasOf.get(term.variable) ?? term.variable} ${term.direction}`)
        .join(', ')}`,
    );
  }
  if (block.limit !== undefined) parts.push(`LIMIT ${Math.max(0, Math.trunc(block.limit))}`);
  return [...block.statements, parts.join(' ')].join('\n');
}
