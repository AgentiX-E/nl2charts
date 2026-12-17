import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SEMANTIC_AXES,
  main,
  parseArgs,
  reportLines,
  semanticAuditOf,
} from '../eval/text2sparql/semantics.js';
import type { SparqlPair } from '../eval/text2sparql/corpus.js';
import type { AnswerRow } from '../eval/text2sparql/structure.js';

function pair(index: number, gold: string): SparqlPair {
  return { kg: 'k', question: `q${String(index)}`, gold, index };
}

function row(index: number, statement: string): AnswerRow {
  return { index, question: `q${String(index)}`, statement };
}

const THING = 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Thing . }';
const OTHER = 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Other . }';
const DISTINCT = 'PREFIX : <http://valuenet/ontop/> SELECT DISTINCT ?x WHERE { ?x a :Thing . }';
const COUNT = 'PREFIX : <http://valuenet/ontop/> SELECT (COUNT(?x) AS ?c) WHERE { ?x a :Thing . }';

describe('semanticAuditOf — structural agreement and single-axis mismatches', () => {
  it('skips equal and unassigned answers and counts bucket agreement and mismatches', () => {
    const pairs = [
      pair(1, THING),
      pair(2, THING),
      pair(3, DISTINCT),
      pair(4, DISTINCT),
      pair(5, COUNT),
      pair(6, THING),
    ];
    const answers = [
      row(1, THING),
      row(2, OTHER),
      row(3, OTHER),
      row(4, OTHER),
      row(5, 'PREFIX : <http://valuenet/ontop/> SELECT DISTINCT ?x WHERE { ?x a :Other . }'),
      row(6, 'PREFIX : <http://valuenet/ontop/> SELECT DISTINCT ?x WHERE { ?x a :Other . }'),
      row(99, THING),
    ];
    const assignments = new Map<number, string>([
      [1, 'equal'],
      [2, 'values-differ'],
      [3, 'values-differ'],
      [4, 'values-differ'],
      [5, 'row-count-differs'],
      [6, 'row-count-differs'],
    ]);
    const audit = semanticAuditOf(pairs, answers, assignments);
    expect(audit.questions).toBe(7);
    expect(audit.equal).toBe(1);
    expect(audit.failing).toBe(5);
    expect(audit.structuralAgree).toBe(1);
    expect(audit.buckets['values-differ']).toMatchObject({
      failing: 3,
      structuralAgree: 1,
      singleAxis: { distinct: 2 },
    });
    expect(audit.buckets['values-differ']?.mismatches['distinct']).toEqual({ missing: 2, extra: 0 });
    expect(audit.buckets['row-count-differs']).toMatchObject({
      failing: 2,
      structuralAgree: 0,
      singleAxis: { distinct: 1 },
    });
    expect(audit.mismatches['aggregate']).toEqual({ missing: 1, extra: 0 });
    expect(audit.mismatches['distinct']).toEqual({ missing: 2, extra: 2 });
    expect(audit.maxSingleAxis).toEqual({ feature: 'distinct', count: 3 });
    expect(audit.bar).toBe(11);
    expect(audit.verdict).toMatchObject({ action: 'no-mechanism', candidate: null });
    expect(audit.verdict.reason).toContain('5 failing statements');
  });

  it('reports no dominant single axis when every mismatch is multi-axis or absent', () => {
    const pairs = [pair(1, THING), pair(2, THING)];
    const answers = [
      row(1, 'PREFIX : <http://valuenet/ontop/> SELECT DISTINCT (COUNT(?x) AS ?c) WHERE { ?x a :Other . }'),
      row(2, OTHER),
    ];
    const assignments = new Map<number, string>([
      [1, 'row-count-differs'],
      [2, 'answer-returned-nothing'],
    ]);
    const audit = semanticAuditOf(pairs, answers, assignments);
    expect(audit.maxSingleAxis).toEqual({ feature: null, count: 0 });
    expect(audit.verdict.reason).toContain('none on 0');
    expect(audit.structuralAgree).toBe(1);
    expect(audit.mismatches['distinct']).toEqual({ missing: 0, extra: 1 });
    expect(audit.mismatches['aggregate']).toEqual({ missing: 0, extra: 1 });
  });

  it('throws when a failing answer has no corpus pair', () => {
    const assignments = new Map<number, string>([[2, 'values-differ']]);
    expect(() => semanticAuditOf([pair(1, THING)], [row(2, THING)], assignments)).toThrow('no corpus pair for answer 2');
  });

  it('exposes every structural axis as a semantic axis', () => {
    expect(SEMANTIC_AXES).toHaveLength(15);
    expect(SEMANTIC_AXES).toContain('class-assertion');
    expect(SEMANTIC_AXES).toContain('year-function');
  });
});

