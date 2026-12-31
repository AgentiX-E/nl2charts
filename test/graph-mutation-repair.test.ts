import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BASELINE_PASSED,
  DEFAULT_OUT,
  KIND,
  MECHANISM_ID,
  MERGED_KIND,
  PRIOR_PASSED,
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  STAGES,
  TARGET_BY_GRAPH,
  TOTAL,
  MutationRepairError,
  collectMutationCandidates,
  enumerateEdgeDirectionVariants,
  labelSubstitutionVariants,
  literalReorderVariants,
  main,
  mergeMutationReports,
  parseArgs,
  parseMutationPrior,
  reorderCandidates,
  runCli,
  runMutationRepairGraph,
  schemaOrientation,
  selectMutationTargets,
  stageStatsOf,
} from '../eval/graph/mutation-repair.js';
import type {
  MutationGraphReport,
  MutationPriorReport,
  MutationRepairCase,
  MutationStage,
  MutationTarget,
} from '../eval/graph/mutation-repair.js';
import type { BenchSchema } from '../eval/graph/schema.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { LiteralValueSource } from '../eval/graph/literal-repair.js';
import type { Runner } from '../eval/graph/fidelity.js';

const CYPHER_GRAPHS: readonly CypherBenchGraph[] = [
  'movie',
  'politics',
  'fictional_character',
  'geography',
  'company',
  'nba',
  'flight_accident',
];

const SCHEMA: BenchSchema = {
  name: 'movie',
  entities: [
    { label: 'Movie', properties: {} },
    { label: 'Person', properties: {} },
    { label: 'Character', properties: {} },
    { label: 'Genre', properties: {} },
    { label: 'Still', properties: {} },
    { label: 'Other', properties: {} },
    { label: 'Engine', properties: {} },
    { label: 'Zed', properties: {} },
  ],
  relations: [
    { label: 'directedBy', subj_label: 'Movie', obj_label: 'Person', properties: {} },
    { label: 'hasStudent', subj_label: 'Character', obj_label: 'Character', properties: {} },
  ],
};

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Movie|name': ['Alpha'],
  'Person|name': ['Beta'],
  'Character|name': ['Beta'],
  'Genre|name': ['musical film', 'musical theatre'],
};

function sourceOf(map: Readonly<Record<string, readonly string[]>> = VALUES): LiteralValueSource {
  return {
    async valuesOf(label: string, property: string): Promise<readonly string[]> {
      return map[`${label}|${property}`] ?? [];
    },
  };
}

function rowsOf(value: unknown): { columns: string[]; rows: Record<string, unknown>[] } {
  return { columns: ['x'], rows: [{ x: value }] };
}

function caseOf(
  qid: string,
  graph: CypherBenchGraph,
  gold: string,
  answer: readonly (readonly unknown[])[] = [],
): CypherBenchCase {
  return { qid, graph, question: 'q', gold, answer };
}

function corpusOf(cases: readonly CypherBenchCase[]): CypherBenchCorpus {
  const byGraph = new Map<string, number>();
  for (const item of cases) byGraph.set(item.graph, (byGraph.get(item.graph) ?? 0) + 1);
  return { cases, byGraph };
}

describe('constants', () => {
  it('freezes the stage list, the residual count and the prior passing count', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(KIND).toBe('cypher-mutation-repair-graph');
    expect(MERGED_KIND).toBe('cypher-mutation-repair-merged');
    expect(MECHANISM_ID).toBe('cypher-execution-guided-mutation-repair');
    expect(ARM).toBe('official-zero-shot-mutation-repair');
    expect(STAGES).toEqual([
      'schema-orientation',
      'label-substitution',
      'literal-reorder',
      'direction-flip-enumeration',
    ]);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(SELECTED_TOTAL).toBe(234);
    expect(PRIOR_PASSED).toBe(BASELINE_PASSED + 502);
    expect(Object.values(TARGET_BY_GRAPH).reduce((left, right) => left + right, 0)).toBe(SELECTED_TOTAL);
    expect(DEFAULT_OUT).toBe('eval/out/mutation-repair.json');
  });
});

