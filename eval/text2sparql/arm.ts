/**
 * This repository's own answers to the SPARQL board, written by a model.
 *
 * ## What was missing, and why it is an arm and not a feature
 *
 * Round 332 read Spider4SPARQL for the first time and produced four facts about the *archive* — a
 * zero-byte graph, a truncated one, 130 questions naming a predicate their graph does not hold, and a
 * reference row of 117 of 1,030. None of them is a number about this product, because no arm of this
 * repository had ever answered a question on that board. Every other field has one; this one had
 * `instrumented, EA = -`.
 *
 * The arm below closes that: one question, one call, one query, written against a schema of the graph
 * read from the graph itself. It writes its answers in **the published file's own format**, so
 * the reading is not a second scorer. `run.ts --reference <this file>` is the same code path that
 * scored GPT-3.5's answers, and `predictionsOf` validates the file before a query runs.
 *
 * ## What round 337 changed, and why it had to
 *
 * The first version of this arm carried its own system message and built its own messages. It scored
 * 53.77% on the board, and the number was not a number about this product: the prompt that produced it
 * was a second implementation, living in a test harness, of the one a deployment sends. A board like
 * that measures the board.
 *
 * So the arm now calls `createGraphLlmGenerator` with a schema built from the archive's own triples
 * and no options set, and the store — which has to hash a request before the request exists — moved
 * to a decorator around the provider. The arm no longer contains a single line of prompt text, and
 * `test/sparql-shipment.test.ts` asserts that the answer a dispatch reads is the answer the product
 * writes: the same function, in the same order, with the grouping clause the library adds.
 *
 * ## Three decisions, each of which could have made the number meaningless
 *
 * 1. **The prompt carries the schema, not the gold.** The schema is read from the archive's triples
 *    by `ontology.ts`; the gold query is never in the message. A prompt that leaked the answer would
 *    score the harness's ability to copy.
 * 2. **One call, one query, no repair loop.** A self-correcting arm is a different mechanism with a
 *    different price, and an arm that repaired would make "the model cannot write SPARQL" and "the
 *    model writes it in two tries" the same reading. The repair loop is a separate arm, priced
 *    separately, and the ablation between them is the point.
 * 3. **A refusal is written as an empty string, not dropped.** A model that answers with prose has
 *    refused; the row keeps its place in the file so the attribution in `reference.ts` sees one
 *    answer per question, and the reading counts it wrong because an empty query does not run.
 *
 * ## The cost, before it is spent
 *
 * One call per question, `maxTokens: 512`, temperature 0, and every reply stored under a key that
 * hashes the exact request. A second run over the same board reads the store and costs nothing, so
 * the price of improving the prompt is paid once per change rather than once per experiment.
 * The bill is printed with the run, priced by `billOf` — an unpriced model prints tokens and says so
 * rather than reporting zero.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHttpProvider, withCallCounter, type LlmProvider } from '@agentix-e/nl2charts-ai';
import { createGraphLlmGenerator, schemaDdl } from '@agentix-e/nl2charts-ai/graph';
import { isNl2ChartsError, type OntologySchema } from '@agentix-e/nl2charts-spec';
import { billOf, formatYuan } from '../price.js';
import { cacheKey, openStore, type ContentStore } from '../text2vis/content-store.js';
import { loadPairs, normaliseGold } from './corpus.js';
import { DEFAULT_CORPUS, runStatement } from './run.js';
import type { SparqlPair } from './corpus.js';
import { readOntology, schemaOf, type Ontology } from './ontology.js';
import { describeValidation, validateAnswers } from './validator.js';
import { kgFilesIn, openKg, type KgFile } from './kg.js';
import { repairPass, type GraphRunner, type RepairReport } from './repair.js';
import { runIfEntry } from '../graph/entry.js';

/**
 * The record type's version, bumped by hand when the prompt changes meaning.
 *
 * The prompt's text is hashed into the cache key, so a wording change that alters meaning but keeps
 * the same messages is the only case this number guards; a bump turns a store full of answers to the
 * old question into a clean miss.
 */
