/**
 * The ledger and the product, joined: the clause the reading was bought with is in the pipeline.
 *
 * `eval/baseline/spider4sparql-arm.json` says the shipped reading is 556 of 1,034 for ¥1.33, and
 * that 136 of the answers it scored were made runnable by adding the grouping clause SPARQL 1.1
 * requires. A reading like that is only a fact about the product if the product applies the same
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
 * The arithmetic half is the other direction of the same join: the ledger's buckets have to describe
 * one population, and the gain has to be the column the constraint allows. If a later round replaces
 * the repair with something that can also replace a working answer, `beforeOnly` stops being zero and
 * this file says so before the board does.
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
    expect(LEDGER.repair.normalised).toBe(0);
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
    const { normalised, didNotRun, repairedByCall } = LEDGER.repair;
    // What the pass itself did is bounded by what was left for it, and the bound is the whole claim:
    // 47 answers cost 100 calls, and the 53 it could not fix were kept as they were rather than
    // dropped. `normalised` is zero here rather than absent, because a reader has to be able to tell
    // "the clause ran and moved nothing" from "the clause was not part of this reading".
    expect(repairedByCall).toBeGreaterThan(0);
    expect(repairedByCall).toBeLessThanOrEqual(didNotRun);
    expect(repairedByCall + LEDGER.repair.keptBecauseTheRepairDidNotRun).toBe(didNotRun);
    expect(normalised).toBe(0);
  });

  it('keeps the gain in the one column the constraint allows', () => {
    const { paired, didNotRun } = LEDGER.repair;
    expect(paired.bothRight + paired.beforeOnly + paired.afterOnly + paired.bothWrong).toBe(paired.scored);
    // An answer that ran is never replaced, so nothing can be right before and wrong after.
    expect(paired.beforeOnly).toBe(0);
    expect(LEDGER.correct - paired.bothRight).toBe(paired.afterOnly);
    // The answers the pass could have changed are the ones that did not run: a gain larger than that
    // would be claiming answers it never touched.
    expect(paired.afterOnly).toBeLessThanOrEqual(didNotRun + LEDGER.repair.normalised);
  });
});
