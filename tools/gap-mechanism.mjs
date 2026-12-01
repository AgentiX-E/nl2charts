#!/usr/bin/env node
/**
 * Decompose the same-model OpenSearch-SQL gap into the cells that actually carry it.
 *
 * The paired artifact is aggregate: it records the four McNemar cells, not a per-question SQL, so
 * attributing each of the 50 competitor-only wins to a named generation mechanism would require
 * either a new paid run or a fabricated label. Neither is acceptable. What the artifact supports is
 * an exact arithmetic decomposition: the 8.67pp gap is entirely the net of 50 exclusive wins against
 * 20 losses, and a 26-question unfinished tail bounds the reading from below. Since split, model,
 * executor, judge and prompt coordinates are held fixed, the only coordinate left to carry the
 * difference is the generation/retrieval method — which is where the next experiment must aim.
 *
 * This is a reading of recorded numbers, never a new measurement: it calls no model and reads only
 * the committed baseline. `node tools/gap-mechanism.mjs` prints the table.
 */
import { readFileSync } from 'node:fs';

/** The model, the judge, the executor and the split are pinned by the coordinates file. */
const HELD = ['model', 'judge', 'executor', 'split', 'prompt'];

/** Turn the baseline's recorded cells into a named, auditable decomposition. */
export function decomposeGap(baseline) {
  const paired = baseline.paired;
  const competitorExclusive = paired.competitorOnly;
  const oursExclusive = paired.oursOnly;
  const executable = baseline.execution.executable;
  const judged = baseline.scope.judged;
  return {
    competitorExclusive,
    oursExclusive,
    netExclusive: competitorExclusive - oursExclusive,
    deltaPp: paired.delta * 100,
    both: paired.both,
    neither: paired.neither,
    judged,
    unattributedTail: judged - executable,
    competitorAnsweredSetAccuracy: (baseline.execution.passed / executable) * 100,
    sameCoordinates: [...HELD],
    differingCoordinate: 'generation/retrieval method',
    p: paired.p,
  };
}

/** One line per fact, so a reader can check the sign and the boundary without a chart. */
export function formatMechanismTable(table) {
  return [
    'OpenSearch-SQL same-model gap — mechanism decomposition (baseline, not a leaderboard claim)',
    `  competitor-exclusive wins : ${String(table.competitorExclusive)}`,
    `  ours-exclusive wins       : ${String(table.oursExclusive)}`,
    `  net exclusive             : ${String(table.netExclusive)}  (delta ${table.deltaPp.toFixed(2)}pp; negative = ours behind)`,
    `  both / neither            : ${String(table.both)} / ${String(table.neither)}`,
    `  unattributed tail         : ${String(table.unattributedTail)} questions unfinished at the job cap — 67.05% is a lower bound`,
    `  competitor answered-set   : ${table.competitorAnsweredSetAccuracy.toFixed(1)}%`,
    `  held coordinates          : ${table.sameCoordinates.join(', ')}`,
    `  only differing coordinate : ${table.differingCoordinate}`,
    '  next experiment           : isolate generation/retrieval with a completed, paired dispatch; do not re-run for a number already held',
  ].join('\n');
}

function main() {
  const baseline = JSON.parse(readFileSync('eval/baseline/opensearch-sql-minidev.json', 'utf8'));
  console.log(formatMechanismTable(decomposeGap(baseline)));
  return 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main());
}