describe('schemaOrientation', () => {
  it('flips a directed edge that contradicts the schema in either written orientation', () => {
    expect(schemaOrientation('MATCH (m:Movie)<-[:directedBy]-(p:Person) RETURN p.name', SCHEMA))
      .toBe('MATCH (m:Movie)-[:directedBy]->(p:Person) RETURN p.name');
    expect(schemaOrientation('MATCH (p:Person)-[:directedBy]->(m:Movie) RETURN p.name', SCHEMA))
      .toBe('MATCH (p:Person)<-[:directedBy]-(m:Movie) RETURN p.name');
  });

  it('leaves already-valid directed edges, symmetric schemas and unknown patterns alone', () => {
    expect(schemaOrientation('MATCH (m:Movie)-[:directedBy]->(p:Person) RETURN p.name', SCHEMA)).toBeUndefined();
    expect(schemaOrientation('MATCH (p:Person)<-[:directedBy]-(m:Movie) RETURN p.name', SCHEMA)).toBeUndefined();
    expect(schemaOrientation('MATCH (a:Character)-[:hasStudent]->(b:Character) RETURN a.name', SCHEMA))
      .toBeUndefined();
    expect(schemaOrientation('MATCH (a)-[:directedBy]->(b) RETURN a', SCHEMA)).toBeUndefined();
    expect(schemaOrientation('MATCH (a:Movie)-[:unknown]->(b:Person) RETURN a', SCHEMA)).toBeUndefined();
    expect(schemaOrientation('MATCH (a:Movie)-[:directedBy]->(b:Zed) RETURN a', SCHEMA)).toBeUndefined();
    expect(schemaOrientation('MATCH (a:Movie)-[:hasStudent]->(b:Person) RETURN a', SCHEMA)).toBeUndefined();
  });

  it('orients an undirected edge toward the only direction the schema declares', () => {
    expect(schemaOrientation('MATCH (m:Movie)-[:directedBy]-(p:Person) RETURN p.name', SCHEMA))
      .toBe('MATCH (m:Movie)-[:directedBy]->(p:Person) RETURN p.name');
    expect(schemaOrientation('MATCH (p:Person)-[:directedBy]-(m:Movie) RETURN p.name', SCHEMA))
      .toBe('MATCH (p:Person)<-[:directedBy]-(m:Movie) RETURN p.name');
  });
});

describe('enumerateEdgeDirectionVariants', () => {
  it('returns nothing without relationships, past the cap, or with a tighter cap', () => {
    expect(enumerateEdgeDirectionVariants('MATCH (a) RETURN a')).toEqual([]);
    expect(enumerateEdgeDirectionVariants('MATCH (a)-[:A]->(b)-[:B]->(c)-[:C]->(d) RETURN a')).toEqual([]);
    expect(enumerateEdgeDirectionVariants('MATCH (a)-[:R]->(b)-[:S]->(c) RETURN a', 1)).toEqual([]);
  });

  it('enumerates every direction assignment of up to two relationships in mask order', () => {
    expect(enumerateEdgeDirectionVariants('MATCH (a)-[:R]-(b) RETURN a'))
      .toEqual(['MATCH (a)<-[:R]-(b) RETURN a']);
    expect(enumerateEdgeDirectionVariants('MATCH (a)-[:R]->(b) RETURN a'))
      .toEqual(['MATCH (a)<-[:R]-(b) RETURN a']);
    expect(enumerateEdgeDirectionVariants('MATCH (a)<-[:R]-(b) RETURN a'))
      .toEqual(['MATCH (a)-[:R]->(b) RETURN a']);
    expect(enumerateEdgeDirectionVariants('MATCH (a)-[:R]->(b)-[:S]->(c) RETURN a')).toEqual([
      'MATCH (a)<-[:R]-(b)-[:S]->(c) RETURN a',
      'MATCH (a)-[:R]->(b)<-[:S]-(c) RETURN a',
      'MATCH (a)<-[:R]-(b)<-[:S]-(c) RETURN a',
    ]);
    expect(enumerateEdgeDirectionVariants('MATCH (a)-[:R]-(b)-[:S]->(c) RETURN a')).toEqual([
      'MATCH (a)<-[:R]-(b)-[:S]->(c) RETURN a',
      'MATCH (a)-[:R]->(b)<-[:S]-(c) RETURN a',
      'MATCH (a)<-[:R]-(b)<-[:S]-(c) RETURN a',
    ]);
  });
});

describe('reorderCandidates', () => {
  it('finds stored values with the same content tokens in another order', () => {
    expect(reorderCandidates('Petroleum Extraction', ['extraction of petroleum', 'oil field']))
      .toEqual(['extraction of petroleum']);
  });

  it('finds stored values with up to two extra tokens, ranked by extras then length', () => {
    expect(reorderCandidates('novel', ['novel based film', 'novel film', 'unrelated story']))
      .toEqual(['novel film', 'novel based film']);
    expect(reorderCandidates('alpha', ['alpha beta gamma delta'])).toEqual([]);
    expect(reorderCandidates('alpha', ['alpha zed', 'alpha beta', 'alpha beta gamma']))
      .toEqual(['alpha zed', 'alpha beta']);
    expect(reorderCandidates('alpha', ['alpha zed', 'alpha beta'], 1)).toEqual(['alpha zed']);
    expect(reorderCandidates('alpha', ['alpha film', 'alpha film'])).toEqual(['alpha film']);
    expect(reorderCandidates('alpha', ['alpha zeta', 'alpha beta'])).toEqual(['alpha beta', 'alpha zeta']);
    expect(reorderCandidates('alpha', ['alpha beta', 'alpha zeta'])).toEqual(['alpha beta', 'alpha zeta']);
  });

  it('returns nothing when the literal has no content tokens', () => {
    expect(reorderCandidates('the of', ['anything'])).toEqual([]);
  });
});

