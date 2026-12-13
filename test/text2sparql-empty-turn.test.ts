/**
 * The empty-result turn: spent on a named population, and measurable before and after.
 *
 * The properties this file holds are the ones that make the round's number attributable rather than
 * plausible:
 *
 * 1. **The message is the product's.** `askerOf` hands the generator a follow-up, and the generator
 *    builds `emptyTurnMessages` — so a test asserts the sentence and the previous statement are in
 *    the request, not that the pass "sends something".
 * 2. **The population is the plan's.** A row that is not in the plan is not asked, and a plan with a
 *    duplicate index is refused before the money is spent.
 * 3. **Before and after are both measured.** "Recovered" is a difference; a pass that only measured
 *    the reply could not tell a turn that fixed a wrong answer from one that broke a right one.
 * 4. **Adoption and correctness are different numbers.** The product adopts a reply that runs and
 *    returns a row; the board counts it right only when it equals the gold.
 *
 * The graphs here are real (an Oxigraph store over two triples), so every verdict below is the
 * engine's answer to a statement rather than a table the test wrote.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import { createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { schemaOf } from '../eval/text2sparql/ontology.js';
import { readOntology } from '../eval/text2sparql/ontology.js';
import { openKg } from '../eval/text2sparql/kg.js';
import { normaliseGold } from '../eval/text2sparql/corpus.js';
import {
  askerOf,
  attachPairs,
  describeEmptyTurn,
  main,
  onFailure,
  parseEmptyTurnArgs,
  openerWithColumns,
  planOf,
  providerFor,
  runEmptyTurn,
  spendEmptyTurn,
  type EmptyTurnTarget,
} from '../eval/text2sparql/emptyTurn.js';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
`;

/** The gold: every singer's name. Two rows. */
const GOLD = 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . }';
/** An answer that ran and matched nothing: the population the turn is for. */
const EMPTY = 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . FILTER(?t1_name = "Zoe") }';
/** The reply that fixes it. It is the gold, so the equality is the board's own comparison. */
const FIXED = GOLD;
/** A reply the engine refuses. */
const BROKEN = 'select ?x where { this is not sparql }';

const SCHEMA = schemaOf(readOntology(TTL), 'concert_singer');

/** A real store over the two triples above, opened once per test that needs one. */
async function store(): Promise<Awaited<ReturnType<typeof openKg>>> {
  const dir = mkdtempSync(join(tmpdir(), 'empty-turn-kg-'));
  const path = join(dir, 'concert_singer.ttl');
  writeFileSync(path, TTL);
  return openKg({ name: 'concert_singer', path, format: 'ttl' });
}

function target(index: number, previous: string, kg = 'concert_singer'): EmptyTurnTarget {
  return { index, kg, question: `question ${String(index)}`, gold: GOLD, previous };
}

/** An `ask` that answers from a table, in the order the plan lists the questions. */
function answers(replies: readonly (string | undefined)[]): (t: EmptyTurnTarget) => Promise<string | undefined> {
  const queue = [...replies];
  return async () => queue.shift();
}

describe('planOf', () => {
  it('reads the census plan: one target per index, with the statement it returned nothing with', () => {
    const targets = planOf({ population: 2, targets: [
      { index: 7, kg: 'pets_1', previous: EMPTY, class: 'nameAbsent' },
      { index: 25, kg: 'concert_singer', previous: 'select ?x where {}' },
    ] });
    expect(targets.map((entry) => entry.index)).toEqual([7, 25]);
    expect(targets[0]?.previous).toBe(EMPTY);
    expect(targets[0]?.class).toBe('nameAbsent');
    // A plan that does not state a class is still a plan: the row is counted under `unclassified`
    // rather than dropped, so a hand-written plan cannot silently shrink the population.
    expect(targets[1]?.class).toBeUndefined();
    // The question and gold come from the corpus, not the plan: a plan that carried them could
    // disagree with the corpus the board scores against.
    expect(targets[0]?.question).toBe('');
    expect(targets[0]?.gold).toBe('');
  });

  it('refuses a plan that is not an object with targets', () => {
    expect(() => planOf([])).toThrow(/not an object with a `targets` array/u);
    expect(() => planOf({ rows: [] })).toThrow(/not an object with a `targets` array/u);
    expect(() => planOf(null)).toThrow(/not an object with a `targets` array/u);
  });

  it('refuses a target that is not an object, or whose index is not one-based', () => {
    expect(() => planOf({ targets: ['x'] })).toThrow(/is not an object/u);
    expect(() => planOf({ targets: [{ index: 0, kg: 'a', previous: '' }] })).toThrow(/no one-based index/u);
    expect(() => planOf({ targets: [{ index: 1.5, kg: 'a', previous: '' }] })).toThrow(/no one-based index/u);
  });

  it('refuses a target with no graph or no previous statement', () => {
    expect(() => planOf({ targets: [{ index: 1, kg: '', previous: '' }] })).toThrow(/has no graph/u);
    expect(() => planOf({ targets: [{ index: 1, kg: 'a' }] })).toThrow(/has no previous statement/u);
  });

  it('refuses a duplicated index, which would make a 49-row plan look like 50', () => {
    expect(() => planOf({ targets: [
      { index: 3, kg: 'a', previous: '' },
      { index: 3, kg: 'a', previous: '' },
    ] })).toThrow(/appears twice/u);
  });
});

