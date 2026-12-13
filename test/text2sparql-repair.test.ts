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
import { emptyRetryMessages } from '@agentix-e/nl2charts-ai';
import { ONTOLOGY_BASE } from '../eval/text2sparql/ontology.js';
import type { OntologySchema } from '@agentix-e/nl2charts-spec';
import { describeRepair, repairPass } from '../eval/text2sparql/repair.js';
import { failedTurnMessages, regroupByAggregate, repairVocabulary, vocabularyOfSchema } from '@agentix-e/nl2charts-ai/graph';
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
      // An engine that accepts a statement and reports no row list at all: the pass reads the row
      // count to decide whether the answer is empty, so an absent list must read as zero rather
      // than throw. This is the branch the patched answers never took in the other cases.
      if (answer === 'absent') return { ok: true };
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
/** The schema the first pass was given, which the repair turn has to repeat rather than restate. */
const schemaOfName = (name: string): OntologySchema => ({
  name,
  classes: [`${ONTOLOGY_BASE}${name.split('_')[0]!}`],
  predicates: [{ name: `${ONTOLOGY_BASE}${name.split('_')[0]!}#name`, numeric: false }],
});
const SCHEMAS = new Map([['concert_singer', schemaOfName('concert_singer')], ['pets_1', schemaOfName('pets_1')]]);

/** The reply the product asks for, so a canned answer is a plan rather than prose. */
const replyWith = (query: string): string => JSON.stringify({ query, kind: 'TABLE' });

describe('failedTurnMessages', () => {
  it('adds the query that failed and the engine sentence after it', () => {
    const messages = failedTurnMessages('error at 5:2: expected GROUP BY', BROKEN, 'sparql');
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'assistant', content: BROKEN });
    expect(messages[1]?.content).toContain('That query did not run: error at 5:2: expected GROUP BY');
  });

  it('repeats the two grammar rules the measured failures broke, in the instruction', () => {
    // The turn is a correction, not a second prompt: it names the two rules that account for 201 of
    // the 487 wrong answers and leaves everything else to the schema the first turn carried.
    const messages = failedTurnMessages('why', BROKEN, 'sparql');
    expect(messages[1]?.content).toContain('every plain projected variable in GROUP BY');
    expect(messages[1]?.content).toContain('a subquery belongs in the WHERE clause');
  });

  it('cuts a parser trace at 300 characters, because the position is the value', () => {
    const messages = failedTurnMessages(`${'x'.repeat(400)}END`, BROKEN, 'sparql');
    expect(messages[1]?.content).not.toContain('END');
    expect(messages[1]?.content).toContain('x'.repeat(300));
  });

  it('does not carry SPARQL grammar into a dialect that has no such clause', () => {
    // A sentence about GROUP BY in a Cypher prompt is a false statement about the dialect, and the
    // prompt's own rule is that every sentence in it is true or absent.
    const messages = failedTurnMessages('why', 'MATCH (n) RETURN n', 'cypher');
    expect(messages[1]?.content).not.toContain('GROUP BY');
    expect(messages[1]?.content).toContain('Answer with the same JSON object as before');
  });
});

