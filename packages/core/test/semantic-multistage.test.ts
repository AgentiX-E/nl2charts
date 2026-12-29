/**
 * Multi-stage expressions on the stage layer: derived dimensions, query-time
 * inner metric filters and grain, calendar time shifts and ranking metrics.
 */
import { describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import {
  compileQuery,
  componentsOf,
  dimensionColumns,
  dimensionExpression,
  dimensionExprRefs,
  dimensionOf,
  parseDimensionExpr,
  renderDimensionExpr,
  renderExpr,
  renderSemanticGuide,
  runPipeline,
  createStageRuntime,
} from '../src/semantic/index.js';
import type { SemanticModel, TimeShiftUnit } from '../src/semantic/index.js';
import { salesModel } from '../../../eval/fixtures/semantic-model.js';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isNl2ChartsError(error) ? String(error.details.code) : 'NOT_CONTRACT';
  }
};

const multistageModel: SemanticModel = {
  ...salesModel,
  dimensions: [
    ...salesModel.dimensions,
    {
      name: 'amount_band',
      table: 'orders',
      kind: 'categorical',
      expr: "case when amount >= 25 then 'high' when amount >= 15 then 'medium' else 'low' end",
    },
    { name: 'region_channel', table: 'orders', kind: 'categorical', expr: "region || '-' || channel" },
    { name: 'segment_band', table: 'customers', kind: 'categorical', expr: "case when segment = 'smb' then 'small' else 'large' end" },
    { name: 'net_amount', table: 'orders', kind: 'categorical', expr: 'amount - tax' },
  ],
  metrics: [
    ...salesModel.metrics,
    { kind: 'time_shift', name: 'revenue_prev_month', input: 'revenue', dimension: 'month', amount: 1, unit: 'month' },
    { kind: 'time_shift', name: 'revenue_prev_two_months', input: 'revenue', dimension: 'month', amount: 2, unit: 'month' },
    { kind: 'rank', name: 'channel_rank', input: 'revenue', partitionBy: ['region'], direction: 'desc' },
    { kind: 'rank', name: 'channel_dense', input: 'revenue', partitionBy: [], direction: 'asc', fn: 'dense_rank' },
    { kind: 'rank', name: 'channel_row', input: 'revenue', partitionBy: ['region'], direction: 'desc', fn: 'row_number' },
  ],
};