describe('attachPairs', () => {
  it('fills the question and the gold from the corpus, and takes the corpus spelling of the graph', () => {
    const dir = mkdtempSync(join(tmpdir(), 'empty-turn-corpus-'));
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Which singers?', query: GOLD },
    ]));
    const [attached] = attachPairs([target(1, EMPTY, 'concert_singer')], corpus);
    expect(attached?.question).toBe('Which singers?');
    // The corpus reader states the benchmark's prefix on every gold, exactly as the scorer receives
    // it; the turn is asked against the same text the board would execute.
    expect(attached?.gold).toBe(normaliseGold(GOLD));
  });

  it('refuses a plan index the corpus does not hold, rather than asking a question it cannot score', () => {
    const dir = mkdtempSync(join(tmpdir(), 'empty-turn-corpus-'));
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Which singers?', query: GOLD },
    ]));
    expect(() => attachPairs([target(2, EMPTY)], corpus)).toThrow(/is not in the corpus/u);
  });
});

describe('parseEmptyTurnArgs', () => {
  const base = ['--kg-dir', '/kg', '--plan', '/plan.json', '--out', '/out.json'];

  it('reads the required paths and defaults the rest', () => {
    const args = parseEmptyTurnArgs(base);
    expect(args.kgDir).toBe('/kg');
    expect(args.plan).toBe('/plan.json');
    expect(args.out).toBe('/out.json');
    expect(args.concurrency).toBe(4);
    expect(args.maxTokens).toBe(512);
    expect(args.statementMs).toBeUndefined();
  });

  it('reads the optional budget and cache', () => {
    const args = parseEmptyTurnArgs([...base, '--statement-budget', '30', '--cache', '/cache', '--concurrency', '2']);
    expect(args.statementMs).toBe(30_000);
    expect(args.cacheDir).toBe('/cache');
    expect(args.concurrency).toBe(2);
  });

  it('names the flag it needs rather than running with a default', () => {
    expect(() => parseEmptyTurnArgs(['--plan', '/p', '--out', '/o'])).toThrow(/--kg-dir is required/u);
    expect(() => parseEmptyTurnArgs(['--kg-dir', '/k', '--out', '/o'])).toThrow(/--plan is required/u);
    expect(() => parseEmptyTurnArgs(['--kg-dir', '/k', '--plan', '/p'])).toThrow(/--out is required/u);
  });

  it('refuses a flag it does not read, a missing value, and a bare positional', () => {
    expect(() => parseEmptyTurnArgs([...base, '--probe-names'])).toThrow(/unknown flag --probe-names/u);
    expect(() => parseEmptyTurnArgs([...base, '--concurrency'])).toThrow(/--concurrency needs a value/u);
    expect(() => parseEmptyTurnArgs([...base, 'stray'])).toThrow(/unexpected argument stray/u);
  });

  it('refuses a concurrency or token cap that is not a positive number', () => {
    expect(() => parseEmptyTurnArgs([...base, '--concurrency', '0'])).toThrow(/--concurrency must be a positive whole number/u);
    expect(() => parseEmptyTurnArgs([...base, '--concurrency', 'many'])).toThrow(/--concurrency must be a positive whole number/u);
    expect(() => parseEmptyTurnArgs([...base, '--concurrency', '-2'])).toThrow(/--concurrency must be a positive whole number/u);
    // `1.5` used to be rounded to 2 without saying so: a dispatch was answered with a number it
    // had not written, which is the same class of defect as a flag read under a misspelled name.
    expect(() => parseEmptyTurnArgs([...base, '--concurrency', '1.5'])).toThrow(/--concurrency must be a positive whole number/u);
    expect(() => parseEmptyTurnArgs([...base, '--max-tokens', '0'])).toThrow(/--max-tokens must be a positive whole number/u);
    expect(() => parseEmptyTurnArgs([...base, '--max-tokens', 'huge'])).toThrow(/--max-tokens must be a positive whole number/u);
    expect(() => parseEmptyTurnArgs([...base, '--max-tokens', '-4'])).toThrow(/--max-tokens must be a positive whole number/u);
  });

  it('refuses a statement budget that is not a number of seconds', () => {
    expect(() => parseEmptyTurnArgs([...base, '--statement-budget', 'soon'])).toThrow(/must be a number of seconds/u);
    expect(() => parseEmptyTurnArgs([...base, '--statement-budget', '-1'])).toThrow(/must be a number of seconds/u);
  });
});

