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
  CompositionRepairError,
  collectCompositionCandidates,
  lexicalCandidates,
  literalCompositionVariants,
  literalGroundingVariants,
  literalSimilarityVariants,
  main,
  mergeCompositionReports,
  parseArgs,
  parseCompositionPrior,
  runCli,
  runCompositionRepairGraph,
  selectCompositionTargets,
  stageStatsOf,
} from '../eval/graph/composition-repair.js';
import type {
  CompositionGraphReport,
  CompositionPriorReport,
  CompositionRepairCase,
  CompositionStage,
} from '../eval/graph/composition-repair.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { LiteralValueSource } from '../eval/graph/literal-repair.js';
import type { Runner } from '../eval/graph/fidelity.js';

const GRAPHS: readonly CypherBenchGraph[] = [
  'movie',
  'politics',
  'fictional_character',
  'geography',
  'company',
  'nba',
  'flight_accident',
];

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Genre|name': ['comedy film', 'comedy', 'action thriller', 'film based on a novel', 'animated film', 'drama'],
  'Position|name': [
    'power forward',
    'Foreign Affairs Minister of Iran',
    'Foreign Affairs Minister',
    'minister of Italian Africa of the Kingdom of Italy',
    'minister of Italian Africa',
  ],
  'Country|name': ['Iran', 'Kingdom of Italy', 'Hellenic Republic of Greece', 'Switzerland'],
  'Organization|name': ['Ministry of Foreign Affairs of the Hellenic Republic of Greece', 'Ministry of Foreign Affairs'],
  'Person|name': ['David Warner', "Downy O'Drake"],
  'Award|name': ['Gaudí a la millor actriu secundària', 'Gaudí Award for Best Actor', 'Gaudí Award for Best Supporting Actress'],
  'Airline|name': ['Air Ontario'],
  'Flight|name': ['Air Ontario Flight 1363'],
  'Engine|name': ['comedy film', 'boom', 'explode-string'],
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

function priorCase(
  qid: string,
  graph: string,
  query: string,
  fixed = false,
  repaired = query,
  bucket = 'literal-name-mismatch',
): CompositionPriorReport['cases'][number] {
  return { qid, graph, query, repaired, bucket, features: [], fixed };
}

function priorOf(cases: readonly ReturnType<typeof priorCase>[]): CompositionPriorReport {
  return { kind: 'cypher-mutation-repair-merged', cases };
}

function filler(prefix: string, graph: CypherBenchGraph, count: number): {
  readonly prior: CompositionPriorReport;
  readonly corpus: CypherBenchCorpus;
} {
  const cases = [];
  const bench = [];
  for (let index = 0; index < count; index += 1) {
    const qid = `${prefix}-${String(index)}`;
    cases.push(priorCase(qid, graph, 'RETURN 1'));
    bench.push(caseOf(qid, graph, 'RETURN 1'));
  }
  return { prior: priorOf(cases), corpus: corpusOf(bench) };
}

describe('constants', () => {
  it('freezes the stages, residual counts and prior passing count', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(KIND).toBe('cypher-composition-repair-graph');
    expect(MERGED_KIND).toBe('cypher-composition-repair-merged');
    expect(MECHANISM_ID).toBe('cypher-execution-guided-composition-repair');
    expect(ARM).toBe('official-zero-shot-composition-repair');
    expect(STAGES).toEqual([
      'literal-grounding',
      'lexical-similarity',
      'literal-composition',
      'direction-composition',
    ]);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(PRIOR_PASSED).toBe(BASELINE_PASSED + 570);
    expect(SELECTED_TOTAL).toBe(166);
    expect(DEFAULT_OUT).toBe('eval/out/composition-repair.json');
    expect(Object.values(TARGET_BY_GRAPH).reduce((left, right) => left + right, 0)).toBe(SELECTED_TOTAL);
  });
});

