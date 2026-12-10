/**
 * What a worked example from another graph has to lose before it can be shown.
 *
 * The exemplar arm reads the released training split, and that split covers four graphs the test
 * split does not contain — so every example it can retrieve is from another schema, and the first
 * dispatch priced exactly that: 75.19% against 75.56%, ¥1.40, and a log line saying no question had
 * been shown anything. The reading was *void as a few-shot reading* because the retriever filtered
 * on the graph, and the four graphs it indexed shared no name with the seven under test.
 *
 * The fix is not a better ranking. It is the separation DAIL-SQL's masked variant makes, which this
 * repository has already paid for once on BIRD (`eval/bird/mask.ts`, `I-83`): an example teaches a
 * shape and leaks a word list in the same block, and the two edits are different edits. Masking
 * removes the word list; what is left is the construction — which aggregate, which join direction,
 * how a ratio is guarded — and that is what transfers.
 *
 * **What is masked, and what is checked before it is.** Every shape below was counted in both
 * released corpora rather than assumed:
 *
 * | shape | `train.json` (8,534) | `test.json` (2,348) |
 * | --- | --- | --- |
 * | map property `{k: v}` | 8,419 | 2,122 |
 * | property after a dot | 7,723 | 2,080 |
 * | escaped quote in a literal | 225 | 57 |
 * | backticked identifier | 0 | 0 |
 * | `|` type union | 0 | 0 |
 * | comment | 0 | 0 |
 *
 * The three zero rows are the reason this file has no branch for them. A branch no input can take
 * is a line the coverage ledger records as measured and no reading can ever confirm; if a future
 * split introduces one, the mask leaves it alone and the arm measures less than it claims — which
 * is the failure this file is written to make visible rather than hide.
 *
 * **What is not masked, and why.** Variables (`n`, `r0`) are structure, not vocabulary: renaming
 * them would destroy the difference between a pattern that binds one node and one that binds two.
 * Numbers stay because a number cannot be mistaken for a name, and replacing `1996` with another
 * number would teach a binding that is wrong rather than a binding that is absent. Keywords stay
 * because they are the language.
 *
 * The placeholders are valid Cypher — `:N1`, `[:R1]`, `.p1`, `'v1'` — so a model that copies one
 * writes a statement that fails on a name it does not have, which is a failure this benchmark can
 * count, instead of a syntax error that hides which mistake it made.
 */
import type { GraphExample } from '@agentix-e/nl2charts-ai/graph';

/**
 * The sentence that makes the placeholders readable.
 *
 * Not decoration: without it the mask is a trap rather than a lesson, because `N1` is a valid label
 * and the cheapest thing to do with an example is copy it. One sentence, and it names the three
 * placeholder families it introduces.
 */
export const MASKED_CYPHER_PREAMBLE =
  'The examples below come from other graphs: their labels are renamed N1, N2, ..., their relationship '
  + "types R1, R2, ..., their properties p1, p2, ... and their literals 'v1', 'v2', ... Read what each "
  + 'statement does, then write the query against the schema above, with its names.';

type Token =
  | { readonly kind: 'space'; readonly text: string }
  | { readonly kind: 'string'; readonly text: string }
  | { readonly kind: 'number'; readonly text: string }
  | { readonly kind: 'word'; readonly text: string }
  | { readonly kind: 'punct'; readonly text: string };

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isWordStart(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_';
}

function isWordChar(char: string): boolean {
  return isWordStart(char) || isDigit(char);
}

/**
 * Split a statement into the tokens an edit can act on.
 *
 * A scanner rather than a regex, for the reason the SQL masker gives for its own: a `.` inside a
 * literal (`'L\'art pompier'`) is not a property access, and a `.` inside a number (`0.5`) is not
 * one either. Both spellings are in the released training split.
 */
function tokenize(query: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < query.length) {
    const char = query[index] as string;
    const start = index;
    if (isSpace(char)) {
      while (index < query.length && isSpace(query[index] as string)) index += 1;
      tokens.push({ kind: 'space', text: query.slice(start, index) });
      continue;
    }
    if (char === "'" || char === '"') {
      index += 1;
      while (index < query.length) {
        // `\'` is an escaped quote inside the literal, not its end. The release writes artist names
        // with one in them (`'L\'art pompier'`), so a scan that stopped there would read the rest of
        // the statement as if it were code.
        if (query[index] === '\\') {
          index += 2;
          continue;
        }
        if (query[index] === char) {
          index += 1;
          break;
        }
        index += 1;
      }
      // An unterminated literal takes the rest of the statement, which is what it means: the
      // statement is broken, and a mask that guessed where the quote closed would invent text.
      tokens.push({ kind: 'string', text: query.slice(start, Math.min(index, query.length)) });
      continue;
    }
    if (isDigit(char)) {
      while (index < query.length && isDigit(query[index] as string)) index += 1;
      if (query[index] === '.') {
        index += 1;
        while (index < query.length && isDigit(query[index] as string)) index += 1;
      }
      tokens.push({ kind: 'number', text: query.slice(start, index) });
      continue;
    }
    if (isWordStart(char)) {
      while (index < query.length && isWordChar(query[index] as string)) index += 1;
      tokens.push({ kind: 'word', text: query.slice(start, index) });
      continue;
    }
    index += 1;
    tokens.push({ kind: 'punct', text: char });
  }
  return tokens;
}

