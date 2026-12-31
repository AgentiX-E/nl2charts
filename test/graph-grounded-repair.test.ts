import { describe, expect, it, vi } from 'vitest';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARM,
  BASELINE_PASSED,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_MAX_IDENTITY,
  DEFAULT_MAX_STRUCTURE,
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
  GroundedRepairError,
  bestLiteralReplacements,
  collectGroundedCandidates,
  groundedLiteralVariants,
  identityRuleClosure,
  identityRuleStep,
  inListUnionVariants,
  literalLayerVariants,
  main,
  mergeGroundedReports,
  orderLimitAggregateVariants,
  parseArgs,
  parseGroundedPrior,
  propertyNameVariants,
  resolvedLiteralContexts,
  runCli,
  runGroundedRepairGraph,
  selectGroundedTargets,
  sharedAnonymousUnifyVariants,
  splitPlainUnion,
  stageStatsOf,
  structureRuleStep,
  structureRuleVariants,
  temporalGuardVariants,
  unionProjectionNestVariants,
  unwindListProjectionVariants,
} from '../eval/graph/grounded-repair.js';
import type {
  GroundedGraphReport,
  GroundedPriorCase,
  GroundedPriorReport,
  GroundedRepairCase,
  GroundedStage,
} from '../eval/graph/grounded-repair.js';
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
    { label: 'Movie', properties: { runtime_minute: 'float', original_language: 'list[str]' } },
    { label: 'Genre', properties: {} },
    { label: 'Person', properties: { country_of_citizenship: 'list[str]' } },
    { label: 'Country', properties: {} },
    { label: 'Character', properties: { gender: 'str', country_of_citizenship: 'list[str]' } },
    { label: 'Politician', properties: {} },
    { label: 'PoliticalParty', properties: {} },
    { label: 'Position', properties: {} },
    { label: 'Player', properties: { country_of_citizenship: 'list[str]', date_of_birth: 'date' } },
    { label: 'Team', properties: {} },
    { label: 'Company', properties: {} },
    { label: 'Industry', properties: {} },
    { label: 'Mountain', properties: {} },
    { label: 'MountainRange', properties: {} },
    { label: 'River', properties: {} },
    { label: 'Lake', properties: {} },
    { label: 'DrainageBasin', properties: {} },
  ],
  relations: [
    { label: 'playsFor', subj_label: 'Player', obj_label: 'Team', properties: { start_year: 'int', end_year: 'int' } },
    { label: 'holdsPosition', subj_label: 'Politician', obj_label: 'Position', properties: { start_year: 'int', end_year: 'int' } },
    { label: 'playsForPlain', subj_label: 'Player', obj_label: 'Team', properties: { start_year: 'int' } },
    { label: 'hasCEO', subj_label: 'Company', obj_label: 'Person', properties: {} },
    { label: 'foundedBy', subj_label: 'Company', obj_label: 'Person', properties: {} },
    { label: 'operatesIn', subj_label: 'Company', obj_label: 'Industry', properties: {} },
    { label: 'hasMother', subj_label: 'Character', obj_label: 'Character', properties: {} },
    { label: 'hasStudent', subj_label: 'Character', obj_label: 'Character', properties: {} },
    { label: 'hasGenre', subj_label: 'Movie', obj_label: 'Genre', properties: {} },
    { label: 'directedBy', subj_label: 'Movie', obj_label: 'Person', properties: {} },
    { label: 'memberOf', subj_label: 'Politician', obj_label: 'PoliticalParty', properties: {} },
    { label: 'headedBy', subj_label: 'PoliticalParty', obj_label: 'Politician', properties: {} },
    { label: 'partOf', subj_label: 'MountainRange', obj_label: 'MountainRange', properties: {} },
    { label: 'partOf', subj_label: 'Mountain', obj_label: 'MountainRange', properties: {} },
    { label: 'partOf', subj_label: 'River', obj_label: 'DrainageBasin', properties: {} },
    { label: 'hasDiplomaticRelationWith', subj_label: 'Country', obj_label: 'Country', properties: {} },
  ],
};

const VALUES: Readonly<Record<string, readonly string[]>> = {
  'Movie|name': ['The Big Short', 'A Star Is Born', 'Dead Poets Society'],
  'Genre|name': ['animated film', 'adult animation', 'comedy', 'film based on a novel'],
  'Person|name': ['Joel Crawford', 'Owen D. Young', "O'Brien", 'a\\b'],
  'Country|name': ['Switzerland', 'Kingdom of Italy'],
  'Team|name': ['Orlando Magic', 'Atlanta Hawks'],
  'Position|name': ['power forward', 'Roman governor', 'president of departmental council', 'ambassador of the Soviet Union to Canada'],
  'Industry|name': ['audio electronics', 'consumer electronics', 'electronics industry', 'educational technology'],
  'Character|name': ['Subhuti', 'Mance Rayder'],
  'DrainageBasin|name': ['Lena basin', 'Orinoco basin'],
  'Politician|name': ['Geneviève Darrieussecq'],
  'PoliticalParty|name': ['Union of Democrats for the Republic'],
  'River|name': ['Nile', 'Prorvinskaya'],
  'Lake|name': ['Keret'],
  'Company|name': ['Garmin'],
  'MountainRange|name': ['Karakoram', 'Rimo Muztagh'],
};

function sourceOf(map: Readonly<Record<string, readonly string[]>> = VALUES): LiteralValueSource {
  return {
    async valuesOf(label: string, property: string): Promise<readonly string[]> {
      return map[`${label}|${property}`] ?? [];
    },
  };
}