describe('literalReorderVariants', () => {
  it('replaces an ambiguous or ungrounded literal with reordered stored values', async () => {
    const variants = await literalReorderVariants("MATCH (g:Genre {name: 'musical'}) RETURN g.name", sourceOf());
    expect(variants).toEqual([
      "MATCH (g:Genre {name: 'musical film'}) RETURN g.name",
      "MATCH (g:Genre {name: 'musical theatre'}) RETURN g.name",
    ]);
    expect(await literalReorderVariants("MATCH (g:Genre {name: 'musical'}) RETURN g.name", sourceOf(), 1))
      .toEqual(["MATCH (g:Genre {name: 'musical film'}) RETURN g.name"]);
  });

  it('skips already-stored literals and literals the fixed ladder resolves', async () => {
    const exact = await literalReorderVariants("MATCH (g:Genre {name: 'musical film'}) RETURN g.name", sourceOf());
    expect(exact).toEqual([]);
    const resolved = await literalReorderVariants(
      "MATCH (g:Genre {name: 'musical'}) RETURN g.name",
      sourceOf({ 'Genre|name': ['musical film', 'other'] }),
    );
    expect(resolved).toEqual([]);
  });

  it('still offers an expanded value when the literal itself is stored', async () => {
    const variants = await literalReorderVariants(
      "MATCH (g:Genre {name: 'musical'}) RETURN g.name",
      sourceOf({ 'Genre|name': ['musical', 'musical film', 'musical theatre'] }),
    );
    expect(variants).toEqual(["MATCH (g:Genre {name: 'musical film'}) RETURN g.name"]);
  });

  it('skips contexts without a bound label and literals with no candidates', async () => {
    expect(await literalReorderVariants("MATCH (g) WHERE g.name = 'musical' RETURN g.name", sourceOf()))
      .toEqual([]);
    expect(await literalReorderVariants("MATCH (g:Movie {name: 'Gamma'}) RETURN g.name", sourceOf()))
      .toEqual([]);
  });
});

describe('labelSubstitutionVariants', () => {
  it('substitutes every schema label that holds the pinned name literal', async () => {
    const variants = await labelSubstitutionVariants(
      "MATCH (m:Movie {name: 'Beta'}) RETURN m.name",
      SCHEMA,
      sourceOf(),
    );
    expect(variants).toEqual([
      "MATCH (m:Person {name: 'Beta'}) RETURN m.name",
      "MATCH (m:Character {name: 'Beta'}) RETURN m.name",
    ]);
  });

  it('keeps the label when the name already exists there or nowhere else', async () => {
    expect(await labelSubstitutionVariants("MATCH (m:Movie {name: 'Alpha'}) RETURN m.name", SCHEMA, sourceOf()))
      .toEqual([]);
    expect(await labelSubstitutionVariants("MATCH (m:Movie {name: 'Gamma'}) RETURN m.name", SCHEMA, sourceOf()))
      .toEqual([]);
  });

  it('ignores non-name properties and name literals outside the node pattern', async () => {
    expect(await labelSubstitutionVariants(
      "MATCH (m:Movie) WHERE m.title = 'Beta' RETURN m",
      SCHEMA,
      sourceOf(),
    )).toEqual([]);
    expect(await labelSubstitutionVariants(
      "MATCH (m:Movie) WHERE m.name = 'Beta' RETURN m",
      SCHEMA,
      sourceOf(),
    )).toEqual([]);
    expect(await labelSubstitutionVariants(
      "MATCH (a:Movie) WHERE a.name = 'Beta' WITH a MATCH (b:Movie) RETURN b",
      SCHEMA,
      sourceOf(),
    )).toEqual([]);
  });
});

