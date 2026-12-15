/**
 * The released-corpus runner, exercised without a store and without a model.
 *
 * The three decisions this file makes are the ones a live dispatch would hide: what counts as a
 * correct answer when the release already ships one, what a refusal costs, and how k passes become
 * one judgement per question.
 */
import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai/llm';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseArgs, runReal, assertSamplesHold, schemaOfRelease, defaultArmOf, defaultConfigOf, REAL_ARMS } from '../eval/graph/real.js';
import { parseCypherBench } from '../eval/graph/cypherbench.js';
import type { RealTransport } from '../eval/graph/real.js';
import { buildIndex, parseTrain } from '../eval/graph/exemplars.js';
import { armOptionsOf, armUsesExemplars } from '../eval/graph/run.js';
import { billOf } from '../eval/price.js';

const CASES = [
  { qid: 'nba-1', graph: 'nba', nl_question: 'Which team does A play for?', gold_cypher: "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = 'A' RETURN t.name", answer_json: JSON.stringify([['T1']]) },
  { qid: 'nba-2', graph: 'nba', nl_question: 'How many players are there?', gold_cypher: 'MATCH (p:Player) RETURN count(p)', answer_json: JSON.stringify([[3]]) },
];

const SCHEMA = {
  name: 'nba',
  entities: [{ label: 'Player', properties: { name: 'str' } }, { label: 'Team', properties: { name: 'str' } }],
  relations: [{ label: 'playsFor', subj_label: 'Player', obj_label: 'Team', properties: {} }],
};

function corpus(): ReturnType<typeof parseCypherBench> {
  return parseCypherBench(JSON.stringify(CASES));
}

function schema() {
  return schemaOfRelease(JSON.stringify(SCHEMA));
}

/** A transport that answers the released question with the released rows, and anything else with junk. */
function transport(rows: readonly unknown[][] = [['T1']]): RealTransport & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async run(statement: string) {
      calls.push(statement);
      // The pipeline executes the statement once inside `ask`, then the runner executes it again to
      // score; both go through here, and both must see the same rows.
      return rows.map((cells) => ({ columns: ['x'], cells }));
    },
  };
}

function provider(responses: readonly string[]): LlmProvider {
  let index = 0;
  return {
    id: 'scripted',
    model: 'scripted-model',
    async complete(_request: LlmRequest): Promise<LlmResponse> {
      const text = responses[Math.min(index, responses.length - 1)] as string;
      index += 1;
      return { text, usage: { promptTokens: 10, completionTokens: 5 }, model: 'scripted-model' } as LlmResponse;
    },
  };
}

/** A provider that picks its answer by which question is in the transcript. */
function byQuestion(answers: Readonly<Record<string, string>>): LlmProvider {
  return {
    id: 'scripted-by-question',
    model: 'scripted-model',
    async complete(request: LlmRequest): Promise<LlmResponse> {
      const transcript = request.messages.map((message) => message.content).join('\n');
      const key = Object.keys(answers).find((needle) => transcript.includes(needle)) as string;
      return { text: answers[key] as string, usage: { promptTokens: 10, completionTokens: 5 }, model: 'scripted-model' } as LlmResponse;
    },
  };
}

describe('runReal — scoring against the released answers', () => {
  it('passes a question whose prediction is the released bag, in another column order', async () => {
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport([['T1']]),
      provider: provider(['{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}']),
      commit: 'abc1234',
    });
    // The transport returns the same row for both questions, so the first passes (its answer is
    // [['T1']]) and the second fails (its answer is [[3]]).
    expect(reading.cases).toEqual([{ qid: 'nba-1', correct: true }, { qid: 'nba-2', correct: false }]);
    expect(reading.ex).toBeCloseTo(0.5, 10);
    expect(reading.commit).toBe('abc1234');
    expect(reading.samples).toBe(1);
  });

  it('records the statement behind a failure, so the reading can be explained', async () => {
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport([['T1']]),
      provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']),
    });
    const failed = reading.details.find((detail) => detail.qid === 'nba-2');
    expect(failed?.outcome).toBe('failed');
    expect(failed?.query).toBe('MATCH (n) RETURN n');
    expect(failed?.predictedRows).toBe(1);
    expect(failed?.answerRows).toBe(1);
  });

  it('records the first pass statement of a question that passed, because a count cannot be scored', async () => {
    // PSJS asks which subgraph the query fetched, and a question that passed has, by construction,
    // no failing statement to read that from. Without this field the subgraph column would be
    // computable exactly on the questions the pipeline got wrong — the one population where it is
    // the least informative.
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport([['T1']]),
      provider: provider(['{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}']),
    });
    const passed = reading.details.find((detail) => detail.qid === 'nba-1');
    expect(passed?.outcome).toBe('passed');
    expect(passed?.statement).toBe('MATCH (p:Player) RETURN p.name');
    expect(passed?.statementPass).toBe(1);
    // The statement is the sample's, not a re-derivation: it is what the product would answer with.
    expect(passed?.query).toBeUndefined();
  });

  it('keeps the first pass statement when a later sample is the one that failed', async () => {
    const varying: RealTransport = {
      async run(statement: string) {
        return statement === 'MATCH (n) RETURN n'
          ? [{ columns: ['x'], cells: [9] }]
          : [{ columns: ['x'], cells: ['T1'] }];
      },
    };
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 3,
      corpus: corpus(),
      schema: schema(),
      transport: varying,
      provider: provider([
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (n) RETURN n","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (n) RETURN n","kind":"TABLE"}',
      ]),
    });
    const first = reading.details.find((detail) => detail.qid === 'nba-1');
    expect(first?.outcome).toBe('passed');
    expect(first?.statement).toBe('MATCH (p:Player) RETURN p.name');
    expect(first?.firstFailure?.query).toBe('MATCH (n) RETURN n');
  });

  it('records the first statement a question produced, when the first pass was refused', async () => {
    // `fictional_character` answered one question this way: the first pass returned two statements,
    // the pipeline refused it as `NL2C_E_INVALID_INPUT`, and passes two and three answered it. A
    // strictly-first-pass rule left both measured columns unable to score a question the product
    // can answer, so the pool refused the whole run over one question of 385. The rule is now "the
    // first statement it produced", and `statementPass` keeps the difference visible rather than
    // hiding it behind a field that says `statement` and means "usually the first pass".
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 3,
      corpus: corpus(),
      schema: schema(),
      transport: transport([['T1']]),
      provider: provider([
        '{"query":"MATCH (a) RETURN a; MATCH (b) RETURN b","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (a) RETURN a; MATCH (b) RETURN b","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
      ]),
    });
    const detail = reading.details.find((item) => item.qid === 'nba-1');
    expect(detail?.outcome).toBe('passed');
    expect(detail?.statement).toBe('MATCH (p:Player) RETURN p.name');
    expect(detail?.statementPass).toBe(2);
    expect(detail?.firstFailure?.errorCode).toBe('NL2C_E_INVALID_INPUT');
  });

  it('counts a statement the store refuses as unexecutable, not as a wrong answer', async () => {
    const refusing: RealTransport = {
      async run(statement: string) {
        if (statement === 'MATCH (n) RETURN n') throw new Error('Neo.ClientError.Statement.SyntaxError: nope');
        return [{ columns: ['x'], cells: ['T1'] }];
      },
    };
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: refusing,
      // One question gets a statement the store runs; the other gets one it refuses.
      provider: byQuestion({
        'Which team': '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
        'How many players': '{"query":"MATCH (n) RETURN n","kind":"TABLE"}',
      }),
    });
    expect(reading.cases).toEqual([{ qid: 'nba-1', correct: true }, { qid: 'nba-2', correct: false }]);
    const second = reading.details.find((detail) => detail.qid === 'nba-2');
    // The engine error surfaces through `ask` as a refusal with NL2C_E_ENGINE_FAILED, so it is
    // recorded as unexecutable rather than as a query that ran and disagreed.
    expect(second?.outcome).toBe('unexecutable');
    expect(second?.errorCode).toBe('NL2C_E_ENGINE_FAILED');
    expect(reading.ex).toBeCloseTo(0.5, 10);
  });
});

