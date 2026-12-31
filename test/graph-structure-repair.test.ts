import { describe, expect, it, vi } from 'vitest';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BASELINE_PASSED,
  DEFAULT_MAX_CANDIDATES,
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
  StructureRepairError,
  collectStructureCandidates,
  directionVariants,
  endpointReanchorVariants,
  groupByNodeAfterWith,
  identityVariants,
  literalVariants,
  main,
  mergeStructureReports,
  optionalAggregationVariants,
  parseArgs,
  parseStructurePrior,
  predicateEdgeCollapseVariants,
  propertySubstitutionVariants,
  relationSubstitutionVariants,
  returnOrderProjectionVariants,
  runCli,
  runStructureRepairGraph,
  selectStructureTargets,
  stageStatsOf,
  structuralClosure,
  structuralVariants,
  unionAggregateNestVariants,
} from '../eval/graph/structure-repair.js';
import type {
  StructureGraphReport,
  StructurePriorReport,
  StructureRepairCase,
  StructureStage,
} from '../eval/graph/structure-repair.js';
import type { BenchSchema } from '../eval/graph/schema.js';
import type { CypherBenchCase, CypherBenchCorpus, CypherBenchGraph } from '../eval/graph/cypherbench.js';
import type { LiteralValueSource } from '../eval/graph/literal-repair.js';
import type { Runner } from '../eval/graph/fidelity.js';

const GRAPHS: readonly CypherBenchGraph[] = [
  'movie', 'politics', 'fictional_character', 'geography', 'company', 'nba', 'flight_accident',
];

const SCHEMA: BenchSchema = {
  name: 'fixture',
  entities: [
    { label: 'Movie', properties: { runtime_minute: 'float', global_box_office_usd: 'float' } },
    { label: 'Genre', properties: {} },
    { label: 'Person', properties: { date_of_birth: 'date' } },
    { label: 'Country', properties: { area_km2: 'float' } },
    { label: 'ProductionCompany', properties: { country: 'str' } },
    { label: 'Character', properties: { gender: 'str' } },
    { label: 'PoliticalParty', properties: { founding_date: 'date' } },
    { label: 'Politician', properties: { date_of_birth: 'date' } },
    { label: 'InternationalOrganization', properties: { founding_year: 'int' } },
    { label: 'Organization', properties: { founding_year: 'int' } },
    { label: 'Player', properties: { date_of_birth: 'date' } },
    { label: 'Team', properties: {} },
    { label: 'FilmSeries', properties: {} },
  ],
  relations: [
    { label: 'releasedIn', subj_label: 'Movie', obj_label: 'Country', properties: {} },
    { label: 'originatesFrom', subj_label: 'Movie', obj_label: 'Country', properties: {} },
    { label: 'producedBy', subj_label: 'Movie', obj_label: 'ProductionCompany', properties: {} },
    { label: 'hasGenre', subj_label: 'Movie', obj_label: 'Genre', properties: {} },
    { label: 'directedBy', subj_label: 'Movie', obj_label: 'Person', properties: {} },
    { label: 'memberOf', subj_label: 'Politician', obj_label: 'PoliticalParty', properties: {} },
    { label: 'memberOf', subj_label: 'Character', obj_label: 'Organization', properties: {} },
    { label: 'headedBy', subj_label: 'PoliticalParty', obj_label: 'Politician', properties: {} },
    { label: 'foundedBy', subj_label: 'PoliticalParty', obj_label: 'Politician', properties: {} },
    { label: 'hasStudent', subj_label: 'Character', obj_label: 'Character', properties: {} },
    { label: 'hasSpouse', subj_label: 'Character', obj_label: 'Character', properties: {} },
    { label: 'hasDiplomaticRelationWith', subj_label: 'Country', obj_label: 'Country', properties: {} },
    { label: 'hasHeadOfState', subj_label: 'Country', obj_label: 'Politician', properties: {} },
    { label: 'belongsTo', subj_label: 'GovernmentOrganization', obj_label: 'Country', properties: {} },
    { label: 'playsFor', subj_label: 'Player', obj_label: 'Team', properties: {} },
    { label: 'playedFor', subj_label: 'Player', obj_label: 'Team', properties: {} },
    { label: 'hasCEO', subj_label: 'Movie', obj_label: 'Person', properties: {} },
  ],
};

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Movie|name': ['The Fighter', 'The Big Short', 'Creed III', 'Animation'],
  'Genre|name': ['animated film', 'comedy film', 'comedy', 'action thriller', 'film based on a novel', 'drama'],
  'Person|name': ['David Warner', 'Joel Crawford', 'Vincent Herbert'],
  'Country|name': ['Switzerland', 'Czech Republic', 'Poland', 'Iran'],
  'PoliticalParty|name': ['The Republicans', 'Law and Justice', 'Centre Union'],
  'InternationalOrganization|name': ['Digital 9'],
  'Character|name': ['Subhuti', 'David Warner'],
  'Award|name': ['Gaudí a la millor actriu secundària'],
  'Position|name': ['power forward'],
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

