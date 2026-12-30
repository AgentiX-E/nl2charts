export {
  AGGREGATES,
  CONTRACT_VERSION,
  ChartIRSchema,
  EncodingSchema,
  FIELD_TYPES,
  FieldRefSchema,
  MetricQuerySchema,
  ProvenanceSchema,
  ResultSchema,
  SERIES_TYPES,
  THEMES,
  parseChartIR,
  safeParseChartIR,
} from './ir.js';
export type { Aggregate, ChartIR, ChartType, Encoding, FieldRef, FieldType, MetricQuery, Provenance, Result, Theme } from './ir.js';
export { ERROR_CODES, Nl2ChartsError, isNl2ChartsError, toNl2ChartsError } from './errors.js';
export type { ErrorCode, ErrorDetail } from './errors.js';
export {
  CONFIG_GROUPS,
  CONFIG_LEVERS,
  ChartSystemConfigSchema,
  DEFAULT_SYSTEM_CONFIG,
  SYSTEM_CONFIG_PATHS,
  assertConfigContract,
  configContractIssues,
  configTrace,
  describeConfigTrace,
  leverAt,
  resolveSystemConfig,
} from './config.js';
export type { ChartSystemConfig, ConfigLever, ConfigTraceEntry, ResolvedSystemConfig } from './config.js';
export { chartIrJsonSchema } from './jsonschema.js';
export type { SpanEvent } from './span.js';
export {
  EXECUTION_STAGES,
  FAILURE_CLASSES,
  createMetricsCollector,
  createObserver,
} from './observability.js';
export type {
  EventAttrs,
  ExecutionMetrics,
  ExecutionStage,
  FailureClass,
  FailureEvent,
  FailureMetrics,
  LlmCallEvent,
  LlmMetrics,
  LlmObservation,
  LlmUsageEvent,
  MetricsCollector,
  ObservabilityEvent,
  ObservabilityOptions,
  ObservationSpan,
  Observer,
  PurposeMetrics,
  StageEnd,
  StageEvent,
  StageMetrics,
  StageStatus,
  TransportEvent,
  TransportMetrics,
  TransportObservation,
} from './observability.js';
export {
  ANSWER_STATUSES,
  FIXED_SEMIRINGS,
  RESULT_KINDS,
  columnKey,
  isImageKind,
  portShapeProblems,
  quoteCypherIdentifier,
} from './graph.js';
export type {
  AnswerEvidence,
  AnswerStatus,
  Classification,
  CypherPlan,
  FixedSemiring,
  GraphAnswer,
  GraphAnswerBase,
  GraphAnswerOk,
  GraphAnswerRefused,
  GraphDbPort,
  GraphPlan,
  GraphSchema,
  OntologyDbPort,
  OntologyEntity,
  OntologyPredicate,
  OntologySchema,
  RelationshipEnd,
  RelationshipProperty,
  ResultEnvelope,
  ResultKind,
  SchemaListElement,
  SchemaProperty,
  Semiring,
  SparqlPlan,
  ValueOwner,
  ValueOwners,
} from './graph.js';
export { foldValue } from './graph.js';
export { RECALL_HEADING, readRecall, renderRecallText } from './recall.js';
export type { RecallRequest, RecallSeam, RecallSource } from './recall.js';
