/** Types for the coverage reading builder/checker. */

export const DIMENSIONS: readonly ['lines', 'statements', 'branches', 'functions'];
export const MAIN_SOURCE: string;
export const EVAL_SOURCE: string;
export const THRESHOLD: number;

export interface DimensionRow {
  pct: number | null;
  covered: number;
  total: number;
}

export interface MainBlock {
  files: number;
  threshold?: number;
  source: string;
  tests?: string;
  lines: DimensionRow;
  statements: DimensionRow;
  branches: DimensionRow;
  functions: DimensionRow;
}

export interface EvalBlock {
  files: number;
  threshold?: number;
  source: string;
  lines: number | null;
  statements: number | null;
  branches: number | null;
  functions: number | null;
  totals: Record<'lines' | 'statements' | 'branches' | 'functions', { covered: number; total: number }>;
}

export interface CoverageReading {
  round: number | null;
  main: MainBlock;
  eval: EvalBlock;
  packages: Record<string, Record<string, number | null>>;
  problems: string[];
}

export function mainBlock(
  summary: Record<string, unknown>,
  options?: { threshold?: number },
): { block: MainBlock; packages: Record<string, Record<string, number | null>>; problems: string[] };

export function evalBlock(
  summary: Record<string, unknown>,
  options?: { threshold?: number },
): { block: EvalBlock; problems: string[] };

export function buildReading(input: {
  round: number | null;
  mainSummary: Record<string, unknown>;
  evalSummary: Record<string, unknown>;
  threshold?: number;
  tests?: string;
}): CoverageReading;

export function checkReading(
  reading: unknown,
  options?: { mainSummary?: Record<string, unknown>; evalSummary?: Record<string, unknown>; threshold?: number },
): string[];

export interface LegacyAuditEntry {
  path: string;
  round: number | null;
  accepted: boolean;
  missingThreshold: string[];
  missingSource: string[];
  mainMirrorsEval: boolean;
  categories: string[];
  problems: string[];
}

export interface LegacyCoverageAudit {
  kind: 'legacy-coverage-audit';
  readOnly: true;
  rewritten: false;
  threshold: number;
  entries: LegacyAuditEntry[];
  summary: { files: number; accepted: number; refused: number };
}

export function auditLegacyReadings(
  entries: readonly { path: string; reading: unknown }[],
  options?: { mainSummary?: Record<string, unknown>; evalSummary?: Record<string, unknown>; threshold?: number },
): LegacyCoverageAudit;