describe('lexicalCandidates', () => {
  it('ranks case variants, suffix expansions and prefix neighbours above unrelated values', () => {
    expect(lexicalCandidates('Power Forward', ['power forward', 'Power Forward', 'center'], 2)[0])
      .toBe('power forward');
    expect(lexicalCandidates('comedy', ['comedy film', 'comedy', 'drama'], 1)).toEqual(['comedy film']);
    expect(lexicalCandidates('Animation', ['animated film', 'drama'], 1)).toEqual(['animated film']);
    expect(lexicalCandidates('Foreign Affairs Minister', VALUES['Position|name'] as readonly string[], 1))
      .toEqual(['Foreign Affairs Minister of Iran']);
  });

  it('covers token reordering and phrase expansions in stored values', () => {
    const ranked = lexicalCandidates('Novel', VALUES['Genre|name'] as readonly string[], 3);
    expect(ranked).toContain('film based on a novel');
    expect(lexicalCandidates('novel', ['novel film', 'film based on a novel'], 2)).toEqual([
      'novel film',
      'film based on a novel',
    ]);
  });

  it('returns nothing for literals without content tokens, empty value lists or a zero cap', () => {
    expect(lexicalCandidates('the of', ['anything'])).toEqual([]);
    expect(lexicalCandidates('comedy', [])).toEqual([]);
    expect(lexicalCandidates('comedy', ['comedy film'], 0)).toEqual([]);
    expect(lexicalCandidates('comedy', ['', '   '])).toEqual([]);
    expect(lexicalCandidates('zzzz', ['comedy film'])).toEqual([]);
  });

  it('deduplicates stored values and keeps ties deterministic by length then spelling', () => {
    expect(lexicalCandidates('alpha', ['alpha zeta', 'alpha beta', 'alpha beta'], 2))
      .toEqual(['alpha beta', 'alpha zeta']);
    expect(lexicalCandidates('ab', ['ac'])).toEqual([]);
  });
});

describe('literalGroundingVariants', () => {
  it('replaces a unique case or affix grounding that the previous chain skipped', async () => {
    expect(await literalGroundingVariants(
      "MATCH (p:Position {name: 'Power Forward'}) RETURN p.name",
      sourceOf(),
    )).toEqual(["MATCH (p:Position {name: 'power forward'}) RETURN p.name"]);
  });

  it('escapes apostrophes in the quoted replacement and deduplicates repeated literals', async () => {
    const variants = await literalGroundingVariants(
      "MATCH (a:Person {name: 'Downy O Drake'}) RETURN a.name",
      sourceOf({ 'Person|name': ["Downy O'Drake"] }),
    );
    expect(variants).toEqual(["MATCH (a:Person {name: 'Downy O\\'Drake'}) RETURN a.name"]);
  });

  it('skips unlabeled contexts, exact matches, ambiguous matches and missing values', async () => {
    expect(await literalGroundingVariants("MATCH (n) WHERE n.name = 'comedy' RETURN n", sourceOf())).toEqual([]);
    expect(await literalGroundingVariants("MATCH (g:Genre {name: 'comedy'}) RETURN g.name", sourceOf())).toEqual([]);
    expect(await literalGroundingVariants(
      "MATCH (g:Genre {name: 'comedy'}) RETURN g.name",
      sourceOf({ 'Genre|name': ['comedy film', 'comedy theatre'] }),
    )).toEqual([]);
    expect(await literalGroundingVariants("MATCH (g:Genre {name: 'unknown'}) RETURN g.name", sourceOf())).toEqual([]);
  });
});

describe('literalSimilarityVariants', () => {
  it('replaces each literal with its top lexical candidates', async () => {
    const variants = await literalSimilarityVariants(
      "MATCH (g:Genre {name: 'Animation'}) RETURN g.name",
      sourceOf(),
      1,
    );
    expect(variants).toEqual(["MATCH (g:Genre {name: 'animated film'}) RETURN g.name"]);
  });

  it('produces several candidates up to the cap and skips no-op replacements', async () => {
    const variants = await literalSimilarityVariants(
      "MATCH (g:Genre {name: 'comedy'}) RETURN g.name",
      sourceOf(),
      3,
    );
    expect(variants).toEqual(["MATCH (g:Genre {name: 'comedy film'}) RETURN g.name"]);
  });

  it('skips contexts without labels and labels with no stored values', async () => {
    expect(await literalSimilarityVariants("MATCH (n) WHERE n.name = 'x' RETURN n", sourceOf())).toEqual([]);
    expect(await literalSimilarityVariants("MATCH (m:Movie {name: 'Alpha'}) RETURN m.name", sourceOf())).toEqual([]);
  });
});