/**
 * Whether the word at `index` is the key of a property map.
 *
 * A key is spelled *before* the colon that makes it a key, so the pending rule that handles labels
 * and properties cannot see it — and the first version of this file treated every word inside
 * `{...}` as a key instead. That read `CALL { MATCH (n:Movie) … }` as a property map and masked the
 * keywords: 310 of 2,348 test rows and 947 of 8,534 training rows are `CALL {}` subqueries, and
 * every one of their examples would have been broken into `p6 (p7:p21)-[p9:p22]->…`. The corpus
 * check caught it before a dispatch did. A word is a key only when a colon follows it.
 */
function isMapKey(tokens: readonly Token[], index: number): boolean {
  for (let next = index + 1; next < tokens.length; next += 1) {
    const token = tokens[next] as Token;
    if (token.kind === 'space') continue;
    return token.kind === 'punct' && token.text === ':';
  }
  // Nothing follows: a statement that ends inside a map gives the masker nothing to read, so the
  // tail is left alone rather than guessed at.
  return false;
}

/** What a placeholder looks like, before its number. */
const PREFIX = { label: 'N', type: 'R', property: 'p' } as const;

type Family = keyof typeof PREFIX | 'literal';

/**
 * A masker, holding the vocabulary of one prompt.
 *
 * One masker per prompt rather than per statement: two examples shown together that both write
 * `:Person` must both write `:N1`, or the block reads as two schemas when it is one word. The map
 * is keyed by family as well as by name, because `Person` as a label and `Person` as a property are
 * two different things to rename.
 */
export function createMask(): (query: string) => string {
  const named = new Map<string, string>();
  const counts: Record<Family, number> = { label: 0, type: 0, property: 0, literal: 0 };
  const placeholder = (family: Family, name: string): string => {
    const key = `${family}:${name}`;
    const known = named.get(key);
    if (known !== undefined) return known;
    counts[family] += 1;
    const made = family === 'literal' ? `'v${counts.literal}'` : `${PREFIX[family]}${counts[family]}`;
    named.set(key, made);
    return made;
  };
  return (query: string): string => {
    let out = '';
    // What the next word is, decided by the punctuation before it: `:` opens a label or a type,
    // `.` opens a property. Cleared by every token that is not a word, so a label two clauses later
    // cannot be masked by a colon that has already done its work.
    let pending: 'label' | 'type' | 'property' | undefined;
    // Which bracket is innermost, not how many are open. `(n:Movie)` inside `CALL { … }` sits at
    // brace depth one, and reading the depth alone made the *variable* look like a map key — the
    // first correction to this file printed `MATCH (p6:N14)` for `MATCH (n:Movie)`.
    const open: ('(' | '[' | '{')[] = [];
    const innermost = (): '(' | '[' | '{' | undefined => open[open.length - 1];
    const tokens = tokenize(query);
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] as Token;
      if (token.kind === 'space') {
        out += token.text;
        continue;
      }
      if (token.kind === 'string') {
        out += placeholder('literal', token.text);
        pending = undefined;
        continue;
      }
      if (token.kind === 'number') {
        out += token.text;
        pending = undefined;
        continue;
      }
      if (token.kind === 'word') {
        if (innermost() === '{' && isMapKey(tokens, index)) out += placeholder('property', token.text);
        else if (pending === undefined) out += token.text;
        else out += placeholder(pending, token.text);
        pending = undefined;
        continue;
      }
      if (token.text === '.') {
        out += token.text;
        pending = 'property';
        continue;
      }
      if (token.text === ':') {
        out += token.text;
        pending = innermost() === '[' ? 'type' : 'label';
        continue;
      }
      if (token.text === '(' || token.text === '[' || token.text === '{') open.push(token.text);
      else if (token.text === ')' || token.text === ']' || token.text === '}') open.pop();
      out += token.text;
      pending = undefined;
    }
    return out;
  };
}

/** A block of examples, masked by one vocabulary. */
export function maskExamples(examples: readonly GraphExample[]): readonly GraphExample[] {
  const mask = createMask();
  return examples.map((example) => ({ question: example.question, query: mask(example.query) }));
}
