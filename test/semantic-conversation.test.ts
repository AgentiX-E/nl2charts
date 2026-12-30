import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type { Nl2ChartsError, OntologySchema } from '@agentix-e/nl2charts-spec';
import {
  DEFAULT_CARD_CHARS,
  DEFAULT_CARD_TURNS,
  applyEdit,
  applyEdits,
  classifyFollowUp,
  describeMetricQuery,
  describeRequest,
  renderDialogueCard,
  schemaDigest,
} from '@agentix-e/nl2charts-core/conversation';
import type { ConversationTurn, DialogueFocus, MetricQueryEdit } from '@agentix-e/nl2charts-core/conversation';
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import {
  buildAskMessages,
  buildFollowUpPrompt,
  buildSqlPrompt,
  createConversation,
  createDialogueContextPort,
  createHeuristicFollowUpResolver,
  createLlmFollowUpResolver,
  looksLikeFollowUp,
  parseFollowUpResolution,
  parseMetricQueryEdit,
} from '@agentix-e/nl2charts-ai';
import type { AskPipeline, AskResult, DialogueContextRequest, LlmProvider } from '@agentix-e/nl2charts-ai';
import { createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import { salesModel } from '../eval/fixtures/semantic-model.js';
import { ADVERSARIAL_SCRIPTS, RULE_SCRIPTS, runSemanticConversation } from '../eval/semantic-conversation.js';

const model: SemanticModel = {
  ...salesModel,
  metrics: [
    ...salesModel.metrics,
    { kind: 'share', name: 'revenue_share', input: 'revenue' },
    { kind: 'share', name: 'orders_share', input: 'orders' },
  ],
  dimensions: [
    ...salesModel.dimensions,
    { name: 'amount_band', table: 'orders', kind: 'categorical', expr: "case when amount >= 25 then 'high' else 'low' end" },
  ],
};

function errorOf(fn: () => unknown): Nl2ChartsError {
  try {
    fn();
  } catch (error) {
    if (isNl2ChartsError(error)) return error;
    throw error;
  }
  throw new Error('expected an error');
}

async function asyncErrorOf(fn: () => Promise<unknown>): Promise<Nl2ChartsError> {
  try {
    await fn();
  } catch (error) {
    if (isNl2ChartsError(error)) return error;
    throw error;
  }
  throw new Error('expected an error');
}

function focusWith(query: MetricQuery): DialogueFocus {
  return { language: 'semantic', standalone: 'base question', query };
}

function scriptedProvider(reply: string): { readonly provider: LlmProvider; readonly calls: unknown[] } {
  const calls: unknown[] = [];
  const provider: LlmProvider = {
    id: 'scripted',
    model: 'test-model',
    async complete(request) {
      calls.push(request);
      return { text: reply, model: 'test-model', usage: { promptTokens: 10, completionTokens: 5 } };
    },
  };
  return { provider, calls };
}

function okPipeline(sql = 'SELECT 1 AS v'): AskPipeline & { readonly calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    async ask(request) {
      calls.push(request);
      const result: AskResult = { sql, attempts: 1, linked: [], failures: [], diagnoses: [] };
      return result;
    },
  };
}