/**
 * The record type's version, bumped by hand when the meaning of a stored reply changes.
 *
 * The messages are hashed into the cache key, so a change in what was sent is a clean miss by
 * construction. This number guards the one case a hash cannot see: the bytes are identical and the
 * record means something else. Round 337 bumped it, because the bytes changed wholesale — the prompt
 * is the product's now. Round 339 bumps it again: the same product prompt gained five sentences, and a
 * cached answer from version 2 would be an answer to a prompt that no longer exists.
 */
export const ARM_PROMPT_VERSION = 3;

/**
 * The provider, with the store in front of it.
 *
 * The arm used to build its own messages so that it could hash them before asking, and that made the
 * prompt a second implementation of the product's: a board that measures a prompt the product never
 * sends measures the board. Hashing at the transport is the fix — whatever the generator puts on the
 * wire is what the key covers, and the arm knows nothing about the text. A hit answers with the
 * stored reply and zero usage, so a second run over the same board costs nothing while the bill still
 * counts only what the endpoint was asked.
 *
 * `json` is not in the key because this generator always sends it, and a key that varied on a
 * constant would be noise. Everything the endpoint may answer differently on is in it: the messages,
 * the model, the thinking switch and the caps.
 */
export function cachedProvider(inner: LlmProvider, store: ContentStore<StoredArm>): LlmProvider {
  return {
    id: inner.id,
    model: inner.model,
    ...(inner.capabilities === undefined ? {} : { capabilities: inner.capabilities }),
    async complete(request, options) {
      const key = cacheKey(
        {
          messages: request.messages,
          model: inner.model,
          thinking: request.thinking,
          maxTokens: request.maxTokens,
          temperature: request.temperature ?? null,
        },
        ARM_PROMPT_VERSION,
      );
      const stored = store.get(key, { model: inner.model });
      if (stored !== undefined) {
        return {
          text: stored.text,
          model: inner.model,
          usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 },
        };
      }
      const response = await inner.complete(request, options);
      store.put(key, { text: response.text, model: inner.model });
      return response;
    },
  };
}

/** One answer as the published file states it, so the same reader can score it. */
export interface ArmPrediction {
  /**
   * The question this answers, by the corpus's own one-based number.
   *
   * The published files carry no index, and round 334's pairing had to rebuild one by consuming
   * duplicate questions in file order — a queue whose correctness nobody could check and which was in
   * fact rebuilt twice before it produced the right count. An answer of ours states its question, so
   * a pairing reads it rather than inferring it. `predictionsOf` ignores fields it does not use, so
   * writing one costs a reader of the published shape nothing.
   */
  readonly index: number;
  readonly db_id: string;
  readonly natural_language_question: string;
  readonly predicted_sparql: string;
  /** Whether the reply held no query. A row that is here and refused still occupies its question. */
  readonly refused: boolean;
}

/** One stored answer: the reply, and the model that wrote it. The model is checked on read. */
export interface StoredArm {
  readonly text: string;
  readonly model: string;
}

export interface ArmSettings {
  readonly pairs: readonly SparqlPair[];
  /**
   * The schema of each graph, by lower-cased name. A graph absent here was not on disk.
   *
   * A schema and not a rendered description: the arm hands the product the same value type a
   * deployment hands it, so the prompt this board measures is the prompt a deployment sends.
   */
  readonly schemas: ReadonlyMap<string, OntologySchema>;
  readonly provider: LlmProvider;
  readonly concurrency: number;
  readonly maxTokens: number;
  readonly cache?: ContentStore<StoredArm>;
  readonly log?: (line: string) => void;
}

export interface ArmReport {
  readonly model: string;
  readonly asked: number;
  readonly refused: number;
  readonly missingGraphs: readonly string[];
  readonly calls: number;
  /**
   * Answers the product rewrote before returning them.
   *
   * Evidence that the arm ran the product's pipeline rather than a model and a regex: the grouping
   * clause, the quoting repair and the schema rewrites live in the generator, and an answer that
   * carries one is an answer this repository's library produced.
   */
  readonly rewritten: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly yuan?: number;
  readonly rows: readonly ArmPrediction[];
}

