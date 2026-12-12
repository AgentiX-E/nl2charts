/**
 * The Cypher constructs this adapter refuses because the engine would answer them wrongly.
 *
 * This module is not a syntax gate — that is `statement-guard`, and it asks one question ("is
 * this statement a read?"). This one asks a narrower question: *would the engine answer what
 * openCypher says the statement means?* A construct that fails loudly does not belong here: `type(r)` and
 * `properties(n)` raise a binder exception, the adapter types it as `NL2C_E_ENGINE_FAILED`, and
 * the caller sees the reason. A construct that fails **silently** does belong here, because the
 * answer looks like data.
 *
 * Measured on a five-node fixture (three `City`, two `Country`, no node carrying both labels), on
 * both engines this package can drive — the archived one and the maintained fork it became:
 *
 * | statement | openCypher | Kuzu 0.11.3 | LadybugDB 0.14.3 |
 * |---|---|---|---|
 * | `MATCH (c:City:Country) RETURN c.id` | 0 rows — no node has both labels | **5 rows: a union** | **5 rows: the same union** |
 * | `MATCH (c:City:City) RETURN c.id` | 3 rows | 3 rows (a union of one set, by accident) | 3 rows (likewise) |
 *
 * The fork did not change this, which is why the guard is not driver-scoped: a five-row answer to a
 * question whose answer is empty is wrong on both engines, and "the new one might be fixed" is the
 * assumption a measurement replaces. A future driver that returns the intersection would need this
 * refusal to become a per-driver fact — the table above is the test that would notice.
 *
 * A union where an intersection was asked for invents rows that do not exist, and the answer
 * carries no sign of it. Refusing names the construct and the two labels, so a caller can fix the
 * statement instead of trusting the number.
 */
import { tokenizeGraphStatement, type GraphToken } from './statement-guard.js';

/** The named reason a statement cannot be executed faithfully. */
export interface CypherLimit {
  readonly construct: 'multi-label';
  readonly message: string;
}

/**
 * The labels in one node pattern, or `undefined` when the pattern has none.
 *
 * A node pattern is the token run between `(` and `)`. A `:` inside `{ … }` is a map key and not
 * a label, so brace depth is tracked; a `:` inside `[ … ]` belongs to a relationship type, and
 * that run is not parentheses at all. A backtick identifier is a label too — the engine accepts
 * `` `City` `` as a table name — so `quoted` counts alongside `word`.
 */
function labelsIn(tokens: readonly GraphToken[], open: number): string[] {
  const labels: string[] = [];
  let braces = 0;
  for (let index = open + 1; index < tokens.length; index += 1) {
    const token = tokens[index] as GraphToken;
    if (token.kind === 'punct') {
      if (token.text === '(') return labels;
      if (token.text === ')') return labels;
      if (token.text === '{') braces += 1;
      else if (token.text === '}') braces = Math.max(0, braces - 1);
      continue;
    }
    if (braces > 0) continue;
    const previous = tokens[index - 1];
    if (previous?.kind !== 'punct' || previous.text !== ':') continue;
    if (token.kind === 'word' || token.kind === 'quoted') labels.push(token.text.replace(/`/g, ''));
  }
  return labels;
}

/**
 * The first construct in `query` that this adapter will not execute, or `undefined`.
 *
 * Every `(` is examined, not only those that follow `MATCH`: a pattern can appear after `WITH`,
 * inside `EXISTS { … }` and in a `MATCH` that follows an `OPTIONAL MATCH`. A parenthesis that is
 * a function call has no label marker, so it contributes nothing.
 */
export function cypherUnsupported(query: string): CypherLimit | undefined {
  const tokens = tokenizeGraphStatement(query, 'cypher');
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'punct' || token.text !== '(') continue;
    const labels = labelsIn(tokens, index);
    if (labels.length < 2) continue;
    return {
      construct: 'multi-label',
      message:
        `refused a multi-label node pattern (${labels.join(', ')}): the engine reads it as a union ` +
        'of the labels while openCypher reads it as an intersection, so the row count would be ' +
        'wrong without any sign of it',
    };
  }
  return undefined;
}
