import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine, Runner } from '@agentix-e/nl2charts-core';
import { buildAskMessages, resolvePrompt, SHIPPED_SQL } from '@agentix-e/nl2charts-ai';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';
import { Nl2ChartsError } from '@agentix-e/nl2charts-spec';
import { createDuckDbEngine } from '@agentix-e/nl2charts-node';
import { ASK_TOOL, asSchema, askQuestion, createMcpServer, toolsFor } from '../src/index.js';
import { askToolFor } from '../src/ask.js';

/**
 * `ask_question` is the only tool that needs a model, so every test here supplies one.
 *
 * The provider is a script rather than a replay file: the tool's contract is "what the
 * model wrote, executed, returned", and a script that returns a statement is the smallest
 * thing that produces a real row set from a real engine. The engine is DuckDB, as in the
 * other server tests, so the statement is parsed and run rather than echoed.
 */

let engine: Engine;
let runner: Runner;

beforeAll(async () => {
  engine = await createDuckDbEngine();
  runner = createRunner({ engine, maxRows: 5 });
});

afterAll(async () => {
  await runner.close();
});

/** A provider that answers with a fixed statement, and records what it was asked. */
function scripted(statements: readonly string[]): LlmProvider & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let next = 0;
  return {
    id: 'scripted',
    model: 'scripted-1',
    requests,
    async complete(request: LlmRequest): Promise<LlmResponse> {
      requests.push(request);
      const text = statements[Math.min(next, statements.length - 1)] ?? '';
      next += 1;
      return { text, model: 'scripted-1' };
    },
  };
}

const schema = [
  {
    table: 'greetings',
    columns: [
      { name: 'id', type: 'INTEGER' },
      { name: 'word', type: 'VARCHAR', comment: 'The greeting itself.' },
    ],
  },
];

/**
 * The seed goes through the engine, not the runner.
 *
 * The runner's guard admits read-only statements by design, so a test that seeded through
 * it would be testing the guard rather than the tool. The engine is the same connection the
 * runner reads from, which is what makes the rows visible to the statement under test.
 */
async function seed(): Promise<void> {
  await engine.run('DROP TABLE IF EXISTS greetings');
  await engine.run('CREATE TABLE greetings (id INTEGER, word VARCHAR)');
  await engine.run("INSERT INTO greetings VALUES (1, 'hello'), (2, 'goodbye')");
}

describe('the tool list', () => {
  it('does not advertise a tool the deployment cannot answer', () => {
    const tools = toolsFor({ runner });
    expect(tools.map((tool) => tool.name)).not.toContain('ask_question');
  });

  it('lists ask_question second when an endpoint is configured', () => {
    const tools = toolsFor({ runner, ask: { provider: scripted(['SELECT 1']) } });
    expect(tools.map((tool) => tool.name)).toEqual([
      'run_sql',
      'ask_question',
      'engine_info',
      'query_metric',
      'explain_metric',
      'describe_model',
    ]);
  });

  it('serves the same list from tools/list as it dispatches', async () => {
    const server = createMcpServer({ runner, ask: { provider: scripted(['SELECT 1']) } });
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((response?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name)).toEqual(
      toolsFor({ runner, ask: { provider: scripted(['SELECT 1']) } }).map((tool) => tool.name),
    );
  });

  it('refuses a call to a tool it did not list', async () => {
    const server = createMcpServer({ runner });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'hi', schema } },
    });
    expect(response?.error?.code).toBe(-32602);
    expect(response?.error?.message).toContain('configured endpoint');
  });
});

