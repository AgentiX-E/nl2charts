import { describe, expect, it } from 'vitest';
import { createStageRuntime, lowerPlan, renderSqlPlan, runPipeline } from '../src/semantic/index.js';
import type { Pipeline, PlanNode, SemanticModel, Stage, StageBuilder, StageRuntime } from '../src/semantic/index.js';

const model: SemanticModel = { name: 'm', tables: [], relationships: [], dimensions: [], metrics: [] };

/**
 * A recording builder: the interpreter's job is to fold a pipeline in order and
 * hand each stage's arguments to the builder unchanged, so the log of calls is
 * the observable.
 */
function recording(): { calls: string[]; runtime: StageRuntime } {
  const calls: string[] = [];
  const builder: StageBuilder = {
    read: (_model, table, predicates, prefix) => {
      calls.push(`read:${table}:${prefix ?? '-'}:${predicates.length}`);
      const node: PlanNode = { kind: 'read', id: `n${calls.length}`, table, predicates, outputs: ['a', 'b'] };
      return node;
    },
    aggregate: (input, groupBy, aggregates) => {
      calls.push(`aggregate:${groupBy.map((group) => group.alias).join(',')}:${aggregates.map((aggregate) => aggregate.alias).join(',')}`);
      return {
        kind: 'aggregate',
        id: `n${calls.length}`,
        input,
        groupBy,
        aggregates,
        outputs: [...groupBy.map((group) => group.alias), ...aggregates.map((aggregate) => aggregate.alias)],
      };
    },
    window: (input, alias, spec) => {
      calls.push(`window:${alias}:${spec.fn}`);
      return { kind: 'window', id: `n${calls.length}`, input, alias, spec, outputs: [...input.outputs, alias] };
    },
    compute: (input, alias, expr) => {
      calls.push(`derive:${alias}:${expr.type}`);
      return { kind: 'compute', id: `n${calls.length}`, input, alias, expr, outputs: [...input.outputs, alias] };
    },
    join: (left, right, pairs, joinType) => {
      calls.push(`join:${pairs.map((pair) => `${pair.left}=${pair.right}`).join(',')}:${joinType ?? 'left'}`);
      return {
        kind: 'join',
        id: `n${calls.length}`,
        left,
        right,
        pairs,
        joinType: joinType ?? 'left',
        outputs: [...left.outputs, ...right.outputs.filter((column) => !left.outputs.includes(column))],
      };
    },
    setOp: (left, right, op, all) => {
      calls.push(`setOp:${op}:${all}`);
      return { kind: 'setOp', id: `n${calls.length}`, op, all, left, right, outputs: left.outputs };
    },
    project: (input, columns) => {
      calls.push(`project:${columns.map((column) => column.alias).join(',')}`);
      return { kind: 'project', id: `n${calls.length}`, input, columns, outputs: columns.map((column) => column.alias) };
    },
    filter: (input, predicates) => {
      calls.push(`filter:${predicates.map((predicate) => predicate.column).join(',')}`);
      return { kind: 'filter', id: `n${calls.length}`, input, predicates, outputs: input.outputs };
    },
    sort: (input, keys) => {
      calls.push(`sort:${keys.map((key) => `${key.column}:${key.direction}`).join(',')}`);
      return { kind: 'sort', id: `n${calls.length}`, input, keys, outputs: input.outputs };
    },
    limit: (input, count) => {
      calls.push(`limit:${count}`);
      return { kind: 'limit', id: `n${calls.length}`, input, count, outputs: input.outputs };
    },
  };
  return { calls, runtime: { builder, model } };
}

const predicate = { table: 'orders', column: 'status', op: '=' as const, value: 'completed' };

