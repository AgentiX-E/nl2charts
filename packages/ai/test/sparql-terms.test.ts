/**
 * The scan that every SPARQL rewrite in this package reads a statement through.
 *
 * Each case is a character that means something different inside and outside a term: a `#` that is
 * a comment here and a fragment there, a `{` that opens a group here and sits inside a name there, a
 * `\#` that is an escaped separator rather than an escape of the statement's structure. A scan that
 * confused the two would cut a statement at a comment that does not start, or find the end of a
 * group inside a literal.
 */
import { describe, expect, it } from 'vitest';
import { masked, prefixesOf, prologueEnd, termsOf } from '../src/sparql-terms.js';

/** The scan as a compact list, which is what a failure should print rather than offsets. */
function kinds(source: string): string[] {
  return termsOf(source).map((term) => `${term.kind}:${term.text}`);
}

describe('termsOf', () => {
  it('reads an IRI as one term and keeps the fragment that looks like a comment', () => {
    expect(kinds('?a <http://ex/a#b> ?y')).toEqual(['iri:http://ex/a#b']);
  });

  it('reads a literal as one term however much of the statement it holds', () => {
    expect(kinds('?a :name "a } # b" ; :note \'x\''))
      .toEqual(['prefixed::name', 'string:"a } # b"', 'prefixed::note', "string:'x'"]);
    expect(kinds('?a :note """a # } b"""')).toEqual(['prefixed::note', 'string:"""a # } b"""']);
  });

  it('does not end a literal at an escaped quote', () => {
    expect(kinds('?a :name "he said \\"hi\\" # no"')).toEqual(['prefixed::name', 'string:"he said \\"hi\\" # no"']);
  });

  it('reads `\\#` in a prefixed name as part of the name, not as a comment', () => {
    expect(kinds('?singer :singer\\#country ?country')).toEqual(['prefixed::singer\\#country']);
  });

  it('reads a comment to the end of its line and stops there', () => {
    expect(termsOf('?a ?p ?y # a } in a comment\n ?b ?q ?z').map((term) => term.kind)).toEqual(['comment']);
    expect(termsOf('#only\n').map((term) => term.text)).toEqual(['only']);
  });

  it('does not read the `<` operator as the start of an IRI', () => {
    expect(kinds('FILTER(?age < 40)')).toEqual([]);
    expect(kinds('FILTER(?a < ?b && ?c >= ?d)')).toEqual([]);
  });

  it('does not read a blank node as a prefixed name with the prefix `_`', () => {
    expect(kinds('_:b :p ?o')).toEqual(['prefixed::p']);
  });

  it('reads a name that is only local (`:concert`) and one with a prefix (`pp:x`)', () => {
    expect(kinds('?x a :concert . ?y a pp:x')).toEqual(['prefixed::concert', 'prefixed:pp:x']);
  });

  it('does not read a prefix declaration`s left half as a term', () => {
    // `c:` alone has no local part, so the `<…>` after it is the only term on the line.
    expect(kinds('PREFIX c: <http://ex/>')).toEqual(['iri:http://ex/']);
  });
});

describe('prefixesOf', () => {
  it('reads the default prefix, named prefixes and the `prefix` keyword in either case', () => {
    const declared = prefixesOf('PREFIX : <http://ex/default#> prefix c: <http://ex/c#> BASE <http://ex/>');
    expect([...declared.entries()]).toEqual([
      ['', 'http://ex/default#'],
      ['c', 'http://ex/c#'],
    ]);
  });

  it('returns nothing for a statement that declares nothing', () => {
    expect(prefixesOf('SELECT ?x WHERE { ?x ?p ?o }').size).toBe(0);
  });
});

describe('prologueEnd', () => {
  it('ends after the last declaration, and at zero when there is none', () => {
    const source = 'PREFIX c: <http://ex/c#> PREFIX s: <http://ex/s#>\nSELECT ?x WHERE { ?x ?p ?o }';
    expect(source.slice(prologueEnd(source))).toBe('\nSELECT ?x WHERE { ?x ?p ?o }');
    expect(prologueEnd('SELECT ?x WHERE { ?x ?p ?o }')).toBe(0);
  });

  it('does not read a BASE after the prologue as part of it', () => {
    expect(prologueEnd('SELECT ?x WHERE { ?x ?p ?o } BASE <http://ex/>')).toBe(0);
  });
});

describe('masked', () => {
  it('keeps the statement`s length and its line breaks', () => {
    const source = 'SELECT ?x\nWHERE { ?x :name "a # b" . # trailing }\n}';
    const blank = masked(source);
    expect(blank).toHaveLength(source.length);
    expect(blank.split('\n')).toHaveLength(3);
  });

  it('leaves no keyword of a term readable', () => {
    const blank = masked('?a :note "GROUP BY ?x" ; <http://ex/a#GROUP> ?y');
    expect(blank).not.toMatch(/GROUP/u);
  });

  it('keeps the grammar, so a brace outside a term still reads as one', () => {
    expect(masked('{ ?a :p "}" } {').replace(/\s/gu, '')).toBe('{?a}{');
  });
});

describe('a backslash outside a literal', () => {
  it('skips the escaped character and keeps scanning the statement', () => {
    expect(kinds('?s :name \\x _:b')).toEqual(['prefixed::name']);
  });
});
