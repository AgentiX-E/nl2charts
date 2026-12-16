import { describe, expect, it } from 'vitest';
import type { SchemaTable } from '@agentix-e/nl2charts-ai';
import { JOIN_PATH_HEADING, joinPathHint, joinPathsOf } from '../eval/bird/join-paths.js';
import type { JoinGraph } from '../eval/bird/join-graph.js';

/**
 * The join-path hint is one prompt block with one rule: the shortest path over the database's
 * own foreign-key graph between the tables a question names, rendered deterministically so two
 * runs over one artifact send the same bytes. These tests pin the rule on small graphs, because a
 * path that depends on iteration order would make the paired dispatch attribute the model's noise
 * to a reordered block.
 */
const schema: SchemaTable[] = [
  { table: 'orders', columns: [{ name: 'order_id', type: 'INTEGER' }, { name: 'region', type: 'TEXT' }] },
  { table: 'customers', columns: [{ name: 'name', type: 'TEXT' }] },
  { table: 'regions', columns: [{ name: 'region_id', type: 'INTEGER' }] },
  { table: 'products', columns: [{ name: 'product_id', type: 'INTEGER' }] },
];

/** A graph from a table-to-neighbours literal, with every other field fixed at its zero. */
function graphOf(adjacency: Record<string, readonly string[]>): JoinGraph {
  return {
    edges: Object.values(adjacency).reduce((total, list) => total + list.length, 0) / 2,
    added: 0,
    adjacency: new Map(Object.entries(adjacency)),
    selfLoops: 0,
    outOfRange: 0,
  };
}

const line = graphOf({
  orders: ['customers'],
  customers: ['orders', 'regions'],
  regions: ['customers'],
  products: [],
});

