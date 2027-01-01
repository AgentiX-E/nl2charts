/**
 * The empty-result turn, bought only where the census says it can pay.
 *
 * ## What this is, and what it is not
 *
 * Round 348 split the 49 answers that returned nothing into 22 names the graph does not hold and 27
 * structures that resolve and still match nothing, and it found no answer in the literal class. That
 * split prices the turn the product already takes: a full re-dispatch was costed at ¥2–3 because the
 * only way to fire it was to answer all 1,034 questions again, and the population it can move is 49.
 *
 * This tool spends the turn on those 49 and nothing else. It is not a new mechanism: the message is
 * `emptyTurnMessages` through `createGraphLlmGenerator`, which is what `createGraphAsk` sends when
 * `options.emptyRetry ?? 'diagnosed'` fires. An arm that built its own text would measure the arm.
 *
 * ## The two numbers, kept apart
 *
 * A reply is **adopted** when it runs and returns at least one row — the product's rule, because an
 * answer that was wrong for being empty is not improved by a second statement that is empty too.
 * It is **correct** when it equals the gold under the board's own comparison. The two differ: an
 * adopted reply can still be wrong, and a report that printed only "recovered" could not tell a turn
 * that produced a plausible wrong statement from one that produced nothing at all.
 *
 * `before` is measured as well, because "recovered" is a difference and a difference needs both
 * sides. The population is defined as answers that returned nothing where the gold returns rows, so
 * `beforeCorrect` should be zero — measured rather than assumed, since a plan written by hand could
 * name a row that is already right, and adopting such a reply would then be a loss.
 *
 * ## Why the plan is a file
 *
 * The census emits it (`empties.ts --emit-plan`). A dispatch cannot read the 512 kB answer file that
 * produced the census — it is not in git, and its path is a name every dispatch overwrites — so the
 * population travels as 49 indices and the statements they returned nothing with. The job's input is
 * then the size of its effect rather than the size of the board.
 */
import { llmKeyHint } from '../providers.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { withCallCounter, type LlmProvider } from '@agentix-e/nl2charts-ai';
import { createGraphLlmGenerator } from '@agentix-e/nl2charts-ai/graph';
import { isNl2ChartsError, type OntologySchema } from '@agentix-e/nl2charts-spec';
import { billOf, formatYuan } from '../price.js';
import { runIfEntry } from '../graph/entry.js';
import { openStore, type ContentStore } from '../text2vis/content-store.js';
import {
  ARM_PROMPT_VERSION,
  cachedProvider,
  graphsOf,
  providerFrom,
  replyOf,
  targetOf,
  type StoredArm,
} from './arm.js';
import { loadPairs, normaliseGold } from './corpus.js';
import { kgFilesIn, openKg } from './kg.js';
import type { GraphEngine } from '@agentix-e/nl2charts-node/graph';
import { sameResult } from './ea.js';
import { DEFAULT_CORPUS, runStatement } from './run.js';

/** One answer the turn is spent on: the question, its gold, and the statement that returned nothing. */
export interface EmptyTurnTarget {
  readonly index: number;
  readonly kg: string;
  readonly question: string;
  readonly gold: string;
  /** The statement the second turn continues from, which is what the board last scored. */
  readonly previous: string;
  /** The census class that put this row in the plan (`nameAbsent` or `structure`), when it says. */
  readonly class?: string;
}

/** One question's outcome, written so the ledger can be recomputed from the file rather than trusted. */
export interface EmptyTurnRow {
  readonly index: number;
  readonly kg: string;
  /** Why the row was not asked, when it was not: a gold that failed, or a reply that was not a query. */
  readonly status: 'asked' | 'goldWouldNotRun' | 'noReply';
  readonly previous: string;
  readonly reply: string;
  /** The reply ran and returned at least one row, which is the product's rule for adopting one. */
  readonly adopted: boolean;
  readonly beforeCorrect: boolean;
  readonly afterCorrect: boolean;
  /** The census class this row was planned under, carried so the recovery has an owner. */
  readonly class?: string;
  /** The engine's sentence when the reply did not run. */
  readonly why?: string;
}

