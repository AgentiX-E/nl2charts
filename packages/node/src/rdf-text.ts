/**
 * A document that stops in the middle of a statement, and what is left of it.
 *
 * ## The reading that made this module
 *
 * `Spider4SPARQL`'s materialised archive holds one graph — `wta_1` — that is 2,228,224 characters
 * long and ends inside an IRI. The cut is in the archive itself, not in a download: the file's
 * timestamp is the release's, and its last 300 characters end
 * `<http://valuenet/ontop/matches#loser_id> "201493"^^<http://www`. The parser refuses the whole
 * document, correctly, and the harness counted the refusal as "this graph cannot be read".
 *
 * That accounting error was expensive and invisible: **62 of the 1,034 questions** live on that
 * graph, so six percent of the board was never scored — not wrong, not right, absent. A board with a
 * silent six-percent hole reads as a complete board, and every plan built on it inherits the hole.
 *
 * ## Why cutting is the honest repair here and not a cover-up
 *
 * The parser's complaint is not "this document is malformed" but "this document is not finished".
 * Those are different facts and they have different repairs. A malformed document has a defect in
 * the middle and no amount of cutting will fix it; an unfinished one has a complete prefix and a
 * missing tail. Cutting at the last statement that ended recovers exactly the complete prefix and
 * discards exactly the part that was never a statement, so nothing that was read is thrown away and
 * nothing that was absent is invented.
 *
 * The rule is stated rather than assumed: `isTruncation` decides from the parser's own sentence,
 * and only a sentence that names the end of the input qualifies. A document that fails for any other
 * reason is returned to its caller with the parser's words intact, because that caller needs to see
 * the defect.
 *
 * ## What this is not
 *
 * It is not a repair of the archive. The graph still has fewer triples than its author wrote, and a
 * question whose answer needs one of them will be answered wrongly however the document is loaded.
 * The count travels with the cut (`dropped`) so a reading can say how much was not read, and the
 * loader that uses it says so in its log — the difference between "this graph is complete" and "this
 * graph is complete up to character 2,228,160" is the difference between a claim and a measurement.
 */

/**
 * The sentences a parser writes when it reached the end of a document that was not finished.
 *
 * Oxigraph says "Unexpected end of file", n3 says "Unexpected end of input", and both are matched
 * case-insensitively because the first letter of a parser message is a style choice. Nothing else
 * qualifies: "Expected '.' or '}'" is a document that continues and is wrong, and cutting it would
 * report a clean load for a file whose next line is the defect.
 */
const TRUNCATED = /unexpected\s+(?:end\s+of\s+(?:file|input)|eof)/iu;

/** Whether one parser sentence means "the document ran out" rather than "the document is wrong". */
export function isTruncation(reason: string): boolean {
  return TRUNCATED.test(reason);
}

/**
 * The message a rejected value carries, or nothing.
 *
 * Three shapes reach this function and they are all real: a parser in this process throws an
 * `Error`; a rejection that crossed a worker boundary is a plain object with a `message` field; and
 * a WASM binding that failed to initialise has been seen to reject with a bare string. A classifier
 * that required `instanceof Error` would call the second and third "not a truncation" and refuse a
 * document it could have read.
 */
function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error === null || typeof error !== 'object') return '';
  const message: unknown = (error as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
}


/**
 * Every place a document could be cut, longest first, or none when there is nowhere to cut.
 *
 * ## Why a list and not one place
 *
 * Whether a `.` ends a statement is not decidable from the text, and the archive proves it: the
 * graph that made this module necessary ends
 *
 *     … <http://valuenet/ontop/matches#loser_id> "201493"^^<http://www
 *
 * and the line's last character is a `.` — inside the IRI. A rule that took "the line ends with a
 * full stop" as "the statement ended" would cut nothing and report the document unreadable, which is
 * exactly the failure this module exists to remove. A rule with a list of characters that may not
 * precede a full stop would work for this file and be wrong for the next one, because `"abc".` and
 * `<http://ex/>.` are legal Turtle.
 *
 * Only the parser knows which prefix is a document. So the text layer offers candidates — every
 * position where a full stop ends a line, longest first — and the caller gives each to the parser
 * until one loads. The candidates are ordered and bounded: ordered so the longest readable prefix
 * wins (the fewest statements are lost), bounded so a pathological file cannot turn one refusal into
 * twenty thousand parses.
 *
 * The count travels with each candidate, so a reading can say how much was not read. That is the
 * difference between "this graph is complete" and "this graph is complete up to character 2,228,160",
 * and only one of those is a measurement.
 */
export interface TailCut {
  /** The document with every statement that ended, and no part of the one that did not. */
  readonly text: string;
  /** Characters removed from the end. Published so a reader can see how much of the file is gone. */
  readonly dropped: number;
}

/** How many cut points to offer. A refusal costs one parse each, and the answer is in the first few. */
const CANDIDATES = 8;

export function truncatedTails(document: string, limit = CANDIDATES): TailCut[] {
  const lines = document.split('\n');
  const tails: TailCut[] = [];
  for (let index = lines.length - 1; index >= 0 && tails.length < limit; index -= 1) {
    // The index is inside the array by construction, so the element exists; `?? ''` here would be a
    // branch no input can reach, and an unreachable branch is a claim of coverage nobody measured.
    if (!lines[index]!.trimEnd().endsWith('.')) continue;
    const text = lines.slice(0, index + 1).join('\n');
    // Ending on a statement means there is nothing unfinished to drop, and a candidate that only
    // removed whitespace would be a repair reported for a document this module cannot explain.
    if (text.trimEnd() === document.trimEnd()) continue;
    tails.push({ text, dropped: document.length - text.length });
  }
  return tails;
}

/**
 * Load a document, retrying once without its unfinished tail when the parser says it ran out.
 *
 * The loader is an argument rather than a store, and that is the whole design. The policy has four
 * outcomes — loaded, cut and loaded, refused as a defect, refused twice — and only a caller that can
 * choose the loader can reach all four in a test: a real store cannot be made to reject a document
 * for being cut and then reject the cut as well.
 *
 * **The first failure is the one reported.** If the prefix does not load either, the caller gets the
 * sentence about the document it actually handed over; a second sentence about a document that only
 * existed inside this function would send its reader looking for a file that does not exist.
 *
 * A document is only retried when the parser named the end of the input. Everything else is a
 * defect in the middle, where a cut would silently drop the part after it and report a clean load.
 */
export function loadRepairingTruncation(
  document: string,
  load: (document: string) => void,
): TailCut | undefined {
  try {
    load(document);
    return undefined;
  } catch (error) {
    if (!isTruncation(messageOf(error))) throw error;
    const tails = truncatedTails(document);
    // No candidate is a different answer from a failed candidate, and both keep the first error:
    // a document with no ended statement has nowhere to cut, and one whose prefixes all fail has no
    // prefix that loads — in either case the sentence about the file as it arrived is the true one.
    if (tails.length === 0) throw error;
    for (const tail of tails) {
      try {
        load(tail.text);
        return tail;
      } catch {
        // The parser rejected this prefix too; the next candidate is a shorter one.
      }
    }
    throw error;
  }
}
