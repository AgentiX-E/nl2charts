import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CLOSED_BUCKET_LEVERS,
  SPARQL_NET_WIN_BAR,
  STRUCTURE_AXES,
  STRUCTURE_CANDIDATE_IDS,
  STRUCTURE_FEATURES,
  analyseStructure,
  answersOf,
  assignmentsOf,
  dropCountDistinct,
  limitFromSuperlative,
  main,
  parseArgs,
  priceStructureCandidate,
  structureFeatures,
  structureVerdictOf,
  yearBoundaryFilter,
} from '../eval/text2sparql/structure.js';
import type { AnswerRow, StructureCandidatePrice } from '../eval/text2sparql/structure.js';

describe('structureFeatures — structural features of a SPARQL statement', () => {
  it('detects every feature individually', () => {
    expect(structureFeatures('SELECT ?x WHERE { ?x a <http://e/x> . }')).toMatchObject({ 'class-assertion': true, aggregate: false });
    expect(structureFeatures('SELECT ?x WHERE { ?x a ont:Thing . }')).toMatchObject({ 'class-assertion': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a :Thing . }')).toMatchObject({ 'class-assertion': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x rdf:type <http://e/x> . }')).toMatchObject({ 'class-assertion': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <http://e/p> ?y . }')).toMatchObject({ 'class-assertion': false });
    expect(structureFeatures('SELECT (COUNT(?x) AS ?c) WHERE { ?x a <x> . }')).toMatchObject({ aggregate: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . } GROUP BY ?x')).toMatchObject({ 'group-by': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . } ORDER BY ?x')).toMatchObject({ 'order-by': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . } LIMIT 3')).toMatchObject({ limit: true });
    expect(structureFeatures('SELECT DISTINCT ?x WHERE { ?x a <x> . }')).toMatchObject({ distinct: true });
    expect(structureFeatures('SELECT (COUNT(DISTINCT ?x) AS ?c) WHERE { ?x a <x> . }')).toMatchObject({ 'count-distinct': true, distinct: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . FILTER(?x = 1) }')).toMatchObject({ filter: true });
    expect(structureFeatures('SELECT ?x WHERE { { SELECT ?x WHERE { ?x a <x> . } } }')).toMatchObject({ subquery: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . } UNION { ?x a <y> . }')).toMatchObject({ union: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . OPTIONAL { ?x <p> ?y . } }')).toMatchObject({ optional: true });
    expect(structureFeatures('PREFIX p: <http://e/>\nSELECT ?x WHERE { ?x a <x> . }')).toMatchObject({ prefix: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> "a"@en . }')).toMatchObject({ 'language-tag': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> ?y . FILTER(LANG(?y) = "en") }')).toMatchObject({ 'language-tag': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x rdfs:label ?l . }')).toMatchObject({ label: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <label> ?l . }')).toMatchObject({ label: true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> ?y . FILTER(YEAR(?y) = 2014) }')).toMatchObject({ 'year-function': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> "2014-01-01"^^xsd:date . }')).toMatchObject({ 'year-function': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x a <x> . }')).toMatchObject({ 'language-tag': false, label: false, 'year-function': false });
    // A variable named like a function must not be read as a call.
    expect(structureFeatures('SELECT ?year (AVG(?weight) AS ?avg) WHERE { ?c <year> ?year . }')).toMatchObject({
      'year-function': false,
      aggregate: true,
    });
    expect(structureFeatures('SELECT ?min (X(?min) AS ?v) WHERE { ?x <p> ?min . }')).toMatchObject({ aggregate: false });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> ?label . FILTER(LANG(?label) = "en") }')).toMatchObject({ label: false, 'language-tag': true });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> ?label . FILTER(?label = 1) }')).toMatchObject({ label: false });
    expect(structureFeatures('SELECT ?distinct WHERE { ?x <p> ?distinct . }')).toMatchObject({ distinct: false });
    expect(structureFeatures('SELECT ?x WHERE { ?x <p> ?count . }')).toMatchObject({ aggregate: false, 'count-distinct': false });
  });
});

