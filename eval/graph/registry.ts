/**
 * The graph grid's empty cells: which (suite, arm) pairs have no reading, and what one would cost.
 *
 * ## Why this file exists
 *
 * `eval/graph/metrics.json` is the ledger every graph number resolves against, and until this round
 * nothing read it. The consequence was measurable rather than hypothetical: fifteen of the thirty-one
 * `graph-bench` dispatches between rounds 296 and 310 were never registered, including the whole
 * `cinema` board and both retry arms — so the two rounds that shipped the empty-result turn quoted
 * numbers that the file claiming to hold the readings did not contain. A ledger nothing reads is a
 * document, and a document drifts.
 *
 * The registry is now read by `test/graph-registry.test.ts`, which walks every cell the runner
 * accepts and demands that each one is either **measured** (a row exists, with the dispatch that
 * bought it) or **declared here** (no row, and why). Both directions fail the build: a cell can be
 * added to the grid and never measured, and a declaration can outlive the reading that made it
 * unnecessary.
 *
 * ## What a declaration is allowed to say
 *
 * A cell is not "unmeasured" for lack of time — a table of good intentions is the thing this file
 * exists to replace. Each entry names a property of the corpus that makes the reading uninformative,
 * so that a reader can check the claim against the board rather than trust the sentence. The first
 * four entries are the same property seen from two angles: an arm whose only mechanism fires on an
 * empty result has nothing to do on a board its baseline already answers completely.
 */
import type { GraphBenchArm, GraphBenchSuite } from './run.js';

/** One cell of the grid with no reading, and the reason it has none. */
export interface UnmeasuredCell {
  readonly suite: GraphBenchSuite;
  readonly arm: GraphBenchArm;
  /** Why a reading here would not support a claim. Checkable against the board it cites. */
  readonly why: string;
  /** What one dispatch would cost, so that the declaration is a price and not an excuse. */
  readonly cost: string;
}

/** The cells, and the reason each one is empty. */
export const UNMEASURED: readonly UnmeasuredCell[] = [
  {
    suite: 'cypher',
    arm: 'llm-retry',
    why: 'the baseline this arm extends (`llm-link`) reads 20/20 on this corpus across three '
      + 'samples, so a turn that fires only on an empty result cannot fire at all: the reading '
      + 'would price a turn that never happens and would equal `llm-link` on every question',
    cost: '¥0.04 a sample',
  },
  {
    suite: 'cypher',
    arm: 'llm-retry-blind',
    why: 'the control for the cell above, and empty for the same reason: there is no refusal on '
      + 'this corpus to hand a second call',
    cost: '¥0.04 a sample',
  },
  {
    suite: 'sparql',
    arm: 'llm-retry',
    why: '`llm` answers 20/20 here on the first reading, so the turn has no empty result to act '
      + 'on; the one arm with a narrower prompt (`llm-pruned`) also reads 20/20, so the corpus '
      + 'cannot separate a turn from a second call',
    cost: '¥0.03 a sample',
  },
  {
    suite: 'sparql',
    arm: 'llm-retry-blind',
    why: 'the control for the cell above, empty for the same reason: a saturated board has no '
      + 'refusal to retry',
    cost: '¥0.03 a sample',
  },
];
