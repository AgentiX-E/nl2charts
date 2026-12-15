/**
 * The shapes left after the values axis: what a zero-call edit can recover of the rows, the
 * columns and the empty answers.
 *
 * Round 366 closed the `values` axis with a zero-call inventory. The execution shapes the same
 * artifact carries besides it are `row-count` (129), `column-count` (54) and `empty` (61), with
 * `error` (23) as the refused statements. This tool re-derives those three from the frozen dev
 * predictions (run 49462063252, `macsql-prompt`, 997/1532) and prices the edits that cost no
 * model call against the bar the project sets for a paid arm: 1.0pp of 1,532 questions = 16
 * questions, with none of the passing answers broken.
 *
 * ## What is priced
 *
 * Deterministic rules are syntactic edits applied to every scored statement, passing ones
 * included: `add-distinct`, `drop-distinct` and `drop-limit`. A rewrite that wins sixteen and
 * breaks one is reported with both numbers, because a free edit is adopted only when it does not
 * lose. The ceilings read the gold to choose an edit and are labelled as such:
 * `oracle-gold-distinct` copies the gold's DISTINCT presence, `oracle-gold-limit` copies its
 * trailing LIMIT clause, and `oracle-trim-columns` deletes projected items on the wide
 * column-count cases (through `trimCeiling`, the same search `width.ts` uses). If even the gold
 * in hand cannot lift a shape over the bar without losing, no deterministic edit can.
 *
 * ## The three shapes are split by the same ladder, and empty is priced by the literal
 *
 * Each shape is re-bucketed by the statement ladder `values-gap` uses (tables, predicate,
 * aggregate, grain, projection, window), so a failure is named by the clause that differs
 * rather than by the row or column count that exposed it. The empty cases are additionally read
 * against the stored column values: the four absence kinds (`case`, `padding`, `parenthetical`,
 * `absent`) say how many comparison sites an edit to the literal can reach — the same reading
 * `literal-gap.ts` produces, reproduced here so one report covers all three shapes.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { judgeOfficial } from '@agentix-e/nl2charts-devkit';
import { loadQuestions } from './data.js';
import { classifyFailureShape } from './failure-shape.js';
import type { FailureShape } from './failure-shape.js';
import { ABSENCE_KINDS, classifyAbsence, createDomainReader, domainsOf } from './literal-repair.js';
import type { AbsenceKind } from './literal-repair.js';
import { createOracle } from './oracle.js';
import type { OracleResult } from './oracle.js';
import { SHIPPED_ARM } from './presence.js';
import { layoutForSplit, resolveLayout } from './run.js';
import type { BirdLayout } from './run.js';
import { literalSites } from './statement.js';
import { classifyValuesGap } from './values-gap.js';
import { selectList, trimCeiling } from './width.js';

/** Shapes this report classifies beyond the values axis. */
export const SHAPE_TARGETS = ['row-count', 'column-count', 'empty'] as const;
export type ShapeTarget = (typeof SHAPE_TARGETS)[number];

export const SHAPE_RULES: readonly { readonly rule: string; readonly kind: 'deterministic' | 'ceiling' }[] = [
  { rule: 'add-distinct', kind: 'deterministic' },
  { rule: 'drop-distinct', kind: 'deterministic' },
  { rule: 'drop-limit', kind: 'deterministic' },
  { rule: 'oracle-gold-distinct', kind: 'ceiling' },
  { rule: 'oracle-gold-limit', kind: 'ceiling' },
  { rule: 'oracle-trim-columns', kind: 'ceiling' },
];

const LOOKUP_OPERATORS = new Set(['=', '==', '!=', '<>', 'in', 'not in', 'between']);

/** Put `DISTINCT` after SELECT unless the statement already carries one. */
export function addDistinctSql(sql: string): string {
  const match = /\bselect\b/iu.exec(sql);
  if (match === null) return sql;
  const end = match.index + match[0].length;
  if (/^\s*distinct\b/iu.test(sql.slice(end))) return sql;
  return `${sql.slice(0, end)} DISTINCT${sql.slice(end)}`;
}