const PROBE = /^MATCH \(n:`([^`]+)`\) WHERE n\.`([^`]+)` IS NOT NULL RETURN DISTINCT n\.`[^`]+` AS value$/;

function probeValues(statement: string): readonly string[] | undefined {
  const match = PROBE.exec(statement);
  if (match === null) return undefined;
  return VALUES[`${match[1]}|${match[2]}`] ?? [];
}

function runnerOf(
  handler: (statement: string) => { columns: string[]; rows: Record<string, unknown>[] } = () => rowsOf('WRONG'),
): Runner {
  return async (statement: string) => {
    const values = probeValues(statement);
    if (values !== undefined) {
      return { columns: ['value'], rows: values.map((value) => ({ value })) };
    }
    return handler(statement);
  };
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
): StructurePriorReport['cases'][number] {
  return { qid, graph, query, repaired, bucket, features: [], fixed };
}

function priorOf(cases: readonly ReturnType<typeof priorCase>[]): StructurePriorReport {
  return { kind: 'cypher-composition-repair-merged', cases };
}

function reportOf(
  graph: CypherBenchGraph,
  options: { readonly fixed?: number; readonly selected?: number; readonly query?: string } = {},
): StructureGraphReport {
  const selected = options.selected ?? TARGET_BY_GRAPH[graph];
  const fixed = options.fixed ?? 0;
  const cases: StructureRepairCase[] = [];
  for (let index = 0; index < selected; index += 1) {
    const isFixed = index < fixed;
    cases.push({
      qid: `${graph}-${String(index)}`,
      query: options.query ?? 'RETURN 1',
      repaired: 'RETURN 1',
      bucket: 'literal-name-mismatch',
      features: [],
      stage: isFixed ? 'structure' : STAGES[0],
      fixed: isFixed,
      reason: isFixed ? 'fixed' : 'unchanged',
    });
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    mechanism: MECHANISM_ID,
    arm: ARM,
    graph,
    total: TOTAL,
    baselinePassed: BASELINE_PASSED,
    selected,
    changed: fixed,
    fixed,
    costCny: 0,
    cases,
  };
}

describe('constants', () => {
  it('freezes the stages, residual counts and prior passing count', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(KIND).toBe('cypher-structure-repair-graph');
    expect(MERGED_KIND).toBe('cypher-structure-repair-merged');
    expect(MECHANISM_ID).toBe('cypher-execution-guided-structure-repair');
    expect(ARM).toBe('official-zero-shot-structure-repair');
    expect(STAGES).toEqual(['structure', 'identity', 'literal', 'direction']);
    expect(TOTAL).toBe(2348);
    expect(BASELINE_PASSED).toBe(1612);
    expect(PRIOR_PASSED).toBe(2204);
    expect(SELECTED_TOTAL).toBe(144);
    expect(DEFAULT_OUT).toBe('eval/out/structure-repair.json');
    expect(DEFAULT_MAX_CANDIDATES).toBe(128);
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(144);
  });
});

describe('optionalAggregationVariants', () => {
  it('splits a return aggregate into MATCH plus OPTIONAL MATCH with a default alias', () => {
    const query = "MATCH (m:Movie {name: 'Spider-Man: Homecoming'})-[:partOfSeries]->(fs:FilmSeries)<-[:partOfSeries]-(m2:Movie) RETURN fs.name, count(DISTINCT m2)";
    expect(optionalAggregationVariants(query)).toEqual([
      "MATCH (m:Movie {name: 'Spider-Man: Homecoming'})-[:partOfSeries]->(fs:FilmSeries) OPTIONAL MATCH (fs)<-[:partOfSeries]-(m2:Movie) WITH fs, count(DISTINCT m2) AS num RETURN fs.name, num",
    ]);
  });

  it('keeps an explicit aggregate alias and handles a counted left node', () => {
    const query = 'MATCH (x:Character)-[:killedBy]->(k:Character), (k)-[:hasFather]->(f:Character) RETURN k.name, count(DISTINCT x) AS killed';
    const out = optionalAggregationVariants(query);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('OPTIONAL MATCH (x:Character)-[:killedBy]->(k)');
    expect(out[0]).toContain('WITH k, count(DISTINCT x) AS killed RETURN k.name, killed');
  });

  it('splits a WITH aggregate and keeps its alias', () => {
    const query = 'MATCH (c:Country {name: "Czech Republic"})-[:memberOf]->(io:InternationalOrganization)<-[:memberOf]-(other:Country) WITH io, count(DISTINCT other) AS countryCount RETURN io.name, countryCount';
    expect(optionalAggregationVariants(query)).toEqual([
      'MATCH (c:Country {name: "Czech Republic"})-[:memberOf]->(io:InternationalOrganization) OPTIONAL MATCH (io)<-[:memberOf]-(other:Country) WITH io, count(DISTINCT other) AS countryCount RETURN io.name, countryCount',
    ]);
  });

  it('splits a comma-separated second pattern', () => {
    const query = 'MATCH (c:Company)-[:operatesIn]->(:Industry {name: "rail transport"}), (c)-[:hasCEO]->(p:Person) RETURN c.name, count(DISTINCT p)';
    const out = optionalAggregationVariants(query);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('MATCH (c:Company)-[:operatesIn]->(:Industry {name: "rail transport"}) OPTIONAL MATCH (c)-[:hasCEO]->(p:Person)');
    expect(out[0]).toContain('WITH c, count(DISTINCT p) AS num RETURN c.name, num');
  });

  it('leaves unsupported aggregate shapes unchanged', () => {
    const bad = [
      '',
      'RETURN 1',
      'MATCH (a:A)-[:r]->(b:B) MATCH (c:C) RETURN c.name, count(DISTINCT b)',
      'MATCH (a:A)-[:r]->(b:B) WHERE a.x = 1 RETURN a.name, count(DISTINCT b)',
      'MATCH (a:A)-[:r]->(b:B) WITH a, count(DISTINCT b) AS n WITH a, n RETURN a.name, n',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT b) RETURN 1',
      'MATCH (a:A)-[:r]->(b:B) RETURN',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, b.name, count(DISTINCT b)',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name',
      'MATCH (a:A)-[:r]->(b:B) RETURN a, count(DISTINCT b)',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, sum(b.x)',
      'MATCH (a:A)-[:r]->(b:B) WITH DISTINCT a, count(DISTINCT b) AS n RETURN a.name, n',
      'MATCH (a:A)-[:r]->(b:B) WITH a, count(DISTINCT b) AS n RETURN a.name',
      'MATCH (a:A)-[:r]->(b:B) WITH a, b, count(DISTINCT b) AS n RETURN a.name, n',
      'MATCH (a:A)-[:r]->(b:B) WITH a.name, count(DISTINCT b) AS n RETURN a.name, n',
      'MATCH (a:A)-[:r]->(b:B) WITH a, sum(b.x) AS n RETURN a.name, n',
      'MATCH (a:A)-[:r]->(b:B) WITH a, count(DISTINCT b) RETURN a.name, n',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT a)',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT z)',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT a) RETURN 1',
      'MATCH (a:A)-[:r]->(b:B), (b)-[:r2]->(c:C) RETURN a.name, count(DISTINCT b)',
      'MATCH (x:Character)-[:hasStudent]->(:Character) RETURN x.name, count(DISTINCT x)',
      'MATCH (g:Genre)<-[:hasGenre]-(:Movie)-[:hasGenre]-(x:Genre) RETURN g.name, count(DISTINCT x)',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT b) WHERE a.x = 1',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT b) ORDER BY a.name',
      'MATCH (a:A)-[:r]->(b:B) RETURN a.name, count(DISTINCT b) LIMIT 1',
    ];
    for (const query of bad) expect(optionalAggregationVariants(query)).toEqual([]);
  });

  it('drops a counted leaf when the core keeps the anchor but not the group', () => {
    const query = 'MATCH (c:Country)-[:memberOf]->(:InternationalOrganization)<-[:memberOf]-(x:Country) RETURN z.name, count(DISTINCT x)';
    expect(optionalAggregationVariants(query)).toEqual([]);
  });

  it('cleans bare anchor references and preserves escaped quotes in comma-separated patterns', () => {
    const escaped = "MATCH (c:Country {name: 'Cote d\\'Ivoire'})-[:r]->(m:Movie), (c)-[:r2]->(y:Country) RETURN c.name, count(DISTINCT y)";
    expect(optionalAggregationVariants(escaped)).toEqual([
      "MATCH (c:Country {name: 'Cote d\\'Ivoire'})-[:r]->(m:Movie) OPTIONAL MATCH (c)-[:r2]->(y:Country) WITH c, count(DISTINCT y) AS num RETURN c.name, num",
    ]);
    const spare = 'MATCH (c:Country)-[:r]->(m:Movie), (x), (c)-[:r2]->(y:Country) RETURN c.name, count(DISTINCT y)';
    expect(optionalAggregationVariants(spare)).toEqual([
      'MATCH (c:Country)-[:r]->(m:Movie), (x) OPTIONAL MATCH (c)-[:r2]->(y:Country) WITH c, count(DISTINCT y) AS num RETURN c.name, num',
    ]);
  });

  it('rejects cores that lose the group or keep the counted leaf, and cores without relationships', () => {
    expect(optionalAggregationVariants('MATCH (c:Country)-[:memberOf]->(io:InternationalOrganization)<-[:memberOf]-(x:Country) RETURN z.name, count(DISTINCT x)')).toEqual([]);
    expect(optionalAggregationVariants('MATCH (c:Country), (c)-[:memberOf]->(x:InternationalOrganization) RETURN c.name, count(DISTINCT x)')).toEqual([]);
    expect(optionalAggregationVariants('MATCH (c:Country)-[:memberOf]->(x:InternationalOrganization), (x) RETURN c.name, count(DISTINCT x)')).toEqual([]);
  });
});

describe('returnOrderProjectionVariants', () => {
  it('drops the auxiliary ORDER BY column and inlines its expression', () => {
    const query = 'MATCH (r:River)-[:flowsInto]->(o:Ocean) RETURN DISTINCT o.name AS name, o.area_km2 AS area ORDER BY area ASC';
    expect(returnOrderProjectionVariants(query)).toEqual([
      'MATCH (r:River)-[:flowsInto]->(o:Ocean) RETURN DISTINCT o.name AS name ORDER BY o.area_km2 ASC',
    ]);
    expect(returnOrderProjectionVariants('MATCH (o:Ocean) RETURN o.name, o.area_km2 ORDER BY o.area_km2 ASC LIMIT 1')).toEqual([
      'MATCH (o:Ocean) RETURN o.name ORDER BY o.area_km2 ASC LIMIT 1',
    ]);
    expect(returnOrderProjectionVariants('MATCH (o:Ocean) RETURN DISTINCT o.name AS name, o.area_km2 AS area ORDER BY area')).toEqual([
      'MATCH (o:Ocean) RETURN DISTINCT o.name AS name ORDER BY o.area_km2',
    ]);
  });

  it('handles an unaliased second expression referenced in ORDER BY and no DISTINCT', () => {
    const query = 'MATCH (r:River)-[:flowsInto]->(o:Ocean) RETURN o.name, o.area_km2 ORDER BY o.area_km2 ASC';
    expect(returnOrderProjectionVariants(query)).toEqual([
      'MATCH (r:River)-[:flowsInto]->(o:Ocean) RETURN o.name ORDER BY o.area_km2 ASC',
    ]);
  });

  it('leaves unrecognized projections unchanged', () => {
    const bad = [
      'MATCH (o:Ocean) RETURN o.name',
      'MATCH (o:Ocean) RETURN o.name ORDER BY o.name LIMIT 1',
      'MATCH (o:Ocean) RETURN o.name, o.area_km2, o.area_km2 ORDER BY o.area_km2 ASC',
      'MATCH (o:Ocean) RETURN o.name, count(DISTINCT o.name) AS n ORDER BY n',
      'MATCH (o:Ocean) RETURN o.name, area ORDER BY area',
      'MATCH (o:Ocean) RETURN o.name, o.area_km2 AS area ORDER BY other',
      'MATCH (o:Ocean) RETURN DISTINCT o.name, c.area_km2 AS area ORDER BY area',
    ];
    for (const query of bad) expect(returnOrderProjectionVariants(query)).toEqual([]);
  });
});

describe('relationSubstitutionVariants', () => {
  it('substitutes alternative relationship labels in both schema directions', () => {
    const query = 'MATCH (p:Politician)-[:memberOf]->(pp:PoliticalParty) RETURN p.name';
    const out = relationSubstitutionVariants(query, SCHEMA);
    expect(out).toContain('MATCH (p:Politician)-[:foundedBy]->(pp:PoliticalParty) RETURN p.name');
    expect(out).toContain('MATCH (p:Politician)-[:headedBy]->(pp:PoliticalParty) RETURN p.name');
    expect(out.every((item) => !item.includes(':memberOf'))).toBe(true);
  });

  it('skips typeless or unlabeled edges and respects maxPerEdge', () => {
    const unlabeled = 'MATCH (a)-[:releasedIn]->(b) RETURN a.name';
    expect(relationSubstitutionVariants(unlabeled, SCHEMA)).toEqual([]);
    const typeless = 'MATCH (a:Movie)-[]->(b:Country) RETURN a.name';
    expect(relationSubstitutionVariants(typeless, SCHEMA)).toEqual([]);
    const query = 'MATCH (a:Movie)-[:releasedIn]->(b:Country) RETURN a.name';
    expect(relationSubstitutionVariants(query, SCHEMA, 1)).toEqual([
      'MATCH (a:Movie)-[:originatesFrom]->(b:Country) RETURN a.name',
    ]);
    const same = 'MATCH (a:Movie)-[:hasGenre]->(b:Genre) RETURN a.name';
    expect(relationSubstitutionVariants(same, SCHEMA)).toEqual([]);
  });

  it('deduplicates repeated relationship labels and is deterministic', () => {
    const schema: BenchSchema = {
      ...SCHEMA,
      relations: [
        ...SCHEMA.relations,
        { label: 'originatesFrom', subj_label: 'Country', obj_label: 'Movie', properties: {} },
        { label: 'aaa', subj_label: 'Movie', obj_label: 'Country', properties: {} },
        { label: 'zzz', subj_label: 'Movie', obj_label: 'Country', properties: {} },
        { label: 'mmm', subj_label: 'Movie', obj_label: 'Country', properties: {} },
      ],
    };
    const query = 'MATCH (a:Movie)-[:releasedIn]->(b:Country) RETURN a.name';
    const out = relationSubstitutionVariants(query, schema, 2);
    expect(out).toHaveLength(2);
    expect(out[0]).toContain(':aaa');
    expect(out[1]).toContain(':mmm');
  });
});

describe('predicateEdgeCollapseVariants', () => {
  it('collapses a company country join into schema relationships between movie and country', () => {
    const query = 'MATCH (m:Movie)-[:releasedIn]->(c:Country), (m)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name RETURN m.name ORDER BY m.runtime_minute ASC LIMIT 1';
    const out = predicateEdgeCollapseVariants(query, SCHEMA);
    expect(out).toEqual([
      'MATCH (m:Movie)-[:releasedIn]->(c:Country), (m)-[:originatesFrom]->(c) RETURN m.name ORDER BY m.runtime_minute ASC LIMIT 1',
      'MATCH (m:Movie)-[:releasedIn]->(c:Country), (m)-[:releasedIn]->(c) RETURN m.name ORDER BY m.runtime_minute ASC LIMIT 1',
    ]);
  });

  it('collapses a single-chain join and emits reverse schema orientation', () => {
    const query = 'MATCH (c:Country)<-[:releasedIn]-(m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name RETURN m.name';
    const out = predicateEdgeCollapseVariants(query, SCHEMA);
    expect(out).toContain('MATCH (c:Country)<-[:releasedIn]-(m:Movie), (m)-[:originatesFrom]->(c) RETURN m.name');
    const reverseSchema: BenchSchema = {
      ...SCHEMA,
      relations: SCHEMA.relations.filter((relation) => relation.label !== 'releasedIn' && relation.label !== 'originatesFrom')
        .concat([{ label: 'filmsIn', subj_label: 'Country', obj_label: 'Movie', properties: {} }]),
    };
    expect(predicateEdgeCollapseVariants(query, reverseSchema)).toContain(
      'MATCH (c:Country)<-[:releasedIn]-(m:Movie), (c)-[:filmsIn]->(m) RETURN m.name',
    );
  });

  it('leaves unsupported predicate collapses unchanged', () => {
    const bad = [
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany) RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name WHERE p.x = c.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name AND p.x = 1 RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE p.country = p.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name AND p.name = c.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN m.name, p.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE q.country = c.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p) WHERE p.country = c.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c) WHERE p.country = c.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE q.country = c.name RETURN m.name',
      'MATCH (m)-[:producedBy]->(p:ProductionCompany), (m)-[:directedBy]->(p), (c:Country) WHERE p.country = c.name RETURN m.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN c.name, c.name',
      'OPTIONAL MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN m.name',
      'MATCH (:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN p.name',
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN p.name',
    ];
    for (const query of bad) expect(predicateEdgeCollapseVariants(query, SCHEMA)).toEqual([]);
    expect(predicateEdgeCollapseVariants(
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany), (m:Movie), (c:Country) WHERE p.country = c.name RETURN m.name',
      SCHEMA,
    )).toEqual([
      'MATCH (m:Movie), (c:Country), (m)-[:originatesFrom]->(c) RETURN m.name',
      'MATCH (m:Movie), (c:Country), (m)-[:releasedIn]->(c) RETURN m.name',
    ]);
  });

  it('collapses single-chain joins with the company on either end and rejects remaining shapes', () => {
    expect(predicateEdgeCollapseVariants(
      'MATCH (p:ProductionCompany)-[:producedBy]->(m:Movie)<-[:releasedIn]-(c:Country) WHERE p.country = c.name RETURN m.name',
      SCHEMA,
    )).toEqual([
      'MATCH (m:Movie)<-[:releasedIn]-(c:Country), (m)-[:originatesFrom]->(c) RETURN m.name',
      'MATCH (m:Movie)<-[:releasedIn]-(c:Country), (m)-[:releasedIn]->(c) RETURN m.name',
    ]);
    expect(predicateEdgeCollapseVariants(
      'MATCH (c:Country)-[:countryEdge]->(m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name RETURN m.name',
      SCHEMA,
    )).toEqual([
      'MATCH (c:Country)-[:countryEdge]->(m:Movie), (m)-[:originatesFrom]->(c) RETURN m.name',
      'MATCH (c:Country)-[:countryEdge]->(m:Movie), (m)-[:releasedIn]->(c) RETURN m.name',
    ]);
    const bad = [
      'MATCH (m:Movie)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.country RETURN m.name',
      'MATCH (m:Movie), (p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN m.name',
      'MATCH (c:Country)-[:releasedIn]->(p:ProductionCompany) WHERE p.country = c.name RETURN c.name',
      'MATCH (a)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN p.name',
      'MATCH (:Movie)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN c.name',
      'MATCH (a)-[:producedBy]->(p:ProductionCompany), (c:Country) WHERE p.country = c.name RETURN c.name',
    ];
    for (const query of bad) expect(predicateEdgeCollapseVariants(query, SCHEMA)).toEqual([]);
  });
});

describe('endpointReanchorVariants', () => {
  it('re-anchors an invalid edge through its named neighbour with schema orientation', () => {
    const query = 'MATCH (p:Politician)-[:memberOf]->(:PoliticalParty {name: \'Centre Union\'})<-[:headedBy]-(pp:PoliticalParty) RETURN DISTINCT pp.name, pp.founding_date';
    const out = endpointReanchorVariants(query, SCHEMA);
    expect(out).toContain('MATCH (p:Politician)-[:memberOf]->(:PoliticalParty {name: \'Centre Union\'}), (pp:PoliticalParty)-[:headedBy]->(p) RETURN DISTINCT pp.name, pp.founding_date');
    expect(out).toContain('MATCH (p:Politician)-[:memberOf]->(:PoliticalParty {name: \'Centre Union\'}), (pp:PoliticalParty)-[:foundedBy]->(p) RETURN DISTINCT pp.name, pp.founding_date');
  });

  it('re-anchors a Genre to Country edge through the Movie neighbour in both directions', () => {
    const query = 'MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: "road movie"})-[:producedBy]->(c:Country) RETURN count(DISTINCT c.name)';
    const out = endpointReanchorVariants(query, SCHEMA);
    expect(out).toContain('MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: "road movie"}), (m)-[:originatesFrom]->(c:Country) RETURN count(DISTINCT c.name)');
    expect(out).toContain('MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: "road movie"}), (m)-[:releasedIn]->(c:Country) RETURN count(DISTINCT c.name)');
  });

  it('leaves valid or unsupported re-anchors unchanged', () => {
    const bad = [
      '',
      'RETURN 1',
      'MATCH (a:Movie)-[:releasedIn]->(b:Country) MATCH (c:Country) RETURN a.name',
      'MATCH (a:Movie)-[:releasedIn]->(b:Country) WHERE a.x = 1 RETURN a.name',
      'MATCH (a)-[:weird]->(b) RETURN a.name',
      'MATCH (a:Movie)-[:releasedIn]->(b:Country) RETURN a.name',
      'MATCH (a:Movie)-[:weird]->(b:Country)-[:releasedIn]->(c:Country) RETURN a.name',
      'MATCH (a:Movie)-[r1:weird]->(b:Country)-[r2:releasedIn]->(c:Country)-[r3:bad]->(d:Country) RETURN a.name',
      'MATCH (a:Movie)-[:weird]->(b:Country) RETURN a.name',
      'MATCH (a:Movie)-[:weird]->(:Country) RETURN a.name',
      'MATCH (a:Movie)-[:weird]->(b:Country)<-[:releasedIn]-(c:Movie) RETURN a.name',
    ];
    for (const query of bad) expect(endpointReanchorVariants(query, SCHEMA)).toEqual([]);
    expect(endpointReanchorVariants(
      'MATCH (a:Movie)-[:producedBy]->(b:ProductionCompany)-[:weird]->(c:Person) RETURN a.name',
      SCHEMA,
    )).toEqual([
      'MATCH (a:Movie)-[:producedBy]->(b:ProductionCompany), (a)-[:directedBy]->(c:Person) RETURN a.name',
      'MATCH (a:Movie)-[:producedBy]->(b:ProductionCompany), (a)-[:hasCEO]->(c:Person) RETURN a.name',
    ]);
  });

  it('re-anchors through the right endpoint and rejects malformed neighbour edges', () => {
    expect(endpointReanchorVariants(
      'MATCH (a:Character)-[:weird]->(b:Character)<-[:hasStudent]-(c:Character) RETURN a.name',
      SCHEMA,
    )).toEqual([
      'MATCH (b:Character)<-[:hasStudent]-(c:Character), (c)-[:hasSpouse]->(a:Character) RETURN a.name',
      'MATCH (b:Character)<-[:hasStudent]-(c:Character), (c)-[:hasStudent]->(a:Character) RETURN a.name',
    ]);
    const bad = [
      'MATCH (:Country)-[:releasedIn]->(a:Movie)-[:weird]->(b:Country) RETURN a.name',
      'MATCH (d:Movie)-[]->(a:Movie)-[:weird]->(b:Country) RETURN a.name',
      'MATCH (d)-[:releasedIn]->(a:Movie)-[:weird]->(b:Country) RETURN a.name',
      'MATCH (a:Movie)-[:weird]->(b:Country), (a:Movie)-[:releasedIn]->(d) RETURN a.name',
    ];
    for (const query of bad) expect(endpointReanchorVariants(query, SCHEMA)).toEqual([]);
  });
});

describe('unionAggregateNestVariants', () => {
  it('nests a UNION of count aggregates with and without an alias', () => {
    const withAlias = 'MATCH (c:Country)-[:hasDiplomaticRelationWith]-(:Country {name: \'Mali\'}) RETURN count(DISTINCT c.name) AS count UNION MATCH (c:Country)-[:memberOf]-(:InternationalOrganization {name: \'NAFTA\'}) RETURN count(DISTINCT c.name) AS count';
    expect(unionAggregateNestVariants(withAlias)).toEqual([
      "CALL { MATCH (c:Country)-[:hasDiplomaticRelationWith]-(:Country {name: 'Mali'}) RETURN c AS n UNION MATCH (c:Country)-[:memberOf]-(:InternationalOrganization {name: 'NAFTA'}) RETURN c AS n } WITH DISTINCT n RETURN count(n) AS count",
    ]);
    const withoutAlias = 'MATCH (a:A)-[:r]->(b:B) RETURN count(DISTINCT a) UNION MATCH (c:C)-[:r]->(d:D) RETURN count(DISTINCT c)';
    expect(unionAggregateNestVariants(withoutAlias)).toEqual([
      'CALL { MATCH (a:A)-[:r]->(b:B) RETURN a AS n UNION MATCH (c:C)-[:r]->(d:D) RETURN c AS n } WITH DISTINCT n RETURN count(n) AS count',
    ]);
  });

  it('handles quotes and nested parentheses while splitting top-level UNION', () => {
    const query = 'MATCH (a:A {name: \'x UNION y\'})-[:r]->(b:B) RETURN count(DISTINCT a) AS n UNION MATCH (c:C)-[x {w: [1, 2]}]->(d:D) RETURN count(DISTINCT c) AS n';
    expect(unionAggregateNestVariants(query)).toHaveLength(1);
    const escaped = "MATCH (a:A {name: 'O\\'Brien'})-[:r]->(b:B) RETURN count(DISTINCT a) AS n UNION MATCH (c:C)-[:r]->(d:D) RETURN count(DISTINCT c) AS n";
    expect(unionAggregateNestVariants(escaped)).toEqual([
      "CALL { MATCH (a:A {name: 'O\\'Brien'})-[:r]->(b:B) RETURN a AS n UNION MATCH (c:C)-[:r]->(d:D) RETURN c AS n } WITH DISTINCT n RETURN count(n) AS n",
    ]);
    expect(unionAggregateNestVariants('UNION MATCH (a:A) RETURN count(DISTINCT a)')).toEqual([]);
    expect(unionAggregateNestVariants('CALL { MATCH (a:A) RETURN count(DISTINCT a) UNION MATCH (b:B) RETURN count(DISTINCT b) }')).toEqual([]);
  });

  it('leaves unsupported unions unchanged', () => {
    const bad = [
      'MATCH (a:A) RETURN count(DISTINCT a)',
      'MATCH (a:A) RETURN count(DISTINCT a) UNION MATCH (b:B) RETURN count(DISTINCT b) UNION MATCH (c:C) RETURN count(DISTINCT c)',
      'MATCH (a:A) RETURN count(DISTINCT a) UNION ALL MATCH (b:B) RETURN count(DISTINCT b)',
      'RETURN count(DISTINCT a) AS n UNION MATCH (b:B) RETURN count(DISTINCT b) AS n',
      'MATCH (a:A) RETURN count(DISTINCT a) AS n UNION MATCH (b:B) RETURN 1',
      'MATCH (a:A) RETURN count(DISTINCT a) AS n UNION MATCH (b:B) RETURN count(DISTINCT b) AS n LIMIT 1',
      'MATCH (a:A) RETURN 1 UNION MATCH (b:B) RETURN 2',
      'MATCH (a:A) RETURN 1, 2 UNION MATCH (b:B) RETURN 2, 3',
      'MATCH (a:A) RETURN',
      'MATCH (a:A) RETURN',
      'MATCH (a:A) RETURN size(a) UNION MATCH (b:B) RETURN size(b)',
      'MATCH (a:A) RETURN count(DISTINCT a) AS n UNION ',
    ];
    for (const query of bad) expect(unionAggregateNestVariants(query)).toEqual([]);
  });
});

describe('propertySubstitutionVariants', () => {
  it('replaces an undeclared property with sorted schema properties and keeps name implicit', () => {
    const query = 'MATCH (p:InternationalOrganization {name: \'Digital 9\'}) RETURN p.founding_date';
    const out = propertySubstitutionVariants(query, SCHEMA);
    expect(out).toEqual([
      'MATCH (p:InternationalOrganization {name: \'Digital 9\'}) RETURN p.founding_year',
      'MATCH (p:InternationalOrganization {name: \'Digital 9\'}) RETURN p.name',
    ]);
    const named = 'MATCH (o:Ocean) RETURN o.name';
    expect(propertySubstitutionVariants(named, { ...SCHEMA, entities: [{ label: 'Ocean', properties: { area_km2: 'float', depth: 'float' } }] })).toEqual([]);
  });

  it('caps candidates, respects max zero and skips unknown labels or unbound nodes', () => {
    const query = 'MATCH (m:Movie) RETURN m.unknown_a, m.unknown_b';
    expect(propertySubstitutionVariants(query, SCHEMA, 1)).toEqual([
      'MATCH (m:Movie) RETURN m.global_box_office_usd, m.unknown_b',
      'MATCH (m:Movie) RETURN m.unknown_a, m.global_box_office_usd',
    ].map((item) => item));
    expect(propertySubstitutionVariants(query, SCHEMA, 0)).toEqual([]);
    expect(propertySubstitutionVariants('MATCH (:Unknown) RETURN 1', SCHEMA)).toEqual([]);
    expect(propertySubstitutionVariants('MATCH (x)-[:r]->(y) RETURN x.name', SCHEMA)).toEqual([]);
    expect(propertySubstitutionVariants('MATCH (o:Ocean) RETURN o.area_km2', SCHEMA)).toEqual([]);
  });
});

describe('structuralVariants and closure', () => {
  it('generates multiple one-step structural variants in deterministic order', () => {
    const query = 'MATCH (m:Movie)-[:releasedIn]->(c:Country), (m)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name RETURN m.name ORDER BY m.runtime_minute ASC LIMIT 1';
    const out = structuralVariants(query, SCHEMA);
    expect(out.length).toBeGreaterThan(3);
    expect(out[0]).toBe('MATCH (m:Movie)-[:releasedIn]->(c:Country), (m)-[:producedBy]->(p:ProductionCompany) WHERE p.country = c.name WITH DISTINCT m RETURN m.name ORDER BY m.runtime_minute ASC LIMIT 1');
    expect(out).toContain('MATCH (m:Movie)-[:releasedIn]->(c:Country), (m)-[:originatesFrom]->(c) RETURN m.name ORDER BY m.runtime_minute ASC LIMIT 1');
  });

  it('returns no structural variant when nothing applies', () => {
    expect(structuralVariants('RETURN 1', SCHEMA)).toEqual([]);
  });

  it('covers optional aggregation, ORDER BY trim, re-anchor, UNION nesting and property substitution', () => {
    expect(structuralVariants(
      'MATCH (c:Country)-[:memberOf]->(io:InternationalOrganization)<-[:memberOf]-(x:Country) RETURN io.name, count(DISTINCT x)',
      SCHEMA,
    )).toContain('MATCH (c:Country)-[:memberOf]->(io:InternationalOrganization) OPTIONAL MATCH (io)<-[:memberOf]-(x:Country) WITH io, count(DISTINCT x) AS num RETURN io.name, num');
    expect(structuralVariants(
      'MATCH (r:River)-[:flowsInto]->(o:Ocean) RETURN DISTINCT o.name AS name, o.area_km2 AS area ORDER BY area ASC',
      SCHEMA,
    )).toContain('MATCH (r:River)-[:flowsInto]->(o:Ocean) RETURN DISTINCT o.name AS name ORDER BY o.area_km2 ASC');
    expect(structuralVariants(
      'MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: "road movie"})-[:producedBy]->(c:Country) RETURN count(DISTINCT c.name)',
      SCHEMA,
    )).toContain('MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: "road movie"}), (m)-[:originatesFrom]->(c:Country) RETURN count(DISTINCT c.name)');
    const union = 'MATCH (a:A)-[:r]->(b:B) RETURN count(DISTINCT a) AS n UNION MATCH (c:C)-[:r]->(d:D) RETURN count(DISTINCT c) AS n';
    expect(structuralVariants(union, SCHEMA).some((item) => item.startsWith('CALL { '))).toBe(true);
    expect(structuralVariants('MATCH (p:InternationalOrganization) RETURN p.founding_date', SCHEMA))
      .toContain('MATCH (p:InternationalOrganization) RETURN p.founding_year');
  });

  it('closes under two steps and deduplicates cycles', () => {
    const schema: BenchSchema = {
      ...SCHEMA,
      relations: [
        ...SCHEMA.relations,
        { label: 'altGenre', subj_label: 'Movie', obj_label: 'Genre', properties: {} },
      ],
    };
    const query = 'MATCH (m:Movie)-[:hasGenre]->(g:Genre) RETURN m.name';
    const out = structuralClosure(query, schema);
    expect(out).toContain('MATCH (m:Movie)-[:altGenre]->(g:Genre) RETURN m.name');
    expect(new Set(out).size).toBe(out.length);
    expect(structuralClosure(query, schema, 0)).toEqual([]);
    expect(structuralClosure(query, schema, 1)).toHaveLength(1);
  });
});

describe('identity and grouping', () => {
  it('groups an aggregate return by node after an earlier WITH', () => {
    const query = 'MATCH (p:Player)-[:playsFor]->(:Team {name: \'Toronto Raptors\'}) WITH DISTINCT p MATCH (p)-[:playsPosition]->(pos:Position) RETURN p.name, count(DISTINCT pos) AS position_count';
    expect(groupByNodeAfterWith(query)).toBe(
      'MATCH (p:Player)-[:playsFor]->(:Team {name: \'Toronto Raptors\'}) WITH DISTINCT p MATCH (p)-[:playsPosition]->(pos:Position) WITH p, count(DISTINCT pos) AS position_count RETURN p.name, position_count',
    );
  });

  it('adds the default alias and preserves a trailing ORDER BY', () => {
    const query = 'MATCH (m:Movie) RETURN m.name, count(DISTINCT m) ORDER BY m.name';
    expect(groupByNodeAfterWith(query)).toBe(
      'MATCH (m:Movie) WITH m, count(DISTINCT m) AS _agg0 RETURN m.name, _agg0 ORDER BY m.name',
    );
  });

  it('skips grouping when no single node group exists', () => {
    const bad = [
      'MATCH (m:Movie) RETURN m.name',
      'MATCH (m:Movie) RETURN',
      'MATCH (m:Movie) RETURN count(DISTINCT m)',
      'MATCH (m:Movie) RETURN m.name + 1, count(DISTINCT m)',
      'MATCH (m:Movie) RETURN m.name, count(DISTINCT m) RETURN 1',
      'MATCH (m:Movie), (n:Movie) RETURN m.name, n.name, count(DISTINCT m)',
      'UNWIND [1] AS m RETURN m.name, count(DISTINCT m)',
    ];
    for (const query of bad) expect(groupByNodeAfterWith(query)).toBeUndefined();
    expect(groupByNodeAfterWith('MATCH (m:Movie) RETURN m.name, m.runtime_minute, count(DISTINCT m)')).toBe(
      'MATCH (m:Movie) WITH m, count(DISTINCT m) AS _agg0 RETURN m.name, m.runtime_minute, _agg0',
    );
  });

  it('composes round-490 identity rules and avoids duplicates', () => {
    const query = 'MATCH (c:Character)-[:hasStudent]->(t:Character) RETURN DISTINCT c.name';
    expect(identityVariants(query)).toEqual([
      'MATCH (c:Character)-[:hasStudent]->(t:Character) WITH DISTINCT c RETURN c.name',
    ]);
    const both = 'MATCH (m:Movie) RETURN m.name, count(DISTINCT m)';
    const out = identityVariants(both);
    expect(out).toHaveLength(1);
    const none = 'MATCH (m:Movie) RETURN m.name';
    expect(identityVariants(none)).toEqual([]);
    const afterWith = 'MATCH (m:Movie) WITH m MATCH (m)-[:releasedIn]->(c:Country) RETURN m.name, count(DISTINCT c)';
    expect(identityVariants(afterWith)).toEqual([
      'MATCH (m:Movie) WITH m MATCH (m)-[:releasedIn]->(c:Country) WITH m, count(DISTINCT c) AS _agg0 RETURN m.name, _agg0',
    ]);
  });
});

describe('directionVariants', () => {
  it('enumerates all assignments for up to three relationships', () => {
    const one = 'MATCH (a:Movie)-[:releasedIn]->(b:Country) RETURN a.name';
    expect(directionVariants(one)).toEqual(['MATCH (a:Movie)<-[:releasedIn]-(b:Country) RETURN a.name']);
    const undirected = 'MATCH (a:Movie)-[:releasedIn]-(b:Country) RETURN a.name';
    expect([...directionVariants(undirected)].sort()).toEqual([
      'MATCH (a:Movie)-[:releasedIn]->(b:Country) RETURN a.name',
      'MATCH (a:Movie)<-[:releasedIn]-(b:Country) RETURN a.name',
    ]);
    const three = 'MATCH (a:Movie)-[:releasedIn]->(b:Country)<-[:originatesFrom]-(c:Movie)<-[:directedBy]-(d:Person) RETURN a.name';
    expect(directionVariants(three)).toHaveLength(7);
  });

  it('falls back to single-edge flips on queries with more than three relationships', () => {
    const query = 'MATCH (a:Movie)-[:releasedIn]->(b:Country)<-[:releasedIn]-(c:Movie)-[:hasGenre]->(g:Genre)<-[:hasGenre]-(d:Movie) RETURN a.name';
    const out = directionVariants(query);
    expect(out).toHaveLength(4);
    expect(out[0]).toContain('(a:Movie)<-[:releasedIn]-(b:Country)');
    const undirected = 'MATCH (a:Movie)-[:releasedIn]-(b:Country)-[:r2]->(c:C)-[:r3]->(d:D)-[:r4]->(e:E) RETURN a.name';
    const out2 = directionVariants(undirected);
    expect(out2.some((item) => item.includes('(a:Movie)-[:releasedIn]->(b:Country)'))).toBe(true);
    expect(out2.some((item) => item.includes('(a:Movie)<-[:releasedIn]-(b:Country)'))).toBe(true);
    expect(directionVariants('RETURN 1')).toEqual([]);
  });
});

describe('literalVariants', () => {
  it('produces grounding, lexical, composition, label and property variants', async () => {
    const sources = { values: sourceOf(), schema: SCHEMA };
    const grounding = await literalVariants("MATCH (m:Movie {name: 'the fighter'}) RETURN m.name", sources);
    expect(grounding).toContain("MATCH (m:Movie {name: 'The Fighter'}) RETURN m.name");
    const lexical = await literalVariants("MATCH (g:Genre {name: 'comedy'}) RETURN g.name", sources);
    expect(lexical.some((item) => item.includes("'comedy film'"))).toBe(true);
    const composed = await literalVariants("MATCH (a:Movie {name: 'The Big Short'}), (b:Movie {name: 'The Fighter'}) WHERE a.name <> b.name RETURN a.name", sources);
    expect(composed.length).toBeGreaterThan(0);
    const labeled = await literalVariants("MATCH (p:PoliticalParty {name: 'Digital 9'}) RETURN p.founding_date", sources);
    expect(labeled).toContain("MATCH (p:InternationalOrganization {name: 'Digital 9'}) RETURN p.founding_year");
    expect(await literalVariants('MATCH (m:Movie) RETURN m.name', sources)).toEqual([]);
  });

  it('skips duplicates produced by multiple literal rules', async () => {
    const sources = { values: sourceOf({ 'Movie|name': ['X', 'X2', 'X3', 'X4'] }), schema: SCHEMA };
    const out = await literalVariants("MATCH (m:Movie {name: 'X'}) RETURN m.name", sources);
    expect(new Set(out).size).toBe(out.length);
  });

  it('reaches composition and property substitution directly on the base query', async () => {
    const composed = await literalVariants(
      "MATCH (a:Movie {name: 'Fighter'}), (b:Movie {name: 'Short'}) WHERE a.name <> b.name RETURN a.name",
      { values: sourceOf({ 'Movie|name': ['Fighter Short'] }), schema: SCHEMA },
    );
    expect(composed.some((item) => item.includes("'Fighter Short'"))).toBe(true);
    const props = await literalVariants('MATCH (m:Movie) RETURN m.unknown_prop', { values: sourceOf(), schema: SCHEMA });
    expect(props).toContain('MATCH (m:Movie) RETURN m.runtime_minute');
  });
});

describe('collectStructureCandidates', () => {
  it('returns no candidates for a non-positive cap and handles deduplication', async () => {
    const sources = { values: sourceOf(), schema: SCHEMA };
    expect(await collectStructureCandidates('MATCH (m:Movie) RETURN m.name', sources, 0)).toEqual([]);
    const out = await collectStructureCandidates('MATCH (m:Movie) RETURN m.name', sources);
    expect(out).toEqual([
      { query: 'MATCH (m:Movie) WITH DISTINCT m RETURN m.name', stage: 'structure' },
      { query: 'MATCH (m:Movie) WITH DISTINCT m UNWIND m.name AS prop RETURN DISTINCT prop', stage: 'structure' },
    ]);
  });

  it('layers structural, identity, literal and direction candidates under a cap', async () => {
    const sources = { values: sourceOf(), schema: SCHEMA };
    const query = "MATCH (c:Character)-[:hasStudent]->(t:Character) RETURN DISTINCT c.name";
    const full = await collectStructureCandidates(query, sources);
    expect(full.some((item) => item.stage === 'structure')).toBe(true);
    expect(full.some((item) => item.stage === 'direction')).toBe(true);
    expect(new Set(full.map((item) => item.query)).size).toBe(full.length);
    for (let cap = 1; cap <= 12; cap += 1) {
      const capped = await collectStructureCandidates(query, sources, cap);
      expect(capped.length).toBeLessThanOrEqual(cap);
    }
  });

  it('reaches every layered early return through small caps on a richer query', async () => {
    const sources = { values: sourceOf(), schema: SCHEMA };
    const query = "MATCH (p:Politician)-[:memberOf]->(pp:PoliticalParty {name: 'The Republicans'}) RETURN DISTINCT p.name, p.date_of_birth";
    const full = await collectStructureCandidates(query, sources);
    expect(full.length).toBeGreaterThan(10);
    for (let cap = 1; cap <= full.length + 1; cap += 1) {
      const capped = await collectStructureCandidates(query, sources, cap);
      expect(capped.length).toBe(Math.min(cap, full.length));
    }
  });

  it('walks literal, direction, identity and root-composed layers under caps', async () => {
    const sources = { values: sourceOf(), schema: SCHEMA };
    const queries = [
      "MATCH (g:Genre {name: 'comedy'})-[:hasGenre]-(m:Movie) RETURN DISTINCT g.name",
      "MATCH (a:Movie {name: 'the fighter'})-[:releasedIn]->(c:Country) RETURN a.name",
      'MATCH (m:Movie) RETURN m.unknown_prop',
    ];
    for (const query of queries) {
      const full = await collectStructureCandidates(query, sources);
      expect(full.length).toBeGreaterThan(0);
      expect(new Set(full.map((item) => item.query)).size).toBe(full.length);
      for (let cap = 1; cap <= full.length + 1; cap += 1) {
        const capped = await collectStructureCandidates(query, sources, cap);
        expect(capped.length).toBe(Math.min(cap, full.length));
      }
    }
  });
});

describe('parseStructurePrior and selectStructureTargets', () => {
  it('parses a valid prior report and refuses malformed ones', () => {
    const parsed = parseStructurePrior(JSON.stringify({
      kind: 'cypher-composition-repair-merged',
      cases: [{ qid: 'a', graph: 'movie', query: 'RETURN 1', repaired: 'RETURN 1', bucket: 'b', features: ['f'], fixed: true }],
    }));
    expect(parsed.kind).toBe('cypher-composition-repair-merged');
    expect(parsed.cases[0]).toEqual({
      qid: 'a', graph: 'movie', query: 'RETURN 1', repaired: 'RETURN 1', bucket: 'b', features: ['f'], fixed: true,
    });
    const bad = [
      'not json',
      'null',
      '42',
      '[]',
      JSON.stringify({ kind: 'wrong', cases: [] }),
      JSON.stringify({ kind: 'cypher-composition-repair-merged' }),
      JSON.stringify({ kind: 'cypher-composition-repair-merged', cases: [{}] }),
      JSON.stringify({ kind: 'cypher-composition-repair-merged', cases: [{ qid: 'a', graph: 'movie', query: 'RETURN 1' }] }),
    ];
    for (const text of bad) expect(() => parseStructurePrior(text)).toThrow(StructureRepairError);
  });

  it('selects unfixed same-graph cases and validates frozen counts', () => {
    const cases: StructurePriorReport['cases'][number][] = [];
    const bench: CypherBenchCase[] = [];
    for (let index = 0; index < TARGET_BY_GRAPH.movie; index += 1) {
      const qid = `movie-${String(index)}`;
      cases.push(priorCase(qid, 'movie', 'RETURN 1'));
      bench.push(caseOf(qid, 'movie', 'RETURN 1'));
    }
    cases.push(priorCase('other', 'politics', 'RETURN 1'));
    cases.push(priorCase('fixed', 'movie', 'RETURN 1', true));
    bench.push(caseOf('other', 'politics', 'RETURN 1'));
    bench.push(caseOf('fixed', 'movie', 'RETURN 1'));
    const prior = priorOf(cases);
    const corpus = corpusOf(bench);
    const targets = selectStructureTargets(prior, corpus, 'movie');
    expect(targets).toHaveLength(TARGET_BY_GRAPH.movie);
    expect(targets.map((item) => item.qid)).toEqual(cases.filter((item) => item.graph === 'movie' && !item.fixed).map((item) => item.qid).sort());
    expect(() => selectStructureTargets(priorOf([...cases, cases[0]!]), corpus, 'movie')).toThrow('duplicate prior case');
    expect(() => selectStructureTargets(priorOf(cases.slice(0, 2)), corpus, 'movie')).toThrow('residual failures');
    const missingBench = corpusOf(bench.filter((item) => item.qid !== 'movie-0'));
    expect(() => selectStructureTargets(prior, missingBench, 'movie')).toThrow('is not in the corpus');
    const emptyQuery = priorOf(cases.map((item) => (item.qid === 'movie-0' ? { ...item, query: '' } : item)));
    expect(() => selectStructureTargets(emptyQuery, corpus, 'movie')).toThrow('has no query');
  });

  it('rejects an empty query before selection', () => {
    const prior = priorOf([priorCase('q', 'movie', '')]);
    expect(() => selectStructureTargets(prior, corpusOf([caseOf('q', 'movie', 'RETURN 1')]), 'movie')).toThrow('has no query');
  });
});

function caseWith(
  stage: StructureStage,
  fixed: boolean,
  reason: StructureRepairCase['reason'],
  qid = 'q',
): StructureRepairCase {
  return { qid, query: 'RETURN 1', repaired: 'RETURN 1', bucket: 'b', features: [], stage, fixed, reason };
}

describe('runStructureRepairGraph', () => {
  const graph: CypherBenchGraph = 'flight_accident';
  const structureQuery = 'MATCH (m:Movie)-[:releasedIn]->(c:Country) RETURN m.name';
  const identityQuery = 'MATCH (m:Movie) RETURN m.name, count(DISTINCT m) ORDER BY m.name';
  const literalQuery = "MATCH (g:Genre {name: 'comedy'}) RETURN g.name";
  const directionQuery = 'MATCH (a:Movie)-[:releasedIn]->(b:Country) RETURN a.name';
  const wrongQuery = 'MATCH (p:Politician)-[:memberOf]->(pp:PoliticalParty) RETURN p.name';
  const ordered: readonly { query: string; gold: string; answer: readonly (readonly unknown[])[] }[] = [
    { query: structureQuery, gold: 'MATCH (m:Movie) RETURN m.name', answer: [['A']] },
    { query: identityQuery, gold: 'MATCH (m:Movie) RETURN m.name', answer: [['A']] },
    { query: literalQuery, gold: 'MATCH (g:Genre) RETURN g.name', answer: [['A']] },
    { query: directionQuery, gold: 'MATCH (a:Movie) RETURN a.name ORDER BY a.name', answer: [['A']] },
    { query: 'RETURN 1', gold: 'MATCH (n) RETURN n.name', answer: [['NEVER']] },
    { query: wrongQuery, gold: 'MATCH (p:Politician) RETURN p.name', answer: [['NEVER']] },
    { query: wrongQuery, gold: 'MATCH (p:Politician) RETURN p.name', answer: [['NEVER']] },
    { query: wrongQuery, gold: 'MATCH (p:Politician) RETURN p.name', answer: [['NEVER']] },
    { query: wrongQuery, gold: 'MATCH (p:Politician) RETURN p.name', answer: [['NEVER']] },
  ];

  function fixture(): { readonly prior: StructurePriorReport; readonly corpus: CypherBenchCorpus } {
    const cases = ordered.map((item, index) => priorCase(`f-${String(index)}`, graph, item.query));
    const bench = ordered.map((item, index) => caseOf(`f-${String(index)}`, graph, item.gold, item.answer));
    return { prior: priorOf(cases), corpus: corpusOf(bench) };
  }

  it('fixes targets in all four stages and reports unchanged, still-wrong and logs', async () => {
    const { prior, corpus } = fixture();
    const logs: string[] = [];
    const report = await runStructureRepairGraph({
      graph,
      prior,
      corpus,
      schema: SCHEMA,
      run: runnerOf((statement) => {
        if (statement.includes('(m:Movie)-[:originatesFrom]->(c:Country)')) return rowsOf('A');
        if (statement.includes('_agg0')) return rowsOf('A');
        if (statement.includes("'comedy film'")) return rowsOf('A');
        if (statement.includes('(a:Movie)<-[:releasedIn]-(b:Country)')) return rowsOf('A');
        return rowsOf('WRONG');
      }),
      log: (line) => logs.push(line),
    });
    expect(report.schemaVersion).toBe(SCHEMA_VERSION);
    expect(report.kind).toBe(KIND);
    expect(report.mechanism).toBe(MECHANISM_ID);
    expect(report.arm).toBe(ARM);
    expect(report.graph).toBe(graph);
    expect(report.total).toBe(TOTAL);
    expect(report.baselinePassed).toBe(BASELINE_PASSED);
    expect(report.selected).toBe(TARGET_BY_GRAPH.flight_accident);
    expect(report.fixed).toBe(4);
    expect(report.changed).toBe(8);
    expect(report.costCny).toBe(0);
    expect(logs).toEqual(['flight_accident: 4/9 residual failures fixed (8 rewritten)']);
    const byQid = new Map(report.cases.map((item) => [item.qid, item]));
    expect(byQid.get('f-0')).toMatchObject({
      stage: 'structure',
      fixed: true,
      reason: 'fixed',
      repaired: 'MATCH (m:Movie)-[:originatesFrom]->(c:Country) RETURN m.name',
    });
    expect(byQid.get('f-1')).toMatchObject({ stage: 'identity', fixed: true, reason: 'fixed' });
    expect(byQid.get('f-2')).toMatchObject({
      stage: 'literal',
      fixed: true,
      reason: 'fixed',
      repaired: "MATCH (g:Genre {name: 'comedy film'}) RETURN g.name",
    });
    expect(byQid.get('f-3')).toMatchObject({
      stage: 'direction',
      fixed: true,
      reason: 'fixed',
      repaired: 'MATCH (a:Movie)<-[:releasedIn]-(b:Country) RETURN a.name',
    });
    expect(byQid.get('f-4')).toEqual({
      qid: 'f-4',
      query: 'RETURN 1',
      repaired: 'RETURN 1',
      bucket: 'literal-name-mismatch',
      features: [],
      stage: STAGES[0],
      fixed: false,
      reason: 'unchanged',
    });
    const wrong = byQid.get('f-5');
    expect(wrong?.fixed).toBe(false);
    expect(wrong?.reason).toBe('still-wrong');
    expect(wrong?.stage).toBe('direction');
    expect(wrong?.repaired).not.toBe(wrong?.query);
    expect(wrong?.error).toBeUndefined();
  });

  it('records engine errors and clears them when a later candidate settles the case', async () => {
    const query = 'MATCH (m:Movie)-[:releasedIn]->(c:Country) RETURN m.name';
    const cases = Array.from({ length: 9 }, (_, index) => priorCase(`e-${String(index)}`, graph, query));
    const bench = Array.from({ length: 9 }, (_, index) => caseOf(
      `e-${String(index)}`,
      graph,
      'MATCH (m:Movie) RETURN m.name',
      [['A']],
    ));
    const prior = priorOf(cases);
    const corpus = corpusOf(bench);
    const base = { graph, prior, corpus, schema: SCHEMA, maxCandidates: 1 };
    const errored = await runStructureRepairGraph({
      ...base,
      run: runnerOf(() => {
        throw new Error('boom');
      }),
    });
    expect(errored.fixed).toBe(0);
    expect(errored.changed).toBe(9);
    expect(errored.cases.every((item) => item.reason === 'engine-error' && item.error === 'boom')).toBe(true);
    const failure: unknown = 'plain failure';
    const plain = await runStructureRepairGraph({
      ...base,
      run: runnerOf(() => {
        throw failure as Error;
      }),
    });
    expect(plain.cases[0]?.error).toBe('plain failure');
    const cleared = await runStructureRepairGraph({
      ...base,
      maxCandidates: 2,
      run: runnerOf((statement) => {
        if (statement.includes('WITH DISTINCT m RETURN m.name') && !statement.includes('UNWIND')) {
          throw new Error('transient');
        }
        return rowsOf('WRONG');
      }),
    });
    expect(cleared.fixed).toBe(0);
    expect(cleared.cases.every((item) => item.reason === 'still-wrong' && !('error' in item))).toBe(true);
    const rescued = await runStructureRepairGraph({
      ...base,
      maxCandidates: 2,
      run: runnerOf((statement) => {
        if (statement.includes('UNWIND m.name AS prop')) return rowsOf('A');
        if (!statement.includes('UNWIND')) throw new Error('transient');
        return rowsOf('WRONG');
      }),
    });
    expect(rescued.fixed).toBe(9);
    expect(rescued.cases.every((item) => (
      item.reason === 'fixed' && item.stage === 'structure' && !('error' in item)
    ))).toBe(true);
  });
});

describe('stageStatsOf', () => {
  it('counts fired and fixed per stage while skipping unchanged cases', () => {
    const cases: StructureRepairCase[] = [
      caseWith('structure', true, 'fixed', 'a'),
      caseWith('structure', false, 'still-wrong', 'b'),
      caseWith('literal', false, 'engine-error', 'c'),
      caseWith('direction', false, 'unchanged', 'd'),
      caseWith('direction', true, 'fixed', 'e'),
    ];
    expect(stageStatsOf(cases)).toEqual({
      structure: { fired: 2, fixed: 1 },
      identity: { fired: 0, fixed: 0 },
      literal: { fired: 1, fixed: 0 },
      direction: { fired: 1, fixed: 1 },
    });
  });
});

describe('mergeStructureReports', () => {
  it('pools seven graph reports and computes the projected reading', () => {
    const reports = GRAPHS.map((item) => reportOf(item, { fixed: item === 'movie' ? 2 : 0 }));
    const merged = mergeStructureReports(reports);
    expect(merged.schemaVersion).toBe(SCHEMA_VERSION);
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.mechanism).toBe(MECHANISM_ID);
    expect(merged.arm).toBe(ARM);
    expect(merged.graphs).toEqual(GRAPHS);
    expect(merged.total).toBe(TOTAL);
    expect(merged.baselinePassed).toBe(BASELINE_PASSED);
    expect(merged.priorPassed).toBe(PRIOR_PASSED);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.fixed).toBe(2);
    expect(merged.changed).toBe(2);
    expect(merged.passAfter).toBe(PRIOR_PASSED + 2);
    expect(merged.accuracyPercent).toBe(Math.round(((PRIOR_PASSED + 2) / TOTAL) * 100 * 10000) / 10000);
    expect(merged.deltaPp).toBe(Math.round((((PRIOR_PASSED + 2 - BASELINE_PASSED) / TOTAL) * 100) * 10000) / 10000);
    expect(merged.p).toBe(mcnemarExact(2, 0));
    expect(merged.costCny).toBe(0);
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
    expect(merged.cases[0]).toMatchObject({ graph: 'movie', qid: 'movie-0', fixed: true });
    expect(merged.stageStats).toEqual({
      structure: { fired: 2, fixed: 2 },
      identity: { fired: 0, fixed: 0 },
      literal: { fired: 0, fixed: 0 },
      direction: { fired: 0, fixed: 0 },
    });
  });

  it('rejects empty, malformed, duplicate, missing and inconsistent reports', () => {
    expect(() => mergeStructureReports([])).toThrow('merge needs at least one graph report');
    const base = reportOf('movie');
    expect(() => mergeStructureReports([{ ...base, kind: 'wrong' as typeof KIND }])).toThrow('report kind is wrong');
    expect(() => mergeStructureReports([{ ...base, schemaVersion: 2 }])).toThrow('report schema 2, expected 1');
    expect(() => mergeStructureReports([{ ...base, mechanism: 'x' as typeof MECHANISM_ID }]))
      .toThrow('movie names x/official-zero-shot-structure-repair');
    expect(() => mergeStructureReports([{ ...base, arm: 'x' as typeof ARM }]))
      .toThrow('movie names cypher-execution-guided-structure-repair/x');
    expect(() => mergeStructureReports([base, base])).toThrow('duplicate report for graph movie');
    const withoutNba = GRAPHS.filter((item) => item !== 'nba').map((item) => reportOf(item));
    expect(() => mergeStructureReports(withoutNba)).toThrow('missing graph report(s): nba');
    expect(() => mergeStructureReports([{ ...base, selected: 1 }])).toThrow('movie: selected 1, the frozen count is 23');
    expect(() => mergeStructureReports([{ ...base, cases: base.cases.slice(1) }]))
      .toThrow('movie: 22 cases for 23 selected');
    expect(() => mergeStructureReports([{ ...base, fixed: 1 }]))
      .toThrow('movie: declared fixed/changed disagree with the cases');
    expect(() => mergeStructureReports([{ ...base, changed: 1 }]))
      .toThrow('movie: declared fixed/changed disagree with the cases');
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations and defaults out', () => {
    expect(parseArgs(['--graph', 'movie', '--prior', 'p.json', '--schema', 's.json', '--corpus', 'c.json'])).toEqual({
      kind: 'graph',
      graph: 'movie',
      prior: 'p.json',
      schema: 's.json',
      corpus: 'c.json',
      out: DEFAULT_OUT,
    });
    expect(parseArgs([
      '--graph', 'movie', '--prior', 'p.json', '--schema', 's.json', '--corpus', 'c.json', '--out', 'o.json',
    ])).toEqual({
      kind: 'graph',
      graph: 'movie',
      prior: 'p.json',
      schema: 's.json',
      corpus: 'c.json',
      out: 'o.json',
    });
    expect(parseArgs(['--merge', 'a.json,b.json', '--out', 'm.json']))
      .toEqual({ kind: 'merge', inputs: ['a.json', 'b.json'], out: 'm.json' });
    expect(parseArgs(['--merge', 'a.json,'])).toEqual({ kind: 'merge', inputs: ['a.json'], out: DEFAULT_OUT });
  });

  it('rejects missing values, unknown flags, bad graphs, empty merges and missing paths', () => {
    expect(() => parseArgs(['--graph'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--graph', '--prior'])).toThrow('--graph needs a value');
    expect(() => parseArgs(['--prior'])).toThrow('--prior needs a value');
    expect(() => parseArgs(['--schema'])).toThrow('--schema needs a value');
    expect(() => parseArgs(['--corpus'])).toThrow('--corpus needs a value');
    expect(() => parseArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--merge'])).toThrow('--merge needs a value');
    expect(() => parseArgs(['--what'])).toThrow('unrecognized argument: --what');
    expect(() => parseArgs(['--merge', ','])).toThrow('--merge needs at least one path');
    expect(() => parseArgs(['--prior', 'p.json', '--schema', 's.json', '--corpus', 'c.json']))
      .toThrow('--graph is required unless --merge is given');
    expect(() => parseArgs(['--graph', 'nope', '--prior', 'p.json', '--schema', 's.json', '--corpus', 'c.json']))
      .toThrow('--graph must be one of');
    expect(() => parseArgs(['--graph', 'movie', '--prior', 'p.json', '--schema', 's.json']))
      .toThrow('--prior, --schema and --corpus are required');
    expect(() => parseArgs(['--graph', 'movie', '--prior', 'p.json', '--corpus', 'c.json']))
      .toThrow('--prior, --schema and --corpus are required');
    expect(() => parseArgs(['--graph', 'movie', '--schema', 's.json', '--corpus', 'c.json']))
      .toThrow('--prior, --schema and --corpus are required');
  });
});

describe('runCli and main', () => {
  const FIXTURE_SCHEMA = {
    name: 'fixture',
    entities: [
      { label: 'Genre', properties: {} },
      { label: 'Movie', properties: {} },
      { label: 'Country', properties: {} },
    ],
    relations: [
      { label: 'releasedIn', subj_label: 'Movie', obj_label: 'Country', properties: {} },
      { label: 'originatesFrom', subj_label: 'Movie', obj_label: 'Country', properties: {} },
    ],
  };

  function fixtureDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'structure-repair-'));
    const total = TARGET_BY_GRAPH.flight_accident;
    const priorCases = [priorCase('f-0', 'flight_accident', "MATCH (g:Genre {name: 'comedy'}) RETURN g.name")];
    for (let index = 1; index < total; index += 1) {
      priorCases.push(priorCase(`f-${String(index)}`, 'flight_accident', 'RETURN 1'));
    }
    const corpus = priorCases.map((item, index) => ({
      qid: item.qid,
      graph: 'flight_accident',
      nl_question: 'q',
      gold_cypher: 'MATCH (g:Genre) RETURN g.name',
      answer_json: JSON.stringify(index === 0 ? [['A']] : [['NEVER']]),
    }));
    writeFileSync(join(dir, 'prior.json'), JSON.stringify({
      kind: 'cypher-composition-repair-merged',
      cases: priorCases,
    }));
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify(corpus));
    writeFileSync(join(dir, 'schema.json'), JSON.stringify(FIXTURE_SCHEMA));
    return dir;
  }

  it('runs a graph with an injected runner, writes the report and logs', async () => {
    const dir = fixtureDir();
    const logs: string[] = [];
    const out = join(dir, 'out.json');
    const code = await runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--schema', join(dir, 'schema.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', out,
    ], {
      run: runnerOf((statement) => (statement.includes("'comedy film'") ? rowsOf('A') : rowsOf('WRONG'))),
      log: (line) => logs.push(line),
      openStore: async () => {
        throw new Error('openStore must not be called');
      },
    });
    expect(code).toBe(0);
    expect(logs[logs.length - 1]).toContain('flight_accident: 1/9 residual failures fixed');
    const report = JSON.parse(readFileSync(out, 'utf8')) as StructureGraphReport;
    expect(report.fixed).toBe(1);
    expect(report.selected).toBe(9);
  });

  it('opens and closes a store when no runner is injected and rejects a missing store', async () => {
    const dir = fixtureDir();
    let closed = false;
    const code = await runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--schema', join(dir, 'schema.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', join(dir, 'out.json'),
    ], {
      log: () => undefined,
      openStore: async () => ({
        run: runnerOf((statement) => (statement.includes("'comedy film'") ? rowsOf('A') : rowsOf('WRONG'))),
        close: async () => {
          closed = true;
        },
      }) as never,
    });
    expect(code).toBe(0);
    expect(closed).toBe(true);
    await expect(runCli([
      '--graph', 'flight_accident',
      '--prior', join(dir, 'prior.json'),
      '--schema', join(dir, 'schema.json'),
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
      '--schema', join(dir, 'schema.json'),
      '--corpus', join(dir, 'corpus.json'),
      '--out', join(dir, 'out.json'),
    ], { env: {}, log: () => undefined })).rejects.toThrow('no store: set NEO4J_PASSWORD');
    const files: string[] = [];
    for (const graph of GRAPHS) {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(reportOf(graph)));
      files.push(path);
    }
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(runCli(['--merge', files.join(','), '--out', join(dir, 'merged.json')])).resolves.toBe(0);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('structure repair: fixed 0/144 residual failures'));
    spy.mockRestore();
  });

  it('merges through the CLI and can be called through main', async () => {
    const dir = fixtureDir();
    const files: string[] = [];
    for (const graph of GRAPHS) {
      const path = join(dir, `${graph}.json`);
      writeFileSync(path, JSON.stringify(reportOf(graph)));
      files.push(path);
    }
    const logs: string[] = [];
    const out = join(dir, 'merged.json');
    const code = await main(['--merge', files.join(','), '--out', out], {
      log: (line) => logs.push(line),
      env: process.env,
    });
    expect(code).toBe(0);
    expect(logs[0]).toContain('structure repair: fixed 0/144 residual failures; 2204/2348 = 93.87% EX (+25.21pp), p=1');
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { cases: unknown[] };
    expect(merged.cases).toHaveLength(SELECTED_TOTAL);
  });
});
