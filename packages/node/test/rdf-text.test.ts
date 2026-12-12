/**
 * A document whose last statement never ended, and the two questions that follow from it.
 *
 * The archive this repository is measured on holds one graph that is truncated mid-IRI: 2,228,224
 * characters ending in `<http://valuenet/ontop/matches#` and no more. The parser is right to refuse
 * it — a Turtle document that stops inside a term is not a Turtle document — and the harness was
 * wrong to treat that refusal as "this graph cannot be read", because every statement before the cut
 * is a statement. Sixty-two of the thousand and thirty-four questions live on that graph, so the
 * refusal cost six percent of the board rather than one row.
 *
 * Two functions, and they are separate on purpose. `isTruncation` reads the parser's sentence and
 * answers whether the document ran out; `truncatedTails` finds the places it may be cut
 * statement. A caller that folded them into one would have to decide what to do when the parser says
 * "end of file" and the document has no ended statement to fall back to, and the only honest answer
 * there is to report the parser's sentence unchanged.
 */
import { describe, expect, it } from 'vitest';
import { isTruncation, truncatedTails } from '../src/rdf-text.js';

describe('isTruncation', () => {
  it('recognises the end-of-file sentence an RDF parser writes for a cut document', () => {
    // The exact sentence the archive produced, from Oxigraph through the worker.
    expect(isTruncation('Parser error at line 21668 between columns 95 and 107: Unexpected end of file'))
      .toBe(true);
  });

  it('recognises the other spelling of the same fact', () => {
    // n3 says "input", Oxigraph says "file", and a loader that only knew one of them would repair
    // the document under one parser and refuse it under the other.
    expect(isTruncation('Unexpected end of input')).toBe(true);
    expect(isTruncation('unexpected EOF')).toBe(true);
  });

  it('does not call a syntax error a truncation', () => {
    // The distinction decides whether a document is cut or wrong, and repairing a wrong document
    // would report a clean load for a file that has a real defect in the middle of it.
    expect(isTruncation("Expected '.' or '}' but found 'foo'")).toBe(false);
    expect(isTruncation('Parser error at line 3: Undefined prefix "ont:"')).toBe(false);
    expect(isTruncation('')).toBe(false);
  });
});

describe('truncatedTails', () => {
  it('keeps every statement that ended and drops only the one that did not', () => {
    const document = [
      '<http://ex/a> <http://ex/p> "201495"^^<http://www.w3.org/2001/XMLSchema#integer> .',
      '<http://ex/b> <http://ex/q> "201662"^^<http://www.w3.org/2001/XMLSchema#integer> .',
      '_:82eb <http://ex/r> "201493"^^<http://www.w',
    ].join('\n');
    const [cut] = truncatedTails(document);
    expect(cut?.text).toBe([
      '<http://ex/a> <http://ex/p> "201495"^^<http://www.w3.org/2001/XMLSchema#integer> .',
      '<http://ex/b> <http://ex/q> "201662"^^<http://www.w3.org/2001/XMLSchema#integer> .',
    ].join('\n'));
    expect(cut?.dropped).toBe(document.length - cut!.text.length);
  });

  it('offers a shorter candidate when the file ends on a full stop inside an IRI', () => {
    // The archive's shape, and the case that made one candidate into a list. The last line ends
    // `<http://www.` — a full stop, but not a statement's. A rule that stopped at "the line ends with
    // a full stop" cut nothing here and reported the graph unreadable, which is the failure this
    // module exists to remove. Only the parser can say which prefix is a document.
    const document = [
      '<http://ex/a> <http://ex/p> "1" .',
      '<http://ex/b> <http://ex/q> "201493"^^<http://www.',
    ].join('\n');
    const tails = truncatedTails(document);
    expect(tails.map((tail) => tail.text)).toEqual(['<http://ex/a> <http://ex/p> "1" .']);
    expect(tails[0]?.dropped).toBe(document.length - tails[0]!.text.length);
  });

  it('drops a statement cut inside a string literal as well', () => {
    // The cut is not always inside an IRI. A `;` chain that stopped after `"Par` has the same shape
    // and the same repair, and a rule that looked for an unterminated `<` would miss it.
    const document = '<http://ex/a> <http://ex/p> "whole" .\n<http://ex/a> <http://ex/q> "Par';
    expect(truncatedTails(document)[0]?.text).toBe('<http://ex/a> <http://ex/p> "whole" .');
  });

  it('offers nothing when the document already ends on a statement', () => {
    // A complete document that fails to parse is wrong, not cut, and the caller has to keep the
    // parser's own sentence. A candidate here would hide a defect behind a plausible repair.
    expect(truncatedTails('<http://ex/a> <http://ex/p> "x" .')).toEqual([]);
    expect(truncatedTails('<http://ex/a> <http://ex/p> "x" .\n')).toEqual([]);
  });

  it('offers nothing when no statement ended at all', () => {
    // Nothing to keep: cutting here would load an empty graph and score every question on it as a
    // wrong answer, which is worse than saying the document could not be read.
    expect(truncatedTails('<http://ex/a> <http://ex/p> "x"')).toEqual([]);
    expect(truncatedTails('')).toEqual([]);
    expect(truncatedTails('\n\n')).toEqual([]);
  });

  it('offers the last ended statement first, then shorter ones, all strictly shorter than the file', () => {
    const document = [
      '<http://ex/a> <http://ex/p> "1" .',
      '<http://ex/b> <http://ex/q> "2" .',
      '<http://ex/c> <http://ex/r> "3',
    ].join('\n');
    const tails = truncatedTails(document);
    expect(tails.map((tail) => tail.text.split('\n').length)).toEqual([2, 1]);
    for (const tail of tails) {
      expect(tail.dropped).toBeGreaterThan(0);
      expect(tail.text.length).toBeLessThan(document.length);
    }
  });

  it('stops at the limit it is given, so a pathological file cannot become twenty thousand parses', () => {
    const document = Array.from({ length: 20 }, (_, index) => `<http://ex/${String(index)}> <http://ex/p> "v" .`)
      .concat('<http://ex/last> <http://ex/p> "v')
      .join('\n');
    expect(truncatedTails(document)).toHaveLength(8);
    expect(truncatedTails(document, 2)).toHaveLength(2);
  });

  it('cuts at the last ended statement even when the cut statement spans several lines', () => {
    // Turtle allows a `;` chain across lines, so "the last line" is not "the last statement".
    const document = [
      '@prefix ex: <http://ex/> .',
      'ex:a ex:p "1" ;',
      '  ex:q "2" .',
      'ex:b ex:r "3" ;',
      '  ex:s "4"',
    ].join('\n');
    expect(truncatedTails(document)[0]?.text).toBe([
      '@prefix ex: <http://ex/> .',
      'ex:a ex:p "1" ;',
      '  ex:q "2" .',
    ].join('\n'));
  });

  it('ignores trailing blank lines when deciding what ended last', () => {
    const document = '<http://ex/a> <http://ex/p> "x" .\n<http://ex/b> <http://ex/q> "y"\n\n\n';
    expect(truncatedTails(document)[0]?.text).toBe('<http://ex/a> <http://ex/p> "x" .');
  });
});
