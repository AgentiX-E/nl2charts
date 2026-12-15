/**
 * What a zero-call edit can recover of the statements the engine refused.
 *
 * Round 367 closed the row-count, column-count and empty shapes of the 535 frozen `macsql-prompt`
 * dev failures; the remaining execution shape is `error` (23 statements the engine refused to run).
 * This tool classifies those 23 by the engine's own sentence (`classifyError` six shapes, beside
 * the refusal-class vocabulary `refusals.ts` already uses), prices deterministic repairs over all
 * 1,532 scored answers, and prices two gold-reading ceilings. The bar is the project's usual one:
 * 1.0pp of 1,532 questions = 16 questions, with none of the passing answers broken.
 *
 * ## Deterministic rules
 *
 * - `requalify` fixes a qualified column reference whose qualifier names no table the statement
 *   reads, when exactly one read table owns the column (the rule `refusals.ts` defined).
 * - `date-strftime` rewrites `YEAR(x)` / `MONTH(x)` to the corpus's SQLite dialect
 *   `CAST(STRFTIME('%Y', x) AS INTEGER)` / `('%m')`, keeping the cast so TEXT is compared as a
 *   number.
 * - `first-statement` / `last-statement` cut a multi-statement reply to its first or last statement.
 * - `close-cast` moves the closing parenthesis of `CAST(expr AS type * … / …)` from after the
 *   arithmetic to right after the type, which is the syntax error three cases share.
 *
 * ## Ceilings
 *
 * `oracle-from-gold` copies the gold's main FROM clause onto the answer, and `oracle-gold-body`
 * copies both FROM and WHERE. They read the gold to choose the clause and are labelled as
 * ceilings: if even they cannot lift the error population over the bar without losing, no
 * deterministic repair of this family can. Both only run on the error cases.
 *
 * The artifact's own `passed` field is the baseline: it was written by the same official judge,
 * and this instrument re-runs only the candidate and the gold it is compared against, so a
 * statement that already passed is never re-judged under a different rule.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { judgeOfficial } from '@agentix-e/nl2charts-devkit';
import { loadQuestions, loadTables } from './data.js';
import type { BirdQuestion } from './data.js';
import { classifyError } from './failure-shape.js';
import type { ErrorShape } from './failure-shape.js';
import { createOracle } from './oracle.js';
import type { OracleResult } from './oracle.js';
import { SHIPPED_ARM } from './presence.js';
import { classifyMessage, requalify, schemaFrom } from './refusals.js';
import type { RefusalClass, SchemaOf } from './refusals.js';
import { layoutForSplit, resolveLayout } from './run.js';
import type { BirdLayout } from './run.js';
import { codeOnly, qualifiedRefs, tableRefs } from './statement.js';

/** The engine-sentence shapes, in the order a report prints them. */
export const ERROR_SHAPES: readonly ErrorShape[] = [
  'unknown-identifier',
  'syntax',
  'grouping',
  'ambiguous',
  'type',
  'other',
];

/** The refusal classes `refusals.ts` defined, printed beside the shapes. */
export const ERROR_CLASSES: readonly RefusalClass[] = [
  'name-misqualified',
  'name-not-joined',
  'name-nowhere',
  'date-function',
  'other-function',
  'step-budget',
  'statement-count',
  'other',
];

export type RuleKind = 'deterministic' | 'ceiling';

export const ERROR_RULES: readonly { readonly rule: string; readonly kind: RuleKind }[] = [
  { rule: 'requalify', kind: 'deterministic' },
  { rule: 'date-strftime', kind: 'deterministic' },
  { rule: 'first-statement', kind: 'deterministic' },
  { rule: 'last-statement', kind: 'deterministic' },
  { rule: 'close-cast', kind: 'deterministic' },
  { rule: 'oracle-from-gold', kind: 'ceiling' },
  { rule: 'oracle-gold-body', kind: 'ceiling' },
];