describe('dimension expressions', () => {
  it('parses a bucketing case into branches and an otherwise value', () => {
    const ast = parseDimensionExpr("case when amount >= 25 then 'high' when amount < 15 then 'low' else 'medium' end");
    expect(ast).toEqual({
      type: 'case',
      branches: [
        { column: 'amount', op: '>=', value: 25, result: { type: 'text', value: 'high' } },
        { column: 'amount', op: '<', value: 15, result: { type: 'text', value: 'low' } },
      ],
      otherwise: { type: 'text', value: 'medium' },
    });
    expect(dimensionExprRefs(ast)).toEqual(['amount']);
    expect(renderDimensionExpr(ast, (column) => `"${column}"`)).toBe(
      `CASE WHEN "amount" >= 25 THEN 'high' WHEN "amount" < 15 THEN 'low' ELSE 'medium' END`,
    );
  });

  it('parses arithmetic, concatenation and parentheses with precedence', () => {
    const ast = parseDimensionExpr("quantity * price - tax || '-' || region");
    expect(ast).toEqual({
      type: 'binary',
      op: '||',
      left: {
        type: 'binary',
        op: '||',
        left: {
          type: 'binary',
          op: '-',
          left: {
            type: 'binary',
            op: '*',
            left: { type: 'column', column: 'quantity' },
            right: { type: 'column', column: 'price' },
          },
          right: { type: 'column', column: 'tax' },
        },
        right: { type: 'text', value: '-' },
      },
      right: { type: 'column', column: 'region' },
    });
    expect(dimensionExprRefs(ast)).toEqual(['quantity', 'price', 'tax', 'region']);
    expect(parseDimensionExpr('(a + b) / 2')).toEqual({
      type: 'binary',
      op: '/',
      left: {
        type: 'binary',
        op: '+',
        left: { type: 'column', column: 'a' },
        right: { type: 'column', column: 'b' },
      },
      right: { type: 'number', value: 2 },
    });
    expect(renderDimensionExpr(parseDimensionExpr('(a + b) / 2'), (column) => column)).toBe('((a + b) / nullif(2, 0))');
  });

  it('renders every binary operator and escapes string literals', () => {
    const render = (text: string): string => renderDimensionExpr(parseDimensionExpr(text), (column) => `"${column}"`);
    expect(render("amount + 1")).toBe('("amount" + 1)');
    expect(render('amount - 1.5')).toBe('("amount" - 1.5)');
    expect(render("region || 'o''clock'")).toBe(`("region" || 'o''clock')`);
    expect(render("case when amount != 1 then 'a' else 'b' end")).toBe(
      `CASE WHEN "amount" <> 1 THEN 'a' ELSE 'b' END`,
    );
  });

  it('accepts negative literals, decimal numbers and nested cases', () => {
    const negative = parseDimensionExpr("case when amount >= -5 then 'neg' else 'pos' end");
    expect(negative.type === 'case' && negative.branches[0]?.value).toBe(-5);
    const nested = parseDimensionExpr("case when a = 1 then case when b = 2 then 'x' else 'y' end else 'z' end");
    expect(nested.type === 'case' && nested.branches[0]?.result.type).toBe('case');
    expect(renderDimensionExpr(nested, (column) => column)).toBe(
      "CASE WHEN a = 1 THEN CASE WHEN b = 2 THEN 'x' ELSE 'y' END ELSE 'z' END",
    );
    expect(renderDimensionExpr({ type: 'number', value: 3 }, (column) => column)).toBe('3');
    expect(renderDimensionExpr({ type: 'column', column: 'c' }, () => '"c"')).toBe('"c"');
  });

  it('reports malformed expressions with a message naming the defect', () => {
    expect(() => parseDimensionExpr("'unterminated")).toThrow('unterminated string literal');
    expect(() => parseDimensionExpr('1.2.3')).toThrow('bad number 1.2.3');
    expect(() => parseDimensionExpr('a @ b')).toThrow('unexpected character @');
    expect(() => parseDimensionExpr('')).toThrow('unexpected end of expression');
    expect(() => parseDimensionExpr('a b')).toThrow('trailing tokens');
    expect(() => parseDimensionExpr('(a + b')).toThrow('unexpected end of expression');
    expect(() => parseDimensionExpr('(a + b]')).toThrow('unexpected character ]');
    expect(() => parseDimensionExpr('(a b)')).toThrow('missing closing parenthesis');
    expect(() => parseDimensionExpr('when')).toThrow('unexpected keyword when');
    expect(() => parseDimensionExpr('case else 1 end')).toThrow('case needs at least one when branch');
    expect(() => parseDimensionExpr('case when 1 = 1 then 2 else 3 end')).toThrow('case condition must start with a column');
    expect(() => parseDimensionExpr('case when end = 1 then 2 else 3 end')).toThrow('case condition must start with a column');
    expect(() => parseDimensionExpr("case when amount + 1 then 'a' else 'b' end")).toThrow(
      'unknown comparison operator +',
    );
    expect(() => parseDimensionExpr('case when amount 1 then 2 else 3 end')).toThrow('case condition needs a comparison operator');
    expect(() => parseDimensionExpr("case when amount >= x then 'a' else 'b' end")).toThrow('expected a literal, got x');
    expect(() => parseDimensionExpr("case when amount >= -x then 'a' else 'b' end")).toThrow(
      'unary minus must precede a number',
    );
    expect(() => parseDimensionExpr("case when amount >= 1 'a' else 'b' end")).toThrow('case condition needs then');
    expect(() => parseDimensionExpr("case when amount >= 1 then 'a' end")).toThrow('case needs an else branch');
    expect(() => parseDimensionExpr("case when amount >= 1 then 'a' else 'b'")).toThrow('unexpected end of expression');
    expect(() => parseDimensionExpr("case when amount >= 1 then 'a' else 'b' finish")).toThrow('case needs end');
    expect(() => parseDimensionExpr("case when amount >= 1 then 'a' else end")).toThrow('unexpected keyword end');
    expect(() => parseDimensionExpr('(a + )')).toThrow('unexpected token )');
    expect(() => parseDimensionExpr('1 + *')).toThrow('unexpected token *');
    expect(() => parseDimensionExpr('.')).toThrow('unexpected character .');
    expect(() => parseDimensionExpr('1.')).toThrow('bad number 1.');
  });
});

