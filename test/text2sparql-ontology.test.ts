/**
 * The graph description: what it must carry, and the three Turtle forms a line reader loses.
 *
 * Every assertion here is a fact that was read out of the archive rather than imagined. `wta_1` has
 * no `rdf:type` triple and uses blank nodes, `voter_1` writes `pred obj; pred obj .`, and
 * `real_estate_properties` writes a paragraph as a triple-quoted literal — and the first version of
 * this reader lost all three. A description that misses a column is a prompt that invites a query
 * naming a property that does not exist, which is exactly the failure the board's own corpus shows in
 * 130 of its 1,034 questions.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  closingQuote,
  describeOntology,
  schemaOf,
  parseTerm,
  queryName,
  readOntology,
} from '../eval/text2sparql/ontology.js';

const BASE = 'http://valuenet/ontop/';

const SINGER = `
<${BASE}singer/singer_id=1> a <${BASE}singer> ;
    <${BASE}singer#name> "Alice" ;
    <${BASE}singer#country> "France" .
<${BASE}singer/singer_id=2> a <${BASE}singer> ;
    <${BASE}singer#name> "Bob" ;
    <${BASE}singer#country> "France" .
<${BASE}concert/concert_id=1> a <${BASE}concert> ;
    <${BASE}concert#ref-stadium_id> <${BASE}stadium/stadium_id=9> ;
    <${BASE}concert#year> "2013"^^<http://www.w3.org/2001/XMLSchema#integer> .
`;

describe('closingQuote', () => {
  it('finds the quote that ends a literal, and knows an escaped one is not the end', () => {
    expect(closingQuote('"she said \\"hi\\""', 1, '"')).toBe(16);
    expect(closingQuote("'a \\' b'", 1, "'")).toBe(7);
    // A literal that is never closed has no end, and -1 says so rather than answering with the length
    // of the file: a value cut at the end of the text would be a value the graph never held.
    expect(closingQuote('"never closed', 1, '"')).toBe(-1);
  });
});

describe('parseTerm', () => {
  it('refuses the four shapes a damaged archive produces instead of inventing a value', () => {
    // The scanner normally guarantees a balanced term; these are what it hands over when the file was
    // cut or hand-edited. A reader that guessed here would put a value in the description that the
    // graph never held, and the arm would write a filter that can never match.
    expect(parseTerm('<http://broken')).toBeUndefined();
    expect(parseTerm('"""never closed')).toBeUndefined();
    expect(parseTerm('"never closed')).toBeUndefined();
    expect(parseTerm('')).toBeUndefined();
  });

  it('reads a blank node, a triple-quoted literal and a bare number', () => {
    expect(parseTerm('_:abc ')).toEqual({ kind: 'bnode', value: 'abc' });
    expect(parseTerm('"""two\nlines"""')).toEqual({ kind: 'literal', value: 'two\nlines' });
    expect(parseTerm('1.5')).toEqual({ kind: 'literal', value: '1.5' });
  });
});

describe('readOntology', () => {
  it('counts the entities of each class it can see a type for', () => {
    const ontology = readOntology(SINGER);
    // `stadium` has no `a` triple and is stated only as the object of a join, which is still a class
    // with one entity mentioned — the graph names it, and a model told otherwise writes `?x a :arena`.
    expect(ontology.classes).toEqual([
      { name: 'singer', instances: 2 },
      { name: 'concert', instances: 1 },
      { name: 'stadium', instances: 1 },
    ]);
    expect(ontology.unparsed).toBe(0);
  });

  it('spells a property the way a query has to spell it, backslash included', () => {
    const ontology = readOntology(SINGER);
    const name = ontology.properties.find((property) => property.name === 'name');
    expect(name?.owner).toBe('singer');
    expect(queryName(name!)).toBe(':singer\\#name');
    // The description is what the model is given, so the escaping has to be in the text, not only in
    // the helper: a description printing `:singer#name` teaches a query that cannot parse.
    expect(describeOntology(ontology)).toContain(':singer\\#name');
  });

  it('states where a join points, which a list of property names cannot', () => {
    const ontology = readOntology(SINGER);
    const reference = ontology.properties.find((property) => property.name === 'ref-stadium_id');
    expect(reference).toMatchObject({ owner: 'concert', kind: 'object', target: 'stadium' });
    expect(describeOntology(ontology)).toContain(':concert\\#ref-stadium_id → :stadium');
  });

  it('keeps the values a filter can use, and says how many it did not show', () => {
    const ontology = readOntology(SINGER);
    const country = ontology.properties.find((property) => property.name === 'country');
    expect(country?.values).toEqual(['France']);
    expect(country?.distinct).toBe(1);
  });

  it('reads a class from the subject when the archive states no type at all', () => {
    // `wta_1`: 21,668 lines, no `a` triple. A reader that took classes from `rdf:type` alone
    // described that graph as having none.
    const ontology = readOntology(`
<${BASE}players/player_id=1> <${BASE}players#country_code> "SUI" .
<${BASE}players/player_id=2> <${BASE}players#country_code> "CRO" .
`);
    expect(ontology.classes).toEqual([{ name: 'players', instances: 2 }]);
  });

  it('reads a predicate list joined by semicolons, which one statement per line loses', () => {
    // `voter_1`: the object of one predicate is followed by `;` and the next predicate on the next
    // line. Both columns exist in the data and one of them was invisible.
    const ontology = readOntology(`
_:row1 <${BASE}votes#ref-contestant_number> <${BASE}contestants/contestant_number=5> ;
    <${BASE}votes#state> "NJ" .
`);
    expect(ontology.properties.map((property) => `${property.owner}#${property.name}`)).toEqual([
      'votes#ref-contestant_number',
      'votes#state',
    ]);
    expect(ontology.properties[1]?.values).toEqual(['NJ']);
  });

  it('reads a triple-quoted literal that spans lines', () => {
    // `real_estate_properties`: a street address is longer than a line. The column exists; the first
    // reader dropped the whole triple and the description never mentioned `property_address`.
    const ontology = readOntology(`
<${BASE}properties/property_id=1> <${BASE}properties#property_address> """
4745 Emerson Stravenue
South Garret, IN 16772""" .
`);
    const address = ontology.properties.find((property) => property.name === 'property_address');
    expect(address?.values[0]).toContain('4745 Emerson Stravenue');
    expect(ontology.unparsed).toBe(0);
  });

  it('lets a blank-node row contribute its columns without inventing an entity', () => {
    const ontology = readOntology(`
_:edge1 <${BASE}matches#ref-loser_id> <${BASE}players/player_id=201621> .
`);
    // One entity mentioned on each side: `matches` owns the column, `players` is where the row points,
    // and neither has a `rdf:type` triple to say so.
    expect(ontology.classes).toEqual([
      { name: 'matches', instances: 0 },
      { name: 'players', instances: 1 },
    ]);
    expect(ontology.properties[0]).toMatchObject({ owner: 'matches', kind: 'object', target: 'players' });
  });

  it('counts a statement it cannot read instead of throwing, because one archive ends mid-line', () => {
    const ontology = readOntology(`${SINGER}<${BASE}broken`);
    expect(ontology.unparsed).toBe(1);
    // The rest of the file is still described: a throw here would describe `wta_1` as nothing at all.
    expect(ontology.classes.map((entry) => entry.name)).toContain('singer');
  });

  it('cuts a long value and marks the cut, so a filter cannot copy half a sentence', () => {
    const ontology = readOntology(`
<${BASE}s/s=1> <${BASE}s#text> "${'x'.repeat(60)}" .
`, { ...DEFAULT_LIMITS, valueChars: 10 });
    expect(ontology.properties[0]?.values[0]).toBe('xxxxxxxxxx…');
  });

  it('drops values rather than properties when the description does not fit', () => {
    // A property list is the query's vocabulary; the values are the filter's convenience. A budget
    // that dropped a column would silently invite a query naming a property that is not there.
    const lines: string[] = [];
    for (let index = 1; index <= 40; index += 1) {
      lines.push(`<${BASE}s/s=${String(index)}> <${BASE}s#c${String(index)}> "value${String(index)}" .`);
    }
    const ontology = readOntology(lines.join('\n'), { valuesPerProperty: 3, valueChars: 24, maxChars: 1_200 });
    expect(ontology.truncated).toBe(true);
    expect(ontology.properties).toHaveLength(40);
    expect(ontology.properties.some((property) => property.values.length === 0)).toBe(true);
    const block = describeOntology(ontology);
    expect(block.length).toBeLessThanOrEqual(1_200);
    expect(block).toContain('Some example values were left out');
  });

  it('is deterministic, because the cache key hashes what was sent', () => {
    // Two runs of the same arm on the same graph must be the same request. A description built from a
    // Map's iteration order or a Set's insertion order is stable within a process and not across two,
    // and the symptom would be a store that never hits.
    const first = describeOntology(readOntology(SINGER));
    const second = describeOntology(readOntology(SINGER));
    expect(first).toBe(second);
  });

  it('reads the three literal forms a dump uses for text: escaped quotes, bare numbers, comments', () => {
    // A literal may contain the quote that delimits it, a number may be written without quotes, and a
    // dump may carry comments. Each is one line of Turtle and each was a way the reader could lose a
    // column, so all three are in one fixture where a failure names which form broke.
    const ontology = readOntology(`
# exported from the ontology, do not edit
<${BASE}s/s=1> <${BASE}s#quote> "she said \\"hi\\"" .
<${BASE}s/s=1> <${BASE}s#score> 1.5 .
<${BASE}s/s=2> <${BASE}s#score> 42 .
`);
    expect(ontology.unparsed).toBe(0);
    expect(ontology.properties.find((property) => property.name === 'quote')?.values).toEqual(['she said "hi"']);
    expect(ontology.properties.find((property) => property.name === 'score')?.values).toEqual(['1.5', '42']);
  });

  it('counts a statement with no subject and a fragment with no predicate as unreadable', () => {
    // Two different damaged lines: one is not a statement at all, the other is a statement whose
    // predicate cannot be parsed. Both are counted, and neither stops the rest of the file.
    const ontology = readOntology(`
not a statement at all .
<${BASE}s/s=1> ?predicate "x" .
<${BASE}s/s=2> <${BASE}s#name> "Bob" .
`);
    expect(ontology.unparsed).toBe(2);
    expect(ontology.properties.map((property) => property.name)).toEqual(['name']);
  });

  it('counts a fragment whose object cannot be read, and does not guess whether it was a literal', () => {
    // The last line of a truncated archive is exactly this shape. The statement is unreadable, so the
    // fragment contributes nothing: calling it a literal would print `(literal)` for a column that is
    // an object property, and the reading would rather lose one column than invent its kind.
    const ontology = readOntology('<${BASE}s/s=1> <${BASE}s#text> """a paragraph that never ends .'.replaceAll('${BASE}', BASE));
    expect(ontology.unparsed).toBe(1);
    expect(ontology.properties).toEqual([]);
  });

  it('ignores names outside the ontology, because a description of every namespace is not this graph', () => {
    const ontology = readOntology(`
<http://other.example/thing/1> <http://other.example/thing#name> "elsewhere" .
<${BASE}s/s=1> <${BASE}s> "a class IRI where a property belongs" .
<${BASE}s/s=1> <http://other.example/thing#name> "foreign" .
`);
    // Nothing here is a class or a column of this graph: the subject is under another namespace and
    // the two predicates are not `class#name` under the base, so they are skipped rather than
    // described as `:other` — which would invite a query naming a prefix the graph does not have.
    expect(ontology.classes).toEqual([{ name: 's', instances: 1 }]);
    expect(ontology.properties).toEqual([]);
  });

  it('keeps a property that is seen once as an object and once as a literal as the first shape', () => {
    const ontology = readOntology(`
<${BASE}s/s=1> <${BASE}s#ref-x> <${BASE}x/x_id=1> .
<${BASE}s/s=2> <${BASE}s#ref-x> "a literal in a graph that disagrees with itself" .
<${BASE}s/s=3> <${BASE}s#other> "one" .
<${BASE}s/s=4> <${BASE}s#other> <${BASE}x/x_id=2> .
`);
    const refX = ontology.properties.find((property) => property.name === 'ref-x');
    // The first shape decides the kind, and the value list keeps showing targets: a description that
    // switched kind halfway would print `(literal)` for a join the graph actually holds.
    expect(refX).toMatchObject({ kind: 'object', target: 'x' });
    const other = ontology.properties.find((property) => property.name === 'other');
    expect(other).toMatchObject({ kind: 'data' });
    expect(other?.values).toEqual(['one']);
  });

  it('names a target it cannot type rather than dropping the join', () => {
    const ontology = readOntology(`<${BASE}s/s=1> <${BASE}s#ref-class> <${BASE}singer> .`);
    const reference = ontology.properties.find((property) => property.name === 'ref-class');
    expect(reference).toMatchObject({ kind: 'object' });
    expect(reference?.target).toBeUndefined();
    expect(describeOntology(ontology)).toContain(':s\\#ref-class → an entity of another class');
  });

  it('stops at three values per property, and says how many it saw', () => {
    const ontology = readOntology(`
<${BASE}s/s=1> <${BASE}s#c> "a" .
<${BASE}s/s=2> <${BASE}s#c> "b" .
<${BASE}s/s=3> <${BASE}s#c> "c" .
<${BASE}s/s=4> <${BASE}s#c> "d" .
<${BASE}s/s=5> <${BASE}s#c> "a" .
`);
    const column = ontology.properties.find((property) => property.name === 'c');
    expect(column?.values).toEqual(['a', 'b', 'c']);
    expect(column?.distinct).toBe(4);
    expect(describeOntology(ontology)).toContain('1 more distinct');
  });

  it('stops trimming when no value is left, even if the block is still over budget', () => {
    // A budget smaller than the property list cannot be met without dropping a column, and a
    // description that dropped one would be worse than one that is long: the loop ends, and the block
    // still says it was trimmed.
    const lines: string[] = [];
    for (let index = 1; index <= 30; index += 1) {
      lines.push(`<${BASE}s/s=${String(index)}> <${BASE}s#column${String(index)}> "v" .`);
    }
    const ontology = readOntology(lines.join('\n'), { valuesPerProperty: 1, valueChars: 8, maxChars: 60 });
    expect(ontology.properties).toHaveLength(30);
    expect(ontology.properties.every((property) => property.values.length === 0)).toBe(true);
    expect(ontology.truncated).toBe(true);
  });

  it('reads a type whose object is not an IRI, and leaves the entity uncounted', () => {
    const ontology = readOntology(`
<${BASE}s/s=1> a "not a class" .
<${BASE}s/s=2> <${BASE}s#name> "Bob" .
`);
    expect(ontology.classes).toEqual([{ name: 's', instances: 1 }]);
  });

  it('decodes the escapes a literal carries and drops the one that is not text', () => {
    const ontology = readOntology(`
<${BASE}s/s=1> <${BASE}s#text> "one\\ttwo" .
<${BASE}s/s=1> <${BASE}s#more> "a\\rb" .
<${BASE}s/s=1> <${BASE}s#quote> "a\\"b" .
`);
    expect(ontology.properties.find((property) => property.name === 'text')?.values).toEqual(['one\ttwo']);
    expect(ontology.properties.find((property) => property.name === 'more')?.values).toEqual(['ab']);
    expect(ontology.properties.find((property) => property.name === 'quote')?.values).toEqual(['a"b']);
  });

  it('describes an empty graph as having no classes rather than as an error', () => {
    const ontology = readOntology('');
    expect(ontology.classes).toEqual([]);
    expect(describeOntology(ontology)).toContain('(none stated)');
  });
});

describe('schemaOf — the translation into the product\'s type', () => {
  it('states a join as two classes, a literal property as its values, and sorts the result', () => {
    // The three translations, each on the case that decides it: an object property with a known target
    // (the direction), one without (unknown is not a guess), a data property with values (what a filter
    // reads), and one with none (nothing to say). Written in reverse order so the sort has to move
    // something: a prompt is hashed, and two reads of one file must send the same bytes.
    const schema = schemaOf(
      {
        classes: [{ name: 'singer', instances: 2 }],
        properties: [
          { owner: 'singer', name: 'zname', kind: 'data', values: ['Alice'], distinct: 1 },
          { owner: 'singer', name: 'ref-concert', kind: 'object', target: 'concert', values: [], distinct: 1 },
          { owner: 'singer', name: 'no-values', kind: 'data', values: [], distinct: 0 },
          { owner: 'singer', name: 'ref-dangling', kind: 'object', values: [], distinct: 1 },
          // A second `zname`, so the comparator's equal branch is reachable: a sort is stable, and a
          // comparator that never says "equal" would reorder two properties that share a name.
          { owner: 'singer', name: 'zname', kind: 'data', values: ['Bob'], distinct: 1 },
        ],
      },
      'concert_singer',
    );
    expect(schema.classes).toEqual([`${BASE}singer`]);
    expect(schema.predicates.map((predicate) => predicate.name)).toEqual([
      `${BASE}singer#no-values`,
      `${BASE}singer#ref-concert`,
      `${BASE}singer#ref-dangling`,
      `${BASE}singer#zname`,
      `${BASE}singer#zname`,
    ]);
    const byName = new Map(schema.predicates.map((predicate) => [predicate.name.split('#')[1]!, predicate]));
    expect(byName.get('ref-concert')?.to).toEqual([`${BASE}concert`]);
    expect(byName.get('ref-dangling')?.to).toBeUndefined();
    // Position, not name: the fixture carries two `zname` properties on purpose, and a map keyed by
    // name would answer with the last one.
    expect(schema.predicates[3]?.values).toEqual(['Alice']);
    expect(byName.get('no-values')?.values).toBeUndefined();
    expect(schema.predicates[3]?.numeric).toBe(false);
  });
});