const PROBE = /^MATCH \(n:`([^`]+)`\) WHERE n\.`([^`]+)` IS NOT NULL RETURN DISTINCT n\.`[^`]+` AS value$/;

function probeValues(statement: string): readonly string[] | undefined {
  const match = PROBE.exec(statement);
  if (match === null) return undefined;
  return VALUES[`${match[1]}|${match[2]}`] ?? [];
}

const ROWS_WRONG = { columns: ['x'], rows: [{ x: 'WRONG' }] };

function runnerOf(
  handler: (statement: string) => { columns: string[]; rows: Record<string, unknown>[] } = () => ROWS_WRONG,
): Runner {
  return async (statement: string) => {
    const values = probeValues(statement);
    if (values !== undefined) return { columns: ['value'], rows: values.map((value) => ({ value })) };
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
): GroundedPriorCase {
  return {
    qid,
    graph,
    query,
    repaired: query,
    bucket: 'literal-name-mismatch',
    features: ['literal-name-mismatch'],
    fixed,
  };
}

function priorOf(cases: readonly GroundedPriorCase[]): GroundedPriorReport {
  return { kind: 'cypher-structure-repair-merged', cases };
}

function corpusForGraph(graph: CypherBenchGraph, qids: readonly string[]): CypherBenchCorpus {
  return corpusOf(qids.map((qid) => caseOf(qid, graph, `MATCH (n) RETURN n ORDER BY n.name`, [])));
}

function targetsFor(graph: CypherBenchGraph): {
  prior: GroundedPriorReport;
  corpus: CypherBenchCorpus;
  qids: string[];
} {
  const count = TARGET_BY_GRAPH[graph];
  const qids = Array.from({ length: count }, (_, index) => `${graph}-${String(index)}`);
  return {
    prior: priorOf(qids.map((qid) => priorCase(qid, graph, `MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name`))),
    corpus: corpusForGraph(graph, qids),
    qids,
  };
}

function repairCase(
  qid: string,
  stage: GroundedStage,
  fixed: boolean,
  reason: GroundedRepairCase['reason'],
): GroundedRepairCase {
  return {
    qid,
    query: 'MATCH (n) RETURN n',
    repaired: 'MATCH (n) RETURN n',
    bucket: 'literal-name-mismatch',
    features: [],
    stage,
    fixed,
    reason,
  };
}

function graphReportOf(
  graph: CypherBenchGraph,
  fixedCount: number,
  unchangedCount = 0,
  stage: GroundedStage = 'literal',
): GroundedGraphReport {
  const selected = TARGET_BY_GRAPH[graph];
  const cases: GroundedRepairCase[] = [];
  for (let index = 0; index < selected; index += 1) {
    if (index < fixedCount) {
      cases.push(repairCase(`${graph}-${String(index)}`, stage, true, 'fixed'));
    } else if (index < fixedCount + unchangedCount) {
      cases.push(repairCase(`${graph}-${String(index)}`, 'structure', false, 'unchanged'));
    } else {
      cases.push(repairCase(`${graph}-${String(index)}`, 'direction', false, 'still-wrong'));
    }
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
    changed: cases.filter((item) => item.reason !== 'unchanged').length,
    fixed: fixedCount,
    costCny: 0,
    cases,
  };
}

function fullReports(): GroundedGraphReport[] {
  return GRAPHS.map((graph) => graphReportOf(graph, 1, 1));
}

describe('grounded repair constants', () => {
  it('freezes the residual failure set', () => {
    expect(Object.values(TARGET_BY_GRAPH).reduce((sum, value) => sum + value, 0)).toBe(SELECTED_TOTAL);
    expect(TOTAL - PRIOR_PASSED).toBe(SELECTED_TOTAL);
    expect(STAGES).toEqual(['structure', 'identity', 'literal', 'direction']);
    expect(DEFAULT_MAX_CANDIDATES).toBe(256);
    expect(DEFAULT_MAX_STRUCTURE).toBe(16);
    expect(DEFAULT_MAX_IDENTITY).toBe(8);
    expect(DEFAULT_OUT).toBe('eval/out/grounded-repair.json');
    expect(new GroundedRepairError('x').name).toBe('GroundedRepairError');
  });
});

describe('splitPlainUnion', () => {
  it('splits a top-level UNION and respects quotes, escapes and parentheses', () => {
    expect(splitPlainUnion('RETURN 1')).toBeUndefined();
    expect(splitPlainUnion('RETURN 1 UNION ALL RETURN 2')).toBeUndefined();
    const branches = splitPlainUnion(
      "MATCH (n) WHERE n.name = 'a UNION b' AND n.x = 'it\\'s UNION' RETURN n UNION MATCH (m) RETURN m UNION ",
    );
    expect(branches).toEqual([
      "MATCH (n) WHERE n.name = 'a UNION b' AND n.x = 'it\\'s UNION' RETURN n",
      'MATCH (m) RETURN m',
    ]);
    expect(splitPlainUnion('CALL { MATCH (n) RETURN n UNION MATCH (m) RETURN m } RETURN n')).toBeUndefined();
    expect(splitPlainUnion('RETURN 1 UNIONX RETURN 2')).toBeUndefined();
    expect(splitPlainUnion('UNION')).toEqual([]);
    expect(splitPlainUnion('A UNION')).toEqual(['A']);
  });
});

describe('bestLiteralReplacements', () => {
  it('returns nothing when disabled, verbatim present, or empty pool', () => {
    expect(bestLiteralReplacements('x', ['y'], 0)).toEqual([]);
    expect(bestLiteralReplacements('x', ['x', 'y'])).toEqual([]);
    expect(bestLiteralReplacements('x', [''])).toEqual([]);
    expect(bestLiteralReplacements('x', [])).toEqual([]);
  });

  it('ranks case-folded exact matches first and keeps the best max', () => {
    expect(bestLiteralReplacements('Centre', ['CENTRE', 'centre', 'center'], 1)).toEqual(['centre']);
    expect(bestLiteralReplacements('Centre', ['centre', 'CENTRE'], 2)).toEqual(['centre', 'CENTRE']);
    expect(bestLiteralReplacements('Centre', ['a centre', 'x centre y'], 2)).toEqual(['a centre', 'x centre y']);
    expect(bestLiteralReplacements('Centre', ['z', 'a'], 1)).toEqual([]);
    expect(bestLiteralReplacements('Centre', ['centre', 'a centre'], 1)).toEqual(['centre']);
  });

  it('ranks stop-word folded matches', () => {
    expect(bestLiteralReplacements('The Big Short', ['big short', 'other'], 1)).toEqual(['big short']);
  });

  it('prefers stemmed whole-word containment over character substrings', () => {
    expect(bestLiteralReplacements('Animation', VALUES['Genre|name'] as readonly string[], 3)[0]).toBe('animated film');
    const industry = bestLiteralReplacements('electronics', VALUES['Industry|name'] as readonly string[], 3);
    expect(industry).toEqual(['audio electronics', 'consumer electronics', 'electronics industry']);
    expect(bestLiteralReplacements('Lena', ['Palena Basin', 'Lena basin', 'Elena lake basin'], 1)).toEqual(['Lena basin']);
  });

  it('falls through to substring containment and then lexical similarity', () => {
    expect(bestLiteralReplacements('Nile River', ['Nile', 'River Nile'], 2)).toContain('Nile');
    expect(bestLiteralReplacements('abcdef', ['abcdeg'], 2)).toEqual(['abcdeg']);
    expect(bestLiteralReplacements('novel', ['film based on a novel', 'noir novel'], 3)).toContain('film based on a novel');
  });

  it('uses the duplicate-insensitive top list with max larger than matches', () => {
    const out = bestLiteralReplacements('ab', ['abc', 'abd', 'abe', 'abf'], 2);
    expect(out).toEqual(['abc', 'abd']);
  });
});

describe('resolvedLiteralContexts', () => {
  it('keeps labelled contexts and resolves unlabelled comparisons through bindings', () => {
    const contexts = resolvedLiteralContexts(
      "MATCH (p:Politician)-[:holdsPosition]->(pos:Position) WHERE toLower(pos.name) CONTAINS 'roman governor' RETURN p",
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.label).toBe('Position');
    expect(contexts[0]?.property).toBe('name');
  });

  it('leaves unresolvable and repeated-binding contexts alone', () => {
    const unknown = resolvedLiteralContexts("MATCH (p:Politician) WHERE toLower(x.name) CONTAINS 'a' RETURN p");
    expect(unknown[0]?.label).toBeUndefined();
    const noMatch = resolvedLiteralContexts("MATCH (p:Politician {name: 'x'}) RETURN p.name");
    expect(noMatch[0]?.label).toBe('Politician');
    const repeated = resolvedLiteralContexts(
      "MATCH (p:Person), (p:Person) WHERE p.name = 'x' RETURN p",
    );
    expect(repeated[0]?.label).toBe('Person');
    const labelled = resolvedLiteralContexts("MATCH (p:Politician) WHERE p.name = 'x' RETURN p");
    expect(labelled[0]?.label).toBe('Politician');
  });
});

describe('groundedLiteralVariants', () => {
  it('rewrites a single labelled literal and escapes quotes', async () => {
    const source = sourceOf({ 'Genre|name': ['animated film'], 'Person|name': ["O'Brien", 'a\\b'] });
    const query = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Animation'}) RETURN m.name";
    expect(await groundedLiteralVariants(query, source)).toEqual([
      "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'animated film'}) RETURN m.name",
    ]);
    const quoteQuery = "MATCH (p:Person {name: 'O BRIEN'}) RETURN p.name";
    expect(await groundedLiteralVariants(quoteQuery, source)).toEqual([
      "MATCH (p:Person {name: 'O\\'Brien'}) RETURN p.name",
    ]);
    const slashQuery = "MATCH (p:Person {name: 'a-b'}) RETURN p.name";
    expect(await groundedLiteralVariants(slashQuery, source)).toEqual([
      "MATCH (p:Person {name: 'a\\\\b'}) RETURN p.name",
    ]);
  });

  it('combines every literal, includes singles, and skips literals without replacements', async () => {
    const source = sourceOf({
      'Position|name': ['ambassador of the Soviet Union to Canada'],
      'PoliticalParty|name': ['Union of Democrats for the Republic', 'Communist Party'],
    });
    const query = "MATCH (p:Politician)-[:holdsPosition]->(pos:Position), (p)-[:memberOf]->(party:PoliticalParty {name: 'Communist Party'}) WHERE pos.name = 'Ambassador of the Soviet Union to Canada' AND party.name = 'Union of Democrats for the Republic' RETURN p";
    const variants = await groundedLiteralVariants(query, source);
    expect(variants).toHaveLength(1);
    expect(variants[0]).toContain("pos.name = 'ambassador of the Soviet Union to Canada'");
  });

  it('emits the all-first combination plus singles and second-choice combinations', async () => {
    const source = sourceOf({
      'Position|name': ['alpha position', 'alpha position two', 'alpha position three'],
      'PoliticalParty|name': ['beta party', 'beta party two'],
    });
    const query = "MATCH (a:Position {name: 'Alpha Position'}), (b:PoliticalParty {name: 'Beta Party'}) RETURN a, b";
    const variants = await groundedLiteralVariants(query, source);
    expect(variants[0]).toBe("MATCH (a:Position {name: 'alpha position'}), (b:PoliticalParty {name: 'beta party'}) RETURN a, b");
    expect(variants).toContain("MATCH (a:Position {name: 'alpha position two'}), (b:PoliticalParty {name: 'beta party'}) RETURN a, b");
    expect(variants).toContain("MATCH (a:Position {name: 'alpha position'}), (b:PoliticalParty {name: 'beta party two'}) RETURN a, b");
  });

  it('returns nothing when no labelled literal has a replacement and caches values', async () => {
    let calls = 0;
    const base = sourceOf({ 'Genre|name': ['animated film'] });
    const source: LiteralValueSource = {
      async valuesOf(label: string, property: string) {
        calls += 1;
        return base.valuesOf(label, property);
      },
    };
    const query = "MATCH (m) WHERE m.name = 'Animation' RETURN m";
    expect(await groundedLiteralVariants(query, source)).toEqual([]);
    expect(calls).toBe(0);
    const valid = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Animation'}) RETURN m";
    await groundedLiteralVariants(valid, source);
    await groundedLiteralVariants(valid, source);
    expect(calls).toBe(1);
  });
});

describe('propertyNameVariants', () => {
  it('renames a property key to name when the literal is stored as name', async () => {
    const source = sourceOf({ 'Position|name': ['Roman governor'], 'Position|code': [] });
    const query = "MATCH (p:Position {code: 'Roman governor'}) RETURN p";
    expect(await propertyNameVariants(query, source)).toEqual([
      "MATCH (p:Position {name: 'Roman governor'}) RETURN p",
    ]);
  });

  it('skips when the written property holds the value or the property is already name', async () => {
    const source = sourceOf({ 'Position|name': ['other'], 'Position|code': ['Roman governor'] });
    const query = "MATCH (p:Position {code: 'Roman governor'}) RETURN p";
    expect(await propertyNameVariants(query, source)).toEqual([]);
    const both = sourceOf({ 'Position|name': ['Roman governor'], 'Position|code': ['Roman governor'] });
    expect(await propertyNameVariants(query, both)).toEqual([
      "MATCH (p:Position {name: 'Roman governor'}) RETURN p",
    ]);
    const named = "MATCH (p:Position {name: 'X'}) RETURN p";
    expect(await propertyNameVariants(named, source)).toEqual([]);
    const unlabelled = "MATCH (p) WHERE p.name = 'X' RETURN p";
    expect(await propertyNameVariants(unlabelled, source)).toEqual([]);
    const outside = "MATCH (p:Position) WHERE p.code = 'X' RETURN p";
    expect(await propertyNameVariants(outside, source)).toEqual([]);
  });

  it('handles a node range without a property key before the token', async () => {
    const source = sourceOf({ 'Position|name': ['X'] });
    const query = "MATCH (p:Position {name: 'X'}) RETURN p";
    expect(await propertyNameVariants(query, source)).toEqual([]);
  });
});

describe('literalLayerVariants', () => {
  const schema = SCHEMA;

  it('collects grounded, property-name, composition and label variants without duplicates', async () => {
    const source = sourceOf({
      'Genre|name': ['animated film'],
      'Position|name': ['Roman governor'],
      'Company|name': ['Garmin (United Kingdom)'],
    });
    const query = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Animation'}) RETURN m.name";
    const variants = await literalLayerVariants(query, { values: source, schema });
    expect(variants).toContain("MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'animated film'}) RETURN m.name");
    const labelQuery = "MATCH (c:Company {name: 'Garmin'}) RETURN c.name";
    const labels = await literalLayerVariants(labelQuery, { values: source, schema });
    expect(labels.length).toBeGreaterThan(0);
  });

  it('returns nothing for a query with no literal changes', async () => {
    const source = sourceOf({});
    const query = 'MATCH (p:Person) RETURN p.name';
    expect(await literalLayerVariants(query, { values: source, schema })).toEqual([]);
  });

  it('deduplicates identical strings produced by several layers', async () => {
    const source = sourceOf({ 'Position|name': ['Roman governor'] });
    const query = "MATCH (p:Position {name: 'Roman Governor'}) RETURN p";
    const variants = await literalLayerVariants(query, { values: source, schema });
    expect(new Set(variants).size).toBe(variants.length);
  });
});

describe('orderLimitAggregateVariants', () => {
  it('rewrites ORDER BY DESC/ASC LIMIT 1 to max/min aggregation', () => {
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY p.date_of_birth DESC LIMIT 1',
    )).toEqual([
      'MATCH (p:Player) WITH p RETURN max(p.date_of_birth)',
    ]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN DISTINCT p.date_of_birth AS birth ORDER BY p.date_of_birth LIMIT 1',
    )).toEqual([
      'MATCH (p:Player) WITH DISTINCT p RETURN min(p.date_of_birth) AS birth',
    ]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY p.date_of_birth ASC LIMIT 1',
    )).toEqual([
      'MATCH (p:Player) WITH p RETURN min(p.date_of_birth)',
    ]);
  });

  it('rejects queries that do not match the shape', () => {
    expect(orderLimitAggregateVariants('MATCH (p:Player) RETURN p.name')).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth RETURN p.name ORDER BY p.date_of_birth LIMIT 1',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY p.date_of_birth ORDER BY p.name LIMIT 1',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY p.date_of_birth LIMIT 1 LIMIT 1',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY p.date_of_birth DESC LIMIT 2',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.name, p.date_of_birth ORDER BY p.date_of_birth DESC LIMIT 1',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p ORDER BY p.date_of_birth DESC LIMIT 1',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY count(p) DESC LIMIT 1',
    )).toEqual([]);
    expect(orderLimitAggregateVariants(
      'MATCH (p:Player) RETURN p.date_of_birth ORDER BY p.name DESC LIMIT 1',
    )).toEqual([]);
  });
});

describe('temporalGuardVariants', () => {
  it('rewrites an explicit relationship guard to start_year IS NOT NULL', () => {
    const query = "MATCH (p:Player)-[r:playsFor]->(t:Team {name: 'Orlando Magic'}) WHERE r.end_year IS NULL RETURN DISTINCT p.name";
    expect(temporalGuardVariants(query, SCHEMA)).toEqual([
      "MATCH (p:Player)-[r:playsFor]->(t:Team {name: 'Orlando Magic'}) WHERE r.start_year IS NOT NULL AND r.end_year IS NULL RETURN DISTINCT p.name",
    ]);
    const already = "MATCH (p:Player)-[r:playsFor]->(t:Team) WHERE r.start_year IS NOT NULL AND r.end_year IS NULL RETURN p.name";
    expect(temporalGuardVariants(already, SCHEMA)).toEqual([]);
    const nonTemporal = "MATCH (p:Player)-[r:playsForPlain]->(t:Team) WHERE r.end_year IS NULL RETURN p.name";
    expect(temporalGuardVariants(nonTemporal, SCHEMA)).toEqual([]);
    const noWhere = 'MATCH (p:Player)-[r:playsFor]->(t:Team) RETURN p.name';
    expect(temporalGuardVariants(noWhere, SCHEMA)).toEqual([]);
    const twoWheres = "MATCH (p:Player)-[r:playsFor]->(t:Team) WHERE r.end_year IS NULL WHERE 1 = 1 RETURN p.name";
    expect(temporalGuardVariants(twoWheres, SCHEMA)).toEqual([]);
  });

  it('moves a node current-record predicate onto the attached temporal relationship', () => {
    const query = 'MATCH (p:Politician {name: "Geneviève Darrieussecq"})-[:holdsPosition]->(pos:Position) WHERE pos.end_year IS NULL OR pos.end_year >= date().year RETURN DISTINCT pos.name';
    expect(temporalGuardVariants(query, SCHEMA)).toEqual([
      'MATCH (p:Politician {name: "Geneviève Darrieussecq"})-[r:holdsPosition]->(pos:Position) WHERE r.start_year IS NOT NULL AND r.end_year IS NULL RETURN DISTINCT pos.name',
    ]);
    const bound = "MATCH (p:Player)-[r:playsFor]->(t:Team) WHERE t.end_year IS NULL OR t.end_year >= date().year RETURN p";
    expect(temporalGuardVariants(bound, SCHEMA)).toEqual([
      "MATCH (p:Player)-[r:playsFor]->(t:Team) WHERE r.start_year IS NOT NULL AND r.end_year IS NULL RETURN p",
    ]);
    const freshCollision = "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.end_year IS NULL OR t.end_year >= date().year RETURN r, r1";
    expect(temporalGuardVariants(freshCollision, SCHEMA)[0]).toContain('-[r2:playsFor]->');
    const noEdge = 'MATCH (p:Player) WHERE p.end_year IS NULL OR p.end_year >= date().year RETURN p';
    expect(temporalGuardVariants(noEdge, SCHEMA)).toEqual([]);
    const plainEdge = "MATCH (p:Player)-[:playsForPlain]->(t:Team) WHERE t.end_year IS NULL OR t.end_year >= date().year RETURN p";
    expect(temporalGuardVariants(plainEdge, SCHEMA)).toEqual([]);
  });

  it('binds the relationship of an active-record NOT EXISTS predicate', () => {
    const query = "MATCH (p:Player {name: 'Elfrid Payton'})-[:playsFor]->(t:Team) WHERE (p)-[:playsFor]->(t) AND NOT EXISTS { MATCH (p)-[r:playsFor]->(t) WHERE r.end_year IS NOT NULL } RETURN DISTINCT t.name";
    expect(temporalGuardVariants(query, SCHEMA)).toEqual([
      "MATCH (p:Player {name: 'Elfrid Payton'})-[r:playsFor]->(t:Team) WHERE r.start_year IS NOT NULL AND r.end_year IS NULL RETURN DISTINCT t.name",
    ]);
    const secondMatch = "MATCH (x:X) MATCH (p:Player)-[:playsFor]->(t:Team) MATCH (z:Z) WHERE (p)-[:playsFor]->(t) AND NOT EXISTS { MATCH (p)-[r:playsFor]->(t) WHERE r.end_year IS NOT NULL } RETURN t";
    expect(temporalGuardVariants(secondMatch, SCHEMA)[0]).toContain('-[r:playsFor]->');
    const missingMatch = "WHERE (p)-[:playsFor]->(t) AND NOT EXISTS { MATCH (p)-[r:playsFor]->(t) WHERE r.end_year IS NOT NULL }";
    expect(temporalGuardVariants(missingMatch, SCHEMA)).toEqual([]);
    const nonTemporal = "MATCH (p:Player)-[:playsForPlain]->(t:Team) WHERE (p)-[:playsForPlain]->(t) AND NOT EXISTS { MATCH (p)-[r:playsForPlain]->(t) WHERE r.end_year IS NOT NULL } RETURN t";
    expect(temporalGuardVariants(nonTemporal, SCHEMA)).toEqual([]);
  });
});

describe('sharedAnonymousUnifyVariants', () => {
  it('unifies anonymous nodes that share a named neighbor', () => {
    const query = 'MATCH (p:Person)<-[:hasCEO]-(:Company), (p)<-[:foundedBy]-(:Company) RETURN DISTINCT p.name';
    expect(sharedAnonymousUnifyVariants(query)).toEqual([
      'MATCH (p:Person)<-[:hasCEO]-(unified:Company), (p)<-[:foundedBy]-(unified:Company) RETURN DISTINCT p.name',
    ]);
    const leftUnified = 'MATCH (:Company)-[:hasCEO]->(p:Person), (:Company)-[:foundedBy]->(p:Person) RETURN p';
    expect(sharedAnonymousUnifyVariants(leftUnified)).toEqual([
      'MATCH (unified:Company)-[:hasCEO]->(p:Person), (unified:Company)-[:foundedBy]->(p:Person) RETURN p',
    ]);
    const taken = 'MATCH (unified:Person), (p:Person)<-[:hasCEO]-(:Company), (p)<-[:foundedBy]-(:Company) RETURN p.name';
    expect(sharedAnonymousUnifyVariants(taken)[0]).toContain('unified1:Company');
  });

  it('ignores nodes without a shared named neighbor', () => {
    expect(sharedAnonymousUnifyVariants('MATCH (p:Person)<-[:hasCEO]-(:Company), (q:Person)<-[:foundedBy]-(:Company) RETURN p, q')).toEqual([]);
    expect(sharedAnonymousUnifyVariants('MATCH (p:Person)<-[:hasCEO]-(:Company) RETURN p')).toEqual([]);
    expect(sharedAnonymousUnifyVariants('MATCH (p:Person)-[:hasCEO]-(x:Company)-[:foundedBy]-(:Company), (p)-[:hasCEO]-(:Company) RETURN p')).toEqual([]);
    expect(sharedAnonymousUnifyVariants('MATCH (p:Person)<-[:hasCEO]-(:Company)-[:foundedBy]->(:Company) RETURN p')).toEqual([]);
  });
});

describe('unwindListProjectionVariants', () => {
  it('unwinds list-valued projections', () => {
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN DISTINCT p.country_of_citizenship', SCHEMA)).toEqual([
      'MATCH (p:Person) WITH DISTINCT p UNWIND p.country_of_citizenship AS prop RETURN DISTINCT prop',
    ]);
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p.country_of_citizenship', SCHEMA)).toEqual([
      'MATCH (p:Person) WITH p UNWIND p.country_of_citizenship AS prop RETURN DISTINCT prop',
    ]);
  });

  it('rejects queries that do not project one list property of a labelled node', () => {
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p.name', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p.country_of_citizenship, p.name', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p) RETURN p.country_of_citizenship', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p:Unknown) RETURN p.country_of_citizenship', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p.missing', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p.gender', SCHEMA)).toEqual([]);
    expect(unwindListProjectionVariants('MATCH (p:Person) RETURN p.name RETURN p.name', SCHEMA)).toEqual([]);
  });
});

describe('unionProjectionNestVariants', () => {
  it('nests a two-branch union of the same node projection', () => {
    const query = "MATCH (c:Company)-[:foundedBy]->(p:Person {name: 'Owen D. Young'}) RETURN DISTINCT c.name UNION MATCH (c:Company)-[:operatesIn]->(i:Industry {name: 'electronics'}) RETURN DISTINCT c.name";
    expect(unionProjectionNestVariants(query)).toEqual([
      "CALL { MATCH (c:Company)-[:foundedBy]->(p:Person {name: 'Owen D. Young'}) RETURN c UNION MATCH (c:Company)-[:operatesIn]->(i:Industry {name: 'electronics'}) RETURN c } WITH DISTINCT c RETURN c.name",
    ]);
  });

  it('rejects unions with a different arity, projection, or shape', () => {
    expect(unionProjectionNestVariants('MATCH (n) RETURN n')).toEqual([]);
    expect(unionProjectionNestVariants('MATCH (n) RETURN n UNION MATCH (m) RETURN m UNION MATCH (k) RETURN k')).toEqual([]);
    const badBranch = (branch: string): readonly string[] => unionProjectionNestVariants(`${branch} RETURN n.name UNION MATCH (m) RETURN m.name`);
    expect(badBranch('MATCH (n) RETURN n.name RETURN n.name')).toEqual([]);
    expect(badBranch('MATCH (n) RETURN n')).toEqual([]);
    expect(badBranch('MATCH (n) RETURN n.name, n.age')).toEqual([]);
    expect(unionProjectionNestVariants('MATCH (n) RETURN n.name UNION MATCH (m) RETURN m.other')).toEqual([]);
    expect(unionProjectionNestVariants('MATCH (n) RETURN DISTINCT n UNION MATCH (m) RETURN m')).toEqual([]);
  });
});

describe('inListUnionVariants', () => {
  it('expands an IN list over a single match into pinned UNION branches', () => {
    const query = "MATCH (m:Mountain)-[:partOf]->(r:MountainRange) WHERE m.name IN ['Rimo Muztagh', 'South Ghujerab Mountains'] RETURN DISTINCT r.name";
    expect(inListUnionVariants(query)).toEqual([
      "CALL { MATCH (m:Mountain {name: 'Rimo Muztagh'})-[:partOf]->(r:MountainRange) RETURN r UNION MATCH (m:Mountain {name: 'South Ghujerab Mountains'})-[:partOf]->(r:MountainRange) RETURN r } WITH DISTINCT r RETURN r.name",
    ]);
    const withProps = "MATCH (m:Mountain {other: 1})-[:partOf]->(r) WHERE m.name IN ['A', 'B'] RETURN r";
    expect(inListUnionVariants(withProps)[0]).toContain("{name: 'A', other: 1}");
    const withEmpty = "MATCH (m:Mountain {})-[:partOf]->(r) WHERE m.name IN ['A', 'B'] RETURN r";
    expect(inListUnionVariants(withEmpty)[0]).toContain("(m:Mountain {name: 'A'})");
  });

  it('rejects queries that do not match the shape', () => {
    expect(inListUnionVariants('MATCH (m) RETURN m WHERE m.name IN [\'A\', \'B\'] RETURN m')).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A', 'B'] AND m.x = 1 RETURN m")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.x = 'A' RETURN m")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A'] RETURN m")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A', 2] RETURN m")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A', 'B'] RETURN m.name, m.other")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A', 'B'] RETURN count(m)")).toEqual([]);
    expect(inListUnionVariants("MATCH (x) WHERE m.name IN ['A', 'B'] RETURN x")).toEqual([]);
  });
});

describe('structure and identity rule closures', () => {
  it('collects one-step structural rules and deduplicates', () => {
    const query = "MATCH (m:Movie)-[:releasedIn]-(c:Country) RETURN m.name ORDER BY m.name LIMIT 1";
    const step = structureRuleStep(query, SCHEMA);
    expect(step.length).toBeGreaterThan(0);
    expect(new Set(step).size).toBe(step.length);
    expect(structureRuleStep('MATCH (m:Movie) RETURN m.name', SCHEMA)).toEqual([]);
  });

  it('closes structural rules under two steps and fills from the schema closure', () => {
    expect(structureRuleVariants('MATCH (m:Movie) RETURN m.name', SCHEMA, 0)).toEqual([]);
    const limited = structureRuleVariants(
      "MATCH (p:Politician)-[:holdsPosition]->(pos:Position) WHERE pos.end_year IS NULL OR pos.end_year >= date().year RETURN pos.name",
      SCHEMA,
      1,
    );
    expect(limited).toHaveLength(1);
    const query = "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.end_year IS NULL OR t.end_year >= date().year RETURN t.name";
    const variants = structureRuleVariants(query, SCHEMA);
    expect(variants.length).toBeGreaterThan(0);
    expect(new Set(variants).size).toBe(variants.length);
    const filled = structureRuleVariants(query, SCHEMA, 100);
    expect(filled.length).toBeGreaterThanOrEqual(variants.length);
    expect(structureRuleVariants(query, SCHEMA, 4)).toHaveLength(4);
  });

  it('collects identity rules and closes them under two steps', () => {
    const query = 'MATCH (p:Person)-[:hasCEO]-(:Company), (p)-[:foundedBy]-(:Company) RETURN DISTINCT p.country_of_citizenship';
    const step = identityRuleStep(query, SCHEMA);
    expect(step.length).toBeGreaterThan(0);
    expect(new Set(step).size).toBe(step.length);
    expect(identityRuleStep('MATCH (p:Person) RETURN p.name', SCHEMA)).toEqual([]);
    expect(identityRuleClosure(query, SCHEMA, 0)).toEqual([]);
    const closure = identityRuleClosure(query, SCHEMA);
    expect(closure.some((item) => item.includes('unified:Company') && item.includes('UNWIND'))).toBe(true);
    const limited = identityRuleClosure(query, SCHEMA, 1);
    expect(limited).toHaveLength(1);
  });
});

describe('collectGroundedCandidates', () => {
  const sources = { values: sourceOf(), schema: SCHEMA };

  it('returns nothing for a non-positive cap', async () => {
    expect(await collectGroundedCandidates('MATCH (p:Person) RETURN p.name', sources, 0)).toEqual([]);
  });

  it('emits structure, literal, identity and direction candidates in order', async () => {
    const query = "MATCH (m:Movie)-[:hasGenre]->(g:Genre {name: 'Animation'}) WHERE m.name = 'Animation' RETURN m.name";
    const candidates = await collectGroundedCandidates(query, sources);
    expect(candidates.some((item) => item.stage === 'structure')).toBe(true);
    expect(candidates.some((item) => item.stage === 'literal')).toBe(true);
    expect(candidates.some((item) => item.stage === 'direction')).toBe(true);
    expect(new Set(candidates.map((item) => item.query)).size).toBe(candidates.length);
    expect(candidates.every((item) => item.query !== query)).toBe(true);
    const identityQuery = "MATCH (p:Person)<-[:hasCEO]-(:Company {name: 'Garmin UK'}), (p)<-[:foundedBy]-(:Company) RETURN DISTINCT p.name";
    const identityCandidates = await collectGroundedCandidates(identityQuery, sources);
    expect(identityCandidates.some((item) => item.stage === 'identity')).toBe(true);
    expect(identityCandidates.some((item) => item.stage === 'literal')).toBe(true);
    const unlabelledIdentity = "MATCH (p:Person)-[:hasCEO]-(:Company), (p)-[:foundedBy]-(:Company) RETURN DISTINCT p.name";
    const combined = await collectGroundedCandidates(unlabelledIdentity, sources);
    expect(combined.some((item) => item.stage === 'identity')).toBe(true);
  });

  it('fills literal, identity, direction and remainder phases and respects small caps', async () => {
    const query = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Animation'}), (m)-[:directedBy]->(:Person {name: 'Joel Crawford'}) RETURN DISTINCT m.name";
    const full = await collectGroundedCandidates(query, sources, 256);
    expect(full.length).toBeGreaterThan(8);
    for (const cap of [1, 2, 3, 4, 5, 6, 7, 8, 12]) {
      const limited = await collectGroundedCandidates(query, sources, cap);
      expect(limited.length).toBeLessThanOrEqual(cap);
    }
  });
});

describe('parseGroundedPrior', () => {
  it('parses a structure-repair merged report', () => {
    const parsed = parseGroundedPrior(JSON.stringify({
      kind: 'cypher-structure-repair-merged',
      cases: [priorCase('q1', 'movie', 'MATCH (n) RETURN n', true), priorCase('q2', 'movie', 'MATCH (m) RETURN m')],
    }));
    expect(parsed.kind).toBe('cypher-structure-repair-merged');
    expect(parsed.cases).toHaveLength(2);
    expect(parsed.cases[0]?.fixed).toBe(true);
    expect(parsed.cases[1]?.fixed).toBe(false);
  });

  it('rejects malformed reports', () => {
    expect(() => parseGroundedPrior('not json')).toThrow(GroundedRepairError);
    expect(() => parseGroundedPrior('null')).toThrow(/not an object/);
    expect(() => parseGroundedPrior('[]')).toThrow(/not an object/);
    expect(() => parseGroundedPrior(JSON.stringify({ kind: 'other', cases: [] }))).toThrow(/expected cypher-structure-repair-merged/);
    expect(() => parseGroundedPrior(JSON.stringify({ kind: 'cypher-structure-repair-merged', cases: {} }))).toThrow(/no cases array/);
    expect(() => parseGroundedPrior(JSON.stringify({
      kind: 'cypher-structure-repair-merged',
      cases: [{ graph: 'movie', query: 'q', repaired: 'q' }],
    }))).toThrow(/no qid/);
    expect(() => parseGroundedPrior(JSON.stringify({
      kind: 'cypher-structure-repair-merged',
      cases: [{ qid: 'q1', graph: 'movie' }],
    }))).toThrow(/lacks graph, query or repaired/);
  });
});

describe('selectGroundedTargets', () => {
  it('selects residual failures of one graph sorted by qid', () => {
    const { prior, corpus, qids } = targetsFor('nba');
    const targets = selectGroundedTargets(prior, corpus, 'nba');
    expect(targets.map((item) => item.qid)).toEqual([...qids].sort());
    expect(targets.every((item) => item.query !== '')).toBe(true);
    const withFixed = priorOf([
      ...prior.cases,
      priorCase('nba-fixed', 'nba', 'MATCH (n) RETURN n', true),
      priorCase('movie-other', 'movie', 'MATCH (n) RETURN n'),
    ]);
    expect(selectGroundedTargets(withFixed, corpus, 'nba')).toHaveLength(TARGET_BY_GRAPH.nba);
  });

  it('rejects duplicate, missing, empty or miscounted targets', () => {
    const { prior, corpus } = targetsFor('nba');
    expect(() => selectGroundedTargets(
      priorOf([...prior.cases, prior.cases[0] as (typeof prior.cases)[number]]),
      corpus,
      'nba',
    )).toThrow(/duplicate prior case/);
    const missingCorpus = corpusOf([caseOf('only-one', 'nba', 'MATCH (n) RETURN n')]);
    expect(() => selectGroundedTargets(prior, missingCorpus, 'nba')).toThrow(/is not in the corpus/);
    const emptyQuery = priorOf(prior.cases.map((item, index) => (
      index === 0 ? { ...item, query: '' } : item
    )));
    expect(() => selectGroundedTargets(emptyQuery, corpus, 'nba')).toThrow(/has no query/);
    const short = priorOf(prior.cases.slice(0, 3));
    expect(() => selectGroundedTargets(short, corpus, 'nba')).toThrow(/frozen count is 15/);
  });
});

describe('runGroundedRepairGraph', () => {
  it('fixes, keeps wrong, records engine errors and leaves unchanged cases alone', async () => {
    const qids = Array.from({ length: TARGET_BY_GRAPH.nba }, (_, index) => `q-${String(index)}`);
    const queryFor = (qid: string): string => (
      qid === 'q-10'
        ? 'RETURN 1'
        : `MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = '${qid}' RETURN p.name`
    );
    const prior = priorOf(qids.map((qid) => priorCase(qid, 'nba', queryFor(qid))));
    const corpus = corpusOf(qids.map((qid) => caseOf(
      qid,
      'nba',
      qid === 'q-0' ? 'MATCH (n) RETURN n ORDER BY n.name' : 'MATCH (n) RETURN n',
      [['Alice']],
    )));
    const run = runnerOf((statement) => {
      if (statement.includes("'q-0'")) return { columns: ['x'], rows: [{ x: 'Alice' }] };
      if (statement.includes("'q-1'")) throw new Error('boom');
      if (statement.includes("'q-2'")) throw 'raw failure';
      return ROWS_WRONG;
    });
    const lines: string[] = [];
    const report = await runGroundedRepairGraph({
      graph: 'nba',
      prior,
      corpus,
      schema: SCHEMA,
      run,
      log: (line) => lines.push(line),
    });
    expect(report.kind).toBe(KIND);
    expect(report.selected).toBe(15);
    expect(report.fixed).toBe(1);
    expect(report.changed).toBe(14);
    expect(report.costCny).toBe(0);
    expect(report.cases.find((item) => item.qid === 'q-0')?.reason).toBe('fixed');
    expect(report.cases.find((item) => item.qid === 'q-0')?.stage).toBeDefined();
    expect(report.cases.find((item) => item.qid === 'q-1')?.reason).toBe('engine-error');
    expect(report.cases.find((item) => item.qid === 'q-1')?.error).toBe('boom');
    expect(report.cases.find((item) => item.qid === 'q-2')?.error).toBe('raw failure');
    expect(report.cases.find((item) => item.qid === 'q-3')?.reason).toBe('still-wrong');
    expect(report.cases.find((item) => item.qid === 'q-10')?.reason).toBe('unchanged');
    expect(report.cases.find((item) => item.qid === 'q-10')?.error).toBeUndefined();
    expect(lines).toEqual(['nba: 1/15 residual failures fixed (14 rewritten)']);
  });

  it('uses a no-op logger by default and honours maxCandidates', async () => {
    const { prior, corpus } = targetsFor('nba');
    const report = await runGroundedRepairGraph({
      graph: 'nba',
      prior,
      corpus,
      schema: SCHEMA,
      run: runnerOf(),
      maxCandidates: 0,
    });
    expect(report.fixed).toBe(0);
    expect(report.changed).toBe(0);
  });
});

describe('stageStatsOf', () => {
  it('counts fired and fixed stages while skipping unchanged cases', () => {
    const stats = stageStatsOf([
      repairCase('a', 'structure', true, 'fixed'),
      repairCase('b', 'structure', false, 'still-wrong'),
      repairCase('c', 'literal', true, 'fixed'),
      repairCase('d', 'direction', false, 'engine-error'),
      repairCase('e', 'identity', false, 'unchanged'),
    ]);
    expect(stats).toEqual({
      structure: { fired: 2, fixed: 1 },
      identity: { fired: 0, fixed: 0 },
      literal: { fired: 1, fixed: 1 },
      direction: { fired: 1, fixed: 0 },
    });
  });
});

describe('mergeGroundedReports', () => {
  it('pools the seven graph reports into the official reading', () => {
    const merged = mergeGroundedReports(fullReports());
    const fixed = GRAPHS.length;
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.arm).toBe(ARM);
    expect(merged.mechanism).toBe(MECHANISM_ID);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(merged.changed).toBe(SELECTED_TOTAL - GRAPHS.length);
    expect(merged.fixed).toBe(fixed);
    expect(merged.passAfter).toBe(PRIOR_PASSED + fixed);
    expect(merged.accuracyPercent).toBe(Math.round(((PRIOR_PASSED + fixed) / TOTAL) * 100 * 10000) / 10000);
    expect(merged.deltaPp).toBe(Math.round((((PRIOR_PASSED + fixed) - BASELINE_PASSED) / TOTAL) * 100 * 10000) / 10000);
    expect(merged.p).toBe(mcnemarExact(fixed, 0));
    expect(merged.costCny).toBe(0);
    expect(merged.graphs).toEqual([...GRAPHS]);
    expect(merged.stageStats.literal).toEqual({ fired: fixed, fixed });
    expect(merged.stageStats.direction).toEqual({
      fired: SELECTED_TOTAL - GRAPHS.length - fixed,
      fixed: 0,
    });
  });

  it('rejects invalid report sets', () => {
    expect(() => mergeGroundedReports([])).toThrow(/at least one graph report/);
    const reports = fullReports();
    expect(() => mergeGroundedReports([{ ...reports[0] as GroundedGraphReport, kind: 'other' as typeof KIND }])).toThrow(/report kind/);
    expect(() => mergeGroundedReports([{ ...reports[0] as GroundedGraphReport, schemaVersion: 2 }])).toThrow(/report schema/);
    expect(() => mergeGroundedReports([{ ...reports[0] as GroundedGraphReport, mechanism: 'other' }])).toThrow(/names/);
    expect(() => mergeGroundedReports([{ ...reports[0] as GroundedGraphReport, arm: 'other' }])).toThrow(/names/);
    expect(() => mergeGroundedReports([reports[0] as GroundedGraphReport, reports[0] as GroundedGraphReport])).toThrow(/duplicate report/);
    expect(() => mergeGroundedReports(reports.slice(0, 6))).toThrow(/missing graph report/);
    expect(() => mergeGroundedReports([
      { ...reports[0] as GroundedGraphReport, selected: 1 },
      ...reports.slice(1),
    ])).toThrow(/frozen count/);
    expect(() => mergeGroundedReports([
      { ...reports[0] as GroundedGraphReport, cases: [] },
      ...reports.slice(1),
    ])).toThrow(/cases for/);
    expect(() => mergeGroundedReports([
      { ...reports[0] as GroundedGraphReport, fixed: 99 },
      ...reports.slice(1),
    ])).toThrow(/disagree with the cases/);
    expect(() => mergeGroundedReports([
      { ...reports[0] as GroundedGraphReport, changed: 99 },
      ...reports.slice(1),
    ])).toThrow(/disagree with the cases/);
  });
});

describe('parseArgs', () => {
  it('parses graph and merge invocations', () => {
    expect(parseArgs(['--graph', 'nba', '--prior', 'p', '--schema', 's', '--corpus', 'c'])).toEqual({
      kind: 'graph',
      graph: 'nba',
      prior: 'p',
      schema: 's',
      corpus: 'c',
      out: DEFAULT_OUT,
    });
    expect(parseArgs(['--graph', 'nba', '--prior', 'p', '--schema', 's', '--corpus', 'c', '--out', 'o'])).toEqual({
      kind: 'graph',
      graph: 'nba',
      prior: 'p',
      schema: 's',
      corpus: 'c',
      out: 'o',
    });
    expect(parseArgs(['--merge', 'a.json,,b.json', '--out', 'o.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json', 'b.json'],
      out: 'o.json',
    });
    expect(parseArgs(['--out', 'o.json', '--merge', 'a.json'])).toEqual({
      kind: 'merge',
      inputs: ['a.json'],
      out: 'o.json',
    });
  });

  it('rejects malformed invocations', () => {
    expect(() => parseArgs(['--unknown', 'x'])).toThrow(/unrecognized argument/);
    expect(() => parseArgs(['--graph'])).toThrow(/--graph needs a value/);
    expect(() => parseArgs(['--graph', '--prior', 'p'])).toThrow(/--graph needs a value/);
    expect(() => parseArgs(['--merge', ',,'])).toThrow(/--merge needs at least one path/);
    expect(() => parseArgs([])).toThrow(/--graph is required/);
    expect(() => parseArgs(['--graph', 'bad', '--prior', 'p', '--schema', 's', '--corpus', 'c'])).toThrow(/--graph must be one of/);
    expect(() => parseArgs(['--graph', 'nba', '--prior', 'p'])).toThrow(/--prior, --schema and --corpus are required/);
    expect(() => parseArgs(['--out'])).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--graph', 'nba', '--prior', 'p'])).toThrow(/--prior, --schema and --corpus are required/);
    expect(() => parseArgs(['--graph', 'nba', '--schema', 's'])).toThrow(/--prior, --schema and --corpus are required/);
    expect(() => parseArgs(['--graph', 'nba', '--corpus', 'c'])).toThrow(/--prior, --schema and --corpus are required/);
    expect(() => parseArgs(['--graph', 'nba', '--prior'])).toThrow(/--prior needs a value/);
    expect(() => parseArgs(['--merge'])).toThrow(/--merge needs a value/);
  });
});

function writeJson(path: string, value: unknown): string {
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function cliFixtures(): {
  dir: string;
  prior: string;
  corpus: string;
  schema: string;
  qids: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'grounded-repair-'));
  const qids = Array.from({ length: TARGET_BY_GRAPH.nba }, (_, index) => `q-${String(index)}`);
  const prior = writeJson(join(dir, 'prior.json'), {
    kind: 'cypher-structure-repair-merged',
    cases: qids.map((qid) => priorCase(qid, 'nba', `MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = '${qid}' RETURN p.name`)),
  });
  const corpus = writeJson(join(dir, 'corpus.json'), qids.map((qid) => ({
    qid,
    graph: 'nba',
    gold_cypher: 'MATCH (n) RETURN n',
    nl_question: 'q',
    answer_json: JSON.stringify([['Alice']]),
  })));
  const schema = writeJson(join(dir, 'schema.json'), {
    name: 'fixture',
    entities: SCHEMA.entities.map((entity) => ({ label: entity.label, properties: entity.properties })),
    relations: SCHEMA.relations.map((relation) => ({
      label: relation.label,
      subj_label: relation.subj_label,
      obj_label: relation.obj_label,
      properties: relation.properties,
    })),
  });
  return { dir, prior, corpus, schema, qids };
}

describe('runCli and main', () => {
  it('runs the graph path with an injected runner', async () => {
    const { dir, prior, corpus, schema } = cliFixtures();
    const out = join(dir, 'nested', 'report.json');
    const lines: string[] = [];
    const run = runnerOf(() => ({ columns: ['x'], rows: [{ x: 'Alice' }] }));
    const code = await runCli(
      ['--graph', 'nba', '--prior', prior, '--schema', schema, '--corpus', corpus, '--out', out],
      { run, log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(out, 'utf8')) as GroundedGraphReport;
    expect(report.kind).toBe(KIND);
    expect(report.selected).toBe(TARGET_BY_GRAPH.nba);
    expect(report.fixed).toBeGreaterThan(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^nba: \d+\/15 residual failures fixed/);
  });

  it('opens and closes a store when no runner is injected', async () => {
    const { dir, prior, corpus, schema } = cliFixtures();
    const out = join(dir, 'report.json');
    let closed = false;
    const run = runnerOf(() => ({ columns: ['x'], rows: [{ x: 'Alice' }] }));
    const code = await runCli(
      ['--graph', 'nba', '--prior', prior, '--schema', schema, '--corpus', corpus, '--out', out],
      {
        log: () => undefined,
        openStore: async () => ({
          run,
          close: async () => {
            closed = true;
          },
        }),
      },
    );
    expect(code).toBe(0);
    expect(closed).toBe(true);
  });

  it('rejects a missing store', async () => {
    const { prior, corpus, schema } = cliFixtures();
    await expect(runCli(
      ['--graph', 'nba', '--prior', prior, '--schema', schema, '--corpus', corpus],
      { openStore: async () => undefined },
    )).rejects.toThrow(/no store/);
  });

  it('merges shard reports and logs the official reading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grounded-merge-'));
    const paths = GRAPHS.map((graph) => writeJson(join(dir, `${graph}.json`), graphReportOf(graph, 1, 1)));
    const out = join(dir, 'out', 'merged.json');
    const lines: string[] = [];
    const code = await runCli(['--merge', paths.join(','), '--out', out], { log: (line) => lines.push(line) });
    expect(code).toBe(0);
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { kind: string; fixed: number; selected: number };
    expect(merged.kind).toBe(MERGED_KIND);
    expect(merged.fixed).toBe(GRAPHS.length);
    expect(merged.selected).toBe(SELECTED_TOTAL);
    expect(lines[0]).toMatch(/^grounded repair: fixed 7\/106 residual failures; 2249\/2348 = 95\.78% EX/);
    expect(lines[0]).toContain('p=');
  });

  it('uses the default logger and exposes main', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grounded-main-'));
    const paths = GRAPHS.map((graph) => writeJson(join(dir, `${graph}.json`), graphReportOf(graph, 0, 1)));
    const out = join(dir, 'merged.json');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await main(['--merge', paths.join(','), '--out', out]);
      expect(code).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('round 501 additional rule coverage', () => {
  it('covers duplicate stems, lexical overflow and unlabelled literals', () => {
    expect(bestLiteralReplacements('electronics', ['electronics electronics industry'], 2))
      .toContain('electronics electronics industry');
    expect(bestLiteralReplacements('zzzz', ['zzzy', 'zzzx', 'zzzw', 'zzzv'], 2)).toHaveLength(2);
    const contexts = resolvedLiteralContexts("MATCH (m:Movie) RETURN 'hello'");
    expect(contexts[0]?.label).toBeUndefined();
    expect(contexts[0]?.property).toBe('name');
  });

  it('handles multi-plan second choices with a single-replacement plan', async () => {
    const source = sourceOf({
      'Genre|name': ['animated film'],
      'Position|name': ['alpha position', 'alpha position two'],
    });
    const query = "MATCH (m:Movie)-[:hasGenre]->(:Genre {name: 'Animation'}), (p:Position {name: 'Alpha Position'}) RETURN m, p";
    const variants = await groundedLiteralVariants(query, source);
    expect(variants.some((item) => item.includes("Genre {name: 'animated film'}") && item.includes("Position {name: 'alpha position two'}"))).toBe(true);
  });

  it('feeds property-name and label-substitution variants through the literal layer', async () => {
    const propertySource = sourceOf({ 'Position|name': ['Roman governor'] });
    const propertyVariants = await literalLayerVariants(
      "MATCH (p:Position {code: 'Roman governor'}) RETURN p",
      { values: propertySource, schema: SCHEMA },
    );
    expect(propertyVariants).toContain("MATCH (p:Position {name: 'Roman governor'}) RETURN p");
    const labelSource = sourceOf({ 'Company|name': ['Garmin'] });
    const labelVariants = await literalLayerVariants(
      "MATCH (p:Position {name: 'Garmin'}) RETURN p",
      { values: labelSource, schema: SCHEMA },
    );
    expect(labelVariants).toContain("MATCH (p:Company {name: 'Garmin'}) RETURN p");
  });

  it('rejects untyped relationships in temporal guards and handles right-side anonymous neighbors', () => {
    const untyped = 'MATCH (p:Player)-[rel]->(t:Team) WHERE t.end_year IS NULL OR t.end_year >= date().year RETURN p';
    expect(temporalGuardVariants(untyped, SCHEMA)).toEqual([]);
    const rightSide = 'MATCH (p:Person)-[:hasCEO]-(:Company), (q:Person)-[:foundedBy]-(:Company) RETURN p, q';
    expect(sharedAnonymousUnifyVariants(rightSide)).toEqual([]);
  });

  it('rejects union branches with trailing clauses or empty projections', () => {
    expect(unionProjectionNestVariants('MATCH (n) RETURN n.name ORDER BY n.name UNION MATCH (m) RETURN m.name')).toEqual([]);
    expect(unionProjectionNestVariants('MATCH (n) RETURN UNION MATCH (m) RETURN m')).toEqual([]);
  });

  it('covers in-list keyword mismatches, double quotes and escaped quotes', () => {
    expect(inListUnionVariants("WITH m WHERE m.name IN ['A', 'B'] RETURN m")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WITH m WHERE m.name IN ['A', 'B']")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A', 'B'] WITH m")).toEqual([]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN [\"A\", \"B\"] RETURN m")).toEqual([
      "CALL { MATCH (m {name: 'A'}) RETURN m UNION MATCH (m {name: 'B'}) RETURN m } WITH DISTINCT m RETURN m",
    ]);
    expect(inListUnionVariants("MATCH (m) WHERE m.name IN ['A\\'x', 'B'] RETURN m")).toEqual([
      "CALL { MATCH (m {name: 'A\\'x'}) RETURN m UNION MATCH (m {name: 'B'}) RETURN m } WITH DISTINCT m RETURN m",
    ]);
  });

  it('includes union nesting and in-list expansion in the structure step', () => {
    const unionQuery = 'MATCH (c:Company)-[:foundedBy]->(p:Person) RETURN DISTINCT c.name UNION MATCH (c:Company)-[:operatesIn]->(i:Industry) RETURN DISTINCT c.name';
    expect(structureRuleStep(unionQuery, SCHEMA).some((item) => item.startsWith('CALL {'))).toBe(true);
    const inListQuery = "MATCH (m:Movie)-[:hasGenre]->(g:Genre) WHERE g.name IN ['A', 'B'] RETURN m";
    expect(structureRuleStep(inListQuery, SCHEMA).some((item) => item.startsWith('CALL {'))).toBe(true);
  });

  it('skips duplicate variants during structural closure and fills every candidate phase', async () => {
    const duplicateQuery = "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE t.end_year IS NULL OR t.end_year >= date().year RETURN t.name ORDER BY t.name LIMIT 1";
    const variants = structureRuleVariants(duplicateQuery, SCHEMA);
    expect(new Set(variants).size).toBe(variants.length);
    const sources = { values: sourceOf(), schema: SCHEMA };
    const richQuery = "MATCH (p:Person)<-[:hasCEO]-(:Company {name: 'Garmin UK'}), (p)<-[:foundedBy]-(:Company {name: 'Garmin UK'}) WHERE p.name = 'Animation' RETURN DISTINCT p.name";
    const full = await collectGroundedCandidates(richQuery, sources, 512);
    expect(full.length).toBeGreaterThan(8);
    for (let cap = 1; cap <= full.length + 2; cap += 1) {
      const candidates = await collectGroundedCandidates(richQuery, sources, cap);
      expect(candidates.length).toBe(Math.min(cap, full.length));
    }
  });

  it('falls back to the real store opener when none is injected', async () => {
    const { prior, corpus, schema } = cliFixtures();
    const lines: string[] = [];
    await expect(runCli(
      ['--graph', 'nba', '--prior', prior, '--schema', schema, '--corpus', corpus],
      { env: {}, log: (line) => lines.push(line) },
    )).rejects.toThrow(/no store/);
    expect(lines.join('\n')).toContain('NEO4J_PASSWORD');
  });
});
