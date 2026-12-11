/**
 * The corpus normaliser: two rewrites that a parser needs and the published file does not do.
 *
 * The failure this file exists to prevent is quiet. A gold query handed to a runner unchanged does
 * not run — `:singer\#name` stops a SPARQL parser at the backslash — and a runner that counts a
 * query that did not run as a query that was answered wrong reports a model failure that is really
 * a harness defect. So the rewrites are tested by name, and so is their idempotence: normalising
 * twice must not produce `PREFIX : <…> PREFIX : <…>`, because the workflow loads the corpus once
 * and the harness may load it again.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SPARQL_BASE_IRI,
  SPARQL_PREFIX,
  defaultPrefixOf,
  loadPairs,
  normaliseGold,
  pairsOf,
  pairsPerKg,
} from '../eval/text2sparql/corpus.js';

describe('normaliseGold', () => {
  it('leaves an escaped hash exactly as written, because the backslash is the escape', () => {
    // 992 of the 1,034 published queries write `:singer\#name`: the property IRI is
    // `http://valuenet/ontop/singer#name`, and inside a prefixed name a bare `#` starts a comment,
    // so `\#` is `PN_LOCAL_ESC` and the published text is correct. Deleting the backslash — the
    // obvious repair — turns the predicate into `:singer` and the rest into a comment. The other
    // half of this pin, an executed query, is in text2sparql-run.test.ts.
    expect(normaliseGold('select ?n where { ?t1 :singer\\#name ?n . }')).toBe(
      `${SPARQL_PREFIX}\nselect ?n where { ?t1 :singer\\#name ?n . }`,
    );
  });

  it('declares the default prefix the benchmark states once and no query repeats', () => {
    const gold = normaliseGold('SELECT ?t1 WHERE { ?t1 a :singer . }');
    expect(defaultPrefixOf(gold)).toBe(SPARQL_BASE_IRI);
    expect(gold.startsWith(SPARQL_PREFIX)).toBe(true);
  });

  it('is idempotent, so a corpus loaded twice is the same corpus', () => {
    const once = normaliseGold('SELECT ?t1 WHERE { ?t1 a :singer . }');
    expect(normaliseGold(once)).toBe(once);
  });

  it('leaves a query that declares its own default prefix alone', () => {
    const declared = 'PREFIX : <http://example.org/>\nSELECT * WHERE { ?s ?p ?o }';
    expect(normaliseGold(declared)).toBe(declared);
    expect(defaultPrefixOf(normaliseGold(declared))).toBe('http://example.org/');
  });

  it('recognises a declaration in lower case and after a newline, as SPARQL allows', () => {
    const declared = 'select *\nprefix : <http://example.org/>\nwhere { ?s ?p ?o }';
    expect(normaliseGold(declared)).toBe(declared.trim());
  });

  it('has no prefix to report when a query declares none', () => {
    expect(defaultPrefixOf('SELECT * WHERE { ?s ?p ?o }')).toBeUndefined();
  });

  it('trims the padding the published rows carry', () => {
    expect(normaliseGold('  SELECT ?t1 WHERE { ?t1 a :singer . }        ')).toBe(
      `${SPARQL_PREFIX}\nSELECT ?t1 WHERE { ?t1 a :singer . }`,
    );
  });
});

describe('pairsOf', () => {
  const row = { kg_name: 'concert_singer', question: 'How many singers do we have?', query: 'select (count( *) as ?n) where { ?t1 a :singer . }' };

  it('numbers the pairs from one, so a reading can point at a row', () => {
    const pairs = pairsOf([row, row]);
    expect(pairs.map((pair) => pair.index)).toEqual([1, 2]);
  });

  it('carries the graph name the corpus uses, not a normalised form', () => {
    // Normalisation would make `cre_Doc_Template_Mgt` unfindable in a sentence about it.
    expect(pairsOf([{ ...row, kg_name: 'cre_Doc_Template_Mgt' }])[0]?.kg).toBe('cre_Doc_Template_Mgt');
  });

  it('refuses a corpus that is not an array', () => {
    expect(() => pairsOf({ pairs: [row] })).toThrow('not an array of pairs');
  });

  it('names the position of every malformed row', () => {
    expect(() => pairsOf([row, null])).toThrow('pair 2: not an object');
    expect(() => pairsOf([{ ...row, kg_name: '' }])).toThrow('pair 1: kg_name is not a name');
    expect(() => pairsOf([{ ...row, question: 7 }])).toThrow('pair 1: question is not a question');
    expect(() => pairsOf([{ ...row, query: '   ' }])).toThrow('pair 1: query is not a query');
  });

  it('reads a corpus from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'corpus-'));
    const path = join(dir, 'dev.json');
    writeFileSync(path, JSON.stringify([row]));
    expect(loadPairs(path)).toHaveLength(1);
  });
});

describe('pairsPerKg', () => {
  it('counts largest first, then by name, so two runs list the graphs the same way', () => {
    const pairs = pairsOf([
      { kg_name: 'b', question: 'q', query: 'select * where { ?s ?p ?o }' },
      { kg_name: 'a', question: 'q', query: 'select * where { ?s ?p ?o }' },
      { kg_name: 'a', question: 'q2', query: 'select * where { ?s ?p ?o }' },
    ]);
    expect(pairsPerKg(pairs)).toEqual([['a', 2], ['b', 1]]);
  });

  it('breaks a tie by name, so the order does not depend on insertion', () => {
    const pairs = pairsOf([
      { kg_name: 'zebra', question: 'q', query: 'select * where { ?s ?p ?o }' },
      { kg_name: 'alpha', question: 'q', query: 'select * where { ?s ?p ?o }' },
    ]);
    expect(pairsPerKg(pairs).map(([kg]) => kg)).toEqual(['alpha', 'zebra']);
  });
});