describe('collectMutationCandidates', () => {
  const sources = { values: sourceOf() };

  it('emits a schema-orientation candidate once and deduplicates mirrored flips', async () => {
    const candidates = await collectMutationCandidates(
      'MATCH (p:Person)-[:directedBy]->(m:Movie) RETURN p.name',
      undefined,
      SCHEMA,
      sources,
    );
    expect(candidates).toEqual([
      { query: 'MATCH (p:Person)<-[:directedBy]-(m:Movie) RETURN p.name', stage: 'schema-orientation' },
    ]);
  });

  it('expands the oriented variant and the original into label and literal candidates', async () => {
    const label = await collectMutationCandidates(
      "MATCH (m:Movie {name: 'Beta'}) RETURN m.name",
      undefined,
      SCHEMA,
      sources,
    );
    expect(label.map((item) => item.stage)).toEqual(['label-substitution', 'label-substitution']);
    const literal = await collectMutationCandidates(
      "MATCH (g:Genre {name: 'musical'}) RETURN g.name",
      undefined,
      SCHEMA,
      sources,
    );
    expect(literal.map((item) => item.stage)).toEqual(['literal-reorder', 'literal-reorder']);
  });

  it('expands directed edges into flipped variants and deduplicates both bases', async () => {
    const query = 'MATCH (a:Movie)-[:directedBy]->(b:Person) RETURN a.name';
    const candidates = await collectMutationCandidates(query, query, SCHEMA, sources);
    expect(candidates).toEqual([
      { query: 'MATCH (a:Movie)<-[:directedBy]-(b:Person) RETURN a.name', stage: 'direction-flip-enumeration' },
    ]);
  });

  it('does not re-emit a base or a variant whose text was already seen', async () => {
    const query = 'MATCH (p:Person)-[:directedBy]->(m:Movie) RETURN p.name';
    const oriented = 'MATCH (p:Person)<-[:directedBy]-(m:Movie) RETURN p.name';
    expect(await collectMutationCandidates(query, oriented, SCHEMA, sources)).toEqual([]);
    expect(await collectMutationCandidates('MATCH (z:Zed) RETURN 1', undefined, SCHEMA, sources)).toEqual([]);
  });
});

describe('parseMutationPrior', () => {
  const valid = {
    kind: 'cypher-residual-repair-merged',
    cases: [
      { qid: 'q-1', graph: 'movie', query: 'Q', repaired: 'R', bucket: 'b', features: ['f'], fixed: true },
      { qid: 'q-2', graph: 'movie', query: 'Q', repaired: 'R', bucket: 'b', features: [], fixed: false },
      { qid: 'q-3', graph: 'politics', query: 'Q', repaired: 'R', bucket: 'b', features: [] },
    ],
  };

  it('keeps the cases it needs and normalizes a missing fixed flag to false', () => {
    const prior = parseMutationPrior(JSON.stringify(valid));
    expect(prior.kind).toBe('cypher-residual-repair-merged');
    expect(prior.cases).toHaveLength(3);
    expect(prior.cases[0]).toMatchObject({ qid: 'q-1', fixed: true });
    expect(prior.cases[2]).toMatchObject({ qid: 'q-3', fixed: false });
  });

  it('rejects non-JSON, non-objects, foreign reports and malformed cases', () => {
    expect(() => parseMutationPrior('not json')).toThrow('prior report is not JSON');
    expect(() => parseMutationPrior('null')).toThrow('prior report is not an object');
    expect(() => parseMutationPrior('"text"')).toThrow('prior report is not an object');
    expect(() => parseMutationPrior('{"kind":"other","cases":[]}')).toThrow('prior report kind is other');
    expect(() => parseMutationPrior('{"kind":"cypher-residual-repair-merged"}'))
      .toThrow('prior report has no cases array');
    expect(() => parseMutationPrior('{"kind":"cypher-residual-repair-merged","cases":[{}]}'))
      .toThrow('prior case has no qid');
    const missing = { kind: 'cypher-residual-repair-merged', cases: [{ qid: 'q-1', graph: 'movie', query: 'Q' }] };
    expect(() => parseMutationPrior(JSON.stringify(missing))).toThrow('prior case q-1 lacks graph, query or repaired');
  });
});

const FILLER_QUERY = 'MATCH (z:Zed) RETURN 1';
const FILLER_GOLD = 'MATCH (z:Zed) RETURN 1';

function priorCase(
  qid: string,
  query: string,
  overrides: Partial<{ graph: string; fixed: boolean; repaired: string }> = {},
): {
  qid: string;
  graph: string;
  query: string;
  repaired: string;
  bucket: string;
  features: readonly string[];
  fixed: boolean;
} {
  return {
    qid,
    graph: overrides.graph ?? 'movie',
    query,
    repaired: overrides.repaired ?? query,
    bucket: 'identity-collapse',
    features: [],
    fixed: overrides.fixed ?? false,
  };
}

function moviePrior(): MutationPriorReport {
  const fills = Array.from({ length: TARGET_BY_GRAPH.movie - 1 }, (_, index) =>
    priorCase(`m-fill-${String(index).padStart(2, '0')}`, FILLER_QUERY));
  return {
    kind: 'cypher-residual-repair-merged',
    cases: [
      priorCase('m-target', FILLER_QUERY),
      ...fills,
      priorCase('m-fixed', FILLER_QUERY, { fixed: true }),
      priorCase('p-other', FILLER_QUERY, { graph: 'politics' }),
    ],
  };
}