describe('asking a question', () => {
  it('generates, executes and returns the statement with its rows', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id']);
    const server = createMcpServer({ runner, ask: { provider } });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'list the greetings', schema } },
    });
    const payload = JSON.parse((response?.result as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>;
    expect(payload.sql).toBe('SELECT word FROM greetings ORDER BY id');
    expect(payload.rows).toEqual([{ word: 'hello' }, { word: 'goodbye' }]);
    expect(payload.rowCount).toBe(2);
    expect(payload.attempts).toBe(1);
    expect(payload.question).toBe('list the greetings');
  });

  it('clamps the preview to the runner cap without rewriting the statement', async () => {
    await seed();
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(['SELECT word FROM greetings ORDER BY id']) } },
      { question: 'list the greetings', schema, preview: 500 },
    )) as Record<string, unknown>;
    // The runner is capped at five rows; two exist, so the clamp is invisible in the count
    // and visible in the statement, which still carries no limit of its own.
    expect(payload.sql).toBe('SELECT word FROM greetings ORDER BY id');
    expect(payload.rowCount).toBe(2);
  });

  it('repairs a statement the engine refuses, and says it took two attempts', async () => {
    await seed();
    const provider = scripted(['SELECT nope FROM greetings', 'SELECT word FROM greetings ORDER BY id']);
    const payload = (await askQuestion(
      { runner, ask: { provider, maxRepairs: 2 } },
      { question: 'list the greetings', schema },
    )) as Record<string, unknown>;
    expect(payload.sql).toBe('SELECT word FROM greetings ORDER BY id');
    expect(payload.attempts).toBe(2);
    expect((payload.failures as string[]).length).toBe(1);
  });

  it('ships the recipe repair budget of zero, so a refusal is reported instead of re-asked', async () => {
    await seed();
    const provider = scripted(['SELECT nope FROM greetings', 'SELECT word FROM greetings ORDER BY id']);
    const payload = (await askQuestion(
      { runner, ask: { provider } },
      { question: 'list the greetings', schema },
    )) as { code?: number; message?: string };
    // `macsql-prompt` was measured at repairs: 0 and the repair turn was not adopted; omitting
    // `maxRepairs` used to leave the pipeline's untested default of 3 in force.
    expect(payload.code).toBe(-32000);
    expect(payload.message ?? '').toContain('NL2C_E_');
    expect(provider.requests).toHaveLength(1);
  });

  it('describes the refusal rather than an unmeasured repair turn', () => {
    for (const description of [
      ASK_TOOL.description,
      askToolFor(true).description,
      toolsFor({ runner, ask: { provider: scripted(['SELECT 1']) } })
        .find((tool) => tool.name === 'ask_question')?.description ?? '',
    ]) {
      expect(description).not.toContain('repaired once');
      expect(description).toContain('refuses is reported with the engine');
    }
  });

  it('passes the caller dialect and evidence into the prompt the model sees', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id']);
    await askQuestion(
      { runner, ask: { provider } },
      { question: 'list the greetings', schema, evidence: 'A greeting is a word said on arrival.', dialect: 'SQLite' },
    );
    const system = provider.requests[0]?.messages[0]?.content ?? '';
    expect(system).toContain('A greeting is a word said on arrival.');
    expect(system).toContain('SQLite');
  });

  it('falls back to the runner dialect when the caller names none', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id']);
    await askQuestion({ runner, ask: { provider } }, { question: 'list the greetings', schema });
    expect(provider.requests[0]?.messages[0]?.content ?? '').toContain(runner.capabilities.dialect);
  });

  it('sends the prompt the benchmark priced, and says which one it sent', async () => {
    /**
     * The whole point of the recipe: the product's prompt is the arm's prompt, not a prompt built
     * here field by field. The comparison is against `resolvePrompt(SHIPPED_SQL, …)` rendered by
     * the same builder, and it is on the *messages* rather than on the options — an option that
     * renders to the same text is the same prompt, and the text is what the model reads.
     *
     * The dialect is the runner's spelling (`sqlite`) because that is what a deployment passes.
     */
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id']);
    const payload = (await askQuestion(
      { runner, ask: { provider } },
      { question: 'list the greetings', schema, dialect: 'sqlite', evidence: 'A greeting is a word said on arrival.' },
    )) as Record<string, unknown>;
    expect(payload.promptRecipe).toBe('shipped-sql');
    expect(payload.promptFallback).toBeUndefined();
    const shipped = buildAskMessages({
      question: 'list the greetings',
      schema: asSchema(schema) as never,
      prompt: resolvePrompt(SHIPPED_SQL, { dialect: 'sqlite', evidence: 'A greeting is a word said on arrival.' }),
      linking: SHIPPED_SQL.linking,
    });
    expect(provider.requests[0]?.messages).toEqual(shipped.messages);
    // And the skeleton is the template's, not the assembled one's: this is what the equality above
    // would still hold if a future edit changed both sides the same way.
    expect(provider.requests[0]?.messages[0]?.content).toContain('【Constraints】');
    expect(provider.requests[0]?.messages[1]?.content).toBe('Use the schema above.\nlist the greetings');
  });

  it('names the recipe it fell back to when the dialect is not the one the template states', async () => {
    // The runner here is DuckDB, and no shipped prompt but the assembled one can state that. What
    // must not happen is a silent substitution: the payload says which prompt answered and which
    // one it left, so an accuracy comparison between two deployments can see the change.
    await seed();
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(['SELECT word FROM greetings ORDER BY id']) } },
      { question: 'list the greetings', schema },
    )) as Record<string, unknown>;
    expect(payload.promptRecipe).toBe('assembled');
    expect(payload.promptFallback).toBe('shipped-sql');
  });

  it('reports a provider failure as a tool error, not a crash', async () => {
    const provider: LlmProvider = {
      id: 'broken',
      model: 'broken-1',
      async complete(): Promise<LlmResponse> {
        throw new Error('endpoint is down');
      },
    };
    const payload = await askQuestion({ runner, ask: { provider } }, { question: 'list', schema });
    expect(payload).toMatchObject({ code: -32000, message: 'endpoint is down' });
  });
});

