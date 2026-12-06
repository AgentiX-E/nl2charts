/**
 * Error surface shared by every package. The brand is registered through
 * Symbol.for so that two copies of the library loaded in one process still
 * recognise each other's errors (PLT6). Never use `instanceof` across a package
 * boundary.
 */
const BRAND = Symbol.for('@agentix-e/nl2charts/error');

export const ERROR_CODES = [
  'NL2C_E_GUARD_REJECTED',
  'NL2C_E_ENGINE_UNAVAILABLE',
  'NL2C_E_ENGINE_FAILED',
  'NL2C_E_LIMIT_EXCEEDED',
  'NL2C_E_TIMEOUT',
  'NL2C_E_INVALID_IR',
  'NL2C_E_INVALID_INPUT',
  'NL2C_E_LLM_UNAVAILABLE',
  'NL2C_E_LLM_REJECTED',
  'NL2C_E_LLM_INVALID_RESPONSE',
  /**
   * The endpoint spent the whole answer budget and had nothing left to say.
   *
   * Distinct from `NL2C_E_LLM_INVALID_RESPONSE` because the repairs are opposite. An invalid
   * response is a property of the endpoint; a truncation is a property of a number this library
   * chose, and the repair is a larger number. Folding the two together cost a measured run: the
   * harness counts `NL2C_E_LLM*` as an outage, so a 4,096-token budget reported itself as an
   * endpoint that had gone away and the outage guard discarded 130 calls that were never made.
   */
  'NL2C_E_LLM_TRUNCATED',
  'NL2C_E_CONTRACT_VIOLATION',
  'NL2C_E_NOT_SUPPORTED',
  /**
   * The statement ran and returned nothing.
   *
   * A separate code because the repair is different in kind from `NL2C_E_NOT_SUPPORTED`: an
   * unsupported question needs a better vocabulary, an empty result needs a look at the data.
   * Reporting an empty result as an answer would turn "the query matched nothing" into "the
   * answer is nothing", which is the failure mode the graph pipeline's negative controls exist
   * to catch.
   */
  'NL2C_E_EMPTY_RESULT',
  /**
   * The question is outside the capability domain — no vocabulary in the schema names it.
   *
   * The generator throws `NL2C_E_NOT_SUPPORTED`; a caller that answers end to end reports this
   * code instead, because from outside the pipeline "the generator had no rule" and "the
   * question asked for something this deployment cannot do" are the same fact, and a client
   * branching on it should not have to know which layer refused.
   */
  'NL2C_E_UNSUPPORTED_QUESTION',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorDetail {
  readonly [key: string]: unknown;
}

export class Nl2ChartsError extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorDetail;
  readonly [BRAND] = true;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown; details?: ErrorDetail }) {
    super(message, options && 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'Nl2ChartsError';
    this.code = code;
    this.details = options?.details ?? {};
  }

  toJSON(): { name: string; code: ErrorCode; message: string; details: ErrorDetail } {
    return { name: this.name, code: this.code, message: this.message, details: this.details };
  }
}

export function isNl2ChartsError(value: unknown): value is Nl2ChartsError {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[BRAND] === true &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

export function toNl2ChartsError(
  code: ErrorCode,
  message: string,
  cause?: unknown,
  details?: ErrorDetail,
): Nl2ChartsError {
  const options: { cause?: unknown; details?: ErrorDetail } = {};
  if (cause !== undefined) options.cause = cause;
  if (details !== undefined) options.details = details;
  return new Nl2ChartsError(code, message, options);
}