describe('runReal — the arm is the wiring', () => {
  it('reaches the store with the statement the arm asked for, not the one its baseline would', async () => {
    // `llm-node` is `llm-link` plus the grouping rewrite, and this runner builds the generator
    // itself rather than going through `runArm`. A missing option here would have made the dispatch
    // read `llm-link` twice under two names — a pairing whose difference is exactly zero, which is
    // the one result that looks like a clean negative.
    const run = transport();
    const reading = await runReal({
      graph: 'nba', arm: 'llm-node', samples: 1, corpus: corpus(), schema: schema(),
      transport: run,
      provider: provider(['{"query":"MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name, count(t) AS n","kind":"TABLE"}']),
    });
    expect(run.calls.some((statement) => statement.includes('WITH p, count(t) AS n RETURN p.name, n'))).toBe(true);
    expect(reading.details.every((detail) => detail.query === undefined || !detail.query.includes('RETURN p.name, count(t)'))).toBe(true);
  });

  it('leaves the grouping key alone on the arm it is paired against', async () => {
    const run = transport();
    await runReal({
      graph: 'nba', arm: 'llm-link', samples: 1, corpus: corpus(), schema: schema(),
      transport: run,
      provider: provider(['{"query":"MATCH (p:Player)-[:playsFor]->(t:Team) RETURN p.name, count(t) AS n","kind":"TABLE"}']),
    });
    expect(run.calls.every((statement) => !statement.includes('WITH p, count(t)'))).toBe(true);
  });
});

describe('runReal — the list arm is the wiring too', () => {
  // A schema that declares `owners` a list, because the fact comes from the release and not from the
  // generator: an arm wired to a schema that never mentions a list would be `llm-node` under a third
  // name, which is the failure each of these tests exists to catch.
  const SCHEMA_LISTS = {
    name: 'nba',
    entities: [{ label: 'Team', properties: { name: 'str', owners: 'list[str]' } }],
    relations: [{ label: 'partOfDivision', subj_label: 'Team', obj_label: 'Team', properties: {} }],
  };
  const CASES_LISTS = [
    {
      qid: 'nba-owners',
      graph: 'nba',
      nl_question: 'Which owners do the teams of the Southeast Division have?',
      gold_cypher: "MATCH (t:Team) WHERE 'Joe Lacob' IN t.owners RETURN t.owners",
      answer_json: JSON.stringify([['Joe Lacob']]),
    },
  ];
  // Both shapes on one statement, and the transport answers whatever it is given with the released
  // row, so the assertion is about the text the store was asked to run.
  const STATEMENT =
    '{"query":"MATCH (t:Team) WHERE t.owners CONTAINS \'Joe Lacob\' RETURN DISTINCT t.owners","kind":"TABLE"}';

  it('rewrites both list shapes when the arm asks, and records the mechanisms on the row', async () => {
    const run = transport([['Joe Lacob']]);
    const reading = await runReal({
      graph: 'nba', arm: 'llm-list', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: run,
      provider: provider([STATEMENT]),
    });
    expect(run.calls.some((statement) => statement.includes("'Joe Lacob' IN t.owners"))).toBe(true);
    expect(run.calls.some((statement) => statement.includes('UNWIND t.owners AS _u'))).toBe(true);
    expect(reading.details[0]?.rewrites).toEqual(['list-member', 'list-unwind']);
  });

  it('leaves the same statement alone on the arm it is paired against', async () => {
    const run = transport([['Joe Lacob']]);
    const reading = await runReal({
      graph: 'nba', arm: 'llm-node', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: run,
      provider: provider([STATEMENT]),
    });
    expect(run.calls.every((statement) => !statement.includes('UNWIND t.owners'))).toBe(true);
    expect(reading.details[0]?.rewrites).toBeUndefined();
  });

  it('records the mechanisms on a statement that ran and returned nothing', async () => {
    // The refusal path builds its evidence from the provenance object, and the provenance is where
    // `rewrites` lives: a mechanism that fired on a question the pipeline then refused is still the
    // mechanism that fired, and a reading that only attributed passes would call the rule inert on
    // exactly the questions it was written for.
    const empty: RealTransport = {
      async run() {
        return [];
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm-list', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: empty,
      provider: provider([STATEMENT]),
    });
    expect(reading.details[0]?.outcome).toBe('rejected');
    expect(reading.details[0]?.errorCode).toBe('NL2C_E_EMPTY_RESULT');
    expect(reading.details[0]?.rewrites).toEqual(['list-member', 'list-unwind']);
  });

  it('records them on a statement the store refused to run', async () => {
    // The value-owner scan runs first and goes through the same transport, so it has to answer: only
    // the rewritten statement is refused, which is what `LIST was expected` would look like.
    const refusing: RealTransport = {
      async run(statement: string) {
        if (statement.includes('UNWIND')) throw new Error('Neo.ClientError.Statement.TypeError: LIST was expected');
        return [];
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm-list', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: refusing,
      provider: provider([STATEMENT]),
    });
    expect(reading.details[0]?.outcome).toBe('unexecutable');
    expect(reading.details[0]?.rewrites).toEqual(['list-member', 'list-unwind']);
  });

  it('records them on a statement that ran and disagreed', async () => {
    // The third shape of an answer: it ran, and the rows are not the released ones. A reading that
    // only attributed passes and refusals would leave the largest class — wrong answers — with no
    // mechanism attached, which is the class the rules exist for.
    const reading = await runReal({
      graph: 'nba', arm: 'llm-list', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: transport([['Someone Else']]),
      provider: provider([STATEMENT]),
    });
    expect(reading.details[0]?.outcome).toBe('failed');
    expect(reading.details[0]?.rewrites).toEqual(['list-member', 'list-unwind']);
  });

  it('records them when the store fails the statement it executed once already', async () => {
    // The statement ran inside `ask`, so the answer is `OK` and the rewrite is on it; the *scoring*
    // run then fails. That is the branch where the rewrites have to travel through `answer.evidence`
    // a second time, and it is the one an arm that lost them would report as a plain refusal.
    let unwinds = 0;
    const flaky: RealTransport = {
      async run(statement: string) {
        if (!statement.includes('UNWIND')) return [];
        unwinds += 1;
        if (unwinds > 1) throw new Error('store closed the connection');
        return [{ columns: ['x'], cells: ['Joe Lacob'] }];
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm-list', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: flaky,
      provider: provider([STATEMENT]),
    });
    expect(reading.details[0]?.outcome).toBe('unexecutable');
    expect(reading.details[0]?.error).toContain('closed the connection');
    expect(reading.details[0]?.rewrites).toEqual(['list-member', 'list-unwind']);
  });

  it('spells the list column as a list in the prompt on the arm that asks for it', async () => {
    // Captured from the request rather than from a helper: the prompt is what the model reads, and
    // an assertion on `schemaDdl` would still pass if the flag never reached `graphPrompt`.
    const prompts: string[] = [];
    const capturing: LlmProvider = {
      id: 'capturing',
      model: 'scripted-model',
      async complete(request: LlmRequest): Promise<LlmResponse> {
        prompts.push(request.messages.map((message) => message.content).join('\n'));
        return { text: STATEMENT, usage: { promptTokens: 10, completionTokens: 5 }, model: 'scripted-model' } as LlmResponse;
      },
    };
    await runReal({
      graph: 'nba', arm: 'llm-listddl', samples: 1,
      corpus: parseCypherBench(JSON.stringify(CASES_LISTS)),
      schema: schemaOfRelease(JSON.stringify(SCHEMA_LISTS)),
      transport: transport([['Joe Lacob']]),
      provider: capturing,
    });
    expect(prompts[0]).toContain('`owners` STRING[]');
  });
});