describe('argument validation', () => {
  it('refuses a question that is missing or blank', async () => {
    const context = { runner, ask: { provider: scripted(['SELECT 1']) } };
    expect(await askQuestion(context, { schema })).toMatchObject({ code: -32602 });
    expect(await askQuestion(context, { question: '   ', schema })).toMatchObject({ code: -32602 });
  });

  it('refuses a schema that names no table', async () => {
    const context = { runner, ask: { provider: scripted(['SELECT 1']) } };
    expect(await askQuestion(context, { question: 'q', schema: [] })).toMatchObject({ code: -32602 });
    expect(await askQuestion(context, { question: 'q' })).toMatchObject({ code: -32602 });
  });

  it('refuses a table with no columns, because an empty card invites invented ones', async () => {
    const context = { runner, ask: { provider: scripted(['SELECT 1']) } };
    const payload = await askQuestion(context, { question: 'q', schema: [{ table: 't', columns: [] }] });
    expect(payload).toMatchObject({ code: -32602 });
    expect((payload as { message: string }).message).toContain('at least one column');
  });

  it('refuses a preview below one row', async () => {
    const context = { runner, ask: { provider: scripted(['SELECT 1']) } };
    expect(await askQuestion(context, { question: 'q', schema, preview: 0 })).toMatchObject({ code: -32602 });
  });

  it('keeps the optional parts of a column and drops the ones of the wrong type', () => {
    const parsed = asSchema([
      {
        table: 't',
        columns: [{ name: 'c', type: 'TEXT', comment: 'why', samples: ['a', 7], aliases: ['d'] }],
        foreignKeys: ['t.id = u.id', 3],
      },
    ]);
    expect(parsed).toEqual([
      { table: 't', columns: [{ name: 'c', type: 'TEXT', comment: 'why', samples: ['a'], aliases: ['d'] }], foreignKeys: ['t.id = u.id'] },
    ]);
  });
});