/** The reply a cache entry holds, validated before it is used. */
export function replyOf(parsed: unknown, expect: { readonly model: string } | undefined): StoredArm | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const entry = parsed as { text?: unknown; model?: unknown };
  if (typeof entry.text !== 'string' || typeof entry.model !== 'string') return undefined;
  // A store copied from another model's directory answers a key with an answer this model did not
  // write, and a reading that mixed the two would be a mean of two arms. Refused as a miss.
  if (expect !== undefined && entry.model !== expect.model) return undefined;
  return { text: entry.text, model: entry.model };
}

/**
 * Ask every question once, in the corpus's order, at most `concurrency` at a time.
 *
 * Order is preserved by writing into a preallocated array rather than by collecting results as they
 * arrive: the published file's attribution consumes duplicate questions in file order, and a run that
 * reordered them would attribute two identical questions' answers to each other.
 */
export async function runArm(settings: ArmSettings): Promise<ArmReport> {
  // The counter sits inside the store, so a cached answer is not a call and a stored run's token
  // counts stay a statement about what the endpoint was asked.
  const metered = withCallCounter(settings.provider);
  const provider = settings.cache === undefined ? metered.provider : cachedProvider(metered.provider, settings.cache);
  // The product's generator, with the product's defaults. Not one arm option is set here: an arm
  // that turned pruning off or asked for a pattern schema would be measuring a different pipeline.
  const generator = createGraphLlmGenerator({ provider, maxTokens: settings.maxTokens });
  const rows: ArmPrediction[] = new Array<ArmPrediction>(settings.pairs.length);
  const missing = new Set<string>();
  let next = 0;
  let asked = 0;
  let refused = 0;
  let rewritten = 0;
  const before = { hits: settings.cache?.hits ?? 0, misses: settings.cache?.misses ?? 0 };

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= settings.pairs.length) return;
      const pair = settings.pairs[index] as SparqlPair;
      const schema = settings.schemas.get(pair.kg.toLowerCase());
      if (schema === undefined) {
        // A question whose graph is not on disk is not asked: an answer to it would be about a graph
        // the model never saw, and the row is left out of the file rather than filled with a guess.
        missing.add(pair.kg);
        continue;
      }
      asked += 1;
      let query: string | undefined;
      try {
        const delegated = await generator.plan('sparql', pair.question, schema);
        query = delegated.plan.query;
        if ((delegated.rewrites?.length ?? 0) > 0) rewritten += 1;
      } catch (error) {
        // A reply that is not a JSON plan, or a plan that is not one read-only statement, is a
        // refusal: the model was asked for a query and did not give one. Anything else — an endpoint
        // that could not be reached, a key that was not set — is a failed run and must not be
        // counted as a board full of refusals.
        if (!isNl2ChartsError(error) || error.code !== 'NL2C_E_INVALID_INPUT') throw error;
      }
      if (query === undefined) refused += 1;
      rows[index] = {
        index: pair.index,
        db_id: pair.kg,
        natural_language_question: pair.question,
        predicted_sparql: query ?? '',
        refused: query === undefined,
      };
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(settings.concurrency, settings.pairs.length)) }, worker);
  await Promise.all(workers);

  const usage = metered.usage();
  const yuan = billOf(settings.provider.model, {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: usage.cachedTokens,
  });
  const report: ArmReport = {
    model: settings.provider.model,
    asked,
    refused,
    rewritten,
    missingGraphs: [...missing].sort(),
    calls: metered.calls(),
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: usage.cachedTokens,
    cacheHits: (settings.cache?.hits ?? 0) - before.hits,
    cacheMisses: (settings.cache?.misses ?? 0) - before.misses,
    ...(yuan === undefined ? {} : { yuan }),
    rows: rows.filter((row): row is ArmPrediction => row !== undefined),
  };
  for (const line of describeArm(report)) settings.log?.(line);
  return report;
}

