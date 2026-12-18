/**
 * What a card line budget costs in tokens, swept between the shipped 40 lines and the measured 400.
 *
 * Round 399 measured reachability at two widths: 40 lines hid a gold table for 587 of 1,532 dev
 * questions, while the 400-line width the published run was measured at hid nothing. Two endpoints
 * do not say where the smallest safe width sits, nor what compressing to it would save on the
 * prompt bill. This instrument sweeps the widths in between with zero model calls:
 *
 * - **Coverage** — per width, how many tables and columns print and how many (question, gold
 *   table/column) pairs the card hides, using the same renderer and tally the reach instrument
 *   uses.
 * - **Card tokens** — per width, the card text's estimated tokens averaged over the questions by
 *   database frequency, and its share of the prompt the published artifact recorded.
 * - **Bill relation** — the artifact's own mean prompt, cached and completion tokens, reduced to
 *   the bill-bearing count the freshness ledger uses: (prompt - cached) + completion. The card is
 *   rendered before the question, so the saved card token sits inside the cached prefix whenever
 *   the endpoint reported cached tokens: cutting it shrinks prompt and cached together and leaves
 *   the bill-bearing count at its floor of zero. Only a run that cached nothing bills the saved
 *   token at list price, which is the ceiling. Round 405 measured that direction on `card-lines-160`
 *   (run 50228891544): a 37-token prompt cut lost 48 cached tokens and raised bill-bearing by 12.
 *   The report therefore states both bounds — floor and ceiling — and never publishes the ceiling
 *   as the expected saving.
 *
 * Nothing here decides a default. A width that hides nothing is a precondition for compression,
 * not evidence that a smaller card answers as well; promotion needs a paired accuracy run.
 *
 *   pnpm bench:bird:card-sweep --artifact /path/to/bird-eval.json [--arm macsql-prompt] [--budgets 40,80,120,160,200,240,300,400]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { estimateTokens } from '../../packages/ai/src/context-budget.js';
import { renderMacSqlCard } from '../../packages/ai/src/template.js';
import { loadDescriptions, loadTables } from './data.js';
import { readCard, readReachQuestions, schemaForDatabase, tallyReading } from './reach.js';
import type { CardShape, ReachArtifact, ReachBudget, ReachReading, ReachSource } from './reach.js';
import { resolveLayout } from './run.js';
import type { BirdLayout } from './run.js';

/** The widths swept by default: the shipped 40, the measured 400, and seven steps between. */
export const SWEEP_BUDGETS = [40, 60, 80, 100, 120, 160, 200, 240, 300, 400] as const;

export interface ArmTokens {
  readonly prompt: number;
  readonly cached: number;
  readonly completion: number;
}

export interface TokenLedger {
  readonly promptMean: number;
  readonly cachedMean: number;
  readonly completionMean: number;
  /** Prompt tokens the endpoint billed without a cache discount: prompt - cached. */
  readonly missMean: number;
  /** Tokens billed at list price as the freshness ledger counts them: miss + completion. */
  readonly billBearingMean: number;
}

export interface SweepPoint extends ReachReading {
  /** Mean rendered card characters per question, weighted by each database's question count. */
  readonly cardCharsMean: number;
  readonly cardTokensMean: number;
  readonly cardShareOfPromptPercent: number;
}

export interface CompressionReading {
  readonly widestLines: number;
  readonly cardTokensAtWidest: number;
  readonly safeLines: number;
  readonly cardTokensAtSafe: number;
  readonly deltaTokensMean: number;
  readonly shareOfPromptPercent: number;
  /**
   * Ceiling of the bill-bearing saving: every saved card token billed at list price because the
   * card was outside any cache hit. An upper bound, not an expectation.
   */
  readonly shareOfBillBearingPercentCeiling: number;
  /**
   * Floor of the bill-bearing saving: every saved card token sat inside a cached prefix, so the
   * freshness bill-bearing count (`prompt - cached + completion`) does not fall. The card precedes
   * the question, so this is the case that applies whenever the endpoint cached the prefix.
   */
  readonly shareOfBillBearingPercentFloor: number;
  /** Share of the prompt the endpoint served from its cache, from the arm ledger. */
  readonly cachedSharePercent: number;
  /** True when the artifact recorded a cached prefix (cachedMean > 0). */
  readonly cachedPrefixPresent: boolean;
}