describe('literalCompositionVariants', () => {
  it('merges two same-property literals into the stored value that contains both', async () => {
    const variants = await literalCompositionVariants(
      "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'action'}) WHERE EXISTS { (m)-[:hasGenre]->(:Genre {name: 'thriller'}) } RETURN m.name",
      sourceOf(),
    );
    expect(variants).toEqual([
      "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'action thriller'}) WHERE EXISTS { (m)-[:hasGenre]->(:Genre {name: 'action thriller'}) } RETURN m.name",
    ]);
  });

  it('expands a literal with tokens of a second literal in the query', async () => {
    const variants = await literalCompositionVariants(
      "MATCH (p:Position {name: 'Foreign Affairs Minister'})-[:belongsTo]->(c:Country {name: 'Iran'}) RETURN p.name",
      sourceOf(),
    );
    expect(variants).toContain(
      "MATCH (p:Position {name: 'Foreign Affairs Minister of Iran'})-[:belongsTo]->(c:Country {name: 'Iran'}) RETURN p.name",
    );
  });

  it('combines Air Ontario and 1363 into the stored flight name', async () => {
    const variants = await literalCompositionVariants(
      "MATCH (f:Flight {name: '1363'})-[:operatedBy]->(a:Airline {name: 'Air Ontario'}) RETURN f.name",
      sourceOf(),
    );
    expect(variants).toContain(
      "MATCH (f:Flight {name: 'Air Ontario Flight 1363'})-[:operatedBy]->(a:Airline {name: 'Air Ontario'}) RETURN f.name",
    );
  });

  it('orders equal-token candidates by length and skips a stopword second literal', async () => {
    const variants = await literalCompositionVariants(
      "MATCH (g:Genre {name: 'comedy'}), (:Genre {name: 'film'}) RETURN g.name",
      sourceOf({ 'Genre|name': ['comedy film', 'comedy-film'] }),
    );
    expect(variants).toHaveLength(2);
    expect(variants[0]).toContain("'comedy film'");
    expect(variants[1]).toContain("'comedy-film'");
    expect(await literalCompositionVariants(
      "MATCH (g:Genre {name: 'comedy'}), (:Genre {name: 'the'}) RETURN g.name",
      sourceOf(),
    )).toEqual([]);
  });

  it('returns nothing for tokenless pairs, unlabeled contexts or no matching stored value', async () => {
    expect(await literalCompositionVariants("MATCH (g:Genre {name: 'the'}) RETURN g.name", sourceOf())).toEqual([]);
    expect(await literalCompositionVariants("MATCH (n) WHERE n.name = 'x' RETURN n", sourceOf())).toEqual([]);
    expect(await literalCompositionVariants(
      "MATCH (a:Genre {name: 'comedy'}), (b:Genre {name: 'drama'}) RETURN a.name, b.name",
      sourceOf({ 'Genre|name': ['comedy film', 'comedy'] }),
    )).toEqual([]);
  });
});

describe('collectCompositionCandidates', () => {
  it('emits grounding and direction-composed candidates and caps the list', async () => {
    const query = "MATCH (p:Player)-[:playsPosition]->(pos:Position {name: 'Power Forward'}) RETURN p.name";
    const narrow = sourceOf({ 'Position|name': ['power forward'] });
    const candidates = await collectCompositionCandidates(query, undefined, { values: narrow });
    expect(candidates.map((item) => item.stage)).toEqual(['literal-grounding', 'direction-composition']);
    expect(candidates[0]?.query).toBe(
      "MATCH (p:Player)-[:playsPosition]->(pos:Position {name: 'power forward'}) RETURN p.name",
    );
    expect(candidates[1]?.query).toBe(
      "MATCH (p:Player)<-[:playsPosition]-(pos:Position {name: 'power forward'}) RETURN p.name",
    );
    const capped = await collectCompositionCandidates(query, undefined, { values: narrow }, 1);
    expect(capped).toHaveLength(1);
    expect(capped[0]?.stage).toBe('literal-grounding');
    expect(await collectCompositionCandidates(query, undefined, { values: narrow }, 0)).toEqual([]);
  });

  it('also mutates the seed query and removes duplicates across bases', async () => {
    const query = "MATCH (g:Genre {name: 'Animation'}) RETURN g.name";
    const seed = "MATCH (g:Genre {name: 'Animation'}) RETURN g.name";
    const fromSeed = "MATCH (g:Genre {name: 'fantasy'}) RETURN g.name";
    const candidates = await collectCompositionCandidates(query, seed, { values: sourceOf() });
    expect(candidates.every((item) => item.query !== query)).toBe(true);
    const withSeed = await collectCompositionCandidates(
      query,
      fromSeed,
      { values: sourceOf({ 'Genre|name': ['animated film', 'anime'] }) },
      2,
    );
    expect(withSeed.length).toBeGreaterThan(0);
  });

  it('caps direction variants, skips already-seen direction variants and returns nothing when unmutatable', async () => {
    const query = "MATCH (p:Player)-[:playsPosition]->(pos:Position {name: 'Power Forward'})-[:playsFor]->(t:Team) RETURN p.name";
    const narrow = sourceOf({ 'Position|name': ['power forward'] });
    const capped = await collectCompositionCandidates(query, undefined, { values: narrow }, 2);
    expect(capped).toHaveLength(2);
    expect(capped[1]?.stage).toBe('direction-composition');
    const flipped = "MATCH (p:Player)<-[:playsPosition]-(pos:Position {name: 'Power Forward'}) RETURN p.name";
    const forward = "MATCH (p:Player)-[:playsPosition]->(pos:Position {name: 'Power Forward'}) RETURN p.name";
    const both = await collectCompositionCandidates(forward, flipped, { values: narrow });
    const queries = both.map((item) => item.query);
    expect(new Set(queries).size).toBe(queries.length);
    expect(await collectCompositionCandidates('RETURN 1', undefined, { values: sourceOf() })).toEqual([]);
  });
});

