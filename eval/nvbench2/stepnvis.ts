/**
 * Step-NL2VIS audited zero-call: which components of the nvBench 2.0 leader can run training-free.
 *
 * The nvBench 2.0 paper (arXiv:2503.12880, NeurIPS 2025 Datasets & Benchmarks) reports 81.50 F1@3
 * for Step-Text2Vis against 58.96 for GPT-4o prompting. The size of that gap invites the question
 * of whether the mechanism is a prompt or a training run; the experimental setup answers it:
 * Step-Text2Vis is Qwen2.5-7B-Instruct supervised-fine-tuned on the 6,377-query nvBench 2.0 train
 * split and then optimised with Step-DPO on reasoning paths built from the 750-question dev split.
 * Its comparable training-free ceiling in the same table is 78.62 (Qwen3-235B-Step).
 *
 * This tool separates the components that can be expressed in a prompt from the ones that require
 * gradient updates, maps each training-free component to what the repository's zero-shot arm
 * already sends, and concludes `not-replicable-training-free` unless a training-free component is
 * still open. It reads nothing from the network and makes no model call.
 *
 *   pnpm bench:nvbench2:stepnvis --out out.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIfEntry } from '../graph/entry.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

export const DEFAULT_OUT = resolve(ROOT, 'eval/out/nvbench2-stepnvis.json');

/** The claim and its training setup, kept with the source table it was read from. */
export const STEPNVIS_CLAIM = {
  source: 'nvBench 2.0 paper (arXiv:2503.12880, NeurIPS 2025 D&B), Table 3 and Section 5.1',
  method: 'Step-Text2Vis',
  backbone: 'Qwen2.5-7B-Instruct',
  f1At3: 81.5,
  f1At5: 80.88,
  training: {
    supervised: 'SFT on 6,377 nvBench 2.0 training queries, 3 epochs',
    preference: 'Step-DPO on reasoning paths from the 750-question dev split, 1 epoch',
  },
  trainingFreeBest: { name: 'Qwen3-235B-Step', f1At3: 78.62 },
  promptingBaseline: { name: 'GPT-4o', f1At3: 58.96 },
} as const;

export type StepNvisStatus = 'shipped' | 'training-dependent' | 'open';

export interface StepNvisComponent {
  readonly id: string;
  readonly paperName: string;
  readonly trainingFree: boolean;
  readonly status: StepNvisStatus;
  readonly evidence: string;
}

export const STEPNVIS_COMPONENTS: readonly StepNvisComponent[] = [
  {
    id: 'stepwise-reasoning',
    paperName: 'Step Prompting (explicit reasoning before visualizations)',
    trainingFree: true,
    status: 'shipped',
    evidence:
      'The reasoning tier arm measured 36.54 F1@3 test against 33.02 chat; the steps rule asks the model to write a STEPS block before the array.',
  },
  {
    id: 'multi-proposal',
    paperName: 'Multiple candidate visualizations (K = 1..5) in one call',
    trainingFree: true,
    status: 'shipped',
    evidence:
      'The zero-shot arm asks for k charts in one call; over 250 dev questions ask=5 read 29.50 F1@3 against 27.46 for ask=3.',
  },
  {
    id: 'supervised-fine-tuning',
    paperName: 'Supervised fine-tuning of Qwen2.5-7B-Instruct',
    trainingFree: false,
    status: 'training-dependent',
    evidence: 'Needs the 6,377-query train split and GPU fine-tuning, outside the training-free product contract.',
  },
  {
    id: 'step-dpo',
    paperName: 'Step-DPO preference optimization on reasoning paths',
    trainingFree: false,
    status: 'training-dependent',
    evidence: 'Needs preference pairs built from the corpus dev split; the 81.50 headline cannot be produced without training.',
  },
];

export interface StepNvisAudit {
  readonly competitor: 'step-nl2vis';
  readonly claim: typeof STEPNVIS_CLAIM;
  readonly components: readonly StepNvisComponent[];
  readonly summary: { readonly total: number; readonly trainingFree: number; readonly trainingDependent: number; readonly unshippedTrainingFree: readonly string[] };
  readonly gaps: { readonly toPromptingBaselinePp: number; readonly toBestTrainingFreePp: number };
  readonly verdict: 'not-replicable-training-free' | 'training-free-component-open';
  readonly reason: string;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Split the components into training-free and training-only and price the gap they explain. */
export function auditStepNvis(components: readonly StepNvisComponent[] = STEPNVIS_COMPONENTS): StepNvisAudit {
  const trainingFree = components.filter((component) => component.trainingFree).length;
  const trainingDependent = components.filter((component) => !component.trainingFree).length;
  const unshippedTrainingFree = components
    .filter((component) => component.trainingFree && component.status !== 'shipped')
    .map((component) => component.id);
  const replicable = unshippedTrainingFree.length === 0;
  const verdict: StepNvisAudit['verdict'] = replicable ? 'not-replicable-training-free' : 'training-free-component-open';
  const reason = replicable
    ? 'every training-free component is already in the zero-shot arm; the remaining gap is fine-tuning and preference learning'
    : `training-free components still open: ${unshippedTrainingFree.join(', ')}`;
  return {
    competitor: 'step-nl2vis',
    claim: STEPNVIS_CLAIM,
    components,
    summary: { total: components.length, trainingFree, trainingDependent, unshippedTrainingFree },
    gaps: {
      toPromptingBaselinePp: round2(STEPNVIS_CLAIM.f1At3 - STEPNVIS_CLAIM.promptingBaseline.f1At3),
      toBestTrainingFreePp: round2(STEPNVIS_CLAIM.f1At3 - STEPNVIS_CLAIM.trainingFreeBest.f1At3),
    },
    verdict,
    reason,
  };
}

export function describeStepNvis(audit: StepNvisAudit): readonly string[] {
  const { claim, summary, gaps } = audit;
  const lines = [
    `step-nl2vis: ${claim.f1At3.toFixed(2)} F1@3 / ${claim.f1At5.toFixed(2)} F1@5 on ${claim.backbone} with SFT on 6,377 train queries and Step-DPO on dev (not training-free)`,
    `training-free references: ${claim.trainingFreeBest.name} ${claim.trainingFreeBest.f1At3.toFixed(2)}, ${claim.promptingBaseline.name} ${claim.promptingBaseline.f1At3.toFixed(2)}; gap to prompting baseline ${gaps.toPromptingBaselinePp.toFixed(2)}pp, to best training-free ${gaps.toBestTrainingFreePp.toFixed(2)}pp`,
  ];
  for (const component of audit.components) {
    lines.push(`  ${component.id}: training-free ${String(component.trainingFree)} -> ${component.status}`);
  }
  lines.push(`components: ${String(summary.total)} (${String(summary.trainingFree)} training-free, ${String(summary.trainingDependent)} training-dependent)`);
  lines.push(`verdict: ${audit.verdict} — ${audit.reason}`);
  return lines;
}

export interface StepNvisOptions {
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): StepNvisOptions {
  let out = DEFAULT_OUT;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token !== '--out') throw new Error(`unrecognized argument ${token}: this harness takes --out`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    out = value;
    index += 1;
  }
  return { out };
}

export interface StepNvisMainDeps {
  readonly log?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

export function main(argv: readonly string[] = process.argv.slice(2), deps: StepNvisMainDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const options = parseArgs(argv);
  const audit = auditStepNvis();
  mkdirSync(dirname(options.out), { recursive: true });
  (deps.write ?? writeFileSync)(options.out, `${JSON.stringify(audit, null, 2)}\n`);
  for (const line of describeStepNvis(audit)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