describe('derived dimensions', () => {
  it('compiles a bucketing dimension with the expression inline', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['amount_band'] }, multistageModel);
    expect(compiled.sql).toContain(`CASE WHEN "amount" >= 25 THEN 'high' WHEN "amount" >= 15 THEN 'medium' ELSE 'low' END AS "amount_band"`);
    expect(compiled.sql).toContain('GROUP BY "order_id", CASE WHEN "amount" >= 25');
    expect(compiled.columns).toEqual(['amount_band', 'revenue']);
  });

  it('compiles a concatenated and an arithmetic derived dimension', () => {
    const concat = compileQuery({ metrics: ['revenue'], dimensions: ['region_channel'] }, multistageModel);
    expect(concat.sql).toContain(`(("region" || '-') || "channel") AS "region_channel"`);
    const arithmetic = compileQuery({ metrics: ['revenue'], dimensions: ['net_amount'] }, multistageModel);
    expect(arithmetic.sql).toContain('("amount" - "tax") AS "net_amount"');
  });

  it('renders a derived dimension on a related table with prefixed columns', () => {
    const compiled = compileQuery({ metrics: ['revenue'], dimensions: ['segment_band'] }, multistageModel);
    expect(compiled.sql).toContain(`CASE WHEN "customers__segment" = 'smb' THEN 'small' ELSE 'large' END AS "segment_band"`);
    expect(compiled.sql).toContain('LEFT JOIN "n3" ON "n2"."customer_id" = "n3"."customers__customer_id"');
  });

  it('validates derived dimensions against their table and masks', () => {
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['ghost'] }, multistageModel))).toBe('UNKNOWN_DIMENSION');
    const unknown: SemanticModel = {
      ...multistageModel,
      dimensions: [{ name: 'bad', table: 'orders', kind: 'categorical', expr: 'missing_column + 1' }],
    };
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['bad'] }, unknown))).toBe('UNKNOWN_COLUMN');
    const masked: SemanticModel = {
      ...multistageModel,
      dimensions: [{ name: 'leak', table: 'customers', kind: 'categorical', expr: "email || '!'" }],
    };
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['leak'] }, masked))).toBe('MASKED_COLUMN');
    const malformed: SemanticModel = {
      ...multistageModel,
      dimensions: [{ name: 'broken', table: 'orders', kind: 'categorical', expr: 'amount >= ' }],
    };
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['broken'] }, malformed))).toBe(
      'BAD_DIMENSION_EXPRESSION',
    );
    expect(codeOf(() => compileQuery({ metrics: ['revenue'], dimensions: ['amount_band'], timeGrain: { amount_band: 'month' } }, multistageModel))).toBe('NOT_TIME_DIMENSION');
  });

  it('reports referenced columns and parses a validated expression', () => {
    const dimension = dimensionOf(multistageModel, 'amount_band');
    expect(dimensionColumns(dimension)).toEqual(['amount']);
    expect(dimensionColumns(dimensionOf(multistageModel, 'region'))).toEqual(['region']);
    expect(dimensionExpression(multistageModel, dimension as Extract<typeof dimension, { expr: string }>).type).toBe('case');
  });

  it('renders derived dimensions in the guide and hides unreadable ones', () => {
    const guide = renderSemanticGuide(multistageModel);
    expect(guide).toContain(`- amount_band = CASE WHEN orders.amount >= 25 THEN 'high' WHEN orders.amount >= 15 THEN 'medium' ELSE 'low' END (derived)`);
    expect(guide).toContain(`- region_channel = ((orders.region || '-') || orders.channel) (derived)`);
    const compact = renderSemanticGuide(multistageModel, { compact: true });
    expect(compact).toContain(`- amount_band = CASE WHEN orders.amount >= 25 THEN 'high' WHEN orders.amount >= 15 THEN 'medium' ELSE 'low' END`);
    expect(compact).not.toContain('(derived)');
    const hidden: SemanticModel = {
      ...multistageModel,
      dimensions: [
        ...multistageModel.dimensions,
        { name: 'leak', table: 'customers', kind: 'categorical', expr: "email || 'x'" },
        { name: 'broken', table: 'orders', kind: 'categorical', expr: 'amount +' },
      ],
      metrics: [
        ...multistageModel.metrics,
        { kind: 'time_shift', name: 'ghost_shift', input: 'revenue', dimension: 'month', amount: 2, unit: 'month' },
        { kind: 'rank', name: 'ghost_rank', input: 'revenue', partitionBy: [], direction: 'desc', fn: 'dense_rank' },
      ],
    };
    const maskedGuide = renderSemanticGuide(hidden);
    expect(maskedGuide).not.toContain('leak');
    expect(maskedGuide).not.toContain('broken');
    expect(maskedGuide).toContain('by 2 months');
    expect(maskedGuide).toContain('dense_rank() of revenue (desc) over the whole query');
    const aggregateModel: SemanticModel = {
      ...salesModel,
      metrics: salesModel.metrics.map((metric) =>
        metric.name === 'tax'
          ? {
              ...metric,
              filter: [
                { kind: 'aggregate' as const, aggregation: 'sum' as const, column: 'orders.amount', against: 'orders.tax', op: '!=' as const, value: 0 },
              ],
            }
          : metric,
      ),
    };
    expect(renderSemanticGuide(aggregateModel)).toContain('(sum(orders.amount) - orders.tax) <> 0');
  });
});

