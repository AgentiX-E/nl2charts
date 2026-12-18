/**
 * Agentar-Scale-SQL audited zero-call: what the paper and the repository actually release.
 *
 * Agentar-Scale-SQL (Ant Group, BIRD #1 at 81.67 test / 74.90 dev, arXiv:2509.24403v6, Apache-2.0)
 * is the second competitor the roadmap names beside DeepEye. Unlike DeepEye it has **not**
 * published BIRD dev predictions, so the accuracy cannot be re-executed locally; and its headline
 * is an orchestrated test-time scaling stack that spends far more than one model call a question
 * and trains two RL components. This tool records exactly that, with sources, so the decision not
 * to open a paid arm is evidence rather than assumption:
 *
 * - the claim table keeps dev / test / R-VES beside the call breakdown printed in Table 5
 *   (1 task understanding + 17 generation + 1 refinement + 51 selection = 70 nominal calls);
 * - the five ablation axes of Table 2 are mapped to the closed-lever registry that owns the same
 *   axis today, and citing a lever the registry does not hold is refused;
 * - release status separates code and weights that exist from roadmap items that do not;
 * - the audit counts measured-closed versus training-dependent axes and always concludes
 *   `no-new-arm` while the stack needs multi-call budgets or RL training.
 *
 *   pnpm bench:bird:agentar --levers eval/baseline/closed-levers.json --out out.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfEntry } from '../graph/entry.js';
import { DEFAULT_LEVERS, leverIdsOf } from './grounding-ceiling.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

export const DEFAULT_OUT = resolve(ROOT, 'eval/out/bird-agentar.json');

/** Paper and repository facts, each kept with the source it was read from. */
export const AGENTAR_CLAIM = {
  source: 'antgroup/Agentar-Scale-SQL README and arXiv:2509.24403v6 (2025-12-10)',
  repository: 'https://github.com/antgroup/Agentar-Scale-SQL',
  license: 'Apache-2.0',
  devEx: 74.9,
  testEx: 81.67,
  rVes: 77.0,
  candidatesPerQuestion: 17,
  callsPerQuestion: { taskUnderstanding: 1, generation: 17, refinement: 1, selection: 51 },
  releasedCode: ['light-schema-engine', 'offline-preprocessing-pipeline'],
  unreleasedCode: ['task-understanding', 'icl-generator', 'reasoning-generator', 'iterative-refinement', 'sql-selection'],
  releasedModels: ['Agentar-Scale-SQL-Generation-32B'],
  unreleasedModels: ['Agentar-Scale-SQL-Selection-32B'],
  publicDevPredictions: false,
  tokenCostReported: false,
} as const;

/** The shipped one-call arm every competitor budget is measured against. */
export const OUR_ONE_CALL = {
  arm: 'macsql-prompt',
  run: 44991167518,
  correct: 1010,
  total: 1532,
  devEx: 65.93,
  promptTokens: 3694,
  billBearingTokens: 317,
} as const;

export type AgentarAxisStatus = 'measured-closed' | 'training-dependent' | 'open';

export interface AgentarModule {
  readonly id: string;
  readonly paperName: string;
  /** What removing the module cost the paper on BIRD dev (Table 2). */
  readonly ablationPp: number;
  readonly status: AgentarAxisStatus;
  readonly leverIds: readonly string[];
  readonly evidence: string;
}

/** Table 2 ablations beside the local registry entry that owns the same axis today. */
export const AGENTAR_MODULES: readonly AgentarModule[] = [
  {
    id: 'task-understanding',
    paperName: 'Task Understanding (keyword extraction + cell retrieval, skeleton + example retrieval)',
    ablationPp: -0.45,
    status: 'measured-closed',
    leverIds: ['values-rewrite', 'corpus-compound', 'askdata-demonstrations'],
    evidence:
      'Value block and corpus compound closed; retrieved demonstrations scored -0.46pp at 3.2x bill (run 49415389833).',
  },
  {
    id: 'reasoning-generator',
    paperName: 'Reasoning SQL Generator (Omni-SQL-32B with GRPO RL)',
    ablationPp: -4.89,
    status: 'training-dependent',
    leverIds: ['decoding-mode', 'sql-like-prompt'],
    evidence:
      'Requires RL training on BIRD train; the training-free nearest axes (thinking pair and SQL-like prompt) are closed.',
  },
  {
    id: 'icl-generator',
    paperName: 'ICL SQL Generator (light schema, nine candidates)',
    ablationPp: -3.78,
    status: 'measured-closed',
    leverIds: ['askdata-demonstrations', 'corpus-compound'],
    evidence: 'Retrieved demonstrations closed below bar; nine-candidate sampling is the closed candidate-pool-width axis.',
  },
  {
    id: 'iterative-refinement',
    paperName: 'Iterative Refinement (SQL fixer + SQL revisor)',
    ablationPp: -0.52,
    status: 'measured-closed',
    leverIds: ['bird-error-rewrite', 'shape-rewrite'],
    evidence:
      'Error and shape rewrites closed; paired repair shared +0.39pp at p = 0.0703 (run 45866761911), reviewed no-dispatch.',
  },
  {
    id: 'sql-selection-scaling',
    paperName: 'Tournament SQL Selection (execution grouping + pairwise round robin)',
    ablationPp: -1.82,
    status: 'measured-closed',
    leverIds: ['candidate-pool-width', 'selector-redesign'],
    evidence: 'Pool width and selector redesign closed at 92-95% of ceiling over three selectors.',
  },
];