export interface ErrorRuleTally {
  readonly rule: string;
  readonly kind: RuleKind;
  readonly changed: number;
  readonly wins: number;
  readonly losses: number;
  readonly winsByShape: Readonly<Record<string, number>>;
}

export interface ErrorGapReport {
  readonly split: string;
  readonly arm: string;
  readonly artifact: string;
  readonly scored: number;
  readonly errors: number;
  readonly shapes: Readonly<Record<ErrorShape, number>>;
  readonly classes: Readonly<Record<RefusalClass, number>>;
  readonly drops: {
    readonly unknownQuestion: number;
    readonly emptyPrediction: number;
    readonly goldFailed: number;
  };
  readonly rules: readonly ErrorRuleTally[];
  readonly decision: {
    readonly bar: number;
    readonly bestRule: string;
    readonly bestWins: number;
    readonly bestLosses: number;
    readonly closes: boolean;
  };
}

export interface ErrorGapSettings {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly out: string;
}

export function resolveErrorGapSettings(
  env: Record<string, string | undefined>,
  argv: readonly string[],
  root: string,
): ErrorGapSettings {
  const flag = argv.indexOf('--arm');
  const named = flag === -1 ? undefined : argv[flag + 1];
  if (flag !== -1 && named === undefined) throw new Error('--arm needs a name');
  const outFlag = argv.indexOf('--out');
  const outNamed = outFlag === -1 ? undefined : argv[outFlag + 1];
  if (outFlag !== -1 && outNamed === undefined) throw new Error('--out needs a path');
  const consumed = [...(flag === -1 ? [] : [flag, flag + 1]), ...(outFlag === -1 ? [] : [outFlag, outFlag + 1])];
  const path = argv.find((item, index) => !item.startsWith('--') && !consumed.includes(index));
  if (path === undefined) throw new Error('usage: error-gap.ts <artifact.json> [--arm <name>] [--out <path>]');
  const layout = resolveLayout(env, root);
  const arm = named ?? SHIPPED_ARM;
  return { root, artifact: path, arm, layout, out: outNamed ?? join(layout.out, `error-gap-${arm}.json`) };
}

interface ErrorArtifactCase {
  readonly arm: string;
  readonly id: string | number;
  readonly passed?: boolean;
  readonly reason?: string;
  readonly errorKind?: string;
  readonly error?: string;
  readonly sql?: string;
}

interface ErrorArtifact {
  readonly split?: string;
  readonly cases: readonly ErrorArtifactCase[];
  readonly failures?: Readonly<Record<string, readonly { readonly id: string | number; readonly predicted: string }[]>>;
}

function bump(table: Record<string, number>, name: string): void {
  table[name] = (table[name] ?? 0) + 1;
}

function passedRows(gold: OracleResult, predicted: OracleResult): boolean {
  return predicted.ok
    && judgeOfficial(gold.rows as readonly (readonly unknown[])[], predicted.rows as readonly (readonly unknown[])[]) === 'match';
}

/**
 * Fix a qualifier that names no table the statement reads, when one read table owns the column.
 *
 * The error sentence is not consulted: the site is found from the statement and the declared
 * schema, so the rule can be priced over every scored answer without a model or a message.
 */
export function requalifyCandidate(sql: string, schema: SchemaOf): string | undefined {
  const refs = tableRefs(sql);
  const known = new Set<string>();
  for (const ref of refs) {
    known.add(ref.alias.toLowerCase());
    known.add(ref.table.toLowerCase());
  }
  let out: string | undefined;
  for (const ref of qualifiedRefs(sql)) {
    if (known.has(ref.qualifier.toLowerCase())) continue;
    const fixed = requalify(out ?? sql, { qualifier: ref.qualifier, column: ref.column }, refs, schema);
    if (fixed !== undefined && fixed !== (out ?? sql)) out = fixed;
  }
  return out;
}