export interface EmptyTurnReport {
  readonly model: string;
  /** The plan's size: answers that returned nothing where the gold returns rows. */
  readonly population: number;
  /** Rows actually put to the model. A gold that will not run is not asked. */
  readonly asked: number;
  /** Replies that held a query. A refusal is a reply this turn did not get. */
  readonly replied: number;
  readonly adopted: number;
  readonly beforeCorrect: number;
  readonly afterCorrect: number;
  /** Wrong before and right after: the only number that moves the board. */
  readonly recovered: number;
  /** Right before and wrong after. Must be zero; stated so a non-zero is visible rather than netted. */
  readonly lost: number;
  readonly goldWouldNotRun: number;
  /** What each census class asked for and what it got back. The plan's reason, answered. */
  readonly byClass: readonly { readonly verdict: string; readonly asked: number; readonly recovered: number }[];
  readonly graphsUnreadable: readonly string[];
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly yuan?: number;
  readonly rows: readonly EmptyTurnRow[];
}

export interface EmptyTurnSettings {
  readonly targets: readonly EmptyTurnTarget[];
  readonly schemas: ReadonlyMap<string, OntologySchema>;
  readonly open: (kg: string) => Promise<GraphEngine>;
  /**
   * The turn itself, injected so the pass can be tested without an endpoint.
   *
   * The CLI builds it from `createGraphLlmGenerator`; a test passes a function. Returning
   * `undefined` means the reply held no query, which is a refusal and not a failure.
   */
  readonly ask: (target: EmptyTurnTarget, schema: OntologySchema) => Promise<string | undefined>;
  readonly concurrency: number;
  readonly log?: (line: string) => void;
}

/**
 * Ask the turn for every target, execute both sides, and count what moved.
 *
 * Serial per graph, concurrent within it: the graph is a WASM store on one thread and the calls are
 * network-bound, which is the same split the repair pass makes for the same reason. A graph that
 * will not load is a fact about the archive, not a reason to abandon the other nineteen.
 */
export async function spendEmptyTurn(settings: EmptyTurnSettings): Promise<EmptyTurnReport> {
  const log = settings.log ?? (() => {});
  const byKg = new Map<string, EmptyTurnTarget[]>();
  for (const target of settings.targets) {
    const key = target.kg.toLowerCase();
    const bucket = byKg.get(key);
    if (bucket === undefined) byKg.set(key, [target]);
    else bucket.push(target);
  }

  const rows: EmptyTurnRow[] = [];
  const unreadable: string[] = [];
  for (const [kg, group] of [...byKg].sort((left, right) => left[0].localeCompare(right[0]))) {
    const schema = settings.schemas.get(kg);
    if (schema === undefined) {
      unreadable.push(kg);
      log(`empty turn: [${kg}] no schema was read for this graph; its ${String(group.length)} answers are left out`);
      for (const target of group) rows.push(untouched(target, 'goldWouldNotRun'));
      continue;
    }
    let graph: GraphEngine;
    try {
      graph = await settings.open(kg);
    } catch (error: unknown) {
      const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
      unreadable.push(kg);
      log(`empty turn: [${kg}] the graph did not load (${why.slice(0, 160)}); its answers are left out`);
      for (const target of group) rows.push(untouched(target, 'goldWouldNotRun'));
      continue;
    }
    try {
      const answered = new Array<EmptyTurnRow>(group.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const position = next;
          next += 1;
          if (position >= group.length) return;
          answered[position] = await one(settings, graph, group[position] as EmptyTurnTarget, schema);
        }
      };
      await Promise.all(
        Array.from({ length: Math.max(1, Math.min(settings.concurrency, group.length)) }, worker),
      );
      for (const row of answered) rows.push(row);
      const moved = answered.filter((row) => row.status === 'asked' && row.afterCorrect && !row.beforeCorrect).length;
      log(
        `empty turn: [${kg}] ${String(answered.length)} asked, `
        + `${String(answered.filter((row) => row.adopted).length)} adopted, ${String(moved)} became right`,
      );
    } finally {
      await graph.close();
    }
  }

  rows.sort((left, right) => left.index - right.index);
  // Asked is what the turn cost: a row whose reply held no query was still put to the model. The
  // three counters are nested — asked ≥ replied ≥ adopted — so a reader can subtract them.
  const asked = rows.filter((row) => row.status !== 'goldWouldNotRun').length;
  const adopted = rows.filter((row) => row.adopted).length;
  const beforeCorrect = rows.filter((row) => row.beforeCorrect).length;
  const afterCorrect = rows.filter((row) => row.afterCorrect).length;
  const goldWouldNotRun = rows.filter((row) => row.status === 'goldWouldNotRun').length;
  const classed = new Map<string, { asked: number; recovered: number }>();
  for (const row of rows) {
    // A plan that does not state a class is still a plan: the pass counts its rows under
    // `unclassified` rather than dropping them, so the per-class counts always add up to the total.
    const key = row.class ?? 'unclassified';
    const entry = classed.get(key) ?? { asked: 0, recovered: 0 };
    if (row.status !== 'goldWouldNotRun') entry.asked += 1;
    if (row.afterCorrect && !row.beforeCorrect) entry.recovered += 1;
    classed.set(key, entry);
  }
  return {
    model: '',
    population: settings.targets.length,
    asked,
    replied: rows.filter((row) => row.status === 'asked').length,
    adopted,
    beforeCorrect,
    afterCorrect,
    recovered: rows.filter((row) => row.afterCorrect && !row.beforeCorrect).length,
    lost: rows.filter((row) => row.beforeCorrect && !row.afterCorrect).length,
    goldWouldNotRun,
    byClass: [...classed.entries()]
      .map(([verdict, entry]) => ({ verdict, ...entry }))
      .sort((left, right) => right.asked - left.asked || left.verdict.localeCompare(right.verdict)),
    graphsUnreadable: unreadable,
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    rows,
  };
}

