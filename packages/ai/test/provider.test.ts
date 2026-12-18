import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { cachedTokensOf, createHttpProvider, reasoningTokensOf, turnTemperature, withCallCounter } from '../src/provider.js';

let server: Server;
let baseUrl: string;
let lastBody: Record<string, unknown> = {};
let lastAuth: string | undefined;
/** Requests the server actually received on the refusal path, for the no-retry assertion. */
let hits = 0;

function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const instance = createServer(handler);
    instance.listen(0, '127.0.0.1', () => {
      const address = instance.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server: instance, url: `http://127.0.0.1:${port}/v1` });
    });
  });
}

beforeAll(async () => {
  const started = await listen((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      lastBody = JSON.parse(body) as Record<string, unknown>;
      lastAuth = request.headers.authorization;
      const url = request.url ?? '';
      if (url.includes('/slow')) {
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ model: 'slow', choices: [{ message: { content: 'late' } }] }));
        }, 300);
        return;
      }
      if (url.includes('/refuse400')) {
        hits += 1;
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: {
              message: "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
              type: 'invalid_request_error',
              code: 'unsupported_value',
            },
          }),
        );
        return;
      }
      if (url.includes('/refuse401')) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end('{"error":"invalid api key"}');
        return;
      }
      if (url.includes('/refuse403')) {
        response.writeHead(403, { 'content-type': 'text/html' });
        response.end('<html>\n  <body>Forbidden</body>\n</html>');
        return;
      }
      if (url.includes('/refuse404')) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end();
        return;
      }
      if (url.includes('/refuseblank')) {
        response.writeHead(418, { 'content-type': 'application/json' });
        response.end('   \n  ');
        return;
      }
      if (url.includes('/refusewhite')) {
        // A gateway that answers with the shape but no sentence: the reason exists and is empty.
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end('{"error":{"message":"   "}}');
        return;
      }
      if (url.includes('/nullbody')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('null');
        return;
      }
      if (url.includes('/scalarbody')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('42');
        return;
      }
      if (url.includes('/refuselong')) {
        response.writeHead(422, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ message: 'x'.repeat(400) }));
        return;
      }
      if (url.includes('/boom')) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{"message":"upstream exploded"}');
        return;
      }
      if (url.includes('/gatewaytimeout')) {
        response.writeHead(408, { 'content-type': 'text/plain' });
        response.end('slow down');
        return;
      }
      if (url.includes('/error')) {
        response.writeHead(429, { 'content-type': 'application/json' });
        response.end('{"error":"quota"}');
        return;
      }
      if (url.includes('/garbage')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('not-json');
        return;
      }
      if (url.includes('/weird')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 'abc', completion_tokens: 'def' } }));
        return;
      }
      if (url.includes('/empty')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model: 'm', choices: [{ message: {} }] }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: 'test-model',
          choices: [{ message: { content: 'SELECT 1' } }],
          usage: { prompt_tokens: 11, completion_tokens: 3 },
        }),
      );
    });
  });
  server = started.server;
  baseUrl = started.url;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('http provider', () => {
  it('calls an OpenAI-compatible endpoint and returns usage', async () => {
    const provider = createHttpProvider({ baseUrl, apiKey: 'secret', model: 'test-model' });
    const response = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response).toEqual({
      text: 'SELECT 1',
      model: 'test-model',
      usage: { promptTokens: 11, completionTokens: 3 },
    });
    expect(lastAuth).toBe('Bearer secret');
    expect(lastBody).toMatchObject({ model: 'test-model', temperature: 0 });
    // The answer cap is sent on a chat family too, from the declared ceiling. It used to be sent
    // only to a reasoning endpoint, and the consequence was measured: `deepseek-v4-pro` answered
    // one Mini-Dev question with 21,932 completion tokens and no statement, because nothing in
    // the request named a cap and the endpoint applied its own. The field documents itself as the
    // number the pipeline chooses — a number the pipeline never sent is a declaration.
    expect(lastBody.max_tokens).toBe(4096);
    expect(lastBody).not.toHaveProperty('response_format');
  });

  it('forwards max tokens, json mode and a custom temperature', async () => {
    const provider = createHttpProvider({ baseUrl, model: 'test-model' });
    await provider.complete({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 64, json: true, temperature: 0.2 });
    expect(lastBody).toMatchObject({ max_tokens: 64, response_format: { type: 'json_object' }, temperature: 0.2 });
    expect(lastBody).not.toHaveProperty('authorization');
  });

  it('maps an http error to LLM_UNAVAILABLE with the status', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/error`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE' && error.details.status === 429,
    );
  });

  it('quotes what a failing endpoint said about itself, on a status it also retried', async () => {
    // A 429 is a quota, a concurrency limit or a model this key may not use, and the status alone
    // cannot tell them apart. The first production run of the chart judge printed "llm returned 429"
    // and nothing else, which sent its reader to look at the wrong half of the deployment.
    const limited = createHttpProvider({ baseUrl: `${baseUrl}/error`, model: 'm' });
    await expect(limited.complete({ messages: [] })).rejects.toThrow(/429: quota/);
    const boom = createHttpProvider({ baseUrl: `${baseUrl}/boom`, model: 'm' });
    await expect(boom.complete({ messages: [] })).rejects.toThrow(/500: upstream exploded/);
  });

  it('rejects a non-json body', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/garbage`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_INVALID_RESPONSE',
    );
  });

  it('rejects a response without content', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/empty`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_INVALID_RESPONSE',
    );
  });

  it('times out a slow endpoint', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/slow`, model: 'm', timeoutMs: 20 });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
  });

  it('honours an already-aborted caller signal', async () => {
    const provider = createHttpProvider({ baseUrl, model: 'm' });
    const controller = new AbortController();
    controller.abort();
    await expect(provider.complete({ messages: [] }, { signal: controller.signal })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
  });

  it('falls back to the configured model and zero tokens when usage is unusable', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/weird`, model: 'fallback-model' });
    const response = await provider.complete({ messages: [] });
    expect(response.model).toBe('fallback-model');
    expect(response.usage).toEqual({ promptTokens: 0, completionTokens: 0 });
  });

  it('aborts an in-flight call when the caller aborts', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/slow`, model: 'm', timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = provider.complete({ messages: [] }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
  });

  it('maps a connection failure to LLM_UNAVAILABLE', async () => {
    const provider = createHttpProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', timeoutMs: 500 });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE',
    );
  });
});

