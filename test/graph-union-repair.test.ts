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
  SCHEMA_VERSION,
  SELECTED_TOTAL,
  TARGET_BY_GRAPH,
  TOTAL,
  UNION_RULES,
  UNION_STAGES,
  UnionRepairError,
  collectUnionRewrites,
  main,
  mergeUnionReports,
  parseArgs,
  parsePriorFixed,
  parseProtocolMerged,
  rewriteUnion,
  runCli,
  runUnionRepairGraph,
  selectUnionTargets,
  stageStatsOf,
} from '../eval/graph/union-repair.js';
import type {
  ProtocolMerged,
  UnionGraphReport,
  UnionRepairCase,
  UnionSources,
} from '../eval/graph/union-repair.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { EngineRows, Runner } from '../eval/graph/fidelity.js';

const CYPHER_GRAPHS: readonly CypherBenchGraph[] = [
  'movie',
  'politics',
  'fictional_character',
  'geography',
  'company',
  'nba',
  'flight_accident',
];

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

const FILLER = 'MATCH (p:Movie) RETURN p.name';

const QUERY_UA = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Drama'}) RETURN count(DISTINCT m) AS count UNION ALL MATCH (m:Movie)-[:producedBy]->(:ProductionCompany {name: 'ACME'}) RETURN count(DISTINCT m) AS count";
const COLLAPSED_UA = "CALL { MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Drama'}) RETURN DISTINCT m AS n UNION MATCH (m:Movie)-[:producedBy]->(:ProductionCompany {name: 'ACME'}) RETURN DISTINCT m AS n } WITH DISTINCT n RETURN count(n)";

const QUERY_ULIT = "MATCH (m:Movie)-[:hasWriter]->(:Genre {name: 'Novel'}) RETURN count(DISTINCT m) AS count UNION MATCH (m:Movie)-[:hasWriter]->(:Genre {name: 'Drama'}) RETURN count(DISTINCT m) AS count";
const COLLAPSED_ULIT = "CALL { MATCH (m:Movie)-[:hasWriter]->(:Genre {name: 'Novel'}) RETURN DISTINCT m AS n UNION MATCH (m:Movie)-[:hasWriter]->(:Genre {name: 'Drama'}) RETURN DISTINCT m AS n } WITH DISTINCT n RETURN count(n)";
const GROUNDED_ULIT = "CALL { MATCH (m:Movie)-[:hasWriter]->(:Genre {name: 'novel'}) RETURN DISTINCT m AS n UNION MATCH (m:Movie)-[:hasWriter]->(:Genre {name: 'Drama'}) RETURN DISTINCT m AS n } WITH DISTINCT n RETURN count(n)";

const QUERY_IN = "MATCH (m:Movie)-[:writtenBy|hasCastMember]->(p:Person) WHERE m.name IN ['Rocky Balboa', 'Creed'] RETURN DISTINCT p.name";
const SPLIT_IN = "CALL { MATCH (m:Movie {name: 'Rocky Balboa'})-[:writtenBy]->(p:Person) RETURN DISTINCT p AS n UNION MATCH (m:Movie {name: 'Creed'})-[:hasCastMember]->(p:Person) RETURN DISTINCT p AS n } WITH DISTINCT n RETURN n.name";

const QUERY_STILL = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Thriller'}) RETURN count(DISTINCT m) AS count UNION ALL MATCH (m:Movie) RETURN count(DISTINCT m) AS count";
const QUERY_ENGINE = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Horror'}) RETURN count(DISTINCT m) AS count UNION ALL MATCH (m:Movie) RETURN count(DISTINCT m) AS count";
const QUERY_ENGINE_STR = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Action'}) RETURN count(DISTINCT m) AS count UNION ALL MATCH (m:Movie) RETURN count(DISTINCT m) AS count";

interface SpecialCase {
  readonly qid: string;
  readonly outcome: string;
  readonly query: string;
  readonly gold: string;
  readonly answer: readonly (readonly unknown[])[];
}

const SPECIAL: readonly SpecialCase[] = [
  { qid: 'q-ua', outcome: 'wrong', query: QUERY_UA, gold: COLLAPSED_UA, answer: [[7]] },
  { qid: 'q-ulit', outcome: 'wrong', query: QUERY_ULIT, gold: GROUNDED_ULIT, answer: [[5]] },
  { qid: 'q-in', outcome: 'wrong', query: QUERY_IN, gold: SPLIT_IN, answer: [['Sylvester Stallone']] },
  { qid: 'q-still', outcome: 'wrong', query: QUERY_STILL, gold: FILLER, answer: [['Wanted']] },
  { qid: 'q-engine', outcome: 'engine-error', query: QUERY_ENGINE, gold: FILLER, answer: [['X']] },
  { qid: 'q-engine-str', outcome: 'engine-error', query: QUERY_ENGINE_STR, gold: FILLER, answer: [['X']] },
  { qid: 'q-unchanged', outcome: 'wrong', query: FILLER, gold: FILLER, answer: [['X']] },
];

const FILLER_COUNT = TARGET_BY_GRAPH.movie - SPECIAL.length;

