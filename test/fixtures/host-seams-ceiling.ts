/**
 * Zero-call ceiling per new host seam (round 461).
 *
 * The rule from `docs/design/host-memory-contracts.md`: before any paid arm, replay frozen
 * artifacts and count how many failures a seam could even touch. A seam whose reachable upper
 * bound is below the repository's net-win bar (16 net wins) closes in writing without a dispatch.
 *
 * Only frozen artifacts in this repository are read; nothing calls a model.
 */
import { SCENARIOS } from '../../eval/semantic-author.js';
import { ADVERSARIAL_SCRIPTS, RULE_SCRIPTS } from '../../eval/semantic-conversation.js';

/** The net-win bar the repository uses for a host-memory paid arm (microglia rounds 431-434). */
export const REQUIRED_NET_BAR = 16;

export interface SeamCeiling {
  readonly seam: 'semantic-authoring' | 'conversation-feedback';
  readonly artifact: string;
  /** Units in the frozen artifact (scenarios or turns). */
  readonly population: number;
  /** Failures recorded in frozen artifacts that a recall could touch. */
  readonly frozenFailures: number;
  /** Upper bound of units a recalled lesson could change, even if every unit failed. */
  readonly reachableUpperBound: number;
  readonly requiredBar: number;
  readonly clearsBar: boolean;
  readonly verdict: 'closed-in-writing' | 'candidate';
  readonly reason: string;
}

export interface HostSeamsCeilingReport {
  readonly bar: number;
  readonly seams: readonly SeamCeiling[];
  readonly ok: boolean;
}

/** Count the frozen units and the upper bound of each seam without any model call. */
export function runHostSeamsCeiling(bar: number = REQUIRED_NET_BAR): HostSeamsCeilingReport {
  // Only a scenario that expects an authored model can be changed by a recalled rule; the
  // refusal and clarification scenarios expect no model.
  const buildScenarios = SCENARIOS.filter((scenario) => scenario.expectedKind === 'model');
  const ruleTurns = RULE_SCRIPTS.reduce((total, script) => total + script.turns.length, 0);
  const ruleRefusalTurns = RULE_SCRIPTS.reduce(
    (total, script) => total + script.turns.filter((turn) => 'refusal' in turn.expected).length,
    0,
  );
  const adversarialTurns = ADVERSARIAL_SCRIPTS.reduce((total, script) => total + script.turns.length, 0);
  const adversarialRefusals = ADVERSARIAL_SCRIPTS.reduce(
    (total, script) => total + script.turns.filter((turn) => 'refusal' in turn.expected).length,
    0,
  );

  // A recalled rule can change an authored model only for a scenario that builds one, and no
  // frozen authoring baseline exists yet, so the upper bound is every build scenario.
  const authoringUpper = buildScenarios.length;
  // Conversation feedback is a clarification on a refused follow-up; exact rule turns have no
  // failure to correct, and the adversarial refusal turns are the only ones a clarification fits.
  const conversationUpper = adversarialRefusals;

  const seams: SeamCeiling[] = [
    {
      seam: 'semantic-authoring',
      artifact: 'eval/semantic-author.ts (SCENARIOS)',
      population: SCENARIOS.length,
      frozenFailures: 0,
      reachableUpperBound: authoringUpper,
      requiredBar: bar,
      clearsBar: authoringUpper >= bar,
      verdict: authoringUpper >= bar ? 'candidate' : 'closed-in-writing',
      reason: `no frozen authoring baseline exists; even if every one of the ${buildScenarios.length} model scenarios failed, a recalled rule could touch at most ${authoringUpper} < ${bar}`,
    },
    {
      seam: 'conversation-feedback',
      artifact: 'eval/semantic-conversation.ts (RULE_SCRIPTS, ADVERSARIAL_SCRIPTS)',
      population: ruleTurns + adversarialTurns,
      frozenFailures: ruleTurns - ruleRefusalTurns,
      reachableUpperBound: conversationUpper,
      requiredBar: bar,
      clearsBar: conversationUpper >= bar,
      verdict: conversationUpper >= bar ? 'candidate' : 'closed-in-writing',
      reason: `${ruleTurns} rule turns resolve exactly with deterministic edits (no failure to correct) and only ${adversarialRefusals} adversarial refusal turns admit a clarification`,
    },
  ];
  return {
    bar,
    seams,
    ok: seams.every((seam) => seam.verdict === 'closed-in-writing' || seam.reachableUpperBound >= bar),
  };
}
