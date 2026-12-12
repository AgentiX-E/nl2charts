/**
 * The ledger and the product, joined: the clause the reading was bought with is in the pipeline.
 *
 * `eval/baseline/spider4sparql-arm.json` keeps, under `previous`, the reading whose 136 answers were
 * made runnable by adding the grouping clause SPARQL 1.1 requires — and the round after it, whose 636
 * were bought with five prompt sentences and no repair of a *correct* answer. A reading like that is only a fact about the product if the product applies the same
 * rewrite to the same statements — and the failure this file exists for is the one this project has
 * already paid for once, in the SQL side: the best combination the experiment found was not the
 * prompt the product sent, and nothing noticed for three rounds.
 *
 * So the check is behavioural rather than declarative. It does not read a configuration variable and
 * compare it with another configuration variable; it asks the shipped generator to turn a question
 * into a statement and looks at the statement:
 *
 * - the reply is the shape 135 of the benchmark's wrong answers had (aggregation, no `GROUP BY`);
 * - the product's statement must contain the clause, and its evidence must name the mechanism;
 * - a Cypher reply must not be touched by it, because Cypher groups by its projection.
 *
 * The arithmetic half is the other direction of the same join, and it has two shapes now, because the
 * two readings were bought differently. A *repair* may only replace an answer that did not run, so its
 * `beforeOnly` is zero by construction and the whole gain is the after-only column — that is asserted
 * against `previous.repair`. A *prompt change* and an *empty turn* may both replace an answer that was
 * already right, so their pairings are two-sided: 47 answers became wrong under the sentences and 10
 * under the empty turn, `beforeOnly` is 47 and 10 rather than 0, and the ledger has to say so instead
 * of borrowing the repair's one-sidedness. The two objects are kept apart for exactly that reason —
 * `paired` is this dispatch against its own first pass, `previous.paired` is the sentence change
 * against the dispatch before it — and the bucket table belongs to the latter, whose left run is the
 * one that produced it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import { createReplayProvider } from '@agentix-e/nl2charts-ai';
import type { OntologySchema } from '@agentix-e/nl2charts-spec';

const ROOT = resolve(import.meta.dirname, '..');
const LEDGER = JSON.parse(
  readFileSync(resolve(ROOT, 'eval/baseline/spider4sparql-arm.json'), 'utf8'),
) as {
  instrument: string;
  correct: number;
  scored: number;
  correctOverEmpty: number;
  paired: {
    leftRun: number;
    leftCorrect: number;
    scored: number;
    bothRight: number;
    beforeOnly: number;
    afterOnly: number;
    bothWrong: number;
    mcnemarExactP: number;
    /**
     * Each side's own correct count, stated by the pair rather than recomputed from the current row.
     *
     * Round 346 made the whole board scorable, which moved the row from 630 to 677 without moving a
     * single verdict in the pair. A test that recomputed the right side from the row would have been
     * asserting that the repair changed answers it never touched.
     */
    rightCorrect: number;
    rightCorrectOverEmpty: number;
    firstPass: { correct: number; correctOverEmpty: number };
  };
  previous: {
    correct: number;
    paired: {
      leftCorrect: number;
      scored: number;
      bothRight: number;
      beforeOnly: number;
      afterOnly: number;
      bothWrong: number;
    };
    rules: {
      readonly ablation: readonly {
        bucket: string;
        held: number;
        fixed: number;
        broken: number;
        unsettled: number;
      }[];
    };
    repair: {
    executed: number;
    didNotRun: number;
    stopped: number;
    normalised: number;
    repairedByCall: number;
    keptBecauseTheRepairDidNotRun: number;
      paired: { scored: number; bothRight: number; beforeOnly: number; afterOnly: number; bothWrong: number };
    };
  };
};

const ONTO: OntologySchema = {
  name: 'spider',
  classes: [],
  predicates: [{ name: 'http://ex/country', numeric: false }],
};

/** The shape 135 of round 334's wrong answers had: an aggregate in the projection, no clause. */
const UNGROUPED =
  '{"query":"SELECT ?country (COUNT(?singer) AS ?n) WHERE { ?singer <http://ex/country> ?country }","kind":"TABLE"}';