describe('runReal — samples', () => {
  it('judges a question by the majority of its passes', async () => {
    // Three passes: the first returns the released rows, the second and third return junk. The
    // question is answered correctly once out of three, so the majority says it is not answered —
    // and the per-sample rates say that the *first* pass scored 50% and the rest scored 0%.
    let pass = 0;
    const varying: RealTransport = {
      async run() {
        pass += 1;
        // Two statements per question per sample (ask, then score); alternate by sample.
        const good = Math.floor((pass - 1) / 4) === 0;
        return [{ columns: ['x'], cells: [good ? 'T1' : 'junk'] }];
      },
    };
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 3,
      corpus: corpus(),
      schema: schema(),
      transport: varying,
      provider: provider(['{"query":"MATCH (p) RETURN p","kind":"TABLE"}']),
    });
    expect(reading.samples).toBe(3);
    expect(reading.exPerSample).toHaveLength(3);
    expect(reading.exPerSample[0]).toBeCloseTo(0.5, 10);
    expect(reading.exPerSample[1]).toBe(0);
    expect(reading.cases).toEqual([{ qid: 'nba-1', correct: false }, { qid: 'nba-2', correct: false }]);
    expect(reading.ex).toBe(0);
  });

  it('refuses a sample count that is not a positive integer', async () => {
    await expect(runReal({
      graph: 'nba', samples: 0, corpus: corpus(), schema: schema(),
      transport: transport(), provider: provider(['{}']),
    })).rejects.toThrow(/samples/);
  });

  it('refuses a pass that collapsed, instead of reading the run it left behind', async () => {
    // The dispatch on 2026-12-10 read 66.65% on the pool because four of the seven shards lost their
    // third pass: movie's samples were 71.82 / 71.32 / **12.22**, geography's 64.21 / 63.39 / 36.89,
    // politics' 67.44 / 66.67 / 41.03. Majority-of-three turns a collapsed pass into "both of the
    // other two must pass", so the artifact reported a rate the model never produced and every
    // question the collapse touched was indistinguishable from one the pipeline gets wrong.
    expect(() => assertSamplesHold([0.7182, 0.7132, 0.1222], 401)).toThrow(/sample 3\/3/);
    expect(() => assertSamplesHold([0.6421, 0.6339, 0.3689], 366)).toThrow(/sample 3\/3/);
    // A spread this size is what three honest passes look like on the same corpus.
    expect(() => assertSamplesHold([0.6744, 0.6715, 0.6744], 347)).not.toThrow();
    // Two questions cannot support the claim either way: one question is 50 points.
    expect(() => assertSamplesHold([0.5, 0, 0], 2)).not.toThrow();
  });

  it('refuses a run in which the provider never answered, instead of scoring it as zero', async () => {
    // The 2026-12-10 `llm-node` dispatch spent nothing and returned 0 of 2,348: every call failed
    // before a token was billed, and the answer came back `NL2C_E_LLM_UNAVAILABLE` on all of them.
    // The artifact was valid, the rate was 0.00%, and nothing in the workflow went red.
    const down: LlmProvider = {
      id: 'down',
      model: 'down',
      async complete(): Promise<LlmResponse> {
        throw new Error('fetch failed');
      },
    };
    await expect(runReal({
      graph: 'nba', arm: 'llm', samples: 2, corpus: corpus(), schema: schema(),
      transport: transport(), provider: down,
    })).rejects.toThrow(/NL2C_E_LLM_UNAVAILABLE/);
  });
});

describe('runReal — the coordinate', () => {
  it('omits the commit when there is none rather than writing an empty one', async () => {
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport(), provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']),
    });
    expect(reading.commit).toBeUndefined();
    expect(reading.model).toBe('deepseek-chat');
    expect(reading.spend.promptTokens).toBeGreaterThan(0);
  });

  it('refuses a graph the corpus does not carry', async () => {
    await expect(runReal({
      graph: 'movie', arm: 'llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport(), provider: provider(['{}']),
    })).rejects.toThrow(/movie/);
  });
});

