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

import { withCallCounter, type LlmMessage, type LlmProvider } from '@agentix-e/nl2charts-ai';
import { billOf } from '../price.js';
import { cacheKey, type ContentStore } from '../text2vis/content-store.js';
import type { ArmPrediction, StoredArm } from './arm.js';
import type { SparqlPair } from './corpus.js';
import { buildMessages, queryOf, PROMPT_VERSION } from './arm.js';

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
  /** The description of each graph, by lower-cased name. */
  readonly descriptions: ReadonlyMap<string, string>;
  /** Opens one graph; called once per graph rather than once per question. */
  readonly open: (kg: string) => Promise<GraphRunner>;
  readonly provider: LlmProvider;
  readonly maxTokens: number;
  readonly concurrency: number;
  readonly cache?: ContentStore<StoredArm>;
  readonly log?: (line: string) => void;
}

export interface RepairReport {
  /** Answers that were executed: every row whose query is not empty. */
  readonly executed: number;
  /** Of those, the ones that did not run. The population this pass exists for. */
  readonly failed: number;
  /** Failed answers the grouping normalisation alone made runnable. No call was made for these. */
  readonly patched: number;
  /** Failed answers that a repair reply replaced with one that runs. */
  readonly repaired: number;
  /** Repair replies that ran but were kept only because the original did not run either. */
  readonly replacedUnchanged: number;
  /** Questions whose statement was stopped by the budget: slow, not broken, and not repaired. */
  readonly stopped: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedPromptTokens: number;
  readonly yuan?: number;
  readonly rows: readonly ArmPrediction[];
}

/**
 * The grouping the specification already requires, added where it is missing.
 *
 * `SELECT ?country (COUNT(?singer) AS ?count) WHERE { … }` has no `GROUP BY`, and SPARQL 1.1 says a
 * query that aggregates must group by every plain projected variable — so the query is not an
 * approximation of an answer, it is not a query. 135 of round 334's 487 wrong answers had exactly this
 * shape, and the fix is dictated by the grammar rather than guessed from the data: group by the plain
 * variables the query already projects.
 *
 * ## Why this is not a model call
 *
 * Because there is nothing to decide. A model asked to rewrite this query would be asked to apply a
 * rule it was already told, at a cost of a thousand prompt tokens, and would sometimes do something
 * else instead. A patch that is wrong is refused by the engine on the next line and the pass falls
 * through to the model; a patch that is right costs nothing. It also cannot make an answer worse: it is
 * only applied to a query that did not run, and only kept if the result runs.
 *
 * ## What it deliberately does not touch
 *
 * A query with no aggregate, where an unbound variable is a different mistake; a query that already
 * groups; and a projection with no plain variable, where there is nothing to group by. In each case
 * the honest answer is "this is not the error I fix" and the pass moves on.
 */
