import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  CONSTANT_FAMILIES,
  CONSTANT_LOCATIONS,
  CONSTANT_TYPES,
  COMBINED_CANDIDATE,
  canonicalLiteralEdit,
  constantFamiliesOfCase,
  constantLocationOf,
  constantTypeOf,
  constantVerdictOf,
  datePropertiesOf,
  formatCeiling,
  literalMismatches,
  main,
  parseArgs,
  yearMatchesGold,
  yearTriggersOf,
  analyseConstantHeadroom,
} from '../eval/graph/constant-headroom.js';
import type { ConstantFamilyCeiling } from '../eval/graph/constant-headroom.js';
import { HEADROOM_GRAPHS } from '../eval/graph/clause-headroom.js';

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'constant-headroom-'));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  void dirs;
});

describe('constant types', () => {
  it('classifies years, numbers, booleans, dates and strings', () => {
    expect(constantTypeOf('1973')).toBe('year');
    expect(constantTypeOf('-12.5')).toBe('number');
    expect(constantTypeOf('TRUE')).toBe('boolean');
    expect(constantTypeOf('2017-09-29')).toBe('date');
    expect(constantTypeOf('action film')).toBe('string');
  });
});

describe('schema date properties', () => {
  it('collects date properties from entities and relations, sorted and deduplicated', () => {
    const schema = JSON.stringify({
      entities: [{ properties: { date_of_birth: 'date', name: 'str' } }, { properties: { date_of_birth: 'date' } }],
      relations: [{ properties: { start_date: 'date', year: 'int' } }],
    });
    expect(datePropertiesOf(schema)).toEqual(['date_of_birth', 'start_date']);
    expect(datePropertiesOf(JSON.stringify({ entities: [], relations: [] }))).toEqual([]);
  });
});

describe('canonical literal edits', () => {
  it('strips River and Lake conventions in geography', () => {
    expect(canonicalLiteralEdit('geography', 'Natara River', 'q')).toEqual({ family: 'river-strip', replacement: 'Natara' });
    expect(canonicalLiteralEdit('geography', 'Lake Teletskoe', 'q')).toEqual({ family: 'lake-strip', replacement: 'Teletskoe' });
    expect(canonicalLiteralEdit('geography', 'Natara', 'q')).toBeUndefined();
    expect(canonicalLiteralEdit('geography', 'Teletskoe', 'q')).toBeUndefined();
  });

  it('appends Ocean only when the question names an ocean and the literal is an ocean name', () => {
    expect(canonicalLiteralEdit('geography', 'Pacific', 'Which rivers flow into the Pacific Ocean?')).toEqual({
      family: 'ocean-suffix', replacement: 'Pacific Ocean',
    });
    expect(canonicalLiteralEdit('geography', 'Pacific', 'which rivers')).toBeUndefined();
    expect(canonicalLiteralEdit('geography', 'Atlantis', 'the ocean')).toBeUndefined();
  });

  it('appends film, universe and industry suffixes when the question uses the long form', () => {
    expect(canonicalLiteralEdit('movie', 'action', 'names of action films')).toEqual({
      family: 'genre-film-suffix', replacement: 'action film',
    });
    expect(canonicalLiteralEdit('movie', 'action film', 'action films')).toBeUndefined();
    expect(canonicalLiteralEdit('fictional_character', 'Future Diary', 'from the Future Diary universe')).toEqual({
      family: 'universe-suffix', replacement: 'Future Diary universe',
    });
    expect(canonicalLiteralEdit('fictional_character', 'Future Diary universe', 'universe')).toBeUndefined();
    expect(canonicalLiteralEdit('company', 'jewelry', 'the jewelry industry')).toEqual({
      family: 'industry-suffix', replacement: 'jewelry industry',
    });
    expect(canonicalLiteralEdit('company', 'jewelry industry', 'industry')).toBeUndefined();
  });

  it('expands United States and refuses unrelated literals or graphs', () => {
    expect(canonicalLiteralEdit('movie', 'United States', 'films from the United States')).toEqual({
      family: 'country-suffix', replacement: 'United States of America',
    });
    expect(canonicalLiteralEdit('company', 'Canada', 'based in Canada')).toBeUndefined();
    expect(canonicalLiteralEdit('company', 'United States', 'based in the country')).toBeUndefined();
    expect(canonicalLiteralEdit('movie', 'action', 'war films')).toBeUndefined();
    expect(canonicalLiteralEdit('movie', 'action', 'action feature')).toBeUndefined();
    expect(canonicalLiteralEdit('movie', 'action film extra', 'action film extra')).toBeUndefined();
  });
});