describe('parseArgs — what a dispatch must say', () => {
  const base = ['--graph', 'nba', '--corpus', 't.json', '--schema', 's.json', '--out', 'o.json'];

  it('defaults the arm and the example count to the ledger, and the samples to three', () => {
    // A dispatch that names neither the arm nor the count is asking for the product's configuration,
    // and the ledger is where that configuration lives: the promoted reading read three examples, so
    // inheriting the arm without the count would be measuring a different coordinate.
    const ledger = defaultConfigOf(new URL('../eval/graph/default-arm.json', import.meta.url).pathname);
    expect(parseArgs([...base, '--train', 't.json']))
      .toMatchObject({ graph: 'nba', arm: ledger.arm, exemplars: ledger.shots, samples: 3 });
  });

  it('refuses the default arm without the released split, and names the fetch that produces it', () => {
    expect(() => parseArgs(base)).toThrow(/cypherbench-fetch\.mjs --dir \/tmp\/cb --train/);
  });

  it('lets a dispatch override the ledger\'s example count, and refuses a fractional one', () => {
    expect(parseArgs([...base, '--train', 't.json', '--exemplars', '1'])).toMatchObject({ exemplars: 1 });
    expect(() => parseArgs([...base, '--train', 't.json', '--exemplars', '2.5'])).toThrow(/whole number/);
  });

  it('refuses a graph outside the seven, an arm that cannot run here, and a missing path', () => {
    expect(() => parseArgs(['--graph', 'cinema', '--corpus', 'c', '--schema', 's', '--out', 'o'])).toThrow(/--graph/);
    expect(() => parseArgs([...base, '--arm', 'llm-pruned'])).toThrow(/--arm/);
    expect(() => parseArgs(['--graph', 'nba'])).toThrow(/required/);
  });

  it('carries the width of the value index as a coordinate, and refuses a width that is not one', () => {
    // The flag exists so a dispatch can widen the evidence without editing a constant: the fit may
    // only answer for a column read whole, and the widest column in a released graph holds 522,054
    // names. A width of zero is not a narrower index — it marks every column capped, which turns
    // every rewrite off while the reading still looks like a reading.
    expect(parseArgs([...base, '--train', 't.json', '--value-limit', '200000']))
      .toMatchObject({ valueLimit: 200000 });
    expect(parseArgs([...base, '--train', 't.json']).valueLimit).toBeUndefined();
    expect(() => parseArgs([...base, '--train', 't.json', '--value-limit', '0'])).toThrow(/positive whole number/);
    expect(() => parseArgs([...base, '--train', 't.json', '--value-limit', '1.5'])).toThrow(/positive whole number/);
    expect(() => parseArgs([...base, '--train', 't.json', '--value-limit', 'wide'])).toThrow(/positive whole number/);
  });
});

describe('main — the runner CLI', () => {
  it('writes the shard artifact and names the commit it ran on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'real-run-'));
    const corpusPath = join(dir, 'test.json');
    const schemaPath = join(dir, 'nba_schema.json');
    const outPath = join(dir, 'shard.json');
    writeFileSync(corpusPath, JSON.stringify(CASES));
    writeFileSync(schemaPath, JSON.stringify(SCHEMA));
    const lines: string[] = [];
    const code = await main(
      ['--graph', 'nba', '--arm', 'llm-link', '--samples', '1', '--corpus', corpusPath, '--schema', schemaPath, '--out', outPath],
      { GITHUB_SHA: 'deadbeef1234', LLM_MODEL: 'deepseek-chat' },
      {
        transport: transport(),
        provider: provider(['{"query":"MATCH (p) RETURN p","kind":"TABLE"}']),
        log: (line) => lines.push(line),
      },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(written).toMatchObject({ graph: 'nba', arm: 'llm-link', commit: 'deadbeef1234', samples: 1 });
    expect(written.cases).toHaveLength(2);
    expect(lines[0]).toMatch(/1\/2 = 50.00%/);
  });

  it('requires a password when no transport was injected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'real-run-'));
    const corpusPath = join(dir, 'test.json');
    const schemaPath = join(dir, 'nba_schema.json');
    writeFileSync(corpusPath, JSON.stringify(CASES));
    writeFileSync(schemaPath, JSON.stringify(SCHEMA));
    // The arm is named because this case is about the password: the product default reads examples
    // and would be refused for the missing split before a store was ever asked for a password.
    await expect(main(
      ['--graph', 'nba', '--arm', 'llm-link', '--corpus', corpusPath, '--schema', schemaPath, '--out', join(dir, 'o.json')],
      {},
    )).rejects.toThrow(/NEO4J_PASSWORD/);
  });
});

describe('runReal — the store disagreeing with itself', () => {
  it('records a second execution that fails as unexecutable instead of throwing the run away', async () => {
    // The answer was `OK`, so the statement ran inside `ask`. If the same statement then fails, one
    // question must not cost the rest of the corpus its reading.
    let calls = 0;
    const flaky: RealTransport = {
      async run() {
        calls += 1;
        if (calls === 1) return [{ columns: ['x'], cells: ['T1'] }];
        throw new Error('store closed the connection');
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: flaky,
      provider: provider(['{"query":"MATCH (p) RETURN p","kind":"TABLE"}']),
    });
    const first = reading.details[0];
    expect(first?.outcome).toBe('unexecutable');
    expect(first?.error).toContain('closed the connection');
    expect(reading.ex).toBe(0);
  });
});

describe('runReal — the arm names what it is', () => {
  it('writes no model and no price for the rules arm, because no call was made', async () => {
    const reading = await runReal({
      graph: 'nba', arm: 'rules', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport(), provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']),
    });
    expect(reading.model).toBeUndefined();
    expect(reading.spend.yuan).toBeUndefined();
    expect(reading.arm).toBe('rules');
  });
});

describe('main — the client it builds itself', () => {
  it('refuses an unreachable store per question rather than exiting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'real-run-'));
    const corpusPath = join(dir, 'test.json');
    const schemaPath = join(dir, 'nba_schema.json');
    const outPath = join(dir, 'shard.json');
    writeFileSync(corpusPath, JSON.stringify(CASES));
    writeFileSync(schemaPath, JSON.stringify(SCHEMA));
    const code = await main(
      ['--graph', 'nba', '--arm', 'llm', '--samples', '1', '--corpus', corpusPath, '--schema', schemaPath, '--out', outPath],
      { NEO4J_PASSWORD: 'x', NEO4J_URL: 'http://127.0.0.1:1' },
      { provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']), log: () => undefined },
    );
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(written.ex).toBe(0);
    // Whether the pipeline names this a refusal or an engine failure depends on where the
    // transport threw; what matters is that no question is reported as answered.
    expect(written.details.every((detail: { outcome: string }) => detail.outcome !== 'passed')).toBe(true);
    expect(written.details.some((detail: { outcome: string }) => detail.outcome === 'unexecutable')).toBe(true);
  });
});

