/**
 * The terms of a SPARQL statement that are not grammar: IRIs, prefixed names, literals, comments.
 *
 * ## Why a scan and not a regular expression
 *
 * Every offset in this package that edits a statement has to know whether the character it is
 * looking at is *text* or *string*. `<http://ex/a#b>` holds a `#`, which is a comment anywhere else;
 * `"a } b"` holds a brace that ends no group; `:singer\#age` holds a `\#` that is a separator rather
 * than an escape of the statement's structure. A rewrite that searched for `#` in the raw text would
 * cut the statement in half, and one that searched for `}` would find the end of a literal.
 *
 * Two facts make a single pass enough. A term is contiguous (a literal, an IRI, a comment, one
 * prefixed name), and no term contains the start of another: a `#` inside an IRI is inside the
 * IRI's span, so it is never reached as a comment.
 *
 * ## Why it is here and not inside the rewrite that needed it first
 *
 * `sparql-group.ts` grew the first version of this scan as a masker: it needed to blank the terms so
 * that a search for a keyword could not find one inside a literal. The vocabulary repair needs the
 * *values* — which IRI was written, in which spelling — and a second scanner that agreed with the
 * first only until one of them was edited is the shape of a defect that reads as a measurement.
 * So the scan is shared, and `masked` is derived from it: one definition of "where a term starts",
 * used by both, with `sparql-group`'s own tests as the proof that lifting it changed nothing.
 *
 * ## What is deliberately not a term
 *
 * Variables (`?x`), the keyword `a`, operators and blank nodes (`_:b`) are grammar. `_:b` is worth
 * naming: it looks like a prefixed name with the prefix `_`, and a scanner that read it as one would
 * resolve it against a namespace nobody declared and then offer to repair it.
 */

/** What a span of a statement is. */
export type SparqlTermKind = 'iri' | 'prefixed' | 'string' | 'comment';

export interface SparqlTerm {
  readonly kind: SparqlTermKind;
  /** Offset of the term's first character. */
  readonly start: number;
  /** Offset one past the term's last character. */
  readonly end: number;
  /**
   * The term's content: the characters between the angle brackets of an IRI, the literal with its
   * quotes, the prefixed name as written (escapes included), the comment without its `#`.
   */
  readonly text: string;
}

/**
 * An IRI: `<`, a scheme, and everything up to the next `>` on the same line.
 *
 * The scheme is what separates an IRI from the `<` comparison operator — `FILTER(?a < ?b)` must not
 * be read as the start of an IRI ending at the `>` of a later `>=`. The content is *not* checked
 * against `IRIREF`'s grammar: a statement that spells an IRI the grammar forbids is still a
 * statement whose braces and `#` are inside a name, and a masker that refused it would leave those
 * characters readable — which is the exact failure the mask exists to prevent.
 */
const IRI_TAIL = /^<[A-Za-z][A-Za-z0-9+.-]*:[^<>\n]*>/u;

/**
 * The characters an escape can hide: SPARQL's `PN_LOCAL_ESC` set, which is why `\#` is a separator
 * inside a name and not a comment.
 */
const NAME_ESCAPES = '_-~.!#$&*+,;=/?#@%';

/** Whether a character can appear in the local part of a prefixed name. */
function isLocalChar(char: string): boolean {
  return /[A-Za-z0-9_]|[-.~%]/u.test(char) || char.charCodeAt(0) > 0x7f;
}

/**
 * The end offset of a prefixed name starting at `from`, or `undefined` when the characters there do
 * not form one.
 *
 * The prefix is read greedily up to the `:`; an empty prefix (the default `:`) is legal and is how
 * the corpus writes every name. A name with no local part (`:` followed by a space) is not a term —
 * it is the prefix of a declaration inside a prologue, which this scan does not enter from here.
 */
function prefixedEndAt(source: string, from: number): number | undefined {
  let at = from;
  while (at < source.length) {
    const char = source[at] as string;
    if (char === ':') {
      at += 1;
      break;
    }
    // `_:b` is a blank node, and a prefix that starts with `_` is only legal as `_:` in a
    // declaration, never as a term. Reading it here would resolve a name against nothing.
    if (at === from && char === '_') return undefined;
    if (!/[A-Za-z0-9_-]/u.test(char)) return undefined;
    at += 1;
  }
  if (at >= source.length || source[at - 1] !== ':') return undefined;
  // A local part is required: `: ` alone would be a prefix declaration's left half.
  const localStart = at;
  while (at < source.length) {
    const char = source[at] as string;
    if (char === '\\' && at + 1 < source.length && NAME_ESCAPES.includes(source[at + 1] as string)) {
      at += 2;
      continue;
    }
    if (!isLocalChar(char)) break;
    at += 1;
  }
  return at > localStart ? at : undefined;
}