function fillerQids(): readonly string[] {
  return Array.from({ length: FILLER_COUNT }, (_, index) => `f-${String(index).padStart(3, '0')}`);
}

function movieCorpusAll(): CypherBenchCorpus {
  return corpusOf([
    ...SPECIAL.map((item) => caseOf(item.qid, 'movie', item.gold, item.answer)),
    caseOf('q-prior-1', 'movie', FILLER, [['X']]),
    caseOf('q-prior-2', 'movie', FILLER, [['X']]),
    caseOf('q-pass', 'movie', FILLER, [['X']]),
    caseOf('q-elsewhere', 'politics', FILLER, [['X']]),
    ...fillerQids().map((qid) => caseOf(qid, 'movie', FILLER, [['X']])),
  ]);
}

const movieCorpus = movieCorpusAll();

function movieMerged(): ProtocolMerged {
  const failures = [
    ...SPECIAL.map((item) => ({
      qid: item.qid,
      graph: 'movie',
      outcome: item.outcome,
      query: item.query,
    })),
    { qid: 'q-prior-1', graph: 'movie', outcome: 'wrong', query: FILLER },
    { qid: 'q-prior-2', graph: 'movie', outcome: 'wrong', query: FILLER },
    { qid: 'q-pass', graph: 'movie', outcome: 'passed', query: FILLER },
    { qid: 'q-elsewhere', graph: 'politics', outcome: 'wrong', query: FILLER },
    ...fillerQids().map((qid) => ({ qid, graph: 'movie', outcome: 'wrong', query: FILLER })),
  ];
  return { total: TOTAL, passed: BASELINE_PASSED, failures };
}

const PRIOR_FIXED: ReadonlySet<string> = new Set(['q-prior-1', 'q-prior-2']);

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Genre|name': ['novel', 'Drama'],
  'ProductionCompany|name': ['ACME'],
  'Movie|name': ['A'],
};

