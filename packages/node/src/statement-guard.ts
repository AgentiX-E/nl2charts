/**
 * Read-only statement guard for the graph engines.
 *
 * This is a lexer, not a regular expression. The first version matched keywords against the whole
 * text and blanked strings and `<...>` IRIs first; it refused four legitimate queries because a
 * substring test cannot tell these apart:
 *
 * | written | is | the substring test said |
 * |---|---|---|
 * | `PREFIX ex: <…> SELECT …` | a declared-prefix query | `unclassified-statement` |
 * | `?s ex:p ?o ; ex:q ?r` | one group graph pattern | `multiple-statements` |
 * | `ex:delete` | a prefixed name | `banned word: delete` |
 * | `?add` | a variable | `banned word: add` |
 *
 * Each row is a query a caller writes. The fix is not a wider allow-list — an allow-list of
 * statements is unbounded, while the token classes are eight. So the text is tokenised, and every
 * decision below reads token classes and bracket depth rather than characters.
 *
 * The guard is deliberately conservative in one direction: it refuses `EXPLAIN` and `PROFILE`,
 * which are read-only, because each can reach a planner this port does not model. `CALL` used to be
 * in that list, and the word is two statements: a procedure call (which can write) and a subquery
 * (which reads). Measured against the released CypherBench test set, the ban refused 31 of 270
 * questions — one in nine — before the engine ever saw them. A refusal is a refusal, not a rewrite;
 * nothing here edits the statement.
 */

/** The dialects the guard understands; a statement is inspected against one of them. */
export type GraphDialect = 'sparql' | 'cypher';

/** A named refusal: the reason is required, so a caller never has to guess from `undefined`. */
export interface GraphRefusal {
  readonly ok: false;
  readonly reason: 'empty-statement' | 'banned-keyword' | 'unclassified-statement';
  readonly detail?: string;
}

/** The verdict on one statement: either it is a read, or it is refused for a named reason. */
export type GraphVerdict = { readonly ok: true } | GraphRefusal;

const SPARQL_READ_HEADS = new Set(['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE']);
// `CALL` is here for `CALL { … }` only. A procedure call is refused earlier, by the banned word,
// because that check runs before the head is classified: `CALL db.labels()` never reaches this set
// and `CALL { … }` never matches the ban. One word, two statements, two different answers.
const CYPHER_READ_HEADS = new Set(['MATCH', 'OPTIONAL', 'UNWIND', 'WITH', 'RETURN', 'CALL']);
const SPARQL_WRITE_WORDS = new Set(['INSERT', 'DELETE', 'CLEAR', 'DROP', 'CREATE', 'COPY', 'MOVE', 'ADD', 'LOAD']);
const CYPHER_WRITE_WORDS = new Set(['CREATE', 'MERGE', 'DELETE', 'DETACH', 'SET', 'REMOVE', 'DROP', 'CALL', 'FOREACH', 'LOAD']);

/**
 * The token classes the guard distinguishes.
 *
 * `prefixed` covers both `ex:local` and the default-prefix form `:local`; `quoted` is a Cypher
 * backtick identifier; `variable` is `?x`, `$x` or a Cypher `$param`. A keyword can only be a
 * `word`, which is what makes `ex:delete` and `?add` stop firing.
 */
type TokenKind = 'word' | 'quoted' | 'prefixed' | 'variable' | 'iri' | 'string' | 'number' | 'punct';

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  /** Offset of the first character, so adjacency (`n.set`) is observable. */
  readonly at: number;
  /** Offset one past the last character. */
  readonly end: number;
}

/** One token as the lexer produces it, readable by an adapter that checks its own limits. */
export type GraphToken = Token;

/**
 * The lexer itself.
 *
 * Exposed for the same reason `inspectGraphStatement` reads token classes rather than characters:
 * a dialect adapter that needs to know whether a word is a keyword or a label must not write a
 * second scanner and disagree with this one. `cypher-limits` is the only caller.
 */
export function tokenizeGraphStatement(query: string, dialect: GraphDialect): readonly GraphToken[] {
  return tokenize(query, dialect);
}

