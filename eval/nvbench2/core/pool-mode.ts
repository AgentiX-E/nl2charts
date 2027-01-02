/**
 * The candidate-pool dispatcher: one entry point so the fitting and replay tools enumerate the
 * same bytes for a given pool mode.
 */
import type { ChartCandidate, ChartDraft, GroundingMap, SchemaView } from './types.js';
import { enumeratePool } from './pool.js';
import { enumerateWidePool } from './pool-wide.js';
import { enumerateComposedPool } from './pool-composed.js';
import { enumerateCompletePool } from './pool-complete.js';

/** Every candidate pool a replay or a fit can enumerate. */
export type CandidatePoolMode = 'legacy' | 'wide' | 'composed' | 'complete' | 'complete-filter';

/** The input shared by every pool enumerator. */
export interface CandidatePoolInput {
  readonly charts: readonly ChartDraft[];
  readonly schema: SchemaView;
  readonly grounding: GroundingMap;
  readonly question: string;
  readonly max?: number;
}

/** Enumerate the pool of one mode: legacy (round 512), wide (519), composed (524), complete (533). */
export function enumeratePoolFor(mode: CandidatePoolMode, input: CandidatePoolInput): ChartCandidate[] {
  if (mode === 'complete' || mode === 'complete-filter') {
    return enumerateCompletePool({ ...input, filters: mode === 'complete-filter' });
  }
  if (mode === 'composed') return enumerateComposedPool(input);
  if (mode === 'wide') return enumerateWidePool(input);
  return enumeratePool(input);
}