describe('repairPass', () => {
  it('leaves an answer that ran alone, and makes no call', async () => {
    const provider = fakeProvider(() => replyWith(GOOD));
    const graph = fakeGraph({ [GOOD]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const graph = fakeGraph({ [GOOD]: 'rows', [BROKEN]: 'fails' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const graph = fakeGraph({ [UNGROUPED]: 'fails', [patched]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', UNGROUPED)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const graph = fakeGraph({ [UNGROUPED]: 'fails', [patched]: 'fails', [GOOD]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', UNGROUPED)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages[1]?.content).toBe(patched);
    expect(report.patched).toBe(0);
    expect(report.repaired).toBe(1);
  });

  it('treats a patched answer the engine accepted with no row list as empty, not as a crash', async () => {
    const provider = fakeProvider(() => replyWith(GOOD));
    const patched = ' select ?c (count(?s) as ?n) where { ?s a :singer . ?s :singer\\#country ?c } GROUP BY ?c';
    const graph = fakeGraph({ [UNGROUPED]: 'fails', [patched.trim()]: 'absent' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', UNGROUPED)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(provider.calls).toHaveLength(0);
    expect(report.patched).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toContain('GROUP BY ?c');
  });

  it('keeps the first answer when the repair does not run either', async () => {
    // The invariant that makes the pass safe: it can only replace a query that failed with one that
    // runs. If the second one fails too, the answer stays as it was — so no answer can get worse.
    const second = 'select ?x where { ?x a :nothing }';
    const provider = fakeProvider(() => replyWith(second));
    const graph = fakeGraph({ [BROKEN]: 'fails', [second]: 'fails' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const graph = fakeGraph({ [BROKEN]: 'stopped' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const graph = fakeGraph({});
    const report = await repairPass({
      rows: [row(1, 'concert_singer', '')],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const lines: string[] = [];
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD), row(3, 'pets_1', GOOD)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
      schemas: SCHEMAS,
      open: async (kg: string) => {
        if (kg === 'pets_1') throw 'the parser gave up';
        return { run: async () => ({ ok: true }), close: async () => undefined };
      },
      provider: fakeProvider(() => replyWith(GOOD)),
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
        schemas: SCHEMAS,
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
    ).rejects.toThrow('could not reach its provider');
    expect(opens).toEqual(['concert_singer']);
    expect(graphs.get('concert_singer')?.closed()).toBe(true);
  });

  it('runs repairs at the concurrency it was given, and no more', async () => {
    const provider = fakeProvider(() => replyWith(GOOD));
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
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const settings = {
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const report = await repairPass({
      rows: [row(1, 'concert_singer', GOOD)],
      pairs: PAIRS,
      schemas: new Map(),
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
    const provider = fakeProvider(() => replyWith(GOOD));
    const report = await repairPass({
      rows: [row(99, 'nowhere', BROKEN), row(1, 'concert_singer', GOOD)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => fakeGraph({}),
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(report.rows.map((item) => item.index)).toEqual([99, 1]);
    expect(report.executed).toBe(1);
  });

  it('says what it did in three lines, and a fourth when the model has a price', async () => {
    const provider = fakeProvider(() => replyWith(GOOD));
    const report = await repairPass({
      rows: [row(1, 'concert_singer', BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => fakeGraph({ [BROKEN]: 'fails' }),
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    const lines = describeRepair(report);
    expect(lines[0]).toBe('repair: 1 answers executed, 1 did not run, 0 stopped by the budget');
    expect(lines[1]).toBe(
      'repair: 0 made runnable by the grouping normalisation, 0 names rewritten by the schema\'s '
      + 'spelling (0 answered), 1 by a repair call, 0 kept because the repair did not run either',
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
      schemas: SCHEMAS,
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
      schemas: SCHEMAS,
      open: async () => fakeGraph({ [GOOD]: 'rows' }),
      provider: fakeProvider(() => replyWith(GOOD)),
      maxTokens: 400,
      concurrency: 1,
      log,
    });
    expect(log.mock.calls.map((call) => call[0])).toContain('repair: [concert_singer] 1 answers, 0 did not run');
    expect(log.mock.calls.map((call) => call[0])).toContain('repair: [pets_1] 1 answers, 0 did not run');
  });
});

/**
 * The empty turn: the one the product takes and the arm did not.
 *
 * `createGraphAsk` retries an answer that ran and returned nothing (`options.emptyRetry ?? 'diagnosed'`),
 * and the message it sends is the product's own `emptyTurnMessages`. Round 339's board was produced by
 * an arm that calls the generator directly, so it never took that turn — a reading of a caller that
 * stops halfway. These tests pin the three properties that make the turn attributable: it fires only on
 * the empty population, it replaces an answer only with one that returns a row, and it sends the
 * product's message rather than a second copy of it.
 */
describe('the empty turn', () => {
  const EMPTY = 'select ?n where { ?s a :singer . ?s :singer\\#name ?n . FILTER (?n = "Nobody") }';
  const RECOVERED = 'select ?n where { ?s a :singer . ?s :singer\\#name ?n . FILTER (?n = "Nobody Else") }';

  it('is off by default: an empty answer costs nothing, as the round-339 board measured', async () => {
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [EMPTY]: 'empty', [RECOVERED]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
    });
    expect(provider.calls).toHaveLength(0);
    expect(report.emptyAsked).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toBe(EMPTY);
  });

  it('asks once, and keeps the answer only when the reply runs and returns a row', async () => {
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [EMPTY]: 'empty', [RECOVERED]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    expect(provider.calls).toHaveLength(1);
    expect(report.emptyAsked).toBe(1);
    expect(report.emptyRecovered).toBe(1);
    expect(report.emptyKept).toBe(0);
    expect(report.rows[0]?.predicted_sparql).toBe(RECOVERED);
    // The old statement and the new one were both executed: an accepted answer is accepted by the
    // engine, never by the pass.
    expect(graph.asked).toEqual([EMPTY, RECOVERED]);
  });

  it('keeps the original when the second statement returns nothing too', async () => {
    // The invariant shared with the failure turn: the pass may fail to help and may not make an
    // answer worse. A second empty statement is not an improvement on the first.
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [EMPTY]: 'empty', [RECOVERED]: 'empty' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    expect(report.emptyRecovered).toBe(0);
    expect(report.emptyKept).toBe(1);
    expect(report.rows[0]?.predicted_sparql).toBe(EMPTY);
  });

  it('keeps the original when the second statement does not run', async () => {
    const provider = fakeProvider(() => replyWith(BROKEN));
    const graph = fakeGraph({ [EMPTY]: 'empty', [BROKEN]: 'fails' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    expect(report.emptyRecovered).toBe(0);
    expect(report.emptyKept).toBe(1);
    expect(report.rows[0]?.predicted_sparql).toBe(EMPTY);
  });

  it('does not ask about a blank statement: there is no query to diagnose', async () => {
    // A reply that carried no query is the `no-query` bucket. Telling the model "your query returned
    // nothing" about a statement that does not exist is a false diagnosis, and it would spend a call.
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [RECOVERED]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', '   ')],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    expect(provider.calls).toHaveLength(0);
    expect(report.emptyAsked).toBe(0);
  });

  it("sends the product's own empty turn, not a second copy of it", async () => {
    // Byte equality with `emptyRetryMessages` is the whole claim of the measurement: an arm that wrote
    // its own sentence would be measuring that sentence.
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [EMPTY]: 'empty', [RECOVERED]: 'rows' });
    await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    const sent = provider.calls[0]?.messages ?? [];
    expect(sent).toHaveLength(3);
    expect(sent[0]?.role).toBe('user');
    expect(sent.slice(1)).toEqual(emptyRetryMessages('diagnosed', EMPTY, EMPTY));
  });

  it('treats a reply that carries no query as a kept answer, not as a failure', async () => {
    // A refusal in prose is the product's `NL2C_E_INVALID_INPUT`, and the pass reads it as "this turn
    // produced nothing usable" rather than as a reason to fail the dispatch.
    const provider = fakeProvider(() => 'I cannot write that query.');
    const graph = fakeGraph({ [EMPTY]: 'empty' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    expect(report.emptyAsked).toBe(1);
    expect(report.emptyKept).toBe(1);
    expect(report.rows[0]?.predicted_sparql).toBe(EMPTY);
  });

  it('reads an accepted statement with no row list as empty, and says so without a logger', async () => {
    // The engine may accept a statement and report no row list at all; the turn keeps the original
    // answer rather than calling that a recovery. No logger is passed, which is how a library caller
    // runs the pass: the line is optional and its absence must not be a crash.
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [EMPTY]: 'empty', [RECOVERED]: 'absent' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
    });
    expect(report.emptyRecovered).toBe(0);
    expect(report.emptyKept).toBe(1);
    expect(report.rows[0]?.predicted_sparql).toBe(EMPTY);
  });

  it('lets a provider failure out: not reaching the model is not an answer', async () => {
    const provider: LlmProvider = {
      id: 'broken',
      model: 'deepseek-chat',
      complete: async () => {
        throw new Error('connection reset by peer');
      },
    };
    await expect(
      repairPass({
        rows: [row(1, 'concert_singer', EMPTY)],
        pairs: PAIRS,
        schemas: SCHEMAS,
        open: async () => fakeGraph({ [EMPTY]: 'empty' }),
        provider,
        maxTokens: 400,
        concurrency: 1,
        emptyTurn: true,
      }),
    ).rejects.toThrow(/could not reach its provider/);
  });

  it('prints the empty turn only when it was taken', async () => {
    const provider = fakeProvider(() => replyWith(RECOVERED));
    const graph = fakeGraph({ [EMPTY]: 'empty', [RECOVERED]: 'rows' });
    const log = vi.fn();
    const report = await repairPass({
      rows: [row(1, 'concert_singer', EMPTY)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider,
      maxTokens: 400,
      concurrency: 1,
      emptyTurn: true,
      log,
    });
    // One line per graph while it works, so a dispatch that takes minutes says what it is doing.
    expect(log.mock.calls.map((call) => call[0])).toContain(
      'empty turn: [concert_singer] 1 answered nothing, 1 recovered so far',
    );
    const lines = describeRepair(report);
    expect(lines.some((line) => line.startsWith('empty turn: 1 calls, 1 replaced'))).toBe(true);
    // And not a line about the failure population, which this run never touched.
    expect(lines[1]).toBe(
      'repair: 0 made runnable by the grouping normalisation, 0 names rewritten by the schema\'s '
      + 'spelling (0 answered), 0 by a repair call, 0 kept because the repair did not run either',
    );
  });

  it('applies the vocabulary repair to the text the grouping normalisation produced', async () => {
    // The two free rules in sequence, which is the one path where the second reads the first's output:
    // the statement is refused for a missing GROUP BY, the grouping patch makes it runnable, it then
    // returns nothing, and the vocabulary repair is applied to *that* text because that is the
    // statement the engine last read. A pass that repaired the original instead would be editing
    // text the engine never saw.
    const VOCAB_BROKEN =
      `select ?c (count(?s) as ?n) where { ?s a :concert . ?s <${ONTOLOGY_BASE}name> ?c }`;
    const grouped = regroupByAggregate(VOCAB_BROKEN)?.query;
    expect(grouped).toBeDefined();
    const repaired = repairVocabulary(grouped!, vocabularyOfSchema(SCHEMAS.get('concert_singer')!));
    expect(repaired).toBeDefined();
    const graph = fakeGraph({ [VOCAB_BROKEN]: 'fails', [grouped!]: 'empty', [repaired!.query]: 'rows' });
    const report = await repairPass({
      rows: [row(1, 'concert_singer', VOCAB_BROKEN)],
      pairs: PAIRS,
      schemas: SCHEMAS,
      open: async () => graph,
      provider: fakeProvider(() => replyWith(GOOD)),
      maxTokens: 400,
      concurrency: 1,
    });
    // The engine was asked three times, in that order, and the model was asked nothing.
    expect(graph.asked).toEqual([VOCAB_BROKEN, grouped, repaired!.query]);
    expect(report.patched).toBe(1);
    expect(report.vocabularyProposed).toBe(1);
    expect(report.vocabularyPatched).toBe(1);
    expect(report.calls).toBe(0);
    expect(report.rows[0]!.predicted_sparql).toBe(repaired!.query);
  });

  it('keeps the first answer when the repaired statement comes back empty or refuses', async () => {
    // The zero-regression half of the rule, in every shape a repair can fail in: it runs and returns
    // nothing, the engine refuses it, or the engine answers with no row list at all — the third is a
    // real envelope from a store that accepted the statement and reported no solution list, and the
    // row count has to read as zero rather than throw. The first answer stands in all three, which is
    // what lets the mechanism's effect be attributed to the cases where it helped.
    const WRITTEN = `select ?n where { ?s a <${ONTOLOGY_BASE}concert#concert> . ?s <${ONTOLOGY_BASE}concert#name> ?n }`;
    const repaired = repairVocabulary(WRITTEN, vocabularyOfSchema(SCHEMAS.get('concert_singer')!))!.query;
    for (const behaviour of ['empty', 'fails', 'absent'] as const) {
      const graph = fakeGraph({ [WRITTEN]: 'empty', [repaired]: behaviour });
      const report = await repairPass({
        rows: [row(1, 'concert_singer', WRITTEN)],
        pairs: PAIRS,
        schemas: SCHEMAS,
        open: async () => graph,
        provider: fakeProvider(() => replyWith(GOOD)),
        maxTokens: 400,
        concurrency: 1,
      });
      expect(graph.asked).toEqual([WRITTEN, repaired]);
      expect(report.vocabularyProposed).toBe(1);
      expect(report.vocabularyPatched).toBe(0);
      expect(report.rows[0]!.predicted_sparql).toBe(WRITTEN);
    }
  });
});
