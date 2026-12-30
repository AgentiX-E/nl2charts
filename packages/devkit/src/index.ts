export { formatReport, recordCase, runContractSuite } from './contract.js';
export { rowIriOf, rowsToNodesEdges, rowsToTriples } from './graph-rows.js';
export type { MaterializedEdge, MaterializedGraph, MaterializedNode, MaterializedRows, RowTable } from './graph-rows.js';
export type { CaseResult, ContractCase, ContractExpectation } from './contract.js';
export { compareArms, pairByOccurrence, sameResult, sameRows, summarise } from './bench.js';
export type { AlignedPair, ArmResult, CaseOutcome, PairedComparison, Pairing, ResultSet } from './bench.js';
export {
  auxiliaryBindings,
  auxiliaryOf,
  closeOfPattern,
  compareIgnoringAuxiliary,
  modifierClauses,
  modifierVariables,
  project,
  shedFrom,
  sparqlSyntaxOf,
} from './sparql-auxiliary.js';
export type { AuxiliaryVerdict, Modifier, Shed, TablesEqual } from './sparql-auxiliary.js';
export { casesForEffect, mcnemarExact, pairedResolution, wilsonInterval } from './stats.js';
export type { Interval, PairedResolution } from './stats.js';
export { judgeOfficial, judgeOfficialResult, judgeStrict, judgeStrictResult, resultKey, toTuples } from './judge.js';
export type { MatchReason, SqlResultSet, Tuple } from './judge.js';
export { majorityResult } from './vote.js';
export type { Majority } from './vote.js';
export {
  GRAPH_GOLDEN_CASES,
  GRAPH_GOLDEN_FIXTURE,
  formatGoldenReport,
  goldenProblems,
  graphGoldenHash,
  runGraphGolden,
  uncoveredRules,
} from './graph-golden.js';
export type {
  GraphGoldenCase,
  GraphGoldenDialect,
  GraphGoldenExpectation,
  GraphGoldenPorts,
  GraphGoldenReading,
  UncoveredRule,
} from './graph-golden.js';