function movieCorpusAll(): CypherBenchCorpus {
  const fills = Array.from({ length: TARGET_BY_GRAPH.movie - 1 }, (_, index) =>
    `m-fill-${String(index).padStart(2, '0')}`);
  return corpusOf([
    caseOf('m-target', 'movie', FILLER_GOLD, [[1]]),
    ...fills.map((qid) => caseOf(qid, 'movie', FILLER_GOLD, [[1]])),
    caseOf('m-fixed', 'movie', FILLER_GOLD, [[1]]),
    caseOf('p-other', 'politics', FILLER_GOLD, [[1]]),
  ]);
}

describe('selectMutationTargets', () => {
  it('selects only unfixed cases of the requested graph and sorts them by qid', () => {
    const targets = selectMutationTargets(moviePrior(), movieCorpusAll(), 'movie');
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    expect(targets.map((item) => item.qid)).not.toContain('m-fixed');
    expect(targets.map((item) => item.qid)).not.toContain('p-other');
    expect(targets[0]?.qid).toBe('m-fill-00');
    expect(targets.find((item) => item.qid === 'm-target')?.query).toBe(FILLER_QUERY);
  });

  it('rejects duplicates, corpus misses, empty queries and a wrong frozen count', () => {
    const base = moviePrior();
    const duplicate: MutationPriorReport = { kind: base.kind, cases: [...base.cases, priorCase('m-target', FILLER_QUERY)] };
    expect(() => selectMutationTargets(duplicate, movieCorpusAll(), 'movie'))
      .toThrow('duplicate prior case m-target');
    const corpus = movieCorpusAll();
    const missing = corpusOf(corpus.cases.filter((item) => item.qid !== 'm-target'));
    expect(() => selectMutationTargets(base, missing, 'movie')).toThrow('m-target is not in the corpus');
    const empty = {
      kind: base.kind,
      cases: base.cases.map((item) => (item.qid === 'm-target' ? { ...item, query: '' } : item)),
    };
    expect(() => selectMutationTargets(empty, movieCorpusAll(), 'movie')).toThrow('m-target has no query');
    const short = { kind: base.kind, cases: base.cases.filter((item) => item.qid !== 'm-target') };
    expect(() => selectMutationTargets(short, movieCorpusAll(), 'movie'))
      .toThrow('movie: selected 34 residual failures, the frozen count is 35');
  });
});

interface SpecialCase {
  readonly qid: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
}

const Q_LABEL = "MATCH (g:Movie {name: 'Beta'}) RETURN g.name";
const Q_ORIENT = 'MATCH (p:Person)-[:directedBy]->(m:Movie) RETURN p.name';
const Q_FLIP = 'MATCH (a:Character)-[:hasStudent]->(b:Character)-[:hasStudent]->(c:Character) RETURN a.name';
const Q_FLIP_FIRST = 'MATCH (a:Character)<-[:hasStudent]-(b:Character)-[:hasStudent]->(c:Character) RETURN a.name';
const Q_LITERAL = "MATCH (g:Genre {name: 'musical'}) RETURN g.name";
const Q_STILL = 'MATCH (s:Still)-[:link]->(t:Other) RETURN s.name';
const Q_ENGINE = 'MATCH (e:Engine)-[:link]->(f:Other) RETURN e.name';
const Q_UNCHANGED = FILLER_QUERY;

const SPECIAL: readonly SpecialCase[] = [
  { qid: 'q-label', query: Q_LABEL, gold: Q_LABEL, answer: [['A']] },
  { qid: 'q-orient', query: Q_ORIENT, gold: Q_ORIENT, answer: [['A']] },
  { qid: 'q-flip', query: Q_FLIP, gold: Q_FLIP, answer: [['A']] },
  { qid: 'q-literal', query: Q_LITERAL, gold: Q_LITERAL, answer: [['A']] },
  { qid: 'q-still', query: Q_STILL, gold: Q_STILL, answer: [['A']] },
  { qid: 'q-engine', query: Q_ENGINE, gold: Q_ENGINE, answer: [['A']] },
  { qid: 'q-unchanged', query: Q_UNCHANGED, gold: FILLER_GOLD, answer: [['A']] },
];

const FILLER_COUNT = TARGET_BY_GRAPH.movie - SPECIAL.length;

function fillerQids(): readonly string[] {
  return Array.from({ length: FILLER_COUNT }, (_, index) => `f-${String(index).padStart(3, '0')}`);
}

function mutationPriorReport(): MutationPriorReport {
  return {
    kind: 'cypher-residual-repair-merged',
    cases: [
      ...SPECIAL.map((item) => priorCase(item.qid, item.query)),
      ...fillerQids().map((qid) => priorCase(qid, FILLER_QUERY)),
      priorCase('q-fixed', FILLER_QUERY, { fixed: true }),
      priorCase('q-other', FILLER_QUERY, { graph: 'politics' }),
    ],
  };
}

