/**
 * What a `--db` argument may name, decided once and refused loudly.
 *
 * The product's whole promise is that it never guesses: an identifier it does not know is a parse
 * error, a lint rule it does not know is a named code, and a connection string it does not recognise
 * must not be "probably SQLite". A host that fell back to a default engine would read a Postgres URL
 * as a file path, fail with `ENOENT` on a name that looks like a directory, and send the reader to
 * the filesystem when the mistake is the argument.
 *
 * Four engines, because four have a driver and a connector in `@agentix-e/nl2charts-node`:
 * DuckDB (the analytics default, and `:memory:` for a demo), SQLite (the file people already have),
 * PostgreSQL and MySQL (the two servers the connectors promise).
 */

/** The engines a host can open. A subset of `ConnectorKind`: these four have drivers. */
export const TARGET_KINDS = ['duckdb', 'sqlite', 'postgres', 'mysql'] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export interface Target {
  readonly kind: TargetKind;
  /** The path or connection string, unchanged: the engine decides how to read it. */
  readonly value: string;
  /**
   * Whether the engine can be opened read-only.
   *
   * True for everything with a backing store. False for `:memory:`, and not as a convenience: DuckDB
   * refuses to launch an in-memory database in read-only mode (`Cannot launch in-memory database in
   * read-only mode`), so a host that passed `readOnly: true` everywhere would fail on the one target
   * a reader is most likely to try first. There is nothing to protect in a database that does not
   * exist on disk, and the statement guard is what stands between a caller and a write either way.
   */
  readonly readOnly: boolean;
}

/** The four shapes the usage line prints, spelled as a reader would type them. */
export const TARGET_SHAPES =
  'a .duckdb or .ddb path, a .sqlite/.sqlite3/.db path, :memory:, postgres://, or mysql://';

const FILE_KINDS: readonly { readonly suffix: string; readonly kind: TargetKind }[] = [
  { suffix: '.duckdb', kind: 'duckdb' },
  { suffix: '.ddb', kind: 'duckdb' },
  { suffix: '.sqlite', kind: 'sqlite' },
  { suffix: '.sqlite3', kind: 'sqlite' },
  { suffix: '.db', kind: 'sqlite' },
];

/**
 * Classify a target, or throw with the argument and the accepted shapes.
 *
 * A scheme is matched before a suffix, because `postgres://host/db.sqlite` is a server whose database
 * happens to be named `.sqlite` — matching the suffix first would open it as a file and report a
 * missing one. This is the same ordering the connectors use when they decide how to quote a name.
 */
export function parseTarget(input: string): Target {
  if (input === '') throw new Error(`--db needs a value: ${TARGET_SHAPES}`);
  if (input === ':memory:') return { kind: 'duckdb', value: input, readOnly: false };
  if (/^postgres(ql)?:\/\//i.test(input)) return { kind: 'postgres', value: input, readOnly: true };
  if (/^mysql:\/\//i.test(input)) return { kind: 'mysql', value: input, readOnly: true };
  const lower = input.toLowerCase();
  for (const entry of FILE_KINDS) {
    if (lower.endsWith(entry.suffix)) return { kind: entry.kind, value: input, readOnly: true };
  }
  throw new Error(`cannot tell what "${input}" is: ${TARGET_SHAPES}`);
}
