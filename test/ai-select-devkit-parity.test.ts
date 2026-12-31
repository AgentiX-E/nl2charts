import { describe, expect, it } from 'vitest';
import { chooseCandidateByRule } from '../packages/ai/src/select.js';
import { judgeOfficial } from '@agentix-e/nl2charts-devkit';

/**
 * `select.ts` mirrors `resultKey` from the devkit instead of importing it, because a production
 * package may not depend on the devkit (PKG2). A mirror that is not held to the original is a
 * second opinion, so the two are asked the same question: for every pair, "same key" has to mean
 * "the official judge says match".
 *
 * The parity test lives at the repository root, next to the other cross-package tests, because the
 * `ai` package itself may not import the devkit — not in `src` and not in `test`, where an
 * undeclared import would only work through workspace hoisting. `tools/check-layering.mjs` refuses
 * an undeclared devkit import in any package source or test, so this file is the only legal home.
 * Values are the ones a SQLite result set actually carries.
 */
describe('ai selector parity with the devkit judge', () => {
  it('agrees with the judge about which results are the same result', () => {
    const values = [
      [[1]],
      [[1.0]],
      [[1], [2]],
      [[2], [1]],
      [[1], [1]],
      [['1']],
      [[true]],
      [[0]],
      [[-0]],
      [[null]],
      [[]],
      [['a b'], [null]],
    ] as const;
    // A pair on its own cannot answer this: with two candidates and no agreement the tie goes to
    // the first, so `modal` returns index 0 whether or not the two results are equal. A third
    // candidate that matches neither separates the cases — index 1 exactly when the first two
    // agree, index 0 exactly when all three are distinct.
    for (const left of values) {
      for (const right of values) {
        const agreed =
          chooseCandidateByRule('modal', [
            { sql: 'X', rows: [[Symbol.for('distinct')]] },
            { sql: 'L', rows: left },
            { sql: 'R', rows: right },
          ]).index === 1;
        expect([left, right, agreed]).toEqual([left, right, judgeOfficial(left as never, right as never) === 'match']);
      }
    }
  });
});