function mutationCorpus(): CypherBenchCorpus {
  return corpusOf([
    ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
    ...fillerQids().map((qid) => caseOf(qid, 'movie', FILLER_GOLD, [['X']])),
    caseOf('q-fixed', 'movie', FILLER_GOLD, [[1]]),
    caseOf('q-other', 'politics', FILLER_GOLD, [[1]]),
  ]);
}

function stackRunner(): Runner {
  return async (statement) => {
    const probe = /^MATCH \(n:`?(\w+)`?\) WHERE n\.`?(\w+)`? IS NOT NULL RETURN DISTINCT/.exec(statement);
    if (probe !== null) {
      const values = VALUES[`${probe[1]}|${probe[2]}`] ?? [];
      return { columns: ['value'], rows: values.map((value) => ({ value })) };
    }
    if (statement.includes('Engine')) throw new Error('boom');
    if (statement.includes(":Person {name: 'Beta'}")) return rowsOf('A');
    if (statement === 'MATCH (p:Person)<-[:directedBy]-(m:Movie) RETURN p.name') return rowsOf('A');
    if (statement === Q_FLIP_FIRST) return rowsOf('A');
    if (statement.includes("'musical film'")) return rowsOf('A');
    return rowsOf('WRONG');
  };
}

describe('runMutationRepairGraph', () => {
  it('rewrites, executes and classifies targets with the frozen counts', async () => {
    const log: string[] = [];
    const report = await runMutationRepairGraph({
      graph: 'movie',
      prior: mutationPriorReport(),
      corpus: mutationCorpus(),
      schema: SCHEMA,
      run: stackRunner(),
      log: (line) => log.push(line),
    });
    expect(report.kind).toBe(KIND);
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.arm).toBe(ARM);
    expect(report.graph).toBe('movie');
    expect(report.total).toBe(TOTAL);
    expect(report.baselinePassed).toBe(BASELINE_PASSED);
    expect(report.selected).toBe(TARGET_BY_GRAPH.movie);
    expect(report.fixed).toBe(4);
    expect(report.changed).toBe(6);
    expect(report.costCny).toBe(0);
    const byId = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byId.get('q-label')).toMatchObject({ fixed: true, stage: 'label-substitution', reason: 'fixed' });
    expect(byId.get('q-orient')).toMatchObject({ fixed: true, stage: 'schema-orientation', reason: 'fixed' });
    expect(byId.get('q-flip')).toMatchObject({ fixed: true, stage: 'direction-flip-enumeration', reason: 'fixed' });
    expect(byId.get('q-literal')).toMatchObject({ fixed: true, stage: 'literal-reorder', reason: 'fixed' });
    expect(byId.get('q-still')).toMatchObject({ fixed: false, stage: 'direction-flip-enumeration', reason: 'still-wrong' });
    expect(byId.get('q-engine')).toMatchObject({ fixed: false, reason: 'engine-error', error: 'boom' });
    expect(byId.get('q-unchanged')).toMatchObject({ fixed: false, reason: 'unchanged', stage: 'schema-orientation' });
    expect(log).toEqual(['movie: 4/35 residual failures fixed (6 rewritten)']);
  });

  it('clears a prior engine error when a later candidate merely disagrees and keeps string errors', async () => {
    let calls = 0;
    const run: Runner = async (statement) => {
      if (statement.includes('IS NOT NULL RETURN DISTINCT')) return { columns: ['value'], rows: [] };
      if (statement === Q_FLIP_FIRST) {
        calls += 1;
        throw new Error('first candidate');
      }
      if (statement.includes(':link')) throw 'exploded';
      return rowsOf('WRONG');
    };
    const report = await runMutationRepairGraph({
      graph: 'movie',
      prior: mutationPriorReport(),
      corpus: mutationCorpus(),
      schema: SCHEMA,
      run,
    });
    expect(calls).toBe(1);
    const flip = report.cases.find((item) => item.qid === 'q-flip');
    expect(flip).toMatchObject({ reason: 'still-wrong', fixed: false });
    expect(flip?.error).toBeUndefined();
    const engine = report.cases.find((item) => item.qid === 'q-engine');
    expect(engine).toMatchObject({ reason: 'engine-error', error: 'exploded' });
  });
});