describe('the schema is validated rather than trusted', () => {
  it('refuses a schema whose entries are not objects', () => {
    expect(asSchema(['orders'])).toMatchObject({ code: -32602 });
    expect(asSchema([null])).toMatchObject({ code: -32602 });
  });

  it('refuses a table with no name, and one whose name is empty', () => {
    expect(asSchema([{ columns: [{ name: 'c', type: 'TEXT' }] }])).toMatchObject({ code: -32602 });
    expect(asSchema([{ table: '', columns: [{ name: 'c', type: 'TEXT' }] }])).toMatchObject({ code: -32602 });
  });

  it('refuses columns that are not a list, and entries that are not columns', () => {
    expect(asSchema([{ table: 't', columns: 'id INTEGER' }])).toMatchObject({ code: -32602 });
    expect(asSchema([{ table: 't', columns: [{ name: 'id' }] }])).toMatchObject({ code: -32602 });
    expect(asSchema([{ table: 't', columns: [null] }])).toMatchObject({ code: -32602 });
  });

  it('drops foreign keys that are not strings, and keeps the table', () => {
    expect(asSchema([{ table: 't', columns: [{ name: 'c', type: 'TEXT' }], foreignKeys: [1, 2] }])).toEqual([
      { table: 't', columns: [{ name: 'c', type: 'TEXT' }], foreignKeys: [] },
    ]);
  });
});

describe('a numeric aggregate the schema cannot support', () => {
  it('refuses AVG over a text column before executing it, and does not call the model again', async () => {
    await seed();
    const provider = scripted(['SELECT AVG(word) AS average FROM greetings']);
    const payload = await askQuestion(
      { runner, ask: { provider } },
      { question: 'what is the average greeting?', schema },
    );
    expect(payload).toMatchObject({ code: -32000 });
    const failure = payload as { message: string; data?: Record<string, unknown> };
    expect(failure.message).toContain('NL2C_E_GUARD_REJECTED');
    expect(failure.message).toContain('AVG(word)');
    expect(failure.message).toContain('VARCHAR');
    expect(failure.data).toMatchObject({
      reason: 'non-numeric-aggregate',
      function: 'avg',
      table: 'greetings',
      column: 'word',
      type: 'VARCHAR',
    });
    expect(provider.requests).toHaveLength(1);
  });

  it('still executes a numeric aggregate on a numeric column', async () => {
    await seed();
    const provider = scripted(['SELECT AVG(id) AS average FROM greetings']);
    const payload = await askQuestion(
      { runner, ask: { provider } },
      { question: 'what is the average id?', schema },
    );
    expect('code' in payload).toBe(false);
    expect((payload as { rows: { average: number }[] }).rows[0]?.average).toBe(1.5);
  });
});

describe('a contract error keeps its code', () => {
  it('reports an NL2C_E_ code as a tool error that names it', async () => {
    const provider: LlmProvider = {
      id: 'refusing',
      model: 'refusing-1',
      async complete(): Promise<LlmResponse> {
        throw new Nl2ChartsError('NL2C_E_LLM_REJECTED', 'the endpoint refused the request');
      },
    };
    const payload = await askQuestion({ runner, ask: { provider } }, { question: 'list', schema });
    expect(payload).toMatchObject({ code: -32000 });
    expect((payload as { message: string }).message).toContain('NL2C_E_LLM_REJECTED');
  });
});