describe('askerOf', () => {
  it('sends the product\u2019s own empty-result turn, continued from the statement that returned nothing', async () => {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: 'fake',
      model: 'deepseek-chat',
      complete: async (request: LlmRequest): Promise<LlmResponse> => {
        requests.push(request);
        return { text: JSON.stringify({ query: FIXED, kind: 'TABLE' }), model: 'deepseek-chat', usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const ask = askerOf(createGraphLlmGenerator({ provider, maxTokens: 64 }));
    const reply = await ask(target(1, EMPTY), SCHEMA);
    expect(reply).toBe(FIXED);
    const messages = requests[0]?.messages ?? [];
    // The conversation the product sends: the question, then the model's own statement, then the
    // diagnosis. A pass that wrote its own sentence would still produce a query; this asserts which.
    expect(messages).toHaveLength(3);
    expect(messages[0]?.role).toBe('user');
    expect(messages[1]).toEqual({ role: 'assistant', content: EMPTY });
    expect(messages[2]?.content).toContain('That statement ran without error and returned no rows');
    expect(messages[2]?.content).toContain('Write the statement again so that it answers the question');
  });
});

describe('openerWithColumns', () => {
  it('opens a graph the archive holds, with the column names the board compares on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'empty-turn-open-'));
    writeFileSync(join(dir, 'concert_singer.ttl'), TTL);
    const engine = await openerWithColumns(dir, 30_000)('concert_singer');
    const result = await engine.run(normaliseGold(GOLD));
    expect(result.columns).toContain('t1_name');
    expect(result.rows).toHaveLength(2);
    await engine.close();
  });

  it('refuses a graph the archive does not hold, naming it rather than the empty path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'empty-turn-open-'));
    // A directory with one graph in it: the archive read, and the question about another one.
    writeFileSync(join(dir, 'concert_singer.ttl'), TTL);
    await expect(openerWithColumns(dir)('pets_1')).rejects.toThrow(/no graph on disk for pets_1/u);
  });
});

describe('providerFor', () => {
  it('refuses before a dispatch spends anything when there is no key', () => {
    expect(() => providerFor({})).toThrow(/no API key/u);
  });

  it('builds the endpoint from the environment, with the model the dispatch named', () => {
    const provider = providerFor({ DEEPSEEK_API_KEY: 'k', SPARQL_LLM_MODEL: 'deepseek-reasoner' });
    expect(provider.model).toBe('deepseek-reasoner');
  });
});

