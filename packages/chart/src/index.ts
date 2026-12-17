export { distinctValues, inferType, isCalendarColumn, profileRows, refFor } from './profile.js';
export type { FieldProfile } from './profile.js';
export { enumerateCandidates } from './candidates.js';
export type { Candidate } from './candidates.js';
export { LINT_RULES, isRenderable, lint } from './lint.js';
export type { LintIssue, LintRule, Severity } from './lint.js';
export { MARK_CHOICE, RULE_KNOWLEDGE, knowledgeTables, ruleKnowledge } from './knowledge.js';
export type { MarkChoice, MarkKnowledgeEntry, RuleKnowledge, RuleKnowledgeEntry } from './knowledge.js';
export { compileToECharts } from './compile.js';
export type { EChartsOption } from './compile.js';
export { compileToMatplotlib, TICK_CROWD, TICK_LENGTH, TICK_ROTATION, TICK_UPRIGHT, TITLE_WIDTH, tickTilt, wrappedTitle } from './matplotlib.js';
export { pooledDistribution } from './histogram.js';
export type { Bin, Distribution } from './histogram.js';
export { meltWide } from './melt.js';
export type { WideTable } from './melt.js';
export { supportOf } from './support.js';
export type { SupportVerdict } from './support.js';
export { MARKS, describeMark, needsClause } from './marks.js';
export type { MarkSpec } from './marks.js';
export {
  CHART_CUES,
  RECOMMENDABLE_MARKS,
  histogramReading,
  mentionsColumn,
  namesColumn,
  readCues,
  recommendChart,
  toChartIR,
} from './recommend.js';
export { admittedOptions, assistedChartIR, assistedMark, MARK_GLOSS, MARK_OPTIONS } from './assist.js';
export type { AssistedChart, AssistedDecision, AssistingChartIROptions, MarkAdvisor, MarkName, MarkOption } from './assist.js';
export type {
  ChartChoice,
  ChartIROptions,
  Cue,
  CueKind,
  CueRule,
  HistogramReading,
  RecommendableMark,
  Recommendation,
  RecommendOptions,
  Refusal,
  ShapeCounts,
} from './recommend.js';
export { SYSTEM_CONFIG_KEYS, recommendOptionsOf } from './config.js';
export type { RecommendOptionsFromConfig } from './config.js';
export {
  CHART_CONSTRAINTS,
  CHART_CONSTRAINT_IDS,
  SHIPPED_CHART_CONSTRAINTS,
  applyChartConstraints,
  chartConstraint,
  countGroupColor,
  filterLiteralCoercion,
  markFromEncoding,
  questionColumn,
} from './constraints.js';
export type { ChartConstraint, ChartConstraintId, DraftChart, DraftFieldTypes } from './constraints.js';
