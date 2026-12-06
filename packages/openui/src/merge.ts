/**
 * Incremental program merge: a patch names statements, not a whole program.
 *
 * The value of a patch is measured in tokens, and the measurement is only honest if the merge
 * is deterministic: same base, same patch, same result — every time, in any order of patch
 * lines. So the rules are stated as data rather than as edits:
 *
 * - a statement whose name already exists replaces it in place, keeping its position;
 * - a statement equal to `null` deletes it, unless the name starts with `$` (a variable is
 *   referenced by the program, not declared by it, and deleting one silently changes what the
 *   remaining statements mean);
 * - a new name is appended at the end, so a patch cannot reorder what it did not touch;
 * - `pruneUnreachable` then drops anything the `root` no longer references.
 *
 * Statements are one per line, `name = expression`. A multi-line statement would make the merge
 * depend on a parser that understands the host's grammar, and this module deliberately has no
 * such dependency.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/** One named statement. `source` is the expression text, without the `name =` prefix. */
export interface NamedStatement {
  readonly name: string;
  readonly source: string;
}

const STATEMENT = /^([A-Za-z_$][\w$]*)\s*=\s*(.+)$/;

/** The name a variable is referenced by, so the patch can tell a declaration from a variable. */
function isVariable(name: string): boolean {
  return name.startsWith('$');
}

/**
 * Split a program into named statements.
 *
 * Blank lines and `#` comments are skipped rather than preserved: a merge that keeps comments
 * has to decide what happens to a comment attached to a replaced statement, and every answer to
 * that question is a surprise. An unparseable line is refused with its line number rather than
 * guessed at.
 */
export function parseStatements(program: string): readonly NamedStatement[] {
  const statements: NamedStatement[] = [];
  const lines = program.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] as string).trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const match = STATEMENT.exec(line);
    if (match === null) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `line ${index + 1} is not a statement: ${line}`, undefined, {
        line: index + 1,
      });
    }
    statements.push({ name: match[1] as string, source: (match[2] as string).trim() });
  }
  return statements;
}

/** Render statements back to a program: one per line, no trailing newline. */
export function serialize(statements: readonly NamedStatement[]): string {
  return statements.map((statement) => `${statement.name} = ${statement.source}`).join('\n');
}

/**
 * Apply a patch to a base program.
 *
 * Idempotent by construction: applying the same patch twice leaves the second application with
 * nothing to change, because every name it touches already holds the value it asks for.
 */
export function mergeStatements(base: string, patch: string): string {
  const merged = [...parseStatements(base)];
  const indexOf = (name: string): number => merged.findIndex((statement) => statement.name === name);

  for (const statement of parseStatements(patch)) {
    const at = indexOf(statement.name);
    if (statement.source === 'null') {
      if (at !== -1 && !isVariable(statement.name)) merged.splice(at, 1);
      continue;
    }
    if (at === -1) merged.push(statement);
    else merged[at] = statement;
  }
  return serialize(merged);
}

/** Every identifier a source text mentions, in order of first appearance. */
function referencesIn(source: string): readonly string[] {
  const names = source.match(/[A-Za-z_$][\w$]*/g) ?? [];
  return [...new Set(names)];
}

/**
 * Drop statements the `root` can no longer reach.
 *
 * Reachability, not declaration order: a patch that replaces `root` orphans the component that
 * used to be under it, and leaving the orphan in place grows the program on every edit until the
 * host refuses it for size. `$`-prefixed statements are always kept — they are inputs to the
 * program, not parts of it.
 */
export function pruneUnreachable(program: string, root = 'root'): string {
  const statements = parseStatements(program);
  const byName = new Map(statements.map((statement) => [statement.name, statement]));
  if (!byName.has(root)) {
    // A program without the root statement has nothing to walk from; keeping it whole is the
    // only answer that cannot delete a statement the caller meant to keep.
    return serialize(statements);
  }
  const reachable = new Set<string>();
  const queue: string[] = [root];
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (reachable.has(name)) continue;
    reachable.add(name);
    const statement = byName.get(name);
    if (statement === undefined) continue;
    for (const reference of referencesIn(statement.source)) {
      if (!reachable.has(reference)) queue.push(reference);
    }
  }
  return serialize(statements.filter((statement) => reachable.has(statement.name) || isVariable(statement.name)));
}

/** How much of a patch a program costs, as a ratio of lexical tokens. */
export function patchShare(base: string, patch: string): number {
  const baseTokens = (base.match(/[A-Za-z_$][\w$]*|[^\sA-Za-z_$]/g) ?? []).length;
  const patchTokens = (patch.match(/[A-Za-z_$][\w$]*|[^\sA-Za-z_$]/g) ?? []).length;
  return baseTokens === 0 ? 0 : patchTokens / baseTokens;
}