describe('applyEdit — the semantic edit algebra', () => {
  const base: MetricQuery = {
    metrics: ['revenue'],
    dimensions: ['region'],
    filters: [{ column: 'orders.channel', op: '=', value: 'web' }],
    having: [{ metric: 'revenue', op: '>', value: 10 }],
    orderBy: [{ field: 'revenue', direction: 'desc' }],
    timeGrain: { month: 'month' },
    segments: ['web'],
    metricFilters: { revenue: [{ column: 'orders.status', op: '=', value: 'completed' }] },
    metricGrain: { revenue: ['order_id'] },
  };

  it('sets, adds and removes metrics by canonical name and prunes stale references', () => {
    const query: MetricQuery = { ...base, metrics: ['revenue'], dimensions: ['month', 'region'] };
    expect(applyEdit(query, { kind: 'setMetric', metric: 'orders' }, model)).toMatchObject({
      metrics: ['orders'],
      dimensions: ['month', 'region'],
    });
    const set = applyEdit(query, { kind: 'setMetric', metric: 'orders' }, model);
    expect('having' in set).toBe(false);
    expect('orderBy' in set).toBe(false);
    expect('metricFilters' in set).toBe(false);
    expect('metricGrain' in set).toBe(false);
    expect(applyEdit({ ...query, metrics: ['orders'] }, { kind: 'addMetric', metric: 'sales' }, model).metrics).toEqual(['orders', 'revenue']);
    expect(applyEdit({ ...query, metrics: ['revenue', 'orders'] }, { kind: 'removeMetric', metric: 'orders' }, model).metrics).toEqual(['revenue']);
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'removeMetric', metric: 'revenue' }, model)).details).toMatchObject({
      code: 'EDIT_NOT_APPLICABLE',
      metric: 'revenue',
    });
  });

  it('replaces or adds dimensions and removes stale time grains and order keys', () => {
    const query: MetricQuery = { metrics: ['revenue'], dimensions: ['month', 'region'], timeGrain: { month: 'quarter' }, orderBy: [{ field: 'month', direction: 'asc' }] };
    expect(applyEdit(query, { kind: 'groupBy', dimensions: ['channel', 'channel'] }, model).dimensions).toEqual(['channel']);
    const grouped = applyEdit(query, { kind: 'groupBy', dimensions: ['channel'] }, model);
    expect('timeGrain' in grouped).toBe(false);
    expect('orderBy' in grouped).toBe(false);
    expect(applyEdit(query, { kind: 'groupBy', dimensions: [] }, model).dimensions).toEqual([]);
    expect(applyEdit({ metrics: ['revenue'] }, { kind: 'addDimension', dimension: 'region' }, model).dimensions).toEqual(['region']);
    expect(applyEdit(query, { kind: 'addDimension', dimension: 'region' }, model).dimensions).toEqual(['month', 'region']);
    expect(applyEdit(query, { kind: 'removeDimension', dimension: 'month' }, model).dimensions).toEqual(['region']);
    expect('timeGrain' in applyEdit(query, { kind: 'removeDimension', dimension: 'month' }, model)).toBe(false);
    expect(applyEdit(query, { kind: 'removeDimension', dimension: 'channel' }, model).dimensions).toEqual(['month', 'region']);
  });

  it('adds, replaces and removes filters and preserves a predicate on another column', () => {
    const added = applyEdit({ metrics: ['revenue'], filters: [{ column: 'orders.channel', op: '=', value: 'web' }] }, {
      kind: 'filter',
      predicate: { column: 'orders.region', op: '=', value: 'north' },
    }, model);
    expect(added.filters).toHaveLength(2);
    const replaced = applyEdit(added, {
      kind: 'filter',
      predicate: { column: 'orders.region', op: '=', value: 'south' },
      replace: true,
    }, model);
    expect(replaced.filters).toEqual([
      { column: 'orders.channel', op: '=', value: 'web' },
      { column: 'orders.region', op: '=', value: 'south' },
    ]);
    const replacedOther = applyEdit(added, {
      kind: 'filter',
      predicate: { column: 'orders.region', op: '=', value: 'south' },
      replace: false,
    }, model);
    expect(replacedOther.filters).toHaveLength(3);
    const removed = applyEdit(added, { kind: 'removeFilter', column: 'orders.region' }, model);
    expect(removed.filters).toEqual([{ column: 'orders.channel', op: '=', value: 'web' }]);
    expect('filters' in applyEdit({ metrics: ['revenue'], filters: [{ column: 'orders.region', op: '=', value: 'north' }] }, { kind: 'removeFilter', column: 'orders.region' }, model)).toBe(false);
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'filter', predicate: { column: 'orders.nope', op: '=', value: 1 } }, model)).details).toMatchObject({
      code: 'UNKNOWN_COLUMN',
    });
    // A correlated aggregate predicate resolves and anchors replacement on its base column.
    const aggregate: MetricQueryEdit = {
      kind: 'filter',
      predicate: { kind: 'aggregate', aggregation: 'sum', column: 'order_items.quantity', against: 'orders.amount', op: '>', value: 1 },
      replace: true,
    };
    expect(applyEdit({ metrics: ['revenue'], filters: [{ column: 'orders.amount', op: '>', value: 5 }] }, aggregate, model).filters).toHaveLength(1);
  });

  it('sets a time grain and adds an unselected time dimension; refuses non-time dimensions and bad grains', () => {
    expect(applyEdit({ metrics: ['revenue'] }, { kind: 'timeGrain', dimension: 'month', grain: 'quarter' }, model)).toMatchObject({
      dimensions: ['month'],
      timeGrain: { month: 'quarter' },
    });
    expect(applyEdit({ metrics: ['revenue'], dimensions: ['month'], timeGrain: { month: 'month' } }, { kind: 'timeGrain', dimension: 'month', grain: 'year' }, model).timeGrain).toEqual({ month: 'year' });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'timeGrain', dimension: 'region', grain: 'month' }, model)).details).toMatchObject({
      code: 'NOT_TIME_DIMENSION',
    });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'timeGrain', dimension: 'month', grain: 'decade' as never }, model)).details).toMatchObject({
      code: 'BAD_TIME_GRAIN',
    });
  });

  it('orders only selected fields, defaults to ascending and refuses unknown or unselected fields', () => {
    expect(applyEdit({ metrics: ['revenue'], dimensions: ['region'], orderBy: [{ field: 'region', direction: 'asc' }] }, { kind: 'orderBy', field: 'revenue' }, model).orderBy).toEqual([
      { field: 'revenue', direction: 'asc' },
    ]);
    expect(applyEdit({ metrics: ['revenue'], dimensions: ['region'] }, { kind: 'orderBy', field: 'region', direction: 'desc' }, model).orderBy).toEqual([
      { field: 'region', direction: 'desc' },
    ]);
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'orderBy', field: 'nope' }, model)).details).toMatchObject({
      code: 'UNKNOWN_ORDER_FIELD',
    });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'orderBy', field: 'orders' }, model)).details).toMatchObject({
      code: 'ORDER_FIELD_NOT_SELECTED',
    });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'orderBy', field: 'revenue', direction: 'sideways' as never }, model)).details).toMatchObject({
      code: 'BAD_ORDER_DIRECTION',
    });
    expect(applyEdit({ metrics: ['revenue'] }, { kind: 'orderBy', field: 'sales' }, model).orderBy).toEqual([{ field: 'revenue', direction: 'asc' }]);
  });

  it('sets a non-negative integer limit and refuses negative or fractional values', () => {
    expect(applyEdit({ metrics: ['revenue'] }, { kind: 'limit', limit: 5 }, model).limit).toBe(5);
    expect(applyEdit({ metrics: ['revenue'] }, { kind: 'limit', limit: 0 }, model).limit).toBe(0);
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'limit', limit: -1 }, model)).details).toMatchObject({ code: 'EDIT_NOT_APPLICABLE' });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'limit', limit: 1.5 }, model)).details).toMatchObject({ code: 'EDIT_NOT_APPLICABLE' });
  });

  it('refuses unknown names and ambiguous aliases with the compiler codes', () => {
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'setMetric', metric: 'nope' }, model)).details).toMatchObject({ code: 'UNKNOWN_METRIC' });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'addDimension', dimension: 'nope' }, model)).details).toMatchObject({ code: 'UNKNOWN_DIMENSION' });
    const ambiguous: SemanticModel = {
      ...model,
      metrics: model.metrics.map((metric) => (metric.name === 'tax' ? { ...metric, aliases: ['sales'] } : metric)),
    };
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'setMetric', metric: 'sales' }, ambiguous)).details).toMatchObject({ code: 'AMBIGUOUS_METRIC' });
    expect(errorOf(() => applyEdit({ metrics: ['revenue'] }, { kind: 'orderBy', field: 'sales' }, ambiguous)).details).toMatchObject({ code: 'AMBIGUOUS_METRIC' });
  });

  it('applies an ordered edit list left to right', () => {
    const next = applyEdits({ metrics: ['revenue'], dimensions: ['region'] }, [
      { kind: 'addDimension', dimension: 'channel' },
      { kind: 'orderBy', field: 'revenue', direction: 'desc' },
      { kind: 'limit', limit: 2 },
    ], model);
    expect(next).toMatchObject({ metrics: ['revenue'], dimensions: ['region', 'channel'], orderBy: [{ field: 'revenue', direction: 'desc' }], limit: 2 });
  });
});