describe('closed-form structural rewrites', () => {
  it('adds LIMIT 1 to a superlative question without limit, grouping or aggregate', () => {
    const statement = 'SELECT ?name WHERE { ?s a <x> . ?s <name> ?name . }';
    expect(limitFromSuperlative(statement, 'Show the youngest singer')).toBe(`${statement} LIMIT 1`);
    expect(limitFromSuperlative(`${statement} LIMIT 1`, 'Show the youngest singer')).toBeUndefined();
    expect(limitFromSuperlative(`${statement} GROUP BY ?name`, 'Show the youngest singer')).toBeUndefined();
    expect(limitFromSuperlative('SELECT (COUNT(?s) AS ?c) WHERE { ?s a <x> . }', 'Show the youngest singer')).toBeUndefined();
    expect(limitFromSuperlative(statement, 'Show every singer')).toBeUndefined();
  });

  it('drops DISTINCT inside COUNT(DISTINCT ...)', () => {
    expect(dropCountDistinct('SELECT (COUNT(DISTINCT ?x) AS ?c) WHERE { ?x a <x> . }')).toBe('SELECT (COUNT(?x) AS ?c) WHERE { ?x a <x> . }');
    expect(dropCountDistinct('SELECT (count(distinct ?x) AS ?c) WHERE { ?x a <x> . }')).toBe('SELECT (COUNT(?x) AS ?c) WHERE { ?x a <x> . }');
    expect(dropCountDistinct('SELECT (COUNT(?x) AS ?c) WHERE { ?x a <x> . }')).toBeUndefined();
  });

  it('rewrites a YEAR equality filter into date boundaries', () => {
    expect(yearBoundaryFilter('SELECT ?x WHERE { ?x a <x> . FILTER(YEAR(?year) = 2014) }')).toBe(
      'SELECT ?x WHERE { ?x a <x> . FILTER(?year >= "2014-01-01"^^xsd:date && ?year <= "2014-12-31"^^xsd:date) }',
    );
    expect(yearBoundaryFilter('SELECT ?x WHERE { ?x a <x> . FILTER(?year = 2014) }')).toBeUndefined();
  });
});

describe('answersOf and assignmentsOf — frozen artifact parsing', () => {
  it('projects answer rows and fills missing fields', () => {
    const rows = answersOf([
      { index: 1, natural_language_question: 'q', predicted_sparql: 'SELECT ?x WHERE { ?x a <x> . }' },
      { index: 2 },
      'not-an-object',
    ]);
    expect(rows).toEqual([
      { index: 1, question: 'q', statement: 'SELECT ?x WHERE { ?x a <x> . }' },
      { index: 2, question: '', statement: '' },
      { index: Number.NaN, question: '', statement: '' },
    ]);
    expect(() => answersOf({})).toThrow('not a list');
  });

  it('parses assignment pairs and ignores malformed entries', () => {
    const map = assignmentsOf({ assignments: [[1, 'equal'], [2, 'values-differ'], [3], ['x', 4], 'bad'] });
    expect(map.get(1)).toBe('equal');
    expect(map.get(2)).toBe('values-differ');
    expect(map.has(3)).toBe(false);
    expect(map.size).toBe(2);
    expect(() => assignmentsOf(null)).toThrow('no assignments');
    expect(() => assignmentsOf({})).toThrow('no assignments');
  });
});

function row(index: number, question: string, statement: string): AnswerRow {
  return { index, question, statement };
}

function price(candidate: StructureCandidatePrice['candidate'], net: number): StructureCandidatePrice {
  return {
    candidate,
    mechanism: 'm',
    touchedFailures: net,
    lossRisk: 0,
    netCeiling: net,
    bar: SPARQL_NET_WIN_BAR,
    clearsBar: net >= SPARQL_NET_WIN_BAR,
  };
}

