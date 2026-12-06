/**
 * The provider-agnostic orchestration of APEX-SQL's agentic exploration loop.
 *
 * APEX-SQL reframes text-to-SQL from a one-shot translation into a
 * Hypothesis-Verification dialogue with the data: an opaque column or value is
 * investigated by running an exploratory query against the real database, the
 * finding is folded into a refined plan, a candidate is synthesized, and the
 * candidate is confirmed before it is returned. The measured payoff in the paper
 * is a "performance multiplier" — a stronger effect on stronger models — but the
 * loop itself is model-independent, which is why it lives here behind an injected
 * `LlmProvider` and an injected executor and never names a vendor.
 *
 * Two boundaries are deliberate:
 *
 * - The model emits one of four actions (EXPLORE/REFINE/SQL/CONFIRM). Only an
 *   EXPLORE action carries a query, and only that query reaches the executor.
 *   Treating a REFINE's prose or a CONFIRM's payload as runnable SQL would turn a
 *   reasoning step into a data mutation risk, so the executor is never handed a
 *   statement the model did not label for exploration.
 * - The loop is bounded by `maxSteps`. An unbounded agent cannot be priced, and a
 *   priced claim is the only kind this repository publishes.
 */

import type { LlmProvider } from './provider.js';
import { turnTemperature } from './provider.js';

/** The four actions in APEX-SQL's agent action space. */
export const ACTIONS = ['EXPLORE', 'REFINE', 'SQL', 'CONFIRM'] as const;

/** One action the model can take. */
export type ExploreAction = (typeof ACTIONS)[number];

/** One recorded step of the loop, including any observation an EXPLORE produced. */
export interface ExploreStep {
  readonly action: ExploreAction;
  /** The instruction text after the action word (the query, or the refined plan). */
  readonly text: string;
  /** The executor's rendering of the rows, present only on EXPLORE steps that ran. */
  readonly observation?: string;
}

/**
 * The action named at the start of a reply, or null when no action is named.
 *
 * Anchored to the start of the (trimmed, decoration-stripped) reply so a sentence
 * that merely mentions "explore" mid-thought is not read as an instruction to run
 * a query. A colon or dash after the word is accepted because a model that writes
 * `EXPLORE: ...` has followed the protocol as it read it.
 */
/**
 * A label a model may write before the action, as optional decoration.
 *
 * Model replies such as `Action: SQL.` have followed the protocol as the model
 * read it, so the label is tolerated — but only at the start, anchored, so a
 * sentence that merely mentions "SQL" mid-thought is never read as a command.
 */
// A model may prefix the action with `Action:` or a step counter (`step 2:`), both anchored and
// both followed by a separator. Guide 60 documents `step 2: SQL.` as tolerated decoration, so the
// reader must accept it — and the payload reader shares this class, stripping the same prefix.
const ACTION_LABEL = '(?:(?:action|step\\s+\\d+)\\s*[:#\\-–—]\\s*)?';
// A model often bolds the action word — `**EXPLORE**: <sql>` — so the `**` sits
// after the word and before the separator, where the outer trim cannot reach it.
// Tolerate trailing markdown emphasis on the word itself, still anchored.
const ACTION_DECOR = '[*_]*';

// The separator after an action word. A period is included because models write `SQL. SELECT 1`
// — guide 60 promises `SQL.` is tolerated, and treating the period as punctuation rather than a
// terminator is what makes that promise hold when a payload follows. Both the action reader and
// the payload reader use this one class, so they can never disagree on where the payload starts.
const ACTION_SEP = '[:.#\\-–—]';