/**
 * Rewrite `YEAR(x)` and `MONTH(x)` to the corpus's `CAST(STRFTIME(…, x) AS INTEGER)` dialect.
 *
 * The scanner reads the masked code (`codeOnly`), so a function name inside a literal, comment or
 * quoted identifier is never edited; argument parentheses are matched on the masked code so a
 * literal holding a bracket cannot unbalance the scan.
 */
export function dateFunctionsToStrftime(sql: string): string {
  const code = codeOnly(sql);
  const out: string[] = [];
  let at = 0;
  while (at < sql.length) {
    const match = /^(year|month)\s*\(/iu.exec(sql.slice(at));
    if (match === null || code[at] === ' ') {
      out.push(sql[at] as string);
      at += 1;
      continue;
    }
    let depth = 1;
    let index = at + match[0].length;
    while (index < sql.length && depth > 0) {
      const char = code[index];
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      index += 1;
    }
    if (depth > 0) {
      out.push(sql.slice(at));
      break;
    }
    const argument = sql.slice(at + match[0].length, index - 1);
    const unit = match[1]?.toLowerCase() === 'year' ? '%Y' : '%m';
    out.push(`CAST(STRFTIME('${unit}', ${argument}) AS INTEGER)`);
    at = index;
  }
  return out.join('');
}

/** Split a statement on top-level semicolons, keeping only chunks that hold SQL code. */
export function statementsOf(sql: string): string[] {
  const code = codeOnly(sql);
  const out: string[] = [];
  let start = 0;
  for (let index = 0; index <= code.length; index += 1) {
    const boundary = index === code.length || code[index] === ';';
    if (!boundary) continue;
    if (code.slice(start, index).trim() !== '') out.push(sql.slice(start, index).trim());
    start = index + 1;
  }
  return out;
}

/** Keep only the first statement of a reply that holds more than one. */
export function firstStatement(sql: string): string {
  const parts = statementsOf(sql);
  return parts.length > 1 ? (parts[0] as string) : sql;
}

/** Keep only the last statement of a reply that holds more than one. */
export function lastStatement(sql: string): string {
  const parts = statementsOf(sql);
  return parts.length > 1 ? (parts[parts.length - 1] as string) : sql;
}

interface CastEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/** Find the first `CAST(expr AS type <arithmetic>)` whose closing paren sits after the arithmetic. */
function castEdit(sql: string, code: string): CastEdit | undefined {
  for (const match of code.matchAll(/\bcast\s*\(/giu)) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let index = open; index < code.length; index += 1) {
      const char = code[index];
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      }
    }
    if (close === -1) continue;
    const contentStart = open + 1;
    let typeEnd = -1;
    for (const asMatch of code.slice(contentStart, close).matchAll(/\bas\b/giu)) {
      const at = contentStart + asMatch.index;
      let local = 0;
      for (let index = contentStart; index < at; index += 1) {
        if (code[index] === '(') local += 1;
        else if (code[index] === ')') local -= 1;
      }
      if (local !== 0) continue;
      let cursor = at + asMatch[0].length;
      while (cursor < close && /\s/u.test(code[cursor] as string)) cursor += 1;
      const type = /^[A-Za-z_]\w*/u.exec(code.slice(cursor));
      if (type === null) break;
      cursor += type[0].length;
      let skip = cursor;
      while (skip < close && /\s/u.test(code[skip] as string)) skip += 1;
      if (code[skip] === '(') {
        let args = 0;
        for (let index = skip; index < close; index += 1) {
          if (code[index] === '(') args += 1;
          else if (code[index] === ')') {
            args -= 1;
            if (args === 0) {
              cursor = index + 1;
              break;
            }
          }
        }
      }
      typeEnd = cursor;
      break;
    }
    if (typeEnd === -1) continue;
    const restCode = code.slice(typeEnd, close);
    const trimmed = restCode.trimStart();
    if (trimmed === '' || !/^[*/+-]/u.test(trimmed)) continue;
    // A second top-level `AS` means the expression inside CAST was itself malformed beyond the
    // misplaced parenthesis (case 1094), and closing the cast early would still not parse.
    let local = 0;
    let nestedAs = false;
    for (let index = typeEnd; index < close; index += 1) {
      const char = code[index];
      if (char === '(') local += 1;
      else if (char === ')') local -= 1;
      else if (local === 0 && /^as\b/iu.test(code.slice(index)) && (index === 0 || !/[A-Za-z0-9_$]/u.test(code[index - 1] as string))) {
        nestedAs = true;
        break;
      }
    }
    if (nestedAs) continue;
    return {
      start: contentStart,
      end: close + 1,
      replacement: `${sql.slice(contentStart, typeEnd)})${sql.slice(typeEnd, close)}`,
    };
  }
  return undefined;
}