describe('spendEmptyTurn', () => {
  it('recovers a wrong answer: the reply is adopted, equals the gold, and the before side is measured', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [{ ...target(1, EMPTY), class: 'structure' }],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([FIXED]),
      concurrency: 1,
    });
    expect(report.population).toBe(1);
    expect(report.asked).toBe(1);
    expect(report.replied).toBe(1);
    expect(report.adopted).toBe(1);
    expect(report.beforeCorrect).toBe(0);
    expect(report.recovered).toBe(1);
    expect(report.lost).toBe(0);
    expect(report.rows[0]?.afterCorrect).toBe(true);
    expect(report.byClass).toEqual([{ verdict: 'structure', asked: 1, recovered: 1 }]);
  });

  it('keeps the answer when the reply ran and matched nothing: adoption is "returned a row", not "ran"', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([EMPTY]),
      concurrency: 1,
    });
    expect(report.adopted).toBe(0);
    expect(report.recovered).toBe(0);
    expect(report.rows[0]?.reply).toBe(EMPTY);
    expect(report.rows[0]?.afterCorrect).toBe(false);
  });

  it('records the engine\u2019s sentence when the reply did not run', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([BROKEN]),
      concurrency: 1,
    });
    expect(report.asked).toBe(1);
    expect(report.adopted).toBe(0);
    expect(report.rows[0]?.why).toBeTruthy();
    expect(report.rows[0]?.afterCorrect).toBe(false);
  });

  it('counts a refusal as asked but not replied, and leaves the answer alone', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [{ ...target(1, EMPTY), class: 'nameAbsent' }],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([undefined]),
      concurrency: 1,
    });
    expect(report.asked).toBe(1);
    expect(report.replied).toBe(0);
    expect(report.rows[0]?.status).toBe('noReply');
    expect(report.rows[0]?.afterCorrect).toBe(false);
  });

  it('counts a reply that is only whitespace as a refusal, not as a statement', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers(['   ']),
      concurrency: 1,
    });
    expect(report.replied).toBe(0);
    expect(report.rows[0]?.status).toBe('noReply');
  });

  it('treats a reply the product refused to build as a refusal, not as a failed pass', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: async () => { throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'the reply held no plan'); },
      concurrency: 1,
    });
    expect(report.rows[0]?.status).toBe('noReply');
    expect(report.asked).toBe(1);
    expect(report.replied).toBe(0);
  });

  it('names a graph that failed with a non-Error as a graph that did not load', async () => {
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY, 'broken')],
      schemas: new Map([['broken', SCHEMA]]),
      open: async () => { const thrown: unknown = 'parser stopped'; throw thrown; },
      ask: answers([FIXED]),
      concurrency: 1,
    });
    expect(report.graphsUnreadable).toEqual(['broken']);
    expect(report.asked).toBe(0);
  });

  it('does not count an already-correct answer as recovered, and says so when a reply breaks it', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(1, GOLD)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([EMPTY]),
      concurrency: 1,
    });
    expect(report.beforeCorrect).toBe(1);
    expect(report.recovered).toBe(0);
    expect(report.lost).toBe(1);
  });

  it('does not ask a question whose gold does not run, and keeps it in the population', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [{ ...target(1, EMPTY), gold: 'select ?x where { nonsense }', class: 'structure' }],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([FIXED]),
      concurrency: 1,
    });
    expect(report.population).toBe(1);
    expect(report.asked).toBe(0);
    expect(report.goldWouldNotRun).toBe(1);
    expect(report.rows[0]?.status).toBe('goldWouldNotRun');
  });

  it('leaves a graph that will not load out of the pass, and still asks the other one', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY, 'broken'), target(2, EMPTY, 'concert_singer')],
      schemas: new Map([['broken', SCHEMA], ['concert_singer', SCHEMA]]),
      open: async (kg) => {
        if (kg === 'broken') throw new Error('unexpected token at line 3');
        return engine;
      },
      ask: answers([FIXED]),
      concurrency: 1,
    });
    expect(report.graphsUnreadable).toEqual(['broken']);
    expect(report.asked).toBe(1);
    expect(report.recovered).toBe(1);
    expect(report.rows.find((row) => row.kg === 'broken')?.status).toBe('goldWouldNotRun');
  });

  it('leaves a graph with no schema out of the pass, without opening it', async () => {
    const engine = await store();
    let opened = 0;
    const report = await spendEmptyTurn({
      targets: [target(1, EMPTY, 'unknown')],
      schemas: new Map(),
      open: async () => {
        opened += 1;
        return engine;
      },
      ask: answers([FIXED]),
      concurrency: 1,
    });
    expect(opened).toBe(0);
    expect(report.graphsUnreadable).toEqual(['unknown']);
    expect(report.asked).toBe(0);
  });

  it('asks every target and sorts the rows by index, whatever order the workers finish in', async () => {
    const engine = await store();
    const report = await spendEmptyTurn({
      targets: [target(3, EMPTY), target(1, EMPTY), target(2, EMPTY)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: answers([FIXED, FIXED, FIXED]),
      concurrency: 2,
    });
    expect(report.rows.map((row) => row.index)).toEqual([1, 2, 3]);
    expect(report.recovered).toBe(3);
  });

  it('lets an endpoint failure reach the caller instead of counting it as a board full of wrong answers', async () => {
    const engine = await store();
    await expect(spendEmptyTurn({
      targets: [target(1, EMPTY)],
      schemas: new Map([['concert_singer', SCHEMA]]),
      open: async () => engine,
      ask: async () => { throw new Error('the endpoint is unreachable'); },
      concurrency: 1,
    })).rejects.toThrow(/unreachable/u);
  });
});