describe('runReal — the shapes a live store produces', () => {
  it('defaults the sample count, so a dispatch may omit it', async () => {
    const reading = await runReal({
      graph: 'nba', arm: 'llm-link', corpus: corpus(), schema: schema(),
      transport: transport([['junk']]),
      provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']),
    });
    expect(reading.samples).toBe(3);
    expect(reading.arm).toBe('llm-link');
  });

  it('refuses the product\'s default arm when no index was handed to it', async () => {
    // `parseArgs` cannot produce this call — it demands `--train` first — so the refusal is for the
    // library path: the promoted arm reads examples, and running it without them is `llm-link`
    // wearing another name, which is the confusion the ledger's `shots` field exists to prevent.
    await expect(runReal({
      graph: 'nba', corpus: corpus(), schema: schema(),
      transport: transport([['junk']]),
      provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']),
    })).rejects.toThrow(/needs an exemplar index/);
  });

  it('reads a statement that returned no rows as an empty envelope rather than as a failure', async () => {
    const empty: RealTransport = { async run() { return []; } };
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: empty,
      provider: provider(['{"query":"MATCH (n) RETURN n","kind":"TABLE"}']),
    });
    // An empty result is the one case the pipeline refuses after executing, so the question is
    // recorded as a refusal rather than as a disagreement — and no question is ever reported
    // as answered when nothing came back.
    expect(reading.details.every((detail) => detail.outcome !== 'passed')).toBe(true);
    expect(reading.details[0]?.predictedRows).toBeUndefined();
  });

  it('runs the rules-first strategy when that arm is asked for by name', async () => {
    const reading = await runReal({
      graph: 'nba', arm: 'rules-llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport([['T1']]),
      provider: provider(['{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}']),
    });
    expect(reading.arm).toBe('rules-llm');
    expect(reading.cases).toHaveLength(2);
  });

  it('records a call whose tokens were not reported, instead of inventing zeros', async () => {
    const quiet: LlmProvider = {
      id: 'quiet',
      model: 'quiet-model',
      async complete(): Promise<LlmResponse> {
        return { text: '{"query":"MATCH (n) RETURN n","kind":"TABLE"}' } as LlmResponse;
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport([['T1']]), provider: quiet,
    });
    expect(reading.spend.promptTokens).toBe(0);
    expect(reading.spend.completionTokens).toBe(0);
  });
});

describe('runReal — the arms that build less', () => {
  it('runs with no delegate at all, and records a refusal that names no statement', async () => {
    // The rules arm is the only one that can run with no provider; its refusals are the only ones
    // that arrive without a query, which is exactly the case the schema of the reading has to
    // survive.
    const reading = await runReal({
      graph: 'nba', arm: 'rules', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport([['T1']]),
    });
    expect(reading.cases).toHaveLength(2);
    expect(reading.details.every((detail) => detail.outcome !== 'passed')).toBe(true);
    const refused = reading.details.find((detail) => detail.query === undefined);
    expect(refused).toBeDefined();
    expect(refused?.errorCode).toMatch(/^NL2C_E_/);
  });

  it('accepts the pruned arm, which is a legitimate reading even where the CLI does not offer it', async () => {
    const reading = await runReal({
      graph: 'nba', arm: 'llm-pruned', samples: 1, corpus: corpus(), schema: schema(),
      transport: transport([['T1']]),
      provider: provider(['{"query":"MATCH (p) RETURN p","kind":"TABLE"}']),
    });
    expect(reading.arm).toBe('llm-pruned');
  });
});

describe('main — the environment it reads', () => {
  it('takes the endpoint and the user from the environment, and logs to the console', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'real-run-'));
    const corpusPath = join(dir, 'test.json');
    const schemaPath = join(dir, 'nba_schema.json');
    const outPath = join(dir, 'shard.json');
    writeFileSync(corpusPath, JSON.stringify(CASES));
    writeFileSync(schemaPath, JSON.stringify(SCHEMA));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await main(
        ['--graph', 'nba', '--arm', 'rules', '--samples', '1', '--corpus', corpusPath, '--schema', schemaPath, '--out', outPath],
        { NEO4J_PASSWORD: 'x', NEO4J_URL: 'http://127.0.0.1:1', NEO4J_USER: 'bench' },
      );
      expect(code).toBe(0);
      expect(spy).toHaveBeenCalledWith(expect.stringMatching(/nba: 0\/2/));
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses an empty password as firmly as a missing one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'real-run-'));
    const corpusPath = join(dir, 'test.json');
    const schemaPath = join(dir, 'nba_schema.json');
    writeFileSync(corpusPath, JSON.stringify(CASES));
    writeFileSync(schemaPath, JSON.stringify(SCHEMA));
    await expect(main(
      ['--graph', 'nba', '--arm', 'llm-link', '--corpus', corpusPath, '--schema', schemaPath, '--out', join(dir, 'o.json')],
      { NEO4J_PASSWORD: '' },
    )).rejects.toThrow(/NEO4J_PASSWORD/);
  });

  it('records a second execution that fails even when the provider reports no tokens', async () => {
    let calls = 0;
    const flaky: RealTransport = {
      async run() {
        calls += 1;
        if (calls === 1) return [{ columns: ['x'], cells: ['T1'] }];
        throw new Error('store closed the connection');
      },
    };
    const quiet: LlmProvider = {
      id: 'quiet',
      model: 'quiet-model',
      async complete(): Promise<LlmResponse> {
        return { text: '{"query":"MATCH (p) RETURN p","kind":"TABLE"}' } as LlmResponse;
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 1, corpus: corpus(), schema: schema(),
      transport: flaky, provider: quiet,
    });
    expect(reading.details[0]?.outcome).toBe('unexecutable');
  });
});

