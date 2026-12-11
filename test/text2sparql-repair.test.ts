/**
 * The repair pass: one extra call, only for an answer that would not run.
 *
 * The population is real and was measured before this module existed — 135 answers with an aggregate
 * and no `GROUP BY`, 66 with a subquery inside a `FILTER`, both refused by the engine with a sentence
 * that names the position. So the tests here are about the three properties that make the pass
 * attributable rather than about the mechanism's existence: it touches nothing that ran, it cannot
 * make an answer worse, and its cost is only the calls it made.
 */
import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import { describeRepair, groupByPatch, repairMessages, repairPass } from '../eval/text2sparql/repair.js';
import type { GraphRunner } from '../eval/text2sparql/repair.js';
import type { ArmPrediction } from '../eval/text2sparql/arm.js';
import { openStore } from '../eval/text2vis/content-store.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredArm } from '../eval/text2sparql/arm.js';

const GOOD = 'select ?n where { ?s a :singer . ?s :singer\\#name ?n }';
// A failure the grouping normalisation cannot fix: 66 answers in the measured taxonomy put a subquery
// inside a `FILTER`, which is a grammar error the pass has to hand to the model.
const BROKEN = 'select ?x where { ?s a :singer . ?s :singer\\#name ?x . FILTER (?x = (SELECT MIN(?y) WHERE { ?a ?p ?y })) }';
// And the shape the normalisation does fix: an aggregate with no GROUP BY, 135 of 487.
const UNGROUPED = 'select ?c (count(?s) as ?n) where { ?s a :singer . ?s :singer\\#country ?c }';

function fakeProvider(replies: (request: LlmRequest) => string): LlmProvider & { readonly calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    id: 'fake',
    model: 'deepseek-chat',
    calls,
    complete: async (request: LlmRequest): Promise<LlmResponse> => {
      calls.push(request);
      return { text: replies(request), model: 'deepseek-chat', usage: { promptTokens: 1_000, completionTokens: 50 } };
    },
  };
}

/** A graph that answers from a table of statements, and records what it was asked. */
function fakeGraph(table: Record<string, string>): GraphRunner & { readonly asked: string[]; readonly closed: () => boolean } {
  const asked: string[] = [];
  let closed = false;
  return {
    asked,
    closed: () => closed,
    run: async (statement: string) => {
      asked.push(statement);
      const answer = table[statement];
      if (answer === 'stopped') return { ok: false, why: 'the statement ran longer than 30000ms', stopped: true };
      if (answer === 'fails') return { ok: false, why: 'error at 5:2: expected one of The SELECT contains a variable that is unbound' };
      if (answer === 'empty') return { ok: true, rows: [] };
      return { ok: true, rows: [{ a: 1 }] };
    },
    close: async () => {
      closed = true;
    },
  };
}

function row(index: number, kg: string, query: string): ArmPrediction {
  return { index, db_id: kg, natural_language_question: `question ${String(index)}`, predicted_sparql: query, refused: query === '' };
}

const PAIRS = [
  { kg: 'concert_singer', question: 'question 1', gold: GOOD, index: 1 },
  { kg: 'concert_singer', question: 'question 2', gold: GOOD, index: 2 },
  { kg: 'pets_1', question: 'question 3', gold: GOOD, index: 3 },
];
const DESCRIPTIONS = new Map([
  ['concert_singer', 'Classes: :singer (2)'],
  ['pets_1', 'Classes: :pets (2)'],
]);