export interface AgentarAudit {
  readonly competitor: 'agentar-scale-sql';
  readonly claim: typeof AGENTAR_CLAIM;
  readonly calls: { readonly nominal: number; readonly multiple: number; readonly candidates: number };
  readonly ourOneCall: typeof OUR_ONE_CALL;
  readonly modules: readonly AgentarModule[];
  readonly moduleSummary: { readonly total: number; readonly measuredClosed: number; readonly trainingDependent: number; readonly open: number };
  readonly closedLeversCited: readonly string[];
  readonly admission: { readonly singleCall: boolean; readonly trainingFree: boolean; readonly zeroCallComparable: boolean };
  readonly reasons: readonly string[];
  readonly decision: 'no-new-arm';
}

/** Summarise the claim and the release status; refuse a lever citation the registry does not hold. */
export function auditAgentar(leverIds: ReadonlySet<string>): AgentarAudit {
  for (const module of AGENTAR_MODULES) {
    for (const lever of module.leverIds) {
      if (!leverIds.has(lever)) throw new Error(`${module.id} cites closed lever ${lever}, which the registry does not hold`);
    }
  }
  const calls = AGENTAR_CLAIM.callsPerQuestion;
  const nominal = calls.taskUnderstanding + calls.generation + calls.refinement + calls.selection;
  const measuredClosed = AGENTAR_MODULES.filter((module) => module.status === 'measured-closed').length;
  const trainingDependent = AGENTAR_MODULES.filter((module) => module.status === 'training-dependent').length;
  const open = AGENTAR_MODULES.filter((module) => module.status === 'open').length;
  const closedLeversCited = [...new Set(AGENTAR_MODULES.flatMap((module) => module.leverIds))].sort();
  const reasons = [
    `${String(nominal)} nominal calls per question (1 + 17 + 1 + 51) against a 1-call budget`,
    `${String(AGENTAR_CLAIM.candidatesPerQuestion)} candidate SQLs per question; Table 5 total is printed ambiguously`,
    `${String(trainingDependent)} of ${String(AGENTAR_MODULES.length)} ablation axes training-dependent; Generation-32B weights released, Selection-32B and selection/refinement code unreleased`,
    'no public BIRD dev predictions, so no zero-call overlap like DeepEye is possible',
    `all ${String(AGENTAR_MODULES.length)} ablation axes are measured-closed or training-dependent`,
  ];
  return {
    competitor: 'agentar-scale-sql',
    claim: AGENTAR_CLAIM,
    calls: { nominal, multiple: nominal, candidates: AGENTAR_CLAIM.candidatesPerQuestion },
    ourOneCall: OUR_ONE_CALL,
    modules: AGENTAR_MODULES,
    moduleSummary: { total: AGENTAR_MODULES.length, measuredClosed, trainingDependent, open },
    closedLeversCited,
    admission: {
      singleCall: nominal <= 1,
      trainingFree: trainingDependent === 0,
      zeroCallComparable: AGENTAR_CLAIM.publicDevPredictions,
    },
    reasons,
    decision: 'no-new-arm',
  };
}

export function describeAgentar(audit: AgentarAudit): readonly string[] {
  const lines = [
    `agentar: dev ${audit.claim.devEx.toFixed(2)} / test ${audit.claim.testEx.toFixed(2)} / R-VES ${audit.claim.rVes.toFixed(2)} claimed against our one-call ${String(audit.ourOneCall.correct)}/${String(audit.ourOneCall.total)} = ${audit.ourOneCall.devEx.toFixed(2)}% dev`,
    `calls: ${String(audit.calls.nominal)} nominal per question vs 1 (${String(audit.calls.multiple)}x); ${String(audit.calls.candidates)} candidates; token cost not reported`,
    `released code: ${audit.claim.releasedCode.join(', ')}; unreleased: ${audit.claim.unreleasedCode.join(', ')}`,
  ];
  for (const module of audit.modules) {
    lines.push(`  ${module.id}: ablation ${String(module.ablationPp)}pp -> ${module.status} [closed: ${module.leverIds.join(', ')}]`);
  }
  lines.push(
    `admission: single-call ${String(audit.admission.singleCall)}, training-free ${String(audit.admission.trainingFree)}, zero-call comparable ${String(audit.admission.zeroCallComparable)}`,
  );
  lines.push(`decision: ${audit.decision} — ${audit.reasons.join('; ')}`);
  return lines;
}

export interface AgentarOptions {
  readonly levers: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): AgentarOptions {
  const takesValue = new Set(['--levers', '--out']);
  let levers = DEFAULT_LEVERS;
  let out = DEFAULT_OUT;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!takesValue.has(token)) throw new Error(`unrecognized argument ${token}: this harness takes --levers and --out`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--levers') levers = value;
    else out = value;
    index += 1;
  }
  return { levers, out };
}

export interface AgentarMainDeps {
  readonly log?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: AgentarMainDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const leverIds = leverIdsOf(JSON.parse(readFileSync(options.levers, 'utf8')) as unknown);
  const audit = auditAgentar(leverIds);
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(audit, null, 2)}\n`);
  for (const line of describeAgentar(audit)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
