/**
 * Result validation as a pure function.
 *
 * The runner, the OpenUI adapter and the MCP tools all hand a result across a boundary; the same
 * schema check gives each of them a `{ok, issues}` answer that can be reported as one
 * `result.schema` validation event without throwing.
 */
import { ResultSchema } from './ir.js';
import { MAX_VALIDATION_ISSUES } from './telemetry.js';
import type { ValidationIssue } from './telemetry.js';

export interface ValidateResultOptions {
  /** Upper bound on reported issues; defaults to `MAX_VALIDATION_ISSUES`. */
  readonly maxIssues?: number;
}

export interface ValidationOutcome {
  readonly ok: boolean;
  readonly issues: readonly ValidationIssue[];
}

export function validateResult(input: unknown, options: ValidateResultOptions = {}): ValidationOutcome {
  const parsed = ResultSchema.safeParse(input);
  if (parsed.success) return { ok: true, issues: [] };
  const requested = options.maxIssues;
  const limit =
    requested !== undefined && Number.isFinite(requested) && requested >= 0
      ? Math.floor(requested)
      : MAX_VALIDATION_ISSUES;
  const issues: ValidationIssue[] = parsed.error.issues.slice(0, limit).map((issue) => {
    const path = issue.path.map(String).join('.');
    return path.length === 0
      ? { code: issue.code, severity: 'error' as const }
      : { code: issue.code, path, severity: 'error' as const };
  });
  return { ok: false, issues };
}