/** Remove `DISTINCT` right after SELECT, when one is there. */
export function dropDistinctSql(sql: string): string {
  const match = /\bselect\s+distinct\b/iu.exec(sql);
  if (match === null) return sql;
  const keyword = match[0].slice(0, 6);
  return `${sql.slice(0, match.index)}${keyword}${sql.slice(match.index + match[0].length)}`;
}

/** The trailing LIMIT clause of a statement, like `limit 10` or `LIMIT 5 OFFSET 2`. */
export function trailingLimit(sql: string): string | undefined {
  const match = /\s+limit\s+\d+(?:\s*,\s*\d+)?(?:\s+offset\s+\d+)?\s*;?\s*$/iu.exec(sql);
  return match === null ? undefined : match[0];
}

/** A statement with its trailing LIMIT clause removed. */
export function dropLimitSql(sql: string): string {
  const limit = trailingLimit(sql);
  if (limit === undefined) return sql;
  return sql.slice(0, sql.length - limit.length).trimEnd();
}

/** The gold's trailing LIMIT written onto the prediction (ceiling material). */
export function goldLimitSql(predicted: string, gold: string): string | undefined {
  const wanted = trailingLimit(gold);
  if (wanted === undefined) return undefined;
  const mine = trailingLimit(predicted);
  if (mine !== undefined) {
    if (mine.trim().toLowerCase() === wanted.trim().toLowerCase()) return undefined;
    return `${predicted.slice(0, predicted.length - mine.length)}${wanted.replace(/\s+/gu, ' ')}`;
  }
  const body = predicted.trimEnd().replace(/;\s*$/u, '');
  return `${body}${wanted.replace(/\s+/gu, ' ').trimEnd()}`;
}

/** The gold's DISTINCT presence written onto the prediction (ceiling material). */
export function goldDistinctSql(predicted: string, gold: string): string | undefined {
  const goldHas = /\bselect\s+distinct\b/iu.test(gold);
  const predHas = /\bselect\s+distinct\b/iu.test(predicted);
  if (goldHas === predHas) return undefined;
  return goldHas ? addDistinctSql(predicted) : dropDistinctSql(predicted);
}

export interface ShapeRuleTally {
  readonly rule: string;
  readonly kind: 'deterministic' | 'ceiling';
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  readonly winsByShape: Readonly<Record<string, number>>;
}

export interface EmptyLiteralTally {
  readonly sites: number;
  readonly unread: number;
  readonly kinds: Readonly<Record<AbsenceKind, number>>;
  readonly repairable: number;
}

export interface ShapeGapReport {
  readonly split: string;
  readonly arm: string;
  readonly artifact: string;
  readonly scored: number;
  readonly failing: number;
  readonly shapes: Readonly<Record<FailureShape, number>>;
  readonly drops: {
    readonly unknownQuestion: number;
    readonly emptyPrediction: number;
    readonly goldFailed: number;
  };
  readonly rowCount: {
    readonly total: number;
    readonly more: number;
    readonly fewer: number;
    readonly buckets: Readonly<Record<string, number>>;
  };
  readonly columnCount: {
    readonly total: number;
    readonly wide: number;
    readonly narrow: number;
    readonly recovered: number;
    readonly unexplored: number;
    readonly buckets: Readonly<Record<string, number>>;
  };
  readonly empty: {
    readonly total: number;
    readonly buckets: Readonly<Record<string, number>>;
    readonly literal: EmptyLiteralTally;
  };
  readonly rules: readonly ShapeRuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    readonly closes: boolean;
  };
}

export interface ShapeGapSettings {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly out: string;
}