const SPACE = /\s/;
const NAME_START = /[A-Za-z_]/;
const NAME_PART = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;
/** Characters an IRIREF may not contain (SPARQL 1.1 §19.8), plus the space class. */
const IRI_STOP = new Set(['<', '>', '"', '{', '}', '|', '^', '`']);

function isNameStart(char: string | undefined): boolean {
  return char !== undefined && NAME_START.test(char);
}

function scanName(src: string, start: number): number {
  let index = start + 1;
  while (index < src.length && NAME_PART.test(src.charAt(index))) index += 1;
  return index;
}

/** End offset of the line comment starting at `start`, excluding the newline. */
function endOfLine(src: string, start: number): number {
  const newline = src.indexOf('\n', start);
  return newline < 0 ? src.length : newline;
}

/** End offset of the block comment starting at `start`; an unterminated one consumes the rest. */
function endOfBlock(src: string, start: number): number {
  const close = src.indexOf('*/', start + 2);
  return close < 0 ? src.length : close + 2;
}

/** End offset of a quoted run. Escaped characters do not close it; an unterminated run ends at source end. */
function endOfQuoted(src: string, start: number, quote: string): number {
  const delimiter = src.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  let index = start + delimiter.length;
  while (index < src.length) {
    if (src.charAt(index) === '\\') {
      index += 2;
      continue;
    }
    if (src.startsWith(delimiter, index)) return index + delimiter.length;
    index += 1;
  }
  return src.length;
}

/** End offset of `<...>`, or `-1` when this `<` is a comparison operator rather than an IRI. */
function endOfIri(src: string, start: number): number {
  let index = start + 1;
  while (index < src.length) {
    const char = src.charAt(index);
    if (char === '>') return index + 1;
    if (SPACE.test(char) || IRI_STOP.has(char)) return -1;
    index += 1;
  }
  return -1;
}

/**
 * End offset of a prefixed name at `start`, or `-1`.
 *
 * A name run followed by `:` is a prefix; the local part then runs until whitespace, punctuation
 * that cannot appear in a PN_LOCAL, or a trailing dot. The default prefix `:local` has no name run.
 */
function endOfPrefixed(src: string, start: number): number {
  let index = start;
  if (src.charAt(index) !== ':') {
    // The caller only reaches here on a name start or a colon, so the run is always a name.
    index = scanName(src, start);
    if (src.charAt(index) !== ':') return -1;
  }
  index += 1;
  let trailing = index;
  while (index < src.length) {
    const char = src.charAt(index);
    if (char === '.') {
      index += 1;
      if (NAME_PART.test(src.charAt(index))) trailing = index + 1;
      continue;
    }
    if (NAME_PART.test(char) || char === '-' || char === '%' || char === '\\') {
      index += 1;
      trailing = index;
      continue;
    }
    break;
  }
  return index === start + 1 && src.charAt(start) === ':' ? index : Math.max(trailing, index);
}

function tokenize(src: string, dialect: GraphDialect): Token[] {
  const tokens: Token[] = [];
  const push = (kind: TokenKind, at: number, end: number): void => {
    tokens.push({ kind, text: src.slice(at, end), at, end });
  };
  let index = 0;
  while (index < src.length) {
    const char = src.charAt(index);
    if (SPACE.test(char)) {
      index += 1;
      continue;
    }
    if (dialect === 'sparql' && char === '#') {
      index = endOfLine(src, index);
      continue;
    }
    if (dialect === 'cypher' && char === '/' && src.charAt(index + 1) === '/') {
      index = endOfLine(src, index);
      continue;
    }
    if (dialect === 'cypher' && char === '/' && src.charAt(index + 1) === '*') {
      index = endOfBlock(src, index);
      continue;
    }
    if (char === '"' || char === "'") {
      const end = endOfQuoted(src, index, char);
      push('string', index, end);
      index = end;
      continue;
    }
    if (dialect === 'cypher' && char === '`') {
      const end = endOfQuoted(src, index, '`');
      push('quoted', index, end);
      index = end;
      continue;
    }
    if (char === '<') {
      const end = endOfIri(src, index);
      if (end > 0) {
        push('iri', index, end);
        index = end;
        continue;
      }
    }
    if ((char === '?' || char === '$') && isNameStart(src.charAt(index + 1))) {
      const end = scanName(src, index + 1);
      push('variable', index, end);
      index = end;
      continue;
    }
    if (dialect === 'sparql' && (char === ':' || isNameStart(char))) {
      const end = endOfPrefixed(src, index);
      if (end > 0) {
        push('prefixed', index, end);
        index = end;
        continue;
      }
    }
    if (DIGIT.test(char)) {
      let end = index + 1;
      while (end < src.length && DIGIT.test(src.charAt(end))) end += 1;
      if (src.charAt(end) === '.' && DIGIT.test(src.charAt(end + 1))) {
        end += 2;
        while (end < src.length && DIGIT.test(src.charAt(end))) end += 1;
      }
      push('number', index, end);
      index = end;
      continue;
    }
    if (isNameStart(char)) {
      const end = scanName(src, index);
      push('word', index, end);
      index = end;
      continue;
    }
    push('punct', index, index + 1);
    index += 1;
  }
  return tokens;
}