describe('priceStructureCandidate — syntax loss risk', () => {
  it('counts failing touches and equal loss risk separately', () => {
    const answers = [
      row(1, 'q', 'SELECT (COUNT(DISTINCT ?x) AS ?c) WHERE { ?x a <x> . }'),
      row(2, 'q', 'SELECT (COUNT(DISTINCT ?y) AS ?c) WHERE { ?y a <y> . }'),
      row(3, 'q', 'SELECT ?x WHERE { ?x a <x> . }'),
    ];
    const assignments = new Map<number, string>([[1, 'equal'], [2, 'values-differ'], [3, 'equal']]);
    const priced = priceStructureCandidate('drop-count-distinct', answers, assignments);
    expect(priced).toMatchObject({
      candidate: 'drop-count-distinct',
      touchedFailures: 1,
      lossRisk: 1,
      netCeiling: 0,
      bar: SPARQL_NET_WIN_BAR,
      clearsBar: false,
    });
    expect(priced.mechanism).toContain('COUNT');
  });

  it('prices the superlative and year rules through the same interface', () => {
    const answers = [
      row(1, 'Show the youngest singer', 'SELECT ?name WHERE { ?s a <x> . }'),
      row(2, 'Count in 2014', 'SELECT ?x WHERE { ?x a <x> . FILTER(YEAR(?year) = 2014) }'),
    ];
    const assignments = new Map<number, string>([[1, 'values-differ'], [2, 'row-count-differs']]);
    expect(priceStructureCandidate('limit-from-superlative', answers, assignments)).toMatchObject({ touchedFailures: 1, lossRisk: 0 });
    expect(priceStructureCandidate('year-boundary-filter', answers, assignments)).toMatchObject({ touchedFailures: 1, lossRisk: 0 });
  });
});

