import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import type { Engine } from '@agentix-e/nl2charts-core';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { KEY_ENV, askOptionsFor, endpointOf } from '../src/ask.js';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';

/**
 * The two decisions a `--llm` flag makes, and the schema that follows from a database.
 *
 * The flag is the consent to spend money and the environment holds the key, so the interesting cases
 * are the ones where one is present and the other is not — those are the command lines that would
 * otherwise open a database, list a tool, and discover the gap on the first question.
 */

const directory = mkdtempSync(join(tmpdir(), 'nl2charts-cli-ask-'));
const file = join(directory, 'catalog.sqlite');
const writer = new DatabaseSync(file);
writer.exec(`
  create table customers (id integer primary key, name text not null);
  create table orders (id integer primary key, customer_id integer references customers(id), total real);
`);
writer.close();

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('the endpoint flags', () => {
  it('is off when --llm is absent, even with a key in the environment', () => {
    // The invoice case: an environment that happens to hold a key must not turn a `run_sql` session
    // into one that also offers a paid tool.
    expect(endpointOf({}, { DEEPSEEK_API_KEY: 'sk-live' })).toEqual({ kind: 'none' });
    expect(endpointOf({ llm: '  ' }, { DEEPSEEK_API_KEY: 'sk-live' })).toEqual({ kind: 'none' });
  });

  it('refuses an endpoint with no model, because there is no default model', () => {
    const choice = endpointOf({ llm: 'https://api.deepseek.com/v1' }, { DEEPSEEK_API_KEY: 'sk-live' });
    expect(choice.kind).toBe('refused');
    expect(choice.kind === 'refused' && choice.reason).toContain('--llm needs --model');
  });

  it('refuses an endpoint with no key, and names every variable it would have read', () => {
    const choice = endpointOf({ llm: 'http://127.0.0.1:8080/v1', model: 'm' }, {});
    expect(choice.kind).toBe('refused');
    const reason = choice.kind === 'refused' ? choice.reason : '';
    for (const name of KEY_ENV) expect(reason).toContain(name);
  });

  it('takes the first key that is set, in the declared order', () => {
    const choice = endpointOf(
      { llm: ' http://127.0.0.1:8080/v1 ', model: ' m ' },
      { ZHIPU_API_KEY: 'z', DEEPSEEK_API_KEY: 'd', NL2CHARTS_API_KEY: 'n' },
    );
    // Trimmed, because a base URL with a trailing space is a URL that fails at the transport layer
    // with a message about DNS rather than about the flag.
    expect(choice).toEqual({
      kind: 'ready',
      endpoint: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'm', apiKey: 'n' },
    });
    const second = endpointOf({ llm: 'http://x/v1', model: 'm' }, { DEEPSEEK_API_KEY: 'd', ZHIPU_API_KEY: 'z' });
    expect(second.kind === 'ready' && second.endpoint.apiKey).toBe('d');
  });
});

describe('the schema a host reads for the tool', () => {
  it('arrives as the server’s tables, with the joins the catalog states', async () => {
    const engine = await createSqliteEngine({ path: file });
    const runner = createRunner({ engine });
    const provider: LlmProvider = { id: 'unused', model: 'unused', complete: async () => ({ text: '', model: 'unused' }) };
    try {
      const resolved = await askOptionsFor(runner, { baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' }, () => provider);
      expect('ask' in resolved).toBe(true);
      const ask = 'ask' in resolved ? resolved.ask : undefined;
      expect(ask?.provider).toBe(provider);
      expect(ask?.schema?.map((table) => table.table)).toEqual(['customers', 'orders']);
      expect(ask?.schema?.find((table) => table.table === 'orders')?.foreignKeys).toEqual([
        'orders.customer_id = customers.id',
      ]);
      // Absent means the server applies the shipped recipe's budget; an explicit value is carried.
      expect(ask?.maxRepairs).toBeUndefined();
      const overridden = await askOptionsFor(
        runner,
        { baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' },
        () => provider,
        2,
      );
      expect('ask' in overridden && overridden.ask.maxRepairs).toBe(2);
    } finally {
      await runner.close();
    }
  });

  it('is an error value rather than a throw when the catalog cannot be read', async () => {
    // A dialect this reader does not know: the server must still start, so the failure travels as a
    // value the host can report and continue from.
    const engine = {
      id: 'warehouse',
      dialect: 'snowflake',
      streaming: false,
      run: async () => ({ columns: [], rows: [] }),
      close: async () => {},
    } as unknown as Engine;
    const runner = createRunner({ engine });
    try {
      const resolved = await askOptionsFor(runner, { baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' });
      expect('error' in resolved && resolved.error).toContain('no catalog query for dialect "snowflake"');
    } finally {
      await runner.close();
    }
  });

  it('reads an empty database as an empty catalog, which the host reports', async () => {
    const empty = join(directory, 'empty.sqlite');
    new DatabaseSync(empty).close();
    const engine = await createSqliteEngine({ path: empty });
    const runner = createRunner({ engine });
    try {
      const resolved = await askOptionsFor(runner, { baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' });
      expect('ask' in resolved && resolved.ask.schema).toEqual([]);
    } finally {
      await runner.close();
    }
  });
});