describe('describeEmptyTurn', () => {
  const base = {
    model: 'deepseek-chat',
    population: 49,
    asked: 49,
    replied: 49,
    adopted: 12,
    beforeCorrect: 0,
    afterCorrect: 7,
    recovered: 7,
    lost: 0,
    goldWouldNotRun: 0,
    byClass: [{ verdict: 'structure', asked: 49, recovered: 7 }],
    graphsUnreadable: [],
    calls: 49,
    promptTokens: 100_000,
    completionTokens: 4_000,
    cachedPromptTokens: 0,
    rows: [],
  };

  it('prints the population, the nesting, and the two directions of the difference', () => {
    const lines = describeEmptyTurn(base);
    expect(lines[0]).toContain('49 in the plan, 49 asked, 49 replied, 12 adopted');
    expect(lines[1]).toContain('7 wrong became right, 0 right became wrong, 0 were already right');
    expect(lines[2]).toContain('49 calls');
    expect(lines.some((line) => line.includes('bill'))).toBe(false);
  });

  it('attributes the recovery to the census class that asked for it', () => {
    const lines = describeEmptyTurn({
      ...base,
      byClass: [
        { verdict: 'structure', asked: 27, recovered: 5 },
        { verdict: 'nameAbsent', asked: 22, recovered: 2 },
      ],
    });
    expect(lines.some((line) => line.includes(
      'by class — structure 27 asked, 5 recovered; nameAbsent 22 asked, 2 recovered',
    ))).toBe(true);
  });

  it('names the rows a gold kept out, and prints the bill when there is one', () => {
    const lines = describeEmptyTurn({ ...base, goldWouldNotRun: 2, yuan: 0.07 });
    expect(lines.some((line) => line.includes('2 rows were not asked because their gold does not run'))).toBe(true);
    expect(lines.some((line) => line.includes('¥0.07'))).toBe(true);
  });
});