/** The index of the first token that is not part of a SPARQL prologue. */
function headIndex(tokens: readonly Token[], dialect: GraphDialect): number {
  if (dialect !== 'sparql') return 0;
  let index = 0;
  for (;;) {
    const token = tokens[index];
    if (token === undefined || token.kind !== 'word') return index;
    const word = token.text.toUpperCase();
    if (word !== 'PREFIX' && word !== 'BASE') return index;
    index += 1;
    // `PREFIX ex: <iri>` consumes the prefix name and the IRI; `BASE <iri>` consumes the IRI.
    if (word === 'PREFIX' && tokens[index]?.kind === 'prefixed') index += 1;
    const next = tokens[index];
    if (next !== undefined && (next.kind === 'iri' || next.kind === 'prefixed')) index += 1;
  }
}

const OPENERS = new Set(['{', '(', '[']);
const CLOSERS = new Set(['}', ')', ']']);

/** Split the token stream into statements at each top-level `;`. */
function splitStatements(tokens: readonly Token[]): Token[][] {
  const segments: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === 'punct') {
      if (OPENERS.has(token.text)) depth += 1;
      else if (CLOSERS.has(token.text)) depth = Math.max(0, depth - 1);
      else if (token.text === ';' && depth === 0) {
        segments.push(current);
        current = [];
        continue;
      }
    }
    current.push(token);
  }
  segments.push(current);
  return segments;
}

/** The first banned word in one statement, as a refusal, or `undefined` when there is none. */
function bannedWordIn(segment: readonly Token[], dialect: GraphDialect): GraphRefusal | undefined {
  const writeWords = dialect === 'sparql' ? SPARQL_WRITE_WORDS : CYPHER_WRITE_WORDS;
  for (const [index, token] of segment.entries()) {
    if (token.kind !== 'word') continue;
    // `n.set` in Cypher is a property named `set`; only a bare word in statement position is a
    // keyword. The `.` must touch the word, so `n. set` is not rescued.
    const previous = segment[index - 1];
    if (dialect === 'cypher' && previous?.kind === 'punct' && previous.text === '.' && previous.end === token.at) {
      continue;
    }
    const word = token.text.toUpperCase();
    // `CALL { … }` is a subquery, and it reads: the banned word here is a procedure call
    // (`CALL db.labels()`, `CALL apoc.*`), which can write and can reach outside the graph. The
    // released CypherBench corpus uses a `CALL` subquery in one question in eight, so refusing the
    // keyword refused the corpus — the guard was answering a question it had not been asked.
    if (word === 'CALL' && dialect === 'cypher') {
      const next = segment[index + 1];
      if (next?.kind === 'punct' && next.text === '{') continue;
    }
    if (writeWords.has(word)) {
      return { ok: false, reason: 'banned-keyword', detail: `banned word: ${word.toLowerCase()}` };
    }
  }
  return undefined;
}

/**
 * Whether every statement in the text is a read.
 *
 * The invariant is "no write, no statement of an unknown kind" — not "exactly one statement".
 * A `SELECT` followed by a second `SELECT` writes nothing, and refusing it would only hide the
 * multi-result-set path that leaked a native handle until round 284. Each segment is checked on
 * its own, so `MATCH …; CREATE …` is still refused on its second statement.
 *
 * Order matters for the reported reason: an empty input has no head to classify, and a banned
 * word is more specific than "the head is unknown" — a caller reading `banned word: insert` does
 * not have to guess.
 */
