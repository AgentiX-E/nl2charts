/**
 * The repair pass: an answer that will not run is asked for again, once.
 *
 * ## Why this exists, in one measured sentence
 *
 * Of the 487 wrong answers round 334's arm gave, **135 did not fail to be understood — they failed to
 * be SPARQL**: `SELECT ?country (COUNT(?singer) AS ?count) WHERE { … }` with no `GROUP BY`, which the
 * specification forbids and the engine refuses, and **66 put a subquery inside a `FILTER`**, which the
 * grammar forbids too. That is 201 of 487 failures decided before any comparison happens, and each one
 * comes with a sentence from the engine that says what is wrong. Handing that sentence back to the
 * model is a correction, not an answer: it carries no gold, no rows and no result, only the parse.
 *
 * ## Why the engine and not a hand-written checker
 *
 * SCHEMAFORGE validates a candidate query against a schema before returning it. A schema is the part
 * of validity this archive can state statically; the grammar, the aggregate rule and the binding rule
 * are not in a schema, and re-implementing them here would be a second SPARQL implementation whose
 * disagreements with the engine would be indistinguishable from the model's. So the check is the
 * execution itself, under the board's own statement budget, and the message the repair carries is the
 * engine's own.
 *
 * ## The invariant
 *
 * A repair can only replace an answer that did not run, with an answer that runs. If the new reply is
 * empty, unparseable, or itself fails, the original is kept — the pass is allowed to fail to help and
 * is not allowed to make things worse. That is also what makes its cost bounded and its effect
 * attributable: every changed answer is one that could not execute before.
 */

import { withCallCounter, type LlmProvider } from '@agentix-e/nl2charts-ai';
import { createGraphLlmGenerator, regroupByAggregate } from '@agentix-e/nl2charts-ai/graph';
import { repairVocabulary, vocabularyOfSchema, type VocabularyRepair } from '@agentix-e/nl2charts-ai/graph';
import { isNl2ChartsError, type OntologySchema } from '@agentix-e/nl2charts-spec';
import { billOf } from '../price.js';
import type { ContentStore } from '../text2vis/content-store.js';
import type { ArmPrediction, StoredArm } from './arm.js';
import { cachedProvider } from './arm.js';
import type { SparqlPair } from './corpus.js';

/** One statement's outcome, as `run.ts` already reports it. */
export interface RunOutcome {
  readonly ok: boolean;
  readonly rows?: readonly unknown[];
  readonly why?: string;
  readonly stopped?: boolean;
}

/** An open graph. The repair pass runs every answer for one graph before closing it. */
export interface GraphRunner {
  run: (statement: string) => Promise<RunOutcome>;
  close: () => Promise<void>;
}

export interface RepairSettings {
  /** The first pass's answers, in corpus order. */
  readonly rows: readonly ArmPrediction[];
  /** The same questions, for the prompt the first pass was given. */
  readonly pairs: readonly SparqlPair[];
  /** The schema of each graph, by lower-cased name: the same value the first pass was given. */
  readonly schemas: ReadonlyMap<string, OntologySchema>;
  /** Opens one graph; called once per graph rather than once per question. */
  readonly open: (kg: string) => Promise<GraphRunner>;
  readonly provider: LlmProvider;
  readonly maxTokens: number;
  readonly concurrency: number;
  readonly cache?: ContentStore<StoredArm>;
  readonly log?: (line: string) => void;
  /**
   * Whether a statement that did not run is worth a call.
   *
   * On by default, because that is the shipped configuration and the pass exists to measure it. Off
   * for a reading of the free corrections alone: those two rules rewrite text, so their effect is a
   * function of the answers rather than a sample of the model, and measuring them on a fixed file is
   * the only way to separate +1.06 points from the arm's own 4.24% of verdict noise. A pass with
   * this off cannot call the model at all — `normalise.ts` hands it a provider that refuses — which
   * makes "this reading spent no tokens" a property of the code rather than a claim about a bill.
   */
  readonly repairCall?: boolean;
  /**
   * Whether to take the turn the product takes when a statement runs and returns nothing.
   *
   * Off by default, because a reading has to be able to say which configuration produced it and the
   * board's rows were taken without this turn. `createGraphAsk` fires it by default
   * (`options.emptyRetry ?? 'diagnosed'`), so an arm that never fires it is measuring a caller that
   * does not retry — understating the shipped product by whatever the turn recovers.
   */
  readonly emptyTurn?: boolean;
}

