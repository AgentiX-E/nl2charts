import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { AggregateSpec, PlanNode } from '../plan.js';
import type { ExprAst } from '../expr.js';
import type { ResolvedPredicate, ScalarType, SemanticModel } from '../model.js';
import { columnOf } from '../model.js';
import type { GraphMapping } from './types.js';
import { relationshipId } from './mapping.js';

/** The XSD namespace every typed literal in the SPARQL target uses. */
export const XSD_NAMESPACE = 'http://www.w3.org/2001/XMLSchema#';

/** The `rdf:type` IRI, shared with the materialiser so a triple and a query agree. */
export const RDF_TYPE_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const QUOTED_COLUMN = /^"((?:[^"]|"")*)"$/;
const DATE_TRUNC = /^date_trunc\('([a-z]+)', "((?:[^"]|"")*)"\)$/;

/**
 * A literal value for the SPARQL target, typed from the column's declared type.
 *
 * Strings are plain literals (xsd:string in RDF 1.1), numbers are xsd:decimal, dates are
 * xsd:date and booleans are true/false. The materialiser in `devkit` calls this same function,
 * so a triple's object and a query's literal cannot disagree about their lexical form.
 */
export function sparqlLiteral(value: string | number | boolean | Date, type: ScalarType): string {
  if (type === 'number') {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) badLiteral(`"${String(value)}" is not a finite number`);
    return `"${numberLexical(n)}"^^<${XSD_NAMESPACE}decimal>`;
  }
  if (type === 'boolean') {
    const b = typeof value === 'boolean' ? value : value === 'true';
    return b ? 'true' : 'false';
  }
  if (type === 'date') return `"${dateLexical(value)}"^^<${XSD_NAMESPACE}date>`;
  return `"${escapeLiteral(String(value))}"`;
}

/** Escape a string literal for a SPARQL string or an N-Triples literal. */
export function escapeLiteral(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function badLiteral(message: string): never {
  throw toNl2ChartsError('NL2C_E_INVALID_INPUT', message, undefined, { code: 'BAD_LITERAL' });
}

function numberLexical(n: number): string {
  const text = String(n);
  // xsd:decimal has no exponent form, so a value JavaScript spells with one is expanded.
  if (!/[eE]/.test(text)) return text;
  return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

function dateLexical(value: string | number | boolean | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) badLiteral('invalid date value');
    return value.toISOString().slice(0, 10);
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  if (match === null) badLiteral(`"${String(value)}" is not an ISO date`);
  return match[1] as string;
}

function unsupported(message: string, details: Record<string, unknown> = {}): never {
  throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', message, undefined, {
    code: 'TARGET_UNSUPPORTED_FEATURE',
    target: 'sparql',
    ...details,
  });
}

function checkVar(name: string): string {
  if (!VAR_NAME.test(name)) {
    unsupported(`identifier "${name}" is not a SPARQL variable name`, { feature: 'identifier', identifier: name });
  }
  return name;
}

function numericLiteral(n: number): string {
  return Number.isInteger(n) ? String(n) : numberLexical(n);
}

interface Select {
  readonly projection: readonly string[];
  readonly where: readonly string[];
  readonly groupBy?: readonly string[];
  readonly orderBy?: readonly string[];
  readonly limit?: number;
  readonly distinct?: boolean;
}

function renderSelect(select: Select): string {
  const lines: string[] = [];
  lines.push(`SELECT ${select.distinct === true ? 'DISTINCT ' : ''}${select.projection.join(' ')}`);
  lines.push('WHERE {');
  for (const pattern of select.where) lines.push(`  ${pattern}`);
  lines.push('}');
  if (select.groupBy !== undefined && select.groupBy.length > 0) lines.push(`GROUP BY ${select.groupBy.join(' ')}`);
  if (select.orderBy !== undefined && select.orderBy.length > 0) lines.push(`ORDER BY ${select.orderBy.join(' ')}`);
  if (select.limit !== undefined) lines.push(`LIMIT ${Math.max(0, Math.trunc(select.limit))}`);
  return lines.join('\n');
}

function subquery(select: Select): string {
  const inner = renderSelect(select)
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
  return `{\n${inner}\n  }`;
}