/** Move the closing parenthesis of a `CAST(expr AS type …)` back to right after the type. */
export function closeCastAtType(sql: string): string {
  const edit = castEdit(sql, codeOnly(sql));
  if (edit === undefined) return sql;
  return `${sql.slice(0, edit.start)}${edit.replacement}${sql.slice(edit.end)}`;
}

function depthAt(code: string, target: number): number {
  let depth = 0;
  for (let index = 0; index < target; index += 1) {
    if (code[index] === '(') depth += 1;
    else if (code[index] === ')') depth = Math.max(0, depth - 1);
  }
  return depth;
}

const CLAUSE_STOP = /^(?:where|group\s+by|order\s+by|having|limit|offset|union|except|intersect|window)\b/iu;

/** The span of a top-level FROM or WHERE clause, up to the next top-level clause. */
export function clauseSpan(sql: string, clause: 'from' | 'where'): { start: number; end: number } | undefined {
  const code = codeOnly(sql);
  const keyword = new RegExp(`\\b${clause}\\b`, 'giu');
  let start = -1;
  for (const match of code.matchAll(keyword)) {
    if (depthAt(code, match.index) === 0) {
      start = match.index;
      break;
    }
  }
  if (start === -1) return undefined;
  const bodyStart = start + clause.length;
  let depth = 0;
  let end = sql.length;
  for (let index = bodyStart; index < code.length; index += 1) {
    const char = code[index];
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const startOfWord = index === 0 || !/[A-Za-z0-9_$]/u.test(code[index - 1] as string);
      if (startOfWord && CLAUSE_STOP.test(code.slice(index))) {
        end = index;
        break;
      }
    }
  }
  let trimmed = end;
  while (trimmed > start && /[\s;]/u.test(sql[trimmed - 1] as string)) trimmed -= 1;
  return { start, end: trimmed };
}

function normalizedText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().toLowerCase();
}

/** Replace the answer's FROM clause with the gold's (ceiling material). */
export function goldFromClause(answer: string, gold: string): string | undefined {
  const mine = clauseSpan(answer, 'from');
  const theirs = clauseSpan(gold, 'from');
  if (mine === undefined || theirs === undefined) return undefined;
  const replacement = gold.slice(theirs.start, theirs.end);
  if (normalizedText(answer.slice(mine.start, mine.end)) === normalizedText(replacement)) return undefined;
  return `${answer.slice(0, mine.start)}${replacement}${answer.slice(mine.end)}`;
}

