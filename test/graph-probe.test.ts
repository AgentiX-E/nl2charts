/**
 * The step that asks the endpoint one question before paying for a graph load.
 *
 * Round 327 dispatched three wide-evidence jobs at once. They collapsed (78.69 → 55.74 → 0.82 on
 * `geography`) and the serial retry answered nothing at all: 1,098 of 366 questions came back
 * `NL2C_E_LLM_UNAVAILABLE`, after the corpus was fetched, the graph was loaded and fifty minutes of
 * job time were spent. Both runs were refused by guards that exist for exactly this — and both were
 * refused *at the end*, which is the wrong end.
 *
 * An eight-token request answers the same question at minute one. What it cannot do is guarantee the
 * endpoint holds for the next hour; that is what the sample guard is for, and it stays.
 */
import { describe, expect, it, vi } from 'vitest';
import { main, probeProvider } from '../eval/graph/probe.js';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';

function provider(answer: () => Promise<LlmResponse>): LlmProvider {
  return { id: 'probe-test', model: 'probe-test', complete: (_request: LlmRequest) => answer() };
}

function reply(text: string): LlmResponse {
  return { text, model: 'probe-test', usage: { promptTokens: 9, completionTokens: 1 } } as LlmResponse;
}

describe('probeProvider', () => {
  it('says the endpoint answered when it answers, and carries what it said', () => {
    return probeProvider(provider(async () => reply('ok'))).then((outcome) => {
      expect(outcome.answered).toBe(true);
      expect(outcome.because).toContain('ok');
    });
  });

  it('turns a rejected request into a refusal that quotes the endpoint', () => {
    // The endpoint's own words, not a summary: the two failures this was written for read
    // `insufficient balance` and a bare 429, and the difference decides whether the next dispatch is
    // worth making at all.
    return probeProvider(provider(async () => { throw new Error('402 insufficient balance'); })).then((outcome) => {
      expect(outcome.answered).toBe(false);
      expect(outcome.because).toContain('insufficient balance');
    });
  });

  it('refuses an answer with no text in it, because an empty answer is not an answer', () => {
    // A reasoning endpoint that spent its whole budget on the thinking block returns an empty
    // string and a 200. Counting that as alive is how a run of three hundred questions scores zero
    // with every step green.
    return probeProvider(provider(async () => reply('   '))).then((outcome) => {
      expect(outcome.answered).toBe(false);
      expect(outcome.because).toContain('no text');
    });
  });

  it('gives up on an endpoint that never answers, instead of holding the job open', () => {
    const silent = provider(() => new Promise<LlmResponse>(() => undefined));
    return probeProvider(silent, { timeoutMs: 20 }).then((outcome) => {
      expect(outcome.answered).toBe(false);
      expect(outcome.because).toContain('did not answer within');
    });
  });

  it('asks for the smallest possible reply, because this is a health check and not a reading', () => {
    // Pinned as a request shape rather than as a cost: the probe spends eight tokens and must keep
    // spending eight, or a guard becomes a line item.
    let seen: LlmRequest | undefined;
    const watched: LlmProvider = {
      id: 'probe-test',
      model: 'probe-test',
      async complete(request: LlmRequest) {
        seen = request;
        return reply('ok');
      },
    };
    return probeProvider(watched).then(() => {
      expect(seen?.maxTokens).toBe(8);
      expect(seen?.temperature).toBe(0);
      expect(seen?.messages).toHaveLength(1);
    });
  });
});

describe('probeProvider — the two shapes a bad answer takes', () => {
  it('refuses an answer that has no text field at all', async () => {
    // A provider that returns a tool-call-only body has no `text`. The contract says it is a string;
    // an endpoint that breaks the contract has not answered the question that was asked, and the
    // call site would otherwise throw on `.trim()` — inside a guard, at the start of a job.
    const wordless: LlmProvider = {
      id: 'probe-test',
      model: 'probe-test',
      async complete() {
        return { model: 'probe-test' } as unknown as LlmResponse;
      },
    };
    const outcome = await probeProvider(wordless);
    expect(outcome.answered).toBe(false);
    expect(outcome.because).toContain('no text');
  });

  it('quotes a rejection that is not an Error, instead of reporting an empty reason', async () => {
    // A transport that rejects with a string is reachable from user code, and `error.message` on one
    // is `undefined` — a refusal whose sentence ends in "because". `String(error)` is the whole fix.
    const rude = {
      id: 'probe-test',
      model: 'probe-test',
      async complete(): Promise<LlmResponse> {
        throw 'upstream closed the connection';
      },
    };
    const outcome = await probeProvider(rude);
    expect(outcome.answered).toBe(false);
    expect(outcome.because).toBe('upstream closed the connection');
  });
});

describe('main — the step that fails at minute one', () => {
  it('refuses to probe without a key, naming the variable rather than making a request', async () => {
    // The workflow already refuses a model arm with no key. This is the same refusal one layer down,
    // because a probe that quietly passed on an empty key would be a green light for a run that
    // cannot reach a model at all.
    const lines: string[] = [];
    expect(await main({}, (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('DEEPSEEK_API_KEY');
  });

  it('prints through the console when no logger is given, because a step that says nothing is a step nobody reads', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main({ DEEPSEEK_API_KEY: 'k' }, undefined, provider(async () => reply('ok')))).toBe(0);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('endpoint alive'));
    } finally {
      spy.mockRestore();
    }
  });

  it('passes when the endpoint answers, and says which model answered', async () => {
    const lines: string[] = [];
    const code = await main({ DEEPSEEK_API_KEY: 'k', LLM_MODEL: 'a-model' }, (line) => lines.push(line), provider(async () => reply('ok')));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('endpoint alive (a-model)');
  });

  it('builds the provider the runner would build, and refuses when nothing is listening', async () => {
    // No injection here on purpose: the object `main` constructs is the one the reading will call,
    // and a probe against a different base URL would be a green light for a road nobody drives. Port
    // nine refuses immediately, which is the cheapest endpoint that is definitely gone.
    const lines: string[] = [];
    const code = await main({ DEEPSEEK_API_KEY: 'k', LLM_BASE_URL: 'http://127.0.0.1:9/v1' }, (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('endpoint unusable');
  });

  it('fails when the endpoint rejects, so the job never fetches a corpus for it', async () => {
    const lines: string[] = [];
    const code = await main(
      { DEEPSEEK_API_KEY: 'k' },
      (line) => lines.push(line),
      provider(async () => { throw new Error('429 too many requests'); }),
    );
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('429 too many requests');
  });
});