describe('the hint the server sends', () => {
  /** The user turn's first line, which is where the linker's hint is printed. */
  const hintOf = (request: LlmRequest): string => {
    const user = request.messages.find((message) => message.role === 'user');
    return (user?.content ?? '').split('\n')[0] ?? '';
  };

  it('does not read the caller evidence unless the deployment asked for it', async () => {
    // The default. A server whose hint started reading `evidence` because a caller supplied it
    // would answer one question two different ways depending on a switch nobody flipped.
    const provider = scripted(['SELECT count(*) FROM greetings']);
    await askQuestion(
      { runner, ask: { provider } },
      { question: 'How many rows are there?', schema, evidence: 'The word column holds the greeting.' },
    );
    expect(hintOf(provider.requests[0] as LlmRequest)).toBe('No column matched; use the schema above.');
  });

  it('names a column the evidence mentions when the deployment turned it on', async () => {
    const provider = scripted(['SELECT count(*) FROM greetings']);
    await askQuestion(
      { runner, ask: { provider, linkEvidence: true } },
      { question: 'How many rows are there?', schema, evidence: 'The word column holds the greeting.' },
    );
    expect(hintOf(provider.requests[0] as LlmRequest)).toContain('greetings.word');
  });

  it('behaves as before when the switch is on and the request carries no evidence', async () => {
    const provider = scripted(['SELECT count(*) FROM greetings']);
    await askQuestion({ runner, ask: { provider, linkEvidence: true } }, { question: 'How many rows are there?', schema });
    expect(hintOf(provider.requests[0] as LlmRequest)).toBe('No column matched; use the schema above.');
  });
});

/**
 * The free rewrite, as the tool reports it.
 *
 * DuckDB is the engine these tests run on and that is the point: it sorts an unknown value *last*
 * ascending, the opposite of SQLite, so a rewrite written for SQLite applied here would move the
 * unknown values to the front of a question asking for a minimum — the engine-level bug the rule
 * exists to remove. Both directions are driven through the real engine, so the statement the rewrite
 * produces is also shown to parse.
 */
describe('the sort key the tool guarded, and the engine that decided it', () => {
  it('leaves an ascending cap alone on an engine that already sorts unknown values last', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id ASC LIMIT 1']);
    const server = createMcpServer({ runner, ask: { provider } });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'which greeting comes first by id', schema } },
    });
    const payload = JSON.parse((response?.result as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>;
    expect(payload.sql).toBe('SELECT word FROM greetings ORDER BY id ASC LIMIT 1');
    expect(payload.nullOrderGuarded).toBeUndefined();
  });

  it('guards a descending cap on the same engine, and the guarded statement still runs', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id DESC LIMIT 1']);
    const server = createMcpServer({ runner, ask: { provider } });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'ask_question', arguments: { question: 'which greeting comes last by id', schema } },
    });
    const payload = JSON.parse((response?.result as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>;
    expect(payload.sql).toBe('SELECT word FROM greetings ORDER BY id IS NULL, id DESC LIMIT 1');
    expect(payload.nullOrderGuarded).toBe('id');
    // The rewrite is not decoration: the row the question asked for is the one that comes back.
    expect(payload.rows).toEqual([{ word: 'goodbye' }]);
  });
});