describe('runReal — one verdict per question', () => {
  it('never reports a question as passed in its detail when the majority says it was not', async () => {
    // The first dispatch of this runner wrote the majority into `cases` and the first event into
    // `details`, so a question that passed once in three read `correct: false` beside
    // `outcome: "passed"`. An artifact that disagrees with itself is worse than one that is wrong:
    // every reader takes a different field as the truth.
    let pass = 0;
    const varying: RealTransport = {
      async run() {
        pass += 1;
        const good = Math.floor((pass - 1) / 4) === 0;
        return [{ columns: ['x'], cells: [good ? 'T1' : 'junk'] }];
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 3, corpus: corpus(), schema: schema(),
      transport: varying,
      provider: provider(['{"query":"MATCH (p) RETURN p","kind":"TABLE"}']),
    });
    for (const detail of reading.details) {
      const verdict = reading.cases.find((item) => item.qid === detail.qid);
      expect(detail.outcome === 'passed').toBe(verdict?.correct);
    }
    expect(reading.details[0]).toMatchObject({ passes: 1, outcome: 'failed' });
  });

  it('does not call a minority sample’s statement the question’s statement', async () => {
    // The regression this pins down was found by reading an artifact rather than by running one:
    // `structure` was tallied over the rows the census filtered as not passed, and a few rows said
    // `outcome: "passed"` while carrying the statement of the one sample that failed. The majority's
    // statement was never stored — a pass is recorded as a count — so a reader that took `query` as
    // "what this question was answered with" was reading a minority attempt, and a rewrite measured
    // against it would have been measuring the wrong statement.
    //
    // The failing sample keeps every field it had. What changes is the name it is filed under.
    let pass = 0;
    const varying: RealTransport = {
      async run() {
        pass += 1;
        // Sample 2 of 3 fails for both questions; samples 1 and 3 pass.
        const good = Math.floor((pass - 1) / 4) !== 1;
        return [{ columns: ['x'], cells: [good ? 'T1' : 'junk'] }];
      },
    };
    const reading = await runReal({
      graph: 'nba', arm: 'llm', samples: 3, corpus: corpus(), schema: schema(),
      transport: varying,
      provider: provider(['{"query":"MATCH (p) RETURN p","kind":"TABLE"}']),
    });
    const passed = reading.details.find((detail) => detail.qid === 'nba-1');
    expect(passed?.outcome).toBe('passed');
    expect(passed?.passes).toBe(2);
    expect(passed?.query).toBeUndefined();
    expect(passed?.predictedRows).toBeUndefined();
    expect(passed?.firstFailure?.query).toBe('MATCH (p) RETURN p');
    expect(passed?.firstFailure?.predictedRows).toBe(1);
  });
});

/**
 * The exemplar arm: one change on `llm-link`, and one thing the runner must refuse to fake.
 *
 * The prompt is the whole mechanism here — there is no rewrite, no second call, no store read. So
 * the test that matters is the one that reads the bytes the provider was sent, not the score: a
 * score can move for a reason other than the examples, and the bytes cannot.
 */
  it('records why a question was refused, because a code alone is a count', async () => {
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm-link',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport(),
      provider: provider(['this is not json']),
    });
    const detail = reading.details[0];
    expect(detail?.errorCode).toBe('NL2C_E_INVALID_INPUT');
    // The sentence the pipeline refused with, kept: 28 identical codes with no reason is what made
    // the `CALL { … }` guard invisible until the queries were read by hand.
    expect(detail?.error).toContain('no JSON object');
  });