export function resolveShapeGapSettings(
  env: Record<string, string | undefined>,
  argv: readonly string[],
  root: string,
): ShapeGapSettings {
  const flag = argv.indexOf('--arm');
  const named = flag === -1 ? undefined : argv[flag + 1];
  if (flag !== -1 && named === undefined) throw new Error('--arm needs a name');
  const outFlag = argv.indexOf('--out');
  const outNamed = outFlag === -1 ? undefined : argv[outFlag + 1];
  if (outFlag !== -1 && outNamed === undefined) throw new Error('--out needs a path');
  const consumed = [...(flag === -1 ? [] : [flag, flag + 1]), ...(outFlag === -1 ? [] : [outFlag, outFlag + 1])];
  const path = argv.find((item, index) => !item.startsWith('--') && !consumed.includes(index));
  if (path === undefined) throw new Error('usage: shape-gap.ts <artifact.json> [--arm <name>] [--out <path>]');
  const layout = resolveLayout(env, root);
  const arm = named ?? SHIPPED_ARM;
  return { root, artifact: path, arm, layout, out: outNamed ?? join(layout.out, `shape-gap-${arm}.json`) };
}

interface ShapeArtifactCase {
  readonly arm: string;
  readonly id: string | number;
  readonly passed?: boolean;
  readonly reason?: string;
  readonly sql?: string;
}

interface ShapeArtifact {
  readonly split?: string;
  readonly cases: readonly ShapeArtifactCase[];
  readonly failures?: Readonly<Record<string, readonly { readonly id: string | number; readonly predicted: string }[]>>;
}

function bump(table: Record<string, number>, name: string): void {
  table[name] = (table[name] ?? 0) + 1;
}

function passedRows(gold: OracleResult, predicted: OracleResult): boolean {
  return predicted.ok && judgeOfficial(gold.rows as readonly (readonly unknown[])[], predicted.rows as readonly (readonly unknown[])[]) === 'match';
}

