/**
 * The macro layer compiles every metric kind through the stage interpreter.
 * These goldens were recorded before the refactor, so byte equality here means
 * the pipeline rewrite changed the planner's structure and not its SQL.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileQuery } from '@agentix-e/nl2charts-core/semantic';
import type { MetricQuery, SemanticModel } from '@agentix-e/nl2charts-core/semantic';
import { QUESTIONS, benchModel } from '../eval/semantic-bench.js';
import { salesModel } from '../eval/fixtures/semantic-model.js';

const goldens = JSON.parse(readFileSync(new URL('./fixtures/semantic-stage-goldens.json', import.meta.url), 'utf8')) as Record<string, string>;

const ticketModel: SemanticModel = {
  name: 'tickets',
  tables: [
    {
      name: 'tickets',
      columns: [
        { name: 'ticket_id', type: 'number' },
        { name: 'opened_at', type: 'date' },
        { name: 'closed_at', type: 'date' },
        { name: 'priority', type: 'string' },
        { name: 'assignee', type: 'string' },
      ],
    },
  ],
  relationships: [],
  dimensions: [
    { name: 'priority', table: 'tickets', column: 'priority', kind: 'categorical' },
    { name: 'opened_month', table: 'tickets', column: 'opened_at', kind: 'time', grain: 'month' },
  ],
  metrics: [
    {
      kind: 'expression',
      name: 'resolve_days',
      table: 'tickets',
      aggregation: 'avg',
      expression: { kind: 'date_diff', unit: 'day', from: 'opened_at', to: 'closed_at' },
      grain: ['ticket_id'],
      additivity: 'additive',
    },
    { kind: 'simple', name: 'ticket_count', table: 'tickets', aggregation: 'count', column: 'ticket_id', grain: ['ticket_id'], additivity: 'additive' },
    { kind: 'share', name: 'ticket_share', input: 'ticket_count' },
  ],
};

describe('stage-macro SQL goldens', () => {
  it('emits byte-identical SQL for all 45 benchmark questions', () => {
    for (const question of QUESTIONS) {
      const key = `bench/${question.id}`;
      expect(compileQuery(question.metricQuery, benchModel).sql, key).toBe(goldens[key]);
    }
  });

  it('emits byte-identical SQL for expression, share and conversion metrics', () => {
    const cases: [string, SemanticModel, MetricQuery][] = [
      ['sales/paid', salesModel, { metrics: ['paid_rate'], dimensions: ['channel'] }],
      ['tickets/resolve', ticketModel, { metrics: ['resolve_days'], dimensions: ['priority'] }],
      ['tickets/share', ticketModel, { metrics: ['ticket_share'], dimensions: ['priority'] }],
      ['tickets/share_total', ticketModel, { metrics: ['ticket_share'] }],
    ];
    for (const [key, model, query] of cases) {
      expect(compileQuery(query, model).sql, key).toBe(goldens[key]);
    }
  });
});