describe('query-time inner metric filters', () => {
  it('folds an inner filter into one metric aggregate without filtering other metrics', () => {
    const compiled = compileQuery(
      {
        metrics: ['revenue', 'orders'],
        dimensions: ['region'],
        metricFilters: { revenue: [{ column: 'orders.channel', op: '=', value: 'web' }] },
      },
      salesModel,
    );
    expect(compiled.sql).toContain(`sum("amount") FILTER (WHERE "status" = 'completed' AND "channel" = 'web') AS "revenue"`);
    expect(compiled.sql).toContain(`count("order_id") AS "orders"`);
    expect(compiled.sql).not.toContain(`FILTER (WHERE "status" = 'completed' AND "channel" = 'web') AS "orders"`);
  });

  it('resolves a filter on a related table through an inner join', () => {
    const compiled = compileQuery(
      {
        metrics: ['revenue'],
        dimensions: ['region'],
        metricFilters: { revenue: [{ column: 'customers.segment', op: '=', value: 'smb' }] },
      },
      salesModel,
    );
    expect(compiled.sql).toContain(`FROM "customers" WHERE "segment" = 'smb'`);
    expect(compiled.sql).toContain('INNER JOIN');
  });

  it('turns a one-to-many filter into an existence check on the read', () => {
    const compiled = compileQuery(
      {
        metrics: ['revenue'],
        metricFilters: { revenue: [{ column: 'order_items.quantity', op: '>', value: 2 }] },
      },
      salesModel,
    );
    expect(compiled.sql).toContain('EXISTS (SELECT 1 FROM "order_items"');
  });

  it('accepts the metric alias as the override key and rejects unknown or unsupported ones', () => {
    const aliased = compileQuery(
      { metrics: ['sales'], metricFilters: { sales: [{ column: 'orders.channel', op: '=', value: 'web' }] } },
      salesModel,
    );
    expect(aliased.sql).toContain(`"channel" = 'web'`);
    expect(
      codeOf(() =>
        compileQuery({ metrics: ['revenue'], metricFilters: { orders: [{ column: 'orders.channel', op: '=', value: 'web' }] } }, salesModel),
      ),
    ).toBe('METRIC_OVERRIDE_NOT_SELECTED');
    expect(
      codeOf(() =>
        compileQuery({ metrics: ['orders'], metricFilters: { ghost: [{ column: 'orders.channel', op: '=', value: 'web' }] } }, salesModel),
      ),
    ).toBe('METRIC_OVERRIDE_NOT_SELECTED');
    expect(
      codeOf(() =>
        compileQuery({ metrics: ['aov'], metricFilters: { aov: [{ column: 'orders.channel', op: '=', value: 'web' }] } }, salesModel),
      ),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() =>
        compileQuery(
          {
            metrics: ['sales'],
            metricFilters: {
              revenue: [{ column: 'orders.channel', op: '=', value: 'web' }],
              sales: [{ column: 'orders.region', op: '=', value: 'north' }],
            },
          },
          salesModel,
        ),
      ),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricFilters: { revenue: 'web' as never } }, salesModel)),
    ).toBe('BAD_PREDICATE');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricFilters: { revenue: [{ op: '=', value: 1 } as never] } }, salesModel)),
    ).toBe('BAD_PREDICATE');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricFilters: { revenue: [{ column: 'orders.ghost', op: '=', value: 1 }] } }, salesModel)),
    ).toBe('UNKNOWN_COLUMN');
  });
});