describe('structureVerdictOf — unique candidate bar', () => {
  it('pre-registers a unique candidate, retires several or none, and honours an explicit bar', () => {
    expect(structureVerdictOf([price('drop-count-distinct', SPARQL_NET_WIN_BAR), price('limit-from-superlative', 2)])).toEqual({
      action: 'preregister',
      candidate: 'drop-count-distinct',
      reason: expect.stringContaining('Only drop-count-distinct'),
    });
    expect(structureVerdictOf([price('drop-count-distinct', SPARQL_NET_WIN_BAR), price('limit-from-superlative', 12)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('More than one'),
    });
    expect(structureVerdictOf([price('drop-count-distinct', 1)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('No gold-free'),
    });
    expect(structureVerdictOf([price('drop-count-distinct', 5)], 5).candidate).toBe('drop-count-distinct');
  });
});

describe('analyseStructure — census over answers and assignments', () => {
  it('counts features, axes, buckets and unmapped failures', () => {
    const answers = [
      row(1, 'q1', 'PREFIX p: <http://e/>\nSELECT DISTINCT ?x WHERE { ?x a <x> . } ORDER BY ?x LIMIT 2'),
      row(2, 'q2', 'SELECT ?x WHERE { { SELECT ?x WHERE { ?x a <x> . } } UNION { ?x <p> "a"@en . OPTIONAL { ?x rdfs:label ?l . } FILTER(YEAR(?y) = 2014) } }'),
      row(3, 'q3', 'SELECT (COUNT(DISTINCT ?x) AS ?c) WHERE { ?x <p> ?v . }'),
      row(4, 'q4', 'SELECT ?x WHERE { ?x a <x> . }'),
    ];
    const assignments = new Map<number, string>([
      [1, 'equal'],
      [2, 'values-differ'],
      [3, 'unknown-bucket'],
    ]);
    const report = analyseStructure(answers, assignments);
    expect(report.questions).toBe(4);
    expect(report.equal).toBe(1);
    expect(report.failing).toBe(3);
    expect(report.mappedFailures).toBe(1);
    expect(report.unmappedFailures).toBe(2);
    expect(report.buckets).toEqual({ 'values-differ': 1, 'unknown-bucket': 1, unassigned: 1 });
    expect(report.features.prefix).toEqual({ failing: 0, equal: 1 });
    expect(report.features['language-tag']).toEqual({ failing: 1, equal: 0 });
    expect(report.features['class-assertion']).toEqual({ failing: 2, equal: 1 });
    expect(report.axes['missing-class-assertion']).toEqual({ failing: 1, equal: 0 });
    expect(report.axes.label).toEqual({ failing: 1, equal: 0 });
    expect(report.axes.aggregate).toEqual({ failing: 1, equal: 0 });
    expect(report.axes.distinct).toEqual({ failing: 1, equal: 1 });
    expect(report.axes.subquery).toEqual({ failing: 1, equal: 0 });
    expect(report.axes.union).toEqual({ failing: 1, equal: 0 });
    expect(report.axes['prefix-language']).toEqual({ failing: 1, equal: 1 });
    expect(report.axes['order-limit']).toEqual({ failing: 0, equal: 1 });
    expect(report.axes['date-filter']).toEqual({ failing: 1, equal: 0 });
    expect(report.axes.optional).toEqual({ failing: 1, equal: 0 });
    expect(report.closedLevers).toEqual([...new Set(Object.values(CLOSED_BUCKET_LEVERS))].sort());
    expect(report.candidates).toHaveLength(STRUCTURE_CANDIDATE_IDS.length);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(Object.keys(report.features)).toEqual([...STRUCTURE_FEATURES]);
    expect(Object.keys(report.axes)).toEqual([...STRUCTURE_AXES]);
  });
});

describe('parseArgs and main — the command line', () => {
  it('parses the three flags and refuses bad or missing ones', () => {
    expect(parseArgs(['--answers', 'a.json', '--failures', 'f.json', '--out', 'o.json'])).toEqual({
      answers: 'a.json', failures: 'f.json', out: 'o.json',
    });
    expect(() => parseArgs(['--bad', 'x'])).toThrow('bad argument');
    expect(() => parseArgs(['--failures', 'f.json', '--out', 'o.json'])).toThrow('--answers');
    expect(() => parseArgs(['--answers', 'a.json', '--out', 'o.json'])).toThrow('--failures');
    expect(() => parseArgs(['--answers', 'a.json', '--failures', 'f.json'])).toThrow('--out');
  });

  it('writes the census and logs features, candidates and a null verdict candidate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-structure-main-'));
    const answers = join(dir, 'answers.json');
    const failures = join(dir, 'failures.json');
    const out = join(dir, 'out.json');
    writeFileSync(answers, JSON.stringify([
      { index: 1, natural_language_question: 'q', predicted_sparql: 'SELECT ?x WHERE { ?x a <x> . }' },
      { index: 2, natural_language_question: 'q', predicted_sparql: 'SELECT ?x WHERE { ?x <p> ?v . }' },
    ]));
    writeFileSync(failures, JSON.stringify({ assignments: [[1, 'equal'], [2, 'values-differ']] }));
    const lines: string[] = [];
    expect(main(['--answers', answers, '--failures', failures, '--out', out], (line) => lines.push(line))).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { failing: number; verdict: { action: string } };
    expect(report.failing).toBe(1);
    expect(lines[0]).toContain('1 of 2 failed');
    expect(lines.some((line) => line.startsWith('feature class-assertion:'))).toBe(true);
    expect(lines.some((line) => line.includes('candidate drop-count-distinct'))).toBe(true);
    expect(lines.at(-1)).toContain('candidate null');
  });

  it('logs a pre-registered candidate name when one clears the bar', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-structure-pre-'));
    const answers = join(dir, 'answers.json');
    const failures = join(dir, 'failures.json');
    const out = join(dir, 'out.json');
    const rows = Array.from({ length: SPARQL_NET_WIN_BAR }, (_unused, index) => ({
      index: index + 1,
      natural_language_question: 'q',
      predicted_sparql: 'SELECT (COUNT(DISTINCT ?x) AS ?c) WHERE { ?x a <x> . }',
    }));
    writeFileSync(answers, JSON.stringify(rows));
    writeFileSync(failures, JSON.stringify({ assignments: rows.map((one) => [one.index, 'values-differ']) }));
    const lines: string[] = [];
    expect(main(['--answers', answers, '--failures', failures, '--out', out], (line) => lines.push(line))).toBe(0);
    expect(lines.at(-1)).toContain('verdict: preregister; candidate drop-count-distinct');
  });

  it('runs with the default logger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-structure-log-'));
    const answers = join(dir, 'answers.json');
    const failures = join(dir, 'failures.json');
    const out = join(dir, 'out.json');
    writeFileSync(answers, JSON.stringify([{ index: 1, natural_language_question: 'q', predicted_sparql: 'SELECT ?x WHERE { ?x a <x> . }' }]));
    writeFileSync(failures, JSON.stringify({ assignments: [[1, 'equal']] }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--answers', answers, '--failures', failures, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