export function inspectGraphStatement(query: string, dialect: GraphDialect): GraphVerdict {
  const segments = splitStatements(tokenize(query, dialect)).filter((segment) => segment.length > 0);
  if (segments.length === 0) return { ok: false, reason: 'empty-statement' };

  for (const segment of segments) {
    const banned = bannedWordIn(segment, dialect);
    if (banned !== undefined) return banned;
  }

  const readHeads = dialect === 'sparql' ? SPARQL_READ_HEADS : CYPHER_READ_HEADS;
  for (const segment of segments) {
    const head = segment[headIndex(segment, dialect)];
    if (head === undefined || head.kind !== 'word' || !readHeads.has(head.text.toUpperCase())) {
      return { ok: false, reason: 'unclassified-statement' };
    }
  }
  return { ok: true };
}

/** One line explaining a refusal, used as the error's message. */
export function describeVerdict(verdict: GraphRefusal): string {
  return verdict.detail ?? verdict.reason;
}

/**
 * The head word of a statement, after any SPARQL prologue.
 *
 * The engine needs it to know which result shape to expect: Oxigraph returns a binding table
 * for `SELECT`, a boolean for `ASK`, and a quad list for `CONSTRUCT`/`DESCRIBE` — and an empty
 * result set is `[]` in both of the last two shapes, so the shape cannot be inferred from the
 * value. Reading the head is the only way to tell an empty table from an empty graph.
 */
export function graphStatementHead(query: string, dialect: GraphDialect): string | undefined {
  const tokens = tokenize(query, dialect);
  const head = tokens[headIndex(tokens, dialect)];
  return head?.kind === 'word' ? head.text.toUpperCase() : undefined;
}

/** The token after `open` that closes it, or `-1` when the text ends first. */
function matchingParen(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    if (token.kind !== 'punct') continue;
    if (token.text === '(') depth += 1;
    else if (token.text === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * The variables a `SELECT` projects, in the order it names them.
 *
 * A SPARQL solution omits a variable it leaves unbound, so the keys of the first row are a
 * statement about solution order, not about the projection. Measured: `SELECT ?s ?c … OPTIONAL
 * { ?s <…> ?c }` returned one column named `s`, and every row that did bind `c` lost it — the
 * values were there and the column was not. The projection is the only place that names a column
 * unconditionally, so it is read here, by the same lexer the guard uses.
 *
 * `undefined` means "no named projection": the statement is not a `SELECT`, or it projects `*`,
 * in which case the columns can only come from the rows.
 */
export function sparqlProjection(query: string): readonly string[] | undefined {
  const tokens = tokenize(query, 'sparql');
  const head = headIndex(tokens, 'sparql');
  const keyword = tokens[head];
  if (keyword?.kind !== 'word' || keyword.text.toUpperCase() !== 'SELECT') return undefined;

  let index = head + 1;
  const modifier = tokens[index];
  if (modifier?.kind === 'word') {
    const word = modifier.text.toUpperCase();
    if (word === 'DISTINCT' || word === 'REDUCED') index += 1;
  }

  const variables: string[] = [];
  while (index < tokens.length) {
    const token = tokens[index] as Token;
    if (token.kind === 'variable') {
      variables.push(token.text.slice(1));
      index += 1;
      continue;
    }
    if (token.kind === 'punct' && token.text === '*') return undefined;
    if (token.kind === 'punct' && token.text === '(') {
      const close = matchingParen(tokens, index);
      if (close < 0) break;
      // `( … AS ?alias )` names the column after `AS`; the variables inside the expression are
      // inputs, not projected columns.
      let alias: string | undefined;
      for (let inner = index + 1; inner < close; inner += 1) {
        const current = tokens[inner] as Token;
        if (current.kind !== 'word' || current.text.toUpperCase() !== 'AS') continue;
        const next = tokens[inner + 1];
        if (next?.kind === 'variable') alias = next.text.slice(1);
      }
      if (alias !== undefined) variables.push(alias);
      index = close + 1;
      continue;
    }
    break;
  }
  return variables.length > 0 ? variables : undefined;
}
