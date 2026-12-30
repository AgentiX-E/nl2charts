/**
 * The end-to-end adapter: result rows in, a chart the host can render out.
 *
 * This module adds no chart logic. It calls the kernel in the order the kernel documents
 * (`profileRows → recommendChart → toChartIR → lint → supportOf → compileToECharts`) and wraps
 * the result in the two things a generative-UI host needs and the kernel does not provide:
 * component props that carry no data, and a record of who decided the mark.
 *
 * That record is the whole reason this file exists. A model asked to draw a chart will offer a
 * `preferredMark`, and a host that passes it through has handed the mark to the model — after
 * which the recommender's rules, the admissions and the cue table are decoration. So the mark is
 * chosen here, from the result set and the question, and a preference is recorded as
 * `preferredMarkAdopted: false` rather than honoured. The model still decides *what the chart
 * says* (which query, what the alt text claims); it does not decide *what shape* is drawn.
 *
 * `numericProps` is a reading, not a constant: it counts the numbers in the props this function
 * returns. The props are a query reference and a sentence, so the count is zero — and if a later
 * change adds a `limit: 20`, the reading says 1 and the test that pins zero fails, which is the
 * point of computing it rather than asserting it.
 */
import {
  compileToECharts,
  isRenderable,
  lint,
  profileRows,
  recommendChart,
  supportOf,
  toChartIR,
} from '@agentix-e/nl2charts-chart';
import type { EChartsOption, LintIssue, RecommendableMark, SupportVerdict } from '@agentix-e/nl2charts-chart';
import { hashRows } from '@agentix-e/nl2charts-core';
import { createCallbackRuntime, isNl2ChartsError, toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import type {
  ChartIR,
  Dimensions,
  ObservabilityOptions,
  PipelineCallbacks,
  ValidationIssue,
  ValidationValidator,
} from '@agentix-e/nl2charts-spec';

export interface CompileChartRequest {
  /** The question the chart answers, in the user's words. Read by the recommender's cues. */
  readonly question: string;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  /** The result set's column order, when the caller knows it. */
  readonly columns?: readonly string[];
  /** The caller's preference. Recorded; the server's decision wins. */
  readonly preferredMark?: string;
  readonly title?: string;
  readonly alt?: string;
  /** A reference to the result set. Derived from the rows when absent, so it is stable. */
  readonly queryRef?: string;
  /**
   * How a derived `queryRef` treats row order. Default `as-given`: the same rows in another order
   * are another reference. `sorted` derives the same reference for the same row multiset.
   */
  readonly queryRefOrder?: 'as-given' | 'sorted';
  /** Optional observability for the synchronous chart-compile surface. */
  readonly observability?: ObservabilityOptions;
  /** Optional observation callbacks (sync only) for the chart-compile surface. */
  readonly callbacks?: PipelineCallbacks;
  /** Host dimensions attached to this compile's events and nodes. */
  readonly dimensions?: Dimensions;
}

export interface ChartComponentProps {
  readonly queryRef: string;
  readonly alt: string;
}

export interface CompiledChart {
  /** The mark the server chose. */
  readonly mark: RecommendableMark;
  /** Always `server`. Present so a host can assert it rather than assume it. */
  readonly decidedBy: 'server';
  /** What the caller asked for, when it asked. */
  readonly preferredMark?: string;
  /** Whether the caller's preference happened to be the server's choice. */
  readonly preferredMarkAdopted: boolean;
  readonly option: EChartsOption;
  readonly props: ChartComponentProps;
  /** Numbers found in `props`. Zero is the promise; this is its reading. */
  readonly numericProps: number;
  readonly renderable: boolean;
  readonly ir: ChartIR;
  readonly lint: readonly LintIssue[];
  readonly support: SupportVerdict;
}

/** Count the numbers in a value, however deeply they are nested. */
export function numericValuesIn(value: unknown): number {
  if (typeof value === 'number') return 1;
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + numericValuesIn(item), 0);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).reduce<number>((total, item) => total + numericValuesIn(item), 0);
  }
  return 0;
}

/**
 * Compile a chart for a host.
 *
 * Throws `NL2C_E_NOT_SUPPORTED` — never a half-drawn chart — when the result set carries no
 * admissible mark. The refusal names the marks that were ruled out and why, because "cannot
 * draw this" without a reason sends a caller back to the same question.
 */