describe('parseCompositionPrior', () => {
  it('parses a round-498 merged report and defaults missing fixed to false', () => {
    const parsed = parseCompositionPrior(JSON.stringify({
      kind: 'cypher-mutation-repair-merged',
      cases: [
        { qid: 'a', graph: 'movie', query: 'RETURN 1', repaired: 'RETURN 2', bucket: 'b', features: ['f'] },
        { qid: 'b', graph: 'movie', query: 'RETURN 1', repaired: 'RETURN 1', bucket: 'b', features: [], fixed: true },
      ],
    }));
    expect(parsed.kind).toBe('cypher-mutation-repair-merged');
    expect(parsed.cases[0]?.fixed).toBe(false);
    expect(parsed.cases[1]?.fixed).toBe(true);
  });

  it('rejects malformed reports', () => {
    expect(() => parseCompositionPrior('{')).toThrow(CompositionRepairError);
    expect(() => parseCompositionPrior('null')).toThrow('prior report is not an object');
    expect(() => parseCompositionPrior('{"kind":"other","cases":[]}'))
      .toThrow('expected cypher-mutation-repair-merged');
    expect(() => parseCompositionPrior('{"kind":"cypher-mutation-repair-merged"}'))
      .toThrow('no cases array');
    expect(() => parseCompositionPrior('{"kind":"cypher-mutation-repair-merged","cases":[{"graph":"movie","query":"q","repaired":"q"}]}'))
      .toThrow('has no qid');
    expect(() => parseCompositionPrior('{"kind":"cypher-mutation-repair-merged","cases":[{"qid":"a","graph":"movie","query":"q"}]}'))
      .toThrow('lacks graph, query or repaired');
  });
});