describe('stageStatsOf', () => {
  it('counts fired and fixed per stage and skips unchanged cases', () => {
    const cases = [
      { stage: 'schema-orientation', fixed: true, reason: 'fixed' },
      { stage: 'label-substitution', fixed: true, reason: 'fixed' },
      { stage: 'literal-reorder', fixed: false, reason: 'still-wrong' },
      { stage: 'schema-orientation', fixed: false, reason: 'unchanged' },
    ] as unknown as readonly MutationRepairCase[];
    const stats = stageStatsOf(cases);
    expect(stats['schema-orientation']).toEqual({ fired: 1, fixed: 1 });
    expect(stats['label-substitution']).toEqual({ fired: 1, fixed: 1 });
    expect(stats['literal-reorder']).toEqual({ fired: 1, fixed: 0 });
    expect(stats['direction-flip-enumeration']).toEqual({ fired: 0, fixed: 0 });
  });
});

function graphReport(graph: CypherBenchGraph, fixed = 0): MutationGraphReport {
  const selected = TARGET_BY_GRAPH[graph];
  const cases: MutationRepairCase[] = Array.from({ length: selected }, (_, index) => {
    const isFixed = index < fixed;
    return {
      qid: `${graph}-${String(index)}`,
      query: 'Q',
      repaired: 'R',
      bucket: 'identity-collapse',
      features: [],
      stage: 'direction-flip-enumeration',
      fixed: isFixed,
      reason: isFixed ? 'fixed' : 'still-wrong',
    };
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected,
    changed: selected,
    fixed,
    costCny: 0,
    cases,
  };
}

function sevenReports(fixed: Partial<Record<CypherBenchGraph, number>> = {}): MutationGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixed[graph] ?? 0));
}