describe('runReal — the exemplar arm', () => {
  const train = [
    { qid: 't1', graph: 'nba', nl_question: 'which team did player B play for in 1996', gold_cypher: 'MATCH (p:`Player`)-[:`playsFor`]->(t:`Team`) WHERE p.`name` = \'B\' RETURN t.`name`' },
  ];

  function capturing(answers: Readonly<Record<string, string>>): LlmProvider & { prompts: string[] } {
    const prompts: string[] = [];
    return {
      id: 'capturing',
      model: 'scripted-model',
      prompts,
      async complete(request: LlmRequest): Promise<LlmResponse> {
        const transcript = request.messages.map((message) => message.content).join('\n');
        prompts.push(request.messages[0]?.content ?? '');
        const key = Object.keys(answers).find((needle) => transcript.includes(needle)) as string;
        return { text: answers[key] as string, usage: { promptTokens: 10, completionTokens: 5 }, model: 'scripted-model' } as LlmResponse;
      },
    };
  }

  it('shows the retrieved example in the prompt, and still scores against the release', async () => {
    const model = capturing({
      'Which team does A play for?': '{"query":"MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = \'A\' RETURN t.name","kind":"SERIES"}',
      'How many players are there?': '{"query":"MATCH (p:Player) RETURN count(p)","kind":"SCALAR"}',
    });
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm-link-exemplar',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport(),
      provider: model,
      exemplars: buildIndex(parseTrain(train)),
      shots: 1,
    });
    // The score is not this test's subject — the transport answers every question with the same
    // row, so only one of the two can match its released answer. What is asserted is the prompt.
    expect(reading.details.find((detail) => detail.qid === 'nba-1')?.outcome).toBe('passed');
    expect(model.prompts[0]).toContain('Examples (same schema');
    expect(model.prompts[0]).toContain('which team did player B play for in 1996');
    expect(model.prompts[0]).toContain('p.`name` = \'B\'');
    // The reach, recorded on the reading: one of the two questions shares a word with an example.
    // Without this number a null is two different failures wearing one label.
    expect(reading.exemplars).toEqual({ questions: 2, withExamples: 1, perQuestion: 1 });
  });

  it('turns the empty-result arrow probe on only for the arm that names it', async () => {
    const query = "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = 'A' RETURN t.name";
    const reversed = "MATCH (p:Player)<-[:playsFor]-(t:Team) WHERE p.name = 'A' RETURN t.name";
    const model = provider([
      JSON.stringify({ query, kind: 'SERIES' }),
      JSON.stringify({ query: 'MATCH (p:Player) RETURN count(p)', kind: 'SCALAR' }),
    ]);
    const graph: RealTransport = {
      async run(statement: string) {
        if (statement === query) return [];
        if (statement === reversed) return [{ columns: ['x'], cells: ['T1'] }];
        if (statement.includes('count(p)')) return [{ columns: ['x'], cells: [3] }];
        return [];
      },
    };
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm-link-exemplar-mask-resolve-retry-arrow',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: graph,
      provider: model,
      exemplars: buildIndex(parseTrain(train)),
      shots: 1,
    });
    expect(reading.cases.find((item) => item.qid === 'nba-1')?.correct).toBe(true);
    const passed = reading.details.find((detail) => detail.qid === 'nba-1');
    expect(passed?.statement).toBe(reversed);
    expect(passed?.rewrites).toContain('arrow-probe');
  });

  it('refuses to dispatch when the index has no example for this graph, and names the graphs it has', async () => {
    // The released training split covers `art`, `biology`, `soccer` and `terrorist_attack`; the test
    // split is seven other graphs. A same-graph filter therefore reaches nothing, and the first
    // dispatch of this arm ran as llm-link without saying so.
    await expect(runReal({
      graph: 'nba',
      arm: 'llm-link-exemplar',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport(),
      provider: provider(['{"query":"MATCH (p:Player) RETURN count(p)","kind":"SCALAR"}']),
      exemplars: buildIndex(parseTrain([{ qid: 'x', graph: 'soccer', nl_question: 'how many goals were scored', gold_cypher: 'MATCH (g:Goal) RETURN count(g)' }])),
    })).rejects.toThrow(/no example for graph nba.*covers soccer/);
  });

  it('shows a masked example from another graph, and says so above the block', async () => {
    const model = capturing({
      'Which team does A play for?': '{"query":"MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = \'A\' RETURN t.name","kind":"SERIES"}',
      'How many players are there?': '{"query":"MATCH (p:Player) RETURN count(p)","kind":"SCALAR"}',
    });
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm-link-exemplar-mask',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport(),
      provider: model,
      // From `soccer`, which shares no name with `nba` — the only kind of example the released
      // split can offer, and the reason the arm exists.
      exemplars: buildIndex(parseTrain([
        { qid: 's1', graph: 'soccer', nl_question: 'how many players played for the team', gold_cypher: "MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = 'X' RETURN t.name" },
      ])),
      shots: 1,
    });
    const prompt = model.prompts[0] as string;
    // The names are gone and the construction is not: this is the whole claim of the arm. The
    // assertion is the whole Query line, because `Player` legitimately appears in the schema above
    // it — what must not appear is an example that names it.
    expect(prompt).toContain("Query: MATCH (p:N1)-[:R1]->(t:N2) WHERE p.p1 = 'v1' RETURN t.p1");
    // The heading stops claiming the examples are from this schema, and the placeholders are
    // explained in the block rather than left as a trap.
    expect(prompt).not.toContain('same schema');
    expect(prompt).toContain('renamed N1, N2');
    expect(reading.exemplars).toEqual({ questions: 2, withExamples: 2, perQuestion: 1, crossSchema: true });
  });

  it('refuses the arm without an index, rather than running llm-link under a new name', async () => {
    await expect(runReal({
      graph: 'nba',
      arm: 'llm-link-exemplar',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport(),
      provider: provider(['{"query":"MATCH (p:Player) RETURN count(p)","kind":"SCALAR"}']),
    })).rejects.toThrow(/needs an exemplar index/);
  });

  it('refuses a corpus handed to an arm that never reads it, in both directions', () => {
    const base = ['--graph', 'nba', '--corpus', 'c', '--schema', 's', '--out', 'o'];
    expect(() => parseArgs([...base, '--arm', 'llm-link-exemplar'])).toThrow(/needs --train/);
    expect(() => parseArgs([...base, '--arm', 'llm-link', '--train', 't', '--exemplars', '3'])).toThrow(/belong to the exemplar arm/);
    // A count without an index is the other direction: nothing would read it, and a corpus nobody
    // used looks exactly like a corpus that was used.
    expect(() => parseArgs([...base, '--arm', 'llm-link', '--exemplars', '3'])).toThrow(/belong to the exemplar arm/);
    expect(() => parseArgs([...base, '--arm', 'llm-link-exemplar', '--train', 't'])).toThrow(/needs --exemplars/);
    expect(parseArgs([...base, '--arm', 'llm-link-exemplar', '--train', 't', '--exemplars', '3'])).toMatchObject({ train: 't', exemplars: 3 });
    expect(() => parseArgs([...base, '--arm', 'llm-link-exemplar-mask'])).toThrow(/needs --train/);
    expect(parseArgs([...base, '--arm', 'llm-link-exemplar-mask', '--train', 't', '--exemplars', '2']))
      .toMatchObject({ arm: 'llm-link-exemplar-mask', train: 't', exemplars: 2 });
  });

  it('loads the split from disk and prints its census before writing a reading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exemplars-'));
    const trainPath = join(dir, 'train.json');
    writeFileSync(trainPath, JSON.stringify(train));
    writeFileSync(join(dir, 'cases.json'), JSON.stringify(CASES));
    writeFileSync(join(dir, 'schema.json'), JSON.stringify(SCHEMA));
    const out = join(dir, 'reading.json');
    const lines: string[] = [];
    const code = await main(
      ['--graph', 'nba', '--arm', 'llm-link-exemplar', '--samples', '1', '--corpus', join(dir, 'cases.json'), '--schema', join(dir, 'schema.json'), '--out', out, '--train', trainPath, '--exemplars', '1'],
      { LLM_MODEL: 'scripted-model', NEO4J_PASSWORD: 'x' } as NodeJS.ProcessEnv,
      {
        transport: transport(),
        provider: byQuestion({ 'Which team does A play for?': '{"query":"MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = \'A\' RETURN t.name","kind":"SERIES"}', 'How many players are there?': '{"query":"MATCH (p:Player) RETURN count(p)","kind":"SCALAR"}' }),
        log: (line) => lines.push(line),
      },
    );
    expect(code).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('"arm": "llm-link-exemplar"');
  });
});

/**
 * The default arm is read, not written.
 *
 * It was a constant for three rounds while `llm-list` read 71.42% against 67.97% on the same pool,
 * so the two tests below are the whole mechanism: the ledger decides, and a ledger naming an arm
 * this runner cannot dispatch is refused at import rather than at the first question.
 */