describe('constant location', () => {
  it('locates literals in WHERE, patterns, projections, CASE branches and unknown positions', () => {
    expect(constantLocationOf("MATCH (n) WHERE n.name = 'x' RETURN n", 'x')).toBe('where');
    expect(constantLocationOf("MATCH (n:Label {name: 'x'}) RETURN n", 'x')).toBe('pattern');
    expect(constantLocationOf("MATCH (n) RETURN 'x' AS v", 'x')).toBe('projection');
    expect(constantLocationOf("MATCH (n) WHERE n.name = CASE WHEN n.a > 1 THEN 'x' ELSE 'y' END", 'x')).toBe('case');
    expect(constantLocationOf("MATCH (n) RETURN CASE WHEN n.a > 1 THEN 'x' END", 'x')).toBe('case');
    expect(constantLocationOf("MATCH (n) RETURN n WITH 'x' AS v", 'x')).toBe('projection');
    expect(constantLocationOf('MATCH (n) RETURN n', 'x')).toBe('other');
    expect(constantLocationOf("'x'", 'x')).toBe('other');
    expect(constantLocationOf("MATCH (n) CREATE (m {name: 'x'})", 'x')).toBe('pattern');
    expect(constantLocationOf("MATCH (n) MERGE (m {name: \"x\"})", 'x')).toBe('pattern');
  });
});

describe('literal mismatches and family matching', () => {
  it('reports extra and missing constants and ignores CAST type names', () => {
    expect(literalMismatches("RETURN 'a', 'b'", "RETURN 'b', 'c'")).toEqual({ extra: ['a'], missing: ['c'] });
    expect(literalMismatches("CAST(x, 'INT64') = 'b'", "= 'b'")).toEqual({ extra: [], missing: [] });
    expect(literalMismatches("RETURN 'A'", "RETURN 'a'")).toEqual({ extra: [], missing: [] });
    expect(literalMismatches("RETURN 'a'", "RETURN 'b'")).toEqual({ extra: ['a'], missing: ['b'] });
  });

  it('matches literal families and the date-year rewrite against the gold', () => {
    const dateProps = ['date_of_birth'];
    expect(constantFamiliesOfCase({
      graph: 'movie', question: 'action films', statement: "WHERE g.name = 'action'", gold: "{name: 'action film'}",
    }, dateProps)).toEqual(['genre-film-suffix']);
    expect(constantFamiliesOfCase({
      graph: 'politics', question: 'born after 1973',
      statement: "WHERE p.date_of_birth > '1973'", gold: 'WHERE n.date_of_birth.year > 1973',
    }, dateProps)).toEqual(['date-year-extract']);
    expect(constantFamiliesOfCase({
      graph: 'politics', question: 'born after 1973',
      statement: "WHERE p.date_of_birth > '1973'", gold: 'WHERE n.date_of_birth > 1973',
    }, dateProps)).toEqual([]);
    expect(constantFamiliesOfCase({
      graph: 'politics', question: 'q', statement: "WHERE 'x'", gold: "WHERE 'y'",
    }, dateProps)).toEqual([]);
  });

  it('recognises date-year triggers and whether the gold wrote the .year form', () => {
    expect(yearTriggersOf("WHERE p.date_of_birth < '1973'", ['date_of_birth'])).toEqual([
      { prop: 'date_of_birth', op: '<', year: '1973' },
    ]);
    expect(yearTriggersOf("WHERE p.date_of_birth < '1973'", [])).toEqual([]);
    expect(yearTriggersOf("WHERE p.name < '1973'", ['date_of_birth'])).toEqual([]);
    expect(yearMatchesGold('date_of_birth', '1973', 'WHERE n.date_of_birth.year < 1973')).toBe(true);
    expect(yearMatchesGold('date_of_birth', '1973', 'WHERE n.date_of_birth < 1973')).toBe(false);
  });
});

