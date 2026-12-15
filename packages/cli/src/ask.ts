import { createHttpProvider } from '@agentix-e/nl2charts-ai';
import type { LlmProvider } from '@agentix-e/nl2charts-ai';
import type { Runner } from '@agentix-e/nl2charts-core';
import type { AskOptions } from '@agentix-e/nl2charts-mcp';
import { readCatalog } from '@agentix-e/nl2charts-node';

/**
 * The model, when the deployment asked for one.
 *
 * ## Why a flag and not an environment variable
 *
 * A server that starts calling a paid endpoint because the environment happened to hold a key is a
 * surprise invoice: `docker run -e DEEPSEEK_API_KEY=…` would turn every `run_sql` session into one
 * that also offers `ask_question`, and the difference is invisible from `tools/list` until the bill
 * arrives. `--llm <base-url>` is the consent, and it names the endpoint rather than a vendor, so the
 * provider stays swappable: this file knows an OpenAI-compatible URL and a model name, and nothing
 * about which company answers.
 *
 * ## Why the key is not a flag
 *
 * A command line is visible in `ps` and lands in shell history. The key comes from the environment,
 * under three names, in the order a deployment already has one: the product's own name first, then
 * the two providers this repository's evaluations use. Three names and one rule — the first that is
 * set wins — rather than a search for the prettiest.
 *
 * ## Why the model has no default
 *
 * A default model name is a default vendor by another spelling. `--model` is required when `--llm`
 * is given, and the refusal names both flags.
 */

/** The environment variables a key may arrive under, in priority order. */
export const KEY_ENV = ['NL2CHARTS_API_KEY', 'DEEPSEEK_API_KEY', 'ZHIPU_API_KEY'] as const;

/** A configured endpoint: everything `createHttpProvider` needs and nothing about the question. */
export interface Endpoint {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
}

/**
 * What the flags came to.
 *
 * Three outcomes rather than an optional value and an exception, because the caller has to tell them
 * apart: `none` is a server with six tools, `ready` is a server with seven, and `refused` is a
 * command line that must not start — a server that opened the database and then discovered its own
 * argument was incomplete leaves a lock behind for a run that did nothing.
 */
export type EndpointChoice =
  | { readonly kind: 'none' }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'ready'; readonly endpoint: Endpoint };

/**
 * Resolve `--llm` / `--model` against the environment.
 *
 * A blank `--llm` counts as absent: `--llm=` in a shell script that meant to interpolate a variable
 * produces an empty string, and a base URL of `""` would make every call fail at the transport
 * layer instead of here, where the message can say what to do.
 */
export function endpointOf(flags: { llm?: string; model?: string }, env: Record<string, string | undefined>): EndpointChoice {
  const baseUrl = flags.llm?.trim();
  if (baseUrl === undefined || baseUrl.length === 0) return { kind: 'none' };
  const model = flags.model?.trim();
  if (model === undefined || model.length === 0) {
    return { kind: 'refused', reason: '--llm needs --model: an endpoint with no model name cannot answer' };
  }
  const name = KEY_ENV.find((key) => (env[key] ?? '').trim().length > 0);
  if (name === undefined) {
    return {
      kind: 'refused',
      reason: `--llm needs an API key in ${KEY_ENV.join(' or ')}; none is set`,
    };
  }
  return { kind: 'ready', endpoint: { baseUrl, model, apiKey: (env[name] as string).trim() } };
}

/** The provider an endpoint becomes. A function so a test can replace the network and nothing else. */
export type ProviderFactory = (endpoint: Endpoint) => LlmProvider;

export const providerFor: ProviderFactory = (endpoint) =>
  createHttpProvider({ baseUrl: endpoint.baseUrl, model: endpoint.model, apiKey: endpoint.apiKey });

/**
 * The tables to answer about, read from the database the host just opened.
 *
 * A failed read is returned rather than thrown: `run_sql` still works against a database whose
 * catalog this reader does not know, and a host that refused to start would trade six working tools
 * for a seventh. The caller decides what to say, and it says it on stderr.
 */
export async function askOptionsFor(
  runner: Runner,
  endpoint: Endpoint,
  makeProvider: ProviderFactory = providerFor,
  maxRepairs?: number,
): Promise<{ readonly ask: AskOptions } | { readonly error: string }> {
  try {
    const catalog = await readCatalog(runner);
    // The catalog's tables go in as they are. `CatalogTable` and the server's `SchemaTable` are
    // structurally the same shape — name, columns with a name, a type and an optional comment,
    // optional join hints — and assigning one to the other is the check that they stay that way: a
    // field this file forgot to carry would be a compile error here rather than a schema card that
    // quietly lost its comments.
    // The repair budget is absent unless the deployment asked for one: the shipped recipe's
    // `SqlRecipe.repairs` is what the server applies when no override is passed.
    return {
      ask: {
        provider: makeProvider(endpoint),
        schema: catalog.tables,
        ...(maxRepairs === undefined ? {} : { maxRepairs }),
      },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