describe('the shipped reading and the shipped pipeline', () => {
  it('names an instrument that exists, so the reading can be reproduced', () => {
    const file = LEDGER.instrument.split(/\s+/)[0] as string;
    expect(existsSync(resolve(ROOT, file))).toBe(true);
  });

  it('applies the clause the ledger used to credit the repair pass with, in the pipeline that ships', async () => {
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many singers each country has', response: UNGROUPED }]),
    }).plan('sparql', 'how many singers each country has', ONTO);
    // The ledger's `normalised` is zero *because* the clause now runs before an answer is executed:
    // the shipper does not repair what the pipeline already wrote. The assertion is the pair — a
    // pipeline that adds the clause and a ledger that records nothing left for the repair to
    // normalise — and either half alone would be satisfied by a pipeline that had stopped doing it.
    expect(LEDGER.previous.repair.normalised).toBe(0);
    expect(delegated.plan.query).toContain('GROUP BY ?country');
    expect(delegated.grouped).toEqual(['country']);
    expect(delegated.rewrites).toContain('group');
  });

  it('leaves a Cypher reply alone, because that dialect has no such clause', async () => {
    const reply = '{"query":"MATCH (p:Person) RETURN p.firstName, count(*)","kind":"TABLE"}';
    const delegated = await createGraphLlmGenerator({
      provider: createReplayProvider([{ match: 'how many people share each name', response: reply }]),
    }).plan('cypher', 'how many people share each name', {
      name: 'ldbc',
      labels: ['Person'],
      relationshipTypes: [],
      properties: [{ name: 'firstName', numeric: false }],
    });
    expect(delegated.grouped).toBeUndefined();
  });

  it('counts the pass and the clause as two stages, not as one population', () => {
    const { normalised, didNotRun, repairedByCall } = LEDGER.previous.repair;
    // What the pass itself did is bounded by what was left for it, and the bound is the whole claim:
    // 47 answers cost 100 calls, and the 53 it could not fix were kept as they were rather than
    // dropped. `normalised` is zero here rather than absent, because a reader has to be able to tell
    // "the clause ran and moved nothing" from "the clause was not part of this reading".
    expect(repairedByCall).toBeGreaterThan(0);
    expect(repairedByCall).toBeLessThanOrEqual(didNotRun);
    expect(repairedByCall + LEDGER.previous.repair.keptBecauseTheRepairDidNotRun).toBe(didNotRun);
    expect(normalised).toBe(0);
  });

  it('keeps the gain in the one column the constraint allows', () => {
    const { paired, didNotRun } = LEDGER.previous.repair;
    expect(paired.bothRight + paired.beforeOnly + paired.afterOnly + paired.bothWrong).toBe(paired.scored);
    // An answer that ran is never replaced, so nothing can be right before and wrong after.
    expect(paired.beforeOnly).toBe(0);
    expect(LEDGER.previous.correct - paired.bothRight).toBe(paired.afterOnly);
    // The answers the pass could have changed are the ones that did not run: a gain larger than that
    // would be claiming answers it never touched.
    expect(paired.afterOnly).toBeLessThanOrEqual(didNotRun + LEDGER.previous.repair.normalised);
  });

  it('states the correction turn as two-sided, and names the only place its damage can come from', () => {
    const paired = LEDGER.paired;
    expect(paired.bothRight + paired.beforeOnly + paired.afterOnly + paired.bothWrong).toBe(paired.scored);
    // The difference from the repair's pair, and the reason this test exists: a turn may replace a
    // correct answer, so `beforeOnly` is a count of damage rather than a zero held by construction.
    expect(paired.beforeOnly).toBeGreaterThan(0);
    // The pair's own right-hand total, not the current row: `correctOverEmpty` and `correct` both
    // move when a round makes the board scorable, and the pair is a record of two dispatches that
    // both read 966 questions. Round 346 is that round; nothing about the pair changed.
    expect(paired.leftCorrect + paired.afterOnly - paired.beforeOnly).toBe(paired.rightCorrect);
    // And the damage is not diffuse: the ten answers lost are exactly the ten points of
    // `correctOverEmpty`, the questions whose gold returns no rows and whose empty answer therefore
    // counted as right until a turn replaced it with a statement that runs and returns a row.
    expect(paired.firstPass.correctOverEmpty - paired.rightCorrectOverEmpty).toBe(paired.beforeOnly);
    // Which is also why the turn is recorded as unproven rather than as a gain of twelve.
    expect(paired.mcnemarExactP).toBeGreaterThan(0.01);
  });

  it('keeps the damage of the prompt change inside one bucket, against the run that produced the table', () => {
    const paired = LEDGER.previous.paired;
    expect(paired.bothRight + paired.beforeOnly + paired.afterOnly + paired.bothWrong).toBe(paired.scored);
    expect(paired.leftCorrect + paired.afterOnly - paired.beforeOnly).toBe(LEDGER.previous.correct);
    // Damage is visible in exactly one bucket, and every other bucket was already wrong. The table is
    // the sentence change's, so it is read against the sentence change's pair — a bucket table and a
    // pairing taken from different dispatches would reconcile by coincidence or not at all.
    const rows = LEDGER.previous.rules.ablation;
    expect(rows.filter((row) => row.bucket !== 'equal').every((row) => row.broken === 0)).toBe(true);
    expect(rows.reduce((total, row) => total + row.broken, 0)).toBe(paired.beforeOnly);
    expect(rows.reduce((total, row) => total + row.fixed, 0)).toBe(paired.afterOnly);
    // The table covers all 1,034 questions while the pair covers only the 966 the store could read:
    // the two buckets that never reached a comparison are the difference, and it has to be exactly that.
    const read = rows.filter((row) => row.unsettled === 0).reduce((total, row) => total + row.held, 0);
    expect(read).toBe(paired.scored);
  });
});