describe('query-time inner metric grain', () => {
  it('replaces the inner grain of an additive metric', () => {
    const base = compileQuery({ metrics: ['revenue'], dimensions: ['region'] }, salesModel);
    expect(base.sql).toContain('GROUP BY "order_id", "region"');
    const overridden = compileQuery(
      { metrics: ['revenue'], dimensions: ['region'], metricGrain: { revenue: ['order_id', 'channel', 'order_id'] } },
      salesModel,
    );
    expect(overridden.sql).toContain('GROUP BY "order_id", "channel", "region"');
    const aliased = compileQuery(
      { metrics: ['sales'], metricGrain: { sales: ['order_id', 'channel', 'region'] } },
      salesModel,
    );
    expect(aliased.sql).toContain('FROM "n1" GROUP BY "order_id", "channel", "region"');
  });

  it('refuses unknown, non-additive, non-measure and malformed grain overrides', () => {
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricGrain: { orders: ['order_id'] } }, salesModel)),
    ).toBe('METRIC_OVERRIDE_NOT_SELECTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricGrain: { revenue: [] } }, salesModel)),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricGrain: { revenue: ['order_id', 3 as never] } }, salesModel)),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricGrain: { revenue: 'order_id' as never } }, salesModel)),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['avg_order'], metricGrain: { avg_order: ['order_id'] } }, salesModel)),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['aov'], metricGrain: { aov: ['order_id'] } }, salesModel)),
    ).toBe('METRIC_OVERRIDE_UNSUPPORTED');
    expect(
      codeOf(() => compileQuery({ metrics: ['revenue'], metricGrain: { revenue: ['ghost'] } }, salesModel)),
    ).toBe('UNKNOWN_COLUMN');
    expect(
      codeOf(() =>
        compileQuery(
          { metrics: ['revenue'], metricGrain: { revenue: ['order_id'] } },
          { ...salesModel, tables: salesModel.tables.map((table) => (table.name === 'orders' ? { ...table, columns: table.columns.map((column) => (column.name === 'order_id' ? { ...column, masked: true } : column)) } : table)) },
        ),
      ),
    ).toBe('MASKED_COLUMN');
  });
});

describe('time_shift metrics', () => {
  it('shifts the time label of the aggregated input by calendar units', () => {
    const compiled = compileQuery({ metrics: ['revenue', 'revenue_prev_month'], dimensions: ['month'] }, multistageModel);
    expect(compiled.sql).toContain('("month" + INTERVAL 1 MONTH) AS "revenue_prev_month__shifted"');
    expect(compiled.sql).toContain('"revenue_prev_month__shifted" AS "month"');
    expect(compiled.sql).toContain('LEFT JOIN "n10" ON "n3"."month" = "n10"."month"');
    const two = compileQuery({ metrics: ['revenue_prev_two_months'], dimensions: ['month'] }, multistageModel);
    expect(two.sql).toContain('("month" + INTERVAL 2 MONTH)');
  });

  it('keeps another selected dimension alongside the shifted time label', () => {
    const compiled = compileQuery({ metrics: ['revenue_prev_month'], dimensions: ['region', 'month'] }, multistageModel);
    expect(compiled.sql).toContain(`"region" AS "region", "revenue_prev_month__shifted" AS "month", "revenue_prev_month__in" AS "revenue_prev_month"`);
    expect(compiled.sql).toContain(`SELECT "region", "month", "revenue_prev_month"`);
  });

  it('lists the input metric as its dependency and reports its components', () => {
    const metric = multistageModel.metrics.find((candidate) => candidate.name === 'revenue_prev_month');
    expect(metric).toBeDefined();
    expect(componentsOf(multistageModel, metric as NonNullable<typeof metric>).map((entry) => entry.metric.name)).toEqual(['revenue']);
  });

  it('refuses an unselected, categorical or unknown dimension and bad amounts or units', () => {
    const withMetric = (overrides: Record<string, unknown>): SemanticModel => ({
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'time_shift', name: 'shift', input: 'revenue', dimension: 'month', amount: 1, unit: 'month', ...overrides } as never,
      ],
    });
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({})))).toBeUndefined();
    expect(codeOf(() => compileQuery({ metrics: ['shift'] }, withMetric({})))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ dimension: 'region' })))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ dimension: 'ghost' })))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ unit: 'decade' })))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ amount: 0 })))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ amount: -1 })))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ amount: 1.5 })))).toBe('BAD_TIME_SHIFT');
    expect(codeOf(() => compileQuery({ metrics: ['shift'], dimensions: ['month'] }, withMetric({ input: 'nope' })))).toBe('UNKNOWN_METRIC');
  });

  it('renders every shift unit through the interval spelling', () => {
    const cases: [TimeShiftUnit, number, string][] = [
      ['day', 2, 'INTERVAL 2 DAY'],
      ['week', 1, 'INTERVAL 7 DAY'],
      ['month', 1, 'INTERVAL 1 MONTH'],
      ['quarter', 1, 'INTERVAL 3 MONTH'],
      ['year', 2, 'INTERVAL 24 MONTH'],
    ];
    for (const [unit, amount, expected] of cases) {
      expect(renderExpr({ type: 'date_shift', name: 'month', amount, unit })).toBe(`("month" + ${expected})`);
    }
  });
});