describe('retrying a rate-limited call', () => {
  const body = (): Response =>
    new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'SELECT 1' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const scripted = (statuses: number[], headers: Record<string, string> = {}): { fetchImpl: typeof fetch; calls: number[] } => {
    const calls: number[] = [];
    const fetchImpl = (async () => {
      const status = statuses[calls.length] ?? 200;
      calls.push(status);
      if (status === 200) return body();
      return new Response('{}', { status, headers });
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  };

  const delays: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    delays.push(ms);
  };

  it('turns a 429 into an answer when the retry succeeds', async () => {
    // A rate-limited call is not a wrong answer; without this, accuracy becomes a
    // function of how busy the endpoint was.
    const { fetchImpl, calls } = scripted([429, 429, 200]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, sleep });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.text).toBe('SELECT 1');
    expect(calls).toHaveLength(3);
  });

  it('backs off exponentially between attempts', async () => {
    delays.length = 0;
    const { fetchImpl } = scripted([429, 503, 200]);
    // The spread is drawn last, so a fixed 1 divides the delay by two exactly and leaves the doubling
    // as the only thing left to read.
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, retryDelayMs: 100, sleep, random: () => 1 });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(delays).toEqual([50, 100]);
  });

  it('spreads the wait across callers, so a batch does not retry in lockstep', async () => {
    // The defect this exists for: six calls refused by one limit in the same instant, all waiting the
    // same 100 ms, all refused again 100 ms later. Two callers drawing opposite ends of the spread
    // must not ask for the same wait.
    const waits = async (draw: () => number): Promise<number[]> => {
      const seen: number[] = [];
      const { fetchImpl } = scripted([429, 200]);
      const provider = createHttpProvider({
        baseUrl: 'https://example.test/v1',
        model: 'm',
        fetchImpl,
        retries: 2,
        retryDelayMs: 100,
        sleep: async (ms) => {
          seen.push(ms);
        },
        random: draw,
      });
      await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
      return seen;
    };
    expect(await waits(() => 0)).toEqual([100]);
    expect(await waits(() => 1)).toEqual([50]);
  });

  it('keeps the wait inside the backoff it promised, and inside a zero-jitter budget exactly', async () => {
    delays.length = 0;
    const { fetchImpl } = scripted([429, 429, 200]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, retryDelayMs: 100, sleep, retryJitter: 0 });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    // No spread asked for is no spread given: a deployment that wants the old timing gets it.
    expect(delays).toEqual([100, 200]);
  });

  it('honours Retry-After over its own backoff', async () => {
    delays.length = 0;
    const { fetchImpl } = scripted([429, 200], { 'retry-after': '2' });
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 2, retryDelayMs: 10, sleep });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(delays).toEqual([2000]);
  });

  it('does not retry a request that is simply wrong', async () => {
    const { fetchImpl, calls } = scripted([400]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, sleep });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(/400/);
    expect(calls).toHaveLength(1);
  });

  it('gives up after the configured attempts and says how many it made', async () => {
    const { fetchImpl, calls } = scripted([429, 429, 429, 429]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 2, sleep });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(/429/);
    expect(calls).toHaveLength(2);
  });
});

describe('an empty answer that is not an outage', () => {
  it('names the finish reason, the fields it saw and every budget it tried', async () => {
    // Zhipu's reasoning models return content: null with reasoning_content filled and
    // finish_reason=length when the token budget is spent thinking. "no content" alone
    // sends the reader to the endpoint's status page instead of its token budget — and this
    // reply is now its own fault (`NL2C_E_LLM_TRUNCATED`) rather than an invalid response,
    // because the harness counts `NL2C_E_LLM*` as an outage and a budget this library chose
    // is not the endpoint going away. Only the first sentence survives from the old reading:
    // the same cause, now with an identity and a repair.
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: null, reasoning_content: 'thinking…' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(
      /finish_reason=length, budgets tried: 4096 -> 8192/,
    );
  });
});

describe('the edges of a retried call', () => {
  const ok = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  it('falls back to its own backoff when Retry-After is not a number', async () => {
    const delays: number[] = [];
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      return call === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': 'soon' } }) : ok({ choices: [{ message: { content: 'SELECT 1' } }] });
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      fetchImpl,
      retries: 2,
      retryDelayMs: 25,
      // The subject here is the fallback from a header nobody can parse, so the spread is turned off:
      // what this asserts is the delay the backoff computed, not the share of it a caller gives up.
      retryJitter: 0,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(delays).toEqual([25]);
  });

  it('stops retrying when the caller aborts during the wait', async () => {
    const external = new AbortController();
    const fetchImpl = (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch;
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      fetchImpl,
      retries: 4,
      sleep: async () => {
        external.abort();
      },
    });
    // One attempt was made and then the caller gave up; reporting 429 after four calls
    // would claim work the provider never did.
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] }, { signal: external.signal })).rejects.toThrow(/429/);
  });

  it('says nothing came back rather than inventing a status', async () => {
    const fetchImpl = (async () => undefined) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(/returned nothing/);
  });

  it('reports a body that is not JSON as an invalid response', async () => {
    const fetchImpl = (async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(/not JSON/);
  });

  it('says the finish reason is unknown when the body omits it', async () => {
    const fetchImpl = (async () => ok({ choices: [{ message: { content: '' } }] })) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(/finish_reason=unknown/);
  });

  it('counts a usage field it cannot parse as zero rather than as NaN', async () => {
    const fetchImpl = (async () =>
      ok({ choices: [{ message: { content: 'SELECT 1' } }], usage: { prompt_tokens: 'many', completion_tokens: null } })) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.usage).toEqual({ promptTokens: 0, completionTokens: 0 });
  });
});

/**
 * The counter is the harness's measuring instrument, so it is tested as one: it must
 * count what was asked and nothing else, forward the identity the pipeline reports, and
 * count a call that failed — a throttled call still cost the endpoint a request.
 */