interface Lowered {
  readonly select: Select;
  /** Relation column -> SPARQL variable name (without the leading question mark). */
  readonly vars: ReadonlyMap<string, string>;
}

interface LowerEnv {
  readonly model: SemanticModel;
  readonly mapping: GraphMapping;
}

function predicateValue(predicate: ResolvedPredicate, varName: string, type: ScalarType): string {
  const variable = `?${varName}`;
  switch (predicate.op) {
    case 'is null':
      return `!BOUND(${variable})`;
    case 'is not null':
      return `BOUND(${variable})`;
    case 'in': {
      if (!Array.isArray(predicate.value)) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'IN requires a list value', undefined, { code: 'BAD_PREDICATE' });
      }
      return `${variable} IN (${predicate.value.map((entry) => sparqlLiteral(entry, type)).join(', ')})`;
    }
    default:
      return `${variable} ${predicate.op} ${sparqlLiteral(predicate.value as string | number | boolean, type)}`;
  }
}

/**
 * The relationship a join step traverses, and whether the triple runs against its declared
 * direction. A step that matches no declared relationship is a model error, not a guess.
 */
function relationshipOfStep(
  env: LowerEnv,
  step: { readonly fromTable: string; readonly fromColumn: string; readonly toTable: string; readonly toColumn: string },
): { readonly iri: string; readonly reversed: boolean } {
  for (const relationship of env.model.relationships) {
    if (
      relationship.from === step.fromTable &&
      relationship.on.from === step.fromColumn &&
      relationship.to === step.toTable &&
      relationship.on.to === step.toColumn
    ) {
      return { iri: env.mapping.relationshipIriOf[relationshipId(relationship)] as string, reversed: false };
    }
    if (
      relationship.to === step.fromTable &&
      relationship.on.to === step.fromColumn &&
      relationship.from === step.toTable &&
      relationship.on.from === step.toColumn
    ) {
      return { iri: env.mapping.relationshipIriOf[relationshipId(relationship)] as string, reversed: true };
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
  baseRow: string,
  index: number,
  prefix: string,
  nodeId: string,
  env: LowerEnv,
): string {
  const patterns: string[] = [];
  let current = `?${baseRow}`;
  filter.steps.forEach((step, stepIndex) => {
    const next = `?${prefix}${nodeId}_x${index}_s${stepIndex}`;
    const relationship = relationshipOfStep(env, step);
    patterns.push(
      relationship.reversed
        ? `${current} ^<${relationship.iri}> ${next} .`
        : `${current} <${relationship.iri}> ${next} .`,
    );
    current = next;
  });
  const inner = filter.predicate;
  const type = columnOf(env.model, inner.table, inner.column).type;
  const property = env.mapping.propertyOf[inner.table]?.[inner.column];
  if (property === undefined) {
    throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `property of ${inner.table}.${inner.column} is not mapped`, undefined, {
      code: 'TARGET_UNSUPPORTED_FEATURE',
      target: 'sparql',
      feature: 'maskedColumn',
      column: `${inner.table}.${inner.column}`,
    });
  }
  const valueVar = `${prefix}${nodeId}_x${index}_v`;
  patterns.push(`${current} <${env.mapping.iriBase}${inner.table}#${property}> ?${valueVar} .`);
  patterns.push(`FILTER(${predicateValue(inner, valueVar, type)})`);
  return `FILTER EXISTS { ${patterns.join(' ')} }`;
}

function exprSparql(ast: ExprAst, vars: ReadonlyMap<string, string>): string {
  switch (ast.type) {
    case 'ref': {
      const variable = vars.get(ast.name);
      if (variable === undefined) throw new Error(`expression references unbound column "${ast.name}"`);
      return `?${variable}`;
    }
    case 'number':
      return numericLiteral(ast.value);
    case 'date_shift':
      unsupported('the SPARQL target has no date arithmetic for date_shift', { feature: 'expression' });
    default: {
      const left = exprSparql(ast.left, vars);
      const right = exprSparql(ast.right, vars);
      return `(${left} ${ast.op} ${right})`;
    }
  }
}

function grainSparql(grain: string, variable: string): string {
  const value = `?${variable}`;
  if (grain === 'day') return value;
  if (grain === 'month') {
    return `STRDT(CONCAT(STR(YEAR(${value})), "-", IF(MONTH(${value}) < 10, "0", ""), STR(MONTH(${value})), "-01"), <${XSD_NAMESPACE}date>)`;
  }
  if (grain === 'year') return `STRDT(CONCAT(STR(YEAR(${value})), "-01-01"), <${XSD_NAMESPACE}date>)`;
  unsupported(`the SPARQL target cannot truncate a date to ${grain}`, { feature: 'timeGrain', grain });
}

function quotedName(raw: string): string {
  return raw.replace(/""/g, '"');
}

/**
 * A group expression names a column of the input relation, optionally truncated to a grain.
 * The plan carries the SQL spelling, so the two shapes the profile admits are read here, and
 * anything else (a derived dimension) is refused by name rather than rendered as a guess.
 */
function groupExprSparql(expr: string, vars: ReadonlyMap<string, string>): string {
  const quoted = QUOTED_COLUMN.exec(expr);
  if (quoted !== null) {
    const column = quotedName(quoted[1] as string);
    const variable = vars.get(column);
    if (variable === undefined) throw new Error(`group expression names unbound column "${column}"`);
    return `?${variable}`;
  }
  const trunc = DATE_TRUNC.exec(expr);
  if (trunc !== null) {
    const column = quotedName(trunc[2] as string);
    const variable = vars.get(column);
    if (variable === undefined) throw new Error(`group expression names unbound column "${column}"`);
    return grainSparql(trunc[1] as string, variable);
  }
  unsupported(`the SPARQL target cannot render group expression ${expr}`, { feature: 'groupExpression' });
}

const AGGREGATE_FUNCTIONS: Readonly<Record<string, string>> = {
  sum: 'SUM',
  avg: 'AVG',
  count: 'COUNT',
  min: 'MIN',
  max: 'MAX',
};

function aggregateSparql(spec: AggregateSpec, input: Lowered, env: LowerEnv): string {
  if (spec.type === 'sum') {
    const variable = input.vars.get(spec.source);
    if (variable === undefined) throw new Error(`aggregate sums unbound column "${spec.source}"`);
    return `SUM(?${variable})`;
  }
  if (spec.measure.kind === 'date_diff') {
    unsupported('the SPARQL target has no date difference aggregate', { feature: 'expression', metric: spec.alias });
  }
  const column = spec.measure.column;
  if (spec.filter !== undefined && spec.filter.length > 0) {
    // The profile admits a filtered aggregate only where SQL's `count(*) FILTER (WHERE ...)` and
    // a conditional sum agree: an empty group counts zero in both. Any other filtered aggregate
    // would silently turn a NULL into zero, so it is refused.
    if (!(spec.fn === 'count' && column === '*')) {
      unsupported('the SPARQL target cannot express a filtered aggregate other than count(*)', {
        feature: 'filteredAggregate',
        metric: spec.alias,
      });
    }
    const conditions = spec.filter.map((predicate) => {
      if (predicate.exists !== undefined || predicate.aggregate !== undefined) {
        unsupported('the SPARQL target cannot express a nested predicate in an aggregate filter', {
          feature: 'filteredAggregate',
          metric: spec.alias,
        });
      }
      const inputAlias = [...input.vars.keys()].find((alias) => alias === predicate.column) ?? predicate.column;
      const variable = input.vars.get(inputAlias);
      if (variable === undefined) throw new Error(`aggregate filter names unbound column "${predicate.column}"`);
      const type = columnOf(env.model, predicate.table, predicate.column).type;
      return predicateValue(predicate, variable, type);
    });
    return `SUM(IF(${conditions.join(' && ')}, 1, 0))`;
  }
  if (spec.fn === 'median') {
    unsupported('the SPARQL target has no median aggregate', { feature: 'medianAggregate', metric: spec.alias });
  }
  if (spec.fn === 'count_distinct') {
    if (column === '*') unsupported('count_distinct over rows has no SPARQL form', { feature: 'aggregation', metric: spec.alias });
    const variable = input.vars.get(column);
    if (variable === undefined) throw new Error(`aggregate counts unbound column "${column}"`);
    return `COUNT(DISTINCT ?${variable})`;
  }
  const fn = AGGREGATE_FUNCTIONS[spec.fn];
  if (fn === undefined) unsupported(`the SPARQL target has no aggregate ${spec.fn}`, { feature: 'aggregation', metric: spec.alias });
  if (column === '*') return `${fn}(*)`;
  const variable = input.vars.get(column);
  if (variable === undefined) throw new Error(`aggregate names unbound column "${column}"`);
  return `${fn}(?${variable})`;
}

/**
 * Lower one plan node to a SELECT with its own prefixed variables. The prefix is passed down
 * explicitly, so two subtrees that share a node (the optimiser deduplicates equal reads) still
 * get distinct variables and cannot join by accident.
 */
function lowerNode(node: PlanNode, prefix: string, env: LowerEnv): Lowered {
  switch (node.kind) {
    case 'read': {
      const columns = node.columns ?? node.outputs.map((column) => ({ column, alias: column }));
      const row = `${prefix}row`;
      const vars = new Map<string, string>();
      const patterns: string[] = [`?${row} a <${env.mapping.iriBase}${env.mapping.classOf[node.table] as string}> .`];
      for (const column of columns) {
        const variable = `${prefix}${checkVar(column.alias)}`;
        vars.set(column.alias, variable);
        const property = env.mapping.propertyOf[node.table]?.[column.column];
        if (property === undefined) {
          throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `column ${node.table}.${column.column} has no property mapping`, undefined, {
            code: 'TARGET_UNSUPPORTED_FEATURE',
            target: 'sparql',
            feature: 'maskedColumn',
            column: `${node.table}.${column.column}`,
          });
        }
        patterns.push(`OPTIONAL { ?${row} <${env.mapping.iriBase}${node.table}#${property}> ?${variable} }`);
      }
      const conditions: string[] = [];
      let existsIndex = 0;
      for (const predicate of node.predicates) {
        if (predicate.exists !== undefined) {
          patterns.push(existsPattern(predicate.exists, row, existsIndex, prefix, node.id, env));
          existsIndex += 1;
          continue;
        }
        if (predicate.aggregate !== undefined) {
          unsupported('the SPARQL target cannot express a correlated aggregate predicate', {
            feature: 'aggregatePredicate',
            table: predicate.table,
          });
        }
        const alias = columns.find((column) => column.column === predicate.column)?.alias ?? predicate.column;
        const variable = vars.get(alias);
        if (variable === undefined) {
          throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', `predicate names unmapped column ${node.table}.${predicate.column}`, undefined, {
            code: 'TARGET_UNSUPPORTED_FEATURE',
            target: 'sparql',
            feature: 'maskedColumn',
            column: `${node.table}.${predicate.column}`,
          });
        }
        conditions.push(predicateValue(predicate, variable, columnOf(env.model, node.table, predicate.column).type));
      }
      if (conditions.length > 0) patterns.push(`FILTER(${conditions.join(' && ')})`);
      return { select: { projection: [...vars.values()].map((variable) => `?${variable}`), where: patterns }, vars };
    }
    case 'aggregate': {
      const input = lowerNode(node.input, `${prefix}i${node.input.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      const groupBy: string[] = [];
      // A non-variable group key is computed in a preceding projection: Oxigraph's grammar
      // accepts a group expression only as `(expr AS ?var)`, and grouping a named variable is
      // portable anyway. A bare variable is used in place.
      const computed: string[] = [];
      for (const group of node.groupBy) {
        const expression = groupExprSparql(group.expr, input.vars);
        const keyVar = expression.startsWith('?')
          ? expression.slice(1)
          : `${prefix}${checkVar(group.alias)}__key`;
        if (!expression.startsWith('?')) computed.push(`(${expression} AS ?${keyVar})`);
        const variable = `${prefix}${checkVar(group.alias)}`;
        vars.set(group.alias, variable);
        groupBy.push(`?${keyVar}`);
        projection.push(`(?${keyVar} AS ?${variable})`);
      }
      const wherePattern =
        computed.length === 0
          ? subquery(input.select)
          : subquery({
              projection: [...new Set(input.vars.values())].map((variable) => `?${variable}`).concat(computed),
              where: [subquery(input.select)],
            });
      for (const spec of node.aggregates) {
        const expression = aggregateSparql(spec, input, env);
        const variable = `${prefix}${checkVar(spec.alias)}`;
        vars.set(spec.alias, variable);
        projection.push(`(${expression} AS ?${variable})`);
      }
      return {
        select: {
          projection,
          where: [wherePattern],
          ...(groupBy.length > 0 ? { groupBy } : {}),
        },
        vars,
      };
    }
    case 'join': {
      const left = lowerNode(node.left, `${prefix}L${node.left.id}_`, env);
      const right = lowerNode(node.right, `${prefix}R${node.right.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.left.outputs) {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${left.vars.get(column) as string} AS ?${variable})`);
      }
      for (const column of node.right.outputs) {
        if (node.left.outputs.includes(column)) continue;
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${right.vars.get(column) as string} AS ?${variable})`);
      }
      const conditions = node.pairs.map((pair) => {
        const leftVar = left.vars.get(pair.left);
        const rightVar = right.vars.get(pair.right);
        if (leftVar === undefined || rightVar === undefined) {
          throw new Error(`join pair ${pair.left} = ${pair.right} names an unbound column`);
        }
        return `?${leftVar} = ?${rightVar}`;
      });
      const where: string[] = [subquery(left.select)];
      if (node.joinType === 'inner') {
        where.push(subquery(right.select));
        if (conditions.length > 0) where.push(`FILTER(${conditions.join(' && ')})`);
      } else {
        where.push(
          conditions.length > 0
            ? `OPTIONAL { ${subquery(right.select)} FILTER(${conditions.join(' && ')}) }`
            : `OPTIONAL { ${subquery(right.select)} }`,
        );
      }
      return { select: { projection, where }, vars };
    }
    case 'compute': {
      const input = lowerNode(node.input, `${prefix}i${node.input.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.input.outputs) {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${input.vars.get(column) as string} AS ?${variable})`);
      }
      const variable = `${prefix}${checkVar(node.alias)}`;
      vars.set(node.alias, variable);
      projection.push(`(${exprSparql(node.expr, input.vars)} AS ?${variable})`);
      return { select: { projection, where: [subquery(input.select)] }, vars };
    }
    case 'window': {
      const spec = node.spec;
      // The only window the profile admits is the whole-partition sum a `share` metric uses:
      // no partition keys, no ordering, no frame. Anything else refuses before this point.
      if (spec.fn !== 'sum') unsupported(`the SPARQL target has no window function ${spec.fn}`, { feature: 'window' });
      if (spec.column === undefined) unsupported('the SPARQL target has no window function without a column', { feature: 'window' });
      if (
        (spec.partitionBy !== undefined && spec.partitionBy.length > 0) ||
        (spec.orderBy !== undefined && spec.orderBy.length > 0) ||
        spec.frame !== undefined
      ) {
        unsupported('the SPARQL target has no partitioned or framed window', { feature: 'window' });
      }
      const input = lowerNode(node.input, `${prefix}i${node.input.id}_`, env);
      const source = input.vars.get(spec.column);
      if (source === undefined) throw new Error(`window window sums unbound column "${spec.column}"`);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.input.outputs) {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${input.vars.get(column) as string} AS ?${variable})`);
      }
      const totalVar = `${prefix}${checkVar(node.alias)}__total`;
      const variable = `${prefix}${checkVar(node.alias)}`;
      vars.set(node.alias, variable);
      projection.push(`(?${totalVar} AS ?${variable})`);
      const inner = subquery(input.select);
      const total = [
        '{',
        `    SELECT (SUM(?${source}) AS ?${totalVar})`,
        '    WHERE {',
        `  ${inner.split('\n').join('\n  ')}`,
        '    }',
        '  }',
      ].join('\n');
      return { select: { projection, where: [inner, total] }, vars };
    }
    case 'project': {
      const input = lowerNode(node.input, `${prefix}p${node.input.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.columns) {
        const source = input.vars.get(column.source);
        if (source === undefined) throw new Error(`project names unbound column "${column.source}"`);
        const variable = `${prefix}${checkVar(column.alias)}`;
        vars.set(column.alias, variable);
        projection.push(`(?${source} AS ?${variable})`);
      }
      return { select: { projection, where: [subquery(input.select)] }, vars };
    }
    case 'filter': {
      const input = lowerNode(node.input, `${prefix}f${node.input.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.input.outputs) {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${input.vars.get(column) as string} AS ?${variable})`);
      }
      const conditions = node.predicates.map((predicate) => {
        const variable = input.vars.get(predicate.column);
        if (variable === undefined) throw new Error(`filter names unbound column "${predicate.column}"`);
        return `?${variable} ${predicate.op} ${numericLiteral(predicate.value)}`;
      });
      if (conditions.length === 0) return { select: { projection, where: [subquery(input.select)] }, vars };
      return { select: { projection, where: [subquery(input.select), `FILTER(${conditions.join(' && ')})`] }, vars };
    }
    case 'sort': {
      const input = lowerNode(node.input, `${prefix}s${node.input.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.input.outputs) {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${input.vars.get(column) as string} AS ?${variable})`);
      }
      const orderBy = node.keys.map((key) => {
        const variable = input.vars.get(key.column);
        if (variable === undefined) throw new Error(`sort names unbound column "${key.column}"`);
        const direction = key.direction === 'desc' ? 'DESC' : 'ASC';
        return `${direction}(?${variable})`;
      });
      return { select: { projection, where: [subquery(input.select)], orderBy }, vars };
    }
    case 'limit': {
      const input = lowerNode(node.input, `${prefix}m${node.input.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      for (const column of node.input.outputs) {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        projection.push(`(?${input.vars.get(column) as string} AS ?${variable})`);
      }
      // Lift the sort that sits directly under the limit, so the top query is the one that
      // orders and slices: a subquery's ORDER BY is not guaranteed to survive the wrapper.
      const orderBy =
        node.input.kind === 'sort'
          ? node.input.keys.map((key) => {
              // The sort below validated this key against the same relation, so the lookup exists.
              const variable = input.vars.get(key.column) as string;
              const direction = key.direction === 'desc' ? 'DESC' : 'ASC';
              return `${direction}(?${variable})`;
            })
          : undefined;
      return {
        select: {
          projection,
          where: [subquery(input.select)],
          ...(orderBy === undefined ? {} : { orderBy }),
          limit: node.count,
        },
        vars,
      };
    }
    case 'setOp': {
      if (node.op !== 'union') {
        unsupported(`the SPARQL target cannot express set operation ${node.op}`, { feature: 'setOp', op: node.op });
      }
      if (node.left.outputs.length !== node.right.outputs.length) {
        throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `set operation ${node.op} needs matching column counts`, undefined, {
          code: 'SET_OP_ARITY',
          left: node.left.outputs.length,
          right: node.right.outputs.length,
        });
      }
      const left = lowerNode(node.left, `${prefix}U${node.left.id}_`, env);
      const right = lowerNode(node.right, `${prefix}V${node.right.id}_`, env);
      const vars = new Map<string, string>();
      const projection: string[] = [];
      node.left.outputs.forEach((column, index) => {
        const variable = `${prefix}${checkVar(column)}`;
        vars.set(column, variable);
        const leftVar = left.vars.get(column) as string;
        const rightVar = right.vars.get(node.right.outputs[index] as string) as string;
        projection.push(`(COALESCE(?${leftVar}, ?${rightVar}) AS ?${variable})`);
      });
      const where = [`{ ${subquery(left.select)} } UNION { ${subquery(right.select)} }`];
      return { select: { projection, where, ...(node.all ? {} : { distinct: true }) }, vars };
    }
    default: {
      const kind = (node as PlanNode).kind;
      unsupported(`the SPARQL target cannot lower a ${String(kind)} node`, { feature: 'planNode' });
    }
  }
}

/**
 * Lower an optimized plan to one SPARQL SELECT. No outer wrapper: the rendered SELECT projects
 * the plan's output columns under their own names, so ORDER BY and LIMIT stay on the top query
 * where the engine honours them.
 */
export function renderSparqlPlan(root: PlanNode, columns: readonly string[], model: SemanticModel, mapping: GraphMapping): string {
  const lowered = lowerNode(root, '', { model, mapping });
  for (const column of columns) {
    if (lowered.vars.get(column) !== column) {
      throw new Error(`SPARQL plan does not project column "${column}"`);
    }
  }
  return renderSelect(lowered.select);
}