describe('the rule the data proves, on the caller\'s own database', () => {
  /**
   * `groundLiterals` was priced twice on BIRD before it was shipped — 14 repairs and no losses on
   * dev, then 7 and none through the gated form — and until this round it was reachable only from
   * the harness. These tests are the product path: a real engine, a real schema, a scripted model
   * that spells a stored value in the wrong case, and the row that comes back because the column
   * was asked what it stores.
   *
   * The seed is the fixture, not the answer: `greetings` stores `Hello`, the model writes `'hello'`,
   * and DuckDB compares those as different strings.
   */
  beforeAll(async () => {
    await engine.run('DROP TABLE IF EXISTS greetings');
    await engine.run('CREATE TABLE greetings (id INTEGER, word VARCHAR)');
    await engine.run("INSERT INTO greetings VALUES (1, 'Hello'), (2, 'goodbye')");
  });

  it('repairs a literal the column spells differently, and says it did', async () => {
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(["SELECT id, word FROM greetings WHERE word = 'hello'"]) } },
      { question: 'which greeting has id 1', schema },
    )) as Record<string, unknown>;
    // The statement that ran is the repaired one, and the rows are the proof that it ran: the
    // model's spelling matches nothing in this table.
    expect(payload.sql).toContain("word = 'Hello'");
    expect(payload.rows).toEqual([{ id: 1, word: 'Hello' }]);
    expect(payload.grounding).toEqual({ substitutions: 1, refused: 0 });
  });

  it('reports a literal the column does not contain as refused rather than repairing it', async () => {
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(["SELECT id FROM greetings WHERE word = 'salut'"]) } },
      { question: 'which greeting is salut', schema },
    )) as Record<string, unknown>;
    expect(payload.sql).toContain("word = 'salut'");
    expect(payload.rows).toEqual([]);
    expect(payload.grounding).toEqual({ substitutions: 0, refused: 1 });
  });

  it('takes the default from the ledger rather than from a literal in this file', async () => {
    // The switch the caller does not set is the one the product decides, and it is decided in
    // `SHIPPED_EDITS` — with the reading that put the edit there — rather than by a `true` in the
    // tool. Asking for it explicitly has to mean the same thing, or the default would be a third
    // behaviour nobody documented: this call and the one above it pass through the same reader.
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(["SELECT id, word FROM greetings WHERE word = 'hello'"]), readDomains: true } },
      { question: 'which greeting has id 1', schema },
    )) as Record<string, unknown>;
    expect(payload.sql).toContain("word = 'Hello'");
    expect(payload.grounding).toEqual({ substitutions: 1, refused: 0 });
  });

  it('runs the statement as written when the rule is switched off, and reports nothing', async () => {
    // The control, and the reason the switch exists: without it every reading of this tool is a
    // reading of the rule plus the prompt, and a deployment cannot measure its own corpus.
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(["SELECT id, word FROM greetings WHERE word = 'hello'"]), readDomains: false } },
      { question: 'which greeting has id 1', schema },
    )) as Record<string, unknown>;
    expect(payload.sql).toContain("word = 'hello'");
    expect(payload.rows).toEqual([]);
    expect(payload).not.toHaveProperty('grounding');
  });

  it('refuses a domain too large to be a domain, instead of narrowing it', async () => {
    // 1,001 distinct codes, and a model that spelled one of them in the wrong case. A reader that
    // used the first thousand would find `C7`'s spelling and repair — on the strength of a set it
    // never finished reading. The rule's licence is the set, so an unfinished read is refused and
    // the statement runs as written.
    await engine.run('DROP TABLE IF EXISTS codes');
    await engine.run('CREATE TABLE codes (id INTEGER, code VARCHAR)');
    await engine.run("INSERT INTO codes SELECT i, 'c' || i FROM range(1, 1002) t(i)");
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(["SELECT id FROM codes WHERE code = 'C7'"]) } },
      { question: 'which code is C7', schema },
    )) as Record<string, unknown>;
    expect(payload.sql).toContain("code = 'C7'");
    expect(payload.rows).toEqual([]);
    expect(payload.grounding).toEqual({ substitutions: 0, refused: 1 });
  });

  it('answers anyway when the domain read itself fails', async () => {
    // A read is a query, and a query can fail. The rule then has nothing to compare against and
    // says so; what it must not do is take down a question the runner could still answer.
    const brittle = {
      ...runner,
      sql: (text: string, options?: { readonly limit?: number }) =>
        text.includes('select distinct') ? Promise.reject(new Error('catalog is locked')) : runner.sql(text, options),
    };
    const payload = (await askQuestion(
      { runner: brittle, ask: { provider: scripted(["SELECT id FROM greetings WHERE word = 'hello'"]) } },
      { question: 'which greeting has id 1', schema },
    )) as Record<string, unknown>;
    expect(payload.sql).toContain("word = 'hello'");
    expect(payload.rows).toEqual([]);
    expect(payload.grounding).toEqual({ substitutions: 0, refused: 1 });
  });

  it('resolves a qualifier written as the table name rather than as an alias', async () => {
    // `greetings.word` and `g.word` are the same column, and the reader resolves both: a product
    // that only understood aliases would silently stop repairing every statement that qualifies by
    // table, which is most of what a model writes when a statement reads one table.
    const payload = (await askQuestion(
      { runner, ask: { provider: scripted(["SELECT id FROM greetings WHERE greetings.word = 'hello'"]) } },
      { question: 'which greeting has id 1', schema },
    )) as Record<string, unknown>;
    expect(payload.grounding).toEqual({ substitutions: 1, refused: 0 });
    expect(payload.rows).toEqual([{ id: 1 }]);
  });
});