export interface RepairReport {
  /** Answers that were executed: every row whose query is not empty. */
  readonly executed: number;
  /** Of those, the ones that did not run. The population this pass exists for. */
  readonly failed: number;
  /** Failed answers the grouping normalisation alone made runnable. No call was made for these. */
  readonly patched: number;
  /**
   * Empty answers the vocabulary repair had something to say about: a rewrite was proposed.
   *
   * The denominator of the rule's own effect, and the reason it is a separate counter: a proposal
   * that returns nothing is a statement the graph still cannot answer, so "30 names changed, 15
   * answers adopted, 11 became right" is three facts and a reading that printed only the last one
   * could not tell a rule that fires rarely from one that fires and fails.
   */
  readonly vocabularyProposed: number;
  /**
   * Empty answers the schema's own spelling of their names made answerable. No call was made for
   * these either, and they are counted apart from `patched` because the two rules answer different
   * questions: one is grammar, the other is a name the graph does not hold.
   */
  readonly vocabularyPatched: number;
  /** Failed answers that a repair reply replaced with one that runs. */
  readonly repaired: number;
  /** Repair replies that ran but were kept only because the original did not run either. */
  readonly replacedUnchanged: number;
  /** Questions whose statement was stopped by the budget: slow, not broken, and not repaired. */
  readonly stopped: number;
  /** Empty answers the empty turn was spent on. Zero unless `emptyTurn` is set. */
  readonly emptyAsked: number;
  /** Of those, the ones a reply replaced with a statement that runs and returns at least one row. */
  readonly emptyRecovered: number;
  /** Empty-turn replies that were thrown away: they did not run, or they returned nothing too. */
  readonly emptyKept: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly yuan?: number;
  readonly rows: readonly ArmPrediction[];
}

/**
 * The turn that asks for a working query, given the one that did not work.
 *
 * Delegated to the product, and that is the whole of round 337's second half: the message that asks
 * for a repair is the message a deployment would send, so an arm that repairs and a product that
 * repairs cannot drift into two prompts. The product builds it from the first turn it built itself —
 * `failure` is the engine's own sentence, which is the one fact the first turn could not have.
 *
 * `previous` is the statement rather than the reply the model sent, because the reply is not stored:
 * a run keeps answers, and the answer is the query. The model reads its own query in the assistant
 * turn, which is what it needs to see in order to change it.
 */
