import type { ChartIR } from '@agentix-e/nl2charts-spec';
import { RULE_KNOWLEDGE } from './knowledge.js';
import { describeMark } from './marks.js';
import { DEFAULT_MAX_SLICES, DEFAULT_MAX_SERIES } from './recommend.js';
import { distinctValues } from './profile.js';
import { supportOf } from './support.js';

export type Severity = 'error' | 'warn';

export interface LintIssue {
  readonly rule: LintRule;
  readonly severity: Severity;
  readonly message: string;
  /**
   * What to do about it.
   *
   * Not a summary of the message: the message names the row ("7 of 9 cells are text"), and this
   * sentence names the change ("point the encoding at the numeric columns"). It comes from
   * `RULE_KNOWLEDGE`, which is total over `LINT_RULES`, so a rule added without a repair sentence is
   * a compile error rather than an issue whose advice is silence.
   */
  readonly hint: string;
}

export const LINT_RULES = [
  'empty-data',
  'missing-title',
  'missing-alt',
  'pie-slice-overflow',
  'pie-negative-value',
  'series-overflow',
  'bar-category-overflow',
  'line-x-not-temporal',
  'duplicate-encoding',
  'scatter-axis-not-quantitative',
  'measure-without-aggregate',
  'print-relies-on-color',
  'tuple-columns-missing',
  'tuple-not-numeric',
  'encoding-unsupported',
] as const;

export type LintRule = (typeof LINT_RULES)[number];

const asArray = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

function fieldNames(ir: ChartIR): string[] {
  return Object.values(ir.encoding).flatMap((value) => asArray(value).map((ref) => ref.field));
}

/** An issue before its repair sentence is attached: the bit every branch above can write. */
type DraftIssue = Omit<LintIssue, 'hint'>;