describe('selectCompositionTargets', () => {
  it('selects the unfixed prior cases, attaches seeds, sorts and enforces the frozen count', () => {
    const fillerData = filler('movie', 'movie', 28);
    const prior = priorOf([
      ...fillerData.prior.cases,
      priorCase('movie-z', 'movie', "MATCH (g:Genre {name: 'comedy'}) RETURN g.name"),
      priorCase('movie-fixed', 'movie', 'RETURN 2', true),
      priorCase('other', 'nba', 'RETURN 3'),
    ]);
    const corpus = corpusOf([
      ...fillerData.corpus.cases,
      caseOf('movie-z', 'movie', 'RETURN 4', [['A']]),
      caseOf('movie-fixed', 'movie', 'RETURN 4', [['A']]),
      caseOf('other', 'nba', 'RETURN 4', [['A']]),
    ]);
    const seeds = new Map([['movie-z', 'RETURN 5']]);
    const targets = selectCompositionTargets(prior, corpus, 'movie', seeds);
    expect(targets).toHaveLength(29);
    const chosen = targets.find((item) => item.qid === 'movie-z');
    expect(chosen?.repaired).toBe('RETURN 5');
    expect(chosen?.answer).toEqual([['A']]);
    expect(selectCompositionTargets(prior, corpus, 'movie')).toHaveLength(29);
    expect(selectCompositionTargets(prior, corpus, 'movie')[0]?.qid).toBe('movie-0');
  });

  it('rejects duplicates, missing corpus cases, empty queries and the wrong count', () => {
    expect(() => selectCompositionTargets(
      priorOf([priorCase('a', 'movie', 'RETURN 1'), priorCase('a', 'movie', 'RETURN 1')]),
      corpusOf([caseOf('a', 'movie', 'RETURN 1')]),
      'movie',
    )).toThrow('duplicate prior case a');
    expect(() => selectCompositionTargets(
      priorOf([priorCase('a', 'movie', 'RETURN 1')]),
      corpusOf([]),
      'movie',
    )).toThrow('a is not in the corpus');
    expect(() => selectCompositionTargets(
      priorOf([priorCase('a', 'movie', '')]),
      corpusOf([caseOf('a', 'movie', 'RETURN 1')]),
      'movie',
    )).toThrow('a has no query');
    expect(() => selectCompositionTargets(priorOf([]), corpusOf([]), 'movie'))
      .toThrow('selected 0 residual failures, the frozen count is 29');
  });
});

function graphReport(
  graph: CypherBenchGraph,
  cases: readonly CompositionRepairCase[],
): CompositionGraphReport {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected: TARGET_BY_GRAPH[graph],
    changed: cases.filter((item) => item.reason !== 'unchanged').length,
    fixed: cases.filter((item) => item.fixed).length,
    costCny: 0,
    cases,
  };
}

function caseRecord(
  qid: string,
  query: string,
  fixed: boolean,
  reason: CompositionRepairCase['reason'],
  stage: CompositionStage = STAGES[0],
): CompositionRepairCase {
  return {
    qid,
    query,
    repaired: query,
    bucket: 'literal-name-mismatch',
    features: [],
    stage,
    fixed,
    reason,
  };
}

const PROBE = /^MATCH \(n:`?(\w+)`?\) WHERE n\.`?(\w+)`? IS NOT NULL RETURN DISTINCT/;

function probeRows(statement: string): { columns: string[]; rows: Record<string, unknown>[] } | undefined {
  const probe = PROBE.exec(statement);
  if (probe === null) return undefined;
  const values = VALUES[`${probe[1] as string}|${probe[2] as string}`] ?? [];
  return { columns: ['value'], rows: values.map((value) => ({ value })) };
}

function flightRunner(): Runner {
  return async (statement: string) => {
    const probe = probeRows(statement);
    if (probe !== undefined) return probe;
    if (statement.includes('(e:Engine') && statement.includes('explode-string')) throw 'exploded';
    if (statement.includes('(e:Engine')) throw new Error('boom');
    if (statement.includes('<-[:playsPosition]-') && statement.includes("'power forward'")) return rowsOf('A');
    if (statement.includes("'comedy film'") && !statement.includes('(e:Engine')) return rowsOf('A');
    if ((statement.match(/'action thriller'/g) ?? []).length >= 2) return rowsOf('A');
    if (statement.includes("'power forward'")) return rowsOf('A');
    return rowsOf('WRONG');
  };
}