describe('stage pipelines', () => {
  it('folds a table read through every non-join stage in order', () => {
    const { calls, runtime } = recording();
    const stages: Stage[] = [
      { kind: 'aggregate', groupBy: [{ alias: 'g', expr: '"a"' }], aggregates: [{ type: 'sum', alias: 'total', source: 'a' }] },
      { kind: 'window', alias: 'running', spec: { fn: 'sum', column: 'total', orderBy: [{ column: 'g' }] } },
      { kind: 'derive', alias: 'doubled', expr: { type: 'binary', op: '*', left: { type: 'ref', name: 'running' }, right: { type: 'number', value: 2 } } },
      { kind: 'filter', predicates: [{ column: 'doubled', op: '>', value: 10 }] },
      { kind: 'sort', keys: [{ column: 'doubled', direction: 'desc' }] },
      { kind: 'limit', count: 5 },
      { kind: 'project', columns: [{ alias: 'g', source: 'g' }, { alias: 'doubled', source: 'doubled' }] },
    ];
    const root = runPipeline(runtime, { source: { kind: 'read', table: 'orders', predicates: [predicate] }, stages });
    expect(calls).toEqual([
      'read:orders:-:1',
      'aggregate:g:total',
      'window:running:sum',
      'derive:doubled:binary',
      'filter:doubled',
      'sort:doubled:desc',
      'limit:5',
      'project:g,doubled',
    ]);
    expect(root.kind).toBe('project');
    expect(root.outputs).toEqual(['g', 'doubled']);
  });

  it('runs a nested pipeline source before the outer stages', () => {
    const { calls, runtime } = recording();
    const inner: Pipeline = {
      source: { kind: 'read', table: 'orders', predicates: [], prefix: 'orders__' },
      stages: [{ kind: 'aggregate', groupBy: [], aggregates: [{ type: 'sum', alias: 'x', source: 'a' }] }],
    };
    const root = runPipeline(runtime, { source: inner, stages: [{ kind: 'derive', alias: 'y', expr: { type: 'ref', name: 'x' } }] });
    expect(calls).toEqual(['read:orders:orders__:0', 'aggregate::x', 'derive:y:ref']);
    expect(root.kind).toBe('compute');
  });

  it('runs a join right-hand pipeline at the join position', () => {
    const { calls, runtime } = recording();
    const right: Pipeline = {
      source: { kind: 'read', table: 'customers', predicates: [] },
      stages: [{ kind: 'project', columns: [{ alias: 'id', source: 'a' }] }],
    };
    const root = runPipeline(runtime, {
      source: { kind: 'read', table: 'orders', predicates: [] },
      stages: [{ kind: 'join', right, pairs: [{ left: 'a', right: 'id' }], joinType: 'inner' }],
    });
    expect(calls).toEqual(['read:orders:-:0', 'read:customers:-:0', 'project:id', 'join:a=id:inner']);
    if (root.kind !== 'join') throw new Error('expected a join');
    expect(root.left.kind).toBe('read');
    expect(root.right.kind).toBe('project');
  });

  it('reads and joins a related table in one joinRead stage', () => {
    const { calls, runtime } = recording();
    const root = runPipeline(runtime, {
      source: { kind: 'read', table: 'orders', predicates: [] },
      stages: [
        {
          kind: 'joinRead',
          table: 'customers',
          predicates: [predicate],
          prefix: 'customers__',
          pairs: [{ left: 'a', right: 'customers__b' }],
          joinType: 'left',
        },
      ],
    });
    expect(calls).toEqual(['read:orders:-:0', 'read:customers:customers__:1', 'join:a=customers__b:left']);
    if (root.kind !== 'join') throw new Error('expected a join');
    if (root.right.kind !== 'read') throw new Error('expected the joined read');
    expect(root.right.table).toBe('customers');
    expect(root.right.outputs).toEqual(['a', 'b']);
  });

  it('runs a set operation right-hand pipeline and forwards the flags', () => {
    const { calls, runtime } = recording();
    const right: Pipeline = {
      source: { kind: 'read', table: 'archive', predicates: [] },
      stages: [{ kind: 'limit', count: 3 }],
    };
    const root = runPipeline(runtime, {
      source: { kind: 'read', table: 'orders', predicates: [] },
      stages: [{ kind: 'setOp', op: 'except', all: true, right }],
    });
    expect(calls).toEqual(['read:orders:-:0', 'read:archive:-:0', 'limit:3', 'setOp:except:true']);
    if (root.kind !== 'setOp') throw new Error('expected a set operation');
    expect(root.op).toBe('except');
    expect(root.all).toBe(true);
  });

  it('applies an empty stage list to just the source read', () => {
    const { calls, runtime } = recording();
    const root = runPipeline(runtime, { source: { kind: 'read', table: 'orders', predicates: [] }, stages: [] });
    expect(calls).toEqual(['read:orders:-:0']);
    expect(root.kind).toBe('read');
  });
});

describe('stage runtime against the plan builder', () => {
  it('folds a setOp pipeline through the real builder and renders SQL', () => {
    const pipelineModel: SemanticModel = {
      name: 'm',
      tables: [{ name: 't', columns: [{ name: 'id', type: 'number' }, { name: 'kind', type: 'string' }] }],
      relationships: [],
      dimensions: [],
      metrics: [],
    };
    const runtime = createStageRuntime(pipelineModel);
    const node = runPipeline(runtime, {
      source: { kind: 'read', table: 't', predicates: [] },
      stages: [
        {
          kind: 'setOp',
          op: 'union',
          all: false,
          right: { source: { kind: 'read', table: 't', predicates: [] }, stages: [] },
        },
      ],
    });
    const sql = renderSqlPlan(lowerPlan(node, ['id', 'kind']));
    expect(sql).toContain('UNION SELECT * FROM "n2"');
    expect(sql).toContain('"kind" FROM "t"');
  });
});
