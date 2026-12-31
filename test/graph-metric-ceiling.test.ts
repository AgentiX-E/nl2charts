import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCeilingReport,
  CeilingError,
  ceilingFor,
  CYPHER_RULES,
  exclusionsOf,
  goldQueryOf,
  loadGoldQueries,
  main,
  parseArgs,
  runCli,
  SPARQL_RULES,
} from '../eval/graph/metric-ceiling.js';
import type { DatasetCeiling } from '../eval/graph/metric-ceiling.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nl2charts-metric-ceiling-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() ?? '', { recursive: true, force: true });
});

const CLEAN_CYPHER = 'MATCH (n:Company) RETURN n.name';
const CASE_CYPHER = 'MATCH (n:Company) WITH n, CASE WHEN n.x > 1 THEN 1 ELSE 0 END AS c RETURN c';
const CALL_CYPHER = 'CALL { MATCH (n:A) RETURN n UNION MATCH (n:B) RETURN n } RETURN n';
const ARITH_CYPHER = "MATCH (n:A {name: 'x'}), (m0:A {name: 'y'}) RETURN n.range_km - m0.range_km AS answer";
const UNWIND_CYPHER = 'MATCH (n:A)-[:R]->(m:B) UNWIND m.tags AS tag RETURN tag';

// The counts follow the released corpus: 2,348 questions, 502 excluded by the plan's grammar.
const CYPHER_QUERIES: readonly string[] = [
  ...Array.from({ length: 1846 }, () => CLEAN_CYPHER),
  ...Array.from({ length: 70 }, () => CASE_CYPHER),
  ...Array.from({ length: 127 }, () => ARITH_CYPHER),
  ...Array.from({ length: 37 }, () => UNWIND_CYPHER),
  ...Array.from({ length: 268 }, () => CALL_CYPHER),
];

const CLEAN_SPARQL = 'SELECT ?x WHERE { ?x a :singer . ?x :singer#name ?n }';
const MINUS_SPARQL = 'SELECT ?x WHERE { ?x a :singer . MINUS { ?x :singer#name "x" } }';
const NOT_EXISTS_SPARQL = 'SELECT ?x WHERE { ?x a :singer . FILTER NOT EXISTS { ?x :singer#name "x" } }';
const SUBQUERY_SPARQL = 'SELECT ?x WHERE { { SELECT ?x WHERE { ?x a :singer } } }';

// 1,034 questions, 194 excluded (840 expressible).
const SPARQL_QUERIES: readonly string[] = [
  ...Array.from({ length: 840 }, () => CLEAN_SPARQL),
  ...Array.from({ length: 29 }, () => MINUS_SPARQL),
  ...Array.from({ length: 46 }, () => NOT_EXISTS_SPARQL),
  ...Array.from({ length: 119 }, () => SUBQUERY_SPARQL),
];

describe('gold query loading', () => {
  it('reads the gold text from either released corpus shape', () => {
    expect(goldQueryOf({ gold_cypher: 'MATCH (n) RETURN n' }, 'p', 0)).toBe('MATCH (n) RETURN n');
    expect(goldQueryOf({ query: 'SELECT * WHERE { ?s ?p ?o }' }, 'p', 1)).toBe('SELECT * WHERE { ?s ?p ?o }');
  });

  it('refuses a malformed entry with its position', () => {
    expect(() => goldQueryOf(null, 'p', 0)).toThrow('p: entry 0 is not an object');
    expect(() => goldQueryOf([], 'p', 0)).toThrow('p: entry 0 is not an object');
    expect(() => goldQueryOf({ query: '   ' }, 'p', 0)).toThrow('p: entry 0 has no gold query string');
    expect(() => goldQueryOf({ gold_cypher: 3 }, 'p', 0)).toThrow('p: entry 0 has no gold query string');
  });

  it('loads a list corpus and refuses anything else', () => {
    const dir = tempDir();
    const write = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, body);
      return path;
    };
    expect(loadGoldQueries(write('a.json', JSON.stringify([{ gold_cypher: 'MATCH (n) RETURN n' }])))).toEqual(['MATCH (n) RETURN n']);
    expect(() => loadGoldQueries(write('missing.json', 'not json'))).toThrow('not JSON');
    expect(() => loadGoldQueries(write('obj.json', '{}'))).toThrow('expected a list of questions');
    expect(() => loadGoldQueries(write('empty.json', '[]'))).toThrow('a corpus with no questions has no ceiling');
  });
});