describe('the join-path block', () => {
  it('writes the shortest path between two seeds through the intermediate table', () => {
    const outcome = joinPathsOf(schema, ['orders', 'regions'], line);
    expect(outcome.lines).toEqual(['orders -> customers -> regions']);
    expect(outcome.omitted).toBe(0);
  });

  it('connects three seeds into a tree of shortest paths, from the connected part', () => {
    const outcome = joinPathsOf(schema, ['customers', 'orders', 'regions'], line);
    // regions is one hop from customers, the seed already connected, and two hops from orders;
    // the walk starts from every connected node at distance zero, so it takes the shorter path.
    expect(outcome.lines).toEqual(['customers -> orders', 'customers -> regions']);
    expect(outcome.omitted).toBe(0);
  });

  it('returns no block for one seed or none', () => {
    expect(joinPathsOf(schema, ['orders'], line)).toEqual({ lines: [], omitted: 0 });
    expect(joinPathsOf(schema, [], line)).toEqual({ lines: [], omitted: 0 });
  });

  it('skips a seed whose component is disconnected from the rest and counts it', () => {
    const outcome = joinPathsOf(schema, ['orders', 'products'], line);
    expect(outcome.lines).toEqual([]);
    expect(outcome.omitted).toBe(1);
  });

  it('keeps the reachable seeds when a third one is disconnected', () => {
    const outcome = joinPathsOf(schema, ['orders', 'customers', 'products'], line);
    expect(outcome.lines).toEqual(['orders -> customers']);
    expect(outcome.omitted).toBe(1);
  });

  it('refuses a path through a table the card does not show', () => {
    // `products` bridges orders and regions in the graph but is not on this card; naming a
    // hidden table in a hint would send an identifier the model cannot see.
    const card: SchemaTable[] = [schema[0] as SchemaTable, schema[2] as SchemaTable];
    const bridged = graphOf({
      orders: ['products'],
      products: ['orders', 'regions'],
      regions: ['products'],
    });
    expect(joinPathsOf(card, ['orders', 'regions'], bridged)).toEqual({ lines: [], omitted: 1 });
  });

  it('skips a seed already reached as an intermediate table', () => {
    // customers is a seed and also the hop between orders and regions; when its turn comes the
    // connected tree already holds it, so it adds no second line.
    const outcome = joinPathsOf(schema, ['orders', 'regions', 'customers'], line);
    expect(outcome.lines).toEqual(['orders -> customers -> regions']);
    expect(outcome.omitted).toBe(0);
  });

  it('ignores a seed the card does not hold and a dangling neighbour in the graph', () => {
    const dangling = graphOf({
      orders: ['customers', 'ghost'],
      customers: ['orders', 'regions'],
      regions: ['customers'],
      products: [],
    });
    const outcome = joinPathsOf(schema, ['orders', 'ghost', 'customers'], dangling);
    expect(outcome.lines).toEqual(['orders -> customers']);
    expect(outcome.omitted).toBe(0);
    // A neighbour with no adjacency entry is walked as a leaf rather than throwing mid-walk.
    const leaf = joinPathsOf(
      schema,
      ['orders', 'regions'],
      {
        ...dangling,
        adjacency: new Map([
          ['orders', ['mystery']],
          ['mystery', ['regions']],
          ['regions', []],
          ['customers', []],
          ['products', []],
        ]),
      },
    );
    expect(leaf.lines).toEqual([]);
    expect(leaf.omitted).toBe(1);
  });

  it('breaks a path tie by card order, not by adjacency insertion order', () => {
    const card: SchemaTable[] = [
      { table: 'orders', columns: [{ name: 'order_id', type: 'INTEGER' }] },
      { table: 'alpha', columns: [{ name: 'alpha_id', type: 'INTEGER' }] },
      { table: 'beta', columns: [{ name: 'beta_id', type: 'INTEGER' }] },
      { table: 'regions', columns: [{ name: 'region_id', type: 'INTEGER' }] },
    ];
    const forward = graphOf({
      orders: ['alpha', 'beta'],
      alpha: ['orders', 'regions'],
      beta: ['orders', 'regions'],
      regions: ['alpha', 'beta'],
    });
    const reversed = graphOf({
      regions: ['beta', 'alpha'],
      beta: ['regions', 'orders'],
      alpha: ['regions', 'orders'],
      orders: ['beta', 'alpha'],
    });
    expect(joinPathsOf(card, ['orders', 'regions'], forward).lines).toEqual(['orders -> alpha -> regions']);
    expect(joinPathsOf(card, ['orders', 'regions'], reversed).lines).toEqual(['orders -> alpha -> regions']);
  });

  it('names the case where one seed reaches another only through a seed already connected', () => {
    // orders is connected to customers; regions attaches through customers, which is a seed the
    // tree already carries, so the second line starts at customers rather than repeating orders.
    const outcome = joinPathsOf(schema, ['orders', 'customers', 'regions'], line);
    expect(outcome.lines).toEqual(['orders -> customers', 'customers -> regions']);
  });

  it('derives seeds from the question with the table recaller and renders the heading', () => {
    const outcome = joinPathHint({ schema, question: 'How many orders and customers are there?', graph: line });
    expect(outcome.seeds).toEqual(['orders', 'customers']);
    expect(outcome.text).toBe(`${JOIN_PATH_HEADING}\norders -> customers`);
    expect(JOIN_PATH_HEADING.length).toBeGreaterThan(20);
  });

  it('returns an empty text when the question names fewer than two tables', () => {
    const outcome = joinPathHint({ schema, question: 'How many orders are there?', graph: line });
    expect(outcome.lines).toEqual([]);
    expect(outcome.text).toBe('');
  });

  it('uses the caller\'s recaller set when one is supplied', () => {
    // The table recaller names two tables; the name-only set reads no column here, so it finds
    // no seed and does not invent one.
    const byTable = joinPathHint({ schema, question: 'How many orders and customers are there?', graph: line });
    const byName = joinPathHint({ schema, question: 'How many orders and customers are there?', graph: line, recallers: ['name'] });
    expect(byTable.text).not.toBe('');
    expect(byName.text).toBe('');
  });

  it('throws when the graph has no adjacency for a seed', () => {
    // A missing key is a graph that never saw the table; treating it as isolated would silently
    // drop the question rather than report a broken input.
    const broken = { ...line, adjacency: new Map<string, readonly string[]>() };
    expect(() => joinPathsOf(schema, ['orders', 'customers'], broken)).toThrow(/no adjacency|not in the graph/);
  });

  it('treats a table the graph lists as a neighbour but has no key for as a leaf', () => {
    const broken = {
      ...line,
      adjacency: new Map<string, readonly string[]>([
        ['orders', ['customers']],
        ['regions', ['customers']],
      ]),
    };
    const outcome = joinPathsOf(schema, ['orders', 'regions'], broken);
    expect(outcome.lines).toEqual([]);
    expect(outcome.omitted).toBe(1);
  });
});