describe('repairMessages', () => {
  it('adds the query that failed and the engine sentence, and keeps the original prompt', () => {
    const messages = repairMessages({ question: 'How many singers per country?' }, 'Classes: :singer (2)', BROKEN, 'error at 5:2: expected GROUP BY');
    expect(messages).toHaveLength(4);
    expect(messages[1]?.content).toContain('Classes: :singer (2)');
    expect(messages[2]).toEqual({ role: 'assistant', content: BROKEN });
    expect(messages[3]?.content).toContain('That query did not run: error at 5:2: expected GROUP BY');
  });

  it('repeats the two grammar rules the measured failures broke, in the instruction', () => {
    // The pass is a correction, not a second prompt: it names the two rules that account for 201 of
    // the 487 wrong answers and leaves everything else to the description the arm was already given.
    const messages = repairMessages({ question: 'q' }, 'd', BROKEN, 'why');
    expect(messages[3]?.content).toContain('every plain projected variable in GROUP BY');
    expect(messages[3]?.content).toContain('a subquery belongs in the WHERE clause');
  });

  it('cuts a parser trace at 300 characters, because the position is the value', () => {
    const messages = repairMessages({ question: 'q' }, 'd', BROKEN, `${'x'.repeat(400)}END`);
    expect(messages[3]?.content).not.toContain('END');
    expect(messages[3]?.content).toContain('x'.repeat(300));
  });
});

describe('groupByPatch', () => {
  it('adds the GROUP BY the specification requires, over the plain projected variables', () => {
    // The measured shape: `SELECT ?country (COUNT(?singer) AS ?count)` with no GROUP BY is refused by
    // every conforming engine, and the query is otherwise identical to the one that answers. Adding
    // the clause the spec mandates is a normalisation, not a guess about the answer.
    const broken = 'PREFIX : <http://valuenet/ontop/> SELECT ?country (COUNT(?singer) AS ?count) WHERE { ?singer a :singer . ?singer :singer\\#country ?country . }';
    expect(groupByPatch(broken)).toBe(
      'PREFIX : <http://valuenet/ontop/> SELECT ?country (COUNT(?singer) AS ?count) WHERE { ?singer a :singer . ?singer :singer\\#country ?country . } GROUP BY ?country',
    );
  });

  it('takes every plain variable and no aggregated one', () => {
    const broken = 'SELECT ?a ?b (COUNT(DISTINCT ?x) AS ?n) (SUM(?y) AS ?s) WHERE { ?a ?p ?b }';
    expect(groupByPatch(broken)).toContain('GROUP BY ?a ?b');
  });

  it('keeps DISTINCT, which is part of the projection rather than a variable', () => {
    const broken = 'SELECT DISTINCT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y }';
    expect(groupByPatch(broken)).toContain('GROUP BY ?a');
  });

  it('leaves a query alone when it has no aggregate: an unbound variable there is another mistake', () => {
    // The patch is only a repair for the one error it understands. Applying it to a query with no
    // aggregate would add a clause that changes nothing and hide the real failure behind a re-run.
    expect(groupByPatch('SELECT ?a WHERE { ?b ?p ?c }')).toBeUndefined();
  });

  it('leaves a query that already groups, and one it cannot read', () => {
    expect(groupByPatch('SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y } GROUP BY ?a')).toBeUndefined();
    expect(groupByPatch('ASK { ?a ?p ?y }')).toBeUndefined();
    expect(groupByPatch('SELECT (COUNT( *) AS ?n) WHERE { ?a ?p ?y }')).toBeUndefined();
  });

  it('refuses a projection with no separator, because the tokens are not then variables', () => {
    // `?a(COUNT(...))` is one token, not a variable followed by an aggregate: the grammar requires the
    // separation, so a query without it is not the error this patch fixes and it says so by returning
    // nothing rather than by grouping on a name it invented.
    expect(groupByPatch('SELECT ?a(COUNT( *) AS ?n)WHERE { ?a ?p ?y }')).toBeUndefined();
  });

  it('does not confuse a subquery inside the WHERE with the projection', () => {
    const broken = 'SELECT ?a (COUNT( *) AS ?n) WHERE { ?a ?p ?y . { SELECT ?z WHERE { ?z ?q ?w } } }';
    expect(groupByPatch(broken)).toContain('GROUP BY ?a');
  });
});