describe('withCallCounter', () => {
  const stub = (reply: string) => {
    const seen: string[] = [];
    return {
      seen,
      provider: {
        id: 'stub',
        model: 'stub-model',
        complete: async (request: { messages: readonly { content: string }[] }) => {
          seen.push(request.messages[0]?.content ?? '');
          return { text: reply, model: 'stub-model' };
        },
      },
    };
  };

  it('counts calls and forwards the answer unchanged', async () => {
    const inner = stub('SELECT 1');
    const counted = withCallCounter(inner.provider);
    expect(counted.calls()).toBe(0);
    const reply = await counted.provider.complete({ messages: [{ role: 'user', content: 'q1' }] });
    expect(reply.text).toBe('SELECT 1');
    expect(counted.calls()).toBe(1);
    await counted.provider.complete({ messages: [{ role: 'user', content: 'q2' }] });
    expect(counted.calls()).toBe(2);
    expect(inner.seen).toEqual(['q1', 'q2']);
  });

  it('keeps the identity the report prints', () => {
    const counted = withCallCounter(stub('x').provider);
    expect(counted.provider.id).toBe('stub');
    expect(counted.provider.model).toBe('stub-model');
  });

  it('counts a call that threw, because the endpoint still received it', async () => {
    const counted = withCallCounter({
      id: 'failing',
      model: 'm',
      complete: async () => {
        throw new Error('429');
      },
    });
    await expect(counted.provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow('429');
    expect(counted.calls()).toBe(1);
  });

  it('sums what each answer says it billed, and counts the ones that say nothing', async () => {
    // A provider is not a ledger: DeepSeek reports `usage` on every answer, a stub may report
    // none, and the two states have to be told apart, because "no usage block" is an unknown cost
    // and publishing it as zero would make the arm look free.
    let answer = 0;
    const priced = withCallCounter({
      id: 'priced',
      model: 'm',
      complete: async () => {
        answer += 1;
        return answer === 3
          ? { text: 'x', model: 'm' }
          : { text: 'x', model: 'm', usage: { promptTokens: 100, completionTokens: 10 } };
      },
    });
    expect(priced.usage()).toEqual({ promptTokens: 0, completionTokens: 0, chars: 0, images: 0, unbilled: 0, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
    for (let index = 0; index < 3; index += 1) await priced.provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(priced.calls()).toBe(3);
    // `chars` is the text of the same three requests: one character per call in this stub, which
    // is how the ratio stays a fact about one request rather than two.
    expect(priced.usage()).toEqual({ promptTokens: 200, completionTokens: 20, chars: 3, images: 0, unbilled: 1, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
  });

  it('reads the cached-prompt count from every spelling an endpoint uses', async () => {
    // Three vendors, one fact. DeepSeek writes `prompt_cache_hit_tokens` at the top of `usage`,
    // OpenAI nests `cached_tokens` under `prompt_tokens_details`, and a gateway in between may
    // put the raw name at the top. A meter that knew only one of them would report list price
    // for the other two, which is the difference between a bill and a budget.
    const cases: [string, Record<string, unknown>, number][] = [
      ['deepseek', { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 900 }, 900],
      ['openai', { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 640 } }, 640],
      ['gateway', { prompt_tokens: 1000, completion_tokens: 10, cached_tokens: 128 }, 128],
    ];
    for (const [name, usage, expected] of cases) {
      const provider = createHttpProvider({
        baseUrl: 'https://example.test/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: async () =>
          new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'select 1' } }], usage }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      const answer = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
      expect(answer.usage?.cachedPromptTokens, name).toBe(expected);
      expect(answer.usage?.promptTokens, name).toBe(1000);
    }
  });

  it('says nothing about caching when the endpoint says nothing', async () => {
    // `undefined` is the answer here, not zero: an endpoint that never reports the field has not
    // claimed the prompt missed the cache, and a meter that wrote 0 would be inventing a
    // measurement. The same body with a non-numeric field is also "nothing said" rather than a
    // number the vendor never meant.
    for (const usage of [
      { prompt_tokens: 10, completion_tokens: 2 },
      { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 'lots' },
      { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: {} },
    ]) {
      const provider = createHttpProvider({
        baseUrl: 'https://example.test/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: async () =>
          new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'select 1' } }], usage }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      const answer = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
      expect(answer.usage?.cachedPromptTokens).toBeUndefined();
      expect(answer.usage?.promptTokens).toBe(10);
    }
  });

  it('counts a cache hit per answer, and a zero hit as a measurement', () => {
    // The counter is per answer because an endpoint may report the field on some answers and not
    // others. `cachedReported` is what separates "the prompt missed" from "nobody said", and a
    // case that reported zero is a measurement: the cache was there and the prompt was not in it.
    const hit = cachedTokensOf({ prompt_cache_hit_tokens: 512 });
    const miss = cachedTokensOf({ prompt_cache_hit_tokens: 0 });
    const silent = cachedTokensOf({});
    expect([hit, miss, silent]).toEqual([512, 0, undefined]);
    // A null is a vendor writing "no value", which is silence rather than a count of zero.
    expect(cachedTokensOf({ cached_tokens: null })).toBeUndefined();
    expect(cachedTokensOf(undefined)).toBeUndefined();
    expect(cachedTokensOf({ prompt_tokens_details: { cached_tokens: '64' } })).toBe(64);
  });

  it('reads the reasoning count from the fields an endpoint puts it in', () => {
    // A reasoning model's deliberation is billed inside `completion_tokens`, so a meter that reads
    // only that one number cannot tell "it wrote 594 tokens of SQL" from "it thought for 540 and
    // wrote 54". Both spellings are read: OpenAI nests the counter under
    // `completion_tokens_details`, and gateways in between put the raw name at the top.
    const nested = reasoningTokensOf({ completion_tokens: 594, completion_tokens_details: { reasoning_tokens: 540 } });
    const flat = reasoningTokensOf({ completion_tokens: 594, reasoning_tokens: 512 });
    const silent = reasoningTokensOf({ completion_tokens: 594 });
    expect([nested, flat, silent]).toEqual([540, 512, undefined]);
    // A chat endpoint that reports nothing has not claimed it thought for zero; a null is silence
    // as well, and a string is a field nobody meant as a count.
    expect(reasoningTokensOf({ reasoning_tokens: null })).toBeUndefined();
    expect(reasoningTokensOf({ reasoning_tokens: 'lots' })).toBeUndefined();
    expect(reasoningTokensOf(undefined)).toBeUndefined();
    // Zero is a measurement: an endpoint that reported the field and spent nothing on thinking is
    // a different fact from one that said nothing at all, and the arm's column has to show both.
    expect(reasoningTokensOf({ reasoning_tokens: 0 })).toBe(0);
  });

  it('meters reasoning tokens beside completion tokens, and counts who reported', async () => {
    // The count of reporters is what makes the column readable: an average over every case would
    // divide a partial reporter's deliberation by cases that never mentioned it.
    let answer = 0;
    const counted = withCallCounter({
      id: 'thinks',
      model: 'm',
      complete: async () => {
        answer += 1;
        if (answer === 1) return { text: 'x', model: 'm', usage: { promptTokens: 100, completionTokens: 60, reasoningTokens: 45 } };
        if (answer === 2) return { text: 'y', model: 'm', usage: { promptTokens: 100, completionTokens: 7, reasoningTokens: 0 } };
        return { text: 'z', model: 'm', usage: { promptTokens: 100, completionTokens: 5 } };
      },
    });
    for (const content of ['a', 'b', 'c']) await counted.provider.complete({ messages: [{ role: 'user', content }] });
    expect(counted.usage()).toEqual({
      promptTokens: 300,
      completionTokens: 72,
      chars: 3,
      images: 0,
      unbilled: 0,
      cachedTokens: 0,
      cachedReported: 0,
      reasoningTokens: 45,
      reasoningReported: 2,
    });
    // The case total still adds up to the sum of its purposes, which is the property the share
    // columns are divided by.
    const summed = [...counted.byPurpose().values()].reduce(
      (total, row) => ({
        promptTokens: total.promptTokens + row.promptTokens,
        completionTokens: total.completionTokens + row.completionTokens,
        reasoningTokens: total.reasoningTokens + row.reasoningTokens,
        reasoningReported: total.reasoningReported + row.reasoningReported,
      }),
      { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, reasoningReported: 0 },
    );
    expect(summed).toEqual({ promptTokens: 300, completionTokens: 72, reasoningTokens: 45, reasoningReported: 2 });
  });

  it('files each call under the purpose it declared', async () => {
    // The selector is the call whose price is easiest to hide: it reads a prompt nobody else
    // reads and answers with one digit, and on a four-call arm it is a quarter of the bill. A
    // meter that reports only per case cannot say whether that quarter earned itself.
    let answer = 0;
    const counted = withCallCounter({
      id: 'priced',
      model: 'm',
      complete: async () => {
        answer += 1;
        return { text: 'x', model: 'm', usage: { promptTokens: 100 * answer, completionTokens: 10 } };
      },
    });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'aa' }], purpose: 'generate' });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'b' }], purpose: 'select' });
    const byPurpose = counted.byPurpose();
    expect(byPurpose.get('generate')).toEqual({ calls: 1, promptTokens: 100, completionTokens: 10, chars: 2, images: 0, unbilled: 0, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
    expect(byPurpose.get('select')).toEqual({ calls: 1, promptTokens: 200, completionTokens: 10, chars: 1, images: 0, unbilled: 0, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
    // The case total is the sum of the parts rather than a second measurement of them, so the
    // share taken over it cannot disagree with the table it is taken from.
    expect(counted.usage()).toEqual({ promptTokens: 300, completionTokens: 20, chars: 3, images: 0, unbilled: 0, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
    expect(counted.unlabelled()).toBe(0);
  });

  it('files an undeclared call under unlabelled instead of guessing', async () => {
    // Filing it under generation would dissolve the selector's share into the one bucket
    // nobody questions — the same defect as an instrument pricing a prompt nobody sends, in
    // the unit the cost claim is made in.
    const counted = withCallCounter({
      id: 'stub',
      model: 'm',
      complete: async () => ({ text: 'x', model: 'm', usage: { promptTokens: 5, completionTokens: 1 } }),
    });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(counted.byPurpose().get('unlabelled')).toEqual({ calls: 1, promptTokens: 5, completionTokens: 1, chars: 1, images: 0, unbilled: 0, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
    expect(counted.byPurpose().has('generate')).toBe(false);
    expect(counted.unlabelled()).toBe(1);
  });

  it('keeps an unbilled answer inside the purpose that spent it', async () => {
    // A call that arrived without a usage block is still a call of that kind. Counting it
    // nowhere would shrink the denominator the selector's share is divided by, and a share
    // over a denominator that excludes the call it describes is not a share.
    const counted = withCallCounter({ id: 'stub', model: 'm', complete: async () => ({ text: 'x', model: 'm' }) });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'q' }], purpose: 'select' });
    // An answer with no usage block reported no cache field either, so the two cache counters stay
    // at zero and say so: nothing was measured, which is not the same as a prompt that missed.
    expect(counted.byPurpose().get('select')).toEqual({ calls: 1, promptTokens: 0, completionTokens: 0, chars: 1, images: 0, unbilled: 1, cachedTokens: 0, cachedReported: 0, reasoningTokens: 0, reasoningReported: 0 });
  });

  it('records the model the endpoint served, not the alias it was asked for', async () => {
    // An alias is a promise the endpoint keeps on its own schedule. `deepseek-chat` was one
    // base model in 2026-06 and a different one in 2026-11, and a run that only recorded the
    // string it sent cannot tell a re-run of the same prompt from a re-run on a new base.
    // The answer carries the model that actually answered; keeping it is the difference
    // between an artifact that can prove what it measured and one that can only report what
    // it asked for.
    let answer = 0;
    const counted = withCallCounter({
      id: 'alias',
      model: 'deepseek-chat',
      complete: async () => {
        answer += 1;
        return { text: 'select 1', model: answer === 1 ? 'deepseek-v4.1-flash' : 'deepseek-v4-pro' };
      },
    });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'q1' }], purpose: 'generate' });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'q2' }], purpose: 'generate' });
    // Both are kept, and neither is folded into the requested name: the run has to be able to
    // say "one arm, two bases", which is a state that would otherwise be invisible.
    expect([...counted.servedModels()]).toEqual([['deepseek-v4.1-flash', 1], ['deepseek-v4-pro', 1]]);
    expect(counted.servedModels().has('deepseek-chat')).toBe(false);
  });

  it('counts a served model per answer, so a flapping endpoint is visible', async () => {
    // The alias that holds for 599 answers and changes for one is not a small problem: it is
    // the one case whose neighbours were measured on another model, and only a per-answer
    // count makes that ratio readable.
    let answer = 0;
    const counted = withCallCounter({
      id: 'flap',
      model: 'alias',
      complete: async () => {
        answer += 1;
        return { text: 'x', model: answer === 3 ? 'new-base' : 'old-base' };
      },
    });
    for (let call = 0; call < 3; call += 1) {
      await counted.provider.complete({ messages: [{ role: 'user', content: 'q' }], purpose: 'generate' });
    }
    expect(counted.servedModels().get('old-base')).toBe(2);
    expect(counted.servedModels().get('new-base')).toBe(1);
    // Answers without a usage block are still answers from a model, so the ledger covers every
    // call rather than the billed ones.
    expect([...counted.servedModels().values()].reduce((total, count) => total + count, 0)).toBe(counted.calls());
  });

  it('adds the buckets up to the same total it reports', async () => {
    // The property every share rests on. It is asserted here rather than enforced by recounting
    // inside the meter: two implementations of one sum drift apart, one accumulation and one
    // assertion do not.
    let answer = 0;
    const counted = withCallCounter({
      id: 'priced',
      model: 'm',
      complete: async () => {
        answer += 1;
        return answer === 2 ? { text: 'x', model: 'm' } : { text: 'x', model: 'm', usage: { promptTokens: 40, completionTokens: 4 } };
      },
    });
    for (const purpose of ['generate', 'select', 'retry'] as const) {
      await counted.provider.complete({ messages: [{ role: 'user', content: `${purpose} text` }], purpose });
    }
    const parts = [...counted.byPurpose().values()];
    expect(parts.reduce((total, part) => total + part.promptTokens, 0)).toBe(counted.usage().promptTokens);
    expect(parts.reduce((total, part) => total + part.chars, 0)).toBe(counted.usage().chars);
    expect(parts.reduce((total, part) => total + part.unbilled, 0)).toBe(counted.usage().unbilled);
    expect(parts.reduce((total, part) => total + part.calls, 0)).toBe(counted.calls());
    // And the unbilled answer stays in the bucket that spent it rather than vanishing from the
    // numerator while staying in the denominator.
    expect(counted.byPurpose().get('select')?.unbilled).toBe(1);
    expect(counted.byPurpose().get('generate')?.unbilled).toBe(0);
  });

  it('preserves a declared capability object by identity and omits the field when undeclared', () => {
    const declared = {
      family: 'reasoning' as const,
      sampling: 'ignored' as const,
      jsonMode: false,
      maxOutputTokens: 8192,
      thinksAloud: true,
      thinkingSwitch: true,
    };
    const wrapped = withCallCounter({
      id: 'declared',
      model: 'reasoner',
      capabilities: declared,
      complete: async () => ({ text: 'ok', model: 'reasoner' }),
    });
    expect(wrapped.provider.capabilities).toBe(declared);
    const bare = withCallCounter(stub('ok').provider);
    // An undeclared provider must not gain an empty declaration: the pipeline reads absence as
    // "unknown protocol" and a `{}` there would read as a declared chat endpoint instead.
    expect('capabilities' in bare.provider).toBe(false);
  });

  it('counts dropped request parameters in omitted, per answer that reported them', async () => {
    let answer = 0;
    const counted = withCallCounter({
      id: 'dropping',
      model: 'm',
      complete: async () => {
        answer += 1;
        return answer === 1
          ? { text: 'x', model: 'm', ignored: ['temperature'] }
          : { text: 'x', model: 'm', ignored: ['temperature', 'top_p'] };
      },
    });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'a' }] });
    await counted.provider.complete({ messages: [{ role: 'user', content: 'b' }] });
    expect(counted.omitted()).toEqual(new Map([['temperature', 2], ['top_p', 1]]));
  });

  it('counts two counters separately, so a concurrent case cannot borrow another case\'s calls', async () => {
    const inner = stub('ok');
    const first = withCallCounter(inner.provider);
    const second = withCallCounter(inner.provider);
    await first.provider.complete({ messages: [{ role: 'user', content: 'a' }] });
    await first.provider.complete({ messages: [{ role: 'user', content: 'b' }] });
    await second.provider.complete({ messages: [{ role: 'user', content: 'c' }] });
    expect(first.calls()).toBe(2);
    expect(second.calls()).toBe(1);
  });
});

