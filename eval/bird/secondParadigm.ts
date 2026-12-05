/**
 * The independent second paradigm for DPC, expressed with injected collaborators.
 *
 * DPC re-ranks SQL candidates by agreement with a reference computed by a *second,
 * independent* paradigm. The previous producer anchored that reference on the gold
 * statement's own result (`referenceFromGold`), which is answer leakage: a product
 * has no gold statement to run, so a mechanism whose reference needs one cannot be
 * shipped. This module produces the reference the way a product can — by asking a
 * model, in a prompt that carries no gold and no candidate, to re-derive the answer
 * from the schema and evidence, then executing that independent statement on the
 * real data through an injected executor.
 *
 * Everything that can be decided without a credential is a pure function here; the
 * model call and the SQL execution are injected. That is why the module is covered
 * end to end by a real scripted provider and a real in-process executor with no
 * mock of our own code, and why nothing in this file names an LLM vendor.
 *
 * The agreement core (`bsF1` / `rankCandidates`) already lives in the product `ai`
 * package and is exported; a caller in the product can use this same reference
 * derivation with its own executor. That is what removes the experiment/product
 * split: the readout and the product now score with the same two functions over
 * references obtained the same way, neither of which reads gold.
 */

import type { LlmProvider } from '@agentix-e/nl2charts-ai';

/** The inputs the second-paradigm prompt is allowed to see — notably no gold SQL. */
export interface SecondParadigmInput {
  readonly question: string;
  readonly schema: string;
  readonly evidence: string;
}

/** A statement that runs against a database and returns rows, injected by the caller. */
export type SecondParadigmExecutor = (
  db: string,
  sql: string,
) => Promise<{ ok: boolean; rows: readonly (readonly unknown[])[]; columns?: readonly string[] }>;

/**
 * Build the prompt that asks for an independent recomputation.
 *
 * Deliberately kept to the same information the product has at answer time — the
 * question, the schema and any evidence. Neither a gold statement nor a candidate
 * is present, so the reference cannot be a copy of either. The instruction to work
 * "independently" is what makes the resulting statement a second opinion rather
 * than a translation of the shipped arm.
 */
export function buildSecondParadigmPrompt(input: SecondParadigmInput): string {
  const lines = [
    'You are given a database schema and a question. Write one SQLite statement that recomputes the answer independently.',
    'Work from the schema and the question only. Return only the SQL.',
    `Schema: ${input.schema}`,
  ];
  if (input.evidence.length > 0) lines.push(`Evidence: ${input.evidence}`);
  lines.push(`Question: ${input.question}`, 'Independent SQL:');
  return lines.join('\n');
}

/**
 * Extract the statement from a provider reply, tolerating a markdown fence.
 * Returns empty when there is no statement, so the caller never executes prose.
 */
export function extractSecondParadigmSql(reply: string): string {
  const fenced = /```(?:sql)?\s*([\s\S]*?)```/i.exec(reply);
  const raw = fenced === null ? reply : fenced[1] ?? '';
  const line = raw
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0 && !part.startsWith('--'));
  if (line === undefined) return '';
  if (!/\bselect\b|^\s*with\b/i.test(line)) return '';
  return line.trim();
}

/** Options for `deriveSecondParadigmReference`. */
export interface DeriveSecondParadigmOptions extends SecondParadigmInput {
  readonly provider: LlmProvider;
  readonly execute: SecondParadigmExecutor;
  readonly db: string;
  /** Bounded number of independent statements to try; <= 0 means one attempt. */
  readonly maxAttempts?: number;
  /** Passed through to the provider; deployment-owned like every other call. */
  readonly temperature?: number | null;
}

/**
 * Derive the reference rows by independent recomputation.
 *
 * Each attempt asks the provider for a statement it has no gold to copy, extracts
 * it, and executes it against the real database. The first statement that runs is
 * the reference. A reply with no statement spends no execution; a statement that
 * fails to run is retried up to `maxAttempts`. If nothing ever runs the function
 * returns empty rows — an empty reference is a fact to report (the producer skips
 * the case), never a fabricated answer. This is a total function: a zero or
 * negative attempt budget is treated as a single attempt.
 */
export async function deriveSecondParadigmReference(
  options: DeriveSecondParadigmOptions,
): Promise<readonly (readonly unknown[])[]> {
  const attempts = Math.max(1, options.maxAttempts ?? 1);
  const prompt = buildSecondParadigmPrompt({
    question: options.question,
    schema: options.schema,
    evidence: options.evidence,
  });
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const reply = await options.provider.complete({
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: options.question },
      ],
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      purpose: 'generate',
    });
    const sql = extractSecondParadigmSql(reply.text);
    if (sql.length === 0) continue;
    const result = await options.execute(options.db, sql);
    if (result.ok) return result.rows;
  }
  return [];
}