/**
 * The schema the server read for itself.
 *
 * A host with a database has the catalog before a client says anything, so the tool that asks a
 * question should not also require the client to know the tables. The interesting part is not that
 * it works — it is which schema answered when both exist, because an override that merged would
 * answer about tables the caller was trying to leave out and nothing in the payload would say so.
 */
describe('a catalog the host read', () => {
  const catalog = [{ table: 'greetings', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'word', type: 'VARCHAR' }] }];

  it('makes the schema argument optional, and the tool says where it came from', () => {
    const withCatalog = toolsFor({ runner, ask: { provider: scripted(['SELECT 1']), schema: catalog } });
    const definition = withCatalog.find((tool) => tool.name === 'ask_question');
    expect(definition?.inputSchema['required']).toEqual(['question']);
    expect(definition?.description).toContain('read from the database');
    // The deployment without a catalog keeps the requirement, from the same builder: one description
    // of one tool, parameterised by the one fact that differs.
    expect(ASK_TOOL.inputSchema['required']).toEqual(['question', 'schema']);
    expect(ASK_TOOL.description).not.toContain('read from the database');
  });

  it('answers without a schema argument, and names the server as the source', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id']);
    const payload = (await askQuestion(
      { runner, ask: { provider, schema: catalog } },
      { question: 'list the greetings' },
    )) as Record<string, unknown>;
    expect(payload.rows).toEqual([{ word: 'hello' }, { word: 'goodbye' }]);
    expect(payload.schemaSource).toBe('server');
    expect(payload.schemaTables).toBe(1);
    // The table reached the model, which is the only thing "the server read a catalog" can mean.
    expect(provider.requests[0]?.messages[1]?.content ?? provider.requests[0]?.messages[0]?.content ?? '')
      .toContain('greetings');
  });

  it('uses the caller’s schema instead when one is supplied, and says so', async () => {
    await seed();
    const provider = scripted(['SELECT word FROM greetings ORDER BY id']);
    const payload = (await askQuestion(
      { runner, ask: { provider, schema: catalog } },
      { question: 'list the greetings', schema: [{ table: 'only_mine', columns: [{ name: 'x', type: 'INTEGER' }] }] },
    )) as Record<string, unknown>;
    expect(payload.schemaSource).toBe('caller');
    expect(payload.schemaTables).toBe(1);
    const card = provider.requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(card).toContain('only_mine(x INTEGER)');
    // Not merged: the catalog's table is absent from the schema the model was shown. Compared by its
    // declaration and not by the bare word, because the question itself says "greetings".
    expect(card).not.toContain('greetings(');
  });

  it('refuses an empty array from the caller rather than falling back to the catalog', async () => {
    const payload = await askQuestion(
      { runner, ask: { provider: scripted(['SELECT 1']), schema: catalog } },
      { question: 'list the greetings', schema: [] },
    );
    // Silently using the server's hundred tables because the caller sent none is an answer to a
    // different question, and the payload would report a source the caller never chose.
    expect(payload).toMatchObject({ code: -32602 });
    expect((payload as { message: string }).message).toContain('at least one table');
  });

  it('says the catalog held nothing when that is why it cannot answer', async () => {
    const payload = await askQuestion(
      { runner, ask: { provider: scripted(['SELECT 1']), schema: [] } },
      { question: 'list the greetings' },
    );
    // A host whose catalog read found no tables is a real deployment, and its refusal names the
    // reason instead of telling the caller to pass a schema it may not have.
    expect((payload as { message: string }).message).toContain('read no tables');
  });
});
