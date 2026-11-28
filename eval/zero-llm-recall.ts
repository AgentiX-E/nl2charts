/**
 * Zero-cost harness proof for the four zero-LLM recall primitives in
 * `packages/ai/src/columnRecall.ts`. It compares three column-recall arms over the shared,
 * hand-audited `CASES` from `linking-ablation.ts`: the shipped lexical linker, the vector
 * column recaller driven by a hash provider, and their union.
 *
 * HONESTY: this is a HARNESS PROOF of the mechanism, NOT an accuracy claim. The hash provider is
 * a deterministic bag-of-words algorithm with no semantics — a strong or weak reading says the
 * wiring runs, not that the recalled columns are semantically right. The union arm also returns
 * more columns than top-3, so a higher recall buys a larger prompt, which is not a free lunch.
 * A priced, execution-side verdict needs a real dispatch under the Org-secret workflow. Nothing
 * here promotes an arm into `SHIPPED_SQL`.
 */

import { pathToFileURL } from 'node:url';
import { columnRecallText, createHashEmbeddingProvider, vectorRecallColumns, mergeColumns, linkSchema } from '@agentix-e/nl2charts-ai';
import type { EmbeddingProvider, SchemaColumn, SchemaTable } from '@agentix-e/nl2charts-ai';
import { CASES, SCHEMA } from './linking-ablation.js';

/** Top-K used by every arm so the compare is at the same prompt budget where possible. */
export const TOPK = 3;

/**
 * Build the indexed text of a column. This delegates to the product's `columnRecallText` so the
 * harness and the product prompt index the same bytes: a second copy here had already drifted
 * once (r224 built it locally, r225 moved it into the package), and two index builders are two
 * definitions of "recall". `SchemaColumn`/`SchemaTable` are re-exported here for the callers.
 */
export function columnDescription(table: SchemaTable, column: SchemaColumn): string {
  return columnRecallText(table, column);
}

/** Map each `table.column` id to its indexed description, preserving schema order. */
export function idToDescription(schema: readonly SchemaTable[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const table of schema) {
    for (const column of table.columns) {
      map.set(`${table.table}.${column.name}`, columnDescription(table, column));
    }
  }
  return map;
}

/** The shipped lexical arm: top-3 ids from `linkSchema`'s default recallers. */
export function lexicalArm(question: string): string[] {
  return linkSchema(question, SCHEMA, TOPK).map((column) => `${column.table}.${column.column}`);
}

/** The vector arm: embed every column description, keep the top-3 by cosine, map back to ids. */
export async function vectorArm(question: string, provider: EmbeddingProvider): Promise<string[]> {
  const descriptions = idToDescription(SCHEMA);
  const ids = [...descriptions.keys()];
  const texts = [...descriptions.values()];
  const kept = await vectorRecallColumns(question, texts, provider, { topK: TOPK, threshold: 0.1 });
  const byText = new Map(texts.map((text, index) => [text, ids[index] as string]));
  return kept.map((text) => byText.get(text) as string).filter((id) => id !== undefined);
}

/** The union arm, source-confirmed `llm ∪ vector`: dedupe both arms with the audited union. */
export function unionArm(lexical: readonly string[], vector: readonly string[]): string[] {
  return mergeColumns(lexical, vector);
}

/** Field-level recall: the share of expected columns present in what the arm returned. */
export function fieldRecall(expected: readonly string[], returned: readonly string[]): number {
  if (expected.length === 0) return 1;
  const set = new Set(returned);
  const hits = expected.filter((column) => set.has(column)).length;
  return hits / expected.length;
}

/** One arm's mean field recall over the cases, plus its returned-id audit trail. */
export interface ArmRow {
  readonly arm: string;
  readonly meanRecall: number;
  readonly perCase: readonly (readonly string[])[];
}

/** The full harness report. */
export interface ZeroLlmHarnessReport {
  readonly note: string;
  readonly questions: number;
  readonly totalCases: number;
  readonly topK: number;
  readonly arms: readonly ArmRow[];
  /** Union recall minus lexical recall, in percentage points. */
  readonly unionGainPp: number;
}

const NOTE =
  'HARNESS PROOF, NOT an accuracy claim: a hash provider has no semantics, and the union arm '
  + 'buys recall with a larger prompt. A priced execution-side verdict needs a real dispatch.';

/** Options for the harness. `provider` is injected so a hosted provider can be used in CI. */
export interface HarnessOptions {
  readonly provider?: EmbeddingProvider;
  readonly log?: (line: string) => void;
  /** Limit how many cases run (a positive finite integer). */
  readonly limit?: number;
}

/** Run all three arms over the cases and return mean field recall for each. */
export async function runZeroLlmHarness(options: HarnessOptions = {}): Promise<ZeroLlmHarnessReport> {
  const limit = options.limit ?? CASES.length;
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('limit must be a positive finite number');
  const provider = options.provider ?? createHashEmbeddingProvider();
  const cases = CASES.slice(0, Math.min(Math.floor(limit), CASES.length));

  const lexicalIds: string[][] = [];
  const vectorIds: string[][] = [];
  const unionIds: string[][] = [];
  for (const testCase of cases) {
    const lexical = lexicalArm(testCase.question);
    const vector = await vectorArm(testCase.question, provider);
    lexicalIds.push(lexical);
    vectorIds.push(vector);
    unionIds.push(unionArm(lexical, vector));
  }

  const mean = (ids: readonly (readonly string[])[]): number =>
    ids.reduce((sum, returned, index) => sum + fieldRecall(cases[index]!.expected, returned), 0) / ids.length;
  const lexicalRecall = mean(lexicalIds);
  const vectorRecall = mean(vectorIds);
  const unionRecall = mean(unionIds);

  const arms: ArmRow[] = [
    { arm: 'lexical', meanRecall: lexicalRecall, perCase: lexicalIds },
    { arm: 'vector', meanRecall: vectorRecall, perCase: vectorIds },
    { arm: 'union', meanRecall: unionRecall, perCase: unionIds },
  ];
  for (const row of arms) options.log?.(`${row.arm.padEnd(8)} mean field recall ${(row.meanRecall * 100).toFixed(1)}%`);
  options.log?.(NOTE);

  return {
    note: NOTE,
    questions: cases.length,
    totalCases: CASES.length,
    topK: TOPK,
    arms,
    unionGainPp: (unionRecall - lexicalRecall) * 100,
  };
}

/** CLI entry: run with the local hash provider and print the harness proof. */
export async function main(): Promise<void> {
  await runZeroLlmHarness({ log: (line) => console.log(line) });
}

/**
 * Whether this module is the process entry point. Extracted so the guard is testable: an inline
 * `process.argv[1]` check leaves a branch no test can reach, and a suffix match would also fire
 * for `notzero-llm-recall.ts`. The exact URL comparison is the same one the guard used inline.
 */
export function isEntryPoint(argv1: string | undefined): boolean {
  return argv1 !== undefined && pathToFileURL(argv1).href === import.meta.url;
}

if (isEntryPoint(process.argv[1])) {
  await main();
}
