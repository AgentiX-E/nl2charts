#!/usr/bin/env node
/**
 * Decide whether a same-model competitor reading may be used to conclude "we ported the
 * mechanisms and still lose, so the lever is exhausted".
 *
 * The 8.67pp OpenSearch-SQL reading paired a fully loaded competitor pipeline (eight nodes,
 * self-taught CoT, SQL-Like, three alignments, 21 candidates, result-set vote) against OUR
 * `metadata+evidence` arm — a single prompt, one call, none of those mechanisms switched on.
 * That number is a real scale reading, but it is not a mechanism-parity reading. Using it to
 * close "opensearch-mechanisms" as generation/retrieval-exhausted was a reasoning error: the
 * arm on our side had not installed the mechanisms the conclusion declared redundant.
 *
 * This tool reads the baseline and the shipped recipe and says, in one auditable verdict,
 * whether the arms are at parity and what a fair re-reading would require. It calls no model
 * and changes no number. It is a guard on the *claim*, not on the measurement.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const BASELINE = resolve(ROOT, 'eval/baseline/opensearch-sql-minidev.json');
const SHIPMENT = resolve(ROOT, 'eval/bird/shipment.json');

/** The mechanisms the competitor's loaded pipeline carries on the generation/retrieval side. */
export const COMPETITOR_MECHANISMS = [
  'self-taught-cot',
  'sql-like',
  'value-retrieval',
  'error-specific-fewshot',
  'result-set-vote',
  'multi-candidate(21)',
  'alignment-nodes',
];

/** What our arms actually switch on, per the recipe and the arm catalogue. */
export const ARM_CAPABILITIES = {
  'metadata+evidence': [],
  'macsql-prompt': ['synthetic-examples'],
  'select': ['multi-candidate(3)', 'result-set-vote'],
  'select-mixed': ['multi-candidate(3)', 'result-set-vote', 'prompt-diversity'],
  'select5': ['multi-candidate(5)', 'result-set-vote'],
};

/**
 * An arm is at mechanism parity with the competitor only if it carries the full-loaded set.
 * No shipped or on-demand arm does: our multi-candidate arms use 3-5 candidates, not 21, and
 * none carries self-taught CoT, SQL-Like, the alignments or value retrieval in one run.
 */
export function auditParity(baseline, shippedArm) {
  const oursArm = baseline.reference.arm;
  const oursCaps = ARM_CAPABILITIES[oursArm] ?? [];
  const missing = COMPETITOR_MECHANISMS.filter((m) => !oursCaps.includes(m));
  const sameModel = baseline.reference.model === baseline.competitor.model;
  const sameQuestions =
    baseline.reference.questionIds.length === baseline.competitor.questionIds.length;

  return {
    oursArm,
    shippedArm,
    oursArmIsShipped: oursArm === shippedArm,
    sameModel,
    sameQuestions,
    competitorMechanisms: [...COMPETITOR_MECHANISMS],
    oursCapabilities: oursCaps,
    missingMechanisms: missing,
    atMechanismParity: missing.length === 0,
    // The verdict that must not be drawn from a non-parity arm.
    supportsExhaustionClaim: sameModel && sameQuestions && missing.length === 0,
  };
}

export function formatParity(audit) {
  return [
    'Same-model OpenSearch-SQL reading — arm-parity audit',
    `  ours arm in the baseline : ${audit.oursArm}`,
    `  shipped arm              : ${audit.shippedArm}`,
    `  ours arm is the shipped arm: ${audit.oursArmIsShipped}`,
    `  same model / same questions: ${audit.sameModel} / ${audit.sameQuestions}`,
    `  mechanisms on our arm    : ${audit.oursCapabilities.join(', ') || '(none)'}`,
    `  mechanisms NOT on our arm: ${audit.missingMechanisms.join(', ')}`,
    `  at mechanism parity      : ${audit.atMechanismParity}`,
    `  supports "mechanisms exhausted" claim: ${audit.supportsExhaustionClaim}`,
    audit.supportsExhaustionClaim
      ? '  => the reading may close the mechanism lever.'
      : '  => the reading is a scale, NOT a mechanism verdict. A fair re-reading must put the full-loaded generation/retrieval chain on OUR side at the same model and question set.',
  ].join('\n');
}

function readShippedArm() {
  const shipment = JSON.parse(readFileSync(SHIPMENT, 'utf8'));
  // The shipped arm is the challenger that won the adoption decision.
  const winner = shipment.decisions.at(-1);
  return winner?.challenger?.arm ?? 'unknown';
}

function main() {
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const audit = auditParity(baseline, readShippedArm());
  console.log(formatParity(audit));
  return 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main());
}