/** The lines a run prints, one fact per line. */
export function describeArm(report: ArmReport): readonly string[] {
  const lines: string[] = [];
  lines.push(
    `sparql arm: ${String(report.asked)} questions asked, ${String(report.refused)} answered with no query, `
    + `${String(report.rewritten)} rewritten by the product`
    + (report.missingGraphs.length === 0 ? '' : `, ${String(report.missingGraphs.length)} graphs not on disk`),
  );
  const perQuestion = report.calls === 0 ? undefined : (report.yuan ?? 0) / report.calls;
  lines.push(
    `tokens: ${String(report.promptTokens)} prompt (${String(report.cachedPromptTokens)} cached) + `
    + `${String(report.completionTokens)} completion over ${String(report.calls)} calls`,
  );
  lines.push(
    report.yuan === undefined
      ? `bill: no price on file for ${report.model} — the tokens above are the measurement`
      : `bill: ${formatYuan(report.yuan)} for ${String(report.calls)} calls`
        + (perQuestion === undefined ? '' : ` (${formatYuan(perQuestion)}/question)`) + ` — ${report.model}`,
  );
  // Stated because a cached run's token counts are the misses only, and a reader comparing two runs
  // would otherwise read a cheaper bill as a cheaper prompt.
  if (report.cacheHits > 0) {
    lines.push(`cache: ${String(report.cacheHits)} answers read from the store, ${String(report.cacheMisses)} asked for`);
  }
  return lines;
}

/** Where the endpoint is, as the environment states it. */
export interface ArmTarget {
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
}

/**
 * The endpoint this arm asks.
 *
 * The variable names are the ones every other arm in this repository reads (`LLM_MODEL`,
 * `LLM_BASE_URL`, `DEEPSEEK_API_KEY`), so one set of secrets serves a dispatch of any board, plus one
 * name of its own so a SPARQL dispatch can pick a model without moving another arm's default.
 */
export function targetOf(env: Record<string, string | undefined>): ArmTarget {
  return {
    model: env.SPARQL_LLM_MODEL ?? env.LLM_MODEL ?? 'deepseek-chat',
    baseUrl: env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey: env.LLM_API_KEY ?? env.DEEPSEEK_API_KEY ?? '',
  };
}

/**
 * The provider a dispatch runs with, from the target the environment named.
 *
 * A function rather than an inline expression so a test can read what it built: the model name on a
 * provider is what the bill and the cache key are keyed on, and an arm that silently asked a
 * different endpoint than the one the dispatch named would price one model and read another.
 */
export function providerFrom(target: ArmTarget): LlmProvider {
  return createHttpProvider({
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    model: target.model,
    retries: 2,
    // A query is a short answer, but a reasoning model spends its deliberation inside the deadline,
    // and the deadline is on the reply: generous enough for a think, short enough that a stuck call
    // does not hold the whole board.
    timeoutMs: 180_000,
  });
}

export interface ArmArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly out: string;
  readonly limit?: number;
  readonly concurrency: number;
  readonly maxTokens: number;
  readonly cacheDir?: string;
  /**
   * Ask once more for every answer that did not run.
   *
   * A flag rather than a default because it changes what the run costs and what it means: with it, a
   * dispatch measures a generator plus a correction; without it, the generator alone. Both readings
   * are written, so the comparison between them is paired inside one dispatch.
   */
  readonly repair: boolean;
  /**
   * Take the empty turn as well: one more call for an answer that ran and matched nothing.
   *
   * A separate flag from `repair` because the two populations are disjoint and the product fires both
   * by default — `createGraphAsk` retries an answer that did not run and an answer that returned
   * nothing. An arm that fires only the first is measuring a caller that stops halfway.
   */
  readonly emptyTurn: boolean;
  /**
   * Milliseconds an answer may run before the repair pass gives up on it.
   *
   * The same knob the scorer has, in the same unit, because the two have to agree: if the repair pass
   * ran a statement the board would later stop, it would accept an answer the board counts unread.
   */
  readonly statementMs?: number;
}