describe('runCompositionRepairGraph', () => {
  it('fixes grounding, lexical, composition and direction candidates; records still-wrong, engine errors and unchanged', async () => {
    const total = TARGET_BY_GRAPH.flight_accident;
    const priorCases = [
      priorCase('f-ground', 'flight_accident', "MATCH (p:Position {name: 'Power Forward'}) RETURN p.name"),
      priorCase('f-lex', 'flight_accident', "MATCH (g:Genre {name: 'comedy'}) RETURN g.name"),
      priorCase('f-comp', 'flight_accident', "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'action'}), (:Genre {name: 'thriller'}) RETURN m.name"),
      priorCase('f-dir', 'flight_accident', "MATCH (p:Player)-[:playsPosition]->(pos:Position {name: 'Power Forward'}) RETURN p.name"),
      priorCase('f-err', 'flight_accident', "MATCH (e:Engine {name: 'comedy'}) RETURN e.name"),
      priorCase('f-str', 'flight_accident', "MATCH (e:Engine {name: 'explode'}) RETURN e.name"),
      priorCase('f-wrong', 'flight_accident', "MATCH (g:Genre {name: 'Animation'}) RETURN g.name"),
      priorCase('f-none', 'flight_accident', 'RETURN 1'),
    ];
    for (let index = priorCases.length; index < total; index += 1) {
      priorCases.push(priorCase(`f-${String(index)}`, 'flight_accident', 'RETURN 1'));
    }
    const benchCases = priorCases.map((item, index) => {
      const answer = index === 0 ? [['A']] : index === 1 ? [['A']]
        : index === 2 ? [['A']] : index === 3 ? [['A']] : [['NEVER']];
      return caseOf(item.qid, 'flight_accident', item.query, answer);
    });
    const report = await runCompositionRepairGraph({
      graph: 'flight_accident',
      prior: priorOf(priorCases),
      corpus: corpusOf(benchCases),
      run: flightRunner(),
      log: vi.fn(),
      maxCandidates: 40,
    });
    expect(report.selected).toBe(total);
    expect(report.fixed).toBe(4);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('f-ground')?.fixed).toBe(true);
    expect(byQid.get('f-ground')?.stage).toBe('literal-grounding');
    expect(byQid.get('f-lex')?.fixed).toBe(true);
    expect(byQid.get('f-lex')?.stage).toBe('lexical-similarity');
    expect(byQid.get('f-comp')?.fixed).toBe(true);
    expect(byQid.get('f-comp')?.stage).toBe('literal-composition');
    expect(byQid.get('f-dir')?.fixed).toBe(true);
    expect(byQid.get('f-err')?.reason).toBe('engine-error');
    expect(byQid.get('f-err')?.error).toContain('boom');
    expect(byQid.get('f-str')?.reason).toBe('engine-error');
    expect(byQid.get('f-str')?.error).toBe('exploded');
    expect(byQid.get('f-wrong')?.reason).toBe('still-wrong');
    expect(byQid.get('f-wrong')?.error).toBeUndefined();
    expect(byQid.get('f-none')?.reason).toBe('unchanged');
    const unchanged = report.cases.filter((item) => item.reason === 'unchanged').length;
    expect(report.changed).toBe(report.cases.length - unchanged);
  });

  it('passes a seed repaired query into candidate generation', async () => {
    const total = TARGET_BY_GRAPH.flight_accident;
    const priorCases = [priorCase('f-0', 'flight_accident', "MATCH (g:Genre {name: 'Animation'}) RETURN g.name")];
    for (let index = 1; index < total; index += 1) {
      priorCases.push(priorCase(`f-${String(index)}`, 'flight_accident', 'RETURN 1'));
    }
    const benchCases = priorCases.map((item, index) => caseOf(
      item.qid,
      'flight_accident',
      item.query,
      index === 0 ? [['A']] : [['NEVER']],
    ));
    const seen: string[] = [];
    const report = await runCompositionRepairGraph({
      graph: 'flight_accident',
      prior: priorOf(priorCases),
      corpus: corpusOf(benchCases),
      seeds: new Map([['f-0', "MATCH (g:Genre {name: 'comedy'}) RETURN g.name"]]),
      run: async (statement: string) => {
        seen.push(statement);
        const probe = probeRows(statement);
        if (probe !== undefined) return probe;
        if (statement.includes("'comedy film'") && !statement.includes("'Animation'")) return rowsOf('A');
        return rowsOf('WRONG');
      },
      maxCandidates: 40,
    });
    expect(report.cases.find((item) => item.qid === 'f-0')?.fixed).toBe(true);
    expect(seen.some((item) => item.includes("'comedy film'"))).toBe(true);
  });
});

describe('stageStatsOf', () => {
  it('counts fired and accepted cases per stage and skips unchanged', () => {
    const cases: CompositionRepairCase[] = [
      caseRecord('a', 'q', true, 'fixed', 'literal-grounding'),
      caseRecord('b', 'q', false, 'still-wrong', 'lexical-similarity'),
      caseRecord('c', 'q', true, 'fixed', 'direction-composition'),
      caseRecord('d', 'q', false, 'unchanged', 'literal-grounding'),
      caseRecord('e', 'q', false, 'engine-error', 'direction-composition'),
    ];
    expect(stageStatsOf(cases)).toEqual({
      'literal-grounding': { fired: 1, fixed: 1 },
      'lexical-similarity': { fired: 1, fixed: 0 },
      'literal-composition': { fired: 0, fixed: 0 },
      'direction-composition': { fired: 2, fixed: 1 },
    });
  });
});

