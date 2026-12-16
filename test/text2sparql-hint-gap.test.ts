/**
 * The Text2SPARQL hint-gap inventory: gold join depth, frozen buckets, schema two-hop paths and the
 * type-fact audit that shows the product prompt already carries `from`/`to`.
 *
 * The fixture has a chain graph (student -> school -> district), a branching graph (two joins off
 * one class, not a path) and a flat graph with only literals. Tests pin the parser's two spellings,
 * the path renderer, chain matching, the full analysis table, the type-fact audit, and every CLI
 * refusal.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PATH_BLOCK_HEADING,
  analysisOf,
  auditTypeFacts,
  describeHintGap,
  hasCoveredChain,
  main,
  parseHintArgs,
  pathText,
  predicateRefs,
  renderPathBlock,
  runHintGap,
  scanEdges,
  twoHopPaths,
} from '../eval/text2sparql/hint-gap.js';
import { readOntology } from '../eval/text2sparql/ontology.js';
import type { Ontology } from '../eval/text2sparql/ontology.js';

const CHAIN = `
<http://valuenet/ontop/student/s=1> a <http://valuenet/ontop/student> ;
    <http://valuenet/ontop/student#ref-school_id> <http://valuenet/ontop/school/sc=1> ;
    <http://valuenet/ontop/student#name> "Ann" .
<http://valuenet/ontop/school/sc=1> a <http://valuenet/ontop/school> ;
    <http://valuenet/ontop/school#ref-district_id> <http://valuenet/ontop/district/d=1> ;
    <http://valuenet/ontop/school#name> "Central" .
<http://valuenet/ontop/district/d=1> a <http://valuenet/ontop/district> ;
    <http://valuenet/ontop/district#city> "Rome" .
`;

const BRANCH = `
<http://valuenet/ontop/left/a=1> a <http://valuenet/ontop/left> ;
    <http://valuenet/ontop/left#ref-mid_id> <http://valuenet/ontop/mid/m=1> ;
    <http://valuenet/ontop/left#ref-right_id> <http://valuenet/ontop/right/r=1> .
<http://valuenet/ontop/mid/m=1> a <http://valuenet/ontop/mid> ;
    <http://valuenet/ontop/mid#label> "M" .
<http://valuenet/ontop/right/r=1> a <http://valuenet/ontop/right> ;
    <http://valuenet/ontop/right#label> "R" .
`;

const FLAT = `
<http://valuenet/ontop/thing/t=1> a <http://valuenet/ontop/thing> ;
    <http://valuenet/ontop/thing#kind> "cat" .
`;

const chainOntology = (): Ontology => readOntology(CHAIN);
const branchOntology = (): Ontology => readOntology(BRANCH);
const flatOntology = (): Ontology => readOntology(FLAT);

const ROW_CHAIN = 'select ?c where { ?s a :student . ?s :student\\#ref-school_id ?sc . ?sc a :school . ?sc :school\\#ref-district_id ?d . ?d :district\\#city ?c . }';
const ROW_BRANCH = 'select ?x where { ?x a :left . ?x :left\\#ref-mid_id ?m . ?x :left\\#ref-right_id ?r . }';
const ROW_FLAT = 'select ?k where { ?t a :thing . ?t :thing\\#kind ?k . ?t :thing\\#missing ?n . }';

function fixture(): { dir: string; kgDir: string; corpus: string; failures: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-hint-'));
  const kgDir = join(dir, 'kg');
  mkdirSync(kgDir, { recursive: true });
  writeFileSync(join(kgDir, 'chain.ttl'), CHAIN);
  writeFileSync(join(kgDir, 'branch.ttl'), BRANCH);
  writeFileSync(join(kgDir, 'flat.ttl'), FLAT);
  const corpus = join(dir, 'dev.json');
  writeFileSync(corpus, JSON.stringify([
    { kg_name: 'chain', query: 'select ?n where { ?s a :student . ?s :student\\#name ?n . }' },
    { kg_name: 'chain', query: ROW_CHAIN },
    { kg_name: 'branch', query: ROW_BRANCH },
    { kg_name: 'flat', query: ROW_FLAT },
  ]));
  const failures = join(dir, 'failures.json');
  writeFileSync(failures, JSON.stringify({
    assignments: [[1, 'equal'], [2, 'values-differ'], [3, 'row-count-differs'], [4, 'answer-returned-nothing']],
  }));
  return { dir, kgDir, corpus, failures };
}

describe('predicateRefs', () => {
  it('reads escaped and unescaped prefixed names and full IRIs in query order', () => {
    expect(predicateRefs('?s :student\\#ref-school_id ?sc ; c:concert\\#year ?y')).toEqual([
      { owner: 'student', name: 'ref-school_id' },
      { owner: 'concert', name: 'year' },
    ]);
    expect(predicateRefs('?s :student#age ?a . ?s <http://valuenet/ontop/school#name> ?n')).toEqual([
      { owner: 'student', name: 'age' },
      { owner: 'school', name: 'name' },
    ]);
  });

  it('ignores class names and prefixed names without a hash', () => {
    expect(predicateRefs('?s a :student . ?s a <http://valuenet/ontop/school> .')).toEqual([]);
    expect(predicateRefs('prefix c: <http://valuenet/ontop/concert#>')).toEqual([]);
  });
});

describe('the schema paths and the type-fact audit', () => {
  it('lists directed two-hop paths in property order and renders them with escaped names', () => {
    const paths = twoHopPaths(chainOntology());
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatchObject({ from: 'student', mid: 'school', to: 'district' });
    expect(pathText(paths[0] as (typeof paths)[number])).toBe(':student -:student\\#ref-school_id-> :school -:school\\#ref-district_id-> :district');
    expect(renderPathBlock(chainOntology())).toBe(
      `${PATH_BLOCK_HEADING}\n  :student -:student\\#ref-school_id-> :school -:school\\#ref-district_id-> :district`,
    );
    expect(twoHopPaths(branchOntology())).toEqual([]);
    expect(renderPathBlock(flatOntology())).toBe('');
  });

  it('finds a consecutive chain and rejects branching, reversed or short edge lists', () => {
    const paths = twoHopPaths(chainOntology());
    const chain = scanEdges(ROW_CHAIN, chainOntology());
    expect(hasCoveredChain(chain.edges, paths)).toBe(true);
    const branch = scanEdges(ROW_BRANCH, branchOntology());
    expect(hasCoveredChain(branch.edges, paths)).toBe(false);
    expect(hasCoveredChain(chain.edges.slice(1), paths)).toBe(false);
    expect(hasCoveredChain(chain.edges.slice().reverse(), paths)).toBe(true);
    expect(hasCoveredChain(chain.edges, [])).toBe(false);
  });

  it('counts known and unknown references and keeps only typed object edges', () => {
    const chain = scanEdges(ROW_CHAIN, chainOntology());
    expect(chain.known).toBe(3);
    expect(chain.unknown).toBe(0);
    expect(chain.edges).toHaveLength(2);
    const flat = scanEdges(ROW_FLAT, flatOntology());
    expect(flat.known).toBe(1);
    expect(flat.unknown).toBe(1);
    expect(flat.edges).toEqual([]);
  });

  it('shows that schemaDdl already writes from/to for every typed object property', () => {
    expect(auditTypeFacts(chainOntology(), 'chain')).toEqual({
      objectProperties: 2,
      withTarget: 2,
      directionLinesInDdl: 2,
      alreadyRendered: true,
    });
    expect(auditTypeFacts(flatOntology(), 'flat')).toEqual({
      objectProperties: 0,
      withTarget: 0,
      directionLinesInDdl: 0,
      alreadyRendered: true,
    });
  });

  it('dedupes identical two-hop paths and handles a third object edge', () => {
    const ontology: Ontology = {
      classes: [],
      properties: [
        { owner: 'a', name: 'p', kind: 'object', target: 'b', values: [], distinct: 0 },
        { owner: 'a', name: 'p', kind: 'object', target: 'b', values: [], distinct: 0 },
        { owner: 'b', name: 'q', kind: 'object', target: 'c', values: [], distinct: 0 },
        { owner: 'a', name: 'r', kind: 'object', target: 'c', values: [], distinct: 0 },
      ],
      truncated: false,
      unparsed: 0,
    };
    expect(twoHopPaths(ontology)).toHaveLength(1);
  });

  it('does not count an object property without a target as typed', () => {
    const ontology: Ontology = {
      classes: [],
      properties: [
        { owner: 'a', name: 'p', kind: 'object', values: [], distinct: 0 },
      ],
      truncated: false,
      unparsed: 0,
    };
    expect(auditTypeFacts(ontology, 'a')).toMatchObject({ objectProperties: 1, withTarget: 0, directionLinesInDdl: 0 });
  });
});

describe('analysisOf', () => {
  it('cross-tabs gold join depth against the frozen buckets and measures path coverage', () => {
    const ontologies = new Map([
      ['chain', chainOntology()],
      ['branch', branchOntology()],
      ['flat', flatOntology()],
    ]);
    const corpus = [
      { kg_name: 'chain', query: 'select ?n where { ?s a :student . ?s :student\\#name ?n . }' },
      { kg_name: 'chain', query: ROW_CHAIN },
      { kg_name: 'branch', query: ROW_BRANCH },
      { kg_name: 'flat', query: ROW_FLAT },
    ];
    const buckets = new Map([
      [1, 'equal'], [2, 'values-differ'], [3, 'row-count-differs'], [4, 'answer-returned-nothing'],
    ]);
    const report = analysisOf({ corpus, ontologies, buckets });
    expect(report.questions).toBe(4);
    expect(report.hops).toEqual({ '0': 2, '1': 0, '2': 2, '3+': 0 });
    expect(report.joins).toMatchObject({
      questionsWithObjectEdge: 2,
      questionsWithTwoObjectEdges: 2,
      failuresWithTwoObjectEdges: 2,
    });
    expect(report.multiByBucket).toEqual({ 'values-differ': 1, 'row-count-differs': 1 });
    expect(report.pathBlock).toMatchObject({
      graphs: 3,
      graphsWithPaths: 1,
      totalPaths: 1,
      coveredQuestions: 1,
      coveredFailures: 1,
      coveredByBucket: { 'values-differ': 1 },
    });
    expect(report.pathBlock.maxGraphChars).toBeGreaterThan(report.pathBlock.meanCharsPerQuestion);
    expect(report.typeFacts).toEqual({
      objectProperties: 4,
      withTarget: 4,
      directionLinesInDdl: 4,
      alreadyRendered: true,
    });
    expect(report.bar).toEqual({ minDeltaPp: 1, questions: 4, netWins: 1 });
    expect(describeHintGap(report).join('\n')).toContain('path-covered failures 1');

    const deep: Ontology = {
      classes: [],
      properties: [
        { owner: 'a', name: 'p', kind: 'object', target: 'b', values: [], distinct: 0 },
        { owner: 'b', name: 'q', kind: 'object', target: 'c', values: [], distinct: 0 },
        { owner: 'c', name: 'r', kind: 'object', target: 'd', values: [], distinct: 0 },
      ],
      truncated: false,
      unparsed: 0,
    };
    const three = analysisOf({
      corpus: [{ kg_name: 'deep', query: '?x :a\\#p ?y . ?y :b\\#q ?z . ?z :c\\#r ?w .' }],
      ontologies: new Map([['deep', deep]]),
      buckets: new Map([[1, 'equal']]),
    });
    expect(three.hops['3+']).toBe(1);
    expect(three.joins.questionsWithTwoObjectEdges).toBe(1);
  });

  it('prints the missing-direction wording when the audit is false', () => {
    const report = analysisOf({
      corpus: [{ kg_name: 'flat', query: ROW_FLAT }],
      ontologies: new Map([['flat', flatOntology()]]),
      buckets: new Map([[1, 'equal']]),
    });
    expect(describeHintGap(report).join('\n')).toContain('no new bytes');
    const missing = {
      ...report,
      typeFacts: { ...report.typeFacts, alreadyRendered: false },
    };
    expect(describeHintGap(missing).join('\n')).toContain('missing direction lines');
  });

  it('throws when a question names a graph with no ontology and defaults missing buckets', () => {
    const ontologies = new Map([['flat', flatOntology()]]);
    expect(() => analysisOf({
      corpus: [{ kg_name: 'missing', query: 'select * where { ?s ?p ?o }' }],
      ontologies,
      buckets: new Map(),
    })).toThrow(/no ontology for graph 'missing'/);
    const report = analysisOf({
      corpus: [{ kg_name: 'flat', query: ROW_FLAT }],
      ontologies,
      buckets: new Map(),
    });
    expect(report.buckets).toEqual({ unassigned: 1 });
  });

  it('handles an empty corpus without dividing by zero', () => {
    const report = analysisOf({ corpus: [], ontologies: new Map(), buckets: new Map() });
    expect(report.questions).toBe(0);
    expect(report.pathBlock.meanCharsPerQuestion).toBe(0);
    expect(report.bar.netWins).toBe(0);
    expect(describeHintGap(report)).toHaveLength(4);
  });
});

describe('the CLI', () => {
  it('parses defaults and every override and refuses malformed flags', () => {
    expect(parseHintArgs([])).not.toHaveProperty('out');
    const args = parseHintArgs(['--kg-dir', 'k', '--corpus', 'c', '--failures', 'f', '--out', 'o']);
    expect(args).toEqual({ kgDir: 'k', corpus: 'c', failures: 'f', out: 'o' });
    expect(() => parseHintArgs(['nope'])).toThrow(/unexpected argument/);
    expect(() => parseHintArgs(['--bogus', 'x'])).toThrow(/unknown flag/);
    expect(() => parseHintArgs(['--out'])).toThrow(/needs a value/);
    expect(() => parseHintArgs(['--out', '--corpus'])).toThrow(/needs a value/);
  });

  it('runs against the fixture, writes JSON and logs four lines', () => {
    const f = fixture();
    const out = join(f.dir, 'out', 'hint.json');
    const lines: string[] = [];
    const code = main(
      ['--kg-dir', f.kgDir, '--corpus', f.corpus, '--failures', f.failures, '--out', out],
      { log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    expect(lines).toHaveLength(4);
    const report = runHintGap({ kgDir: f.kgDir, corpus: f.corpus, failures: f.failures });
    expect(report.questions).toBe(4);
    expect(report.pathBlock.coveredQuestions).toBe(1);
    expect(report.typeFacts.alreadyRendered).toBe(true);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ questions: 4 });
  });

  it('refuses a corpus that is not a list, a malformed row, a malformed failure table and a missing graph', () => {
    const f = fixture();
    const badCorpus = join(f.dir, 'bad-corpus.json');
    writeFileSync(badCorpus, '{}');
    expect(() => runHintGap({ kgDir: f.kgDir, corpus: badCorpus, failures: f.failures })).toThrow(/not a list/);
    writeFileSync(badCorpus, '[{"kg_name": 1}]');
    expect(() => runHintGap({ kgDir: f.kgDir, corpus: badCorpus, failures: f.failures })).toThrow(/needs kg_name and query/);
    const badFailures = join(f.dir, 'bad-failures.json');
    writeFileSync(badFailures, '{}');
    expect(() => runHintGap({ kgDir: f.kgDir, corpus: f.corpus, failures: badFailures })).toThrow(/no assignments/);
    writeFileSync(badFailures, JSON.stringify({ assignments: [['x', 'y']] }));
    expect(() => runHintGap({ kgDir: f.kgDir, corpus: f.corpus, failures: badFailures })).toThrow(/malformed assignment/);
    const missingCorpus = join(f.dir, 'missing.json');
    writeFileSync(missingCorpus, JSON.stringify([{ kg_name: 'nope', query: 'x' }]));
    expect(() => runHintGap({ kgDir: f.kgDir, corpus: missingCorpus, failures: f.failures })).toThrow(/no graph file for 'nope'/);
  });

  it('uses console.log when no logger is supplied', () => {
    const f = fixture();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main(['--kg-dir', f.kgDir, '--corpus', f.corpus, '--failures', f.failures])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(4);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a directory with no graph files', () => {
    const f = fixture();
    const empty = join(f.dir, 'empty');
    mkdirSync(empty);
    expect(() => runHintGap({ kgDir: empty, corpus: f.corpus, failures: f.failures })).toThrow(/no \.ttl/);
  });
});
