import { describe, expect, it } from 'vitest';
import {
  FIXED_SEMIRINGS,
  RESULT_KINDS,
  isImageKind,
  portShapeProblems,
  quoteCypherIdentifier,
} from '../src/graph.js';
import type { GraphDbPort, OntologyDbPort, ResultKind } from '../src/graph.js';
import {
  MARK_GROUPS,
  PRESENT_CONTRACT,
  isNumericFreeProps,
  markGroupsCoverAll,
} from '../src/present.js';
import { SERIES_TYPES } from '../src/ir.js';

describe('graph contract', () => {
  it('closes ResultKind over six shapes and renders exactly two as images', () => {
    expect(RESULT_KINDS).toEqual(['BOOLEAN', 'GRAPH', 'SCALAR', 'SERIES', 'TABLE', 'EMPTY']);
    const imaging = RESULT_KINDS.filter((kind: ResultKind) => isImageKind(kind));
    expect(imaging).toEqual(['GRAPH', 'SERIES']);
  });

  it('fixes three semirings by name', () => {
    expect(FIXED_SEMIRINGS).toEqual(['LOR_LAND', 'MIN_PLUS', 'PLUS_TIMES']);
  });

  it('accepts a well-formed cypher port', () => {
    const port: GraphDbPort = {
      name: 'local',
      schema: { name: 'g', labels: ['City'], relationshipTypes: ['IN'], properties: [] },
      cypher: async () => ({ form: 'rows', columns: [], rows: [] }),
    };
    expect(portShapeProblems(port)).toEqual([]);
  });

  it('accepts a well-formed sparql port', () => {
    const port: OntologyDbPort = {
      name: 'onto',
      schema: { name: 'o', classes: ['City'], predicates: [] },
      sparql: async () => ({ form: 'rows', columns: [], rows: [] }),
    };
    expect(portShapeProblems(port)).toEqual([]);
  });

  it('refuses a non-object port', () => {
    expect(portShapeProblems(null)).toEqual(['port is not an object']);
    expect(portShapeProblems('x')).toEqual(['port is not an object']);
  });

  it('names each missing member of a malformed port', () => {
    expect([...portShapeProblems({})].sort()).toEqual(['exactly one of cypher/sparql', 'name', 'schema']);
    // Both or neither is a refusal: a port must speak exactly one dialect.
    expect(portShapeProblems({ name: 'p', schema: {}, cypher: () => {}, sparql: () => {} })).toEqual([
      'exactly one of cypher/sparql',
    ]);
  });
});

describe('presentation port', () => {
  it('derives mark groups that cover every series type exactly once', () => {
    expect(markGroupsCoverAll()).toBe(true);
    expect(markGroupsCoverAll(SERIES_TYPES)).toBe(true);
    const flattened = Object.values(MARK_GROUPS).flat();
    expect(flattened.length).toBe(SERIES_TYPES.length);
    expect(new Set(flattened).size).toBe(SERIES_TYPES.length);
  });

  it('detects a series type that no group claims', () => {
    const withStranger = [...SERIES_TYPES, 'bar'] as unknown as typeof SERIES_TYPES;
    expect(markGroupsCoverAll(withStranger)).toBe(false);
  });

  it('freezes the port contract with the fields a host pins to', () => {
    expect(Object.keys(PRESENT_CONTRACT).sort()).toEqual([
      'actionPort',
      'chartPortKeys',
      'fieldTypes',
      'markGroups',
      'queryPortKeys',
      'themes',
    ]);
    expect(PRESENT_CONTRACT.themes).toEqual(['light', 'dark', 'print']);
    expect(PRESENT_CONTRACT.actionPort).toEqual(['navigate', 'submit', 'drilldown']);
  });

  it('lets a data-bearing card keep numbers only under encoding', () => {
    expect(isNumericFreeProps({ mark: 'bar', encoding: [1, 2, 3], title: 'x' })).toBe(true);
    expect(isNumericFreeProps({ mark: 'bar', data: [1, 2, 3] })).toBe(false);
    expect(isNumericFreeProps({ mark: 'bar', values: [1, 2, 3] })).toBe(false);
    expect(isNumericFreeProps({ mark: 'bar', rows: [{ a: 1 }] })).toBe(true);
    expect(isNumericFreeProps({ mark: 'bar', nested: { deep: 9 } })).toBe(false);
  });

  it('treats a props bag with no data-bearing key as numeric-free', () => {
    expect(isNumericFreeProps({ title: 'x', count: 9 })).toBe(true);
  });
});

// A schema's vocabulary is data a caller wrote, and Cypher's grammar is fixed. The gap between the
// two is where round 289 started: a property called `order` — a perfectly ordinary column name —
// made `CREATE NODE TABLE City(id STRING, name STRING, order INT64, …)` a parser error, and nothing
// in the pipeline quoted it. Quoting is therefore not formatting: it is the step that lets a caller
// name their own data.
describe('quoteCypherIdentifier', () => {
  it('quotes an ordinary identifier', () => {
    expect(quoteCypherIdentifier('population')).toBe('`population`');
  });

  it('quotes a word the grammar reserves, which is the whole reason it exists', () => {
    // Unquoted, Kuzu answers `order` with "Parser exception: mismatched input 'order' expecting
    // PRIMARY"; the reparsed statement is a different statement, not a rejected one.
    expect(quoteCypherIdentifier('order')).toBe('`order`');
    expect(quoteCypherIdentifier('match')).toBe('`match`');
  });

  it('keeps non-ASCII identifiers intact, because a caller may name a column in their language', () => {
    expect(quoteCypherIdentifier('城市')).toBe('`城市`');
  });

  it('refuses an empty identifier instead of emitting two backticks', () => {
    expect(() => quoteCypherIdentifier('')).toThrow(/identifier cannot be empty/);
  });

  it('refuses a backtick inside an identifier, because Kuzu has no escape for it', () => {
    // Measured: `Weird``Name` does not mean "the name Weird`Name" — Kuzu creates a table whose name
    // is the eight characters `Weird``Name`. Emitting a quoter for it would be emitting a name the
    // caller did not write, which is worse than refusing.
    expect(() => quoteCypherIdentifier('Weird`Name')).toThrow(/backtick/);
  });
});