describe('classifyFollowUp — deterministic rules', () => {
  const byRegion: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };

  it('requires a semantic focus and returns undefined for an unclassified utterance', () => {
    expect(classifyFollowUp('by channel', undefined, model)).toBeUndefined();
    expect(classifyFollowUp('by channel', { language: 'sql', standalone: 'q', statement: 'select 1' }, model)).toBeUndefined();
    expect(classifyFollowUp('why did revenue fall?', focusWith(byRegion), model)).toBeUndefined();
  });

  it('handles start-over turns with and without a remainder, in English and Chinese', () => {
    expect(classifyFollowUp('clear', focusWith(byRegion), model)).toEqual({ kind: 'standalone', standalone: '' });
    expect(classifyFollowUp('start over: revenue by channel', focusWith(byRegion), model)).toEqual({ kind: 'standalone', standalone: 'revenue by channel' });
    expect(classifyFollowUp('重新开始：按渠道', focusWith(byRegion), model)).toEqual({ kind: 'standalone', standalone: '按渠道' });
    expect(classifyFollowUp('清空', focusWith(byRegion), model)).toEqual({ kind: 'standalone', standalone: '' });
  });

  it('classifies totals-only, dimension drops and Chinese 去掉', () => {
    expect(classifyFollowUp('totals only', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'groupBy', dimensions: [] }] });
    expect(classifyFollowUp('只看总计', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'groupBy', dimensions: [] }] });
    expect(classifyFollowUp('drop region', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'removeDimension', dimension: 'region' }] });
    expect(classifyFollowUp('without channel', focusWith({ metrics: ['revenue'], dimensions: ['region', 'channel'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'removeDimension', dimension: 'channel' }],
    });
    expect(classifyFollowUp('去掉地区', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'removeDimension', dimension: 'region' }] });
    expect(classifyFollowUp('drop nope', focusWith(byRegion), model)).toBeUndefined();
    expect(classifyFollowUp('no breakdown', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'groupBy', dimensions: [] }] });
  });

  it('classifies time grains and uses the selected time dimension; ambiguity is named', () => {
    expect(classifyFollowUp('by quarter', focusWith({ metrics: ['revenue'], dimensions: ['month'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'month', grain: 'quarter' }],
    });
    expect(classifyFollowUp('per month', focusWith({ metrics: ['revenue'], dimensions: ['month'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'month', grain: 'month' }],
    });
    expect(classifyFollowUp('monthly', focusWith({ metrics: ['revenue'], dimensions: ['month'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'month', grain: 'month' }],
    });
    expect(classifyFollowUp('按周', focusWith({ metrics: ['revenue'], dimensions: ['month'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'month', grain: 'week' }],
    });
    expect(classifyFollowUp('per month', focusWith({ metrics: ['revenue'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'month', grain: 'month' }],
    });
    const twoTime: SemanticModel = {
      ...model,
      dimensions: [...model.dimensions, { name: 'ship_month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' }],
    };
    expect(classifyFollowUp('by quarter', focusWith({ metrics: ['revenue'], dimensions: ['month', 'ship_month'] }), twoTime)).toEqual({
      kind: 'ambiguous',
      candidates: ['month', 'ship_month'],
    });
    const twoMonth: SemanticModel = {
      ...model,
      dimensions: model.dimensions.filter((dimension) => dimension.name !== 'month').concat([
        { name: 'event_month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
        { name: 'ship_month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
      ]),
    };
    expect(classifyFollowUp('monthly', focusWith({ metrics: ['revenue'] }), twoMonth)).toEqual({ kind: 'ambiguous', candidates: ['event_month', 'ship_month'] });
    const oneByGrain: SemanticModel = {
      ...model,
      dimensions: model.dimensions.filter((dimension) => dimension.name !== 'month').concat([
        { name: 'order_month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
      ]),
    };
    expect(classifyFollowUp('per month', focusWith({ metrics: ['revenue'] }), oneByGrain)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'order_month', grain: 'month' }],
    });
    const noTime: SemanticModel = { ...model, dimensions: model.dimensions.filter((dimension) => dimension.kind !== 'time') };
    expect(classifyFollowUp('by quarter', focusWith({ metrics: ['revenue'] }), noTime)).toBeUndefined();
  });

  it('replaces a metric with its share form or names the ambiguity', () => {
    expect(classifyFollowUp('as a share', focusWith(byRegion), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'setMetric', metric: 'revenue_share' }],
    });
    expect(classifyFollowUp('占比', focusWith(byRegion), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'setMetric', metric: 'revenue_share' }],
    });
    expect(classifyFollowUp('as a share', focusWith({ metrics: ['revenue', 'orders'], dimensions: ['region'] }), model)).toEqual({
      kind: 'ambiguous',
      candidates: ['orders', 'revenue'],
    });
    expect(classifyFollowUp('as a share', focusWith({ metrics: ['tax'], dimensions: ['region'] }), model)).toBeUndefined();
    expect(classifyFollowUp('as a share', focusWith({ metrics: [], dimensions: ['region'] }), model)).toBeUndefined();
  });

  it('classifies top and bottom rankings into orderBy + limit', () => {
    expect(classifyFollowUp('top 2', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'aov', direction: 'desc' },
        { kind: 'limit', limit: 2 },
      ],
    });
    expect(classifyFollowUp('bottom 3', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'aov', direction: 'asc' },
        { kind: 'limit', limit: 3 },
      ],
    });
    expect(classifyFollowUp('前 2', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'aov', direction: 'desc' },
        { kind: 'limit', limit: 2 },
      ],
    });
    expect(classifyFollowUp('后 2', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'aov', direction: 'asc' },
        { kind: 'limit', limit: 2 },
      ],
    });
    expect(classifyFollowUp('2 highest', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'aov', direction: 'desc' },
        { kind: 'limit', limit: 2 },
      ],
    });
    expect(classifyFollowUp('2 lowest', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'aov', direction: 'asc' },
        { kind: 'limit', limit: 2 },
      ],
    });
    expect(classifyFollowUp('top 0', focusWith({ metrics: ['aov'], dimensions: ['region'] }), model)).toBeUndefined();
    expect(classifyFollowUp('top 2', focusWith({ metrics: ['aov', 'revenue'], dimensions: ['region'] }), model)).toEqual({
      kind: 'ambiguous',
      candidates: ['aov', 'revenue'],
    });
    expect(classifyFollowUp('top 2', focusWith({ metrics: [], dimensions: ['region'] }), model)).toBeUndefined();
  });

  it('adds one or more dimensions by English and Chinese phrases and names ambiguity', () => {
    expect(classifyFollowUp('by channel', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'addDimension', dimension: 'channel' }] });
    expect(classifyFollowUp('break down by region and channel', focusWith({ metrics: ['revenue'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'addDimension', dimension: 'region' },
        { kind: 'addDimension', dimension: 'channel' },
      ],
    });
    expect(classifyFollowUp('按渠道拆分', focusWith(byRegion), model)).toEqual({ kind: 'edit', edits: [{ kind: 'addDimension', dimension: 'channel' }] });
    expect(classifyFollowUp('by customer region', focusWith(byRegion), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'addDimension', dimension: 'customer_region' }],
    });
    expect(classifyFollowUp('by amount band', focusWith(byRegion), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'addDimension', dimension: 'amount_band' }],
    });
    expect(classifyFollowUp('by nope', focusWith(byRegion), model)).toBeUndefined();
    const dated: SemanticModel = {
      ...model,
      dimensions: [
        ...model.dimensions,
        { name: 'order_date', table: 'orders', column: 'order_date', kind: 'time', grain: 'day' },
        { name: 'ship_date', table: 'orders', column: 'order_date', kind: 'time', grain: 'day' },
      ],
    };
    expect(classifyFollowUp('by date', focusWith(byRegion), dated)).toEqual({ kind: 'ambiguous', candidates: ['order_date', 'ship_date'] });
  });

  it('classifies value filters with the focus column and refuses an ambiguous target', () => {
    const filtered: MetricQuery = { metrics: ['revenue'], dimensions: ['region'], filters: [{ column: 'orders.region', op: '=', value: 'south' }] };
    expect(classifyFollowUp('what about north?', focusWith(filtered), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('excluding south', focusWith(filtered), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '!=', value: 'south' }, replace: true }],
    });
    expect(classifyFollowUp('only north', focusWith({ metrics: ['revenue'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('north only', focusWith({ metrics: ['revenue'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('只看north', focusWith({ metrics: ['revenue'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('那north呢', focusWith(filtered), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('what about revenue', focusWith({ metrics: ['orders'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'setMetric', metric: 'revenue' }],
    });
    expect(classifyFollowUp('what about north', focusWith({ metrics: ['revenue'], dimensions: ['region', 'channel'] }), model)).toEqual({
      kind: 'ambiguous',
      candidates: ['orders.channel', 'orders.region'],
    });
    expect(classifyFollowUp('what about north', focusWith({ metrics: ['revenue'] }), model)).toBeUndefined();
    expect(classifyFollowUp('what about 10', focusWith({ metrics: ['revenue'], filters: [{ column: 'orders.amount', op: '>', value: 5 }] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.amount', op: '=', value: 10 }, replace: true }],
    });
    expect(classifyFollowUp('what about ten', focusWith({ metrics: ['revenue'], filters: [{ column: 'orders.amount', op: '>', value: 5 }] }), model)).toBeUndefined();
    expect(classifyFollowUp('what about nope', focusWith({ metrics: ['revenue'], filters: [{ column: 'customers.email', op: '=', value: 'x' }, { column: 'orders.status', op: '=', value: 'paid' }] }), model)).toEqual({
      kind: 'ambiguous',
      candidates: ['customers.email', 'orders.status'],
    });
  });

  it('handles an unqualified filter column, Chinese exclusion and metric alias ambiguity', () => {
    expect(classifyFollowUp('only north', focusWith({ metrics: ['revenue'], filters: [{ column: 'region', op: '=', value: 'south' }] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('排除south', focusWith({ metrics: ['revenue'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '!=', value: 'south' }, replace: true }],
    });
    const aliased: SemanticModel = {
      ...model,
      metrics: model.metrics.map((metric) => (metric.name === 'tax' ? { ...metric, aliases: ['sales'] } : metric)),
    };
    expect(classifyFollowUp('what about sales', focusWith({ metrics: ['orders'], dimensions: ['region'] }), aliased)).toEqual({
      kind: 'ambiguous',
      candidates: ['revenue', 'tax'],
    });
    expect(classifyFollowUp('what about true', focusWith({ metrics: ['revenue'], filters: [{ column: 'orders.status', op: '=', value: 'x' }] }), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.status', op: '=', value: 'true' }, replace: true }],
    });
    const booleanModel: SemanticModel = {
      ...model,
      tables: model.tables.map((table) => (table.name === 'orders' ? { ...table, columns: [...table.columns, { name: 'is_paid', type: 'boolean' as const }] } : table)),
    };
    expect(classifyFollowUp('only true', focusWith({ metrics: ['revenue'], filters: [{ column: 'orders.is_paid', op: '=', value: false }] }), booleanModel)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.is_paid', op: '=', value: true }, replace: true }],
    });
    expect(classifyFollowUp('only maybe', focusWith({ metrics: ['revenue'], filters: [{ column: 'orders.is_paid', op: '=', value: false }] }), booleanModel)).toBeUndefined();
  });
});


describe('applyEdit and classifyFollowUp — boundary paths', () => {
  const byRegion: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };

  it('handles dimension and filter edits on a query that has no dimensions or filters', () => {
    const bare: MetricQuery = { metrics: ['revenue'] };
    expect(applyEdit(bare, { kind: 'removeDimension', dimension: 'region' }, model).dimensions).toEqual([]);
    expect(
      applyEdit(bare, { kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' } }, model).filters,
    ).toEqual([{ column: 'orders.region', op: '=', value: 'north' }]);
    const removed = applyEdit(
      { ...bare, filters: [{ column: 'orders.region', op: '=', value: 'north' }] },
      { kind: 'removeFilter', column: 'orders.region' },
      model,
    );
    expect('filters' in removed).toBe(false);
  });

  it('resolves plural dimension names and ignores empty dimension and drop phrases and empty utterances', () => {
    expect(classifyFollowUp('by regions', focusWith(byRegion), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'addDimension', dimension: 'region' }],
    });
    expect(classifyFollowUp('by ,', focusWith(byRegion), model)).toBeUndefined();
    expect(classifyFollowUp('drop ,', focusWith(byRegion), model)).toBeUndefined();
    expect(classifyFollowUp('??', focusWith(byRegion), model)).toBeUndefined();
  });

  it('names an ambiguity when a drop phrase matches more than one dimension', () => {
    const twoMonth: SemanticModel = {
      ...model,
      dimensions: model.dimensions.filter((dimension) => dimension.name !== 'month').concat([
        { name: 'event_month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
        { name: 'ship_month', table: 'orders', column: 'order_date', kind: 'time', grain: 'month' },
      ]),
    };
    expect(classifyFollowUp('drop month', focusWith(byRegion), twoMonth)).toEqual({
      kind: 'ambiguous',
      candidates: ['event_month', 'ship_month'],
    });
  });

  it('derives a filter target from unqualified columns, aggregate predicates and unknown owners', () => {
    const unqualified: MetricQuery = { metrics: ['revenue'], dimensions: ['region'], filters: [{ column: 'amount', op: '=', value: 1 }] };
    expect(classifyFollowUp('only 5', focusWith(unqualified), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.amount', op: '=', value: 5 }, replace: true }],
    });
    const unknownColumn: MetricQuery = { metrics: ['revenue'], dimensions: ['region'], filters: [{ column: 'mystery', op: '=', value: 'x' }] };
    expect(classifyFollowUp('only north', focusWith(unknownColumn), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'mystery', op: '=', value: 'north' }, replace: true }],
    });
    const aggregateFilter: MetricQuery = {
      metrics: ['revenue'],
      dimensions: ['region'],
      filters: [{ kind: 'aggregate', aggregation: 'sum', column: 'orders.amount', against: 'orders.amount', op: '>', value: 1 }],
    };
    expect(classifyFollowUp('only north', focusWith(aggregateFilter), model)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true }],
    });
    expect(classifyFollowUp('only ""', focusWith(byRegion), model)).toBeUndefined();
  });

  it('parses boolean false filter values and ignores invalid booleans', () => {
    const booleanModel: SemanticModel = {
      ...model,
      tables: model.tables.map((table) =>
        table.name === 'orders' ? { ...table, columns: [...table.columns, { name: 'is_paid', type: 'boolean' as const }] } : table,
      ),
    };
    const query: MetricQuery = {
      metrics: ['revenue'],
      dimensions: ['region'],
      filters: [{ column: 'orders.is_paid', op: '=', value: true }],
    };
    expect(classifyFollowUp('only false', focusWith(query), booleanModel)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'filter', predicate: { column: 'orders.is_paid', op: '=', value: false }, replace: true }],
    });
    expect(classifyFollowUp('only maybe', focusWith(query), booleanModel)).toBeUndefined();
  });

  it('handles unknown share metrics, duplicate share metrics and unknown ranking metrics', () => {
    expect(classifyFollowUp('as a share', focusWith({ metrics: ['mystery'], dimensions: ['region'] }), model)).toBeUndefined();
    const doubleShare: SemanticModel = {
      ...model,
      metrics: [...model.metrics, { kind: 'share', name: 'revenue_share_two', input: 'revenue' }],
    };
    expect(classifyFollowUp('as a share', focusWith(byRegion), doubleShare)).toEqual({
      kind: 'ambiguous',
      candidates: ['revenue_share', 'revenue_share_two'],
    });
    expect(classifyFollowUp('top 2', focusWith({ metrics: ['mystery'], dimensions: ['region'] }), model)).toEqual({
      kind: 'edit',
      edits: [
        { kind: 'orderBy', field: 'mystery', direction: 'desc' },
        { kind: 'limit', limit: 2 },
      ],
    });
  });

  it('classifies a day grain against a time dimension that omits its grain', () => {
    const defaultGrain: SemanticModel = {
      ...model,
      dimensions: model.dimensions
        .filter((dimension) => dimension.kind !== 'time')
        .concat([{ name: 'order_date', table: 'orders', column: 'order_date', kind: 'time' }]),
    };
    expect(classifyFollowUp('per day', focusWith({ metrics: ['revenue'] }), defaultGrain)).toEqual({
      kind: 'edit',
      edits: [{ kind: 'timeGrain', dimension: 'order_date', grain: 'day' }],
    });
  });
});

describe('dialogue card', () => {
  const semanticTurn = (index: number, query: MetricQuery, patch: Partial<ConversationTurn> = {}): ConversationTurn => ({
    index,
    question: `question ${index}`,
    standalone: `standalone ${index}`,
    request: { language: 'semantic', query, modelDigest: 'sha256-model' },
    outcome: { status: 'ok', columns: ['region', 'revenue'], rows: 3 },
    schemaDigest: 'sha256-schema',
    ...patch,
  });

  it('renders nothing for zero turns and is byte-stable', () => {
    expect(renderDialogueCard({ turns: [] })).toBe('');
    const turns = [semanticTurn(0, { metrics: ['revenue'], dimensions: ['region'] })];
    expect(renderDialogueCard({ turns })).toBe(renderDialogueCard({ turns }));
    expect(DEFAULT_CARD_TURNS).toBe(4);
    expect(DEFAULT_CARD_CHARS).toBe(1200);
  });

  it('describes a query with every optional field in fixed key order', () => {
    const query: MetricQuery = {
      metrics: ['revenue', 'orders'],
      dimensions: ['month', 'region'],
      filters: [{ column: 'orders.region', op: '=', value: 'north' }, { kind: 'aggregate', aggregation: 'sum', column: 'order_items.quantity', against: 'orders.amount', op: '>', value: 1, absolute: true }],
      having: [{ metric: 'revenue', op: '>', value: 10 }],
      orderBy: [{ field: 'revenue', direction: 'desc' }],
      limit: 5,
      segments: ['web'],
      timeGrain: { month: 'quarter' },
      metricFilters: { revenue: [{ column: 'orders.status', op: '=', value: 'completed' }] },
      metricGrain: { revenue: ['order_id'] },
    };
    const text = describeMetricQuery(query);
    expect(text).toContain('metrics=[revenue, orders]');
    expect(text).toContain('dimensions=[month, region]');
    expect(text).toContain('abs sum(order_items.quantity) vs orders.amount > 1');
    expect(text).toContain('having=[revenue > 10]');
    expect(text).toContain('orderBy=[revenue desc]');
    expect(text).toContain('limit=5');
    expect(text).toContain('segments=[web]');
    expect(text).toContain('timeGrain={month: quarter}');
    expect(text).toContain('metricFilters={revenue: [orders.status = "completed"]}');
    expect(text).toContain('metricGrain={revenue: [order_id]}');
    expect(describeMetricQuery({ metrics: ['revenue'] })).toBe('metrics=[revenue]');
    expect(
      describeMetricQuery({
        metrics: ['revenue'],
        filters: [{ kind: 'aggregate', aggregation: 'sum', column: 'orders.amount', against: 'orders.amount', op: '>', value: 1 }],
      }),
    ).toBe('metrics=[revenue] filters=[sum(orders.amount) vs orders.amount > 1]');
    expect(describeMetricQuery({ metrics: ['revenue'], filters: [{ column: 'orders.region', op: 'is null' }] })).toBe(
      'metrics=[revenue] filters=[orders.region is null]',
    );
  });

  it('describes each request language and only includes the last SQL statement', () => {
    expect(describeRequest({ language: 'sql', sql: 'SELECT 1' }, { includeStatement: true })).toBe('sql: SELECT 1');
    expect(describeRequest({ language: 'sql', sql: 'SELECT 1' }, { includeStatement: false })).toBe('sql');
    expect(describeRequest({ language: 'sparql', statement: 'SELECT * WHERE {}' }, { includeStatement: true })).toBe('sparql (statement omitted)');
    expect(describeRequest({ language: 'semantic', query: { metrics: ['revenue'] }, modelDigest: 'x' }, { includeStatement: true })).toBe('semantic metrics=[revenue]');

    const turns = [
      { ...semanticTurn(0, { metrics: ['revenue'] }), request: { language: 'sql' as const, sql: 'SELECT 0' } },
      semanticTurn(1, { metrics: ['orders'] }),
      { ...semanticTurn(2, { metrics: ['tax'] }), request: { language: 'sql' as const, sql: 'SELECT 2' }, outcome: { status: 'refused' as const, code: 'UNRESOLVED_FOLLOWUP' } },
    ];
    const card = renderDialogueCard({ turns }, { maxTurns: 3 });
    expect(card).toContain('- turn 3: standalone 2 -> sql: SELECT 2 [refused UNRESOLVED_FOLLOWUP]');
    expect(card).toContain('- turn 2: standalone 1 -> semantic metrics=[orders]');
    expect(card).not.toContain('SELECT 0');
    expect(renderDialogueCard({ turns }, { maxTurns: 3, includeStatement: false })).not.toContain('SELECT 2');
  });

  it('keeps the newest turns under both bounds, states omitted counts and returns empty when the newest turn alone is too long', () => {
    const turns = [
      semanticTurn(0, { metrics: ['revenue'] }),
      semanticTurn(1, { metrics: ['orders'] }),
      semanticTurn(2, { metrics: ['tax'] }),
    ];
    const bounded = renderDialogueCard({ turns }, { maxTurns: 2 });
    expect(bounded).toContain('(1 earlier turn omitted)');
    expect(bounded).toContain('turn 3');
    expect(bounded).not.toContain('turn 1:');
    expect(renderDialogueCard({ turns: [turns[0] as ConversationTurn] }, { maxTurns: 1 })).not.toContain('omitted');
    const short = renderDialogueCard({ turns }, { maxTurns: 3, maxChars: 150 });
    expect(short).toContain('earlier turn');
    expect(short.length).toBeLessThanOrEqual(150);
    expect(renderDialogueCard({ turns }, { maxTurns: 3, maxChars: 10 })).toBe('');
    expect(renderDialogueCard({ turns: [semanticTurn(0, { metrics: ['revenue'] }, { outcome: { status: 'ok', columns: [], rows: 0 } })] })).toContain('shape unknown');
    expect(errorOf(() => renderDialogueCard({ turns }, { maxTurns: 0 })).details).toMatchObject({ code: 'BAD_TURN_BOUND' });
    expect(errorOf(() => renderDialogueCard({ turns }, { maxChars: 0 })).details).toMatchObject({ code: 'BAD_CARD_BUDGET' });
  });
});

describe('prompt dialogue block', () => {
  const schema = [{ table: 'orders', columns: [{ name: 'amount', type: 'number' }] }];

  it('adds a heading only for a non-empty card and leaves the single-turn prompt byte-identical', () => {
    const plain = buildSqlPrompt('revenue by region', schema, {});
    expect(buildSqlPrompt('revenue by region', schema, { dialogue: '' })).toBe(plain);
    expect(buildSqlPrompt('revenue by region', schema, { dialogue: '   ' })).toBe(plain);
    expect(buildSqlPrompt('revenue by region', schema)).toBe(buildSqlPrompt('revenue by region', schema, { dialogue: '' }));
    const withCard = buildSqlPrompt('revenue by region', schema, { dialogue: '- turn 1: x -> sql' });
    expect(withCard).toContain('Resolved dialogue:\n- turn 1: x -> sql');
    expect(withCard.indexOf('Resolved dialogue:')).toBeLessThan(withCard.indexOf('Question: revenue by region'));
    expect(buildAskMessages({ question: 'q', schema, dialogue: '' }).messages[0].content).not.toContain('Resolved dialogue:');
    expect(buildAskMessages({ question: 'q', schema, dialogue: 'card' }).messages[0].content).toContain('Resolved dialogue:');
    expect(buildAskMessages({ question: 'q', schema, prompt: { dialogue: 'prompt-card' } }).messages[0].content).toContain('prompt-card');
    expect(buildAskMessages({ question: 'q', schema, prompt: { dialogue: 'prompt-card' }, dialogue: 'call-card' }).messages[0].content).toContain('call-card');
  });

  it('refuses a template that has no dialogue slot', () => {
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', dialogue: 'card' })).toThrowError(/dialogue/);
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', dialogue: '' })).not.toThrow();
  });
});

describe('createConversation', () => {
  const schema = model.tables.map((table) => ({ table: table.name, columns: table.columns }));

  it('answers a first standalone turn through the pipeline and records it, then clears', async () => {
    const pipeline = okPipeline();
    const conversation = createConversation({ pipeline });
    const result = await conversation.ask({ sessionId: 's1', question: 'total revenue', schema });
    expect(result.resolvedBy).toBe('standalone');
    expect(result.standaloneQuestion).toBe('total revenue');
    expect(result.sql).toBe('SELECT 1 AS v');
    expect(pipeline.calls[0]).toMatchObject({ question: 'total revenue', schema });
    expect('dialogue' in (pipeline.calls[0] as object)).toBe(false);
    expect((await conversation.history('s1')).map((turn) => turn.index)).toEqual([0]);
    await conversation.clear('s1');
    expect(await conversation.history('s1')).toEqual([]);
  });

  it('starts with an explicit semantic query with zero model calls and compiles it', async () => {
    const pipeline = okPipeline();
    const conversation = createConversation({ pipeline, model });
    const query: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };
    const result = await conversation.ask({ sessionId: 's', question: 'revenue by region', schema, query });
    expect(result.resolvedBy).toBe('standalone');
    expect(result.attempts).toBe(0);
    expect(result.sql).toBe(compileQuery(query, model).sql);
    expect(result.turn.request).toEqual({ language: 'semantic', query, modelDigest: expect.any(String) });
    expect(result.turn.outcome).toEqual({ status: 'ok', columns: ['region', 'revenue'], rows: 0 });
    expect(pipeline.calls).toHaveLength(0);
  });

  it('answers a classified follow-up edit with no pipeline call and falls back to a resolver rewrite with the card', async () => {
    const pipeline = okPipeline();
    const resolver = {
      calls: 0,
      async resolve(input: { dialogue?: string; question: string }) {
        this.calls += 1;
        if (input.question === 'same as before') return { standalone: 'rewritten question' };
        return undefined;
      },
    };
    const conversation = createConversation({ pipeline, model, resolver });
    const base: MetricQuery = { metrics: ['revenue'], dimensions: ['region'] };
    await conversation.ask({ sessionId: 's', question: 'revenue by region', schema, query: base });
    const edited = await conversation.ask({ sessionId: 's', question: 'by channel', schema });
    expect(edited.resolvedBy).toBe('edit');
    expect(edited.standaloneQuestion).toBe('metrics=[revenue] dimensions=[region, channel]');
    expect(edited.turn.request).toEqual({
      language: 'semantic',
      query: { metrics: ['revenue'], dimensions: ['region', 'channel'] },
      modelDigest: expect.any(String),
    });
    expect(pipeline.calls).toHaveLength(0);
    const rewritten = await conversation.ask({ sessionId: 's', question: 'same as before', schema });
    expect(rewritten.resolvedBy).toBe('rewrite');
    expect(rewritten.standaloneQuestion).toBe('rewritten question');
    expect(pipeline.calls[0]).toMatchObject({ question: 'rewritten question' });
    expect((pipeline.calls[0] as { dialogue?: string }).dialogue).toContain('- turn 1:');
    expect(resolver.calls).toBe(1);
  });

  it('uses the heuristic resolver for a repeated question and treats an independent question as standalone', async () => {
    const pipeline = okPipeline();
    const conversation = createConversation({ pipeline });
    await conversation.ask({ sessionId: 's', question: 'total revenue', schema });
    const same = await conversation.ask({ sessionId: 's', question: 'same question', schema });
    expect(same.resolvedBy).toBe('rewrite');
    expect(same.standaloneQuestion).toBe('total revenue');
    expect((pipeline.calls[1] as { dialogue?: string }).dialogue).toContain('total revenue');
    const fresh = await conversation.ask({ sessionId: 's', question: 'how many customers?', schema });
    expect(fresh.resolvedBy).toBe('standalone');
    expect('dialogue' in (pipeline.calls[2] as object)).toBe(false);
  });

  it('refuses scope changes, ambiguous follow-ups, unresolved follow-ups and start-over without a question', async () => {
    const conversation = createConversation({ pipeline: okPipeline(), model });
    const base: MetricQuery = { metrics: ['revenue'], dimensions: ['region', 'channel'] };
    await conversation.ask({ sessionId: 's', question: 'base', schema, query: base });
    const changed = await asyncErrorOf(() => conversation.ask({ sessionId: 's', question: 'next', schema: schema.slice(1) }));
    expect(changed.details).toMatchObject({ code: 'SESSION_SCOPE_CHANGED' });
    const ambiguous = await asyncErrorOf(() => conversation.ask({ sessionId: 's', question: 'what about north', schema }));
    expect(ambiguous.details).toMatchObject({ code: 'AMBIGUOUS_FOLLOWUP', candidates: ['orders.channel', 'orders.region'] });
    const startOver = await asyncErrorOf(() => conversation.ask({ sessionId: 's', question: 'clear', schema }));
    expect(startOver.details).toMatchObject({ code: 'UNRESOLVED_FOLLOWUP' });
    const unresolved = await asyncErrorOf(() => conversation.ask({ sessionId: 's', question: 'and why?', schema }));
    expect(unresolved.details).toMatchObject({ code: 'UNRESOLVED_FOLLOWUP' });
  });

  it('applies a resolver edit, refuses edits without a semantic focus, and handles start-over with a question', async () => {
    const pipeline = okPipeline();
    const resolver = createHeuristicFollowUpResolver();
    const semantic = createConversation({
      pipeline,
      model,
      resolver: {
        async resolve() {
          return { standalone: '', edit: { kind: 'setMetric', metric: 'orders' } };
        },
      },
    });
    const schemaWith = schema;
    await semantic.ask({ sessionId: 's', question: 'base', schema: schemaWith, query: { metrics: ['revenue'], dimensions: ['region'] } });
    const edited = await semantic.ask({ sessionId: 's', question: 'change metric', schema: schemaWith });
    expect(edited.resolvedBy).toBe('edit');
    expect(edited.turn.request).toMatchObject({ language: 'semantic', query: { metrics: ['orders'], dimensions: ['region'] } });
    expect(edited.standaloneQuestion).toBe('metrics=[orders] dimensions=[region]');

    const sqlConversation = createConversation({
      pipeline,
      resolver: { async resolve() { return { standalone: '', edit: { kind: 'limit', limit: 1 } }; } },
    });
    await sqlConversation.ask({ sessionId: 's', question: 'first', schema: schemaWith });
    const refused = await asyncErrorOf(() => sqlConversation.ask({ sessionId: 's', question: 'change', schema: schemaWith }));
    expect(refused.details).toMatchObject({ code: 'EDIT_NOT_APPLICABLE' });

    const noModel = createConversation({
      pipeline,
      resolver: { async resolve() { return { standalone: '', edit: { kind: 'limit', limit: 1 } }; } },
    });
    await noModel.ask({ sessionId: 's', question: 'first', schema: schemaWith });
    const noModelRefused = await asyncErrorOf(() => noModel.ask({ sessionId: 's', question: 'change', schema: schemaWith }));
    expect(noModelRefused.details).toMatchObject({ code: 'EDIT_NOT_APPLICABLE' });
    expect(pipeline.calls).toHaveLength(2);

    const start = createConversation({ pipeline, model });
    await start.ask({ sessionId: 's', question: 'base', schema: schemaWith, query: { metrics: ['revenue'] } });
    const restarted = await start.ask({ sessionId: 's', question: 'start over: revenue by channel', schema: schemaWith });
    expect(restarted.resolvedBy).toBe('standalone');
    expect(restarted.standaloneQuestion).toBe('revenue by channel');
    expect(resolver).toBeDefined();
  });

  it('requires a model for an explicit semantic turn', async () => {
    const conversation = createConversation({ pipeline: okPipeline() });
    const refused = await asyncErrorOf(() =>
      conversation.ask({ sessionId: 's', question: 'revenue', schema, query: { metrics: ['revenue'] } }),
    );
    expect(refused.details).toMatchObject({ code: 'EDIT_NOT_APPLICABLE' });
    expect(await conversation.history('s')).toEqual([]);
  });

  it('omits an over-budget card from the resolver input and still rewrites', async () => {
    const pipeline = okPipeline();
    let seen: { readonly dialogue?: string } = {};
    const conversation = createConversation({
      pipeline,
      model,
      maxChars: 12,
      resolver: { async resolve(input) { seen = input; return { standalone: 'fresh question' }; } },
    });
    await conversation.ask({ sessionId: 's', question: 'base', schema, query: { metrics: ['revenue'], dimensions: ['region'] } });
    const result = await conversation.ask({ sessionId: 's', question: 'unclear', schema });
    expect(result.resolvedBy).toBe('rewrite');
    expect(result.standaloneQuestion).toBe('fresh question');
    expect(seen.dialogue).toBeUndefined();
    expect((pipeline.calls[0] as { dialogue?: string }).dialogue).toBeUndefined();
  });

  it('keeps a resolver edit standalone when the resolver supplies one', async () => {
    const pipeline = okPipeline();
    const conversation = createConversation({
      pipeline,
      model,
      resolver: { async resolve() { return { standalone: 'orders by region', edit: { kind: 'setMetric', metric: 'orders' } }; } },
    });
    await conversation.ask({ sessionId: 's', question: 'base', schema, query: { metrics: ['revenue'], dimensions: ['region'] } });
    const result = await conversation.ask({ sessionId: 's', question: 'switch to orders', schema });
    expect(result.resolvedBy).toBe('edit');
    expect(result.standaloneQuestion).toBe('orders by region');
    expect(result.turn.request).toMatchObject({ language: 'semantic', query: { metrics: ['orders'], dimensions: ['region'] } });
  });

  it('refuses bad card bounds at construction and requires a model for a semantic edit', async () => {
    expect(() => createConversation({ pipeline: okPipeline(), depth: 0 })).toThrowError(/positive integer/);
    expect(() => createConversation({ pipeline: okPipeline(), maxChars: 0 })).toThrowError(/positive integer/);
    const conversation = createConversation({
      pipeline: okPipeline(),
      resolver: { async resolve() { return { standalone: 'next question' }; } },
    });
    const schemaWith = schema;
    await conversation.ask({ sessionId: 's', question: 'first', schema: schemaWith });
    const next = await conversation.ask({ sessionId: 's', question: 'again', schema: schemaWith });
    expect(next.resolvedBy).toBe('rewrite');
    expect(await conversation.history('s')).toHaveLength(2);
  });

  it('passes a bounded card to the resolver and encodes the turn identity', async () => {
    const pipeline = okPipeline();
    let seen: { readonly dialogue?: string; readonly schema?: unknown } = {};
    const conversation = createConversation({
      pipeline,
      model,
      depth: 1,
      maxChars: 400,
      resolver: { async resolve(input) { seen = input; return { standalone: 'rewritten' }; } },
    });
    await conversation.ask({ sessionId: 's', question: 'base', schema, query: { metrics: ['revenue'] } });
    await conversation.ask({ sessionId: 's', question: 'unclear follow up', schema });
    expect(seen.dialogue).toContain('turn 1');
    expect(seen.schema).toEqual(schema);
    const history = await conversation.history('s');
    expect(history.map((turn) => turn.index)).toEqual([0, 1]);
    expect(history[1]).toMatchObject({ standalone: 'rewritten', schemaDigest: schemaDigest(schema) });
  });
});

describe('DialogueContextPort', () => {
  const schema = model.tables.map((table) => ({ table: table.name, columns: table.columns }));

  it('defaults to the bounded card over the last turns', () => {
    const state = {
      turns: [
        {
          index: 0,
          question: 'total revenue',
          standalone: 'total revenue',
          request: { language: 'sql' as const, sql: 'SELECT 1' },
          outcome: { status: 'ok' as const, columns: ['v'], rows: 1 },
          schemaDigest: 'sha256-x',
        },
      ],
    };
    const port = createDialogueContextPort();
    expect(port.render({ state, depth: 1, maxChars: 200 })).toBe(renderDialogueCard(state, { maxTurns: 1, maxChars: 200 }));
    expect(createDialogueContextPort().render({ state })).toBe(renderDialogueCard(state, {}));
    expect(createDialogueContextPort().render({ state: { turns: [] } })).toBe('');
  });

  it('lets a host port choose the card that enters the prompt and receives the bounds', async () => {
    const seen: DialogueContextRequest[] = [];
    const pipeline = okPipeline();
    const conversation = createConversation({
      pipeline,
      depth: 2,
      maxChars: 300,
      dialogueContext: {
        render(request) {
          seen.push(request);
          return 'remembered: only paid orders';
        },
      },
    });
    await conversation.ask({ sessionId: 's', question: 'total revenue', schema });
    const same = await conversation.ask({ sessionId: 's', question: 'same question', schema });
    expect(same.resolvedBy).toBe('rewrite');
    expect((pipeline.calls[1] as { dialogue?: string }).dialogue).toBe('remembered: only paid orders');
    expect(seen[seen.length - 1]?.depth).toBe(2);
    expect(seen[seen.length - 1]?.maxChars).toBe(300);
    expect(seen[seen.length - 1]?.state.turns).toHaveLength(1);
  });

  it('treats a throwing or non-string port as an empty card', async () => {
    const throwing = createConversation({
      pipeline: okPipeline(),
      dialogueContext: {
        render() {
          throw new Error('memory is down');
        },
      },
    });
    await throwing.ask({ sessionId: 's', question: 'total revenue', schema });
    const thrownRewrite = await throwing.ask({ sessionId: 's', question: 'same question', schema });
    expect(thrownRewrite.resolvedBy).toBe('rewrite');
    expect(thrownRewrite.standaloneQuestion).toBe('total revenue');

    const pipeline = okPipeline();
    const wrong = createConversation({
      pipeline,
      dialogueContext: { render: () => 42 as unknown as string },
    });
    await wrong.ask({ sessionId: 's', question: 'total revenue', schema });
    await wrong.ask({ sessionId: 's', question: 'same question', schema });
    expect('dialogue' in (pipeline.calls[1] as object)).toBe(false);
  });
});

describe('looksLikeFollowUp and heuristic resolver', () => {
  it('recognises dependent utterances in English and Chinese and rejects independent ones', () => {
    for (const text of ['and by region?', 'what about north', 'only completed', 'per month', '那北区呢', '按渠道', '同样的问题', '']) {
      expect(looksLikeFollowUp(text), text).toBe(text !== '' && !text.includes('同样') ? true : text === '同样的问题');
    }
    expect(looksLikeFollowUp('how many orders are there?')).toBe(false);
    expect(looksLikeFollowUp('revenue by region')).toBe(false);
  });

  it('resolves only repeated questions and returns undefined without a focus', async () => {
    const resolver = createHeuristicFollowUpResolver();
    expect(await resolver.resolve({ question: 'same' })).toBeUndefined();
    const focus: DialogueFocus = { language: 'sql', standalone: 'total revenue', statement: 'select 1' };
    expect(await resolver.resolve({ question: 'same', focus })).toEqual({ standalone: 'total revenue' });
    expect(await resolver.resolve({ question: 'same question', focus })).toEqual({ standalone: 'total revenue' });
    expect(await resolver.resolve({ question: 'again', focus })).toEqual({ standalone: 'total revenue' });
    expect(await resolver.resolve({ question: '同样的问题', focus })).toEqual({ standalone: 'total revenue' });
    expect(await resolver.resolve({ question: 'same', focus: { language: 'sql', standalone: '  ' } })).toBeUndefined();
    expect(await resolver.resolve({ question: 'why?', focus })).toBeUndefined();
  });
});

describe('LLM follow-up resolver and JSON validation', () => {
  const baseFocus: DialogueFocus = {
    language: 'semantic',
    standalone: 'revenue by region',
    query: { metrics: ['revenue'], dimensions: ['region'] },
  };

  it('builds a prompt carrying the card or focus, vocabulary and schema tables', () => {
    const withCard = buildFollowUpPrompt({ question: 'f', focus: baseFocus, dialogue: '- turn 1: x', model, schema: [{ table: 'orders', columns: [] }] }, model);
    expect(withCard).toContain('Resolved dialogue:\n- turn 1: x');
    expect(withCard).toContain('Metrics:');
    expect(withCard).toContain('Tables: orders');
    expect(withCard).toContain('Last semantic query:');
    const noCard = buildFollowUpPrompt({ question: 'f', focus: { language: 'sql', standalone: 'total revenue' } });
    expect(noCard).toContain('Last resolved question: total revenue');
    expect(noCard).not.toContain('Metrics:');
    const nameless = buildFollowUpPrompt({ question: 'f', focus: { language: 'semantic', query: { metrics: ['revenue'] } } });
    expect(nameless).toContain('Last resolved question: \n');
  });

  it('calls the provider once with purpose resolve and parses an edit or standalone reply', async () => {
    const { provider, calls } = scriptedProvider(JSON.stringify({ standalone: 'revenue by region', edit: { kind: 'setMetric', metric: 'orders' } }));
    const resolver = createLlmFollowUpResolver({ provider, model });
    const resolution = await resolver.resolve({ question: 'change metric', focus: baseFocus, dialogue: 'card', model });
    expect(resolution).toEqual({ standalone: 'revenue by region', edit: { kind: 'setMetric', metric: 'orders' } });
    expect(calls).toHaveLength(1);
    expect((calls[0] as { purpose?: string }).purpose).toBe('resolve');
    expect((calls[0] as { messages: { content: string }[] }).messages[0]?.content).toContain('Resolved dialogue:');
  });

  it('parses fenced JSON, an edit-only answer and a standalone-only answer', () => {
    const fenced = parseFollowUpResolution('```json\n{"standalone":"next"}\n```', { question: 'q', focus: baseFocus }, model);
    expect(fenced).toEqual({ standalone: 'next' });
    const editOnly = parseFollowUpResolution(JSON.stringify({ edit: { kind: 'limit', limit: 2 } }), { question: 'q', focus: baseFocus }, model);
    expect(editOnly).toEqual({ standalone: 'revenue by region', edit: { kind: 'limit', limit: 2 } });
    const noEdit = parseFollowUpResolution('{"standalone":"next","edit":null}', { question: 'q', focus: baseFocus }, model);
    expect(noEdit).toEqual({ standalone: 'next' });
    const bare = parseFollowUpResolution(
      '{"edit":{"kind":"limit","limit":2}}',
      { question: 'q', focus: { language: 'semantic', query: { metrics: ['revenue'] } } },
    );
    expect(bare).toEqual({ standalone: '', edit: { kind: 'limit', limit: 2 } });
    const noFocus = parseFollowUpResolution('{"edit":{"kind":"limit","limit":2}}', { question: 'q' });
    expect(noFocus).toEqual({ standalone: '', edit: { kind: 'limit', limit: 2 } });
  });

  it('drops an edit that does not apply when a standalone remains, and refuses when nothing remains', () => {
    const dropped = parseFollowUpResolution(JSON.stringify({ standalone: 'next', edit: { kind: 'setMetric', metric: 'nope' } }), { question: 'q', focus: baseFocus }, model);
    expect(dropped).toEqual({ standalone: 'next' });
    expect(errorOf(() => parseFollowUpResolution(JSON.stringify({ edit: { kind: 'setMetric', metric: 'nope' } }), { question: 'q', focus: baseFocus }, model)).code).toBe('NL2C_E_LLM_INVALID_RESPONSE');
  });

  it('rejects malformed JSON, missing fields and bad shapes with NL2C_E_LLM_INVALID_RESPONSE', () => {
    for (const reply of ['not json', '[]', '{oops}', '{"standalone":""}', '{"standalone":1}', '{}', '{"edit":[]}', '{"edit":{"kind":"nope"}}']) {
      const error = errorOf(() => parseFollowUpResolution(reply, { question: 'q', focus: baseFocus }, model));
      expect(error.code, reply).toBe('NL2C_E_LLM_INVALID_RESPONSE');
    }
    const resolver = createLlmFollowUpResolver({ provider: scriptedProvider('nope').provider });
    return expect(resolver.resolve({ question: 'q', focus: baseFocus })).rejects.toMatchObject({ code: 'NL2C_E_LLM_INVALID_RESPONSE' });
  });

  it('validates every edit kind and refuses malformed fields', () => {
    const good: unknown[] = [
      { kind: 'setMetric', metric: 'revenue' },
      { kind: 'addMetric', metric: 'orders' },
      { kind: 'removeMetric', metric: 'orders' },
      { kind: 'groupBy', dimensions: ['region', 'channel'] },
      { kind: 'addDimension', dimension: 'region' },
      { kind: 'removeDimension', dimension: 'region' },
      { kind: 'filter', predicate: { column: 'orders.region', op: '=', value: 'north' }, replace: true },
      { kind: 'filter', predicate: { column: 'orders.region', op: '=' } },
      { kind: 'filter', predicate: { kind: 'aggregate', aggregation: 'sum', column: 'order_items.quantity', against: 'orders.amount', op: '>', value: 1 }, replace: false },
      { kind: 'removeFilter', column: 'region' },
      { kind: 'timeGrain', dimension: 'month', grain: 'quarter' },
      { kind: 'orderBy', field: 'revenue', direction: 'desc' },
      { kind: 'orderBy', field: 'revenue' },
      { kind: 'limit', limit: 3 },
    ];
    for (const edit of good) expect(parseMetricQueryEdit(edit)).toEqual(edit);
    const bad: unknown[] = [
      null,
      { kind: 'setMetric' },
      { kind: 'setMetric', metric: '' },
      { kind: 'groupBy', dimensions: [1] },
      { kind: 'groupBy', dimensions: 'region' },
      { kind: 'addDimension' },
      { kind: 'filter' },
      { kind: 'filter', predicate: { column: '', op: '=' } },
      { kind: 'filter', predicate: { column: 'a', op: 'like' } },
      { kind: 'filter', predicate: { kind: 'aggregate', column: 'a', op: '=', value: 1 } },
      { kind: 'filter', predicate: { kind: 'aggregate', aggregation: 'sum', column: 'a', against: 'b', op: 'like', value: 1 } },
      { kind: 'filter', predicate: { kind: 'aggregate', aggregation: 'sum', column: 'a', against: 'b', op: 'in', value: 1 } },
      { kind: 'removeFilter' },
      { kind: 'timeGrain', dimension: 'month', grain: 'decade' },
      { kind: 'orderBy', field: 'revenue', direction: 'sideways' },
      { kind: 'limit', limit: -1 },
      { kind: 'limit', limit: 1.5 },
    ];
    for (const edit of bad) {
      expect(errorOf(() => parseMetricQueryEdit(edit)).code, JSON.stringify(edit)).toBe('NL2C_E_LLM_INVALID_RESPONSE');
    }
  });
});

describe('graph follow-up dialogue', () => {
  const ONTO: OntologySchema = { name: 'sparql-test', classes: [], predicates: [{ name: 'http://ex/country', numeric: false }] };

  it('carries a bounded dialogue block into the graph prompt only when non-empty', async () => {
    const seen: string[] = [];
    const provider: LlmProvider = {
      id: 'scripted',
      model: 'test',
      async complete(request) {
        seen.push(request.messages.map((message) => message.content).join('\n'));
        return { text: '{"query":"SELECT ?country WHERE { ?s <http://ex/country> ?country }","kind":"TABLE"}', model: 'test' };
      },
    };
    const generator = createGraphLlmGenerator({ provider, prune: false });
    await generator.plan('sparql', 'q one', ONTO, undefined, undefined);
    await generator.plan('sparql', 'q two', ONTO, undefined, '   ');
    await generator.plan('sparql', 'q three', ONTO, undefined, '- turn 1: x');
    expect(seen[0]).not.toContain('Resolved dialogue:');
    expect(seen[1]).not.toContain('Resolved dialogue:');
    expect(seen[2]).toContain('Resolved dialogue:\n- turn 1: x');
  });
});


describe('zero-call conversation benchmark', () => {
  it('matches every rule script exactly by query and rows, and refuses every adversarial script by name', async () => {
    const report = await runSemanticConversation();
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.ruleTurns).toBe(RULE_SCRIPTS.reduce((count, script) => count + script.turns.length, 0));
    expect(report.ruleExact).toBe(report.ruleTurns);
    expect(report.ruleRows).toBe(report.ruleTurns);
    expect(report.refusalTurns).toBe(ADVERSARIAL_SCRIPTS.reduce((count, script) => count + script.turns.length, 0));
    expect(report.refusalMatched).toBe(report.refusalTurns);
  }, 120_000);
});