function writeFixture(): { readonly dir: string; readonly out: string } {
  const dir = scratch();
  const SCHEMA_DATE = JSON.stringify({
    entities: [
      { label: 'Company', properties: { founding_date: 'date', name: 'str' } },
      { label: 'Person', properties: { founding_date: 'date' } },
      { label: 'Country', properties: {} },
      { label: 'Industry', properties: {} },
    ],
    relations: [{ label: 'hasCEO', subj_label: 'Company', obj_label: 'Person', properties: { start_year: 'date' } }],
  });
  const SCHEMA_FLAT = JSON.stringify({ entities: [{ label: 'Thing', properties: {} }], relations: [] });
  const cases = [
    { graph: 'movie', qid: 'm1', nl_question: 'names of action films', gold_cypher: "MATCH (n:Movie)-[:hasGenre]->(g:Genre {name: 'action film'}) RETURN n.name", answer_json: '[]' },
    { graph: 'movie', qid: 'm2', nl_question: 'drama films', gold_cypher: "MATCH (n:Movie)-[:hasGenre]->(g:Genre {name: 'drama'}) RETURN n.name", answer_json: '[]' },
    { graph: 'movie', qid: 'm3', nl_question: 'q', gold_cypher: 'MATCH (n:Movie) RETURN n.name', answer_json: '[]' },
    { graph: 'geography', qid: 'g1', nl_question: 'Natara River', gold_cypher: "MATCH (n:River {name: 'Natara'}) RETURN n.name", answer_json: '[]' },
    { graph: 'geography', qid: 'g2', nl_question: 'Natara River', gold_cypher: "MATCH (n:River {name: 'Natara'}) RETURN n.name", answer_json: '[]' },
    { graph: 'geography', qid: 'g3', nl_question: 'Lake Teletskoe', gold_cypher: "MATCH (n:Lake {name: 'Teletskoe'}) RETURN n.name", answer_json: '[]' },
    { graph: 'geography', qid: 'g4', nl_question: 'Pacific Ocean', gold_cypher: "MATCH (n:Ocean {name: 'Pacific Ocean'}) RETURN n.name", answer_json: '[]' },
    { graph: 'fictional_character', qid: 'f1', nl_question: 'Future Diary universe', gold_cypher: "MATCH (u:FictionalUniverse {name: 'Future Diary universe'}) RETURN u.name", answer_json: '[]' },
    { graph: 'company', qid: 'c1', nl_question: 'jewelry industry', gold_cypher: "MATCH (i:Industry {name: 'jewelry industry'}) RETURN i.name", answer_json: '[]' },
    { graph: 'company', qid: 'c2', nl_question: 'born after 1982', gold_cypher: "MATCH (p:Person) WHERE p.founding_date.year < 1982 RETURN p.name", answer_json: '[]' },
    { graph: 'company', qid: 'c3', nl_question: 'q', gold_cypher: "MATCH (i:Industry {name: 'other'}) RETURN i.name", answer_json: '[]' },
    { graph: 'company', qid: 'c4', nl_question: 'q', gold_cypher: "MATCH (i:Industry {name: 'x'}) WITH DISTINCT i RETURN i.name", answer_json: '[]' },
    { graph: 'company', qid: 'c5', nl_question: 'born before 1970', gold_cypher: "MATCH (p:Person) WHERE p.founding_date.year < 1970 RETURN p.name", answer_json: '[]' },
    { graph: 'company', qid: 'c6', nl_question: 'from the United States', gold_cypher: "MATCH (n:Country {name: 'US'}) RETURN n.name", answer_json: '[]' },
    { graph: 'company', qid: 'c7', nl_question: 'plain question', gold_cypher: "MATCH (n:Country {name: 'x'}) RETURN n.name", answer_json: '[]' },
    { graph: 'company', qid: 'c8', nl_question: 'q', gold_cypher: "MATCH (p:Person) WHERE p.founding_date < 1971 RETURN p.name", answer_json: '[]' },
    { graph: 'company', qid: 'c9', nl_question: 'q', gold_cypher: "MATCH (n:Country {name: 'missing'}) RETURN n.name", answer_json: '[]' },
    ...HEADROOM_GRAPHS.filter((graph) => !['movie', 'geography', 'fictional_character', 'company'].includes(graph)).map((graph, index) => ({
      graph, qid: `flat-${String(index)}`, nl_question: 'What?', gold_cypher: 'MATCH (n:Thing) RETURN n.name', answer_json: '[]',
    })),
  ];
  writeFileSync(join(dir, 'test.json'), JSON.stringify(cases));
  for (const graph of HEADROOM_GRAPHS) {
    writeFileSync(join(dir, `${graph}_schema.json`), graph === 'company' ? SCHEMA_DATE : SCHEMA_FLAT);
  }
  const detailsByGraph: Record<string, { qid: string; outcome: string; statement?: string }[]> = {
    movie: [
      { qid: 'm1', outcome: 'failed', statement: "MATCH (n:Movie)-[:hasGenre]->(g:Genre) WHERE g.name = 'action' RETURN n.name" },
      { qid: 'm2', outcome: 'passed', statement: "MATCH (n:Movie)-[:hasGenre]->(g:Genre) WHERE g.name = 'drama' RETURN n.name" },
      { qid: 'm3', outcome: 'failed', statement: "MATCH (n:Movie) WHERE n.name = 'plain' RETURN n.name" },
    ],
    geography: [
      { qid: 'g1', outcome: 'failed', statement: "MATCH (n:River {name: 'Natara River'}) RETURN n.name" },
      { qid: 'g2', outcome: 'passed', statement: "MATCH (n:River {name: 'Natara River'}) RETURN n.name" },
      { qid: 'g3', outcome: 'failed', statement: "MATCH (n:Lake) WHERE n.name = 'Lake Teletskoe' RETURN n.name" },
      { qid: 'g4', outcome: 'failed', statement: "MATCH (n:Ocean) WHERE n.name = 'Pacific' RETURN n.name" },
    ],
    fictional_character: [
      { qid: 'f1', outcome: 'failed', statement: "MATCH (u:FictionalUniverse) WHERE u.name = 'Future Diary' RETURN u.name" },
    ],
    company: [
      { qid: 'c1', outcome: 'failed', statement: "MATCH (i:Industry) WHERE i.name = 'jewelry' RETURN i.name" },
      { qid: 'c2', outcome: 'failed', statement: "MATCH (p:Person) WHERE p.founding_date < '1982' RETURN p.name" },
      { qid: 'c3', outcome: 'failed', statement: "MATCH (i:Industry {name: 'wrong'}) RETURN i.name" },
      { qid: 'c4', outcome: 'failed', statement: "MATCH (i:Industry {name: 'x'}) RETURN i.name" },
      { qid: 'c5', outcome: 'passed', statement: "MATCH (p:Person) WHERE p.founding_date < '1970' RETURN p.name" },
      { qid: 'c6', outcome: 'passed', statement: "MATCH (n:Country {name: 'United States'}) RETURN n.name" },
      { qid: 'c7', outcome: 'passed', statement: "MATCH (n:Country {name: 'x'}) RETURN n.name" },
      { qid: 'c8', outcome: 'passed', statement: "MATCH (p:Person) WHERE p.founding_date < '1971' RETURN p.name" },
      { qid: 'c9', outcome: 'failed', statement: 'MATCH (n:Country) RETURN n.name' },
    ],
  };
  for (const graph of HEADROOM_GRAPHS) {
    const details = detailsByGraph[graph] ?? [{ qid: `flat-${String(HEADROOM_GRAPHS.filter((one) => !['movie', 'geography', 'fictional_character', 'company'].includes(one)).indexOf(graph))}`, outcome: 'passed', statement: 'MATCH (n:Thing) RETURN n.name' }];
    // One graph also carries a detail with no statement to exercise the skip branch.
    if (graph === 'nba') details.push({ qid: 'flat-extra', outcome: 'passed' } as { qid: string; outcome: string });
    writeFileSync(join(dir, `real-${graph}.json`), JSON.stringify({ graph, details }));
  }
  return { dir, out: join(dir, 'out', 'constant.json') };
}