/** A target that was never put to the model, kept in the file so the population still adds up. */
function untouched(target: EmptyTurnTarget, status: 'goldWouldNotRun'): EmptyTurnRow {
  return {
    index: target.index,
    kg: target.kg.toLowerCase(),
    status,
    previous: target.previous,
    reply: '',
    adopted: false,
    beforeCorrect: false,
    afterCorrect: false,
    ...(target.class === undefined ? {} : { class: target.class }),
  };
}

/** One question: the gold, the answer that returned nothing, the turn, and the answer it produced. */
async function one(
  settings: EmptyTurnSettings,
  graph: GraphEngine,
  target: EmptyTurnTarget,
  schema: OntologySchema,
): Promise<EmptyTurnRow> {
  const gold = await runStatement(graph, normaliseGold(target.gold));
  if (!gold.ok) {
    // The board has a bucket for this and it is not a statement about the answer. Asked or not, the
    // row is not an answer to anything, and spending a call on it would price the archive's defect.
    return untouched(target, 'goldWouldNotRun');
  }
  const before = await runStatement(graph, normaliseGold(target.previous));
  const beforeCorrect = before.ok && sameResult(gold, before);
  let reply: string | undefined;
  try {
    reply = await settings.ask(target, schema);
  } catch (error) {
    // A reply that is not a plan is a refusal, not a failed pass: the row keeps the answer it had,
    // which is the invariant that lets the turn's effect be attributed.
    if (isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT') reply = undefined;
    else throw error;
  }
  if (reply === undefined || reply.trim() === '') {
    return {
      index: target.index,
      kg: target.kg.toLowerCase(),
      status: 'noReply',
      previous: target.previous,
      reply: '',
      adopted: false,
      beforeCorrect,
      afterCorrect: beforeCorrect,
      ...(target.class === undefined ? {} : { class: target.class }),
    };
  }
  const after = await runStatement(graph, normaliseGold(reply));
  return {
    index: target.index,
    kg: target.kg.toLowerCase(),
    status: 'asked',
    previous: target.previous,
    reply,
    adopted: after.ok && after.rows.length > 0,
    beforeCorrect,
    afterCorrect: after.ok && sameResult(gold, after),
    ...(target.class === undefined ? {} : { class: target.class }),
    ...(after.ok ? {} : { why: after.why }),
  };
}

/** The lines a spent turn prints, one fact per line. */
export function describeEmptyTurn(report: EmptyTurnReport): readonly string[] {
  const lines = [
    `empty turn: ${String(report.population)} in the plan, ${String(report.asked)} asked, `
    + `${String(report.replied)} replied, ${String(report.adopted)} adopted`,
    `empty turn: ${String(report.recovered)} wrong became right, ${String(report.lost)} right became wrong, `
    + `${String(report.beforeCorrect)} were already right`,
    `empty turn: ${String(report.calls)} calls, ${String(report.promptTokens)} prompt `
    + `(${String(report.cachedPromptTokens)} cached) + ${String(report.completionTokens)} completion`,
  ];
  if (report.byClass.length > 1) {
    lines.push(
      `empty turn: by class — ${report.byClass
        .map((entry) => `${entry.verdict} ${String(entry.asked)} asked, ${String(entry.recovered)} recovered`)
        .join('; ')}`,
    );
  }
  if (report.goldWouldNotRun > 0) {
    lines.push(`empty turn: ${String(report.goldWouldNotRun)} rows were not asked because their gold does not run`);
  }
  if (report.yuan !== undefined) lines.push(`empty turn: bill ${formatYuan(report.yuan)}`);
  return lines;
}

/** The plan as the census emitted it: 49 indices and the statements they returned nothing with. */
export function planOf(parsed: unknown): EmptyTurnTarget[] {
  const basket = typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { targets?: unknown }).targets)
    ? (parsed as { targets: unknown[] }).targets
    : undefined;
  if (basket === undefined) throw new Error('the plan is not an object with a `targets` array');
  const seen = new Set<number>();
  const targets: EmptyTurnTarget[] = [];
  for (const entry of basket) {
    if (typeof entry !== 'object' || entry === null) throw new Error('a plan target is not an object');
    const { index, kg, previous, class: cls } = entry as {
      index?: unknown; kg?: unknown; previous?: unknown; class?: unknown;
    };
    if (typeof index !== 'number' || !Number.isInteger(index) || index <= 0) {
      throw new Error(`a plan target has no one-based index: ${JSON.stringify(entry)}`);
    }
    if (typeof kg !== 'string' || kg === '') throw new Error(`plan target ${String(index)} has no graph`);
    if (typeof previous !== 'string') throw new Error(`plan target ${String(index)} has no previous statement`);
    // A duplicated index would be asked twice and counted twice, which makes a 49-row plan read as a
    // 50-row one and the recovered count a sum of a question with itself.
    if (seen.has(index)) throw new Error(`plan target ${String(index)} appears twice`);
    seen.add(index);
    targets.push({
      index,
      kg,
      question: '',
      gold: '',
      previous,
      ...(typeof cls === 'string' ? { class: cls } : {}),
    });
  }
  return targets;
}