/** Replace both the FROM and WHERE clauses of the answer with the gold's (ceiling material). */
export function goldBodyClauses(answer: string, gold: string): string | undefined {
  const mineFrom = clauseSpan(answer, 'from');
  const mineWhere = clauseSpan(answer, 'where');
  const theirFrom = clauseSpan(gold, 'from');
  const theirWhere = clauseSpan(gold, 'where');
  if (mineFrom === undefined || theirFrom === undefined) return undefined;
  let out = answer;
  let changed = false;
  if (mineWhere !== undefined && theirWhere !== undefined) {
    const replacement = gold.slice(theirWhere.start, theirWhere.end);
    if (normalizedText(out.slice(mineWhere.start, mineWhere.end)) !== normalizedText(replacement)) {
      out = `${out.slice(0, mineWhere.start)}${replacement}${out.slice(mineWhere.end)}`;
      changed = true;
    }
  }
  if (normalizedText(out.slice(mineFrom.start, mineFrom.end)) !== normalizedText(gold.slice(theirFrom.start, theirFrom.end))) {
    out = `${out.slice(0, mineFrom.start)}${gold.slice(theirFrom.start, theirFrom.end)}${out.slice(mineFrom.end)}`;
    changed = true;
  }
  return changed ? out : undefined;
}

function isErrorRow(row: ErrorArtifactCase): boolean {
  if (row.passed === true) return false;
  return row.errorKind === 'execution' || row.errorKind === 'guard'
    || (row.reason === undefined && typeof row.error === 'string');
}

/** Run the inventory: classify the errors, price the rules and ceilings, and decide. */
export async function runErrorGap(settings: ErrorGapSettings): Promise<ErrorGapReport> {
  const body = JSON.parse(readFileSync(settings.artifact, 'utf8')) as ErrorArtifact;
  const layout = layoutForSplit(body.split, settings.layout, settings.root);
  const questions = loadQuestions(layout.questionsFile);
  const tables = loadTables(layout.tablesFile);
  const byId = new Map(questions.map((question) => [String(question.question_id), question]));
  const retention = new Map<string, string>();
  for (const entry of body.failures?.[settings.arm] ?? []) retention.set(String(entry.id), entry.predicted);
  const rows = body.cases.filter((row) => row.arm === settings.arm);
  const shapes: Record<ErrorShape, number> = {
    'unknown-identifier': 0,
    syntax: 0,
    grouping: 0,
    ambiguous: 0,
    type: 0,
    other: 0,
  };
  const classes = ERROR_CLASSES.reduce(
    (acc, name) => ({ ...acc, [name]: 0 }),
    {} as Record<RefusalClass, number>,
  );
  const drops = { unknownQuestion: 0, emptyPrediction: 0, goldFailed: 0 };
  const tallies = new Map<string, { changed: number; wins: number; losses: number; winsByShape: Record<string, number> }>(
    ERROR_RULES.map(({ rule }) => [rule, { changed: 0, wins: 0, losses: 0, winsByShape: {} }]),
  );
  let scored = 0;
  let errorCount = 0;
  const oracle = createOracle(layout.oracleScript, layout.databaseRoot);
  const goldCache = new Map<string, OracleResult>();
  const goldOf = async (question: BirdQuestion): Promise<OracleResult | undefined> => {
    const id = String(question.question_id);
    const cached = goldCache.get(id);
    if (cached !== undefined) return cached.ok ? cached : undefined;
    const result = await oracle.run(question.db_id, question.SQL);
    goldCache.set(id, result);
    if (!result.ok) {
      drops.goldFailed += 1;
      return undefined;
    }
    return result;
  };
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
      scored += 1;
      const basePassed = row.passed === true;
      const errorRow = isErrorRow(row);
      let shape: string | undefined;
      if (errorRow) {
        errorCount += 1;
        const message = typeof row.error === 'string' ? row.error : '';
        const classified = classifyError(message);
        shapes[classified] += 1;
        shape = classified;
        const schema = schemaFrom(tables.get(question.db_id));
        classes[classifyMessage(message, predictedSql, schema).refusal] += 1;
      }
      const deterministic: readonly (readonly [string, string | undefined])[] = [
        ['requalify', requalifyCandidate(predictedSql, schemaFrom(tables.get(question.db_id)))],
        ['date-strftime', dateFunctionsToStrftime(predictedSql)],
        ['first-statement', firstStatement(predictedSql)],
        ['last-statement', lastStatement(predictedSql)],
        ['close-cast', closeCastAtType(predictedSql)],
      ];
      for (const [rule, candidate] of deterministic) {
        if (candidate === undefined || candidate === predictedSql) continue;
        const entry = tallies.get(rule) as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
        entry.changed += 1;
        const gold = await goldOf(question);
        if (gold === undefined) continue;
        const rewritten = await oracle.run(question.db_id, candidate);
        const after = passedRows(gold, rewritten);
        if (after && !basePassed) {
          entry.wins += 1;
          bump(entry.winsByShape, shape ?? 'other');
        } else if (!after && basePassed) {
          entry.losses += 1;
        }
      }
      if (!errorRow) continue;
      // Ceilings read the gold to choose an edit and only run on the error population.
      const candidates: readonly (readonly [string, string | undefined])[] = [
        ['oracle-from-gold', goldFromClause(predictedSql, question.SQL)],
        ['oracle-gold-body', goldBodyClauses(predictedSql, question.SQL)],
      ];
      for (const [rule, candidate] of candidates) {
        if (candidate === undefined || candidate === predictedSql) continue;
        const entry = tallies.get(rule) as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
        entry.changed += 1;
        const gold = await goldOf(question);
        if (gold === undefined) continue;
        const rewritten = await oracle.run(question.db_id, candidate);
        if (passedRows(gold, rewritten)) {
          entry.wins += 1;
          bump(entry.winsByShape, shape as string);
        }
      }
    }
  } finally {
    await oracle.close();
  }
  const rules: ErrorRuleTally[] = ERROR_RULES.map(({ rule, kind }) => {
    const tally = tallies.get(rule) as { changed: number; wins: number; losses: number; winsByShape: Record<string, number> };
    return { rule, kind, ...tally };
  });
  const deterministic = rules.filter((entry) => entry.kind === 'deterministic');
  const best = deterministic.reduce((left, right) => (right.wins > left.wins ? right : left));
  const bestQualifies = deterministic.some((entry) => entry.wins >= Math.ceil(scored / 100) && entry.losses === 0);
  const bar = Math.ceil(scored / 100);
  return {
    split: layout.split,
    arm: settings.arm,
    artifact: settings.artifact,
    scored,
    errors: errorCount,
    shapes,
    classes,
    drops,
    rules,
    decision: {
      bar,
      bestRule: best.rule,
      bestWins: best.wins,
      bestLosses: best.losses,
      closes: !bestQualifies,
    },
  };
}

