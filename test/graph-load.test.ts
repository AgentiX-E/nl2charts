/**
 * Turning a `simplekg` archive into statements a Neo4j will accept.
 *
 * Everything here is a decision that can be wrong in a way the loader's exit code would not show:
 * a label that is interpolated without quoting, an edge whose endpoint was never loaded (so the
 * `MATCH` silently creates nothing), a batch large enough to time out instead of failing.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPlan, main, planLoad } from '../eval/graph/load.js';
import type { SimpleKg } from '../eval/graph/cypherbench.js';

const kg: SimpleKg = {
  entities: [
    { eid: 'p1', label: 'Player', name: 'A', aliases: ['a'], properties: { height_cm: 198.5 } },
    { eid: 'p2', label: 'Player', name: 'B', properties: { height_cm: 201 } },
    { eid: 't1', label: 'Team', name: 'T', properties: { inception_year: 1946 } },
  ],
  relations: [
    { rid: 'r1', label: 'playsFor', subj_id: 'p1', obj_id: 't1', properties: { start_year: 2003 } },
    { rid: 'r2', label: 'playsFor', subj_id: 'p2', obj_id: 't1' },
    { rid: 'r3', label: 'draftedBy', subj_id: 'p2', obj_id: 't1', properties: { year: 2001 } },
  ],
};

describe('planLoad — constraints', () => {
  it('makes the identifier unique per label, so a duplicated id is a failure and not two nodes', () => {
    const plan = planLoad(kg);
    expect(plan.constraints).toEqual([
      'CREATE CONSTRAINT IF NOT EXISTS FOR (n:`Player`) REQUIRE n.id IS UNIQUE',
      'CREATE CONSTRAINT IF NOT EXISTS FOR (n:`Team`) REQUIRE n.id IS UNIQUE',
    ]);
  });
});

describe('planLoad — nodes', () => {
  it('groups by label, because a label cannot be a parameter', () => {
    const plan = planLoad(kg);
    const labels = plan.nodes.map((batch) => batch.label);
    expect(labels).toEqual(['Player', 'Team']);
    expect(plan.nodes[0]?.statement).toBe('UNWIND $rows AS row CREATE (n:`Player`) SET n = row');
  });

  it('hoists the three fields an entity holds outside its properties', () => {
    const plan = planLoad(kg);
    expect(plan.nodes[0]?.params.rows).toEqual([
      { id: 'p1', name: 'A', description: null, aliases: ['a'], height_cm: 198.5 },
      { id: 'p2', name: 'B', description: null, aliases: [], height_cm: 201 },
    ]);
  });

  it('splits a label into batches, so a 100k-node label is not one transaction', () => {
    const many: SimpleKg = {
      entities: Array.from({ length: 5 }, (_, index) => ({ eid: `p${index}`, label: 'Player', name: `P${index}` })),
      relations: [],
    };
    const plan = planLoad(many, 2);
    expect(plan.nodes.map((batch) => batch.params.rows.length)).toEqual([2, 2, 1]);
    expect(plan.nodes.every((batch) => batch.statement.includes('UNWIND $rows'))).toBe(true);
  });
});

describe('planLoad — edges', () => {
  it('groups by type and by the label pair it runs between', () => {
    const plan = planLoad(kg);
    expect(plan.edges.map((batch) => batch.statement)).toEqual([
      'UNWIND $rows AS row MATCH (a:`Player` {id: row.from}), (b:`Team` {id: row.to}) '
        + 'CREATE (a)-[r:`playsFor`]->(b) SET r = row.props',
      'UNWIND $rows AS row MATCH (a:`Player` {id: row.from}), (b:`Team` {id: row.to}) '
        + 'CREATE (a)-[r:`draftedBy`]->(b) SET r = row.props',
    ]);
    // An edge without properties still sets `{}`: a loader that skipped the clause would leave the
    // previous row's properties on the relationship, because `SET r = row.props` is per row.
    expect(plan.edges[0]?.params.rows).toEqual([
      { from: 'p1', to: 't1', props: { rid: 'r1', start_year: 2003 } },
      { from: 'p2', to: 't1', props: { rid: 'r2' } },
    ]);
  });

  it('drops an edge whose endpoint was never loaded, and says how many', () => {
    // `MATCH` on a missing node creates nothing and returns no error, so an archive with a dangling
    // endpoint would load "successfully" with fewer edges than it has.
    const dangling: SimpleKg = {
      entities: [{ eid: 'p1', label: 'Player', name: 'A' }],
      relations: [{ rid: 'r9', label: 'playsFor', subj_id: 'p1', obj_id: 'ghost' }],
    };
    const plan = planLoad(dangling);
    expect(plan.edges).toEqual([]);
    expect(plan.skipped).toEqual({ edges: 1, nodes: 0 });
  });

  it('refuses an entity with no id rather than loading a node nothing can point at', () => {
    expect(() => planLoad({ entities: [{ eid: '', label: 'Player' }], relations: [] }))
      .toThrow(/eid/);
  });
});

describe('applyPlan — the order a store needs', () => {
  it('applies constraints, then nodes, then the edges that match them', async () => {
    const seen: string[] = [];
    const transport = {
      async run(statement: string) {
        seen.push(statement);
        return [];
      },
    };
    const receipt = await applyPlan(transport, planLoad(kg, 2));
    expect(receipt).toEqual({ constraints: 2, nodes: 3, edges: 3, batches: 6 });
    const kinds = seen.map((statement) => (/CONSTRAINT/.test(statement) ? 'constraint' : /CREATE \(n:/.test(statement) ? 'node' : 'edge'));
    // Every constraint before every node, every node before every edge: an edge that ran first
    // would match nothing and create nothing, and the load would still exit zero.
    expect(kinds).toEqual([...kinds].sort((left, right) => ({ constraint: 0, node: 1, edge: 2 }[left] as number) - ({ constraint: 0, node: 1, edge: 2 }[right] as number)));
  });

  it('reports progress as it goes, so a slow graph is visibly loading', async () => {
    const lines: string[] = [];
    await applyPlan({ async run() { return []; } }, planLoad(kg, 2), (line) => lines.push(line));
    expect(lines).toContain('loaded 3 nodes');
    expect(lines).toContain('loaded 3 edges');
  });
});

describe('main — the loader CLI', () => {
  it('loads a file and prints what it wrote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-load-'));
    const path = join(dir, 'nba.json');
    writeFileSync(path, JSON.stringify(kg));
    const statements: string[] = [];
    const lines: string[] = [];
    const code = await main(['--kg', path], {}, {
      transport: { async run(statement: string) { statements.push(statement); return []; } },
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(statements).toHaveLength(6);
    expect(lines.at(-1)).toMatch(/3 nodes, 3 edges, 2 constraints/);
  });

  it('refuses an archive whose edges point outside it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-load-'));
    const path = join(dir, 'dangling.json');
    writeFileSync(path, JSON.stringify({ entities: [{ eid: 'p1', label: 'Player' }], relations: [{ rid: 'r', label: 'knows', subj_id: 'p1', obj_id: 'ghost' }] }));
    await expect(main(['--kg', path], {}, { transport: { async run() { return []; } } })).rejects.toThrow(/point at an entity/);
  });

  it('requires a path, and a password when no transport was injected', async () => {
    await expect(main([], {}, { transport: { async run() { return []; } } })).rejects.toThrow(/--kg/);
    const dir = mkdtempSync(join(tmpdir(), 'kg-load-'));
    const path = join(dir, 'nba.json');
    writeFileSync(path, JSON.stringify(kg));
    await expect(main(['--kg', path], {})).rejects.toThrow(/NEO4J_PASSWORD/);
  });
});

describe('planLoad — the entity shapes a loader must not guess at', () => {
  it('refuses an entity with no label', () => {
    expect(() => planLoad({ entities: [{ eid: 'p1', label: '' }], relations: [] })).toThrow(/no label/);
  });

  it('refuses two entities with the same id, naming the id', () => {
    expect(() => planLoad({
      entities: [{ eid: 'p1', label: 'Player' }, { eid: 'p1', label: 'Team' }],
      relations: [],
    })).toThrow(/p1 appears twice/);
  });

  it('refuses a batch size of zero rather than writing an empty plan', () => {
    expect(() => planLoad(kg, 0)).toThrow(/batch/);
  });
});

describe('applyPlan — the default sink', () => {
  it('applies a plan without being given a logger', async () => {
    await expect(applyPlan({ async run() { return []; } }, planLoad(kg))).resolves.toMatchObject({ nodes: 3 });
  });
});

describe('main — the client and the sink it builds itself', () => {
  it('writes the receipt to the console when no logger was injected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-load-'));
    const path = join(dir, 'nba.json');
    writeFileSync(path, JSON.stringify({ entities: [{ eid: 'p1', label: 'Player' }], relations: [] }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(['--kg', path], {}, { transport: { async run() { return []; } } })).toBe(0);
      expect(spy).toHaveBeenCalledWith(expect.stringMatching(/1 nodes, 0 edges/));
    } finally {
      spy.mockRestore();
    }
  });

  it('builds a client from the environment when none was injected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-load-'));
    const path = join(dir, 'nba.json');
    writeFileSync(path, JSON.stringify({ entities: [{ eid: 'p1', label: 'Player' }], relations: [] }));
    // Port 1 refuses at once, so this covers the construction and the transport refusal without a
    // server: the loader must not report a load it could not perform.
    await expect(main(['--kg', path], { NEO4J_PASSWORD: 'x' })).rejects.toThrow(/did not answer/);
  });

  it('refuses an empty password as firmly as a missing one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kg-load-'));
    const path = join(dir, 'nba.json');
    writeFileSync(path, JSON.stringify({ entities: [{ eid: 'p1', label: 'Player' }], relations: [] }));
    await expect(main(['--kg', path], { NEO4J_PASSWORD: '' })).rejects.toThrow(/NEO4J_PASSWORD/);
  });
});
