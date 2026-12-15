/**
 * A graph-native taxonomy for engine errors and the zero-call ceiling of a diagnostic rewrite.
 *
 * Registered in `docs/benchmarks.md` (round 362) against CypherGuard's execution loop: on an engine
 * error, classify the error into a graph-native taxonomy and spend at most one diagnostic rewrite
 * per failing case. The pre-registered bar was >= +1.0pp of EX on the 2,348-question corpus with
 * exact McNemar p < 0.05 and a passing cost check.
 *
 * Before a single model call is bought, the frozen shards can answer whether the criterion is even
 * reachable: an error rewrite can only turn a question that failed with an engine error into a pass,
 * so its absolute ceiling is `engineErrors / total * 100`. This module owns the 8-class / 32-code
 * taxonomy and that accounting. A ceiling below the bar closes the mechanism with zero calls spent.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runIfEntry } from './entry.js';

/** The eight families a graph engine's refusal falls into. */
export const GRAPH_ERROR_CLASSES = [
  'syntax',
  'reference',
  'scope',
  'typing',
  'pattern',
  'aggregation',
  'resource',
  'availability',
] as const;

export type GraphErrorClass = (typeof GRAPH_ERROR_CLASSES)[number];

/** One diagnosis code: which class it belongs to, how it is recognised, and what the rewrite is told. */
export interface GraphErrorCode {
  readonly code: string;
  readonly class: GraphErrorClass;
  readonly pattern: RegExp;
  /** Whether a diagnostic rewrite has a structural edit it could ask the model for. */
  readonly rewritable: boolean;
  /** The sentence a diagnostic turn would carry; empty for the catch-all class. */
  readonly diagnosis: string;
}

/**
 * The 32 codes, four per class. Ordered specific-first; the final catch-all is the availability
 * bucket, which is not rewritable because nothing in the statement is known to be wrong.
 */