describe('rank metrics', () => {
  it('ranks groups within a partition and filters through having', () => {
    const compiled = compileQuery(
      {
        metrics: ['revenue', 'channel_rank'],
        dimensions: ['region', 'channel'],
        having: [{ metric: 'channel_rank', op: '<=', value: 2 }],
      },
      multistageModel,
    );
    expect(compiled.sql).toContain('rank() over (partition by "region" order by "channel_rank__in" desc) AS "channel_rank"');
    expect(compiled.sql).toContain('WHERE "channel_rank" <= 2');
  });

  it('supports dense_rank and row_number, ascending order and a global partition', () => {
    const dense = compileQuery({ metrics: ['channel_dense'], dimensions: ['channel'] }, multistageModel);
    expect(dense.sql).toContain('dense_rank() over (order by "channel_dense__in" asc) AS "channel_dense"');
    const row = compileQuery({ metrics: ['channel_row'], dimensions: ['region', 'channel'] }, multistageModel);
    expect(row.sql).toContain('row_number() over (partition by "region" order by "channel_row__in" desc) AS "channel_row"');
  });

  it('validates partition dimensions, functions and directions', () => {
    const withRank = (overrides: Record<string, unknown>): SemanticModel => ({
      ...salesModel,
      metrics: [
        ...salesModel.metrics,
        { kind: 'rank', name: 'rk', input: 'revenue', partitionBy: ['region'], direction: 'desc', ...overrides } as never,
      ],
    });
    expect(codeOf(() => compileQuery({ metrics: ['rk'], dimensions: ['region', 'channel'] }, withRank({})))).toBeUndefined();
    expect(codeOf(() => compileQuery({ metrics: ['rk'], dimensions: ['channel'] }, withRank({})))).toBe('BAD_RANK');
    expect(codeOf(() => compileQuery({ metrics: ['rk'], dimensions: ['region'] }, withRank({ fn: 'ntile' })))).toBe('BAD_RANK');
    expect(codeOf(() => compileQuery({ metrics: ['rk'], dimensions: ['region'] }, withRank({ direction: 'up' })))).toBe('BAD_RANK');
    expect(codeOf(() => compileQuery({ metrics: ['rk'], dimensions: ['region'] }, withRank({ input: 'ghost' })))).toBe('UNKNOWN_METRIC');
    expect(codeOf(() => compileQuery({ metrics: ['rk'], dimensions: ['region'] }, withRank({ input: 'rk' })))).toBe('METRIC_CYCLE');
  });
});

describe('stage runtime on a model', () => {
  it('folds a derived group expression pipeline', () => {
    const runtime = createStageRuntime(multistageModel);
    const node = runPipeline(runtime, {
      source: { kind: 'read', table: 'orders', predicates: [] },
      stages: [
        {
          kind: 'aggregate',
          groupBy: [{ alias: 'amount_band', expr: `CASE WHEN "amount" >= 25 THEN 'high' ELSE 'low' END` }],
          aggregates: [{ type: 'sum', alias: 'total', source: 'amount' }],
        },
      ],
    });
    expect(node.kind).toBe('aggregate');
  });
});