describe('analyseConstantHeadroom — the seven-graph fixture', () => {
  it('classifies constants, prices every family with loss risk and returns the verdict', () => {
    const { dir } = writeFixture();
    const report = analyseConstantHeadroom(dir);
    expect(report.failures).toBe(10);
    expect(report.graphs.movie).toBe(2);
    expect(report.graphs.geography).toBe(3);
    expect(report.graphs.fictional_character).toBe(1);
    expect(report.graphs.company).toBe(4);
    expect(report.types.string).toBe(9);
    expect(report.types.year).toBe(1);
    expect(report.locations.where).toBe(7);
    expect(report.locations.pattern).toBe(2);
    expect(report.locations.other).toBe(1);
    expect(report.families['genre-film-suffix']).toBe(1);
    expect(report.families['river-strip']).toBe(1);
    expect(report.families['lake-strip']).toBe(1);
    expect(report.families['ocean-suffix']).toBe(1);
    expect(report.families['universe-suffix']).toBe(1);
    expect(report.families['industry-suffix']).toBe(1);
    expect(report.families['date-year-extract']).toBe(1);
    expect(report.families.other).toBe(3);
    expect(report.candidates.map((one) => one.id)).toEqual([...CONSTANT_FAMILIES, COMBINED_CANDIDATE]);
    const genre = report.candidates.find((one) => one.id === 'genre-film-suffix')!;
    expect(genre.gains).toBe(1);
    expect(genre.lossRisk).toBe(1);
    expect(genre.netCeiling).toBe(0);
    expect(genre.clearsBar).toBe(false);
    const river = report.candidates.find((one) => one.id === 'river-strip')!;
    expect(river.gains).toBe(1);
    expect(river.lossRisk).toBe(0);
    const year = report.candidates.find((one) => one.id === 'date-year-extract')!;
    expect(year.gains).toBe(1);
    expect(year.lossRisk).toBe(1);
    const country = report.candidates.find((one) => one.id === 'country-suffix')!;
    expect(country.gains).toBe(0);
    expect(country.lossRisk).toBe(1);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(report.cases).toHaveLength(10);
    expect(report.cases.find((one) => one.qid === 'c2')?.family).toBe('date-year-extract');
  });

  it('refuses a missing statement on a passed reading and a missing corpus question', () => {
    const { dir } = writeFixture();
    expect(analyseConstantHeadroom(dir).verdict.candidate).toBeNull();
    const corpus = JSON.parse(readFileSync(join(dir, 'test.json'), 'utf8')) as { graph: string; qid: string }[];
    const withoutNba = corpus.filter((one) => one.graph !== 'nba');
    writeFileSync(join(dir, 'test.json'), JSON.stringify(withoutNba));
    expect(() => analyseConstantHeadroom(dir)).toThrow('corpus holds no question');
  });
});