/**
 * A connection that dies is not an answer.
 *
 * Two failures used to escape the retry loop entirely: a `fetch` that rejects (the run
 * ended with "endpoint unreachable" on the first reset), and a body that dies mid-read
 * (the run ended with "response is not JSON" at case 700 of 1,532). Both are the same
 * transient class as a 429 and both are retried now; a body that arrives whole and is not
 * JSON still is not, because that is an answer from the wrong endpoint.
 */
describe('transport failures', () => {
  const ok = (content: string) =>
    new Response(JSON.stringify({ model: 'm', choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('retries a fetch that rejects, and returns the answer from the next attempt', async () => {
    let attempt = 0;
    const fetchImpl = (async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('fetch failed: ECONNRESET');
      return ok('SELECT 1');
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, retryDelayMs: 1, sleep: async () => {} });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.text).toBe('SELECT 1');
    expect(attempt).toBe(2);
  });

  it('gives up after the retry budget and says how many attempts it made', async () => {
    let attempt = 0;
    const fetchImpl = (async () => {
      attempt += 1;
      throw new TypeError('fetch failed: ECONNRESET');
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, retryDelayMs: 1, sleep: async () => {} });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE' && error.details.attempts === 3,
    );
    expect(attempt).toBe(3);
  });

  it('retries a body that dies mid-read, which is the failure that killed a 1,532-question run', async () => {
    let attempt = 0;
    const fetchImpl = (async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => {
            throw new TypeError('terminated');
          },
        } as unknown as Response;
      }
      return ok('SELECT 2');
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, retryDelayMs: 1, sleep: async () => {} });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.text).toBe('SELECT 2');
    expect(attempt).toBe(2);
  });

  it('does not retry a body that arrived whole and is not JSON', async () => {
    let attempt = 0;
    const fetchImpl = (async () => {
      attempt += 1;
      return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl, retries: 3, retryDelayMs: 1, sleep: async () => {} });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toThrow(/not JSON/);
    expect(attempt).toBe(1);
  });
});

