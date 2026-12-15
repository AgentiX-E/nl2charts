/**
 * Whether every failing case of a BIRD dev arm is already covered by a closed zero-call axis.
 *
 * Round 366 closed `values` and round 367 closed `row-count`, `column-count` and `empty`; round
 * 368 closed `error`. A closed axis is a promise that the next paid arm has nothing left to buy
 * there, and the promise is only as good as the claim that the shapes partition the failures.
 * This tool re-derives the partition from the frozen artifact with the same oracle and the same
 * classifier the pricing tools used, counts each shape on its own, cross-tabs it against the
 * artifact's own coarse `reason`, and checks every populated shape against the closed-lever
 * registry. A shape that is populated without a closed lever, or a failing case that carries no
 * shape at all, is reported as an unread axis rather than assumed away.
 *
 * No model is called and no rule is priced: the question is coverage, not recovery.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { judgeOfficial } from '@agentix-e/nl2charts-devkit';
import { loadQuestions } from './data.js';
import { classifyFailureShape } from './failure-shape.js';
import type { FailureShape } from './failure-shape.js';
import { createOracle } from './oracle.js';
import type { OracleResult } from './oracle.js';
import { SHIPPED_ARM } from './presence.js';
import { layoutForSplit, resolveLayout } from './run.js';
import type { BirdLayout } from './run.js';

/** The shape order every report prints, matching `FailureShape`. */
export const SHAPE_ORDER: readonly FailureShape[] = [
  'error',
  'empty',
  'row-count',
  'column-count',
  'scale',
  'values',
];

/**
 * The closed lever that priced each shape.
 *
 * `scale` has no lever because the dev split holds no scale case and no tool priced one; when a
 * split does hold one, the audit reports it as unread rather than borrowing another lever's name.
 */
export const SHAPE_LEVER: Readonly<Record<FailureShape, string | undefined>> = {
  error: 'bird-error-rewrite',
  empty: 'shape-rewrite',
  'row-count': 'shape-rewrite',
  'column-count': 'shape-rewrite',
  scale: undefined,
  values: 'values-rewrite',
};

export interface ResidualAuditSettings {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly levers: string;
  readonly out: string;
}

/** Parse the command line and environment into a settings object. */
export function resolveResidualAuditSettings(
  env: Record<string, string | undefined>,
  argv: readonly string[],
  root: string,
): ResidualAuditSettings {
  const flag = argv.indexOf('--arm');
  const arm = flag === -1 ? undefined : argv[flag + 1];
  if (flag !== -1 && arm === undefined) throw new Error('--arm needs a name');
  const outFlag = argv.indexOf('--out');
  const out = outFlag === -1 ? undefined : argv[outFlag + 1];
  if (outFlag !== -1 && out === undefined) throw new Error('--out needs a path');
  const leversFlag = argv.indexOf('--levers');
  const levers = leversFlag === -1 ? undefined : argv[leversFlag + 1];
  if (leversFlag !== -1 && levers === undefined) throw new Error('--levers needs a path');
  const consumed = [
    ...(flag === -1 ? [] : [flag, flag + 1]),
    ...(outFlag === -1 ? [] : [outFlag, outFlag + 1]),
    ...(leversFlag === -1 ? [] : [leversFlag, leversFlag + 1]),
  ];
  const path = argv.find((item, index) => !item.startsWith('--') && !consumed.includes(index));
  if (path === undefined) {
    throw new Error('usage: residual-audit.ts <artifact.json> [--arm <name>] [--out <path>] [--levers <path>]');
  }
  const layout = resolveLayout(env, root);
  const chosen = arm ?? SHIPPED_ARM;
  return {
    root,
    artifact: path,
    arm: chosen,
    layout,
    levers: levers ?? join(root, 'eval', 'baseline', 'closed-levers.json'),
    out: out ?? join(layout.out, `residual-audit-${chosen}.json`),
  };
}

interface AuditArtifactCase {
  readonly arm: string;
  readonly id: string | number;
  readonly passed?: boolean;
  readonly reason?: string | null;
  readonly sql?: string;
}

interface AuditArtifact {
  readonly split?: string;
  readonly cases: readonly AuditArtifactCase[];
  readonly failures?: Readonly<Record<string, readonly { readonly id: string | number; readonly predicted: string }[]>>;
}

export interface ResidualAuditReport {
  readonly split: string;
  readonly arm: string;
  readonly artifact: string;
  readonly scored: number;
  readonly passed: number;
  readonly failing: number;
  readonly shapes: Readonly<Record<FailureShape, number>>;
  /** The artifact's own `reason` tally over every scored case, the coarse label of the split. */
  readonly reported: Readonly<Record<string, number>>;
  /** Failing cases only: shape by the artifact's reported reason. */
  readonly crossTab: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly drops: { readonly unknownQuestion: number; readonly emptyPrediction: number; readonly goldFailed: number };
  readonly levers: Readonly<Record<FailureShape, string | null>>;
  readonly uncovered: readonly string[];
  readonly unclassified: number;
}

function bump(table: Record<string, number>, name: string): void {
  table[name] = (table[name] ?? 0) + 1;
}

function passedRows(gold: OracleResult, predicted: OracleResult): boolean {
  return predicted.ok
    && judgeOfficial(gold.rows as readonly (readonly unknown[])[], predicted.rows as readonly (readonly unknown[])[]) === 'match';
}

function closedLevers(path: string): ReadonlySet<string> {
  const body = JSON.parse(readFileSync(path, 'utf8')) as {
    readonly levers: readonly { readonly id: string; readonly domain: string }[];
  };
  return new Set(body.levers.filter((entry) => entry.domain === 'text2sql').map((entry) => entry.id));
}

