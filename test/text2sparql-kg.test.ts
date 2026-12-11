/**
 * Finding and opening a materialised knowledge graph.
 *
 * The naming rule is the part worth testing: the corpus says `concert_singer`, the archive's file
 * is `spider_concert_singer.ttl`, and the corpus is not consistent about case. A key that is
 * stricter than that produces a board where 84 questions are attributed to a graph that is
 * demonstrably on disk, and the reading blames the model for the harness's mistake.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyGraphs, kgFilesIn, kgKeyOf, ontologyOf, openKg, reasonOf } from '../eval/text2sparql/kg.js';

/** Two singers, one stadium and one concert, in the shape the benchmark's materialiser writes. */
const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" ;
    <http://valuenet/ontop/singer#age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
<http://valuenet/ontop/stadium/stadium_id=1> a <http://valuenet/ontop/stadium> ;
    <http://valuenet/ontop/stadium#name> "Wembley" .
<http://valuenet/ontop/concert/concert_id=1> a <http://valuenet/ontop/concert> ;
    <http://valuenet/ontop/concert#ref-stadium_id> <http://valuenet/ontop/stadium/stadium_id=1> .
`;

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kg-'));
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

describe('reasonOf', () => {
  it('follows the cause chain to the innermost sentence, which is the parser\'s', () => {
    // The wrapper says what this repository wanted to do; the innermost says what happened.
    const parser = new Error('expected one of ... at line 3');
    expect(reasonOf(new Error('the fixture is not valid text/turtle', { cause: parser }))).toBe(
      'expected one of ... at line 3',
    );
  });

  it('survives a cause that is not an Error, which is what a driver throws', () => {
    expect(reasonOf(new Error('outer', { cause: 'plain string' }))).toBe('plain string');
  });

  it('skips an empty message rather than reporting one', () => {
    expect(reasonOf(new Error('', { cause: new Error('real') }))).toBe('real');
  });

  it('bounds the walk, so a cyclic cause cannot hang the runner', () => {
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    // A cycle is legal to construct and illegal to walk; the depth cap is what makes it terminate.
    Object.defineProperty(first, 'cause', { value: second, configurable: true });
    expect(typeof reasonOf(second)).toBe('string');
    expect(reasonOf(second).length).toBeGreaterThan(0);
  });

  it('reads a thrown non-Error at the top level', () => {
    expect(reasonOf(42)).toBe('42');
  });
});

describe('kgKeyOf', () => {
  it('drops the prefix the materialiser writes and the corpus does not', () => {
    expect(kgKeyOf('spider_concert_singer.ttl')).toBe('concert_singer');
  });

  it('lower-cases, because the corpus and the archive disagree about case', () => {
    expect(kgKeyOf('spider_cre_Doc_Template_Mgt.ttl')).toBe('cre_doc_template_mgt');
    expect(kgKeyOf('cre_Doc_Template_Mgt.nt')).toBe('cre_doc_template_mgt');
  });

  it('keeps a name that only starts with the prefix word', () => {
    expect(kgKeyOf('spider_1.ttl')).toBe('1');
  });
});

describe('kgFilesIn', () => {
  it('finds graphs at the top and one directory down, which is how the archive unpacks', () => {
    const dir = dirWith({
      'spider_concert_singer.ttl': TTL,
      'nested/spider_world_1.nt': '<http://a> <http://b> <http://c> .\n',
    });
    const files = kgFilesIn(dir);
    expect([...files.keys()].sort()).toEqual(['concert_singer', 'world_1']);
    expect(files.get('concert_singer')?.format).toBe('ttl');
    expect(files.get('world_1')?.format).toBe('nt');
  });

  it('ignores a file it cannot load rather than guessing a parser for it', () => {
    const dir = dirWith({ 'spider_a.ttl': TTL, 'notes.txt': 'x', 'spider_b.owl': '<rdf/>' });
    expect([...kgFilesIn(dir).keys()]).toEqual(['a']);
  });

  it('refuses a graph that is on disk twice, naming both files', () => {
    const dir = dirWith({ 'spider_a.ttl': TTL, 'spider_A.nt': '<http://a> <http://b> <http://c> .\n' });
    expect(() => kgFilesIn(dir)).toThrow('a is on disk twice');
  });

  it('refuses an empty directory, because a board over zero graphs scores zero', () => {
    const dir = dirWith({ 'readme.md': 'nothing here' });
    expect(() => kgFilesIn(dir)).toThrow('no .ttl, .nt or .nq file');
  });

  it('refuses a path that is not a directory', () => {
    expect(() => kgFilesIn(join(tmpdir(), 'not-a-directory-4f1c'))).toThrow('is not a directory');
  });

  it('skips the metadata a zip written on macOS carries', () => {
    // `__MACOSX/` holds a resource fork beside every real file, and a fork named like the file it
    // shadows would either shadow a graph or make the directory look ambiguous.
    const dir = dirWith({
      '__MACOSX/spider_x.ttl': TTL,
      'spider_a.ttl': TTL,
      '._spider_b.ttl': 'resource fork',
    });
    mkdirSync(join(dir, '.hidden'), { recursive: true });
    writeFileSync(join(dir, '.hidden', 'spider_y.ttl'), TTL);
    expect([...kgFilesIn(dir).keys()]).toEqual(['a']);
  });
});

describe('emptyGraphs', () => {
  it('names the graphs whose file holds no triples, in a fixed order', () => {
    const files = kgFilesIn(dirWith({ 'spider_full.ttl': '<http://x> <http://y> "z" .', 'spider_hollow.ttl': '' }));
    expect(emptyGraphs(files)).toEqual(['hollow']);
  });

  it('says nothing when every graph has triples', () => {
    const files = kgFilesIn(dirWith({ 'spider_full.ttl': '<http://x> <http://y> "z" .' }));
    expect(emptyGraphs(files)).toEqual([]);
  });
});

describe('ontologyOf', () => {
  it('reads the vocabulary a generator may use, with the properties the store actually has', async () => {
    const dir = dirWith({ 'spider_concert_singer.ttl': TTL });
    const file = kgFilesIn(dir).get('concert_singer')!;
    const engine = await openKg(file);
    try {
      const schema = await ontologyOf(engine, 'concert_singer');
      expect(schema.name).toBe('concert_singer');
      expect(schema.classes).toEqual([
        'http://valuenet/ontop/concert',
        'http://valuenet/ontop/singer',
        'http://valuenet/ontop/stadium',
      ]);
      expect(schema.predicates.map((predicate) => predicate.name)).toEqual([
        'http://valuenet/ontop/concert#ref-stadium_id',
        'http://valuenet/ontop/singer#age',
        'http://valuenet/ontop/singer#name',
        'http://valuenet/ontop/stadium#name',
      ]);
    } finally {
      await engine.close();
    }
  });

  it('calls a property numeric only when the store says its object is numeric', async () => {
    // `name` holds a string and `age` an `xsd:integer`; a property whose objects are strings that
    // look like years stays a string, because that is what a generator needs to know.
    const dir = dirWith({ 'spider_concert_singer.ttl': TTL });
    const file = kgFilesIn(dir).get('concert_singer')!;
    const engine = await openKg(file);
    try {
      const schema = await ontologyOf(engine, 'concert_singer');
      const numeric = schema.predicates.filter((predicate) => predicate.numeric).map((predicate) => predicate.name);
      expect(numeric).toEqual(['http://valuenet/ontop/singer#age']);
    } finally {
      await engine.close();
    }
  });

  it('does not offer rdf:type as a property, because nothing ever writes it', async () => {
    const dir = dirWith({ 'spider_concert_singer.ttl': TTL });
    const file = kgFilesIn(dir).get('concert_singer')!;
    const engine = await openKg(file);
    try {
      const schema = await ontologyOf(engine, 'concert_singer');
      expect(schema.predicates.map((predicate) => predicate.name)).not.toContain(
        'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      );
    } finally {
      await engine.close();
    }
  });

  it('says which file would not load, and what the parser said about it', async () => {
    // The corpus is written by a tool this repository does not own, so the parser's position is the
    // only clue there is when an archive is not what its extension says.
    const dir = dirWith({ 'spider_broken.ttl': '<http://a> <http://b> "unterminated .\n' });
    const file = kgFilesIn(dir).get('broken')!;
    await expect(openKg(file)).rejects.toThrow(/did not load: /);
    await expect(openKg(file)).rejects.toThrow(/spider_broken\.ttl \(ttl, \d+ chars\)/);
  });

  it('reports the parser\'s own sentence rather than the wrapper that carries it', async () => {
    const dir = dirWith({ 'spider_broken.ttl': '<http://a> <http://b> "unterminated .\n' });
    const file = kgFilesIn(dir).get('broken')!;
    const message = await openKg(file).then(() => '', (error: Error) => error.message);
    expect(message).not.toContain('the SPARQL fixture is not valid');
  });

  it('answers an empty schema for an empty graph rather than throwing', async () => {
    const dir = dirWith({ 'spider_empty.ttl': '@prefix : <http://valuenet/ontop/> .\n' });
    const file = kgFilesIn(dir).get('empty')!;
    const engine = await openKg(file);
    try {
      expect(await ontologyOf(engine, 'empty')).toEqual({ name: 'empty', classes: [], predicates: [] });
    } finally {
      await engine.close();
    }
  });
});