function stackRunner(): Runner & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner & { calls: string[] } = async (statement: string): Promise<EngineRows> => {
    calls.push(statement);
    const values = /^MATCH \(n:`([^`]+)`\) WHERE n\.`([^`]+)` IS NOT NULL RETURN DISTINCT n\.`([^`]+)` AS value$/.exec(statement);
    if (values !== null) {
      const key = `${values[1]}|${values[2]}`;
      const list = VALUES[key];
      if (list === undefined) throw new Error(`unexpected value lookup ${key}`);
      return { columns: ['value'], rows: list.map((value) => ({ value })) };
    }
    if (/^RETURN EXISTS \{[\s\S]*\} AS ok$/.test(statement)) {
      return { columns: ['ok'], rows: [{ ok: false }] };
    }
    if (statement.includes('hasGenre') && statement.includes('producedBy') && statement.includes('ACME')) {
      return { columns: ['count(n)'], rows: [{ 'count(n)': 7 }] };
    }
    if (statement.includes('hasWriter') && statement.includes("name: 'novel'")) {
      return { columns: ['count(n)'], rows: [{ 'count(n)': 5 }] };
    }
    if (statement.includes("Rocky Balboa") && statement.includes("Creed") && statement.startsWith('CALL {')) {
      return { columns: ['n.name'], rows: [{ 'n.name': 'Sylvester Stallone' }] };
    }
    if (statement.includes("name: 'Horror'")) throw new Error('engine refused');
    if (statement.includes("name: 'Action'")) throw 'engine exploded';
    return { columns: ['name'], rows: [{ name: 'WRONG' }] };
  };
  run.calls = calls;
  return run;
}

function graphReport(
  graph: CypherBenchGraph,
  fixed = 0,
  overrides: Partial<UnionGraphReport> = {},
): UnionGraphReport {
  const cases: UnionRepairCase[] = Array.from({ length: TARGET_BY_GRAPH[graph] }, (_, index) => ({
    qid: `${graph}-${String(index)}`,
    query: 'Q',
    repaired: index < fixed ? 'R' : 'Q',
    bucket: 'unclassified',
    features: [],
    rules: index < fixed ? (['union-node-collapse'] as const) : [],
    stages: index < fixed ? (['union-rewrite'] as const) : [],
    fixed: index < fixed,
    reason: index < fixed ? ('fixed' as const) : ('unchanged' as const),
  }));
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected: TARGET_BY_GRAPH[graph],
    changed: fixed,
    fixed,
    costCny: 0,
    cases,
    ...overrides,
  };
}

function sevenReports(
  fixedByGraph: Readonly<Partial<Record<CypherBenchGraph, number>>> = {},
): UnionGraphReport[] {
  return CYPHER_GRAPHS.map((graph) => graphReport(graph, fixedByGraph[graph] ?? 0));
}

describe('rewriteUnion collapse', () => {
  it('collapses UNION ALL aggregate branches into a distinct call subquery', () => {
    expect(rewriteUnion(QUERY_UA)).toEqual({ query: COLLAPSED_UA, rule: 'union-node-collapse' });
  });

  it('collapses row branches including branches without DISTINCT and picks a free alias', () => {
    const rows = 'MATCH (n:Movie)-[:hasCastMember]->(:Person {name: \'A\'}) RETURN DISTINCT n.name '
      + 'UNION MATCH (n:Movie)-[:directedBy]->(:Person {name: \'B\'}) RETURN DISTINCT n.name';
    expect(rewriteUnion(rows)).toEqual({
      query: 'CALL { MATCH (n:Movie)-[:hasCastMember]->(:Person {name: \'A\'}) RETURN DISTINCT n AS n1 '
        + 'UNION MATCH (n:Movie)-[:directedBy]->(:Person {name: \'B\'}) RETURN DISTINCT n AS n1 } '
        + 'WITH DISTINCT n1 RETURN n1.name',
      rule: 'union-node-collapse',
    });
    const bare = 'MATCH (m:Movie) RETURN m UNION ALL MATCH (m:Movie) RETURN m';
    expect(rewriteUnion(bare)).toEqual({
      query: 'CALL { MATCH (m:Movie) RETURN DISTINCT m AS n UNION MATCH (m:Movie) RETURN DISTINCT m AS n } '
        + 'WITH DISTINCT n RETURN n',
      rule: 'union-node-collapse',
    });
    const three = "MATCH (m:Movie) WHERE m.name = 'a' OPTIONAL MATCH (m)-[:R]->(x) RETURN DISTINCT m.name "
      + "UNION MATCH (m:Movie) WHERE m.name = 'b' RETURN DISTINCT m.name "
      + "UNION ALL MATCH (m:Movie) WHERE m.name = 'c' RETURN DISTINCT m.name";
    const rewritten = rewriteUnion(three);
    expect(rewritten?.rule).toBe('union-node-collapse');
    expect(rewritten?.query.split(' UNION ')).toHaveLength(3);
    expect(rewritten?.query.endsWith('} WITH DISTINCT n RETURN n.name')).toBe(true);
  });

  it('ignores UNION keywords inside quotes, backticks and nested brackets', () => {
    const escaped = rewriteUnion(
      "MATCH (m:Movie {name: 'it\\'s UNION'}) RETURN count(DISTINCT m) UNION "
      + "MATCH (m:`UNION` {name: \"a UNION b\"}) RETURN count(DISTINCT m)",
    );
    expect(escaped?.rule).toBe('union-node-collapse');
    const nested = rewriteUnion(
      'CALL { MATCH (m:Movie)-[:R]->(x) RETURN m UNION MATCH (m:Movie)-[:S]->(x) RETURN m } '
      + 'WITH m RETURN count(DISTINCT m) UNION MATCH (m:Movie) RETURN count(DISTINCT m)',
    );
    expect(nested).toBeUndefined();
  });

  it('refuses non-union queries and malformed or mixed branches', () => {
    expect(rewriteUnion(FILLER)).toBeUndefined();
    expect(rewriteUnion('MATCH (xUNION) RETURN xUNION UNIONx')).toBeUndefined();
    expect(rewriteUnion('MATCH (m:Movie) RETURN count(DISTINCT m) UNION')).toBeUndefined();
    expect(rewriteUnion('MATCH (m:Movie) RETURN count(DISTINCT m) UNION ALL')).toBeUndefined();
    expect(rewriteUnion(
      'RETURN count(DISTINCT m) UNION RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (m:Movie) RETURN count(DISTINCT m) UNION MATCH (m:Movie) RETURN DISTINCT m.name',
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (m:Movie) RETURN DISTINCT m.name UNION MATCH (m:Movie) RETURN DISTINCT m.title',
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (m:Movie) RETURN m.name, m.title UNION MATCH (m:Movie) RETURN m.name, m.title',
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (m:Movie) RETURN DISTINCT m.name ORDER BY m.name UNION MATCH (m:Movie) RETURN DISTINCT m.name',
    )).toBeUndefined();
    expect(rewriteUnion(
      "WITH 1 AS m RETURN count(DISTINCT m) UNION WITH 1 AS m RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (m:Movie) RETURN count(DISTINCT z) UNION MATCH (m:Movie) RETURN count(DISTINCT z)',
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (x:Movie) RETURN count(DISTINCT z) UNION MATCH (m:Movie) RETURN count(DISTINCT m)',
    )).toBeUndefined();
    expect(rewriteUnion(
      'MATCH (x:Movie) RETURN z UNION MATCH (m:Movie) RETURN z',
    )).toBeUndefined();
    expect(rewriteUnion(
      'WHERE m.x = 1 RETURN count(DISTINCT m) UNION MATCH (m:Movie) RETURN count(DISTINCT m)',
    )).toBeUndefined();
  });
});

describe('rewriteUnion alternative split', () => {
  it('splits an alternative relationship with an IN literal disjunction', () => {
    expect(rewriteUnion(QUERY_IN)).toEqual({ query: SPLIT_IN, rule: 'union-alternative-split' });
    const aggregate = "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE c.name IN ['Czech Republic', 'Japan'] RETURN count(DISTINCT m) AS count";
    expect(rewriteUnion(aggregate)).toEqual({
      query: "CALL { MATCH (m:Movie)-[:releasedIn]->(c:Country {name: 'Czech Republic'}) "
        + "RETURN DISTINCT m AS n UNION MATCH (m:Movie)-[:originatesFrom]->(c:Country {name: 'Japan'}) "
        + 'RETURN DISTINCT m AS n } WITH DISTINCT n RETURN count(n)',
      rule: 'union-alternative-split',
    });
  });

  it('splits OR equality and type(rel) forms, preserving backward patterns and aliases', () => {
    const or = "MATCH (p:Player)-[:playsFor|draftedBy]->(t:Team) WHERE t.name = 'Boston Celtics' OR t.name = 'Miami Heat' RETURN DISTINCT p.name";
    expect(rewriteUnion(or)).toEqual({
      query: "CALL { MATCH (p:Player)-[:playsFor]->(t:Team {name: 'Boston Celtics'}) "
        + "RETURN DISTINCT p AS n UNION MATCH (p:Player)-[:draftedBy]->(t:Team {name: 'Miami Heat'}) "
        + 'RETURN DISTINCT p AS n } WITH DISTINCT n RETURN n.name',
      rule: 'union-alternative-split',
    });
    const typed = "MATCH (m:Movie)-[:hasCastMember|writtenBy]->(p:Person) WHERE (type(rel) = 'hasCastMember' AND p.name = 'Jennifer Stafford') OR (type(rel) = 'writtenBy' AND p.name = 'Rick Jaffa') RETURN count(DISTINCT m)";
    expect(rewriteUnion(typed)).toEqual({
      query: "CALL { MATCH (m:Movie)-[:hasCastMember]->(p:Person {name: 'Jennifer Stafford'}) "
        + "RETURN DISTINCT m AS n UNION MATCH (m:Movie)-[:writtenBy]->(p:Person {name: 'Rick Jaffa'}) "
        + 'RETURN DISTINCT m AS n } WITH DISTINCT n RETURN count(n)',
      rule: 'union-alternative-split',
    });
    const backward = "MATCH (p:Person)<-[:writtenBy|hasCastMember]-(m:Movie) WHERE m.name IN ['A', 'B'] RETURN DISTINCT p";
    expect(rewriteUnion(backward)).toEqual({
      query: "CALL { MATCH (p:Person)<-[:writtenBy]-(m:Movie {name: 'A'}) RETURN DISTINCT p AS n "
        + "UNION MATCH (p:Person)<-[:hasCastMember]-(m:Movie {name: 'B'}) RETURN DISTINCT p AS n } "
        + 'WITH DISTINCT n RETURN n',
      rule: 'union-alternative-split',
    });
    const withRelVar = "MATCH (m:Movie)-[rel:hasCastMember|writtenBy]->(p:Person) WHERE (type(rel) = 'writtenBy' AND p.name = 'David Twohy') OR (type(rel) = 'hasCastMember' AND p.name = 'Andreas Katsulas') RETURN count(DISTINCT m.name)";
    expect(rewriteUnion(withRelVar)).toEqual({
      query: "CALL { MATCH (m:Movie)-[rel:hasCastMember]->(p:Person {name: 'Andreas Katsulas'}) "
        + "RETURN DISTINCT m AS n UNION MATCH (m:Movie)-[rel:writtenBy]->(p:Person {name: 'David Twohy'}) "
        + 'RETURN DISTINCT m AS n } WITH DISTINCT n RETURN count(n)',
      rule: 'union-alternative-split',
    });
  });

  it('refuses shapes it cannot pair or orient', () => {
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]-(c:Country) WHERE c.name IN ['A', 'B'] RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)<-[:releasedIn|originatesFrom]->(c:Country) WHERE c.name IN ['A', 'B'] RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE c.name IN ['A', 'B', 'C'] RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|releasedIn]->(c:Country) WHERE c.name IN ['A', 'B'] RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(m:Movie) WHERE m.name IN ['A', 'B'] RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE x.name IN ['A', 'B'] RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE c.name = 'A' OR m.name = 'B' RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE (type(rel) = 'writtenBy' AND c.name = 'A') OR (type(rel) = 'hasCastMember' AND c.name = 'B') RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE (type(rel) = 'releasedIn' AND c.name = 'A') OR (type(rel) = 'releasedIn' AND c.name = 'B') RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE (type(rel) = 'releasedIn' AND c.name = 'A') OR (type(rel) = 'originatesFrom' AND m.name = 'B') RETURN count(DISTINCT m)",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE c.name IN ['A', 'B'] RETURN DISTINCT c.name, c.region",
    )).toBeUndefined();
    expect(rewriteUnion(
      "MATCH (m:Movie)-[:releasedIn|originatesFrom]->(c:Country) WHERE c.name IN ['A', 'B'] RETURN DISTINCT x.name",
    )).toBeUndefined();
  });
});

describe('collectUnionRewrites', () => {
  const valuesSource = {
    async valuesOf(label: string, property: string): Promise<readonly string[]> {
      return VALUES[`${label}|${property}`] ?? [];
    },
  };
  const sources: UnionSources = {
    values: valuesSource,
    direction: async (): Promise<boolean> => false,
  };

  it('returns no rewrite for a non-union query', async () => {
    expect(await collectUnionRewrites(FILLER, sources)).toEqual([]);
  });

  it('stages the split rewrite alone', async () => {
    expect(await collectUnionRewrites(QUERY_IN, sources)).toEqual([
      { stage: 'union-rewrite', query: SPLIT_IN, rule: 'union-alternative-split' },
    ]);
  });

  it('stages literal grounding then direction orientation on the collapsed query', async () => {
    const rewrites = await collectUnionRewrites(QUERY_ULIT, sources);
    expect(rewrites.map((item) => item.stage)).toEqual(['union-rewrite', 'literal-grounding']);
    expect(rewrites[0]?.query).toBe(COLLAPSED_ULIT);
    expect(rewrites[1]?.query).toBe(GROUNDED_ULIT);
    const undirected = "MATCH (m:Movie)-[:hasGenre]-(:Genre {name: 'Drama'}) RETURN count(DISTINCT m) AS count UNION ALL MATCH (m:Movie) RETURN count(DISTINCT m) AS count";
    const oriented = await collectUnionRewrites(undirected, sources);
    expect(oriented.map((item) => item.stage)).toEqual(['union-rewrite', 'direction-orientation']);
    expect(oriented[1]?.query).toContain('(m:Movie)<-[:hasGenre]-(:Genre {name: \'Drama\'})');
  });
});

describe('runUnionRepairGraph', () => {
  it('fixes staged failures, records reasons and never touches a passing question', async () => {
    const log: string[] = [];
    const report = await runUnionRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      priorFixed: PRIOR_FIXED,
      run: stackRunner(),
      log: (line) => log.push(line),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.movie);
    expect(report.changed).toBe(6);
    expect(report.fixed).toBe(3);
    expect(log).toEqual([`movie: 3/${String(TARGET_BY_GRAPH.movie)} failures fixed (6 rewritten)`]);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('q-ua')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      rules: ['union-node-collapse'],
      stages: ['union-rewrite'],
    });
    expect(byQid.get('q-ulit')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      rules: ['union-node-collapse'],
      stages: ['union-rewrite', 'literal-grounding'],
      repaired: GROUNDED_ULIT,
    });
    expect(byQid.get('q-in')).toMatchObject({
      fixed: true,
      reason: 'fixed',
      rules: ['union-alternative-split'],
      stages: ['union-rewrite'],
      repaired: SPLIT_IN,
    });
    expect(byQid.get('q-still')).toMatchObject({ fixed: false, reason: 'still-wrong' });
    expect(byQid.get('q-engine')).toMatchObject({
      fixed: false,
      reason: 'engine-error',
      error: 'engine refused',
    });
    expect(byQid.get('q-engine-str')).toMatchObject({
      fixed: false,
      reason: 'engine-error',
      error: 'engine exploded',
    });
    expect(byQid.get('q-unchanged')).toMatchObject({
      fixed: false,
      reason: 'unchanged',
      stages: [],
      rules: [],
      repaired: FILLER,
    });
    expect(byQid.has('q-prior-1')).toBe(false);
    expect(byQid.has('q-prior-2')).toBe(false);
    expect(byQid.has('q-pass')).toBe(false);
    expect(byQid.has('q-elsewhere')).toBe(false);
    expect(stageStatsOf(report.cases)).toEqual({
      'union-rewrite': { fired: 6, fixed: 2 },
      'literal-grounding': { fired: 1, fixed: 1 },
      'direction-orientation': { fired: 0, fixed: 0 },
    });
  });

  it('uses a silent logger by default', async () => {
    const report = await runUnionRepairGraph({
      graph: 'movie',
      merged: movieMerged(),
      corpus: movieCorpus,
      priorFixed: PRIOR_FIXED,
      run: stackRunner(),
    });
    expect(report.fixed).toBe(3);
  });

  it('scopes a smaller graph without the movie corpus', async () => {
    const cases: CypherBenchCase[] = Array.from({ length: TARGET_BY_GRAPH.nba }, (_, index) => (
      caseOf(`n-${String(index)}`, 'nba', FILLER, [['X']])
    ));
    const failures = cases.map((item) => ({
      qid: item.qid,
      graph: 'nba',
      outcome: 'wrong',
      query: FILLER,
    }));
    const report = await runUnionRepairGraph({
      graph: 'nba',
      merged: { total: TOTAL, passed: BASELINE_PASSED, failures },
      corpus: corpusOf(cases),
      priorFixed: new Set(),
      run: stackRunner(),
    });
    expect(report.selected).toBe(TARGET_BY_GRAPH.nba);
    expect(report.changed).toBe(0);
    expect(report.fixed).toBe(0);
  });
});

describe('selectUnionTargets', () => {
  it('selects residual failures only, sorted, with buckets attached', () => {
    const targets = selectUnionTargets(movieMerged(), movieCorpus, 'movie', PRIOR_FIXED);
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    const qids = targets.map((item) => item.qid);
    expect(qids).toEqual([...qids].sort((left, right) => left.localeCompare(right)));
    expect(qids).not.toContain('q-prior-1');
    expect(qids).not.toContain('q-prior-2');
    expect(qids).not.toContain('q-pass');
    expect(qids).not.toContain('q-elsewhere');
    expect(qids).toContain('q-engine');
    expect(targets.find((item) => item.qid === 'q-in')?.bucket).toBe('union-omitted');
  });

  it('refuses stale prior ids, missing cases, duplicates, missing queries and a drifted count', () => {
    const base: ProtocolMerged = { total: TOTAL, passed: BASELINE_PASSED, failures: [] };
    expect(() => selectUnionTargets(movieMerged(), movieCorpus, 'movie', new Set(['ghost'])))
      .toThrow('prior fixed ghost is not a failure of the merged protocol');
    expect(() => selectUnionTargets({
      ...base,
      failures: [{ qid: 'ghost', graph: 'movie', outcome: 'wrong', query: FILLER }],
    }, movieCorpus, 'movie', new Set())).toThrow('failure ghost is not in the corpus');
    expect(() => selectUnionTargets({
      ...base,
      failures: [
        { qid: 'q-in', graph: 'movie', outcome: 'wrong', query: FILLER },
        { qid: 'q-in', graph: 'movie', outcome: 'wrong', query: FILLER },
      ],
    }, movieCorpus, 'movie', new Set())).toThrow('duplicate failure for q-in');
    expect(() => selectUnionTargets({
      ...base,
      failures: [{ qid: 'q-in', graph: 'movie', outcome: 'wrong' }],
    }, movieCorpus, 'movie', new Set())).toThrow('failure q-in has no query');
    expect(() => selectUnionTargets({
      ...base,
      failures: [{ qid: 'q-in', graph: 'movie', outcome: 'wrong', query: FILLER }],
    }, movieCorpus, 'movie', new Set())).toThrow(
      `movie: selected 1 failures, the frozen count is ${String(TARGET_BY_GRAPH.movie)}`,
    );
  });
});

describe('parsePriorFixed', () => {
  it('collects the fixed qids of one prior report and ignores unfixed cases', () => {
    const parsed = parsePriorFixed(JSON.stringify({
      cases: [
        { qid: 'a', fixed: true },
        { qid: 'b', fixed: false },
        { qid: 'c', fixed: true },
      ],
    }));
    expect([...parsed].sort()).toEqual(['a', 'c']);
  });

  it('refuses malformed prior reports with the failing path', () => {
    expect(() => parsePriorFixed('{')).toThrow('prior report is not JSON');
    expect(() => parsePriorFixed('[]')).toThrow('prior: expected an object');
    expect(() => parsePriorFixed('{"cases":{}}')).toThrow('prior.cases: expected an array');
    expect(() => parsePriorFixed('{"cases":[[]]}')).toThrow('prior.cases[0]: expected an object');
    expect(() => parsePriorFixed('{"cases":[{"qid":"","fixed":true}]}')).toThrow('prior.cases[0].qid: expected a string');
    expect(() => parsePriorFixed('{"cases":[{"qid":"a","fixed":"yes"}]}')).toThrow('prior.cases[0].fixed: expected a boolean');
  });
});

describe('parseProtocolMerged', () => {
  it('accepts a minimal report and keeps query optional', () => {
    const parsed = parseProtocolMerged(JSON.stringify({
      total: 10,
      passed: 4,
      failures: [
        { qid: 'a', graph: 'movie', outcome: 'wrong', query: 'MATCH (n) RETURN n' },
        { qid: 'b', graph: 'movie', outcome: 'engine-error' },
      ],
    }));
    expect(parsed).toEqual({
      total: 10,
      passed: 4,
      failures: [
        { qid: 'a', graph: 'movie', outcome: 'wrong', query: 'MATCH (n) RETURN n' },
        { qid: 'b', graph: 'movie', outcome: 'engine-error' },
      ],
    });
  });

  it('refuses malformed reports with the failing path', () => {
    expect(() => parseProtocolMerged('{')).toThrow('merged report is not JSON');
    expect(() => parseProtocolMerged('[]')).toThrow('merged: expected an object');
    expect(() => parseProtocolMerged('{"total":"x","passed":0,"failures":[]}')).toThrow('merged.total: expected a number');
    expect(() => parseProtocolMerged('{"total":1,"passed":"x","failures":[]}')).toThrow('merged.passed: expected a number');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":{}}')).toThrow('merged.failures: expected an array');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[[]]}')).toThrow('merged.failures[0]: expected an object');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"","graph":"movie","outcome":"wrong"}]}')).toThrow('merged.failures[0].qid: expected a string');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"a","graph":"","outcome":"wrong"}]}')).toThrow('merged.failures[0].graph: expected a string');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"a","graph":"movie","outcome":""}]}')).toThrow('merged.failures[0].outcome: expected a string');
    expect(() => parseProtocolMerged('{"total":1,"passed":0,"failures":[{"qid":"a","graph":"movie","outcome":"wrong","query":7}]}')).toThrow('merged.failures[0].query: expected a string');
  });
});

describe('mergeUnionReports', () => {
  it('pools the seven graph reports and sums per-stage and per-rule counts', () => {
    const merged = mergeUnionReports(sevenReports({ movie: 3, politics: 2 }));
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.fixed).toBe(5);
    expect(merged.changed).toBe(5);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.passAfter).toBe(BASELINE_PASSED + 5);
    expect(merged.accuracyPercent).toBe(68.8671);
    expect(merged.deltaPp).toBe(0.2129);
    expect(merged.p).toBeCloseTo(2 ** -4, 15);
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.cases[0]?.graph).toBe('movie');
    expect(merged.stageStats['union-rewrite']).toEqual({ fired: 5, fixed: 5 });
    expect(merged.stageStats['literal-grounding']).toEqual({ fired: 0, fixed: 0 });
    expect(merged.stageStats['direction-orientation']).toEqual({ fired: 0, fixed: 0 });
    expect(merged.ruleStats['union-node-collapse']).toEqual({ fired: 5, fixed: 5 });
    expect(merged.ruleStats['union-alternative-split']).toEqual({ fired: 0, fixed: 0 });
  });

  it('refuses an empty list, wrong metadata, duplicates and missing graphs', () => {
    expect(() => mergeUnionReports([])).toThrow('merge needs at least one graph report');
    expect(() => mergeUnionReports([
      graphReport('movie', 0, { kind: 'other' as never }),
    ])).toThrow(`report kind is other, expected ${KIND}`);
    expect(() => mergeUnionReports([
      graphReport('movie', 0, { schemaVersion: 2 }),
    ])).toThrow(`report schema 2, expected ${SCHEMA_VERSION}`);
    expect(() => mergeUnionReports([
      graphReport('movie', 0, { mechanism: 'other' }),
    ])).toThrow(`report movie names other/${ARM}, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeUnionReports([
      graphReport('movie', 0, { arm: 'other' }),
    ])).toThrow(`report movie names ${MECHANISM_ID}/other, expected ${MECHANISM_ID}/${ARM}`);
    expect(() => mergeUnionReports([graphReport('movie'), graphReport('movie')]))
      .toThrow('duplicate graph report: movie');
    expect(() => mergeUnionReports([graphReport('movie')]))
      .toThrow('missing graph report(s): politics, fictional_character, geography, company, nba, flight_accident');
  });

  it('refuses reports whose declared counts disagree with their cases', () => {
    const withMovie = (overrides: Partial<UnionGraphReport>): UnionGraphReport[] => (
      sevenReports().map((report) => (
        report.graph === 'movie' ? graphReport('movie', 0, overrides) : report
      ))
    );
    expect(() => mergeUnionReports(withMovie({ selected: TARGET_BY_GRAPH.movie - 1 })))
      .toThrow(`movie: selected ${String(TARGET_BY_GRAPH.movie - 1)}, the frozen count is ${String(TARGET_BY_GRAPH.movie)}`);
    expect(() => mergeUnionReports(withMovie({ cases: [] })))
      .toThrow(`movie: 0 cases for ${String(TARGET_BY_GRAPH.movie)} selected`);
    expect(() => mergeUnionReports(withMovie({ fixed: 1 })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
    expect(() => mergeUnionReports(withMovie({ changed: 1 })))
      .toThrow('movie: declared fixed/changed disagree with the cases');
  });
});

