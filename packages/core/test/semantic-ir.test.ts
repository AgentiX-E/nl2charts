import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { lowerPlan, optimizePlan, renderSqlPlan } from '../src/semantic/index.js';
import type { PlanNode, WindowSpec } from '../src/semantic/index.js';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isNl2ChartsError(error) ? String(error.details.code) : 'NOT_CONTRACT';
  }
};

const readNode = (id: string, table: string, outputs: readonly string[]): PlanNode => ({
  kind: 'read',
  id,
  table,
  predicates: [],
  outputs,
});

const windowOver = (spec: WindowSpec): PlanNode => ({
  kind: 'window',
  id: 'w1',
  input: readNode('r1', 'orders', ['region', 'revenue']),
  alias: 'ranked',
  spec,
  outputs: ['region', 'revenue', 'ranked'],
});

const sqlOf = (node: PlanNode, columns: readonly string[] = node.outputs): string =>
  renderSqlPlan(lowerPlan(node, columns));

describe('general window specification', () => {
  it('renders a partitioned ranking window', () => {
    const sql = sqlOf(
      windowOver({
        fn: 'rank',
        partitionBy: ['region'],
        orderBy: [{ column: 'revenue', direction: 'desc' }],
      }),
    );
    expect(sql).toContain('rank() over (partition by "region" order by "revenue" desc) AS "ranked"');
  });

  it('renders row_number without partitioning and with an ascending order', () => {
    const sql = sqlOf(windowOver({ fn: 'row_number', orderBy: [{ column: 'revenue', direction: 'asc' }] }));
    expect(sql).toContain('row_number() over (order by "revenue" asc) AS "ranked"');
  });

  it('renders dense_rank and first_value with a column argument', () => {
    const dense = sqlOf(windowOver({ fn: 'dense_rank', orderBy: [{ column: 'revenue', direction: 'desc' }] }));
    expect(dense).toContain('dense_rank() over (order by "revenue" desc) AS "ranked"');
    const first = sqlOf(windowOver({ fn: 'first_value', column: 'revenue', orderBy: [{ column: 'region' }] }));
    expect(first).toContain('first_value("revenue") over (order by "region") AS "ranked"');
  });

  it('renders lag and lead with an offset', () => {
    const lag = sqlOf(
      windowOver({ fn: 'lag', column: 'revenue', offset: 2, partitionBy: ['region'], orderBy: [{ column: 'revenue' }] }),
    );
    expect(lag).toContain('lag("revenue", 2) over (partition by "region" order by "revenue") AS "ranked"');
    const lead = sqlOf(windowOver({ fn: 'lead', column: 'revenue', offset: 1, orderBy: [{ column: 'region' }] }));
    expect(lead).toContain('lead("revenue", 1) over (order by "region") AS "ranked"');
  });

  it('renders bounded row and range frames on both sides', () => {
    const trailing = sqlOf(
      windowOver({
        fn: 'sum',
        column: 'revenue',
        orderBy: [{ column: 'region' }],
        frame: { mode: 'rows', start: { preceding: 2 }, end: 'current row' },
      }),
    );
    expect(trailing).toContain('sum("revenue") over (order by "region" rows between 2 preceding and current row) AS "ranked"');
    const following = sqlOf(
      windowOver({
        fn: 'sum',
        column: 'revenue',
        frame: { mode: 'range', start: 'current row', end: { following: 3 } },
      }),
    );
    expect(following).toContain('sum("revenue") over (range between current row and 3 following) AS "ranked"');
  });

  it('renders an empty over clause when no window parts are given', () => {
    expect(sqlOf(windowOver({ fn: 'sum', column: 'revenue' }))).toContain('sum("revenue") over () AS "ranked"');
  });

  it('rejects malformed window specifications', () => {
    expect(codeOf(() => sqlOf(windowOver({ fn: 'sum', column: 'revenue', offset: 1 })))).toBe('BAD_WINDOW_SPEC');
    expect(codeOf(() => sqlOf(windowOver({ fn: 'lag', column: 'revenue' })))).toBe('BAD_WINDOW_SPEC');
    expect(codeOf(() => sqlOf(windowOver({ fn: 'lag', column: 'revenue', offset: 0 })))).toBe('BAD_WINDOW_SPEC');
    expect(codeOf(() => sqlOf(windowOver({ fn: 'lag', column: 'revenue', offset: 1.5 })))).toBe('BAD_WINDOW_SPEC');
    expect(codeOf(() => sqlOf(windowOver({ fn: 'sum' })))).toBe('BAD_WINDOW_SPEC');
    expect(codeOf(() => sqlOf(windowOver({ fn: 'rank', column: 'revenue' })))).toBe('BAD_WINDOW_SPEC');
    expect(
      codeOf(() =>
        sqlOf(
          windowOver({
            fn: 'sum',
            column: 'revenue',
            frame: { mode: 'rows', start: { preceding: -1 }, end: 'current row' },
          }),
        ),
      ),
    ).toBe('BAD_WINDOW_SPEC');
    expect(
      codeOf(() =>
        sqlOf(
          windowOver({
            fn: 'sum',
            column: 'revenue',
            frame: { mode: 'rows', start: 'current row', end: { following: 1.5 } },
          }),
        ),
      ),
    ).toBe('BAD_WINDOW_SPEC');
    expect(
      codeOf(() =>
        sqlOf(
          windowOver({
            fn: 'sum',
            column: 'revenue',
            frame: { mode: 'rows', start: 'bogus bound' as never, end: 'current row' },
          }),
        ),
      ),
    ).toBe('BAD_WINDOW_SPEC');
    expect(codeOf(() => sqlOf(windowOver({ fn: 'percentile' as never, column: 'revenue' })))).toBe('BAD_WINDOW_SPEC');
  });
});

describe('set operations in the plan', () => {
  const left = readNode('a', 'orders', ['region', 'revenue']);
  const right = readNode('b', 'returns', ['region', 'revenue']);

  for (const op of ['union', 'intersect', 'except'] as const) {
    it(`renders ${op} and ${op} all`, () => {
      const plain = sqlOf({ kind: 'setOp', id: 's1', op, all: false, left, right, outputs: ['region', 'revenue'] });
      expect(plain).toContain(`SELECT * FROM "a" ${op.toUpperCase()} SELECT * FROM "b"`);
      const all = sqlOf({ kind: 'setOp', id: 's2', op, all: true, left, right, outputs: ['region', 'revenue'] });
      expect(all).toContain(`SELECT * FROM "a" ${op.toUpperCase()} ALL SELECT * FROM "b"`);
    });
  }

  it('rejects sides with a different number of columns', () => {
    const narrow = readNode('b', 'returns', ['region']);
    expect(
      codeOf(() => sqlOf({ kind: 'setOp', id: 's3', op: 'union', all: false, left, right: narrow, outputs: ['region', 'revenue'] })),
    ).toBe('SET_OP_ARITY');
  });

  it('optimizes both sides and keeps the operation', () => {
    const same = readNode('x', 'orders', ['region', 'revenue']);
    const node: PlanNode = { kind: 'setOp', id: 's4', op: 'union', all: false, left: same, right: readNode('y', 'orders', ['region', 'revenue']), outputs: ['region', 'revenue'] };
    const optimized = optimizePlan(node);
    expect(optimized.kind).toBe('setOp');
    if (optimized.kind !== 'setOp') return;
    expect(optimized.left).toBe(optimized.right);
    expect(optimized.id).toBe('s4');
  });
});