function ceiling(id: string, net: number, closedForm = true): ConstantFamilyCeiling {
  return {
    id,
    mechanism: 'm',
    closedForm,
    gains: Math.max(0, net),
    lossRisk: Math.max(0, -net),
    netCeiling: net,
    bar: 24,
    clearsBar: net >= 24,
  };
}

describe('constantVerdictOf — unique family bar', () => {

  it('pre-registers the unique closed-form family above the bar', () => {
    expect(constantVerdictOf([ceiling('a', 30), ceiling('b', 5)])).toEqual({
      action: 'preregister',
      candidate: 'a',
      reason: expect.stringContaining('Only a is a closed-form class'),
    });
  });

  it('retires the round for several, none, or only non-closed-form families above the bar', () => {
    expect(constantVerdictOf([ceiling('a', 30), ceiling('b', 25)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('More than one closed-form class'),
    });
    expect(constantVerdictOf([ceiling('a', 5)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('No closed-form class reaches'),
    });
    expect(constantVerdictOf([ceiling('a', 30, false)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('Only non-closed-form classes'),
    });
    expect(constantVerdictOf([ceiling('a', 30, false), ceiling('b', 25, false)])).toEqual({
      action: 'no-preregistration',
      candidate: null,
      reason: expect.stringContaining('Only non-closed-form classes'),
    });
  });
});

describe('parseArgs, formatting and main', () => {
  it('parses cache and out, and refuses bad arguments or a missing out', () => {
    expect(parseArgs(['--cache', 'c', '--out', 'o.json'])).toEqual({ cacheDir: 'c', out: 'o.json' });
    expect(parseArgs(['--out', 'o.json']).cacheDir).toContain('.cache/cypherbench');
    expect(() => parseArgs(['--bad', 'x'])).toThrow('bad argument');
    expect(() => parseArgs(['--cache', 'c'])).toThrow('--out');
    expect(() => parseArgs(['--out', 'o.json', '--extra'])).toThrow('bad argument');
  });

  it('formats a ceiling line', () => {
    expect(formatCeiling(ceiling('a', 0), 'gains 1, lossRisk 1, net 0')).toContain('below bar');
    expect(formatCeiling(ceiling('a', 30), 'x')).toContain('clears');
  });

  it('writes the report and logs headers, candidates and verdict', () => {
    const { dir, out } = writeFixture();
    const lines: string[] = [];
    expect(main(['--cache', dir, '--out', out], (line) => lines.push(line))).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as { failures: number; verdict: { action: string } };
    expect(report.failures).toBe(10);
    expect(report.verdict.action).toBe('no-preregistration');
    expect(lines[0]).toContain('constant failures across 7 graphs');
    expect(lines.some((line) => line.includes('candidate genre-film-suffix'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-preregistration');
  });

  it('runs with the default logger', () => {
    const { dir, out } = writeFixture();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--cache', dir, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('constant bucket constants', () => {
  it('exposes fixed orders for types and locations', () => {
    expect(CONSTANT_TYPES).toEqual(['string', 'year', 'number', 'date', 'boolean']);
    expect(CONSTANT_LOCATIONS).toEqual(['where', 'pattern', 'projection', 'case', 'other']);
  });
});
