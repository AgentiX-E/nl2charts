/**
 * The projection-axis inventory: what a zero-call column edit keeps, and the bar that closes the axis.
 *
 * The tests pin the three deterministic edits and the three gold-reading ceilings on a small graph
 * whose buckets are known by construction: one question per bucket, an equal answer carrying an
 * alias that a reorder would break, and the two gold-more orders (aggregate appended versus
 * aggregate first) so the deterministic rule and the oracle ceiling cannot be confused.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PROJECTION_BUCKETS,
  PROJECTION_RULES,
  aggregatesFirst,
  aliasOf,
  describeProjection,
  dropUnusedAlias,
  freshAlias,
  isDerived,
  main,
  orderByAggregate,
  parseProjection,
  permutationToGold,
  projectOrderAggregate,
  renderProjection,
  reorderToGold,
  runProjection,
  trimCandidates,
} from '../eval/text2sparql/columns.js';
import { digestOf } from '../eval/text2sparql/failures.js';
import type { ProjectionReport } from '../eval/text2sparql/columns.js';

const TTL = `
<http://valuenet/ontop/pets/p1> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "cat" ;
    <http://valuenet/ontop/pets#age> 2 .
<http://valuenet/ontop/pets/p2> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "dog" ;
    <http://valuenet/ontop/pets#age> 5 .
<http://valuenet/ontop/pets/p3> a <http://valuenet/ontop/pets> ;
    <http://valuenet/ontop/pets#kind> "cat" ;
    <http://valuenet/ontop/pets#age> 4 .
`;

const BODY = 'where { ?p a :pets . ?p :pets\\#kind ?kind . }';
const AGES = 'where { ?p a :pets . ?p :pets\\#age ?age . }';
const AGES_KIND = 'where { ?p a :pets . ?p :pets\\#kind ?kind . ?p :pets\\#age ?age . }';

const KINDS = `select ?kind ${BODY}`;
const AG_EQ = `select ?kind (max(?age) as ?m) ${AGES_KIND} group by ?kind`;
const AG_GOLD = `select (max(?age) as ?m) ?kind ${AGES_KIND} group by ?kind`;
const AGES_UNIQUE = `select ?age ${AGES} `;
const MODEL_MORE_ALIAS = `select ?age (count(?p) as ?n) ${AGES} group by ?age`;
const MODEL_MORE_BARE = `select ?age ?kind ${AGES_KIND}`;
const GOLD_MORE_GOLD = `select ?kind (count(?p) as ?c) ${BODY} group by ?kind order by desc(?c)`;
const GOLD_MORE_MID = `select (count(?p) as ?c) ?kind ${BODY} group by ?kind order by desc(?c)`;
const GOLD_MORE_MODEL = `select ?kind ${BODY} group by ?kind order by desc(count(?p))`;
const COLUMNS_DIFFER_GOLD = `select ?kind ${BODY}`;
const COLUMNS_DIFFER_MODEL = `select ?kind (count(?p) as ?c) ${BODY} group by ?kind`;

describe('the projection text edits', () => {
  it('parses SELECT items with DISTINCT kept before them and spacing preserved', () => {
    const projection = parseProjection('PREFIX : <http://ex/> SELECT DISTINCT ?a (COUNT(?x) AS ?c) WHERE { ?a :p ?x }');
    expect(projection?.items).toEqual(['?a', '(COUNT(?x) AS ?c)']);
    expect(rendered(projection, ['(COUNT(?x) AS ?c)', '?a'])).toBe(
      'PREFIX : <http://ex/> SELECT DISTINCT (COUNT(?x) AS ?c) ?a WHERE { ?a :p ?x }',
    );
    expect(parseProjection('construct { ?s ?p ?o } where { ?s ?p ?o }')).toBeUndefined();
    expect(parseProjection('select where { ?s ?p ?o }')?.items).toEqual([]);
    expect(parseProjection('select ?s where { ?s ?p "a b" }')?.items).toEqual(['?s']);
    expect(parseProjection('select ?x { ?x :p ?y }')?.items).toEqual(['?x']);
    expect(parseProjection('select (CONCAT("a b", ?x) AS ?y) where { ?x :p ?y }')?.items).toEqual([
      '(CONCAT("a b", ?x) AS ?y)',
    ]);
    expect(parseProjection('select (CONCAT("a\\"b c", ?x) AS ?y) where { ?x :p ?y }')?.items).toEqual([
      '(CONCAT("a\\"b c", ?x) AS ?y)',
    ]);
  });

  it('recognises derived items and reads their alias', () => {
    expect(isDerived('(COUNT(?x) AS ?c)')).toBe(true);
    expect(isDerived('?x')).toBe(false);
    expect(isDerived('(COUNT(?x))')).toBe(false);
    expect(aliasOf('(COUNT(?x) AS ?C)')).toBe('c');
    expect(aliasOf('?c')).toBeUndefined();
    expect(aliasOf('(1)')).toBeUndefined();
  });

  it('moves computed aliases first, preserving order inside groups, and leaves settled queries alone', () => {
    expect(aggregatesFirst(`select ?kind (max(?age) as ?m) ${AGES_KIND}`)).toBe(
      `select (max(?age) as ?m) ?kind ${AGES_KIND}`,
    );
    expect(aggregatesFirst(`select (max(?age) as ?m) ?kind ${AGES_KIND}`)).toBe(
      `select (max(?age) as ?m) ?kind ${AGES_KIND}`,
    );
    expect(aggregatesFirst(`select ?kind ${AGES_KIND}`)).toBe(`select ?kind ${AGES_KIND}`);
    expect(aggregatesFirst('construct { ?s ?p ?o } where { ?s ?p ?o }')).toBe(
      'construct { ?s ?p ?o } where { ?s ?p ?o }',
    );
  });

  it('drops an alias nothing outside SELECT mentions and keeps one a modifier reads', () => {
    expect(dropUnusedAlias(MODEL_MORE_ALIAS)).toBe(
      `select ?age ${AGES} group by ?age`,
    );
    expect(dropUnusedAlias(`select ?kind (count(?p) as ?c) ${BODY} group by ?kind order by desc(?c)`)).toBe(
      `select ?kind (count(?p) as ?c) ${BODY} group by ?kind order by desc(?c)`,
    );
    expect(dropUnusedAlias(KINDS)).toBe(KINDS);
    expect(dropUnusedAlias('construct { ?s ?p ?o } where { ?s ?p ?o }')).toBe(
      'construct { ?s ?p ?o } where { ?s ?p ?o }',
    );
  });

  it('reads the first aggregate in ORDER BY, with nested parentheses, stopping at LIMIT', () => {
    expect(orderByAggregate(GOLD_MORE_MODEL)).toBe('count(?p)');
    expect(orderByAggregate(`select ?k ${BODY} order by desc(count(distinct ?p)) limit 3`)).toBe(
      'count(distinct ?p)',
    );
    expect(orderByAggregate(`select ?k ${BODY}`)).toBeUndefined();
    expect(orderByAggregate('select ?k where { ?k :p ?x')).toBeUndefined();
    expect(orderByAggregate(`select ?k ${BODY} order by ?k`)).toBeUndefined();
    expect(orderByAggregate(`select ?k ${BODY} values ?k { "a" }`)).toBeUndefined();
    expect(orderByAggregate(`select ?k ${BODY} order by count(?p`)).toBeUndefined();
  });

  it('picks a fresh alias that does not collide with a variable in the query', () => {
    expect(freshAlias('select ?x where { ?x :p ?y }', 'count')).toBe('count');
    expect(freshAlias('select ?x where { ?x :p ?count }', 'count')).toBe('count_1');
    expect(freshAlias('select ?x where { ?x :p ?count . ?x :q ?count_1 }', 'count')).toBe('count_2');
  });

  it('projects the ORDER BY aggregate at the end when SELECT has none, and leaves the rest alone', () => {
    expect(projectOrderAggregate(GOLD_MORE_MODEL)).toBe(
      `select ?kind (count(?p) AS ?count) ${BODY} group by ?kind order by desc(count(?p))`,
    );
    expect(projectOrderAggregate(`select ?kind (count(?p) as ?c) ${BODY} order by desc(?c)`)).toBe(
      `select ?kind (count(?p) as ?c) ${BODY} order by desc(?c)`,
    );
    expect(projectOrderAggregate(KINDS)).toBe(KINDS);
    expect(projectOrderAggregate('construct { ?s ?p ?o } where { ?s ?p ?o }')).toBe(
      'construct { ?s ?p ?o } where { ?s ?p ?o }',
    );
    expect(projectOrderAggregate('construct { ?s ?p ?o } where { ?s :p ?o } order by count(?o)')).toBe(
      'construct { ?s ?p ?o } where { ?s :p ?o } order by count(?o)',
    );
    const spelled = `select ?kind (COUNT(?p) AS ?c) ${BODY} group by ?kind order by desc(count(?p))`;
    expect(projectOrderAggregate(spelled)).toBe(spelled);
  });

  it('enumerates trim candidates and produces no candidate for an impossible drop', () => {
    const trimmed = trimCandidates('select ?a ?b ?c where { ?a :p ?b . ?b :q ?c }', 1);
    expect(trimmed).toEqual([
      'select ?b ?c where { ?a :p ?b . ?b :q ?c }',
      'select ?a ?c where { ?a :p ?b . ?b :q ?c }',
      'select ?a ?b where { ?a :p ?b . ?b :q ?c }',
    ]);
    expect(trimCandidates('select ?a where { ?a :p ?b }', 0)).toEqual([]);
    expect(trimCandidates('select ?a where { ?a :p ?b }', 1)).toEqual([]);
    expect(trimCandidates('construct { ?s ?p ?o } where { ?s ?p ?o }', 1)).toEqual([]);
    // A 65-item projection dropping 1 or 64 items has exactly 65 subsets; an unpruned prefix walk
    // visits 2^65 nodes (the same shape as the width.ts `keeps` blowup) and never returns here.
    const huge = `select ${Array.from({ length: 65 }, (_, index) => `?v${String(index)}`).join(' ')} where { ?s ?p ?o }`;
    const dropOne = trimCandidates(huge, 1);
    expect(dropOne).toHaveLength(65);
    expect(new Set(dropOne).size).toBe(65);
    expect(dropOne[0]).toBe(`select ${Array.from({ length: 64 }, (_, index) => `?v${String(index + 1)}`).join(' ')} where { ?s ?p ?o }`);
    const dropMany = trimCandidates(huge, 64);
    expect(dropMany).toHaveLength(65);
    expect(new Set(dropMany).size).toBe(65);
    expect(dropMany[0]).toBe('select ?v64 where { ?s ?p ?o }');
    expect(dropMany[64]).toBe('select ?v0 where { ?s ?p ?o }');
  });

  it('finds a column permutation to the gold and refuses unequal shapes', () => {
    expect(permutationToGold([[1, 2]], ['a', 'b'], [[2, 1]], ['b', 'a'])).toEqual([1, 0]);
    expect(permutationToGold([[1, 2]], ['a', 'b'], [[3, 1]], ['b', 'a'])).toBeUndefined();
    expect(permutationToGold([[1, 2]], ['a', 'b'], [[1]], ['a'])).toBeUndefined();
    expect(permutationToGold([[1, 2]], ['a', 'b'], [[1, 2], [3, 4]], ['a', 'b'])).toBeUndefined();
    expect(reorderToGold('select ?a ?b where { ?a :p ?b }', ['a', 'b'], ['b', 'a'], [1, 0])).toBe(
      'select ?b ?a where { ?a :p ?b }',
    );
    expect(reorderToGold('construct { ?s ?p ?o } where { ?s ?p ?o }', ['a'], ['a'], [0])).toBeUndefined();
    expect(reorderToGold('select ?a where { ?a :p ?b }', ['a', 'b'], ['b', 'a'], [1, 0])).toBeUndefined();
    expect(reorderToGold('select ?a where { ?a :p ?b }', ['a'], ['a'], [1])).toBeUndefined();
    expect(reorderToGold('select ?a where { ?a :p ?b }', ['a'], ['a', 'b'], [0])).toBeUndefined();
    expect(permutationToGold([], [], [], [])).toEqual([]);
    expect(permutationToGold([{}], ['a'], [{}], ['a'])).toEqual([0]);
    // The search is width! without a bound: past the limit the ceiling refuses the permutation
    // instead of enumerating millions of column orders to prove none matches.
    const wide = Array.from({ length: 10 }, (_, index) => `c${String(index)}`);
    expect(permutationToGold([wide.map((_, index) => index)], wide, [[999, 1, 2, 3, 4, 5, 6, 7, 8, 9]], wide)).toBeUndefined();
    const eight = Array.from({ length: 8 }, (_, index) => `c${String(index)}`);
    expect(permutationToGold([eight.map((_, index) => index)], eight, [[0, 1, 2, 3, 4, 5, 6, 7]], eight)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

function rendered(
  projection: ReturnType<typeof parseProjection>,
  items: readonly string[],
): string {
  if (projection === undefined) throw new Error('no projection');
  return renderProjection(projection, items);
}

describe('runProjection', () => {
  function archive(): { dir: string; kgDir: string; corpus: string; answers: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-columns-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'pets.ttl'), TTL);
    writeFileSync(join(kgDir, 'broken.ttl'), 'this is not turtle at all\n');
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'pets', question: 'equal kinds', query: KINDS },
      { kg_name: 'pets', question: 'equal aggregate with alias', query: AG_EQ },
      { kg_name: 'pets', question: 'reordered aggregate', query: AG_GOLD },
      { kg_name: 'pets', question: 'model more unused alias', query: AGES_UNIQUE.trim() },
      { kg_name: 'pets', question: 'model more bare column', query: AGES_UNIQUE.trim() },
      { kg_name: 'pets', question: 'gold more aggregate last', query: GOLD_MORE_GOLD },
      { kg_name: 'pets', question: 'gold more aggregate first', query: GOLD_MORE_MID },
      { kg_name: 'pets', question: 'columns differ', query: COLUMNS_DIFFER_GOLD },
      { kg_name: 'pets', question: 'two trims win', query: AGES_UNIQUE.trim() },
      { kg_name: 'pets', question: 'no prediction', query: KINDS },
      { kg_name: 'broken', question: 'unreadable graph', query: KINDS },
      { kg_name: 'absent', question: 'missing graph', query: KINDS },
    ]));
    const answers = join(dir, 'answers.json');
    writeFileSync(answers, JSON.stringify([
      { db_id: 'pets', natural_language_question: 'equal kinds', predicted_sparql: KINDS },
      { db_id: 'pets', natural_language_question: 'equal aggregate with alias', predicted_sparql: AG_EQ },
      { db_id: 'pets', natural_language_question: 'reordered aggregate', predicted_sparql: AG_EQ },
      { db_id: 'pets', natural_language_question: 'model more unused alias', predicted_sparql: MODEL_MORE_ALIAS },
      { db_id: 'pets', natural_language_question: 'model more bare column', predicted_sparql: MODEL_MORE_BARE },
      { db_id: 'pets', natural_language_question: 'gold more aggregate last', predicted_sparql: GOLD_MORE_MODEL },
      { db_id: 'pets', natural_language_question: 'gold more aggregate first', predicted_sparql: GOLD_MORE_MODEL },
      { db_id: 'pets', natural_language_question: 'columns differ', predicted_sparql: COLUMNS_DIFFER_MODEL },
      { db_id: 'pets', natural_language_question: 'two trims win', predicted_sparql: `select ?age (max(?age) as ?age2) where { ?p a :pets . ?p :pets\\#age ?age . } group by ?age` },
      { db_id: 'broken', natural_language_question: 'unreadable graph', predicted_sparql: KINDS },
      { db_id: 'absent', natural_language_question: 'missing graph', predicted_sparql: KINDS },
    ]));
    return { dir, kgDir, corpus, answers };
  }

  it('prices the deterministic edits and the gold-reading ceilings on one replay', async () => {
    const { kgDir, corpus, answers } = archive();
    const report: ProjectionReport = await runProjection({ kgDir, corpus, answers, samples: 0 });
    expect(report.asked).toBe(12);
    expect(report.scored).toBe(9);
    expect(report.baseline['no-query']).toBe(1);
    expect(report.target).toEqual({
      'columns-reordered': 1,
      'columns-projection:model-more': 3,
      'columns-projection:gold-more': 2,
      'columns-differ': 1,
    });
    expect(report.equalWithAlias).toBe(1);
    const byRule = new Map(report.rules.map((entry) => [entry.rule, entry]));
    expect(byRule.get('aggregates-first')?.kind).toBe('deterministic');
    expect(byRule.get('aggregates-first')?.wins).toBe(1);
    expect(byRule.get('aggregates-first')?.winsByBaseline).toEqual({ 'columns-reordered': 1 });
    // The equal answer carrying `?kind (max(?age) as ?m)` is broken by the same reorder: the loss.
    expect(byRule.get('aggregates-first')?.losses).toBe(1);
    expect(byRule.get('drop-unused-alias')?.wins).toBe(2);
    // The equal aggregate answer projects `?m` even though no modifier mentions it: dropping it
    // narrows a gold column, so the same rule that prunes the extra column also breaks this one.
    expect(byRule.get('drop-unused-alias')?.losses).toBe(1);
    expect(byRule.get('project-order-aggregate')?.wins).toBe(1);
    expect(byRule.get('project-order-aggregate')?.losses).toBe(0);
    expect(byRule.get('oracle-reorder')?.wins).toBe(1);
    expect(byRule.get('oracle-trim')?.wins).toBe(3);
    expect(byRule.get('oracle-add-aggregate')?.wins).toBe(2);
    expect(report.decision.bar).toBe(1);
    expect(report.decision.closes).toBe(true);
  });

  it('closes an axis whose best deterministic rule has fewer wins than the bar', async () => {
    const { kgDir, corpus, answers } = archive();
    const report = await runProjection({ kgDir, corpus, answers, samples: 0, limit: 2, statementMs: 5000 });
    expect(report.asked).toBe(2);
    expect(report.decision.bar).toBe(1);
    // Both questions are equal, and aggregates-first loses one of them; no wins, so the axis closes.
    expect(report.decision.bestWins).toBe(0);
    expect(report.decision.closes).toBe(true);
  });

  it('refuses an answer file whose digest is not the expected one and accepts the right digest', async () => {
    const { kgDir, corpus, answers } = archive();
    const hex = digestOf(readFileSync(answers)).hex;
    await expect(runProjection({ kgDir, corpus, answers, samples: 0, expectDigest: '0'.repeat(64) })).rejects.toThrow(
      /is not the answer file this table was made from/,
    );
    const report = await runProjection({ kgDir, corpus, answers, samples: 0, expectDigest: hex });
    expect(report.answersDigest.hex).toBe(hex);
  });

  it('prints the report and writes the JSON when --out is given', async () => {
    const { kgDir, corpus, answers } = archive();
    const out = join(kgDir, 'nested', 'projection.json');
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0', '--out', out],
      { log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, 'utf8')) as ProjectionReport;
    expect(written.rules.map((entry) => entry.rule)).toEqual(PROJECTION_RULES.map((entry) => entry.rule));
    expect(lines[0]).toContain('projection: 12 asked, 9 replayed');
    expect(lines[0]).toContain(PROJECTION_BUCKETS[0]);
    expect(lines.at(-1)).toContain('decision: bar 1');
    expect(lines.at(-1)).toContain('axis closes without spend');
    const report = written;
    expect(describeProjection(report).join('\n')).toContain('oracle-trim');
  });

  it('prints the dispatch sentence when a deterministic rule meets the bar without losses', async () => {
    const { kgDir, corpus, answers } = archive();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await runProjection({ kgDir, corpus, answers, samples: 0 });
      const open: ProjectionReport = { ...base, decision: { ...base.decision, closes: false } };
      const text = describeProjection(open).join('\n');
      expect(text).toContain('bar met; a paired arm may be dispatched');
      const quiet: ProjectionReport = {
        ...base,
        target: {},
        rules: base.rules.map((entry, index) => (index === 0 ? { ...entry, wins: 0, winsByBaseline: {} } : entry)),
      };
      expect(describeProjection(quiet).join('\n')).toContain('columns-reordered 0');
      const code = await main(['--kg-dir', kgDir, '--corpus', corpus, '--answers', answers, '--samples', '0']);
      expect(code).toBe(0);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
