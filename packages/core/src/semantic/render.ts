import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { AggregateSpec, GroupExpr, Measure, PlanNode, WindowFrameBound, WindowSpec } from './plan.js';
import type { ExprAst } from './expr.js';
import type { JoinStep, ResolvedAggregate, ResolvedPredicate, TimeShiftUnit } from './model.js';

export interface Cte {
  readonly name: string;
  readonly sql: string;
}

export interface SqlPlan {
  readonly ctes: readonly Cte[];
  readonly final: string;
  readonly columns: readonly string[];
}

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (Array.isArray(value)) return `(${value.map((entry) => literal(entry)).join(', ')})`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

function renderExists(predicate: ResolvedPredicate): string {
  const filter = predicate.exists as NonNullable<ResolvedPredicate['exists']>;
  const first = filter.steps[0] as JoinStep;
  const joins = filter.steps.slice(1).map((step) => ` JOIN ${quote(step.toTable)} ON ${quote(step.fromTable)}.${quote(step.fromColumn)} = ${quote(step.toTable)}.${quote(step.toColumn)}`).join('');
  const inner = quote(filter.predicate.column);
  const column = `${quote(filter.predicate.table)}.${inner}`;
  const condition = conditionSql(column, filter.predicate);
  return `EXISTS (SELECT 1 FROM ${quote(first.toTable)}${joins} WHERE ${quote(first.toTable)}.${quote(first.toColumn)} = ${quote(first.fromTable)}.${quote(first.fromColumn)} AND ${condition})`;
}

function conditionSql(column: string, predicate: ResolvedPredicate): string {
  switch (predicate.op) {
    case 'is null':
      return `${column} IS NULL`;
    case 'is not null':
      return `${column} IS NOT NULL`;
    case 'in': {
      if (!Array.isArray(predicate.value)) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'IN requires a list value', undefined, { code: 'BAD_PREDICATE' });
      }
      return `${column} IN ${literal(predicate.value)}`;
    }
    case '!=':
      return `${column} <> ${literal(predicate.value)}`;
    default:
      return `${column} ${predicate.op} ${literal(predicate.value)}`;
  }
}

function renderAggregate(predicate: ResolvedPredicate): string {
  const aggregate = predicate.aggregate as ResolvedAggregate;
  const first = aggregate.steps[0] as JoinStep;
  const joins = aggregate.steps
    .slice(1)
    .map((step) => ` JOIN ${quote(step.toTable)} ON ${quote(step.fromTable)}.${quote(step.fromColumn)} = ${quote(step.toTable)}.${quote(step.toColumn)}`)
    .join('');
  const column = `${quote(aggregate.table)}.${quote(aggregate.column)}`;
  const call = aggregate.aggregation === 'count_distinct' ? `count(distinct ${column})` : `${aggregate.aggregation}(${column})`;
  const correlated = `(SELECT ${call} FROM ${quote(first.toTable)}${joins} WHERE ${quote(first.toTable)}.${quote(first.toColumn)} = ${quote(first.fromTable)}.${quote(first.fromColumn)})`;
  const base = `${quote(aggregate.againstTable)}.${quote(aggregate.against)}`;
  const difference = aggregate.absolute ? `abs(${correlated} - ${base})` : `(${correlated} - ${base})`;
  return `${difference} ${aggregate.op === '!=' ? '<>' : aggregate.op} ${literal(aggregate.value)}`;
}

export function renderPredicate(predicate: ResolvedPredicate): string {
  if (predicate.aggregate !== undefined) return renderAggregate(predicate);
  if (predicate.exists !== undefined) return renderExists(predicate);
  return conditionSql(quote(predicate.column), predicate);
}

/**
 * A calendar shift rendered as an interval addition. Weeks and quarters fold
 * into days and months so the spelling uses the two units every target engine
 * agrees on.
 */
function intervalSql(amount: number, unit: TimeShiftUnit): string {
  if (unit === 'day' || unit === 'week') return `INTERVAL ${unit === 'week' ? amount * 7 : amount} DAY`;
  const months = unit === 'month' ? amount : unit === 'quarter' ? amount * 3 : amount * 12;
  return `INTERVAL ${months} MONTH`;
}

export function renderExpr(ast: ExprAst): string {
  if (ast.type === 'ref') return quote(ast.name);
  if (ast.type === 'number') return String(ast.value);
  if (ast.type === 'date_shift') return `(${quote(ast.name)} + ${intervalSql(ast.amount, ast.unit)})`;
  const left = renderExpr(ast.left);
  const right = renderExpr(ast.right);
  if (ast.op === '/') return `(${left} / nullif(${right}, 0))`;
  return `(${left} ${ast.op} ${right})`;
}

function measureSql(measure: Measure): string {
  if (measure.kind === 'column') return measure.column === '*' ? '*' : quote(measure.column);
  return `date_diff('${measure.unit}', ${quote(measure.from)}, ${quote(measure.to)})`;
}