describe('parseArgs', () => {
  it('parses a graph run with the default output and skips the --kg value', () => {
    expect(parseArgs([
      '--graph', 'movie', '--merged', 'm.json', '--corpus', 'c.json',
      '--prior', 'p1.json,p2.json', '--kg', 'fixture',
    ])).toEqual({
      kind: 'graph',
      graph: 'movie',
      merged: 'm.json',
      corpus: 'c.json',
      prior: ['p1.json', 'p2.json'],
      out: DEFAULT_OUT,
    });
  });

  it('parses a merge run and drops empty inputs', () => {
    expect(parseArgs(['--merge', 'a.json,,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
  });

  it('refuses unknown flags, missing values, empty merges and invalid graphs', () => {
    expect(() => parseArgs(['--wat'])).toThrow('unrecognized argument: --wat');
    expect(() => parseArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--out', '--merge'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--merge', ','])).toThrow('--merge needs at least one path');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c', '--prior', ','])).toThrow('--prior needs at least one path');
    expect(() => parseArgs([])).toThrow('--graph is required unless --merge is given');
    expect(() => parseArgs(['--graph', 'galaxy', '--merged', 'm', '--corpus', 'c', '--prior', 'p'])).toThrow('--graph must be one of movie, politics, fictional_character, geography, company, nba, flight_accident, got galaxy');
    expect(() => parseArgs(['--graph', 'movie', '--merged', 'm', '--corpus', 'c'])).toThrow('--prior needs at least one path');
    expect(() => parseArgs(['--graph', 'movie'])).toThrow('--merged and --corpus are required');
  });
});

describe('runCli', () => {
  function writeMovieFiles(dir: string): { merged: string; corpus: string; prior: string } {
    const merged = join(dir, 'merged.json');
    const corpus = join(dir, 'corpus.json');
    const prior = join(dir, 'prior.json');
    writeFileSync(merged, JSON.stringify(movieMerged()));
    writeFileSync(prior, JSON.stringify({
      cases: [...PRIOR_FIXED].map((qid) => ({ qid, fixed: true })),
    }));
    writeFileSync(corpus, JSON.stringify(movieCorpus.cases.map((item) => ({
      qid: item.qid,
      graph: item.graph,
      gold_cypher: item.gold,
      nl_question: item.question,
      answer_json: JSON.stringify(item.answer),
    }))));
    return { merged, corpus, prior };
  }

  it('runs a graph report with an injected store and closes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'union-repair-'));
    const { merged, corpus, prior } = writeMovieFiles(dir);
    const out = join(dir, 'out.json');
    const log: string[] = [];
    const seen: { argv?: readonly string[]; env?: NodeJS.ProcessEnv } = {};
    let closes = 0;
    const run = stackRunner();
    const code = await runCli([
      '--graph', 'movie', '--merged', merged, '--corpus', corpus, '--prior', prior, '--out', out,
    ], {
      openStore: (async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
        seen.argv = argv;
        seen.env = env;
        return { run, close: async () => { closes += 1; } };
      }) as never,
      env: { CUSTOM: '1' },
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(closes).toBe(1);
    expect(seen.argv).toContain('--graph');
    expect(seen.env).toEqual({ CUSTOM: '1' });
    expect(log).toEqual([`movie: 3/${String(TARGET_BY_GRAPH.movie)} failures fixed (6 rewritten)`]);
    const report = JSON.parse(readFileSync(out, 'utf8')) as UnionGraphReport;
    expect(report.kind).toBe(KIND);
    expect(report.fixed).toBe(3);
  });

  it('runs a graph report when a runner is injected directly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'union-repair-run-'));
    const { merged, corpus, prior } = writeMovieFiles(dir);
    const out = join(dir, 'out.json');
    const log: string[] = [];
    const code = await runCli([
      '--graph', 'movie', '--merged', merged, '--corpus', corpus, '--prior', prior, '--out', out,
    ], {
      run: stackRunner(),
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toHaveLength(1);
  });

  it('merges shard reports from files and logs the pooled line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'union-repair-merge-'));
    const reports = sevenReports({ movie: 2, politics: 2, geography: 1 });
    const paths = reports.map((report) => {
      const path = join(dir, `${report.graph}.json`);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    const out = join(dir, 'merged.json');
    const log: string[] = [];
    const code = await runCli(['--merge', paths.join(','), '--out', out], {
      log: (line) => log.push(line),
    });
    expect(code).toBe(0);
    expect(log).toEqual([
      'union repair exploration: fixed 5/391 residual failures; 1617/2348 = 68.87% EX (+0.21pp), p=6.25e-2',
    ]);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { kind: string; fixed: number };
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.fixed).toBe(5);
  });

  it('uses console.log by default and refuses when no store is available', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(runCli([
        '--graph', 'movie', '--merged', 'm', '--corpus', 'c', '--prior', 'p',
      ], {
        env: {},
      })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
      expect(spy).toHaveBeenCalled();
      await expect(runCli([
        '--graph', 'movie', '--merged', 'm', '--corpus', 'c', '--prior', 'p',
      ], {
        openStore: (async () => undefined) as never,
      })).rejects.toThrow('no store: set NEO4J_PASSWORD or pass --kg <fixture>');
    } finally {
      spy.mockRestore();
    }
  });

  it('main delegates to runCli', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'union-repair-main-'));
    const paths = sevenReports({ movie: 1 }).map((report) => {
      const path = join(dir, `${report.graph}.json`);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    const out = join(dir, 'merged.json');
    const code = await main(['--merge', paths.join(','), '--out', out], {
      log: () => undefined,
    });
    expect(code).toBe(0);
    expect((JSON.parse(readFileSync(out, 'utf8')) as { kind: string }).kind).toBe(MERGED_KIND);
  });
});

describe('constants', () => {
  it('freezes the rule list, stage list, totals and per-graph residual counts', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(KIND).toBe('cypher-union-repair-graph');
    expect(MERGED_KIND).toBe('cypher-union-repair-merged');
    expect(MECHANISM_ID).toBe('cypher-union-branch-repair');
    expect(ARM).toBe('official-zero-shot-union-branch-repair');
    expect(UNION_RULES).toEqual(['union-node-collapse', 'union-alternative-split']);
    expect(UNION_STAGES).toEqual(['union-rewrite', 'literal-grounding', 'direction-orientation']);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(SELECTED_TOTAL).toBe(391);
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect(Object.keys(TARGET_BY_GRAPH)).toEqual([...CYPHER_GRAPHS]);
  });

  it('is a UnionRepairError with its own name', () => {
    const error = new UnionRepairError('boom');
    expect(error.name).toBe('UnionRepairError');
    expect(error.message).toBe('boom');
    expect(error).toBeInstanceOf(Error);
  });
});