async function askForRepair(
  generator: ReturnType<typeof createGraphLlmGenerator>,
  pair: { readonly question: string },
  schema: OntologySchema,
  previous: string,
  why: string,
): Promise<string | undefined> {
  try {
    const delegated = await generator.plan('sparql', pair.question, schema, {
      previous,
      statement: previous,
      mode: 'diagnosed',
      failure: why,
    });
    return delegated.plan.query;
  } catch (error) {
    // A reply that is not a plan is a failed repair, not a failed run: the pass keeps the original
    // answer, which is the invariant that lets its effect be attributed.
    if (isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT') return undefined;
    throw error;
  }
}

/**
 * The turn after a statement ran and returned nothing.
 *
 * The product already takes this turn: `createGraphAsk` fires `retryAfterEmpty` with
 * `options.emptyRetry ?? 'diagnosed'`, and the message it sends is `emptyTurnMessages`, which is what
 * `generator.plan` builds here from the same two arguments. Nothing is re-implemented, so an arm that
 * takes the turn and a deployment that takes it cannot drift into two prompts.
 *
 * `previous` is the statement, not the reply: a run stores answers, and the answer is the query. The
 * assistant turn therefore carries the query rather than the JSON the model wrote it in — the same
 * compromise the repair turn makes, for the same reason.
 */
async function askForEmptyTurn(
  generator: ReturnType<typeof createGraphLlmGenerator>,
  pair: { readonly question: string },
  schema: OntologySchema,
  previous: string,
): Promise<string | undefined> {
  try {
    const delegated = await generator.plan('sparql', pair.question, schema, {
      previous,
      statement: previous,
      mode: 'diagnosed',
    });
    return delegated.plan.query;
  } catch (error) {
    if (isNl2ChartsError(error) && error.code === 'NL2C_E_INVALID_INPUT') return undefined;
    throw error;
  }
}

/** What a graph's answers came to, before the report is written. */
interface Verdict {
  readonly row: ArmPrediction;
  readonly outcome: 'ran' | 'failed' | 'stopped' | 'empty';
}

/**
 * Execute every answer, then ask once for the ones that would not run.
 *
 * The graph is opened per group and closed in a `finally`, because a WASM store that is not released
 * keeps its triples: twenty graphs of a few megabytes is fine, twenty leaked copies of a 4.7 MB graph
 * is not. The repair calls inside a group run at `concurrency`, because they are network-bound and the
 * store is not — the engine sat a query out at 30 seconds in round 334, and a pass that serialised
 * 200 calls behind it would take an hour to say what one sentence per call says.
 */
export async function repairPass(settings: RepairSettings): Promise<RepairReport> {
  const byKg = new Map<string, { row: ArmPrediction; pair: SparqlPair }[]>();
  for (const row of settings.rows) {
    const pair = settings.pairs.find((entry) => entry.index === row.index);
    if (pair === undefined) continue;
    const key = row.db_id.toLowerCase();
    const bucket = byKg.get(key);
    if (bucket === undefined) byKg.set(key, [{ row, pair }]);
    else bucket.push({ row, pair });
  }

  const metered = withCallCounter(settings.provider);
  const provider = settings.cache === undefined ? metered.provider : cachedProvider(metered.provider, settings.cache);
  const generator = createGraphLlmGenerator({ provider, maxTokens: settings.maxTokens });
  const answers = new Map<number, ArmPrediction>();
  let executed = 0;
  let failed = 0;
  let patched = 0;
  let vocabularyProposed = 0;
  let vocabularyPatched = 0;
  let repaired = 0;
  let replacedUnchanged = 0;
  let stopped = 0;
  let emptyAsked = 0;
  let emptyRecovered = 0;
  let emptyKept = 0;

  for (const [key, group] of [...byKg].sort((left, right) => left[0].localeCompare(right[0]))) {
    const schema = settings.schemas.get(key);
    if (schema === undefined) {
      for (const item of group) answers.set(item.row.index, item.row);
      continue;
    }
    // A graph that will not load is a fact about the archive, not a reason to abandon the other
    // nineteen — the same rule `run.ts` applies when it scores the board. `wta_1.ttl` is truncated
    // inside `matches#loser_id`, so its 62 questions have no engine, and a pass that threw here turned
    // one unreadable file into a red job on the first dispatch that had it.
    let graph: GraphRunner;
    try {
      graph = await settings.open(key);
    } catch (error: unknown) {
      const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
      settings.log?.(`repair: [${key}] the graph did not load (${why.slice(0, 160)}); its answers are left as they were`);
      for (const item of group) answers.set(item.row.index, item.row);
      continue;
    }
    const verdicts: (Verdict & { why?: string; attempted?: string })[] = [];
    try {
      for (const item of group) {
        const query = item.row.predicted_sparql;
        if (query.trim() === '') {
          verdicts.push({ row: item.row, outcome: 'empty' });
          continue;
        }
        const outcome = await graph.run(query);
        executed += 1;
        if (outcome.ok && (outcome.rows?.length ?? 0) > 0) {
          verdicts.push({ row: item.row, outcome: 'ran' });
        } else if (outcome.ok) {
          const proposed = repairVocabulary(query, vocabularyOfSchema(schema));
          if (proposed !== undefined) vocabularyProposed += 1;
          const mended = proposed === undefined ? undefined : await answerByVocabulary(graph, proposed);
          if (mended === undefined) {
            verdicts.push({ row: item.row, outcome: 'empty' });
          } else {
            vocabularyPatched += 1;
            answers.set(item.row.index, { ...item.row, predicted_sparql: mended, refused: false });
            verdicts.push({ row: item.row, outcome: 'ran' });
          }
        } else if (outcome.stopped === true) {
          stopped += 1;
          verdicts.push({ row: item.row, outcome: 'stopped' });
        } else {
          failed += 1;
          const grouped = regroupByAggregate(query)?.query;
          if (grouped !== undefined) {
            const retried = await graph.run(grouped);
            if (retried.ok) {
              // The grammar's own repair, and it costs nothing: the answer is replaced only because it
              // did not run, and the replacement was accepted by the engine rather than by us.
              patched += 1;
              failed -= 1;
              // The grouping can make a statement runnable and still leave it empty, which is the
              // same population the vocabulary repair is for: the second rule is applied to the text
              // the first one produced, because that is the statement the engine last read.
              const proposed = (retried.rows?.length ?? 0) === 0
                ? repairVocabulary(grouped, vocabularyOfSchema(schema))
                : undefined;
              if (proposed !== undefined) vocabularyProposed += 1;
              const mended = proposed === undefined ? undefined : await answerByVocabulary(graph, proposed);
              if (mended !== undefined) {
                vocabularyPatched += 1;
                answers.set(item.row.index, { ...item.row, predicted_sparql: mended, refused: false });
                verdicts.push({ row: item.row, outcome: 'ran' });
                continue;
              }
              verdicts.push({ row: item.row, outcome: (retried.rows?.length ?? 0) === 0 ? 'empty' : 'ran' });
              answers.set(item.row.index, { ...item.row, predicted_sparql: grouped, refused: false });
              continue;
            }
          }
          verdicts.push({
            row: item.row,
            outcome: 'failed',
            why: outcome.why ?? 'the query did not run',
            ...(grouped === undefined ? {} : { attempted: grouped }),
          });
        }
      }
      const broken = verdicts.filter((verdict) => verdict.outcome === 'failed');
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const position = next;
          next += 1;
          if (position >= broken.length) return;
          const item = broken[position] as Verdict & { why: string; attempted?: string };
          const pair = group.find((entry) => entry.row.index === item.row.index)!.pair;
          // The turn carries the query that failed last, which is the patched one when there was a
          // patch: telling the model about a clause that has already been fixed would invite it to
          // remove the fix.
          const reply = await askForRepair(
            generator,
            pair,
            schema,
            item.attempted ?? item.row.predicted_sparql,
            item.why,
          );
          if (reply === undefined) continue;
          const outcome = await graph.run(reply);
          if (!outcome.ok) {
            // The repair did not run either. Keeping the first answer means the pass cannot make an
            // answer worse, which is the only invariant that lets its effect be attributed.
            replacedUnchanged += 1;
            continue;
          }
          repaired += 1;
          answers.set(item.row.index, { ...item.row, predicted_sparql: reply, refused: false });
        }
      };
      if (settings.repairCall !== false) {
        await Promise.all(Array.from({ length: Math.max(1, Math.min(settings.concurrency, broken.length)) }, worker));
      }

      // The second pass, over a disjoint population: statements that ran and matched nothing. A blank
      // statement is not one of them — there is no query to tell the model about, and its bucket is
      // `no-query`, which no turn in this pass can reach.
      if (settings.emptyTurn === true) {
        const empty = verdicts.filter(
          (verdict) => verdict.outcome === 'empty' && verdict.row.predicted_sparql.trim() !== '',
        );
        let nextEmpty = 0;
        const emptyWorker = async (): Promise<void> => {
          for (;;) {
            const position = nextEmpty;
            nextEmpty += 1;
            if (position >= empty.length) return;
            const item = empty[position] as Verdict;
            const pair = group.find((entry) => entry.row.index === item.row.index)!.pair;
            emptyAsked += 1;
            const reply = await askForEmptyTurn(generator, pair, schema, item.row.predicted_sparql);
            if (reply !== undefined) {
              const outcome = await graph.run(reply);
              // Kept only when it runs and returns a row: an answer that was wrong for being empty is
              // not improved by a second statement that is empty too, and the pass may not make an
              // answer worse — the invariant both turns share.
              if (outcome.ok && (outcome.rows?.length ?? 0) > 0) {
                emptyRecovered += 1;
                answers.set(item.row.index, { ...item.row, predicted_sparql: reply, refused: false });
                continue;
              }
            }
            emptyKept += 1;
          }
        };
        await Promise.all(Array.from({ length: Math.max(1, Math.min(settings.concurrency, empty.length)) }, emptyWorker));
        settings.log?.(`empty turn: [${key}] ${String(empty.length)} answered nothing, ${String(emptyRecovered)} recovered so far`);
      }
      settings.log?.(`repair: [${key}] ${String(group.length)} answers, ${String(broken.length)} did not run`);
    } finally {
      await graph.close();
    }
    for (const verdict of verdicts) if (!answers.has(verdict.row.index)) answers.set(verdict.row.index, verdict.row);
  }

  const usage = metered.usage();
  const yuan = billOf(settings.provider.model, {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: usage.cachedTokens,
  });
  const rows = settings.rows.map((row) => answers.get(row.index) ?? row);
  const report: RepairReport = {
    executed,
    failed,
    patched,
    vocabularyProposed,
    vocabularyPatched,
    repaired,
    replacedUnchanged,
    stopped,
    emptyAsked,
    emptyRecovered,
    emptyKept,
    calls: metered.calls(),
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedPromptTokens: usage.cachedTokens,
    ...(yuan === undefined ? {} : { yuan }),
    rows,
  };
  for (const line of describeRepair(report)) settings.log?.(line);
  return report;
}