describe('defaultArmOf — the ledger decides which arm a dispatch measures', () => {
  const evidence = (arm: string): Record<string, unknown> => ({
    arm, ex: 0.6797, psjs: 0.823, executable: 0.9932,
    commit: '1e47ab17c0ffee0000000000000000000000dead', samples: 3, total: 2348,
  });

  it('reads the committed ledger', () => {
    const path = new URL('../eval/graph/default-arm.json', import.meta.url).pathname;
    const ledger = JSON.parse(readFileSync(path, 'utf8')) as { arm: string; evidence: { shots?: number } };
    expect(REAL_ARMS as readonly string[]).toContain(ledger.arm);
    expect(defaultArmOf(path)).toBe(ledger.arm);
    // The count travels with the arm: a ledger that names one and not the other is quoting a rate
    // without the prompt that produced it.
    expect(defaultConfigOf(path)).toEqual({ arm: ledger.arm, ...(ledger.evidence.shots === undefined ? {} : { shots: ledger.evidence.shots }) });
  });

  it('names a resolve arm that is the promoted arm plus exactly one rewrite', () => {
    // The fit is the only rewrite that can change which entity a name refers to, so its arm has to
    // differ from the promoted one by that rewrite alone — otherwise a paired reading of the two
    // would attribute the fit's effect to whatever else moved with it.
    const promoted = armOptionsOf('llm-link-exemplar-mask');
    expect(REAL_ARMS as readonly string[]).toContain('llm-link-exemplar-mask-resolve');
    expect(armOptionsOf('llm-link-exemplar-mask-resolve')).toEqual({ ...promoted, resolveValues: true });
    // It reads the released split, so it is an exemplar arm and the runner refuses it without one.
    expect(armUsesExemplars('llm-link-exemplar-mask-resolve')).toBe(true);
    expect(armOptionsOf('llm-link-exemplar-mask').resolveValues).toBe(false);
  });

  it('names no example count for a ledger that carries none', () => {
    // Absent rather than zero: an arm that reads no examples has no k, and `0` would read as an arm
    // that was shown an empty block.
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    const path = join(dir, 'default-arm.json');
    writeFileSync(path, JSON.stringify({ arm: 'llm-link', evidence: evidence('llm-link') }));
    expect(defaultConfigOf(path)).toEqual({ arm: 'llm-link' });
  });

  it('refuses a ledger naming an arm this runner cannot dispatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    const path = join(dir, 'default-arm.json');
    // `llm-pruned` is a board arm: it exists in the suite this repository owns and cannot run
    // against a store it does not.
    writeFileSync(path, JSON.stringify({ arm: 'llm-pruned', evidence: evidence('llm-pruned') }));
    expect(() => defaultArmOf(path)).toThrow(/not an arm this runner can dispatch/);
  });
});

describe('runReal — the width of the value evidence', () => {
  /**
   * A transport that answers the value scan with distinct values and every question with one row.
   *
   * The scan is `… RETURN DISTINCT n.<column> AS value LIMIT <limit + 1>`, and it is the only
   * statement in a reading whose row count the store decides rather than the question.
   */
  function scanning(values: readonly string[], only = 'name'): RealTransport {
    return {
      async run(statement: string) {
        if (/RETURN DISTINCT/i.test(statement)) {
          // Only the columns the caller named are wide; the rest answer with one value, because a
          // schema that hoists `name`, `description` and `aliases` would otherwise make all six
          // columns capped and the expectation would be about the schema rather than the rewrite.
          const wide = statement.includes('`' + only + '`');
          return (wide ? values : [values[0] as string]).map((value) => ({ columns: ['value'], cells: [value] }));
        }
        return [{ columns: ['x'], cells: ['T1'] }];
      },
    };
  }

  const ANSWERS = {
    'Which team does A play for?': '{"query":"MATCH (p:Player)-[:playsFor]->(t:Team) WHERE p.name = \'A\' RETURN t.name","kind":"SERIES"}',
    'How many players are there?': '{"query":"MATCH (p:Player) RETURN count(p)","kind":"SCALAR"}',
  };

  it('states the limit the value index was read at, even when no column reached it', async () => {
    // The width is a coordinate, the same way `shots` is: an index read to 5,000 values and one read
    // to 50,000 are two pieces of evidence, and a reading that named neither could not be dispatched
    // again. It is written down even when every column fit, so the field is never an alarm.
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm-link',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: scanning(['a', 'b']),
      provider: byQuestion(ANSWERS),
    });
    expect(reading.valueLimit).toBe(5000);
    expect(reading.cappedColumns).toEqual([]);
  });

  it('names the columns the scan could not finish, because their silence is not evidence', async () => {
    // This is the field whose absence cost round 326 a whole dispatch: the fit ran, refused every
    // constant in the statement, and the artifact said only that the arm was worse.
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm-link',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: scanning(['a', 'b', 'c']),
      provider: byQuestion(ANSWERS),
      valueLimit: 2,
    });
    expect(reading.valueLimit).toBe(2);
    // Sorted, because a set that leaked its insertion order would make two readings of one store
    // differ by how the schema happened to be walked.
    expect(reading.cappedColumns).toEqual(['Player.name', 'Team.name']);
  });

  it('records no width on an arm that builds no index', async () => {
    // `llm` never reads the store's values, so `null` and `[]` would both be claims about an index
    // that does not exist. Absent is the only honest answer, and it is a different fact from
    // "the index was read and nothing was capped".
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: scanning(['a']),
      provider: byQuestion(ANSWERS),
    });
    expect(reading.valueLimit).toBeUndefined();
    expect(reading.cappedColumns).toBeUndefined();
  });
});

describe('runReal — what the endpoint says it billed', () => {
  /** A provider whose usage carries the provider's own prefix-cache accounting. */
  function caching(cachedPromptTokens: number | undefined): LlmProvider {
    return {
      id: 'scripted-caching',
      model: 'scripted-model',
      async complete(_request: LlmRequest): Promise<LlmResponse> {
        return {
          text: '{"query":"MATCH (p:Player) RETURN p.name","kind":"TABLE"}',
          usage: { promptTokens: 900, completionTokens: 80, ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }) },
          model: 'scripted-model',
        } as LlmResponse;
      },
    };
  }

  it('records the prompt tokens the endpoint served from its cache, beside the list price', async () => {
    // `spend.yuan` has always been the list price, because that is the number every earlier reading
    // is quoted in. It is therefore an upper bound, and the bound was unmeasured: on a three-sample
    // arm the second and third prompts are the first prompt again, so most of the prompt column is a
    // cache hit that the bill never saw. Recording the share makes the invoice readable without
    // changing the column the series is comparable on.
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport([['T1']]),
      provider: caching(640),
    });
    expect(reading.spend.promptTokens).toBe(1800);
    expect(reading.spend.cachedPromptTokens).toBe(1280);
    expect(reading.spend.yuan).toBeCloseTo(billOf('deepseek-chat', { promptTokens: 1800, completionTokens: 160 }) as number, 12);
  });

  it('says nothing about a cache the endpoint did not report, which is not the same fact as zero', async () => {
    const reading = await runReal({
      graph: 'nba',
      arm: 'llm',
      samples: 1,
      corpus: corpus(),
      schema: schema(),
      transport: transport([['T1']]),
      provider: caching(undefined),
    });
    expect(reading.spend.promptTokens).toBe(1800);
    expect(reading.spend.cachedPromptTokens).toBeUndefined();
  });
});