describe('a request the endpoint refuses', () => {
  const refusal = (path: string): ReturnType<typeof createHttpProvider> =>
    createHttpProvider({ baseUrl: `${baseUrl}${path}`, model: 'm' });

  it('is a rejection, not an outage, and carries what the endpoint said', async () => {
    // One code for both made "the model name is wrong" read as "the endpoint is unreachable",
    // and every question that follows from that reading sends the reader at the network when
    // the answer is in the request.
    await expect(refusal('/refuse400').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) =>
        isNl2ChartsError(error) &&
        error.code === 'NL2C_E_LLM_REJECTED' &&
        error.details.status === 400 &&
        typeof error.details.detail === 'string' &&
        error.details.detail.includes("does not support 0"),
    );
  });

  it('does not retry a rejection, because the same request will be refused again', async () => {
    hits = 0;
    await expect(
      createHttpProvider({ baseUrl: `${baseUrl}/refuse400`, model: 'm', retries: 3 }).complete({ messages: [] }),
    ).rejects.toSatisfy((error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_REJECTED');
    expect(hits).toBe(1);
  });

  it('reads a string error body without unwrapping a missing object', async () => {
    await expect(refusal('/refuse401').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.details.detail === 'invalid api key',
    );
  });

  it('collapses a body that is not json into one line', async () => {
    await expect(refusal('/refuse403').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.details.detail === '<html> <body>Forbidden</body> </html>',
    );
  });

  it('carries no detail when the refusal body is empty, rather than an empty sentence', async () => {
    await expect(refusal('/refuse404').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_REJECTED' && !('detail' in error.details),
    );
  });

  it('truncates a long reason instead of pasting a page into the error', async () => {
    await expect(refusal('/refuselong').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) =>
        isNl2ChartsError(error) && typeof error.details.detail === 'string' && error.details.detail.length === 200,
    );
  });

  it('keeps a server failure on LLM_UNAVAILABLE, because the same request may work later', async () => {
    await expect(refusal('/boom').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE' && error.details.status === 500,
    );
  });

  it('keeps 408 on LLM_UNAVAILABLE, because it is the caller running out of time', async () => {
    await expect(refusal('/gatewaytimeout').complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_UNAVAILABLE' && error.details.status === 408,
    );
  });
});

