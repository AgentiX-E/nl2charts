/**
 * One request, eight tokens, before the job pays for a graph load.
 *
 * Round 327 dispatched three wide-evidence jobs at once and they collapsed — 78.69% → 55.74% →
 * 0.82% on `geography` — and the serial retry after them answered nothing at all: 1,098 of 366
 * questions came back `NL2C_E_LLM_UNAVAILABLE`, after the corpus was fetched and the graph loaded.
 * Both readings were refused, correctly, by guards written for exactly that (`assertSamplesHold`,
 * `assertProviderAnswered`). Both were refused at the *end*: an hour of job time and about nine yuan
 * spent to learn what one request answers in a second.
 *
 * So this runs first. It is a health check, not a reading: it asks for the smallest possible reply,
 * it records nothing, and it exists to turn "the endpoint is gone" from a verdict at the end of a
 * job into a failed step at the beginning of one. What it cannot do is promise the endpoint holds
 * for the next hour — that is the sample guard's job, and the sample guard stays.
 *
 *   npx tsx eval/graph/probe.ts
 */
import { llmKeyHint, llmTargetFromEnv } from '../providers.js';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import { runIfEntry } from './entry.js';
import { providerFromEnv } from './run.js';

/** Enough for one word, and pinned: a guard that grows a budget becomes a line item. */
export const PROBE_MAX_TOKENS = 8;

/**
 * How long the probe waits before calling the endpoint gone.
 *
 * Twenty seconds, against a completion that takes two: long enough for a cold connection and a
 * queue, short enough that a dead endpoint is a failed step rather than a stalled job. The workflow's
 * own timeout is 150 minutes, so a probe that waited with it would be the same failure it replaces.
 */
export const PROBE_TIMEOUT_MS = 20_000;

/**
 * A promise and the function that settles it, created in the other order.
 *
 * `new Promise((resolve) => { timer = setTimeout(resolve, …) })` leaves the timer in a `let` that the
 * `finally` has to ask about, and the answer is always yes — a branch nobody can test. This states
 * the two halves separately so the timer is a `const`, and the executor arrow is still called once.
 */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

/** What the probe found, in the one sentence the step will print. */
export interface ProbeOutcome {
  readonly answered: boolean;
  readonly because: string;
}

/**
 * Ask the provider for one word.
 *
 * Three ways to be dead and only one of them throws. A rejected request carries the endpoint's own
 * words — `insufficient balance` and a bare 429 are different decisions about the next dispatch, so
 * the message is passed through rather than summarised. A 200 with an empty string is a reasoning
 * endpoint that spent its budget on the thinking block, which looks alive to every check except this
 * one. And a request that never settles is the shape the retry had: the promise is raced against a
 * timer rather than awaited, and the timer is `unref`'d so it cannot hold a finished process open.
 */
export async function probeProvider(
  provider: LlmProvider,
  options: { readonly timeoutMs?: number } = {},
): Promise<ProbeOutcome> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const started = Date.now();
  // The timer is created outside the promise so it can be a `const` that the code below clears
  // unconditionally: a `finally` that asks "is there a timer" is a branch that can only be false.
  const expiry = deferred<'expired'>();
  const timer = setTimeout(() => expiry.resolve('expired'), timeoutMs);
  // Node's timer would otherwise hold a finished process open for its full timeout, which is the
  // one thing a guard must not do.
  timer.unref();
  // Both outcomes are values, so the whole probe is one race and no exception handling: a rejection
  // becomes `{ error }` beside the timeout's `{ expired }`, and the reader below cannot forget to
  // clear the timer on a path that threw.
  const settled = await Promise.race([
    provider
      .complete({
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        maxTokens: PROBE_MAX_TOKENS,
        temperature: 0,
      })
      .then((answer) => ({ answer }) as const, (error: unknown) => ({ error }) as const),
    expiry.promise.then(() => ({ expired: true }) as const),
  ]);
  clearTimeout(timer);
  if ('expired' in settled) {
    return { answered: false, because: `the endpoint did not answer within ${timeoutMs} ms` };
  }
  if ('error' in settled) {
    const { error } = settled;
    return { answered: false, because: error instanceof Error ? error.message : String(error) };
  }
  const text = typeof settled.answer.text === 'string' ? settled.answer.text.trim() : '';
  if (text === '') {
    return { answered: false, because: 'the endpoint answered with no text, which is not an answer' };
  }
  return { answered: true, because: `answered in ${Date.now() - started} ms with ${JSON.stringify(text.slice(0, 40))}` };
}

/**
 * The step: build the provider the benchmark would use, probe it, and exit non-zero if it is gone.
 *
 * The provider is built from the same three variables the runner reads, so a probe that passes is a
 * probe of the endpoint the reading will actually call — a health check against a different base URL
 * would be a green light for a road nobody drives.
 */
export async function main(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.log(line),
  // Injectable so the step can be tested without a network: a guard that is only exercised by a real
  // dispatch is a guard nobody has run.
  injected?: LlmProvider,
): Promise<number> {
  const target = llmTargetFromEnv(env, { keyOrder: 'vendorFirst' });
  if (target.apiKey === '') {
    log(`the probe needs ${llmKeyHint('vendorFirst')}`);
    return 1;
  }
  const model = target.model;
  // The arm runner's own builder, not a copy of it: a probe that pointed somewhere else would be a
  // green light for a road nobody drives.
  const provider = injected ?? providerFromEnv(env, model);
  const outcome = await probeProvider(provider);
  log(`${outcome.answered ? 'endpoint alive' : 'endpoint unusable'} (${model}): ${outcome.because}`);
  return outcome.answered ? 0 : 1;
}

// `main` itself rather than a wrapper: the wrapper is a function coverage cannot reach from a test,
// and a refusal already returns its code, so the arrow would buy nothing but an uncovered line.
runIfEntry(process.argv[1], import.meta.url, main);