describe('mergeMutationReports', () => {
  it('pools the seven graphs and computes the stacked reading', () => {
    const merged = mergeMutationReports(sevenReports({
      movie: 6,
      politics: 0,
      fictional_character: 38,
      geography: 6,
      company: 18,
      nba: 0,
      flight_accident: 0,
    }));
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.fixed).toBe(68);
    expect(merged.priorPassed).toBe(PRIOR_PASSED);
    expect(merged.passAfter).toBe(PRIOR_PASSED + 68);
    expect(merged.accuracyPercent).toBe(Math.round((2182 / TOTAL) * 100 * 10000) / 10000);
    expect(merged.deltaPp).toBe(Math.round((570 / TOTAL) * 100 * 10000) / 10000);
    expect(merged.p).toBeLessThan(1e-15);
    expect(merged.stageStats['direction-flip-enumeration']).toEqual({ fired: 234, fixed: 68 });
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.graphs).toEqual(CYPHER_GRAPHS);
  });

  it('rejects empty, malformed, duplicate, missing and inconsistent reports', () => {
    expect(() => mergeMutationReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeMutationReports([{ ...graphReport('movie'), kind: 'x' } as unknown as MutationGraphReport]))
      .toThrow('report kind is x, expected cypher-mutation-repair-graph');
    expect(() => mergeMutationReports([{ ...graphReport('movie'), schemaVersion: 2 }]))
      .toThrow('report schema 2, expected 1');
    expect(() => mergeMutationReports([{ ...graphReport('movie'), arm: 'x' }]))
      .toThrow('movie names cypher-execution-guided-mutation-repair/x');
    expect(() => mergeMutationReports([graphReport('movie'), graphReport('movie')]))
      .toThrow('duplicate report for graph movie');
    expect(() => mergeMutationReports(sevenReports().filter((item) => item.graph !== 'nba')))
      .toThrow('missing graph report(s): nba');
    const withMovie = (patch: Partial<MutationGraphReport>): MutationGraphReport[] => (
      sevenReports().map((report) => (report.graph === 'movie' ? { ...report, ...patch } : report))
    );
    expect(() => mergeMutationReports(withMovie({ selected: 1 })))
      .toThrow('movie: selected 1, the frozen count is 35');
    expect(() => mergeMutationReports(withMovie({ cases: graphReport('movie').cases.slice(1) })))
      .toThrow('movie: 34 cases for 35 selected');
    const unchanged = graphReport('movie').cases.map((item) => ({
      ...item,
      fixed: false,
      reason: 'unchanged' as const,
    }));
    expect(() => mergeMutationReports(withMovie({ fixed: 1, changed: 0, cases: unchanged })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations with default out', () => {
    expect(parseArgs([
      '--graph', 'movie', '--prior', 'p.json', '--corpus', 'c.json', '--schema', 's.json', '--out', 'o.json',
    ])).toEqual({
      kind: 'graph',
      graph: 'movie',
      prior: 'p.json',
      corpus: 'c.json',
      schema: 's.json',
      out: 'o.json',
    });
    expect(parseArgs(['--graph', 'movie', '--prior', 'p', '--corpus', 'c', '--schema', 's'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      prior: 'p',
      corpus: 'c',
      schema: 's',
      out: DEFAULT_OUT,
    });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
    expect(parseArgs(['--merge', 'a.json'])).toEqual({ kind: 'merge', inputs: ['a.json'], out: DEFAULT_OUT });
  });

  it('rejects malformed arguments', () => {
    expect(() => parseArgs(['--graph'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--graph', 'movie', '--prior', 'p', '--corpus', 'c', '--schema', 's', '--out']))
      .toThrow('--out needs a value');
    expect(() => parseArgs(['--out', '--x'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--merge', ''])).toThrow('--merge needs at least one path');
    expect(() => parseArgs([])).toThrow('--graph is required unless --merge is given');
    expect(() => parseArgs(['--graph', 'movie'])).toThrow('--prior, --corpus and --schema are required');
    expect(() => parseArgs(['--graph', 'nope', '--prior', 'p', '--corpus', 'c', '--schema', 's']))
      .toThrow('--graph must be one of');
    expect(() => parseArgs(['--graph', 'movie', '--prior', 'p', '--corpus', 'c']))
      .toThrow('--prior, --corpus and --schema are required');
    expect(() => parseArgs(['--graph', 'movie', '--prior', 'p', '--corpus', 'c', '--schema', 's', '--what']))
      .toThrow('unrecognized argument: --what');
  });
});

describe('runCli and main', () => {
  function tempFiles(): { prior: string; corpus: string; schema: string; out: string; reports: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'mutation-'));
    const corpus = [
      ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
      ...fillerQids().map((qid) => caseOf(qid, 'movie', FILLER_GOLD, [['X']])),
      caseOf('q-fixed', 'movie', FILLER_GOLD, [[1]]),
      caseOf('q-other', 'politics', FILLER_GOLD, [[1]]),
    ];
    const corpusPath = join(dir, 'test.json');
    writeFileSync(corpusPath, JSON.stringify(corpus.map((item) => ({
      qid: item.qid,
      graph: item.graph,
      nl_question: item.question,
      gold_cypher: item.gold,
      answer_json: JSON.stringify(item.answer),
    }))));
    const priorPath = join(dir, 'prior.json');
    writeFileSync(priorPath, JSON.stringify(mutationPriorReport()));
    const schemaPath = join(dir, 'schema.json');
    writeFileSync(schemaPath, JSON.stringify({
      name: 'movie',
      entities: SCHEMA.entities.map((entity) => ({ label: entity.label, properties: {} })),
      relations: SCHEMA.relations.map((relation) => ({
        label: relation.label,
        subj_label: relation.subj_label,
        obj_label: relation.obj_label,
        properties: {},
      })),
    }));
    const out = join(dir, 'out.json');
    const reports = CYPHER_GRAPHS.map((graph) => {
      const path = join(dir, `r-${graph}.json`);
      writeFileSync(path, JSON.stringify(graphReport(graph)));
      return path;
    });
    return { prior: priorPath, corpus: corpusPath, schema: schemaPath, out, reports };
  }

  it('runs a graph with an injected runner and writes the report', async () => {
    const files = tempFiles();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runCli([
      '--graph', 'movie', '--prior', files.prior, '--corpus', files.corpus, '--schema', files.schema, '--out', files.out,
    ], { run: stackRunner(), log: () => undefined });
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(files.out, 'utf8')) as MutationGraphReport;
    expect(report.kind).toBe(KIND);
    expect(report.fixed).toBe(4);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('refuses to open a store without credentials and runs main in merge mode', async () => {
    const files = tempFiles();
    await expect(runCli([
      '--graph', 'movie', '--prior', files.prior, '--corpus', files.corpus, '--schema', files.schema, '--out', files.out,
    ], { env: {}, log: () => undefined }))
      .rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await main(['--merge', files.reports.join(','), '--out', files.out], {});
    expect(code).toBe(0);
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.startsWith('mutation repair: fixed 0/234 residual failures'))).toBe(true);
    log.mockRestore();
  });

  it('uses the injected openStore when no runner is provided', async () => {
    const files = tempFiles();
    let closed = false;
    const code = await runCli([
      '--graph', 'movie', '--prior', files.prior, '--corpus', files.corpus, '--schema', files.schema, '--out', files.out,
    ], {
      env: {},
      log: () => undefined,
      openStore: async () => ({ run: stackRunner(), close: async () => { closed = true; } }),
    });
    expect(code).toBe(0);
    expect(closed).toBe(true);
  });

  it('throws when the merge has no inputs', async () => {
    await expect(runCli(['--merge', ''])).rejects.toThrow('--merge needs at least one path');
  });
});

describe('MutationRepairError and candidates', () => {
  it('carries its name and keeps candidate shapes serializable', () => {
    const error = new MutationRepairError('x');
    expect(error.name).toBe('MutationRepairError');
    const stage: MutationStage = 'literal-reorder';
    const target: Pick<MutationTarget, 'qid' | 'repaired'> = { qid: 'q', repaired: 'R' };
    expect(JSON.parse(JSON.stringify({ stage, target }))).toEqual({ stage, target });
  });
});