describe('the temperature a deployment may withhold', () => {
  it('omits the field entirely when the deployment passes null', async () => {
    const provider = createHttpProvider({ baseUrl, model: 'test-model' });
    await provider.complete({ messages: [], temperature: null });
    expect(lastBody).not.toHaveProperty('temperature');
    expect(lastBody).toMatchObject({ model: 'test-model' });
  });

  it('still sends zero when nothing is configured, so published readings stay comparable', async () => {
    const provider = createHttpProvider({ baseUrl, model: 'test-model' });
    await provider.complete({ messages: [] });
    expect(lastBody).toHaveProperty('temperature', 0);
  });
});

describe('the temperature policy, written once', () => {
  it('holds the measured default when nothing is configured', () => {
    expect(turnTemperature(undefined)).toBe(0);
  });

  it('passes a configured value through unchanged', () => {
    expect(turnTemperature(0.7)).toBe(0.7);
    expect(turnTemperature(0)).toBe(0);
  });

  it('keeps null meaning "do not name a value", which is not the same as zero', () => {
    // A `??` anywhere on this path would collapse the two, and the endpoint that refuses the
    // field would still refuse it — which is the whole reason this function exists.
    expect(turnTemperature(null)).toBeNull();
  });
});

describe('a body that is not a completion', () => {
  it('rejects a body that parses to null, instead of throwing on its first property', async () => {
    // `null` is valid JSON. Without the object check the read below throws a TypeError, and a
    // caller that handles `Nl2ChartsError` sees an exception it has no code for.
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/nullbody`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_INVALID_RESPONSE',
    );
  });

  it('rejects a body that parses to a scalar for the same reason', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/scalarbody`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_INVALID_RESPONSE',
    );
  });
});