/** Fill the questions and golds from the corpus, and refuse a plan whose indices are not in it. */
export function attachPairs(
  targets: readonly EmptyTurnTarget[],
  corpus: string,
): EmptyTurnTarget[] {
  const pairs = new Map(loadPairs(corpus).map((pair) => [pair.index, pair]));
  return targets.map((target) => {
    const pair = pairs.get(target.index);
    if (pair === undefined) throw new Error(`plan target ${String(target.index)} is not in the corpus`);
    return { ...target, kg: pair.kg, question: pair.question, gold: pair.gold };
  });
}

export interface EmptyTurnArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly plan: string;
  readonly out: string;
  readonly concurrency: number;
  readonly maxTokens: number;
  readonly statementMs?: number;
  readonly cacheDir?: string;
  readonly log?: (line: string) => void;
}

const KNOWN_FLAGS = new Set([
  'kg-dir', 'corpus', 'plan', 'out', 'concurrency', 'max-tokens', 'statement-budget', 'cache',
]);

/**
 * A count the tool needs to be a positive whole number, or the flag that said otherwise.
 *
 * One function for both counts, because two hand-written guards drifted into accepting `1.5` and
 * rounding it: a dispatch that asked for a fractional concurrency was answered with a different
 * number than it wrote, and the report did not say so.
 */