/** The flags that stand alone. Everything else consumes the next argument as its value. */
const BARE_FLAGS: ReadonlySet<string> = new Set(['repair', 'empty-turn']);

/**
 * Every flag this tool reads.
 *
 * Named because the alternative is silence: the parser used to accept any `--name value` pair and read
 * the three it knew, so a dispatch spelled `--max-token 400` (one letter short) ran at the default and
 * reported a reading nobody could attribute. A flag that is not on this list is a typo, and a typo in a
 * dispatch is a wrong number after the money is spent.
 */
const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  'kg-dir', 'corpus', 'out', 'limit', 'concurrency', 'max-tokens', 'cache', 'repair', 'empty-turn',
  'statement-budget',
]);

/** Parse the command line, refusing anything this tool does not use. */
export function parseArmArgs(argv: readonly string[]): ArmArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    if (BARE_FLAGS.has(name)) {
      values.set(name, 'true');
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) throw new Error('--kg-dir is required: there is no default board');
  const out = values.get('out');
  if (out === undefined) throw new Error('--out is required: an answer that is not written cannot be scored');
  const limit = values.get('limit');
  if (limit !== undefined && (!Number.isInteger(Number(limit)) || Number(limit) <= 0)) {
    throw new Error(`--limit must be a positive integer, not ${limit}`);
  }
  const concurrency = Number(values.get('concurrency') ?? 6);
  if (!Number.isInteger(concurrency) || concurrency <= 0) throw new Error('--concurrency must be a positive integer');
  // 512 and not 400: the reply is a JSON object that carries the query, so the cap has to hold an
  // envelope as well as a statement, and a query cut by four tokens over is a refusal rather than a
  // shorter answer.
  const maxTokens = Number(values.get('max-tokens') ?? 512);
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) throw new Error('--max-tokens must be a positive integer');
  const cacheDir = values.get('cache');
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (!Number.isFinite(seconds) || (seconds as number) < 0)) {
    throw new Error(`--statement-budget must be a number of seconds, not ${budget}`);
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    out,
    ...(limit === undefined ? {} : { limit: Number(limit) }),
    concurrency,
    maxTokens,
    // `--cache none` is how a dispatch measures the prompt it just changed rather than a store it
    // inherited; `undefined` would be a second spelling of the same absence.
    ...(cacheDir === 'none' ? {} : { cacheDir: cacheDir ?? 'eval/.cache/sparql-arm' }),
    repair: values.get('repair') === 'true',
    emptyTurn: values.get('empty-turn') === 'true',
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
  };
}

/**
 * The bridge between the archive and the repair pass: a graph open, a statement run, a graph closed.
 *
 * Exported because it is where the two halves of the pass have to agree. The scorer runs every answer
 * through `normaliseGold` before executing it, so an answer that only fails for want of a `PREFIX` line
 * is not broken and must not be repaired; and the scorer stops a statement at its budget, so a query
 * that is merely slow must be reported as slow rather than as wrong. A repair pass that skipped either
 * rule would rewrite answers the board had already accepted.
 */
export function openerOf(
  graphs: ReadonlyMap<string, KgFile>,
  statementMs?: number,
): (kg: string) => Promise<GraphRunner> {
  return async (key: string) => {
    const file = graphs.get(key);
    if (file === undefined) throw new Error(`sparql arm: no graph on disk for ${key}`);
    const engine = await openKg(file, statementMs === undefined ? {} : { statementMs });
    return {
      run: async (statement: string) => {
        const result = await runStatement(engine, normaliseGold(statement));
        return result.ok
          ? { ok: true, rows: result.rows }
          : { ok: false, why: result.why, ...(result.stopped === true ? { stopped: true } : {}) };
      },
      close: () => engine.close(),
    };
  };
}