/** One line per shape and class, then each rule, then the verdict. */
export function describeErrorGap(report: ErrorGapReport): readonly string[] {
  const lines = [
    `error-gap ${report.split} · ${report.arm}: ${String(report.scored)} scored, ${String(report.errors)} errors; `
      + `shapes: ${ERROR_SHAPES.map((name) => `${name} ${String(report.shapes[name])}`).join(', ')}`,
    `  classes: ${ERROR_CLASSES.map((name) => `${name} ${String(report.classes[name])}`).join(', ')}`,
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

export function errorGapProblems(report: ErrorGapReport): string[] {
  const problems: string[] = [];
  if (report.scored === 0) problems.push('ERRORGAP: the artifact holds no scored case for this arm');
  if (report.drops.unknownQuestion > 0) {
    problems.push(`ERRORGAP: ${String(report.drops.unknownQuestion)} cases name questions the loaded split does not hold`);
  }
  if (report.errors === 0) problems.push('ERRORGAP: the artifact holds no engine-refused case for this arm');
  return problems;
}

export interface ErrorGapDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns non-zero when the reading has a problem. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  root = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: ErrorGapDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const settings = resolveErrorGapSettings({ ...env }, argv, root);
  const report = await runErrorGap(settings);
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeErrorGap(report)) log(line);
  const problems = errorGapProblems(report);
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