describe('reportLines — bucket lines and verdict', () => {
  it('prints single-axis leaders for buckets that have one and omits it otherwise', () => {
    const pairs = [pair(1, DISTINCT), pair(2, THING)];
    const answers = [row(1, OTHER), row(2, OTHER)];
    const assignments = new Map<number, string>([
      [1, 'values-differ'],
      [2, 'row-count-differs'],
    ]);
    const audit = semanticAuditOf(pairs, answers, assignments);
    const lines = reportLines(audit);
    expect(lines[0]).toContain('semantics row-count-differs: 1 failing, 1 structurally agree');
    expect(lines[0]).not.toContain('top single axis');
    expect(lines[1]).toContain('semantics values-differ: 1 failing, 0 structurally agree, top single axis distinct 1');
    expect(lines.some((line) => line.includes('structurally agree with gold'))).toBe(true);
    expect(lines.at(-1)).toContain('verdict: no-mechanism; candidate null;');
  });

  it('keeps the tie order deterministic when two buckets have equal single-axis counts', () => {
    const pairs = [pair(1, DISTINCT), pair(2, DISTINCT)];
    const answers = [row(1, OTHER), row(2, OTHER)];
    const assignments = new Map<number, string>([
      [1, 'b-bucket'],
      [2, 'a-bucket'],
    ]);
    const lines = reportLines(semanticAuditOf(pairs, answers, assignments));
    expect(lines[0]).toContain('a-bucket');
    expect(lines[1]).toContain('b-bucket');
  });
});

describe('parseArgs — the command line', () => {
  it('parses every flag in any order', () => {
    expect(parseArgs(['--answers', 'a.json', '--failures', 'f.json', '--corpus', 'c.json', '--out', 'o.json'])).toEqual({
      corpus: 'c.json', answers: 'a.json', failures: 'f.json', out: 'o.json',
    });
  });

  it('refuses bad flags, missing values and missing flags', () => {
    expect(() => parseArgs(['--bad', 'x'])).toThrow('bad argument');
    expect(() => parseArgs(['--corpus'])).toThrow('bad argument');
    expect(() => parseArgs(['--answers', 'a.json', '--failures', 'f.json', '--out', 'o.json'])).toThrow('--corpus');
    expect(() => parseArgs(['--corpus', 'c.json', '--failures', 'f.json', '--out', 'o.json'])).toThrow('--answers');
    expect(() => parseArgs(['--corpus', 'c.json', '--answers', 'a.json', '--out', 'o.json'])).toThrow('--failures');
    expect(() => parseArgs(['--corpus', 'c.json', '--answers', 'a.json', '--failures', 'f.json'])).toThrow('--out');
  });
});

describe('main — the command line', () => {
  it('loads the three frozen inputs, writes the audit and logs the report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-semantics-'));
    const corpus = join(dir, 'dev.json');
    const answers = join(dir, 'answers.json');
    const failures = join(dir, 'failures.json');
    const out = join(dir, 'out.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'k', question: 'q1', query: 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Thing . }' },
      { kg_name: 'k', question: 'q2', query: 'PREFIX : <http://valuenet/ontop/> SELECT DISTINCT ?x WHERE { ?x a :Thing . }' },
    ]));
    writeFileSync(answers, JSON.stringify([
      { index: 1, natural_language_question: 'q1', predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Other . }' },
      { index: 2, natural_language_question: 'q2', predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Other . }' },
    ]));
    writeFileSync(failures, JSON.stringify({ assignments: [[1, 'values-differ'], [2, 'values-differ']] }));
    const lines: string[] = [];
    expect(main(['--corpus', corpus, '--answers', answers, '--failures', failures, '--out', out], (line) => lines.push(line))).toBe(0);
    const audit = JSON.parse(readFileSync(out, 'utf8')) as { failing: number; verdict: { action: string } };
    expect(audit.failing).toBe(2);
    expect(audit.verdict.action).toBe('no-mechanism');
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.at(-1)).toContain('verdict: no-mechanism');
  });

  it('runs with the default logger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-semantics-log-'));
    const corpus = join(dir, 'dev.json');
    const answers = join(dir, 'answers.json');
    const failures = join(dir, 'failures.json');
    const out = join(dir, 'out.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'k', question: 'q1', query: 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Thing . }' },
    ]));
    writeFileSync(answers, JSON.stringify([
      { index: 1, natural_language_question: 'q1', predicted_sparql: 'PREFIX : <http://valuenet/ontop/> SELECT ?x WHERE { ?x a :Other . }' },
    ]));
    writeFileSync(failures, JSON.stringify({ assignments: [[1, 'values-differ']] }));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main(['--corpus', corpus, '--answers', answers, '--failures', failures, '--out', out])).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