/** What one read of the archive yields: the prompt block per graph, and the ontology behind it. */
export interface ArchiveReading {
  /** The schema the product is handed, per graph. */
  readonly schemas: Map<string, OntologySchema>;
  /** The same parse, kept for the validator, so a graph is not read twice. */
  readonly ontologies: Map<string, Ontology>;
}

/**
 * Read every graph on disk once, and keep both what the model is shown and what it is checked against.
 *
 * Two maps rather than two reads: the schema is `schemaOf`'s translation of the same parse the
 * validator checks `checkQuery` against, so a graph cannot be described from one reading of the file
 * and validated against another. It also means the archive is parsed once per run, which matters on
 * `world_1`.
 */
export function graphsOf(kgDir: string, log: (line: string) => void): ArchiveReading {
  const schemas = new Map<string, OntologySchema>();
  const ontologies = new Map<string, Ontology>();
  for (const [key, file] of kgFilesIn(kgDir)) {
    const ontology = readOntology(readFileSync(file.path, 'utf8'));
    const schema = schemaOf(ontology, key);
    schemas.set(key, schema);
    ontologies.set(key, ontology);
    // The block is measured rather than estimated, because it is the largest part of a prompt and the
    // one that a profile can quietly grow: it is rendered here by the same function the generator
    // calls, so the count on this line is the count the model was charged for.
    const block = schemaDdl(schema, 'sparql');
    const note = ontology.unparsed === 0 ? '' : `, ${String(ontology.unparsed)} lines unreadable`;
    const valued = schema.predicates.filter((predicate) => (predicate.values?.length ?? 0) > 0).length;
    log(
      `[${key}] ${String(ontology.classes.length)} classes, ${String(ontology.properties.length)} properties `
      + `(${String(valued)} with values), ${String(block.length)} chars${note}`,
    );
  }
  return { schemas, ontologies };
}

export interface ArmDeps {
  readonly log?: (line: string) => void;
  readonly env?: Record<string, string | undefined>;
  readonly provider?: LlmProvider;
  readonly cache?: ContentStore<StoredArm>;
}

/**
 * The tool. Returns zero on success, because the guard turns a return value into an exit code.
 *
 * The first version returned the number of questions answered, and a dispatch with 1,034 of them
 * exited **10**: `runIfEntry` assigns the value to `process.exitCode`, and a code above 255 is
 * truncated by the shell. The count is printed on the run's own line; the exit code says whether the
 * run happened, which is the only thing a workflow can act on.
 */
