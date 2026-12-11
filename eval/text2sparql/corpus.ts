/**
 * The Spider4SPARQL corpus, as the published file states it and as a runner can execute it.
 *
 * ## What the file is
 *
 * `nl_sparql_pairs/dev/dev.json` is 1,034 question/SPARQL pairs over the twenty Spider dev
 * databases, published by the benchmark's authors. It is the only part of Spider4SPARQL this
 * repository can carry in git: the knowledge graphs are 166 materialised archives and are fetched
 * by the workflow that reads them.
 *
 * ## The one thing a query runner cannot do without, and the one thing it must not "fix"
 *
 * No query in the file declares the default prefix. Every one is written against `:` and the
 * namespace is stated once, in the benchmark's own tooling — `http://valuenet/ontop/`, the
 * `xml:base` of the generated ontology. A query executed without it is a query with an unbound
 * prefix, which is an error rather than a miss, so it is declared here, once.
 *
 * The other oddity in the file looks like an escape bug and is not. 992 of the 1,034 queries write
 * a property as `:singer\#name`, because the ontology's property IRIs are
 * `http://valuenet/ontop/singer#name` and a bare `#` inside a prefixed name starts a comment. The
 * backslash is `PN_LOCAL_ESC`, which is exactly how SPARQL spells "this character is part of the
 * local name" — the published text is correct, and the obvious repair of deleting it produces a
 * query whose predicate is `:singer` and whose remainder is a comment. `test/text2sparql-run.test.ts`
 * pins both halves of that: the file's own text runs, the de-escaped text does not.
 *
 * ## Why this is a value object rather than a loader
 *
 * The parsing is total: a malformed row is refused with its 1-based position, because a corpus of
 * 1,034 rows that silently drops three is a corpus whose denominator nobody can check afterwards.
 */
import { readFileSync } from 'node:fs';

/** The namespace every query in the published set is written against. */
export const SPARQL_BASE_IRI = 'http://valuenet/ontop/';

/** One question and the query a human wrote for it. */
export interface SparqlPair {
  /** The knowledge graph the question is asked over, as the corpus names it: `concert_singer`. */
  readonly kg: string;
  readonly question: string;
  /** The gold query, with the default prefix declared, ready to execute. */
  readonly gold: string;
  /** 1-based position in the published file, so a reading can point at a row. */
  readonly index: number;
}

/** The prefix header every gold query needs and none of them declares. */
export const SPARQL_PREFIX = `PREFIX : <${SPARQL_BASE_IRI}>`;

/**
 * A gold query as it has to be written for a parser: the same text, with the default prefix.
 *
 * Idempotent: the prefix is added only when the query does not already declare one, so
 * re-normalising a normalised query is a no-op rather than `PREFIX : <…> PREFIX : <…> SELECT`.
 * Nothing else is touched — see the note on `\#` above for why the text is not repaired.
 */
export function normaliseGold(raw: string): string {
  const text = raw.trim();
  const declared = /(^|\s)prefix\s*:/i.test(text);
  return declared ? text : `${SPARQL_PREFIX}\n${text}`;
}

/** The default prefix a query declares, if any, and the namespace it binds. */
export function defaultPrefixOf(query: string): string | undefined {
  return /(?:^|\s)prefix\s*:\s*<([^>]*)>/i.exec(query)?.[1];
}

function fail(index: number, why: string): never {
  throw new Error(`pair ${String(index)}: ${why}`);
}

/**
 * The pairs in a parsed `dev.json`.
 *
 * Every field is checked by name and every failure names the row, because the alternative — a
 * reader that skips what it does not recognise — produces a corpus whose size differs from the
 * published one and no way to tell which rows went missing.
 */
export function pairsOf(parsed: unknown): SparqlPair[] {
  if (!Array.isArray(parsed)) throw new Error('the corpus is not an array of pairs');
  return parsed.map((item, offset) => {
    const index = offset + 1;
    if (typeof item !== 'object' || item === null) fail(index, 'not an object');
    const row = item as { kg_name?: unknown; question?: unknown; query?: unknown };
    if (typeof row.kg_name !== 'string' || row.kg_name.length === 0) fail(index, 'kg_name is not a name');
    if (typeof row.question !== 'string' || row.question.length === 0) fail(index, 'question is not a question');
    if (typeof row.query !== 'string' || row.query.trim().length === 0) fail(index, 'query is not a query');
    return { kg: row.kg_name, question: row.question, gold: normaliseGold(row.query), index };
  });
}

/** The pairs in a `dev.json` on disk. */
export function loadPairs(path: string): SparqlPair[] {
  return pairsOf(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

/** How many pairs each knowledge graph carries, largest first — the shape a reading is taken over. */
export function pairsPerKg(pairs: readonly SparqlPair[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const pair of pairs) counts.set(pair.kg, (counts.get(pair.kg) ?? 0) + 1);
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
}