export interface CardSweepReport {
  readonly split: string;
  readonly arm: string;
  readonly source: ReachSource;
  readonly questions: number;
  readonly databases: number;
  readonly schemaTables: number;
  readonly schemaColumns: number;
  readonly ledger: TokenLedger;
  readonly points: readonly SweepPoint[];
  /** Smallest swept width that hides no gold table and no gold column; null when none does. */
  readonly safeLines: number | null;
  readonly compression: CompressionReading | null;
  readonly verdict: string;
  readonly problems: readonly string[];
}

export interface CardSweepSettings {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly budgets?: readonly number[];
  readonly out?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Read the arm's mean token ledger from the artifact, refusing a ledger that cannot be a mean. */
export function readArmTokens(artifact: unknown, arm: string): ArmTokens {
  const arms = isRecord(artifact) && Array.isArray(artifact.arms) ? artifact.arms : [];
  const entry = arms.find((candidate) => isRecord(candidate) && candidate.arm === arm);
  if (!isRecord(entry)) throw new Error(`artifact has no arm ${arm}`);
  if (!isRecord(entry.tokens)) throw new Error(`artifact arm ${arm} has no token ledger`);
  const tokens = entry.tokens;
  const prompt = tokens.prompt;
  const completion = tokens.completion;
  const cached = tokens.cached ?? 0;
  if (
    typeof prompt !== 'number' || !Number.isFinite(prompt) || prompt <= 0 ||
    typeof completion !== 'number' || !Number.isFinite(completion) || completion < 0 ||
    typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0 || cached > prompt
  ) {
    throw new Error(`artifact arm ${arm} has an invalid token ledger`);
  }
  return { prompt, cached, completion };
}

/** The ledger derived from one arm's mean tokens, using the freshness definition of a bill. */
export function ledgerOf(tokens: ArmTokens): TokenLedger {
  const missMean = round2(tokens.prompt - tokens.cached);
  return {
    promptMean: round2(tokens.prompt),
    cachedMean: round2(tokens.cached),
    completionMean: round2(tokens.completion),
    missMean,
    billBearingMean: round2(missMean + tokens.completion),
  };
}

function sharePercent(part: number, whole: number): number {
  return whole === 0 ? 0 : round2((part / whole) * 100);
}

/** The smallest saved card over the sweep that hides no gold table or column, or null when none is safe. */
export function compressionOf(points: readonly SweepPoint[], ledger: TokenLedger): CompressionReading | null {
  const safe = points.find((point) => point.hiddenTables === 0 && point.hiddenColumns === 0);
  if (safe === undefined) return null;
  const widest = points[points.length - 1] as SweepPoint;
  const deltaTokensMean = round2(widest.cardTokensMean - safe.cardTokensMean);
  const ceiling = sharePercent(deltaTokensMean, ledger.billBearingMean);
  const cachedPrefixPresent = ledger.cachedMean > 0;
  return {
    widestLines: widest.lines,
    cardTokensAtWidest: widest.cardTokensMean,
    safeLines: safe.lines,
    cardTokensAtSafe: safe.cardTokensMean,
    deltaTokensMean,
    shareOfPromptPercent: sharePercent(deltaTokensMean, ledger.promptMean),
    shareOfBillBearingPercentCeiling: ceiling,
    shareOfBillBearingPercentFloor: cachedPrefixPresent ? 0 : ceiling,
    cachedSharePercent: sharePercent(ledger.cachedMean, ledger.promptMean),
    cachedPrefixPresent,
  };
}

/** Logical contradictions a sweep cannot publish: a narrow width showing more than a wider one, or counting more than exists. */
export function sweepProblems(points: readonly SweepPoint[], schemaTables: number, schemaColumns: number): string[] {
  const problems: string[] = [];
  if (points.length === 0) problems.push('SWEEP: no width was read');
  for (const point of points) {
    if (point.questions === 0) problems.push(`SWEEP: the ${String(point.lines)}-line reading has no question to read`);
    if (point.tables > schemaTables) {
      problems.push(`SWEEP: ${String(point.lines)} lines printed ${String(point.tables)} tables, more than the ${String(schemaTables)} the schemas hold`);
    }
    if (point.columns > schemaColumns) {
      problems.push(`SWEEP: ${String(point.lines)} lines printed ${String(point.columns)} columns, more than the ${String(schemaColumns)} the schemas hold`);
    }
    if (point.hiddenTables === 0 !== (point.questionsHiding === 0)) {
      problems.push(`SWEEP: the ${String(point.lines)}-line reading hides ${String(point.hiddenTables)} table(s) over ${String(point.questionsHiding)} question(s)`);
    }
  }
  for (let index = 1; index < points.length; index += 1) {
    const narrow = points[index - 1] as SweepPoint;
    const wide = points[index] as SweepPoint;
    if (wide.lines <= narrow.lines) {
      problems.push(`SWEEP: widths are not strictly ascending at ${String(wide.lines)} lines`);
    }
    if (wide.tables < narrow.tables || wide.columns < narrow.columns) {
      problems.push(`SWEEP: ${String(wide.lines)} lines printed fewer columns than ${String(narrow.lines)} lines`);
    }
    // Hidden tables are monotonic in width; hidden columns are not, on purpose: a column is
    // counted as hidden only once its table is printed, so a wider card that brings a table in
    // part-way can report more hidden gold columns than a narrower card that never printed it.
    if (wide.hiddenTables > narrow.hiddenTables) {
      problems.push(`SWEEP: ${String(wide.lines)} lines hid more than ${String(narrow.lines)} lines`);
    }
    if (wide.cardTokensMean < narrow.cardTokensMean) {
      problems.push(`SWEEP: ${String(wide.lines)} lines estimated fewer card tokens than ${String(narrow.lines)} lines`);
    }
  }
  return problems;
}

/** Sweep the card widths over one artifact's gold population and measure coverage and tokens. */
export async function runCardSweep(settings: CardSweepSettings): Promise<CardSweepReport> {
  const body = JSON.parse(readFileSync(settings.artifact, 'utf8')) as ReachArtifact & { arms?: unknown };
  const questions = readReachQuestions(body, settings.arm);
  const budgets = [...new Set(settings.budgets ?? SWEEP_BUDGETS)].sort((left, right) => left - right);
  if (budgets.length === 0 || budgets.some((lines) => !Number.isInteger(lines) || lines <= 0)) {
    throw new Error('sweep budgets must be positive integers');
  }
  const tokens = readArmTokens(body, settings.arm);
  const ledger = ledgerOf(tokens);
  const tables = loadTables(settings.layout.tablesFile);
  const used = [...new Set(questions.map((question) => question.db))].sort();
  let schemaTables = 0;
  let schemaColumns = 0;
  const schemas = new Map<string, Map<string, Set<string>>>();
  for (const db of used) {
    const table = tables.get(db);
    if (table === undefined) throw new Error(`${settings.layout.tablesFile} has no entry for ${db}, so its card cannot be rendered`);
    const schema = schemaForDatabase(table, loadDescriptions(join(settings.layout.descriptionsRoot, db, 'database_description'), table.tableNames));
    schemaTables += schema.length;
    schemaColumns += schema.reduce((total, entry) => total + entry.columns.length, 0);
    schemas.set(db, new Map(schema.map((entry) => [entry.table.toLowerCase(), new Set(entry.columns.map((column) => column.name.toLowerCase()))])));
  }
  const points: SweepPoint[] = [];
  for (const lines of budgets) {
    const cards = new Map<string, CardShape>();
    const tokensByDb = new Map<string, number>();
    const charsByDb = new Map<string, number>();
    for (const db of used) {
      const table = tables.get(db)!;
      const schema = schemaForDatabase(table, loadDescriptions(join(settings.layout.descriptionsRoot, db, 'database_description'), table.tableNames));
      const text = renderMacSqlCard(schema, { limit: lines });
      cards.set(db, readCard(text));
      tokensByDb.set(db, estimateTokens(text));
      charsByDb.set(db, text.length);
    }
    const reading = tallyReading({ lines, cards, schemas } as ReachBudget, questions);
    const weight = (values: ReadonlyMap<string, number>): number => {
      const total = questions.reduce((sum, question) => sum + (values.get(question.db) ?? 0), 0);
      return questions.length === 0 ? 0 : total / questions.length;
    };
    const cardTokensMean = round2(weight(tokensByDb));
    points.push({
      ...reading,
      cardCharsMean: round2(weight(charsByDb)),
      cardTokensMean,
      cardShareOfPromptPercent: round2((cardTokensMean / ledger.promptMean) * 100),
    });
  }
  const safeLines = points.find((point) => point.hiddenTables === 0 && point.hiddenColumns === 0)?.lines ?? null;
  const compression = compressionOf(points, ledger);
  const widest = points[points.length - 1];
  let verdict: string;
  if (questions.length === 0) {
    verdict = 'no question was read';
  } else if (compression === null) {
    verdict = `no width in the sweep kept every gold table and column visible; the widest ${String((widest as SweepPoint).lines)} lines still hides a gold reference`;
  } else if (compression.deltaTokensMean === 0) {
    verdict = `the smallest width with no hidden gold table or column is ${String(compression.safeLines)} lines, the widest swept; no card tokens can be saved inside this sweep`;
  } else {
    verdict =
      `at ${String(compression.safeLines)} lines no gold table or column is hidden; against ${String(compression.widestLines)} lines ` +
      `the card saves ${String(compression.deltaTokensMean)} tokens a question (${String(compression.shareOfPromptPercent)}% of the prompt); ` +
      `the bill-bearing saving floor is ${String(compression.shareOfBillBearingPercentFloor)}% and its ceiling is ` +
      `${String(compression.shareOfBillBearingPercentCeiling)}% (cached share ${String(compression.cachedSharePercent)}%` +
      `${compression.cachedPrefixPresent ? ', the card precedes the question so the floor applies' : ', no prefix was cached so the ceiling applies'})`;
  }
  return {
    split: body.split ?? settings.layout.split,
    arm: settings.arm,
    source: { path: settings.artifact, ...(body.generatedAt === undefined ? {} : { generatedAt: body.generatedAt }) },
    questions: questions.length,
    databases: used.length,
    schemaTables,
    schemaColumns,
    ledger,
    points,
    safeLines,
    compression,
    verdict,
    problems: sweepProblems(points, schemaTables, schemaColumns),
  };
}

/** Human-readable lines for one sweep report. */
export function describeCardSweep(report: CardSweepReport): readonly string[] {
  const lines = [
    `card-sweep · ${report.arm} · ${report.split} · ${String(report.questions)} question(s) · ` +
      `ledger: prompt ${String(report.ledger.promptMean)} (cached ${String(report.ledger.cachedMean)}), ` +
      `completion ${String(report.ledger.completionMean)}, bill-bearing ${String(report.ledger.billBearingMean)}`,
  ];
  for (const point of report.points) {
    lines.push(
      `  ${String(point.lines).padStart(4)} lines  ${String(point.tables).padStart(3)} tables · ${String(point.columns).padStart(3)} columns · ` +
        `hides ${String(point.hiddenTables)} table(s)/${String(point.hiddenColumns)} column(s) over ` +
        `${String(point.questionsHiding)}/${String(point.questionsHidingColumn)} question(s) · ` +
        `card ${String(point.cardTokensMean)} tokens (${String(point.cardShareOfPromptPercent)}% of prompt)`,
    );
  }
  lines.push(`  ${report.verdict}`);
  return lines;
}

export interface CardSweepOptions {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly budgets: readonly number[];
  readonly out: string;
}

export function resolveCardSweepSettings(
  argv: readonly string[],
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CardSweepOptions {
  const takesValue = new Set(['--artifact', '--arm', '--budgets', '--out']);
  let artifact: string | undefined;
  let arm = 'macsql-prompt';
  let budgets: readonly number[] = SWEEP_BUDGETS;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!takesValue.has(token)) {
      throw new Error(`unrecognized argument ${token}: this harness takes --artifact, --arm, --budgets and --out`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--artifact') artifact = value;
    else if (token === '--arm') arm = value;
    else if (token === '--out') out = value;
    else {
      budgets = value.split(',').map((part) => Number(part.trim()));
      if (budgets.length === 0 || budgets.some((lines) => !Number.isInteger(lines) || lines <= 0)) {
        throw new Error(`--budgets needs comma-separated positive integers, got "${value}"`);
      }
    }
    index += 1;
  }
  const layout = resolveLayout(env, root);
  return {
    root,
    artifact: artifact === undefined ? layout.out : artifact,
    arm,
    layout,
    budgets,
    out: out ?? join(root, 'eval/out', `card-sweep-${arm}-${layout.split}.json`),
  };
}

export interface CardSweepMainDeps {
  readonly sweep?: (settings: CardSweepOptions) => Promise<CardSweepReport>;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  root = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: CardSweepMainDeps = {},
): Promise<number> {
  const settings = resolveCardSweepSettings(argv, root, env);
  const report = await (deps.sweep ?? runCardSweep)(settings);
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeCardSweep(report)) console.log(line);
  console.log(`  written to ${settings.out}`);
  for (const problem of report.problems) console.log(`  ${problem}`);
  return report.problems.length === 0 ? 0 : 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