/**
 * Every term in the statement, in the order it appears.
 *
 * A `<` that does not begin an `IRIREF` — the comparison operator in `FILTER(?a < ?b)` — is not a
 * term, and the scan moves past it one character at a time rather than guessing an end.
 */
export function termsOf(source: string): readonly SparqlTerm[] {
  const terms: SparqlTerm[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (char === '"' || char === "'") {
      const triple = source.slice(index, index + 3) === char.repeat(3);
      const stop = char.repeat(triple ? 3 : 1);
      let at = index + stop.length;
      while (at < source.length) {
        if (source[at] === '\\') {
          at += 2;
          continue;
        }
        if (source.slice(at, at + stop.length) === stop) {
          at += stop.length;
          break;
        }
        at += 1;
      }
      terms.push({ kind: 'string', start: index, end: Math.min(at, source.length), text: source.slice(index, at) });
      index = Math.min(at, source.length);
      continue;
    }
    if (char === '<') {
      const tail = IRI_TAIL.exec(source.slice(index, index + 2048));
      if (tail !== null) {
        const end = index + tail[0].length;
        terms.push({ kind: 'iri', start: index, end, text: tail[0].slice(1, -1) });
        index = end;
        continue;
      }
      index += 1;
      continue;
    }
    if (char === '#') {
      const newline = source.indexOf('\n', index);
      const end = newline === -1 ? source.length : newline;
      terms.push({ kind: 'comment', start: index, end, text: source.slice(index + 1, end) });
      index = end;
      continue;
    }
    if (char === '_' && source[index + 1] === ':') {
      // A blank node label. It is a term of the statement, but it is not a name: nothing declares
      // it and no vocabulary holds it, so the scan steps over it rather than offering it to a
      // rewrite that would look it up against a namespace that does not exist.
      index += 2;
      while (index < source.length && /[A-Za-z0-9_.-]/u.test(source[index] as string)) index += 1;
      continue;
    }
    if (char === '\\') {
      // Outside a literal a backslash escapes one character of a name; the pair is skipped so the
      // escaped character is never read as the start of anything.
      index += 2;
      continue;
    }
    const end = prefixedEndAt(source, index);
    if (end !== undefined) {
      terms.push({ kind: 'prefixed', start: index, end, text: source.slice(index, end) });
      index = end;
      continue;
    }
    index += 1;
  }
  return terms;
}

/**
 * The statement with its terms blanked to spaces, at the same length.
 *
 * Same length so an offset found in the masked copy is an offset in the statement, and blanked
 * rather than cut so that nothing after a term moves. Newlines survive: a reader that walks the
 * masked text line by line still sees the line the statement had.
 */
export function masked(source: string): string {
  const chars = source.split('');
  for (const term of termsOf(source)) {
    for (let at = term.start; at < term.end; at += 1) {
      if (chars[at] !== '\n') chars[at] = ' ';
    }
  }
  return chars.join('');
}

/** The prefixes a statement declares, as `prefix → namespace`, keyed by the prefix text without `:`. */
export function prefixesOf(source: string): ReadonlyMap<string, string> {
  const declared = new Map<string, string>();
  const declaration = /(?<![A-Za-z0-9_-])PREFIX\s+([A-Za-z0-9_-]*):\s*<([^>]*)>/giu;
  for (const match of source.matchAll(declaration)) {
    declared.set(match[1]!.toLowerCase(), match[2]!);
  }
  return declared;
}

/**
 * Where the prologue ends: the offset of the first character after the last `PREFIX`/`BASE`
 * declaration, or 0 when the statement declares none.
 *
 * A namespace in a declaration is not a term of the query. It is spelled between angle brackets and
 * looks exactly like one, which is why the scan here is bounded by this offset rather than left to
 * a rule that would have to recognise the keyword from a distance.
 */
export function prologueEnd(source: string): number {
  const declaration = /^\s*(?:PREFIX\s+[A-Za-z0-9_-]*:\s*<[^>]*>|BASE\s*<[^>]*>)/iu;
  let at = 0;
  let rest = source;
  for (;;) {
    const match = declaration.exec(rest);
    if (match === null) break;
    at += match[0].length;
    rest = source.slice(at);
  }
  return at;
}