function aggregation(spec: Extract<AggregateSpec, { type: 'agg' }>): string {
  const value = measureSql(spec.measure);
  const star = spec.measure.kind === 'column' && spec.measure.column === '*';
  const call = spec.fn === 'count_distinct' ? `count(distinct ${value})` : spec.fn === 'count' && star ? 'count(*)' : `${spec.fn}(${value})`;
  const filter = spec.filter ? ` FILTER (WHERE ${spec.filter.map(renderPredicate).join(' AND ')})` : '';
  return `${call}${filter}`;
}

const WINDOW_VALUE_FUNCTIONS = new Set<WindowSpec['fn']>([
  'sum',
  'avg',
  'min',
  'max',
  'count',
  'first_value',
  'last_value',
  'lag',
  'lead',
]);

const WINDOW_RANKING_FUNCTIONS = new Set<WindowSpec['fn']>(['row_number', 'rank', 'dense_rank']);

const WINDOW_FRAME_BOUNDS = new Set<string>(['unbounded preceding', 'current row', 'unbounded following']);

function badWindow(message: string): never {
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', message, undefined, { code: 'BAD_WINDOW_SPEC' });
}

function frameBound(bound: WindowFrameBound): string {
  if (typeof bound === 'string') {
    if (!WINDOW_FRAME_BOUNDS.has(bound)) badWindow(`unknown window frame bound "${bound}"`);
    return bound;
  }
  if ('preceding' in bound) {
    if (!Number.isInteger(bound.preceding) || bound.preceding < 0) badWindow('window frame bound must be a non-negative integer');
    return `${bound.preceding} preceding`;
  }
  if (!Number.isInteger(bound.following) || bound.following < 0) badWindow('window frame bound must be a non-negative integer');
  return `${bound.following} following`;
}

/**
 * Render a structured window specification. Validation lives here so every path
 * that emits SQL refuses a malformed spec instead of letting the engine reject it
 * or, worse, run a different window.
 */
export function renderWindowSpec(spec: WindowSpec): string {
  if (WINDOW_VALUE_FUNCTIONS.has(spec.fn)) {
    if (spec.column === undefined || spec.column === '') badWindow(`window function ${spec.fn} needs a column`);
  } else if (WINDOW_RANKING_FUNCTIONS.has(spec.fn)) {
    if (spec.column !== undefined) badWindow(`ranking window ${spec.fn} takes no column`);
  } else {
    badWindow(`unknown window function "${String(spec.fn)}"`);
  }
  if ((spec.fn === 'lag' || spec.fn === 'lead') && spec.offset === undefined) {
    badWindow(`${spec.fn} needs an offset`);
  }
  if (spec.offset !== undefined) {
    if (spec.fn !== 'lag' && spec.fn !== 'lead') badWindow(`window function ${spec.fn} takes no offset`);
    if (!Number.isInteger(spec.offset) || spec.offset < 1) badWindow('window offset must be a positive integer');
  }
  const args = spec.column === undefined ? [] : [quote(spec.column), ...(spec.offset === undefined ? [] : [String(spec.offset)])];
  const parts: string[] = [];
  if (spec.partitionBy !== undefined && spec.partitionBy.length > 0) {
    parts.push(`partition by ${spec.partitionBy.map(quote).join(', ')}`);
  }
  if (spec.orderBy !== undefined && spec.orderBy.length > 0) {
    parts.push(`order by ${spec.orderBy.map((key) => `${quote(key.column)}${key.direction === undefined ? '' : ` ${key.direction}`}`).join(', ')}`);
  }
  if (spec.frame !== undefined) {
    parts.push(`${spec.frame.mode} between ${frameBound(spec.frame.start)} and ${frameBound(spec.frame.end)}`);
  }
  return `${spec.fn}(${args.join(', ')}) over (${parts.join(' ')})`;
}

function aggregateProjection(aggregates: readonly AggregateSpec[]): string[] {
  return aggregates.map((spec) =>
    spec.type === 'sum' ? `sum(${quote(spec.source)}) AS ${quote(spec.alias)}` : `${aggregation(spec)} AS ${quote(spec.alias)}`,
  );
}

function groupProjection(groups: readonly GroupExpr[]): string[] {
  return groups.map((group) => `${group.expr} AS ${quote(group.alias)}`);
}

/**
 * Stage 3: lower a dataflow plan into dialect-neutral CTEs. Each node becomes
 * one CTE; the final select reads the root CTE. The renderer never sees plan
 * semantics, only SQL fragments.
 */