export function groupByPatch(query: string): string | undefined {
  const selectAt = query.search(/\bSELECT\b/i);
  const whereAt = query.search(/\bWHERE\b/i);
  if (selectAt < 0 || whereAt < 0) return undefined;
  if (/\bGROUP\s+BY\b/i.test(query)) return undefined;
  const clause = query.slice(selectAt + 'SELECT'.length, whereAt);
  if (!/\b(COUNT|SUM|AVG|MIN|MAX|SAMPLE|GROUP_CONCAT)\s*\(/i.test(clause)) return undefined;
  // Top-level tokens of the projection: anything inside parentheses is an aggregate expression and
  // anything outside that is a bare `?name` is a variable the grouping has to include.
  const plain: string[] = [];
  let depth = 0;
  let token = '';
  const tokens: string[] = [];
  for (const character of clause) {
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (depth === 0 && /\s/.test(character)) {
      if (token !== '') tokens.push(token);
      token = '';
      continue;
    }
    token += character;
  }
  if (token !== '') tokens.push(token);
  for (const item of tokens) {
    const bare = /^\?([A-Za-z_]\w*)$/.exec(item);
    if (bare !== null) plain.push(bare[1]!);
  }
  if (plain.length === 0) return undefined;
  // The clause goes before the closing brace of the group pattern, which is where `queryOf` cut the
  // reply: a trailing `ORDER BY` was already dropped by that reader, so nothing else can follow it.
  return `${query.replace(/\}\s*$/, '}')} GROUP BY ${plain.map((name) => `?${name}`).join(' ')}`;
}

/**
 * The turn that asks for a working query, given the one that did not work.
 *
 * The error is cut at 300 characters: an Oxigraph message names the position and the token it wanted,
 * which is the whole value, and the rest is a parser trace. The instruction repeats the description's
 * authority rather than adding rules of its own — a correction that also taught SPARQL would be a
 * second prompt to maintain, and the arm's first prompt is the one whose effect was measured.
 */
export function repairMessages(
  pair: { readonly question: string },
  description: string,
  previous: string,
  why: string,
): readonly LlmMessage[] {
  const first = buildMessages(pair, description);
  return [
    ...first,
    { role: 'assistant', content: previous },
    {
      role: 'user',
      content: `That query did not run: ${why.slice(0, 300)}\n\n`
        + 'Write the query again so that it runs. Use only the classes and properties named in the '
        + 'description, obey the SPARQL grammar — an aggregate in SELECT needs every plain projected '
        + 'variable in GROUP BY, and a subquery belongs in the WHERE clause rather than inside an '
        + 'expression — and answer with one query and no explanation.',
    },
  ];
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
  const answers = new Map<number, ArmPrediction>();
  let executed = 0;
  let failed = 0;
  let patched = 0;
  let repaired = 0;
  let replacedUnchanged = 0;
  let stopped = 0;

  for (const [key, group] of [...byKg].sort((left, right) => left[0].localeCompare(right[0]))) {
    const description = settings.descriptions.get(key);
    if (description === undefined) {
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
        if (outcome.ok) {
          verdicts.push({ row: item.row, outcome: (outcome.rows?.length ?? 0) === 0 ? 'empty' : 'ran' });
        } else if (outcome.stopped === true) {
          stopped += 1;
          verdicts.push({ row: item.row, outcome: 'stopped' });
        } else {
          failed += 1;
          const grouped = groupByPatch(query);
          if (grouped !== undefined) {
            const retried = await graph.run(grouped);
            if (retried.ok) {
              // The grammar's own repair, and it costs nothing: the answer is replaced only because it
              // did not run, and the replacement was accepted by the engine rather than by us.
              patched += 1;
              failed -= 1;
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
          const messages = repairMessages(pair, description, item.attempted ?? item.row.predicted_sparql, item.why);
          const identity = {
            messages,
            model: settings.provider.model,
            thinking: undefined,
            maxTokens: settings.maxTokens,
            temperature: 0,
          };
          const cacheId = cacheKey(identity, PROMPT_VERSION);
          let stored = settings.cache?.get(cacheId, { model: settings.provider.model });
          if (stored === undefined) {
            const response = await metered.provider.complete({ messages, temperature: 0, maxTokens: settings.maxTokens });
            stored = { text: response.text, model: settings.provider.model };
            settings.cache?.put(cacheId, stored);
          }
          const reply = queryOf(stored.text);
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
      await Promise.all(Array.from({ length: Math.max(1, Math.min(settings.concurrency, broken.length)) }, worker));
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
    repaired,
    replacedUnchanged,
    stopped,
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

/** The lines a repair pass prints, one fact per line. */
export function describeRepair(report: RepairReport): readonly string[] {
  const lines = [
    `repair: ${String(report.executed)} answers executed, ${String(report.failed)} did not run, `
      + `${String(report.stopped)} stopped by the budget`,
    `repair: ${String(report.patched)} made runnable by the grouping normalisation, `
      + `${String(report.repaired)} by a repair call, `
      + `${String(report.replacedUnchanged)} kept because the repair did not run either`,
    `repair: ${String(report.calls)} calls, ${String(report.promptTokens)} prompt `
      + `(${String(report.cachedPromptTokens)} cached) + ${String(report.completionTokens)} completion`,
  ];
  if (report.yuan !== undefined) lines.push(`repair: bill ¥${report.yuan.toFixed(2)}`);
  return lines;
}
