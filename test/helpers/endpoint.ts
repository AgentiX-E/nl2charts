/**
 * A real HTTP endpoint that speaks the OpenAI chat-completions shape.
 *
 * The harness talks to endpoints over HTTP; the only way to test that path without
 * stubbing our own code is to put an endpoint on the other end. This one is an
 * `http.Server` on a loopback port, so `fetch`, timeouts, status codes and retry policy
 * all behave exactly as they do against a provider — the answers are decided by the test.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request as the endpoint saw it. */
export interface EndpointRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: {
    readonly model?: string;
    readonly messages?: readonly { readonly role?: string; readonly content?: string }[];
    readonly temperature?: number;
    readonly max_tokens?: number;
    readonly response_format?: { readonly type?: string };
  };
  /** The prompt text, joined, for tests that key their answer on it. */
  readonly prompt: string;
  /**
   * How many requests this server is answering right now, this one included.
   *
   * A provider's rate limit is a function of concurrent requests, not of requests: an endpoint
   * that answers twelve pings one at a time and refuses the eighth simultaneous one is healthy
   * to a serial prober and closed to a run. This is the number that lets a test say so.
   */
  readonly inFlight: number;
}

export interface EndpointReply {
  readonly status?: number;
  readonly content?: string;
  /** Milliseconds to wait before answering, for deadline tests. */
  readonly delayMs?: number;
  /**
   * Reasoning tokens to bill inside `completion_tokens`, the way a thinking endpoint reports them.
   *
   * Absent by default, so every existing test still answers like a chat endpoint that says nothing
   * about deliberation — which is the state of every run before the column existed.
   */
  readonly reasoningTokens?: number;
  /**
   * Why the endpoint says it stopped, when a test needs it to have been cut off.
   *
   * `stop` by default, which is what a healthy endpoint says. `length` is the one that matters:
   * a reply cut at the answer cap is a reply the pipeline must report as truncated rather than
   * present as the model's whole answer, and a fixture that could only ever say `stop` made that
   * path untestable without a live endpoint that happens to overrun its budget.
   */
  readonly finishReason?: 'stop' | 'length' | 'content_filter';
  /** Overrides the whole body, for malformed-response tests. */
  readonly raw?: string;
}

export interface EndpointOptions {
  /** Decides the answer for the n-th request (0-based). */
  readonly reply: (request: EndpointRequest, index: number) => EndpointReply | string;
  /**
   * Hold every reply until this many requests have arrived, then decide them together.
   *
   * A provider's 429 is a function of simultaneous requests. A test that sleeps and hopes four
   * fetches overlap is flaky under a loaded event loop: the requests arrive one by one and none
   * ever sees `inFlight > 2`. With a quorum, concurrency is a fact the endpoint guarantees rather
   * than a timing coincidence, so the reply callback sees the real in-flight count for every
   * request in the wave. Requests beyond the quorum are decided on arrival.
   */
  readonly awaitQuorum?: number;
}

export interface Endpoint {
  readonly url: string;
  readonly requests: readonly EndpointRequest[];
  close(): Promise<void>;
}

export async function startEndpoint(options: EndpointOptions): Promise<Endpoint> {
  const requests: EndpointRequest[] = [];
  // Counted here rather than in each test, because the tests that need it are the ones about a
  // provider under load and a hand-rolled counter in each of them would drift from the server.
  let inFlight = 0;
  // A quorum holds requests until N have arrived, so the reply callback observes the concurrency
  // the run will actually impose instead of relying on the event loop to overlap four fetches.
  const quorum = options.awaitQuorum;
  type Held = { seen: EndpointRequest; index: number; response: ServerResponse };
  let held: Held[] = [];

  const answer = (seen: EndpointRequest, index: number, response: ServerResponse): void => {
    const decided = options.reply(seen, index);
    const reply: EndpointReply = typeof decided === 'string' ? { content: decided } : decided;
    const send = (): void => {
      inFlight -= 1;
      const status = reply.status ?? 200;
      const payload =
        reply.raw ??
        JSON.stringify({
          model: seen.body.model ?? 'test-model',
          choices: [{ finish_reason: reply.finishReason ?? 'stop', message: { role: 'assistant', content: reply.content ?? '' } }],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 3,
            ...(reply.reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reply.reasoningTokens } }),
          },
        });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(payload);
    };
    if (reply.delayMs === undefined) send();
    else setTimeout(send, reply.delayMs);
  };

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      inFlight += 1;
      const text = Buffer.concat(chunks).toString('utf8');
      let body: EndpointRequest['body'] = {};
      try {
        body = JSON.parse(text) as EndpointRequest['body'];
      } catch {
        body = {};
      }
      const prompt = (body.messages ?? []).map((message) => message.content ?? '').join('\n');
      const seen: EndpointRequest = {
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body,
        prompt,
        inFlight,
      };
      const index = requests.length;
      requests.push(seen);

      if (quorum !== undefined && held.length + 1 < quorum) {
        // Waiting for the quorum: hold this request without deciding it. When the quorum completes,
        // all held requests are decided together at the same fixed in-flight snapshot.
        held.push({ seen, index, response });
      } else if (quorum !== undefined && held.length > 0) {
        // This request completes the quorum. Decide the whole wave at one snapshot taken before any
        // send decrements the counter, so the reply callback sees the real concurrency.
        const wave = [...held, { seen, index, response }];
        held = [];
        const snapshot = wave.length;
        for (const item of wave) {
          answer({ ...item.seen, inFlight: snapshot }, item.index, item.response);
        }
      } else {
        // No quorum configured, or requests arriving after one completed: decide immediately with
        // the genuine live in-flight count, exactly as before this option existed.
        answer(seen, index, response);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(address.port)}/v1`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