function frozenReport(graph: CypherBenchGraph, patch: Partial<CompositionGraphReport> = {}): CompositionGraphReport {
  const count = TARGET_BY_GRAPH[graph];
  const cases = Array.from({ length: count }, (_, index) => caseRecord(`${graph}-${String(index)}`, 'RETURN 1', false, 'still-wrong'));
  return { ...graphReport(graph, cases), ...patch };
}

describe('mergeCompositionReports', () => {
  it('pools seven reports, computes the projected reading and stage stats', () => {
    const reports = GRAPHS.map((graph) => frozenReport(graph));
    // replace first movie case to make fixed 2 across the pool
    const movieReport = reports[0] as CompositionGraphReport;
    const movieCases = movieReport.cases.map((item, index) => (index < 2
      ? caseRecord(item.qid, item.query, true, 'fixed', 'lexical-similarity')
      : item));
    reports[0] = graphReport('movie', movieCases);
    const merged = mergeCompositionReports(reports);
    expect(merged.fixed).toBe(2);
    expect(merged.passAfter).toBe(PRIOR_PASSED + 2);
    expect(merged.accuracyPercent).toBe(Math.round(((PRIOR_PASSED + 2) / TOTAL) * 100 * 10000) / 10000);
    expect(merged.deltaPp).toBe(Math.round((((PRIOR_PASSED + 2 - BASELINE_PASSED) / TOTAL) * 100) * 10000) / 10000);
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.stageStats['lexical-similarity']).toEqual({ fired: 2, fixed: 2 });
  });

  it('rejects empty, malformed, duplicate, missing and inconsistent reports', () => {
    expect(() => mergeCompositionReports([])).toThrow('merge needs at least one graph report');
    const base = frozenReport('movie');
    expect(() => mergeCompositionReports([{ ...base, kind: 'wrong' as typeof KIND }])).toThrow('report kind is wrong');
    expect(() => mergeCompositionReports([{ ...base, schemaVersion: 2 }])).toThrow('expected 1');
    expect(() => mergeCompositionReports([{ ...base, mechanism: 'x' as typeof MECHANISM_ID }]))
      .toThrow('names x/official-zero-shot-composition-repair');
    expect(() => mergeCompositionReports([base, base])).toThrow('duplicate report for graph movie');
    const onlyMovie = GRAPHS.filter((graph) => graph !== 'nba').map((graph) => frozenReport(graph));
    expect(() => mergeCompositionReports(onlyMovie)).toThrow('missing graph report(s): nba');
    expect(() => mergeCompositionReports([{ ...base, selected: 1 }])).toThrow('selected 1, the frozen count is 29');
    expect(() => mergeCompositionReports([{ ...base, cases: base.cases.slice(1) }]))
      .toThrow('28 cases for 29 selected');
    expect(() => mergeCompositionReports([{ ...base, fixed: 3 }])).toThrow('declared fixed/changed disagree');
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations and defaults out', () => {
    expect(parseArgs(['--graph', 'movie', '--prior', 'p.json', '--corpus', 'c.json'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      prior: 'p.json',
      seed: undefined,
      corpus: 'c.json',
      out: DEFAULT_OUT,
    });
    expect(parseArgs([
      '--graph', 'movie', '--prior', 'p.json', '--seed', 's.json', '--corpus', 'c.json', '--out', 'o.json',
    ])).toEqual({
      kind: 'graph',
      graph: 'movie',
      prior: 'p.json',
      seed: 's.json',
      corpus: 'c.json',
      out: 'o.json',
    });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'm.json']))
      .toEqual({ kind: 'merge', inputs: ['a.json', 'b.json'], out: 'm.json' });
  });

  it('rejects missing values, unknown flags, bad graphs, empty merges and missing paths', () => {
    expect(() => parseArgs(['--graph'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--graph', '--prior'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--what'])).toThrow('unrecognized argument: --what');
    expect(() => parseArgs(['--merge', ','])).toThrow('--merge needs at least one path');
    expect(() => parseArgs(['--prior', 'p.json', '--corpus', 'c.json'])).toThrow('--graph is required');
    expect(() => parseArgs(['--graph', 'nope', '--prior', 'p.json', '--corpus', 'c.json']))
      .toThrow('--graph must be one of');
    expect(() => parseArgs(['--graph', 'movie', '--prior', 'p.json'])).toThrow('--prior and --corpus are required');
  });
});