export function lowerPlan(root: PlanNode, columns: readonly string[]): SqlPlan {
  const ctes: Cte[] = [];
  const emitted = new Map<string, string>();

  const lower = (node: PlanNode): string => {
    const existing = emitted.get(node.id);
    if (existing !== undefined) return existing;
    emitted.set(node.id, node.id);
    switch (node.kind) {
      case 'read': {
        const where = node.predicates.length > 0 ? ` WHERE ${node.predicates.map(renderPredicate).join(' AND ')}` : '';
        const columns = node.columns ?? node.outputs.map((column) => ({ column, alias: column }));
        const projection = columns.map((column) => (column.column === column.alias ? quote(column.column) : `${quote(column.column)} AS ${quote(column.alias)}`));
        ctes.push({
          name: node.id,
          sql: `SELECT ${projection.join(', ')} FROM ${quote(node.table)}${where}`,
        });
        return node.id;
      }
      case 'aggregate': {
        const input = lower(node.input);
        const projection = [...groupProjection(node.groupBy), ...aggregateProjection(node.aggregates)];
        const groupBy = node.groupBy.length > 0 ? ` GROUP BY ${node.groupBy.map((group) => group.expr).join(', ')}` : '';
        ctes.push({ name: node.id, sql: `SELECT ${projection.join(', ')} FROM ${quote(input)}${groupBy}` });
        return node.id;
      }
      case 'join': {
        const left = lower(node.left);
        const right = lower(node.right);
        const extra = node.right.outputs.filter((column) => !node.left.outputs.includes(column));
        const projection = [`${quote(left)}.*`, ...extra.map((column) => `${quote(right)}.${quote(column)}`)];
        const keyword = node.joinType === 'inner' ? 'INNER JOIN' : 'LEFT JOIN';
        const join = node.pairs.length > 0
          ? `${keyword} ${quote(right)} ON ${node.pairs.map((pair) => `${quote(left)}.${quote(pair.left)} = ${quote(right)}.${quote(pair.right)}`).join(' AND ')}`
          : `CROSS JOIN ${quote(right)}`;
        ctes.push({
          name: node.id,
          sql: `SELECT ${projection.join(', ')} FROM ${quote(left)} ${join}`,
        });
        return node.id;
      }
      case 'compute': {
        const input = lower(node.input);
        ctes.push({
          name: node.id,
          sql: `SELECT *, ${renderExpr(node.expr)} AS ${quote(node.alias)} FROM ${quote(input)}`,
        });
        return node.id;
      }
      case 'window': {
        const input = lower(node.input);
        ctes.push({
          name: node.id,
          sql: `SELECT *, ${renderWindowSpec(node.spec)} AS ${quote(node.alias)} FROM ${quote(input)}`,
        });
        return node.id;
      }
      case 'setOp': {
        if (node.left.outputs.length !== node.right.outputs.length) {
          throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `set operation ${node.op} needs matching column counts`, undefined, {
            code: 'SET_OP_ARITY',
            left: node.left.outputs.length,
            right: node.right.outputs.length,
          });
        }
        const left = lower(node.left);
        const right = lower(node.right);
        const keyword = `${node.op.toUpperCase()}${node.all ? ' ALL' : ''}`;
        ctes.push({ name: node.id, sql: `SELECT * FROM ${quote(left)} ${keyword} SELECT * FROM ${quote(right)}` });
        return node.id;
      }
      case 'project': {
        const input = lower(node.input);
        const projection = node.columns.map((column) => `${quote(column.source)} AS ${quote(column.alias)}`);
        ctes.push({ name: node.id, sql: `SELECT ${projection.join(', ')} FROM ${quote(input)}` });
        return node.id;
      }
      case 'filter': {
        const input = lower(node.input);
        const where = node.predicates
          .map((predicate) => `${quote(predicate.column)} ${predicate.op === '!=' ? '<>' : predicate.op} ${literal(predicate.value)}`)
          .join(' AND ');
        ctes.push({ name: node.id, sql: `SELECT * FROM ${quote(input)} WHERE ${where}` });
        return node.id;
      }
      case 'sort': {
        const input = lower(node.input);
        const order = node.keys.map((key) => `${quote(key.column)} ${key.direction === 'desc' ? 'DESC' : 'ASC'}`);
        ctes.push({ name: node.id, sql: `SELECT * FROM ${quote(input)} ORDER BY ${order.join(', ')}` });
        return node.id;
      }
      case 'limit': {
        const input = lower(node.input);
        ctes.push({ name: node.id, sql: `SELECT * FROM ${quote(input)} LIMIT ${Math.max(0, Math.trunc(node.count))}` });
        return node.id;
      }
    }
  };

  const finalCte = lower(root);
  return {
    ctes,
    final: `SELECT ${columns.map(quote).join(', ')} FROM ${quote(finalCte)}`,
    columns,
  };
}

/** Stage 4: render the lowered plan to SQL. */
export function renderSqlPlan(plan: SqlPlan): string {
  const withClause = plan.ctes.map((cte) => `${quote(cte.name)} AS (${cte.sql})`).join(',\n');
  return `WITH\n${withClause}\n${plan.final}`;
}