export function parseAction(text: string): ExploreAction | null {
  const cleaned = text.trim().replace(/^[*_`#\s]+|[*_`#\s.]+$/g, '');
  const match = new RegExp(`^${ACTION_LABEL}(EXPLORE|REFINE|SQL|CONFIRM)${ACTION_DECOR}(?:\\s*${ACTION_SEP}\\s*|\\s+|$)`, 'i').exec(cleaned);
  if (match === null) return null;
  return match[1]?.toUpperCase() as ExploreAction;
}

/** What an EXPLORE action carries after its label: the exploratory query. */
function payload(text: string): string {
  const cleaned = text.trim().replace(/^[*_`#\s]+|[*_`#\s.]+$/g, '');
  return cleaned.replace(new RegExp(`^${ACTION_LABEL}(EXPLORE|REFINE|SQL|CONFIRM)${ACTION_DECOR}\\s*${ACTION_SEP}?\\s*`, 'i'), '').trim();
}

/** Build the prompt that asks the model for its next action. */
export function buildExplorationPrompt(
  question: string,
  hypothesis: string,
  history: readonly ExploreStep[],
  stepsLeft?: number,
): string {
  const lines = [
    'You are investigating a database to answer a question. Work in small, verifiable steps.',
    'On each turn emit exactly one action on the first line:',
    '- EXPLORE: <sql>  — run a read-only query against the real data to test an assumption',
    '- REFINE: <note>  — update your hypothesis from what you observed',
    '- SQL: <sql>      — synthesize the candidate answer statement',
    '- CONFIRM         — the candidate is correct; finish',
    'Rules:',
    '- Only EXPLORE carries a query. Do not write SQL under any other action.',
    '- Explore opaque values and column meanings before committing to the candidate.',
    '- Confirm only after the candidate is consistent with what you observed.',
    '',
    `Question: ${question}`,
  ];
  if (hypothesis.length > 0) lines.push(`Current hypothesis: ${hypothesis}`);
  if (history.length > 0) {
    lines.push('', 'History:');
    for (const step of history) {
      lines.push(`- ${step.action}${step.text.length > 0 ? `: ${step.text}` : ''}`);
      if (step.observation !== undefined) lines.push(`  observed: ${step.observation}`);
    }
  }
  // A weak model with no sense of the remaining budget keeps exploring until
  // the hard ceiling. Making the budget visible — and sharpening the final two
  // turns into an explicit CONFIRM directive — is the zero-cost convergence
  // lever. It is opt-in (`budgetHint`) so the shipped loop is unchanged until
  // an A/B dispatch measures whether confirmation actually improves.
  if (stepsLeft !== undefined) {
    lines.push('', `Steps remaining: ${stepsLeft}.`);
    if (stepsLeft <= 2) {
      // ONE action per turn, always. An earlier phrasing asked for SQL *and*
      // CONFIRM in the same breath; the frozen weak model chose SQL twice, never
      // confirmed, and rewrote the candidate on the last step (round 277 A/B).
      // A conditional single-action choice keeps the convergence intent without
      // breaking the protocol the rest of the prompt declares.
      lines.push(
        `Only ${stepsLeft} step${stepsLeft === 1 ? '' : 's'} left: emit exactly one action now — if the candidate SQL is already written, finish with CONFIRM; otherwise emit SQL to write the candidate. Do not start another EXPLORE.`,
      );
    }
  }
  lines.push('', 'Next action:');
  return lines.join('\n');
}

/** The result of an executed exploratory query. */
export interface ExplorationObservation {
  /** The query that was run, echoed for the trace. */
  readonly sql: string;
  /** The real rows the executor returned. */
  readonly rows: readonly (readonly unknown[])[];
  /** A compact rendering of the result, folded back into the prompt. */
  readonly text: string;
}

/** Options for `explore`. */
export interface ExploreOptions {
  readonly question: string;
  readonly provider: LlmProvider;
  /** Executes a read-only exploratory query against the real database. */
  readonly execute: (sql: string) => Promise<ExplorationObservation>;
  /** Hard ceiling on model turns, so the loop's cost is bounded. */
  readonly maxSteps: number;
  /** Passed through to the provider; deployment-owned like every other call. */
  readonly temperature?: number | null;
  /**
   * Opt-in convergence lever: reveal the remaining step budget in each prompt
   * and urge CONFIRM in the last two turns. Off by default so the shipped loop
   * stays byte-identical until an A/B dispatch proves a gain.
   */
  readonly budgetHint?: boolean;
}

/** Why the loop stopped, when it did not confirm a candidate. */
export type ExploreReason = 'confirmed' | 'step-limit' | 'unreadable';

/** The outcome of an exploration. */
export interface ExploreResult {
  readonly steps: readonly ExploreStep[];
  /** The last synthesized candidate SQL, empty when none was written. */
  readonly sql: string;
  /** True when the model reached CONFIRM. */
  readonly confirmed: boolean;
  readonly reason: ExploreReason;
}

/**
 * Run the bounded Hypothesis-Verification loop.
 *
 * EXPLORE queries are executed and their observations fed back; REFINE updates
 * the hypothesis; SQL records a candidate; CONFIRM ends the loop. Any reply whose
 * action cannot be read ends it as `unreadable` rather than being retried — a
 * silent retry would make an unbounded loop out of a bounded one.
 */
export async function explore(options: ExploreOptions): Promise<ExploreResult> {
  if (options.maxSteps < 1) throw new Error('explore needs maxSteps >= 1');
  const steps: ExploreStep[] = [];
  let hypothesis = '';
  let candidate = '';

  for (let step = 0; step < options.maxSteps; step += 1) {
    const stepsLeft = options.maxSteps - step;
    const prompt = buildExplorationPrompt(
      options.question,
      hypothesis,
      steps,
      options.budgetHint === true ? stepsLeft : undefined,
    );
    const reply = await options.provider.complete({
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: options.question },
      ],
      temperature: turnTemperature(options.temperature),
      purpose: 'generate',
    });
    const action = parseAction(reply.text);
    if (action === null) {
      return { steps, sql: candidate, confirmed: false, reason: 'unreadable' };
    }
    const text = payload(reply.text);

    if (action === 'EXPLORE') {
      const observation = await options.execute(text);
      steps.push({ action, text, observation: observation.text });
    } else if (action === 'REFINE') {
      hypothesis = text;
      steps.push({ action, text });
    } else if (action === 'SQL') {
      candidate = text;
      steps.push({ action, text });
    } else {
      // CONFIRM: only a candidate that was written can be confirmed. A bare
      // CONFIRM with nothing synthesized still ends the loop, with empty SQL.
      steps.push({ action, text });
      return { steps, sql: candidate, confirmed: true, reason: 'confirmed' };
    }
  }

  return { steps, sql: candidate, confirmed: false, reason: 'step-limit' };
}