describe('runCli and main', () => {
  function fixtureDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'composition-repair-'));
    const total = TARGET_BY_GRAPH.flight_accident;
    const priorCases = [priorCase('f-0', 'flight_accident', "MATCH (g:Genre {name: 'comedy'}) RETURN g.name")];
    for (let index = 1; index < total; index += 1) {
      priorCases.push(priorCase(`f-${String(index)}`, 'flight_accident', 'RETURN 1'));
    }
    const corpus = priorCases.map((item, index) => ({
      qid: item.qid,
      graph: 'flight_accident',
      nl_question: 'q',
      gold_cypher: item.query,
      answer_json: JSON.stringify(index === 0 ? [['A']] : [['NEVER']]),
    }));
    const seed = {
      kind: 'cypher-residual-repair-merged',
      cases: [{ qid: 'f-0', graph: 'flight_accident', query: priorCases[0]?.query, repaired: priorCases[0]?.query, bucket: 'b', features: [] }],
    };
    writeFileSync(join(dir, 'prior.json'), JSON.stringify(priorCases.length === 0 ? {} : {
      kind: 'cypher-mutation-repair-merged',
      cases: priorCases,
    }));
    writeFileSync(join(dir, 'seed.json'), JSON.stringify(seed));
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify(corpus));
    return dir;
  }

  it('runs a graph with an injected runner, writes the report and logs', async () => {
    const dir = fixtureDir();
    const logs: string[] = [];
    const out = join(dir, 'out.json');
    const reopened: unknown[] = [];
    const code = await runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--seed', join(dir, 'seed.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', out,
    ], {
      run: async (statement: string) => {
        const probe = probeRows(statement);
        if (probe !== undefined) return probe;
        if (statement.includes("'comedy film'")) return rowsOf('A');
        return rowsOf('WRONG');
      },
      log: (line) => logs.push(line),
      openStore: async () => {
        throw new Error('openStore must not be called');
      },
    });
    expect(code).toBe(0);
    expect(logs[logs.length - 1]).toContain('flight_accident: 1/13 residual failures fixed');
    const report = JSON.parse(readFileSync(out, 'utf8')) as CompositionGraphReport;
    expect(report.fixed).toBe(1);
    expect(reopened).toEqual([]);
  });

  it('opens and closes a store when no runner is injected and rejects a missing store', async () => {
    const dir = fixtureDir();
    let closed = false;
    const code = await runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', join(dir, 'out.json'),
    ], {
      log: () => undefined,
      openStore: async () => ({
        run: async (statement: string) => probeRows(statement) ?? rowsOf('WRONG'),
        close: async () => { closed = true; },
      }) as never,
    });
    expect(code).toBe(0);
    expect(closed).toBe(true);
    await expect(runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', join(dir, 'out.json'),
    ], {
      log: () => undefined,
      openStore: async () => undefined as never,
    })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
  });

  it('uses the default store opener and default logger when they are not injected', async () => {
    const dir = fixtureDir();
    await expect(runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', join(dir, 'out.json'),
    ], { env: {}, log: () => undefined })).rejects.toThrow('no store: set NEO4J_PASSWORD');
    const files: string[] = [];
    for (const graph of GRAPHS) {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(frozenReport(graph)));
      files.push(path);
    }
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(runCli(['--merge', files.join(','), '--out', join(dir, 'merged.json')])).resolves.toBe(0);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('composition repair: fixed 0/166'));
    spy.mockRestore();
  });

  it('merges through the CLI and can be called through main', async () => {
    const dir = fixtureDir();
    const files: string[] = [];
    for (const graph of GRAPHS) {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(frozenReport(graph)));
      files.push(path);
    }
    const logs: string[] = [];
    const out = join(dir, 'merged.json');
    const code = await main(['--merge', files.join(','), '--out', out], {
      log: (line) => logs.push(line),
      env: process.env,
    });
    expect(code).toBe(0);
    expect(logs[0]).toContain('composition repair: fixed 0/166 residual failures');
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { cases: unknown[] };
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
  });
});
