/**
 * The retry a truncated document gets, tested through its seam rather than through a store.
 *
 * `loadRepairingTruncation` is the whole of the policy — when a document is cut, when the parser's
 * sentence says so, and which error a caller sees when the repair does not work — and it takes the
 * loader as an argument. That is what makes the outcomes reachable in a test: a real Oxigraph store
 * cannot be made to fail *twice*, once for being cut and once for the cut being wrong.
 */
import { describe, expect, it } from 'vitest';
import { loadRepairingTruncation } from '../src/rdf-text.js';

const KEPT = '<http://ex/a> <http://ex/p> "1" .';
const CUT = `${KEPT}\n<http://ex/b> <http://ex/q> "2`;

describe('loadRepairingTruncation', () => {
  it('hands a document that loads straight to the loader once, and repairs nothing', () => {
    const seen: string[] = [];
    const load = (document: string): void => {
      seen.push(document);
    };
    expect(loadRepairingTruncation(KEPT, load)).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it('reports how much it dropped, and hands over the prefix', () => {
    const seen: string[] = [];
    const load = (document: string): void => {
      seen.push(document);
      if (document === CUT) throw new Error('Parser error at line 2: Unexpected end of file');
    };
    expect(loadRepairingTruncation(CUT, load)).toEqual({ text: KEPT, dropped: CUT.length - KEPT.length });
    expect(seen).toEqual([CUT, KEPT]);
  });

  it('leaves a document that fails for another reason to the caller, unread a second time', () => {
    // The distinction the whole module turns on: a document with a defect in the middle must reach
    // its caller with the parser's own sentence, and a retry would only bury it.
    const seen: string[] = [];
    const refuse = (document: string): void => {
      seen.push(document);
      throw new Error("Expected '.' or '}' but found 'foo'");
    };
    expect(() => loadRepairingTruncation(CUT, refuse)).toThrow("Expected '.' or '}' but found 'foo'");
    expect(seen).toHaveLength(1);
  });

  it('reports the first failure when there is no ended statement to keep', () => {
    const seen: string[] = [];
    const refuse = (document: string): void => {
      seen.push(document);
      throw new Error('Unexpected end of file');
    };
    expect(() => loadRepairingTruncation('<http://ex/a> <http://ex/p> "1"', refuse))
      .toThrow('Unexpected end of file');
    expect(seen).toHaveLength(1);
  });

  it('reports the whole document when the cut is cut too', () => {
    // Both attempts fail. The sentence a caller gets must be the first one: it names the file as it
    // arrived, and a second sentence about a document the caller never handed over sends its reader
    // looking for a file that does not exist.
    const seen: string[] = [];
    const refuse = (document: string): void => {
      seen.push(document);
      throw new Error(seen.length === 1 ? 'Unexpected end of file' : 'Undefined prefix "ex:"');
    };
    expect(() => loadRepairingTruncation(CUT, refuse)).toThrow('Unexpected end of file');
    expect(seen).toHaveLength(2);
  });

  it('reads a message off a plain object, which is what crosses a worker boundary', () => {
    // A rejection that crossed `postMessage` is not an `Error` any more; it is an object with a
    // `message` field. A classifier that required `instanceof Error` would call every truncation
    // arriving from the worker a defect.
    const load = (document: string): void => {
      if (document === CUT) throw Object.assign(Object.create(null) as object, { message: 'Unexpected end of input' });
    };
    expect(loadRepairingTruncation(CUT, load)?.text).toBe(KEPT);
  });

  it('reads a thrown string as its own message', () => {
    const load = (document: string): void => {
      if (document === CUT) throw 'Unexpected end of file';
    };
    expect(loadRepairingTruncation(CUT, load)?.text).toBe(KEPT);
  });

  it('treats a null rejection as a defect, because a document that fails says why', () => {
    // `typeof null` is 'object', so a reader that reached for `.message` first would throw a
    // TypeError inside the classifier and lose the original failure entirely.
    let caught: unknown = 'nothing was thrown';
    try {
      loadRepairingTruncation(CUT, () => {
        throw null;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeNull();
  });

  it('treats a rejected value with no message as a defect rather than a truncation', () => {
    const raise = (): never => {
      throw { code: 'E_PARSE' };
    };
    expect(() => loadRepairingTruncation(CUT, raise)).toThrow();
  });
});
