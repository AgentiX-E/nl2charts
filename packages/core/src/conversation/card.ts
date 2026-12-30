/**
 * The bounded dialogue card and the one-line descriptions the card, the conversation layer and
 * the zero-call benchmark all share.
 *
 * Rules, in the order they matter: bounded (at most `maxTurns` turns and `maxChars` characters),
 * resolved values only (the standalone question, the resolved request, the observed shape — never
 * raw rows), stable bytes (same turns and options, same string; zero turns is the empty string),
 * and truncation on a turn boundary that states how many earlier turns were omitted.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { HavingPredicate, MetricQuery, OrderKey, Predicate } from '../semantic/model.js';
import type { ConversationTurn, DialogueFocus, ResolvedRequest } from './types.js';

export const DEFAULT_CARD_TURNS = 4;
export const DEFAULT_CARD_CHARS = 1200;

export interface DialogueCardOptions {
  readonly maxTurns?: number;
  readonly maxChars?: number;
  /** Include the last SQL statement. Defaults to true; graph statements are never included. */
  readonly includeStatement?: boolean;
}

function positive(value: number, name: string, code: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `${name} must be a positive integer, got ${value}`, undefined, { code, value });
  }
  return value;
}

function describePredicate(predicate: Predicate): string {
  if (predicate.kind === 'aggregate') {
    const distance = predicate.absolute === true ? 'abs ' : '';
    return `${distance}${predicate.aggregation}(${predicate.column}) vs ${predicate.against} ${predicate.op} ${predicate.value}`;
  }
  const value = predicate.value === undefined ? '' : ` ${JSON.stringify(predicate.value)}`;
  return `${predicate.column} ${predicate.op}${value}`;
}

function describeHaving(having: HavingPredicate): string {
  return `${having.metric} ${having.op} ${having.value}`;
}

function describeOrder(key: OrderKey): string {
  return `${key.field} ${key.direction}`;
}

/**
 * One deterministic line for a semantic query. Key order is fixed and object-valued fields are
 * written with sorted keys, so the same query always renders the same text.
 */
export function describeMetricQuery(query: MetricQuery): string {
  const parts: string[] = [`metrics=[${query.metrics.join(', ')}]`];
  if (query.dimensions !== undefined && query.dimensions.length > 0) parts.push(`dimensions=[${query.dimensions.join(', ')}]`);
  if (query.filters !== undefined && query.filters.length > 0) {
    parts.push(`filters=[${query.filters.map(describePredicate).join('; ')}]`);
  }
  if (query.having !== undefined && query.having.length > 0) parts.push(`having=[${query.having.map(describeHaving).join('; ')}]`);
  if (query.orderBy !== undefined && query.orderBy.length > 0) parts.push(`orderBy=[${query.orderBy.map(describeOrder).join(', ')}]`);
  if (query.limit !== undefined) parts.push(`limit=${query.limit}`);
  if (query.segments !== undefined && query.segments.length > 0) parts.push(`segments=[${query.segments.join(', ')}]`);
  if (query.timeGrain !== undefined && Object.keys(query.timeGrain).length > 0) {
    const entries = Object.entries(query.timeGrain)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([dimension, grain]) => `${dimension}: ${grain}`);
    parts.push(`timeGrain={${entries.join(', ')}}`);
  }
  if (query.metricFilters !== undefined && Object.keys(query.metricFilters).length > 0) {
    const entries = Object.entries(query.metricFilters)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([metric, predicates]) => `${metric}: [${predicates.map(describePredicate).join('; ')}]`);
    parts.push(`metricFilters={${entries.join(', ')}}`);
  }
  if (query.metricGrain !== undefined && Object.keys(query.metricGrain).length > 0) {
    const entries = Object.entries(query.metricGrain)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([metric, columns]) => `${metric}: [${columns.join(', ')}]`);
    parts.push(`metricGrain={${entries.join(', ')}}`);
  }
  return parts.join(' ');
}

/** One deterministic line for a resolved request. Graph statements are never rendered. */
export function describeRequest(request: ResolvedRequest, options: { readonly includeStatement: boolean }): string {
  if (request.language === 'semantic') return `semantic ${describeMetricQuery(request.query)}`;
  if (request.language === 'sql') return options.includeStatement ? `sql: ${request.sql}` : 'sql';
  return `${request.language} (statement omitted)`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function renderTurn(turn: ConversationTurn, includeStatement: boolean): string {
  const resolved = describeRequest(turn.request, { includeStatement });
  const outcome =
    turn.outcome.status === 'ok'
      ? turn.outcome.columns.length === 0
        ? 'shape unknown'
        : `columns=[${turn.outcome.columns.join(', ')}] rows=${turn.outcome.rows}`
      : `refused ${turn.outcome.code}`;
  return `- turn ${turn.index + 1}: ${oneLine(turn.standalone)} -> ${resolved} [${outcome}]`;
}

/**
 * Render the bounded card a prompt may carry. A session of zero turns renders `''`; an empty
 * string is treated as byte-absent by the prompt builder, so a single-turn prompt is unchanged.
 */
export function renderDialogueCard(
  state: { readonly turns: readonly ConversationTurn[]; readonly focus?: DialogueFocus },
  options: DialogueCardOptions = {},
): string {
  const maxTurns = positive(options.maxTurns ?? DEFAULT_CARD_TURNS, 'maxTurns', 'BAD_TURN_BOUND');
  const maxChars = positive(options.maxChars ?? DEFAULT_CARD_CHARS, 'maxChars', 'BAD_CARD_BUDGET');
  const turns = state.turns;
  if (turns.length === 0) return '';
  const includeStatement = options.includeStatement ?? true;
  const newestFirst: string[] = [];
  for (let index = turns.length - 1; index >= 0 && newestFirst.length < maxTurns; index -= 1) {
    const turn = turns[index] as ConversationTurn;
    const last = index === turns.length - 1;
    newestFirst.push(renderTurn(turn, includeStatement && last && turn.request.language === 'sql'));
  }
  const assemble = (items: readonly string[], omitted: number): string => {
    const head = omitted > 0 ? [`(${omitted} earlier turn${omitted === 1 ? '' : 's'} omitted)`] : [];
    return [...head, ...[...items].reverse()].join('\n');
  };
  let items = newestFirst;
  let text = assemble(items, turns.length - items.length);
  while (items.length > 0 && text.length > maxChars) {
    items = items.slice(0, -1);
    text = assemble(items, turns.length - items.length);
  }
  return text.length <= maxChars ? text : '';
}