/**
 * An empty answer, read again with the names the schema declares.
 *
 * The statement ran and matched nothing, which is what a class the graph does not hold looks like
 * from the outside: the published ontology spells a class `…/concert#concert`, the materialised
 * graph spells it `…/concert`, and a pattern over a name no subject carries is empty rather than
 * refused. The schema the first pass was given already lists the real spelling, so the repair is a
 * lookup — the same function the product applies before it spends a turn — and the statement it
 * produces is adopted only when it returns a row. That is the invariant the two turns share: this
 * pass may fail to help an empty answer and may not make one worse.
 */
async function answerByVocabulary(
  graph: GraphRunner,
  repair: VocabularyRepair,
): Promise<string | undefined> {
  const outcome = await graph.run(repair.query);
  return outcome.ok && (outcome.rows?.length ?? 0) > 0 ? repair.query : undefined;
}

/** The lines a repair pass prints, one fact per line. */
export function describeRepair(report: RepairReport): readonly string[] {
  const lines = [
    `repair: ${String(report.executed)} answers executed, ${String(report.failed)} did not run, `
      + `${String(report.stopped)} stopped by the budget`,
    `repair: ${String(report.patched)} made runnable by the grouping normalisation, `
      + `${String(report.vocabularyProposed)} names rewritten by the schema's spelling `
      + `(${String(report.vocabularyPatched)} answered), `
      + `${String(report.repaired)} by a repair call, `
      + `${String(report.replacedUnchanged)} kept because the repair did not run either`,
    `repair: ${String(report.calls)} calls, ${String(report.promptTokens)} prompt `
      + `(${String(report.cachedPromptTokens)} cached) + ${String(report.completionTokens)} completion`,
  ];
  if (report.emptyAsked > 0) {
    lines.push(
      `empty turn: ${String(report.emptyAsked)} calls, ${String(report.emptyRecovered)} replaced by a `
        + `statement that runs and returns a row, ${String(report.emptyKept)} kept`,
    );
  }
  if (report.yuan !== undefined) lines.push(`repair: bill ¥${report.yuan.toFixed(2)}`);
  return lines;
}