export function compileChart(request: CompileChartRequest): CompiledChart {
  const runtime = createCallbackRuntime({
    ...(request.callbacks === undefined ? {} : { callbacks: request.callbacks }),
    ...(request.observability === undefined ? {} : { observability: request.observability }),
    ...(request.dimensions === undefined ? {} : { dimensions: request.dimensions }),
    surface: 'chart_compile',
  });
  const trace = runtime.startTrace('chart_compile', { question: request.question });
  const reportValidation = (
    validator: ValidationValidator,
    ok: boolean,
    issues: readonly ValidationIssue[] = [],
  ): void => {
    const node = runtime.startNode('validate', { validator, target: 'chart_ir' });
    runtime.validation({
      stage: 'render',
      validator,
      target: 'chart_ir',
      ok,
      ...(ok ? {} : { reason: issues[0]?.code ?? 'invalid' }),
      ...(issues.length === 0 ? {} : { issues }),
    });
    node.end({
      payload: { ok, ...(ok ? {} : { reason: issues[0]?.code ?? 'invalid' }), issues: issues.map((issue) => issue.code) },
      status: ok ? 'ok' : 'skipped',
    });
  };
  const run = (): CompiledChart => {
    if (request.rows.length === 0) {
      throw toNl2ChartsError('NL2C_E_EMPTY_RESULT', 'the result set has no rows, so there is nothing to draw', undefined, {
        question: request.question,
      });
    }
    const recommendNode = runtime.startNode('chart.recommend', {
      rows: request.rows.length,
      ...(request.columns === undefined ? {} : { columns: request.columns.length }),
    });
    const profiles = profileRows(request.rows, request.columns);
    // The row count travels with the profiles because the recommender cannot infer it: twelve
    // countries and twelve thousand sales profile the same. Three admissions read it — the derived
    // boxplot, a candlestick's sequence, and the counted measure of a table that has no measure
    // column — so leaving it out did not make three marks less likely, it made them unreachable. On
    // nvBench 2.0's 750 dev questions the adapter answered 324 of them "no mark can draw this" and
    // chose the gold mark for 269; with this one number it chose it for 647 and answered all 750. The
    // sixty refusals that survived were a second defect, in the counted measure's own condition, and
    // fixing it in round 297 spoke for them — see `countMeasure` for the argument and the corpus that
    // made it.
    const choice = recommendChart(request.question, profiles, { rows: request.rows.length });
    const best = choice.recommendations[0];
    if (best === undefined) {
      recommendNode.end({ payload: {}, status: 'error', errorCode: 'NL2C_E_NOT_SUPPORTED' });
      throw toNl2ChartsError('NL2C_E_NOT_SUPPORTED', 'no mark can draw this result set', undefined, {
        refused: choice.refused.map((refusal) => `${refusal.mark}: ${refusal.reason}`),
        shape: choice.shape,
      });
    }
    recommendNode.end({ payload: { mark: best.mark } });

    const ir = toChartIR(request.question, request.rows, {
      mark: best.mark,
      ...(request.columns === undefined ? {} : { columns: request.columns }),
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(request.alt === undefined ? {} : { alt: request.alt }),
    });
    const lintNode = runtime.startNode('chart.lint', {
      rows: request.rows.length,
      ...(request.columns === undefined ? {} : { columns: request.columns.length }),
    });
    const issues = lint(ir);
    lintNode.end({ payload: { lintCount: issues.length } });
    const errorIssues = issues.filter((issue) => issue.severity === 'error');
    reportValidation(
      'chart.ir',
      errorIssues.length === 0,
      issues.map((issue) => ({ code: issue.rule, severity: issue.severity })),
    );
    const support = supportOf(ir);
    const props: ChartComponentProps = {
      queryRef:
        request.queryRef ??
        `query:${hashRows(request.rows, request.queryRefOrder === 'sorted' ? { order: 'sorted' } : undefined)}`,
      alt: request.alt ?? request.question,
    };
    const renderNode = runtime.startNode('chart.render', {
      rows: request.rows.length,
      ...(request.columns === undefined ? {} : { columns: request.columns.length }),
    });
    const option = compileToECharts(ir);
    const renderable = isRenderable(issues) && support.supported;
    renderNode.end({ payload: { mark: best.mark, renderable } });
    reportValidation('chart.renderable', renderable);

    return {
      mark: best.mark,
      decidedBy: 'server',
      ...(request.preferredMark === undefined ? {} : { preferredMark: request.preferredMark }),
      preferredMarkAdopted: request.preferredMark === best.mark,
      option,
      props,
      numericProps: numericValuesIn(props),
      renderable,
      ir,
      lint: issues,
      support,
    };
  };
  try {
    const compiled = run();
    runtime.finishTrace(trace, { status: 'ok', stage: 'render' });
    return compiled;
  } catch (error) {
    const code = isNl2ChartsError(error) ? error.code : undefined;
    const status = code === 'NL2C_E_NOT_SUPPORTED' || code === 'NL2C_E_EMPTY_RESULT' ? 'refused' : 'error';
    runtime.finishTrace(trace, { status, ...(code === undefined ? {} : { errorCode: code }) });
    throw error;
  }
}