/** Re-derive the shape partition and check it against the closed-lever registry. */
export async function runResidualAudit(settings: ResidualAuditSettings): Promise<ResidualAuditReport> {
  const body = JSON.parse(readFileSync(settings.artifact, 'utf8')) as AuditArtifact;
  const layout = layoutForSplit(body.split, settings.layout, settings.root);
  const questions = loadQuestions(layout.questionsFile);
  const byId = new Map(questions.map((question) => [String(question.question_id), question]));
  const retention = new Map<string, string>();
  for (const entry of body.failures?.[settings.arm] ?? []) retention.set(String(entry.id), entry.predicted);
  const rows = body.cases.filter((row) => row.arm === settings.arm);
  const shapes: Record<FailureShape, number> = {
    error: 0,
    empty: 0,
    'row-count': 0,
    'column-count': 0,
    scale: 0,
    values: 0,
  };
  const reported: Record<string, number> = {};
  const crossTab: Record<string, Record<string, number>> = {};
  const drops = { unknownQuestion: 0, emptyPrediction: 0, goldFailed: 0 };
  let scored = 0;
  let passed = 0;
  let failing = 0;
  const oracle = createOracle(layout.oracleScript, layout.databaseRoot);
  try {
    for (const row of rows) {
      const id = String(row.id);
      const question = byId.get(id);
      if (question === undefined) {
        drops.unknownQuestion += 1;
        continue;
      }
      const predictedSql = typeof row.sql === 'string' ? row.sql : (retention.get(id) ?? '');
      if (predictedSql.trim() === '') {
        drops.emptyPrediction += 1;
        continue;
      }
      const gold = await oracle.run(question.db_id, question.SQL);
      if (!gold.ok) {
        drops.goldFailed += 1;
        continue;
      }
      const predicted = await oracle.run(question.db_id, predictedSql);
      scored += 1;
      const label = typeof row.reason === 'string' ? row.reason : 'error';
      bump(reported, label);
      if (passedRows(gold, predicted)) {
        passed += 1;
        continue;
      }
      failing += 1;
      const shape = predicted.ok
        ? classifyFailureShape(predicted, gold.rows as readonly (readonly unknown[])[]).shape
        : 'error';
      shapes[shape] += 1;
      const table = crossTab[shape] ?? {};
      bump(table, label);
      crossTab[shape] = table;
    }
  } finally {
    await oracle.close();
  }
  const available = closedLevers(settings.levers);
  const leverTable = SHAPE_ORDER.reduce((acc, shape) => {
    return { ...acc, [shape]: SHAPE_LEVER[shape] ?? null };
  }, {} as Record<FailureShape, string | null>);
  const uncovered = SHAPE_ORDER.filter((shape) => {
    if (shapes[shape] === 0) return false;
    const lever = SHAPE_LEVER[shape];
    return lever === undefined || !available.has(lever);
  });
  const classified = SHAPE_ORDER.reduce((sum, shape) => sum + shapes[shape], 0);
  return {
    split: layout.split,
    arm: settings.arm,
    artifact: settings.artifact,
    scored,
    passed,
    failing,
    shapes,
    reported,
    crossTab,
    drops,
    levers: leverTable,
    uncovered,
    unclassified: failing - classified,
  };
}

/** Two lines: the shape partition, then the reported tally and the unread axes. */
export function describeResidualAudit(report: ResidualAuditReport): readonly string[] {
  const reported = Object.entries(report.reported)
    .sort((left, right) => right[1] - left[1])
    .map(([name, count]) => `${name} ${String(count)}`)
    .join(', ');
  return [
    `residual-audit ${report.split} · ${report.arm}: ${String(report.scored)} scored, `
      + `${String(report.passed)} passed, ${String(report.failing)} failing; `
      + `shapes: ${SHAPE_ORDER.map((name) => `${name} ${String(report.shapes[name])}`).join(', ')}`,
    `  reported: ${reported === '' ? 'none' : reported}; unclassified ${String(report.unclassified)}; `
      + `unread axes: ${report.uncovered.length === 0 ? 'none' : report.uncovered.join(', ')}`,
  ];
}

/** What makes a reading unfit to claim coverage. */
export function residualAuditProblems(report: ResidualAuditReport): string[] {
  const problems: string[] = [];
  if (report.scored === 0) problems.push('RESIDUALAUDIT: the artifact holds no scored case for this arm');
  if (report.drops.unknownQuestion > 0) {
    problems.push(
      `RESIDUALAUDIT: ${String(report.drops.unknownQuestion)} cases name questions the loaded split does not hold`,
    );
  }
  if (report.unclassified > 0) {
    problems.push(`RESIDUALAUDIT: ${String(report.unclassified)} failing cases carry no shape`);
  }
  if (report.uncovered.length > 0) {
    problems.push(`RESIDUALAUDIT: shapes without a closed lever: ${report.uncovered.join(', ')}`);
  }
  return problems;
}

export interface ResidualAuditDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns non-zero when the reading has a problem. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  root = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: ResidualAuditDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const settings = resolveResidualAuditSettings({ ...env }, argv, root);
  const report = await runResidualAudit(settings);
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeResidualAudit(report)) log(line);
  const problems = residualAuditProblems(report);
  for (const problem of problems) log(problem);
  return problems.length === 0 ? 0 : 1;
}

export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  return argv1 !== undefined && pathToFileURL(argv1).href === moduleUrl;
}

if (isEntry(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