export function lint(ir: ChartIR): LintIssue[] {
  const issues: DraftIssue[] = [];
  const x = asArray(ir.encoding.x)[0];
  const y = asArray(ir.encoding.y)[0];
  const theta = ir.encoding.theta ?? x;
  const allFields = fieldNames(ir);

  if (ir.data.length === 0) {
    issues.push({ rule: 'empty-data', severity: 'error', message: 'the result set is empty' });
  }
  if (ir.title === undefined || ir.title.length === 0) {
    issues.push({ rule: 'missing-title', severity: 'warn', message: 'a chart without a title cannot be cited' });
  }
  if (ir.alt === undefined || ir.alt.length === 0) {
    issues.push({ rule: 'missing-alt', severity: 'error', message: 'alt text is required before rendering' });
  }
  if (ir.mark === 'pie' || ir.mark === 'funnel') {
    const categories = theta ? distinctValues(ir, theta.field) : [];
    // The same number `toChartIR` admits a pie with, for the reason `series-overflow` names below:
    // a product that draws a twelve-slice pie and then warns that eight is too many has two answers
    // to one question. Five was the guess this rule shipped with, then seven; the cap is the number
    // the corpus priced, so the rule reads the cap.
    if (categories.length > DEFAULT_MAX_SLICES) {
      issues.push({
        rule: 'pie-slice-overflow',
        severity: 'warn',
        message: `${String(categories.length)} slices exceed the readable limit of ${String(DEFAULT_MAX_SLICES)}`,
      });
    }
    const valueRef = y ?? ir.encoding.color;
    if (valueRef && ir.data.some((row) => typeof row[valueRef.field] === 'number' && (row[valueRef.field] as number) < 0)) {
      issues.push({ rule: 'pie-negative-value', severity: 'error', message: 'a pie cannot encode negative values' });
    }
  }
  // The threshold is `toChartIR`'s own cap rather than a second opinion about it: a product that
  // writes a chart and then warns about its own drawing has two answers to "how many series is too
  // many", and the caller cannot tell which one is meant. Eight was the guess this rule shipped with;
  // the cap is the number the corpus priced (§2.325), so the rule names the same one.
  if (ir.encoding.series !== undefined && distinctValues(ir, ir.encoding.series.field).length > DEFAULT_MAX_SERIES) {
    issues.push({
      rule: 'series-overflow',
      severity: 'warn',
      message: `more than ${String(DEFAULT_MAX_SERIES)} series in one chart`,
    });
  }
  if (ir.mark === 'bar' && x && distinctValues(ir, x.field).length > 30) {
    issues.push({
      rule: 'bar-category-overflow',
      severity: 'warn',
      message: 'more than 30 categories; a table is easier to read',
    });
  }
  if (ir.mark === 'line' && x !== undefined && x.type === 'nominal') {
    issues.push({ rule: 'line-x-not-temporal', severity: 'warn', message: 'a line implies an ordered x axis' });
  }
  if (new Set(allFields).size !== allFields.length) {
    issues.push({ rule: 'duplicate-encoding', severity: 'warn', message: 'the same field is encoded twice' });
  }
  // A shape that reads several numbers per row has two failure modes the generic
  // rules cannot see: too few columns, and columns that hold text.
  const tuple = describeMark(ir.mark).tuple;
  if (tuple !== undefined) {
    const cells = asArray(ir.encoding.y).slice(0, tuple);
    if (cells.length < tuple) {
      issues.push({
        rule: 'tuple-columns-missing',
        severity: 'warn',
        message: `${ir.mark} reads ${tuple} numbers per row and was given ${cells.length}`,
      });
    }
    const present = ir.data.flatMap((row) => cells.map((ref) => row[ref.field]));
    const measurable = present.filter((value) => value !== null && value !== undefined);
    const text = measurable.filter(
      (value) =>
        !(typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))),
    );
    // Nulls are missing measurements and are excluded; text is a wrong column.
    // A third is the threshold: below it a legitimate outlier column can pass,
    // above it the encoding is more likely a name match than a meaning match.
    if (text.length * 3 > measurable.length) {
      issues.push({
        rule: 'tuple-not-numeric',
        severity: 'warn',
        message: `${text.length} of ${measurable.length} cells are text`,
      });
    }
  }
  if (ir.mark === 'scatter' && (x === undefined || y === undefined || x.type !== 'quantitative' || y.type !== 'quantitative')) {
    issues.push({
      rule: 'scatter-axis-not-quantitative',
      severity: 'error',
      message: 'both scatter axes must be quantitative',
    });
  }
  if (ir.mark === 'bar' && y !== undefined && y.type === 'quantitative' && y.aggregate === undefined) {
    // A bar is placed by its axis *and* its series, so two rows that agree on both draw in the same
    // place and one number covers the other. That is the defect the rule is named after; "an
    // unaggregated measure" was only ever a proxy for it, and on 770 of the 786 charts it fired on in
    // Text2Vis the proxy was false — `SELECT region, SUM(sales) … GROUP BY region` is one row per bar,
    // and telling that caller their aggregation was forgotten names the one thing they did.
    const series = (ir.encoding.color ?? ir.encoding.series)?.field;
    const places = new Set(
      ir.data.map(
        (row) => `${x === undefined ? '' : String(row[x.field])}\u0000${series === undefined ? '' : String(row[series])}`,
      ),
    );
    if (x === undefined || places.size < ir.data.length) {
      issues.push({ rule: 'measure-without-aggregate', severity: 'warn', message: 'two rows draw in the same bar' });
    }
  }
  if (ir.theme === 'print' && ir.encoding.color !== undefined && ir.encoding.series === undefined) {
    issues.push({ rule: 'print-relies-on-color', severity: 'warn', message: 'print output loses colour distinctions' });
  }
  // Last, because it is the summary: every rule above can still be broken on a
  // chart that cannot be drawn at all. This one asks the same question the
  // compiler asks, so the linter and the renderer can never disagree about
  // whether an IR is drawable — they read one function.
  const support = supportOf(ir);
  if (!support.supported) {
    issues.push({ rule: 'encoding-unsupported', severity: 'error', message: support.missing.join('; ') });
  }

  // The hint is attached here rather than at each of the fifteen call sites: a table read in one
  // place is one place to change, and the alternative — fifteen literals — is fifteen chances for the
  // advice to drift from the rule that fired.
  return issues.map((issue) => ({ ...issue, hint: RULE_KNOWLEDGE[issue.rule].fix }));
}

export function isRenderable(issues: readonly LintIssue[]): boolean {
  return issues.every((issue) => issue.severity !== 'error');
}