export async function main(argv: readonly string[], deps: ArmDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const env = deps.env ?? process.env;
  const args = parseArmArgs(argv);
  const all = loadPairs(args.corpus);
  const pairs = args.limit === undefined ? all : all.slice(0, args.limit);
  log(`sparql arm: ${String(pairs.length)} of ${String(all.length)} questions over ${args.kgDir}`);
  // Before the archive is read: a run with no key cannot answer anything, and a caller that is told
  // its graphs are missing will go and look at the wrong thing.
  const target = targetOf(env);
  if (deps.provider === undefined && target.apiKey === '') {
    throw new Error('sparql arm: no key. Set LLM_API_KEY or DEEPSEEK_API_KEY in the environment, never in the repository');
  }
  const archive = graphsOf(args.kgDir, log);
  const schemas = archive.schemas;
  const provider = deps.provider ?? providerFrom(target);
  // The store is the one `text2vis` wrote and both arms use; a second copy would be a second
  // definition of "the same request", and the key is the correctness argument.
  const cache = deps.cache ?? (args.cacheDir === undefined
    ? undefined
    : openStore<StoredArm>(args.cacheDir, ARM_PROMPT_VERSION, replyOf));
  const report = await runArm({
    pairs,
    schemas,
    provider,
    concurrency: args.concurrency,
    maxTokens: args.maxTokens,
    ...(cache === undefined ? {} : { cache }),
    log,
  });
  // Before scoring, and before any repair: what the answers name that their graphs do not hold. It is a
  // diagnosis rather than a repair — measured on this archive it finds nothing a repair could use,
  // because every finding is on a graph whose schema could not be read — and printing it is what makes
  // that a reading rather than a claim in a commit message.
  for (const line of describeValidation(validateAnswers(report.rows, archive.ontologies))) log(line);
  mkdirSync(dirname(args.out), { recursive: true });
  writeAnswers(args.out, report.rows);
  log(`wrote ${args.out} (${String(report.rows.length)} rows)`);
  // Either correction opens the pass: they are two disjoint populations, and a dispatch that takes
  // only the empty turn is a legitimate reading of the product with its failure repair switched off.
  if (!args.repair && !args.emptyTurn) {
    writeReport(reportPath(args.out), report);
    log(`wrote ${reportPath(args.out)} (what the run cost)`);
    return 0;
  }
  // The first pass's answers are kept under their own name before anything is replaced, because the
  // comparison that decides whether the correction worked has to be paired: same corpus, same graphs,
  // same dispatch, one difference. Writing the repaired file over the original and comparing against
  // a previous dispatch would measure the sampling between two runs, which round 334 showed is 4.24%.
  const before = beforePath(args.out);
  writeAnswers(before, report.rows);
  log(`wrote ${before} (the same ${String(report.rows.length)} answers, before any repair)`);
  const outcome = await repairPass({
    rows: report.rows,
    pairs,
    schemas,
    open: openerOf(kgFilesIn(args.kgDir), args.statementMs),
    provider,
    maxTokens: args.maxTokens,
    concurrency: args.concurrency,
    ...(cache === undefined ? {} : { cache }),
    ...(args.emptyTurn ? { emptyTurn: true } : {}),
    log,
  });
  writeAnswers(args.out, outcome.rows);
  // The report is written beside the answers, not only printed.
  //
  // Round 339's dispatch printed its bill and its repair counts and left them in a job log, and the
  // job log is not reachable from outside without a token this repository's readers do not have — so
  // the round could cite its accuracy and not its cost, which is the one number a benchmark about
  // cost control cannot afford to lose. The answers file holds predictions for the published shape;
  // this one holds what the run cost, and it is a separate file because a reader of the published
  // shape must not have to ignore a field that is not part of it.
  writeReport(reportPath(args.out), outcome);
  log(
    `wrote ${args.out} (${String(outcome.rows.length)} rows: ${String(outcome.patched)} normalised, `
    + `${String(outcome.repaired)} repaired by a call)`,
  );
  return 0;
}

/** Where the run's own report goes: beside the answers, distinguishable from them. */
export function reportPath(out: string): string {
  return out.endsWith('.json') ? `${out.slice(0, -'.json'.length)}-report.json` : `${out}.report.json`;
}

function writeReport(path: string, report: ArmReport | RepairReport): void {
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

/** The answer file, in the published shape plus the one field of ours that names the question. */
function writeAnswers(path: string, rows: readonly ArmPrediction[]): void {
  // `predictionsOf` ignores what it does not read, so the index costs a reader of the published shape
  // nothing, and the artifact keeps the count of refusals without a second file.
  writeFileSync(path, `${JSON.stringify(rows, null, 2)}\n`);
}

/** Where the first pass's answers go when `--repair` will replace some of them. */
export function beforePath(out: string): string {
  return out.endsWith('.json') ? `${out.slice(0, -'.json'.length)}.before.json` : `${out}.before.json`;
}

/**
 * What a failed run says: one line, and a non-zero exit code.
 *
 * A named function rather than a closure at the bottom of the module, because the only line that
 * reaches it is the one no test can enter — the process running the tool — and a reading that cannot
 * be checked is a reading nobody has.
 */
export function onFailure(error: unknown): number {
  console.error(error instanceof Error ? error.message : String(error));
  // One, not zero: the guard assigns this value to `process.exitCode` *after* this returns, so a
  // handler that set the code and returned success would be overwritten by its own return value.
  return 1;
}

// A dispatch runs this file and a test imports it, which is the guard every tool here uses.
runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)).catch(onFailure));