/** Run the inventory: derive the three shapes, price the rules and ceilings, and decide. */
export async function runShapeGap(settings: ShapeGapSettings): Promise<ShapeGapReport> {
  const body = JSON.parse(readFileSync(settings.artifact, 'utf8')) as ShapeArtifact;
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
  const drops = { unknownQuestion: 0, emptyPrediction: 0, goldFailed: 0 };
  const buckets: Record<ShapeTarget, Record<string, number>> = { 'row-count': {}, 'column-count': {}, empty: {} };
  const rowCount = { total: 0, more: 0, fewer: 0 };
  const columnCount = { total: 0, wide: 0, narrow: 0, recovered: 0, unexplored: 0 };
  const literalKinds: Record<AbsenceKind, number> = { case: 0, padding: 0, parenthetical: 0, absent: 0 };
  let literalSitesCount = 0;
  let literalUnread = 0;
  const tallies = new Map<string, { changed: number; wins: number; losses: number; winsByShape: Record<string, number> }>(
    SHAPE_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByShape: {} }]),
  );
  let scored = 0;
  let failing = 0;
  const oracle = createOracle(layout.oracleScript, layout.databaseRoot);
  const domainCache = new Map<string, readonly string[]>();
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
      const pass = passedRows(gold, predicted);
      const shape: FailureShape | 'passed' = pass ? 'passed' : predicted.ok ? classifyFailureShape(predicted, gold.rows as readonly (readonly unknown[])[]).shape : 'error';
      if (shape !== 'passed') {
        failing += 1;
        shapes[shape] += 1;
      }
      const deterministic: readonly (readonly [string, string])[] = [
        ['add-distinct', addDistinctSql(predictedSql)],
        ['drop-distinct', dropDistinctSql(predictedSql)],
        ['drop-limit', dropLimitSql(predictedSql)],
      ];
      for (const [rule, candidate] of deterministic) {
        if (candidate === predictedSql) continue;
        const entry = tallies.get(rule) as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
        entry.changed += 1;
        const rewritten = await oracle.run(question.db_id, candidate);
        const after = passedRows(gold, rewritten);
        if (after && !pass) {
          entry.wins += 1;
          bump(entry.winsByShape, shape);
        } else if (!after && pass) {
          entry.losses += 1;
        }
      }
      if (!pass && (shape === 'row-count' || shape === 'column-count' || shape === 'empty')) {
        const bucket = classifyValuesGap({ gold: question.SQL, predicted: predictedSql, shape: 'values' });
        bump(buckets[shape], bucket);
        if (shape === 'row-count') {
          rowCount.total += 1;
          if (predicted.rows.length > gold.rows.length) rowCount.more += 1;
          else rowCount.fewer += 1;
        }
        if (shape === 'column-count') {
          columnCount.total += 1;
          if (predicted.columns.length > gold.columns.length) {
            columnCount.wide += 1;
            const list = selectList(predictedSql);
            if (list !== undefined) {
              const trim = await trimCeiling({
                list,
                goldWidth: gold.columns.length,
                gold: gold.rows as readonly (readonly unknown[])[],
                run: (sql: string) => oracle.run(question.db_id, sql),
              });
              const trimEntry = tallies.get('oracle-trim-columns') as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
              trimEntry.changed += 1;
              if (trim.recovered) {
                trimEntry.wins += 1;
                bump(trimEntry.winsByShape, 'column-count');
                columnCount.recovered += 1;
              }
              if (!trim.explored) columnCount.unexplored += 1;
            }
          } else {
            columnCount.narrow += 1;
          }
        }
        if (shape === 'empty') {
          const read = createDomainReader((sql: string) => oracle.run(question.db_id, sql), question.db_id, domainCache);
          const domains = await domainsOf(predictedSql, read);
          for (const site of literalSites(predictedSql)) {
            if (!LOOKUP_OPERATORS.has(site.operator)) continue;
            const columns = domains.filter((domain) => domain.column.toLowerCase() === site.column.toLowerCase());
            if (columns.length === 0) {
              literalUnread += 1;
              continue;
            }
            const verdict = classifyAbsence(site.literal.value, [...new Set(columns.flatMap((domain) => domain.values))]);
            if (verdict === undefined) continue;
            literalSitesCount += 1;
            literalKinds[verdict.kind] += 1;
          }
        }
        if (shape === 'row-count') {
          const distinct = goldDistinctSql(predictedSql, question.SQL);
          if (distinct !== undefined) {
            // The official judge compares result sets (`set(...)` on tuples). DISTINCT never
            // changes the set a statement returns, only its multiplicities, so this ceiling
            // cannot move a verdict under that judge; the tally records only how often the
            // gold's DISTINCT presence differs, which is why the row is reported with zero
            // wins rather than hidden.
            const entry = tallies.get('oracle-gold-distinct') as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
            entry.changed += 1;
          }
          const limit = goldLimitSql(predictedSql, question.SQL);
          if (limit !== undefined) {
            const entry = tallies.get('oracle-gold-limit') as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
            entry.changed += 1;
            const rewritten = await oracle.run(question.db_id, limit);
            if (passedRows(gold, rewritten)) {
              entry.wins += 1;
              bump(entry.winsByShape, 'row-count');
            }
          }
        }
      }
    }
  } finally {
    await oracle.close();
  }
  const rules: ShapeRuleTally[] = SHAPE_RULES.map(({ rule, kind }) => {
    const tally = tallies.get(rule) as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
    return { rule, kind, ...tally };
  });
  const deterministic = rules.filter((entry) => entry.kind === 'deterministic');
  const best = deterministic.reduce((left, right) => (right.wins > left.wins ? right : left));
  const bar = Math.ceil(scored / 100);
  const repairable = literalKinds.case + literalKinds.padding + literalKinds.parenthetical;
  return {
    split: layout.split,
    arm: settings.arm,
    artifact: settings.artifact,
    scored,
    failing,
    shapes,
    drops,
    rowCount: { ...rowCount, buckets: buckets['row-count'] },
    columnCount: { ...columnCount, buckets: buckets['column-count'] },
    empty: {
      total: shapes.empty,
      buckets: buckets.empty,
      literal: { sites: literalSitesCount, unread: literalUnread, kinds: literalKinds, repairable },
    },
    rules,
    decision: {
      bar,
      bestRule: best.rule,
      bestWins: best.wins,
      bestLosses: best.losses,
      closes: !(best.wins >= bar && best.losses === 0),
    },
  };
}