function positiveInteger(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} must be a positive whole number, not ${raw}`);
  return value;
}

/** Parse the command line, refusing anything this tool does not use. */
export function parseEmptyTurnArgs(argv: readonly string[]): Omit<EmptyTurnArgs, 'log'> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) throw new Error('--kg-dir is required: the turn executes its reply against a graph');
  const plan = values.get('plan');
  if (plan === undefined) throw new Error('--plan is required: this tool spends a turn on a named population');
  const out = values.get('out');
  if (out === undefined) throw new Error('--out is required: this pass writes what each reply became');
  const concurrency = positiveInteger(values.get('concurrency'), 4, '--concurrency');
  const maxTokens = positiveInteger(values.get('max-tokens'), 512, '--max-tokens');
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (!Number.isFinite(seconds) || (seconds as number) < 0)) {
    throw new Error(`--statement-budget must be a number of seconds, not ${budget}`);
  }
  const cacheDir = values.get('cache');
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    plan,
    out,
    concurrency,
    maxTokens,
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
    ...(cacheDir === undefined ? {} : { cacheDir }),
  };
}

/** The turn, built from the product's generator so a deployment and this pass cannot drift apart. */
export function askerOf(
  generator: ReturnType<typeof createGraphLlmGenerator>,
): (target: EmptyTurnTarget, schema: OntologySchema) => Promise<string | undefined> {
  return async (target, schema) => {
    const delegated = await generator.plan('sparql', target.question, schema, {
      // The statement, not the reply: a run keeps answers and the answer is the query. The model
      // reads its own statement in the assistant turn, which is what it needs to change.
      previous: target.previous,
      statement: target.previous,
      mode: 'diagnosed',
    });
    return delegated.plan.query;
  };
}

/**
 * An opener that keeps the column names, which is what the board's comparison needs.
 *
 * `openerOf` in `arm.ts` returns a `GraphRunner`, whose outcome has rows and no columns — enough for
 * the repair pass, which only asks whether a statement returned anything — and not enough here: two
 * results are equal under `sameResult` only when their projections agree, so a pass that dropped the
 * columns would count a right answer as wrong whenever the gold projected a different header.
 *
 * The directory is read once, and a graph the archive does not hold is refused with a sentence that
 * names it rather than with a parser error from an empty path.
 */
export function openerWithColumns(
  kgDir: string,
  statementMs?: number,
): (kg: string) => Promise<GraphEngine> {
  const files = kgFilesIn(kgDir);
  return async (kg: string) => {
    const file = files.get(kg);
    if (file === undefined) throw new Error(`empty turn: no graph on disk for ${kg}`);
    return openKg(file, statementMs === undefined ? {} : { statementMs });
  };
}

/** Read the plan, attach the corpus, spend the turn, and write every reply beside its verdict. */
export async function runEmptyTurn(settings: EmptyTurnArgs & { readonly provider: LlmProvider }): Promise<EmptyTurnReport> {
  const log = settings.log ?? ((line: string) => { console.log(line); });
  const targets = attachPairs(planOf(JSON.parse(readFileSync(settings.plan, 'utf8')) as unknown), settings.corpus);
  const { schemas } = graphsOf(settings.kgDir, (line) => log(line));
  const metered = withCallCounter(settings.provider);
  const store: ContentStore<StoredArm> | undefined = settings.cacheDir === undefined
    ? undefined
    : openStore<StoredArm>(settings.cacheDir, ARM_PROMPT_VERSION, replyOf);
  const provider = store === undefined ? metered.provider : cachedProvider(metered.provider, store);
  const generator = createGraphLlmGenerator({ provider, maxTokens: settings.maxTokens });
  const report = await spendEmptyTurn({
    targets,
    schemas,
    open: openerWithColumns(settings.kgDir, settings.statementMs),
    ask: askerOf(generator),
    concurrency: settings.concurrency,
    log,
  });
  const usage = metered.usage();
  const yuan = billOf(settings.provider.model, {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: usage.cachedTokens,
  });
  const priced: EmptyTurnReport = {
    ...report,
    model: settings.provider.model,
    calls: metered.calls(),
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: usage.cachedTokens,
    ...(yuan === undefined ? {} : { yuan }),
  };
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(priced, null, 1)}\n`);
  for (const line of describeEmptyTurn(priced)) log(line);
  log(`wrote ${settings.out}`);
  return priced;
}

/**
 * The entry point a `package.json` script calls.
 *
 * `provider` is injectable so the pass can be held to a test without an endpoint — the same seam
 * every other pass in this repository has, and the reason a dispatch and a test run the same code.
 * A caller that supplies one is not asked for a key; a caller that does not is.
 */
export async function main(argv: readonly string[], provider?: LlmProvider): Promise<number> {
  const args = parseEmptyTurnArgs(argv);
  await runEmptyTurn({ ...args, provider: provider ?? providerFor(process.env) });
  return 0;
}

/**
 * The provider a dispatch runs with, refused before the plan is read when there is no key.
 *
 * A function rather than an inline expression so the refusal has a name a test can call: a dispatch
 * with no key must fail on the key, not on a 401 after it has already opened twenty graphs.
 */
export function providerFor(env: Record<string, string | undefined>): LlmProvider {
  const target = targetOf(env);
  if (target.apiKey === '') throw new Error(`no API key: set ${llmKeyHint()}`);
  return providerFrom(target);
}

/** One line, and a non-zero exit: the only line a failed dispatch prints. */
export function onFailure(error: unknown): number {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)).catch(onFailure));