describe('a refusal this layer cannot read', () => {
  it('carries no detail when the body is only whitespace', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/refuseblank`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_REJECTED' && !('detail' in error.details),
    );
  });

  it('carries no detail when the reason is present but empty', async () => {
    const provider = createHttpProvider({ baseUrl: `${baseUrl}/refusewhite`, model: 'm' });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_REJECTED' && !('detail' in error.details),
    );
  });

  it('survives a body that cannot be read at all, rather than stacking a second failure', async () => {
    // A connection that dies mid-body, or an implementation that hands back a consumed
    // Response. The refusal is already the diagnosis; failing to read its sentence is a
    // missing sentence, not a new error.
    const consumed = new Response('{"error":{"message":"too late"}}', { status: 400 });
    await consumed.text();
    const provider = createHttpProvider({ baseUrl, model: 'm', fetchImpl: async () => consumed });
    await expect(provider.complete({ messages: [] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_REJECTED' && !('detail' in error.details),
    );
  });
});

describe('why the endpoint stopped', () => {
  const answer = (body: unknown): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

  const reply = (finish: unknown): Record<string, unknown> => ({
    model: 'm',
    choices: [{ finish_reason: finish, message: { content: 'SELECT 1' } }],
    usage: { prompt_tokens: 4, completion_tokens: 2 },
  });

  it('carries the stop reason the endpoint reported', async () => {
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl: answer(reply('stop')) });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).resolves.toMatchObject({ finishReason: 'stop' });
  });

  it('carries a cut, which is the one reason the pipeline acts on', async () => {
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl: answer(reply('length')) });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).resolves.toMatchObject({ finishReason: 'length' });
  });

  it.each([
    ['content_filter', 'content_filter'],
    ['tool_calls', 'other'],
    ['function_call', 'other'],
    ['', undefined],
    [undefined, undefined],
    [null, undefined],
  ] as const)('maps %s to %s', async (raw, expected) => {
    // `other` rather than dropped: a reply that ended for an unmodelled reason still ended, and a
    // column that reads `undefined` for it would fold it into "the endpoint said nothing".
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl: answer(reply(raw)) });
    const response = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(response.finishReason).toBe(expected);
  });

  it('omits the field rather than inventing a stop for a provider that says nothing', async () => {
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      fetchImpl: answer({ model: 'm', choices: [{ message: { content: 'SELECT 1' } }] }),
    });
    const response = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect('finishReason' in response).toBe(false);
  });
});

describe('the answer cap the declaration names', () => {
  const bodies: Record<string, unknown>[] = [];
  const capture = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: 'SELECT 1' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  it('sends it on a chat family, which is where the leak was measured', async () => {
    bodies.length = 0;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl: capture });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(bodies[0]?.max_tokens).toBe(4096);
  });

  it('sends it on a reasoning family, from its own declared ceiling', async () => {
    bodies.length = 0;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'deepseek-reasoner', fetchImpl: capture });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(bodies[0]?.max_tokens).toBe(8192);
  });

  it('lets the caller name its own budget, and sends that instead', async () => {
    bodies.length = 0;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl: capture });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }], maxTokens: 64 });
    expect(bodies[0]?.max_tokens).toBe(64);
  });

  it('sends nothing when the declaration names no ceiling, rather than zero', async () => {
    // Zero is not "no cap": several endpoints refuse it as an invalid budget, and one that
    // accepted it would answer with an empty reply. The absent field is the honest spelling.
    bodies.length = 0;
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'custom',
      capabilities: { family: 'chat', sampling: 'honoured', jsonMode: true, maxOutputTokens: 0, thinksAloud: false, thinkingSwitch: false },
      fetchImpl: capture,
    });
    await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(bodies[0]).not.toHaveProperty('max_tokens');
  });
});

describe('an answer the budget did not leave room for', () => {
  /**
   * A reply the endpoint says it cut at the cap, with nothing left to say.
   *
   * The shape is the one measured on `deepseek-v4-pro`: `content: null`, `finish_reason: "length"`,
   * `reasoning_content` filled. It is the only reply that should cost a second call.
   */
  const cutReply = (spent: number): Response =>
    new Response(
      JSON.stringify({
        model: 'm',
        choices: [{ finish_reason: 'length', message: { content: null, reasoning_content: 'thinking' } }],
        usage: { prompt_tokens: 10, completion_tokens: spent },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const answer = (text: string): Response =>
    new Response(JSON.stringify({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: text } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  /** A fetch that records the budget each call named and plays the script for that call. */
  const scripted = (steps: readonly ((call: number) => Response)[]): { fetchImpl: typeof fetch; budgets: number[] } => {
    const budgets: number[] = [];
    let call = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number };
      if (typeof body.max_tokens === 'number') budgets.push(body.max_tokens);
      const step = steps[Math.min(call, steps.length - 1)] ?? (() => cutReply(0));
      call += 1;
      return step(call);
    }) as unknown as typeof fetch;
    return { fetchImpl, budgets };
  };

  it('raises the budget once the endpoint proves it was cut, and answers', async () => {
    // The measured motive: 4,096 was sent to an endpoint whose one reply ran to 21,932 completion
    // tokens, and 50 of 366 calls came back with no content at all. `max_tokens` is a limit, not a
    // reservation — raising it costs nothing unless the model uses it — so the expensive direction
    // is to keep sending a budget that has already been proven too small.
    const { fetchImpl, budgets } = scripted([
      () => cutReply(4096),
      () => answer('SELECT 1'),
    ]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.text).toBe('SELECT 1');
    expect(budgets).toEqual([4096, 8192]);
  });

  it('stops at the declared ceiling instead of doubling past it', async () => {
    // A cap exists so a rambling model cannot run away. Escalation has to end somewhere, and the
    // end is a number the deployment declared rather than one this loop invented.
    const { fetchImpl, budgets } = scripted([() => cutReply(8192)]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'deepseek-reasoner', fetchImpl });
    const error = await provider.complete({ messages: [{ role: 'user', content: 'q' }] }).catch((reason: unknown) => reason);
    expect(isNl2ChartsError(error) && error.code).toBe('NL2C_E_LLM_TRUNCATED');
    // 8,192 -> 16,384 -> 32,768, which is the reasoning ceiling; three calls, no fourth.
    expect(budgets).toEqual([8192, 16384, 32768]);
    expect((error as { details: { budget: number; budgets: number[] } }).details.budgets).toEqual([8192, 16384, 32768]);
  });

  it('reports the truncation as its own fault, with the budget it died on', async () => {
    // The code is the point. It used to arrive as `NL2C_E_LLM_INVALID_RESPONSE`, which the harness
    // counts as an outage — so a budget this repository chose was reported as an endpoint that had
    // gone away, and the outage guard threw away a run that had 130 paid calls left in it.
    const { fetchImpl } = scripted([() => cutReply(4096)]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl });
    const error = await provider.complete({ messages: [{ role: 'user', content: 'q' }] }).catch((reason: unknown) => reason);
    expect(isNl2ChartsError(error) && error.code).toBe('NL2C_E_LLM_TRUNCATED');
    expect(isNl2ChartsError(error) && error.message).toContain('finish_reason=length');
    expect((error as { details: { finishReason: string } }).details.finishReason).toBe('length');
  });

  it('does not raise a budget when the declaration names no ceiling', async () => {
    // Absent means "do not guess": a deployment with its own endpoint knows its own limit, and a
    // loop that doubled past an unknown limit would turn a truncation into a refused request.
    const { fetchImpl, budgets } = scripted([() => cutReply(4096)]);
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'private-prod-a',
      capabilities: { family: 'chat', maxOutputTokens: 4096, answerBudgetCeiling: 0 },
      fetchImpl,
    });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_TRUNCATED',
    );
    expect(budgets).toEqual([4096]);
  });

  it('starts from a caller budget and escalates from there', async () => {
    const { fetchImpl, budgets } = scripted([
      () => cutReply(64),
      () => cutReply(128),
      () => answer('SELECT 1'),
    ]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }], maxTokens: 64 });
    expect(reply.text).toBe('SELECT 1');
    expect(budgets).toEqual([64, 128, 256]);
  });

  it('bills the attempt it discarded, because the endpoint did', async () => {
    // A retry inside the provider is one logical call and `calls` stays one, but the tokens are
    // what the endpoint charged: the attempt that spent 4,000 tokens thinking and wrote nothing is
    // the single most expensive thing this mechanism does, and a usage figure that read only the
    // reply it kept would report an escalation as free.
    const { fetchImpl } = scripted([
      () =>
        new Response(
          JSON.stringify({
            model: 'm',
            choices: [{ finish_reason: 'length', message: { content: null, reasoning_content: 'x' } }],
            usage: { prompt_tokens: 900, completion_tokens: 4000, completion_tokens_details: { reasoning_tokens: 3990 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      () =>
        new Response(
          JSON.stringify({
            model: 'm',
            choices: [{ finish_reason: 'stop', message: { content: 'SELECT 1' } }],
            usage: { prompt_tokens: 900, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.usage).toMatchObject({ promptTokens: 1800, completionTokens: 4020, reasoningTokens: 3990 });
  });

  it('does not retry a cut reply that still carried a statement', async () => {
    // Content is the test, not the stop reason: an endpoint can cut a reply after the statement it
    // needed to write, and paying twice for that would make a working case look expensive.
    const { fetchImpl, budgets } = scripted([
      () =>
        new Response(JSON.stringify({ model: 'm', choices: [{ finish_reason: 'length', message: { content: 'SELECT 1' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ]);
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl });
    const reply = await provider.complete({ messages: [{ role: 'user', content: 'q' }] });
    expect(reply.text).toBe('SELECT 1');
    expect(reply.finishReason).toBe('length');
    expect(budgets).toEqual([4096]);
  });

  it('says so when there was no budget of ours to raise', async () => {
    // `maxOutputTokens: 0` is a declaration that asks for no cap, and an endpoint that then cuts
    // the reply did so at a number this library never named. Printing an empty arrow would read as
    // a defect in the message; the honest sentence is that the cap was the endpoint's.
    const { fetchImpl, budgets } = scripted([() => cutReply(4096)]);
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'private-prod-a',
      capabilities: { family: 'chat', maxOutputTokens: 0, answerBudgetCeiling: 8192 },
      fetchImpl,
    });
    const error = await provider.complete({ messages: [{ role: 'user', content: 'q' }] }).catch((reason: unknown) => reason);
    expect(isNl2ChartsError(error) && error.code).toBe('NL2C_E_LLM_TRUNCATED');
    expect((error as Error).message).toContain('none — the endpoint applied its own cap');
    // And nothing was invented: no request named a budget, because none was declared.
    expect(budgets).toEqual([]);
  });

  it('keeps an empty reply that stopped for another reason an invalid response', async () => {
    // `content_filter` is not a budget and no larger budget fixes it. Naming it a truncation would
    // send the reader at the cap and the deployment at a number for a reply the endpoint withheld.
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ model: 'm', choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'chat-model', fetchImpl });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'q' }] })).rejects.toSatisfy(
      (error: unknown) => isNl2ChartsError(error) && error.code === 'NL2C_E_LLM_INVALID_RESPONSE',
    );
  });
});

describe('a deadline that belongs to one attempt', () => {
  const okBody = (): Response =>
    new Response(
      JSON.stringify({ model: 'm', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 2, completion_tokens: 3 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const hang = (signal: AbortSignal | undefined): Promise<Response> =>
    new Promise<Response>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });

  it('retries a timed-out attempt on a fresh deadline and keeps the answer', async () => {
    // The shared controller this used to use stayed aborted after the first deadline, so a retry
    // failed at once and one slow question became a missing row in the reading.
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
      calls += 1;
      if (calls === 1) return hang(init?.signal);
      return okBody();
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      timeoutMs: 10,
      retries: 2,
      retryDelayMs: 0,
      fetchImpl,
    });
    const response = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(calls).toBe(2);
    expect(response.text).toBe('ok');
    expect(response.usage).toEqual({ promptTokens: 2, completionTokens: 3 });
  });

  it('names a timeout only after every attempt has had its own deadline', async () => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
      calls += 1;
      return hang(init?.signal);
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      timeoutMs: 5,
      retries: 3,
      retryDelayMs: 0,
      fetchImpl,
    });
    const error = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] }).catch((reason: unknown) => reason);
    expect(calls).toBe(3);
    expect(isNl2ChartsError(error) && error.code).toBe('NL2C_E_LLM_UNAVAILABLE');
    expect((error as Error).message).toContain('timed out');
  });

  it('treats a zero timeout as no deadline', async () => {
    const fetchImpl = (async () => okBody()) as unknown as typeof fetch;
    const provider = createHttpProvider({ baseUrl: 'https://example.test/v1', model: 'm', timeoutMs: 0, fetchImpl });
    const response = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(response.text).toBe('ok');
  });

  it('never retries a call the caller aborted', async () => {
    // The caller said stop. A retry would spend a request the caller already refused to wait for.
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
      calls += 1;
      return hang(init?.signal);
    }) as unknown as typeof fetch;
    const provider = createHttpProvider({
      baseUrl: 'https://example.test/v1',
      model: 'm',
      timeoutMs: 5_000,
      retries: 3,
      retryDelayMs: 0,
      fetchImpl,
    });
    const controller = new AbortController();
    const pending = provider.complete({ messages: [{ role: 'user', content: 'hi' }] }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const error = await pending.catch((reason: unknown) => reason);
    expect(calls).toBe(1);
    expect(isNl2ChartsError(error) && error.code).toBe('NL2C_E_LLM_UNAVAILABLE');
  });
});