export const GRAPH_ERROR_CODES: readonly GraphErrorCode[] = [
  { code: 'syntax.invalid-input', class: 'syntax', pattern: /Invalid input/i, rewritable: true, diagnosis: 'The parser rejected a token; check quoting, escaping and the clause punctuation around the reported position.' },
  { code: 'syntax.unclosed-literal', class: 'syntax', pattern: /unterminated|unclosed (?:string|quote|literal)|not closed|Expected closing quote/i, rewritable: true, diagnosis: 'A string literal is not terminated; escape the quote inside the value or close it.' },
  { code: 'syntax.unexpected-token', class: 'syntax', pattern: /expected .* or|Unexpected token/i, rewritable: true, diagnosis: 'A token appeared where the grammar expected an expression or a delimiter.' },
  { code: 'syntax.invalid-clause', class: 'syntax', pattern: /Invalid syntax|missing keyword|expected WHERE|expected RETURN/i, rewritable: true, diagnosis: 'The clause keyword sequence is malformed.' },
  { code: 'scope.distinct-variable', class: 'scope', pattern: /not possible to access variables declared before the WITH\/RETURN/i, rewritable: true, diagnosis: 'A variable used after WITH DISTINCT or an aggregation was not carried through the WITH.' },
  { code: 'scope.terminal-with', class: 'scope', pattern: /Query cannot conclude with WITH/i, rewritable: true, diagnosis: 'The query ends with WITH; a terminal RETURN is missing.' },
  { code: 'scope.subquery-return', class: 'scope', pattern: /Subquery .*must (?:conclude|return)|CALL .* without RETURN/i, rewritable: true, diagnosis: 'A CALL subquery must return its variables.' },
  { code: 'scope.variable-shadow', class: 'scope', pattern: /Variable .* already declared|variable .* defined twice/i, rewritable: true, diagnosis: 'A variable is declared twice in one scope.' },
  { code: 'reference.variable', class: 'reference', pattern: /Variable .* not defined|UndefinedVariable|not defined.*Variable/i, rewritable: true, diagnosis: 'A variable used in the statement was never bound.' },
  { code: 'reference.property', class: 'reference', pattern: /Property .* does not exist|NoSuchProperty|unknown property/i, rewritable: true, diagnosis: 'A property name is not on the schema.' },
  { code: 'reference.label', class: 'reference', pattern: /Label .* (?:not found|does not exist)|unknown label/i, rewritable: true, diagnosis: 'A label is not on the schema.' },
  { code: 'reference.relationship', class: 'reference', pattern: /Relationship type .* (?:not found|does not exist)|unknown relationship/i, rewritable: true, diagnosis: 'A relationship type is not on the schema.' },
  { code: 'typing.mismatch', class: 'typing', pattern: /Type mismatch/i, rewritable: true, diagnosis: 'An operand has a type the operator does not accept.' },
  { code: 'typing.expected-type', class: 'typing', pattern: /Expected a? .* but got|expected .* but got/i, rewritable: true, diagnosis: 'A value of the wrong type was supplied.' },
  { code: 'typing.arithmetic', class: 'typing', pattern: /Arithmetic error|division by zero/i, rewritable: true, diagnosis: 'An arithmetic operation on these values cannot be evaluated.' },
  { code: 'typing.conversion', class: 'typing', pattern: /cannot convert|conversion .* failed/i, rewritable: true, diagnosis: 'A conversion between types failed.' },
  { code: 'pattern.relationship', class: 'pattern', pattern: /Relationship .* is not defined between|not defined between/i, rewritable: true, diagnosis: 'The relationship does not join the labels on its two ends.' },
  { code: 'pattern.syntax', class: 'pattern', pattern: /Invalid relationship pattern|relationship pattern/i, rewritable: true, diagnosis: 'A relationship pattern is malformed.' },
  { code: 'pattern.quantifier', class: 'pattern', pattern: /quantifier|Invalid path|range .* invalid/i, rewritable: true, diagnosis: 'A variable-length range or path quantifier is invalid.' },
  { code: 'pattern.clause', class: 'pattern', pattern: /pattern.*not allowed|MATCH cannot|Path.*not allowed/i, rewritable: true, diagnosis: 'A pattern is used in a clause that does not accept one.' },
  { code: 'aggregation.grouping', class: 'aggregation', pattern: /must appear in the GROUP BY|not in GROUP BY/i, rewritable: true, diagnosis: 'A projected expression needs a GROUP BY key or an aggregate.' },
  { code: 'aggregation.nested', class: 'aggregation', pattern: /Aggregation.*not allowed|aggregate function.*cannot/i, rewritable: true, diagnosis: 'A nested or misplaced aggregate is not allowed.' },
  { code: 'aggregation.order', class: 'aggregation', pattern: /ORDER BY.*aggregate|aggregation.*ORDER BY/i, rewritable: true, diagnosis: 'An aggregate ordering is not expressible in this position.' },
  { code: 'aggregation.projection', class: 'aggregation', pattern: /aggregating .* WITH|expression .* aggregate/i, rewritable: true, diagnosis: 'The projection mixes aggregated and unaggregated values.' },
  { code: 'resource.timeout', class: 'resource', pattern: /timed out|timeout|TransactionTimedOut/i, rewritable: false, diagnosis: 'The store timed out; the statement is not known to be malformed.' },
  { code: 'resource.memory', class: 'resource', pattern: /Out of memory|Memory limit|heap/i, rewritable: false, diagnosis: 'The store ran out of memory.' },
  { code: 'resource.deadlock', class: 'resource', pattern: /DeadlockDetected|deadlock/i, rewritable: false, diagnosis: 'The transaction was aborted by a deadlock.' },
  { code: 'resource.cancelled', class: 'resource', pattern: /Transaction .* Terminated|cancelled|aborted due to/i, rewritable: false, diagnosis: 'The transaction was terminated before it completed.' },
  { code: 'availability.connection', class: 'availability', pattern: /did not answer|Connection refused|ECONNREFUSED/i, rewritable: false, diagnosis: 'The store endpoint did not answer.' },
  { code: 'availability.service', class: 'availability', pattern: /ServiceUnavailable|DatabaseUnavailable|unavailable/i, rewritable: false, diagnosis: 'The store reported itself unavailable.' },
  { code: 'availability.auth', class: 'availability', pattern: /Unauthorized|authentication|credentials/i, rewritable: false, diagnosis: 'The credentials were refused.' },
  { code: 'availability.engine', class: 'availability', pattern: /UnknownError|internal error|Neo\.DatabaseError/i, rewritable: false, diagnosis: 'An unclassified engine or transport failure; nothing in the statement is known to be wrong.' },
];

/** What the taxonomy says about one engine sentence. */
export interface GraphErrorDiagnosis {
  readonly class: GraphErrorClass;
  readonly code: string;
  readonly rewritable: boolean;
  readonly diagnosis: string;
}

/** Classify an engine error message into the taxonomy. The catch-all is last, so it always answers. */
export function classifyGraphError(message: string): GraphErrorDiagnosis {
  for (const entry of GRAPH_ERROR_CODES) {
    if (entry.pattern.test(message)) {
      return {
        class: entry.class,
        code: entry.code,
        rewritable: entry.rewritable,
        diagnosis: entry.diagnosis,
      };
    }
  }
  // An unrecognised sentence is an availability-class failure: nothing about the statement is known
  // to be wrong, so a rewrite has no fact to act on and the bucket is not rewritable.
  const fallback = GRAPH_ERROR_CODES.find((entry) => entry.code === 'availability.engine') as GraphErrorCode;
  return { class: fallback.class, code: fallback.code, rewritable: false, diagnosis: fallback.diagnosis };
}