describe('repairPass', () => {
  it('leaves an answer that ran alone, and makes no call', async () => {
    const provider = fakeProvider(() => GOOD);
    const graph = fakeGraph({ [GOOD]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(provider.calls).toHaveLength(0);
    expect(report.executed).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.repaired).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toBe(GOOD);
  });

  it('asks once for an answer that did not run, and takes the one that does', async () => {
    const provider = fakeProvider(() => GOOD);
    const graph = fakeGraph({ [GOOD]: 'rows', [BROKEN]: 'fails' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages.at(-1)?.content).toContain('did not run');
    expect(report.failed).toBe(1);
    expect(report.repaired).toBe(1);
    expect(report.rows[0]?.predicted_sparql).toBe(GOOD);
    // The graph was asked the old query and the new one: a repair is only accepted by executing it.
    expect(graph.asked).toEqual([BROKEN, GOOD]);
  });

  it('applies the grouping normalisation before asking, and makes no call for it', async () => {
    // 135 of round 334's 487 wrong answers were one missing GROUP BY; patching them costs nothing and
    // recovers 46 outright. Spending a call on a clause the specification already dictates would be
    // paying a model to apply a grammar rule.
    const patched = `${UNGROUPED} GROUP BY ?c`;
    const provider = fakeProvider(() => GOOD);
    const graph = fakeGraph({ [UNGROUPED]: 'fails', [patched]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', UNGROUPED)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(provider.calls).toHaveLength(0);
    expect(report.patched).toBe(1);
    expect(report.repaired).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toBe(patched);
    expect(graph.asked).toEqual([UNGROUPED, patched]);
  });

  it('asks the model only for what the normalisation could not fix', async () => {
    const patched = `${UNGROUPED} GROUP BY ?c`;
    const provider = fakeProvider(() => GOOD);
    const graph = fakeGraph({ [UNGROUPED]: 'fails', [patched]: 'fails', [GOOD]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', UNGROUPED)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages[2]?.content).toBe(patched);
    expect(report.patched).toBe(0);
    expect(report.repaired).toBe(1);
  });

  it('keeps the first answer when the repair does not run either', async () => {
    // The invariant that makes the pass safe: it can only replace a query that failed with one that
    // runs. If the second one fails too, the answer stays as it was — so no answer can get worse.
    const second = 'select ?x where { ?x a :nothing }';
    const provider = fakeProvider(() => second);
    const graph = fakeGraph({ [BROKEN]: 'fails', [second]: 'fails' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(report.repaired).toBe(0);
    expect(report.replacedUnchanged).toBe(1);
    expect(report.rows[0]?.predicted_sparql).toBe(BROKEN);
  });

  it('keeps the first answer when the repair reply holds no query', async () => {
    const provider = fakeProvider(() => 'I am sorry, I cannot write that query.');
    const graph = fakeGraph({ [BROKEN]: 'fails' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(report.repaired).toBe(0);
    expect(report.replacedUnchanged).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toBe(BROKEN);
  });

  it('does not repair a statement the budget stopped, because slow is not broken', async () => {
    // 30 seconds of work is a fact about a query's cost, not about its grammar. Repairing it would
    // spend a call to rewrite something that may already be right.
    const provider = fakeProvider(() => GOOD);
    const graph = fakeGraph({ [BROKEN]: 'stopped' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(report.stopped).toBe(1);
    expect(report.failed).toBe(0);
    expect(provider.calls).toHaveLength(0);
  });

  it('does not execute a row that refused, and does not repair it', async () => {
    const provider = fakeProvider(() => GOOD);
    const graph = fakeGraph({});
    const report = await repairPass({
      rows: [row(1, 'concert_singer', '')],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(report.executed).toBe(0);
    expect(graph.asked).toEqual([]);
    expect(provider.calls).toHaveLength(0);
  });

  it('leaves a graph that will not load alone, and keeps reading the others', async () => {
    // `wta_1.ttl` is truncated, so `openKg` rejects. The pass must treat that as one unreadable file
    // rather than as its own failure: the first dispatch that had this crash turned 62 unreadable
    // questions into a red job and lost the reading for the other 972.
    const provider = fakeProvider(() => GOOD);
    const lines: string[] = [];
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD), row(3, 'pets_1', GOOD)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async (kg: string) => {
        if (kg === 'pets_1') throw new Error('Parser error at line 21668: Unexpected end of file');
        return fakeGraph({ [GOOD]: 'rows' });
      },
      provider,
      maxTokens: 400,
      concurrency: 1,
      log: (line) => lines.push(line),
    });
    expect(report.executed).toBe(1);
    expect(report.rows.map((item) => item.index)).toEqual([1, 3]);
    expect(provider.calls).toHaveLength(0);
    expect(lines.join('\n')).toContain('repair: [pets_1] the graph did not load (Parser error at line 21668');
  });

  it('reports a failure that is not an Error, and counts a run with no row list as empty', async () => {
    // Two defensive shapes at once: a driver that rejects with a string rather than an Error, and a
    // runner that reports success without a row list. Neither should throw, and both have to be
    // counted honestly — a run with no rows is an empty answer, not a broken one.
    const lines: string[] = [];
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD), row(3, 'pets_1', GOOD)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async (kg: string) => {
        if (kg === 'pets_1') throw 'the parser gave up';
        return { run: async () => ({ ok: true }), close: async () => undefined };
      },
      provider: fakeProvider(() => GOOD),
      maxTokens: 400,
      concurrency: 1,
      log: (line) => lines.push(line),
    });
    expect(report.executed).toBe(1);
    expect(lines.join('\n')).toContain('the graph did not load (the parser gave up)');
    expect(report.rows).toHaveLength(2);
  });

  it('opens one graph per graph and closes it, even when the provider throws', async () => {
    const opens: string[] = [];
    const graphs = new Map<string, ReturnType<typeof fakeGraph>>();
    const provider: LlmProvider = {
      id: 'boom',
      model: 'deepseek-chat',
      complete: async () => {
        throw new Error('the endpoint went away');
      },
    };
    await expect(
      repairPass({
        rows: [row(1, 'concert_singer', BROKEN), row(3, 'pets_1', BROKEN)],
        pairs: PAIRS,
        descriptions: DESCRIPTIONS,
        open: async (kg: string) => {
          opens.push(kg);
          const graph = fakeGraph({ [BROKEN]: 'fails' });
          graphs.set(kg, graph);
          return graph;
        },
        provider,
        maxTokens: 400,
        concurrency: 1,
      }),
    ).rejects.toThrow('the endpoint went away');
    expect(opens).toEqual(['concert_singer']);
    expect(graphs.get('concert_singer')?.closed()).toBe(true);
  });

  it('runs repairs at the concurrency it was given, and no more', async () => {
    const provider = fakeProvider(() => GOOD);
    let peak = 0;
    let live = 0;
    const original = provider.complete;
    provider.complete = async (request: LlmRequest): Promise<LlmResponse> => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const answer = await original(request);
      live -= 1;
      return answer;
    };
    const rows = [1, 2].map((index) => row(index, 'concert_singer', BROKEN));
    const report = await repairPass({
      rows,
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({ [BROKEN]: 'fails' }),
      provider,
      maxTokens: 400,
      concurrency: 2,
    });
    expect(peak).toBe(2);
    expect(report.repaired).toBe(2);
  });

  it('prices what it spent, from the tokens the provider reported', async () => {
    // 1,000 prompt (none cached) + 50 completion at deepseek-chat's ¥2 / ¥8 per million: 0.002 + 0.0004.
    const provider = fakeProvider(() => GOOD);
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({ [BROKEN]: 'fails' }),
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(report.calls).toBe(1);
    expect(report.promptTokens).toBe(1_000);
    expect(report.completionTokens).toBe(50);
    expect(report.yuan).toBeCloseTo(0.0024, 4);
  });

  it('reads the store on a second pass instead of paying twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-store-'));
    const provider = fakeProvider(() => GOOD);
    const settings = {
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({ [BROKEN]: 'fails' }),
      provider,
      maxTokens: 400,
      concurrency: 1,
    };
    const first = await repairPass({ ...settings, cache: openStore<StoredArm>(dir, 1, (parsed) => parsed as StoredArm) });
    expect(first.calls).toBe(1);
    expect(provider.calls).toHaveLength(1);
    const again = await repairPass({ ...settings, cache: openStore<StoredArm>(dir, 1, (parsed) => parsed as StoredArm) });
    expect(again.calls).toBe(0);
    expect(provider.calls).toHaveLength(1);
    expect(again.rows[0]?.predicted_sparql).toBe(GOOD);
  });

  it('treats an outcome with no row list as empty, and one with no sentence as an unexplained failure', async () => {
    // The runner's outcome has two optional fields, and a pass that assumed them would either throw on
    // an engine that returns nothing or send the model an empty correction.
    const graph: GraphRunner = {
      run: async (statement: string) => (statement === BROKEN ? { ok: false } : { ok: true }),
      close: async () => undefined,
    };
    const provider = fakeProvider(() => GOOD);
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(provider.calls[0]?.messages.at(-1)?.content).toContain('the query did not run');
    expect(report.repaired).toBe(1);
  });

  it('keeps a row whose graph has no description, and never opens that graph', async () => {
    // A description is what the first pass was given, and a graph without one was never asked. The
    // guard keeps such a row rather than executing it: running an answer against a graph whose
    // description is unknown would be judging it by a prompt it never saw.
    const opened: string[] = [];
    const provider = fakeProvider(() => GOOD);
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD)],
      pairs: PAIRS,
      descriptions: new Map(),
      open: async (kg: string) => {
        opened.push(kg);
        return fakeGraph({});
      },
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(opened).toEqual([]);
    expect(report.executed).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toBe(GOOD);
  });

  it('keeps a row whose graph is not described, and whose question is not in the corpus', async () => {
    const provider = fakeProvider(() => GOOD);
    const report = await repairPass({
      rows: [row(99, 'nowhere', BROKEN), row(1, 'concert_singer', GOOD)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({}),
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(report.rows.map((item) => item.index)).toEqual([99, 1]);
    expect(report.executed).toBe(1);
  });

  it('says what it did in three lines, and a fourth when the model has a price', async () => {
    const provider = fakeProvider(() => GOOD);
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({ [BROKEN]: 'fails' }),
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    const lines = describeRepair(report);
    expect(lines[0]).toBe('repair: 1 answers executed, 1 did not run, 0 stopped by the budget');
    expect(lines[1]).toBe(
      'repair: 0 made runnable by the grouping normalisation, 1 by a repair call, '
      + '0 kept because the repair did not run either',
    );
    expect(lines[2]).toContain('1 calls, 1000 prompt (0 cached) + 50 completion');
    expect(lines[3]).toBe('repair: bill ¥0.00');
  });

  it('prints no bill for a model it cannot price', async () => {
    const provider: LlmProvider = {
      id: 'unpriced',
      model: 'some-model-nobody-priced',
      complete: async () => ({ text: GOOD, model: 'some-model-nobody-priced', usage: { promptTokens: 1, completionTokens: 1 } }),
    };
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({ [BROKEN]: 'fails' }),
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(report.yuan).toBeUndefined();
    expect(describeRepair(report)).toHaveLength(3);
  });

  it('logs one line per graph while it works', async () => {
    const log = vi.fn();
    await repairPass({
      rows: [row(1, 'concert_singer', GOOD), row(3, 'pets_1', GOOD)],
      pairs: PAIRS,
      descriptions: DESCRIPTIONS,
      open: async () => fakeGraph({ [GOOD]: 'rows' }),
      provider: fakeProvider(() => GOOD),
      maxTokens: 400,
      concurrency: 1,
      log,
    });
    expect(log.mock.calls.map((call) => call[0])).toContain('repair: [concert_singer] 1 answers, 0 did not run');
    expect(log.mock.calls.map((call) => call[0])).toContain('repair: [pets_1] 1 answers, 0 did not run');
  });
});
