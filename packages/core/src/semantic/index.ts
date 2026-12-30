export {
  buildContext,
  columnOf,
  dimensionColumns,
  dimensionExpression,
  dimensionOf,
  joinPath,
  metricOf,
  relationshipBetween,
  resolveColumn,
  resolvePredicate,
  tableOf,
} from './model.js';
export type {
  Additivity,
  Aggregation,
  ColumnDef,
  ColumnDimension,
  ConversionMetric,
  CumulativeMetric,
  DerivedDimension,
  DerivedMetric,
  DimensionDef,
  DimensionKind,
  DurationUnit,
  ExpressionMetric,
  HavingOp,
  HavingPredicate,
  JoinStep,
  MetricDef,
  OffsetMetric,
  MetricQuery,
  OrderKey,
  Predicate,
  QueryContext,
  RankFunction,
  RankMetric,
  RatioMetric,
  ShareMetric,
  RelationshipDef,
  ResolvedHaving,
  ResolvedOrderKey,
  ExistsFilter,
  ResolvedPredicate,
  RowExpression,
  ScalarType,
  SegmentDef,
  SemanticModel,
  SimpleMetric,
  TableDef,
  TimeGrain,
  TimeShiftMetric,
  TimeShiftUnit,
} from './model.js';
export { compileQuery, explainQuery } from './compile.js';
export type { CompileGraphOptions, CompileOptions, CompileSqlOptions, CompiledGraphQuery, CompiledQuery, CompiledSqlQuery } from './compile.js';
export { DEFAULT_IRI_BASE, assertTargetSupports, deriveGraphMapping, relationshipId, targetCapabilities } from './targets/index.js';
export type { DeriveGraphMappingOptions, GraphMapping, MetricKind, QueryTarget, TargetCapabilities, TargetSupportOptions } from './targets/index.js';
export { RDF_TYPE_IRI, XSD_NAMESPACE, escapeLiteral, renderSparqlPlan, sparqlLiteral } from './targets/index.js';
export { cypherLiteral, escapeCypherString, renderCypherPlan } from './targets/index.js';
export { buildPlan, componentsOf, createStageRuntime } from './plan.js';
export type { AggregateSpec, GroupExpr, Measure, Plan, PlanNode, PlanQuery, SetOpKind, WindowFrame, WindowFrameBound, WindowFunction, WindowOrder, WindowSpec } from './plan.js';
export { applyStage, runPipeline } from './stage.js';
export type {
  JoinPair,
  Pipeline,
  ReadSource,
  Stage,
  StageBuilder,
  StageColumn,
  StageFilter,
  StageRuntime,
  StageSortKey,
} from './stage.js';
export { optimizePlan } from './optimize.js';
export { lowerPlan, renderExpr, renderPredicate, renderSqlPlan, renderWindowSpec } from './render.js';
export type { Cte, SqlPlan } from './render.js';
export { parseMetricExpr, refsOf } from './expr.js';
export { dimensionExprRefs, parseDimensionExpr, renderDimensionExpr } from './dimension-expr.js';
export type { DimensionBranch, DimensionComparisonOp, DimensionExpr } from './dimension-expr.js';
export { renderSemanticGuide } from './guide.js';
export { fromOssie, toOssie } from './ossie.js';
export type {
  OssieAIContext,
  OssieCustomExtension,
  OssieDataset,
  OssieDialect,
  OssieDialectExpression,
  OssieExpression,
  OssieField,
  OssieDocument,
  OssieMetric,
  OssieRelationship,
  OssieSemanticModel,
} from './ossie.js';
export type { SemanticGuideOptions } from './guide.js';
export type { ExprAst, MetricExprAst } from './expr.js';
export { INTENT_FUNCTIONS, INTENT_OPERATORS, compileIntent, parseQueryIntent, renderIntent, renderIntentExpression } from './intent.js';
export type {
  IntentCompilation,
  IntentFilter,
  IntentJoin,
  IntentOperator,
  IntentOptions,
  IntentOrder,
  IntentRefusal,
  IntentSelect,
  QueryIntent,
} from './intent.js';