describe('the structural ceiling', () => {
  it('names every exclusion rule a gold query trips', () => {
    expect(exclusionsOf(CLEAN_CYPHER, CYPHER_RULES)).toEqual([]);
    expect(exclusionsOf(CASE_CYPHER, CYPHER_RULES)).toEqual(['CASE expression']);
    expect(exclusionsOf(CALL_CYPHER, CYPHER_RULES)).toEqual(['CALL subquery']);
    expect(exclusionsOf(ARITH_CYPHER, CYPHER_RULES)).toEqual(['entity-to-entity arithmetic or comparison']);
    expect(exclusionsOf(UNWIND_CYPHER, CYPHER_RULES)).toEqual(['UNWIND']);
    expect(exclusionsOf('MATCH (n:A) MATCH (n)-[:R*1..3]->(m:B) RETURN n.name', CYPHER_RULES)).toEqual(['variable-length path']);
    expect(exclusionsOf('MATCH (n:A) RETURN collect(n.name)', CYPHER_RULES)).toEqual(['list comprehension or collect']);
    expect(exclusionsOf('MATCH (n:A) RETURN size(n.tags)', CYPHER_RULES)).toEqual(['list function']);
    expect(exclusionsOf(MINUS_SPARQL, SPARQL_RULES)).toEqual(['MINUS']);
    expect(exclusionsOf(NOT_EXISTS_SPARQL, SPARQL_RULES)).toEqual(['NOT EXISTS anti-join']);
    expect(exclusionsOf(SUBQUERY_SPARQL, SPARQL_RULES)).toEqual(['nested SELECT subquery']);
    expect(exclusionsOf(CLEAN_SPARQL, SPARQL_RULES)).toEqual([]);
    // A query that trips two rules is one excluded question counted under both rule names.
    expect(exclusionsOf("MATCH (n:A) CALL { MATCH (m:B) RETURN m } WITH CASE WHEN 1 THEN 1 END AS c RETURN c", CYPHER_RULES)).toEqual([
      'CASE expression',
      'CALL subquery',
    ]);
  });

  it('computes CypherBench: 1,846 of 2,348 expressible, short of the direct arm and its bar', () => {
    const ceiling = ceilingFor('cypherbench', CYPHER_QUERIES, CYPHER_RULES);
    expect(ceiling.total).toBe(2348);
    expect(ceiling.directCorrect).toBe(2109);
    expect(ceiling.directPercent).toBe(89.8211);
    expect(ceiling.barFixes).toBe(24);
    expect(ceiling.directPlusBar).toBe(2133);
    expect(ceiling.excludedTotal).toBe(502);
    expect(ceiling.expressible).toBe(1846);
    expect(ceiling.expressiblePercent).toBe(78.6201);
    expect(ceiling.excludedByRule).toEqual({
      'variable-length path': 0,
      'CASE expression': 70,
      'entity-to-entity arithmetic or comparison': 127,
      'list comprehension or collect': 0,
      'list function': 0,
      UNWIND: 37,
      'CALL subquery': 268,
    });
    expect(ceiling.ceilingClearsBar).toBe(false);
    expect(ceiling.gapToBar).toBe(1846 - 2133);
  });

  it('computes Spider4SPARQL: 840 of 1,034 expressible, above the 700-question bar', () => {
    const ceiling = ceilingFor('spider4sparql', SPARQL_QUERIES, SPARQL_RULES);
    expect(ceiling.total).toBe(1034);
    expect(ceiling.directCorrect).toBe(689);
    expect(ceiling.directPercent).toBe(66.6344);
    expect(ceiling.barFixes).toBe(11);
    expect(ceiling.directPlusBar).toBe(700);
    expect(ceiling.excludedTotal).toBe(194);
    expect(ceiling.expressible).toBe(840);
    expect(ceiling.excludedByRule).toEqual({ MINUS: 29, 'NOT EXISTS anti-join': 46, 'nested SELECT subquery': 119 });
    expect(ceiling.expressiblePercent).toBe(81.2379);
    expect(ceiling.ceilingClearsBar).toBe(true);
    expect(ceiling.gapToBar).toBe(140);
  });

  it('accepts another bar delta and recomputes the required fixes from the denominator', () => {
    const ceiling = ceilingFor('spider4sparql', SPARQL_QUERIES, SPARQL_RULES, 20);
    expect(ceiling.minDeltaPp).toBe(20);
    expect(ceiling.barFixes).toBe(207);
    expect(ceiling.directPlusBar).toBe(896);
    expect(ceiling.ceilingClearsBar).toBe(false);
    expect(ceiling.gapToBar).toBe(840 - 896);
  });

  it('refuses a corpus whose length disagrees with the released denominator', () => {
    expect(() => ceilingFor('cypherbench', CYPHER_QUERIES.slice(0, 10), CYPHER_RULES)).toThrow('corpus has 10 questions, expected 2348');
  });

  it('combines the datasets into a decision and states the reason for each shape', () => {
    const cypher = ceilingFor('cypherbench', CYPHER_QUERIES, CYPHER_RULES);
    const sparql = ceilingFor('spider4sparql', SPARQL_QUERIES, SPARQL_RULES);
    expect(() => buildCeilingReport([], 1)).toThrow(CeilingError);

    const both = buildCeilingReport([cypher, sparql], 1);
    expect(both.decision).toBe('candidate');
    expect(both.reason).toContain('structural ceiling clears on spider4sparql');
    expect(both.reason).toContain('CypherBench ceiling 1846/2348');
    expect(both.reason).toContain('Spider4SPARQL ceiling 840/1034');

    const onlyCypher = buildCeilingReport([cypher], 1);
    expect(onlyCypher.decision).toBe('close-slot');
    expect(onlyCypher.reason).toContain('no dataset clears its direct-generation bar');
    expect(onlyCypher.reason).toContain('CypherBench ceiling');

    const onlySparql = buildCeilingReport([sparql], 1);
    expect(onlySparql.reason).toContain('Spider4SPARQL ceiling');
    expect(onlySparql.reason).not.toContain('CypherBench');
  });
});