/** One line per shape, then each rule, then the verdict. */
export function describeShapeGap(report: ShapeGapReport): readonly string[] {
  const bucketLine = (table: Readonly<Record<string, number>>): string =>
    Object.entries(table)
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([name, count]) => `${name} ${String(count)}`)
      .join(', ');
  const literal = report.empty.literal;
  const lines = [
    `shape-gap ${report.split} · ${report.arm}: ${String(report.scored)} scored, ${String(report.failing)} failing; `
      + `row-count ${String(report.shapes['row-count'])}, column-count ${String(report.shapes['column-count'])}, `
      + `empty ${String(report.shapes.empty)}, error ${String(report.shapes.error)}, values ${String(report.shapes.values)}`,
    `  row-count: more ${String(report.rowCount.more)}, fewer ${String(report.rowCount.fewer)}`
      + (bucketLine(report.rowCount.buckets) === '' ? '' : `  (${bucketLine(report.rowCount.buckets)})`),
    `  column-count: wide ${String(report.columnCount.wide)}, narrow ${String(report.columnCount.narrow)}, `
      + `removing columns recovers ${String(report.columnCount.recovered)} of ${String(report.columnCount.wide)}`
      + (report.columnCount.unexplored === 0 ? '' : ` (${String(report.columnCount.unexplored)} unexplored)`)
      + (bucketLine(report.columnCount.buckets) === '' ? '' : `  (${bucketLine(report.columnCount.buckets)})`),
    `  empty: ${String(literal.sites)} comparison sites (unread ${String(literal.unread)}): `
      + `${ABSENCE_KINDS.map((kind) => `${kind} ${String(literal.kinds[kind])}`).join(', ')}; `
      + `repairable ${String(literal.repairable)}` + (bucketLine(report.empty.buckets) === '' ? '' : `  (${bucketLine(report.empty.buckets)})`),
  ];
  for (const entry of report.rules) {
    const moved = Object.entries(entry.winsByShape)
      .sort((left, right) => right[1] - left[1])
      .map(([shape, count]) => `${shape} ${String(count)}`)
      .join(', ');
    lines.push(
      `  ${entry.rule.padEnd(22)} ${entry.kind.padEnd(13)} changed ${String(entry.changed).padStart(4)}  `
        + `wins ${String(entry.wins).padStart(3)}  losses ${String(entry.losses).padStart(3)}`
        + (moved === '' ? '' : `  (${moved})`),
    );
  }
  lines.push(
    `  decision: bar ${String(report.decision.bar)}, best deterministic ${report.decision.bestRule} `
      + `${String(report.decision.bestWins)} wins / ${String(report.decision.bestLosses)} losses — `
      + (report.decision.closes ? 'axis closes without spend' : 'bar met; a paired arm may be dispatched'),
  );
  return lines;
}

export function shapeGapProblems(report: ShapeGapReport): string[] {
  const problems: string[] = [];
  if (report.scored === 0) problems.push('SHAPEGAP: the artifact holds no scored case for this arm');
  if (report.drops.unknownQuestion > 0) {
    problems.push(`SHAPEGAP: ${String(report.drops.unknownQuestion)} cases name questions the loaded split does not hold`);
  }
  if (report.empty.literal.unread > 0) {
    problems.push(`SHAPEGAP: ${String(report.empty.literal.unread)} literal site(s) could not be read against their column`);
  }
  return problems;
}

export interface ShapeGapDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns non-zero when the reading has a problem. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  root = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: ShapeGapDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const settings = resolveShapeGapSettings({ ...env }, argv, root);
  const report = await runShapeGap(settings);
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeShapeGap(report)) log(line);
  const problems = shapeGapProblems(report);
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