describe('runEmptyTurn', () => {
  /** A workspace on disk: one graph, one corpus row, one plan, one output path. */
  function workspace(): { kgDir: string; corpus: string; plan: string; out: string; cacheDir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'empty-turn-run-'));
    const kgDir = join(dir, 'kg');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const corpus = join(dir, 'dev.json');
    writeFileSync(corpus, JSON.stringify([
      { kg_name: 'concert_singer', question: 'Which singers?', query: GOLD },
    ]));
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify({ targets: [{ index: 1, kg: 'concert_singer', previous: EMPTY }] }));
    return { kgDir, corpus, plan, out: join(dir, 'out.json'), cacheDir: join(dir, 'cache') };
  }

  function replying(query: string, model = 'deepseek-chat'): LlmProvider & { readonly calls: () => number } {
    let calls = 0;
    return {
      id: 'fake',
      model,
      calls: () => calls,
      complete: async (): Promise<LlmResponse> => {
        calls += 1;
        return {
          text: JSON.stringify({ query, kind: 'TABLE' }),
          model,
          usage: { promptTokens: 1_000, completionTokens: 40 },
        };
      },
    };
  }

  it('reads the plan, asks the turn, and writes one row per question with the bill', async () => {
    const files = workspace();
    const report = await runEmptyTurn({
      ...files,
      concurrency: 1,
      maxTokens: 64,
      provider: replying(FIXED),
      log: () => {},
    });
    expect(report.recovered).toBe(1);
    expect(report.calls).toBe(1);
    expect(report.yuan).toBeGreaterThan(0);
    const written = JSON.parse(readFileSync(files.out, 'utf8')) as { model: string; recovered: number; rows: unknown[] };
    expect(written.model).toBe('deepseek-chat');
    expect(written.recovered).toBe(1);
    expect(written.rows).toHaveLength(1);
  });

  it('answers a second pass from the store, so a re-read of the same plan costs nothing', async () => {
    const files = workspace();
    const provider = replying(FIXED);
    const first = await runEmptyTurn({ ...files, concurrency: 1, maxTokens: 64, provider, log: () => {} });
    const second = await runEmptyTurn({ ...files, concurrency: 1, maxTokens: 64, provider, log: () => {} });
    expect(first.calls).toBe(1);
    // Two runs over one store: the endpoint was asked once, and the second reading reports the
    // tokens it did not spend rather than repeating the first run's bill.
    expect(second.calls).toBe(0);
    expect(second.promptTokens).toBe(0);
    expect(second.recovered).toBe(1);
  });

  it('prints the tokens and no bill when the model has no price on file', async () => {
    const files = workspace();
    const report = await runEmptyTurn({
      ...files,
      concurrency: 1,
      maxTokens: 64,
      provider: replying(FIXED, 'an-unpriced-model'),
      log: () => {},
    });
    expect(report.yuan).toBeUndefined();
    expect(report.promptTokens).toBe(1_000);
    expect(describeEmptyTurn(report).some((line) => line.includes('bill'))).toBe(false);
  });

  it('prints through console.log when no sink was given, which is what a dispatch reads', async () => {
    const files = workspace();
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    await runEmptyTurn({ ...files, concurrency: 1, maxTokens: 64, provider: replying(FIXED) });
    spy.mockRestore();
    expect(printed.some((line) => line.includes('empty turn: 1 in the plan'))).toBe(true);
    expect(printed.some((line) => line.startsWith('wrote '))).toBe(true);
  });
});

/** The same workspace `runEmptyTurn` tests use, named once for the two `main` tests. */
function workspaceForMain(): { kgDir: string; corpus: string; plan: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'empty-turn-main-'));
  const kgDir = join(dir, 'kg');
  mkdirSync(kgDir, { recursive: true });
  writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
  const corpus = join(dir, 'dev.json');
  writeFileSync(corpus, JSON.stringify([{ kg_name: 'concert_singer', question: 'Which singers?', query: GOLD }]));
  const plan = join(dir, 'plan.json');
  writeFileSync(plan, JSON.stringify({ targets: [{ index: 1, kg: 'concert_singer', previous: EMPTY }] }));
  return { kgDir, corpus, plan, out: join(dir, 'out.json') };
}

describe('main and onFailure', () => {
  it('retires to the injected provider, so a test and a dispatch run the same pass', async () => {
    const files = workspaceForMain();
    const code = await main(
      ['--kg-dir', files.kgDir, '--corpus', files.corpus, '--plan', files.plan, '--out', files.out, '--concurrency', '1'],
      {
        id: 'fake',
        model: 'deepseek-chat',
        complete: async (): Promise<LlmResponse> => ({
          text: JSON.stringify({ query: FIXED, kind: 'TABLE' }),
          model: 'deepseek-chat',
          usage: { promptTokens: 10, completionTokens: 2 },
        }),
      },
    );
    expect(code).toBe(0);
    expect((JSON.parse(readFileSync(files.out, 'utf8')) as { recovered: number }).recovered).toBe(1);
  });

  it('refuses to dispatch without an API key, before reading the plan', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    vi.stubEnv('LLM_API_KEY', '');
    await expect(main(['--kg-dir', '/kg', '--plan', '/p.json', '--out', '/o.json']))
      .rejects.toThrow(/no API key/u);
    vi.unstubAllEnvs();
  });

  it('prints one line and returns 1 for any failure', () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => { errors.push(line); });
    expect(onFailure(new Error('the plan is not an object'))).toBe(1);
    expect(onFailure('a string')).toBe(1);
    expect(errors).toEqual(['the plan is not an object', 'a string']);
    spy.mockRestore();
  });
});