describe('the command line', () => {
  it('parses the corpora, output and optional delta', () => {
    expect(parseArgs(['--cypher', 'c.json', '--out', 'r.json'])).toEqual({ cypher: 'c.json', out: 'r.json', minDeltaPp: 1 });
    expect(parseArgs(['--sparql', 's.json', '--out', 'r.json', '--min-delta-pp', '2'])).toEqual({
      sparql: 's.json',
      out: 'r.json',
      minDeltaPp: 2,
    });
    expect(parseArgs(['--cypher', 'c.json', '--sparql', 's.json', '--out', 'r.json'])).toEqual({
      cypher: 'c.json',
      sparql: 's.json',
      out: 'r.json',
      minDeltaPp: 1,
    });
  });

  it('refuses malformed options before reading any file', () => {
    expect(() => parseArgs(['--nope', 'x'])).toThrow('unknown option --nope');
    expect(() => parseArgs(['--cypher'])).toThrow('--cypher needs a value');
    expect(() => parseArgs(['--cypher', '--out', 'r.json'])).toThrow('--cypher needs a value');
    expect(() => parseArgs(['--cypher', 'c.json'])).toThrow('--out is required');
    expect(() => parseArgs(['--out', 'r.json'])).toThrow('at least one of --cypher or --sparql is required');
    expect(() => parseArgs(['--cypher', 'c.json', '--out', 'r.json', '--min-delta-pp', '0'])).toThrow('--min-delta-pp needs a positive number');
    expect(() => parseArgs(['--cypher', 'c.json', '--out', 'r.json', '--min-delta-pp', 'x'])).toThrow('--min-delta-pp needs a positive number');
  });

  it('writes the report for one corpus and for both', () => {
    const dir = tempDir();
    const cypherPath = join(dir, 'cypher.json');
    const sparqlPath = join(dir, 'sparql.json');
    writeFileSync(cypherPath, JSON.stringify(CYPHER_QUERIES.map((gold_cypher) => ({ gold_cypher }))));
    writeFileSync(sparqlPath, JSON.stringify(SPARQL_QUERIES.map((query) => ({ query }))));
    const lines: string[] = [];
    const out = join(dir, 'nested', 'report.json');
    expect(runCli(['--cypher', cypherPath, '--out', out], { log: (line) => lines.push(line) })).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { decision: string; datasets: DatasetCeiling[] };
    expect(report.decision).toBe('close-slot');
    expect(report.datasets.map((item) => item.dataset)).toEqual(['cypherbench']);
    expect(lines[0]).toContain('metric-target ceiling: close-slot');

    expect(runCli(['--sparql', sparqlPath, '--out', out], { log: () => undefined })).toBe(0);
    const sparqlOnly = JSON.parse(readFileSync(out, 'utf8')) as { decision: string };
    expect(sparqlOnly.decision).toBe('candidate');

    expect(runCli(['--cypher', cypherPath, '--sparql', sparqlPath, '--out', out], { log: () => undefined })).toBe(0);
    const both = JSON.parse(readFileSync(out, 'utf8')) as { datasets: DatasetCeiling[] };
    expect(both.datasets).toHaveLength(2);
  });

  it('main delegates and the default log writes one line', () => {
    const dir = tempDir();
    const path = join(dir, 'cypher.json');
    writeFileSync(path, JSON.stringify(CYPHER_QUERIES.map((gold_cypher) => ({ gold_cypher }))));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(main(['--cypher', path, '--out', join(dir, 'r.json')])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain('metric-target ceiling: close-slot');
    } finally {
      spy.mockRestore();
    }
  });
});
