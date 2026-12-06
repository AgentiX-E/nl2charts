/**
 * The error vocabulary a host sees, and the repair sentence each one carries.
 *
 * Every code in the product's closed set is mapped here, and a test asserts that the map is
 * exhaustive: a new `NL2C_E_*` code that nobody translated would otherwise reach a host as an
 * unmapped string, which is how an adapter starts inventing its own taxonomy. Three codes are
 * the adapter's own — they describe a presentation failure, not a product one, and they are
 * spelled in the same uppercase style so a host can branch on one namespace.
 */
import type { ErrorCode } from '@agentix-e/nl2charts-spec';

/** What a host should tell the model, and whether resending the same program can help. */
export interface ErrorMapping {
  /** One sentence: what happened. */
  readonly message: string;
  /** One sentence: what to do instead. Imperative, because it is read as an instruction. */
  readonly repair: string;
  /** Whether the identical request may succeed later (a timeout) or never will (a bad argument). */
  readonly retryable: boolean;
}

const UPSTREAM: Readonly<Record<ErrorCode, ErrorMapping>> = {
  NL2C_E_GUARD_REJECTED: {
    message: 'The statement was refused before it ran.',
    repair: 'Ask for a read-only question; a statement that writes, or that the guard cannot classify, is not accepted.',
    retryable: false,
  },
  NL2C_E_ENGINE_UNAVAILABLE: {
    message: 'The database is not reachable.',
    repair: 'Report the outage; do not rewrite the question, because the question was never the problem.',
    retryable: true,
  },
  NL2C_E_ENGINE_FAILED: {
    message: 'The database rejected the statement.',
    repair: 'Read the engine message in the evidence and change the column or the shape it names.',
    retryable: false,
  },
  NL2C_E_LIMIT_EXCEEDED: {
    message: 'The request asked for more rows than the deployment allows.',
    repair: 'Lower the limit or aggregate first; the cap is a permission, not a suggestion.',
    retryable: false,
  },
  NL2C_E_TIMEOUT: {
    message: 'The statement ran out of time.',
    repair: 'Narrow the question or add a filter; resending the same statement will time out again.',
    retryable: false,
  },
  NL2C_E_INVALID_IR: {
    message: 'The chart description does not satisfy its schema.',
    repair: 'Re-emit the chart call with the arguments the component signature lists.',
    retryable: false,
  },
  NL2C_E_INVALID_INPUT: {
    message: 'An argument is missing or has the wrong type.',
    repair: 'Match the tool schema exactly; extra arguments are not ignored.',
    retryable: false,
  },
  NL2C_E_LLM_UNAVAILABLE: {
    message: 'The model endpoint is not reachable.',
    repair: 'Report the outage; the answer cannot be repaired by editing the program.',
    retryable: true,
  },
  NL2C_E_LLM_REJECTED: {
    message: 'The model endpoint refused the request.',
    repair: 'Report the refusal with its detail; it is a deployment problem, not a prompt problem.',
    retryable: false,
  },
  NL2C_E_LLM_INVALID_RESPONSE: {
    message: 'The model replied with something that is not a program.',
    repair: 'Resend with the response format restated; keep the question unchanged.',
    retryable: true,
  },
  NL2C_E_LLM_TRUNCATED: {
    message: 'The model ran out of answer budget mid-program.',
    repair: 'Ask for fewer components per reply, or raise the budget; the reply was cut, not refused.',
    retryable: true,
  },
  NL2C_E_CONTRACT_VIOLATION: {
    message: 'A port or a program does not have the shape the contract froze.',
    repair: 'Pass the value the contract describes; the adapter will not guess a missing member.',
    retryable: false,
  },
  NL2C_E_NOT_SUPPORTED: {
    message: 'The request asks for something this deployment does not do.',
    repair: 'Stay inside the vocabulary the schema or the mark list offers.',
    retryable: false,
  },
  NL2C_E_EMPTY_RESULT: {
    message: 'The query ran and matched nothing.',
    repair: 'Loosen the filter or check the value spelling; an empty result is not an answer.',
    retryable: false,
  },
  NL2C_E_UNSUPPORTED_QUESTION: {
    message: 'The question names nothing this deployment can answer.',
    repair: 'Rephrase using the vocabulary the schema card lists.',
    retryable: false,
  },
};

/** Codes that exist only at the presentation boundary. */
export const PRESENTATION_CODES = ['A2UI_SURFACE_INVALID', 'EMAIL_UNSAFE', 'TOOL_ARGUMENT_DENIED'] as const;
export type PresentationCode = (typeof PRESENTATION_CODES)[number];

const PRESENTATION: Readonly<Record<PresentationCode, ErrorMapping>> = {
  A2UI_SURFACE_INVALID: {
    message: 'The program cannot be projected as an A2UI surface.',
    repair: 'Give every component a name and make exactly one of them the root.',
    retryable: false,
  },
  EMAIL_UNSAFE: {
    message: 'The rendered chart contains active content an email must not carry.',
    repair: 'Remove the script, the event handler or the external reference; the sanitizer already tried.',
    retryable: false,
  },
  TOOL_ARGUMENT_DENIED: {
    message: 'A tool argument is on the deny list, or the value looks like SQL.',
    repair: 'Send a question or a query reference; the tool does not accept statements.',
    retryable: false,
  },
};

/** Every code a host can receive, mapped to what it should say and whether a retry can help. */
export const ERROR_MAP: Readonly<Record<ErrorCode | PresentationCode, ErrorMapping>> = { ...UPSTREAM, ...PRESENTATION };

const UNKNOWN: ErrorMapping = {
  message: 'The failure has no adapter mapping.',
  repair: 'Show the raw code to a human; do not guess a repair for a code this version does not know.',
  retryable: false,
};

/**
 * Turn a set of codes into one repair instruction for the model.
 *
 * Deduplicated and sorted: a program that failed four times on the same code should produce one
 * paragraph, not four, and a list whose order depends on the order failures arrived is a list
 * that reads differently on two runs of the same case.
 */
export function errorsToRepairPrompt(codes: readonly string[]): string {
  const unique = [...new Set(codes)].sort();
  const lines = unique.map((code) => {
    const mapping = (ERROR_MAP as Readonly<Record<string, ErrorMapping>>)[code] ?? UNKNOWN;
    const retry = mapping.retryable ? 'may be retried unchanged' : 'do not resend unchanged';
    return `- ${code}: ${mapping.message} ${mapping.repair} (${retry})`;
  });
  return [
    'The previous presentation was rejected. Change only what these lines name, then resend the changed statements.',
    ...lines,
  ].join('\n');
}