/** One frozen shard reading, in the fields the inventory reads. */
export interface ErrorInventoryReading {
  readonly graph: string;
  readonly details: readonly {
    readonly qid: string;
    readonly errorCode?: string;
    readonly error?: string;
    readonly passes?: number;
  }[];
}

/** One failing question, classified with the sentence the engine wrote. */
export interface ErrorInventoryEntry {
  readonly graph: string;
  readonly qid: string;
  readonly passes?: number;
  readonly error: string;
  readonly diagnosis: GraphErrorDiagnosis;
}

/** The zero-call accounting of `error-rewrite` over a frozen reading. */
export interface ErrorInventory {
  readonly total: number;
  readonly engineErrors: number;
  readonly rewritable: number;
  readonly byClass: Readonly<Record<GraphErrorClass, number>>;
  /** The absolute ceiling if every engine error became a pass. */
  readonly engineCeilingPp: number;
  /** The ceiling if only errors the taxonomy calls rewritable became a pass. */
  readonly rewritableCeilingPp: number;
  readonly criterionPp: number;
  readonly criterionReachable: boolean;
  readonly entries: readonly ErrorInventoryEntry[];
}

/** Pre-registered accuracy bar for the mechanism. */
export const ERROR_REWRITE_CRITERION_PP = 1.0;

/**
 * Count the ceiling of an error rewrite over frozen shard readings.
 *
 * The denominator is the corpus the criterion is stated on. A rewrite can only recover a question
 * that failed on an engine error; every other question is out of its reach, which is why the
 * ceiling is a count divided by the corpus rather than a claim about the model.
 */
export function inventoryErrorRewrite(
  readings: readonly ErrorInventoryReading[],
  total: number,
): ErrorInventory {
  const byClass = Object.fromEntries(GRAPH_ERROR_CLASSES.map((name) => [name, 0])) as Record<
    GraphErrorClass,
    number
  >;
  const entries: ErrorInventoryEntry[] = [];
  for (const reading of readings) {
    for (const detail of reading.details) {
      if (detail.errorCode !== 'NL2C_E_ENGINE_FAILED') continue;
      const error = detail.error ?? '';
      const diagnosis = classifyGraphError(error);
      byClass[diagnosis.class] += 1;
      entries.push({
        graph: reading.graph,
        qid: detail.qid,
        ...(detail.passes === undefined ? {} : { passes: detail.passes }),
        error,
        diagnosis,
      });
    }
  }
  const engineErrors = entries.length;
  const rewritable = entries.filter((entry) => entry.diagnosis.rewritable).length;
  const engineCeilingPp = total <= 0 ? 0 : (engineErrors / total) * 100;
  const rewritableCeilingPp = total <= 0 ? 0 : (rewritable / total) * 100;
  return {
    total,
    engineErrors,
    rewritable,
    byClass,
    engineCeilingPp,
    rewritableCeilingPp,
    criterionPp: ERROR_REWRITE_CRITERION_PP,
    criterionReachable: engineCeilingPp >= ERROR_REWRITE_CRITERION_PP,
    entries,
  };
}

/** Read every `real-*.json` shard in a directory. */
export function readShardReadings(directory: string): readonly ErrorInventoryReading[] {
  return readdirSync(directory)
    .filter((name) => /^real-.*\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as ErrorInventoryReading);
}

/** The command line: `--shards <dir> --total <n> [--out <file>]`. */
export async function main(argv: readonly string[]): Promise<void> {
  const at = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const shards = at('--shards');
  const total = Number(at('--total'));
  const out = at('--out');
  if (shards === undefined || !Number.isInteger(total) || total <= 0) {
    throw new Error('usage: error-taxonomy.ts --shards <dir> --total <n> [--out file]');
  }
  const inventory = inventoryErrorRewrite(readShardReadings(shards), total);
  const text =
    `error-rewrite: ${inventory.engineErrors} engine errors of ${total} = ceiling `
    + `${inventory.engineCeilingPp.toFixed(3)}pp against a ${inventory.criterionPp.toFixed(1)}pp bar; `
    + `${inventory.rewritable} rewritable (ceiling ${inventory.rewritableCeilingPp.toFixed(3)}pp); `
    + `${inventory.criterionReachable ? 'criterion reachable' : 'criterion unreachable without paying a call'}`;
  console.log(text);
  if (out !== undefined) {
    writeFileSync(out, `${JSON.stringify(inventory, null, 2)}\n`);
  }
}

runIfEntry(process.argv[1], import.meta.url, async () => {
  await main(process.argv.slice(2));
  return 0;
});
