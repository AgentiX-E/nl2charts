/**
 * The board's other reading: the same answers, compared with the auxiliary column left out.
 *
 * ## Why this exists, and what it is not
 *
 * Round 349 spent the empty-result turn and paid ¥0.0748 for two questions. It also read the 41
 * answers whose rows agree and whose *width* does not, one by one, and found that every one of them
 * puts the extra column somewhere the query needed it: the gold projects a count or an age it sorts
 * by (8), the model projects the count it filters on (14). No pair answers a different question.
 *
 * The board cannot see that, because the board compares arity first: one column more is "wrong"
 * before a single value is looked at. That is the right rule for a leaderboard — it is the rule the
 * published number was computed under, and changing it would make 66.63 incomparable with the
 * reference rows on the same page. So this module does **not** change the board. It computes a
 * second number beside it, out of the same answer file, and reports it as such.
 *
 * ## The rule is the kit's, and this file is the reading
 *
 * `compareIgnoringAuxiliary` — the shedding rule, its two guards and the tail parser it depends on —
 * lives in `@agentix-e/nl2charts-devkit`, exported beside `sameResult`. It was moved there in round
 * 351 for one reason: a caller who owns a gold answer has to be able to compute the same second
 * number without importing a benchmark harness, and a rule that exists twice is a rule that will
 * one day exist in two versions. This file keeps what only a reading needs — open the graphs, run
 * both statements, count, report — and passes the board's own comparison (`ea.ts`'s `sameResult`) as
 * the equality, so `strict` here is the board's verdict and not a lookalike.
 *
 * A pair is *recovered* when it was unequal before and is equal now, and *lost* when it was equal
 * before and is not now. Both are reported; the difference is not the number.
 *
 * ## Why `lost` is possible, and therefore counted
 *
 * Column names are not part of the board's comparison — position is. Two answers can be equal while
 * projecting differently named columns (`?a ?b` against `?b ?a` with the values exchanged), and if
 * only one of those trees a name in a modifier, dropping it leaves widths that no longer match. That
 * is a defect of *this* reading and it must show up in it rather than be argued away, which is why
 * the tally carries `lost` beside `recovered` and the report prints both.
 *
 * ## The population is the answer file's, not the corpus's
 *
 * A question whose answer never ran, or whose gold did not run, is outside the comparison: it is
 * counted in `unreadable` and is not part of `population`. That is the same refusal `ea.ts` makes,
 * for the same reason — a statement the harness could not run is not evidence about a column.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { compareIgnoringAuxiliary, modifierVariables } from '@agentix-e/nl2charts-devkit';
import type { AuxiliaryVerdict, Shed } from '@agentix-e/nl2charts-devkit';
import { loadPairs, normaliseGold } from './corpus.js';
import type { SparqlPair } from './corpus.js';
import { sameResult } from './ea.js';
import { runIfEntry } from '../graph/entry.js';
import { kgFilesIn, openKg } from './kg.js';
import { variablesOutsideSelect } from './projection.js';
import { DEFAULT_CORPUS, runStatement } from './run.js';
import type { Statement } from './run.js';

/**
 * The first line of whatever was thrown, as one line.
 *
 * A driver may throw a string or an Error, and a stack trace inside a reading is noise: the line is
 * the whole message the log needs, and producing it in one place is what keeps the two catch blocks
 * below from disagreeing about which kind they handle.
 */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? (error.message.split('\n')[0] as string) : String(error);
}

/**
 * Where an extra column is bound, when this reading did not shed it.
 *
 * `modifier` never appears here — a modifier-bound column is exactly what the rule sheds — so the
 * two values below are the boundary of the rule: `pattern` is a column the query mentions inside its
 * group pattern (a join or a filter over it), and `bare` is a column the query shows and nowhere
 * uses. A rule that shed `pattern` would be shedding joins.
 */
export type ExtraBinding = 'pattern' | 'bare';

/** One answered question, kept so a reader can point at a row rather than at a count. */
export interface AuxiliaryRow {
  readonly index: number;
  readonly kg: string;
  readonly strict: boolean;
  readonly loose: boolean;
  readonly shed: readonly Shed[];
  /** The wider side's extra columns this reading could not explain, and where each is bound. */
  readonly extra: readonly { readonly column: string; readonly bound: ExtraBinding }[];
}

/** The counters a report is read from. */
export interface AuxiliaryReading {
  readonly answers: string;
  readonly population: number;
  /** Questions whose answer was blank or refused: no statement to compare. */
  readonly unanswered: number;
  /**
   * Questions the comparison could not be made on: the gold did not run.
   *
   * An answer that does not run is a different fact and is counted separately (`answerFailed`): the
   * board scores it wrong, because the question was answerable and the answer was not an answer. The
   * two are separated here for the same reason `ea.ts` separates them — otherwise a broken answer
   * would shrink the denominator and look like a smaller population instead of a wrong one.
   */
  readonly unreadable: number;
  /** Answers whose own statement did not run. In the population, and wrong. */
  readonly answerFailed: number;
  readonly strict: number;
  readonly loose: number;
  readonly recovered: readonly number[];
  readonly lost: readonly number[];
  /** Pairs that shed a column and were still unequal: the shed was not the whole difference. */
  readonly shedButDifferent: number;
  /** Answers the board counts as wrong only for width: the population the rule was written for. */
  readonly widthOnly: number;
  /** Recovered pairs, by which side was wider. */
  readonly bySide: { readonly model: number; readonly gold: number };
  /** Shed columns, by the clause that bound them. One column can be bound by two clauses. */
  readonly byClause: { readonly order: number; readonly group: number; readonly filter: number; readonly other: number };
  /** The extra columns of the answers this reading did not recover, by where they are bound. */
  readonly boundary: { readonly pattern: number; readonly bare: number };
  /** Gold or answer statements that did not run, with the reason kept. */
  readonly failures: readonly { readonly index: number; readonly side: 'gold' | 'answer'; readonly why: string }[];
  /** Every question where something was shed, so a reader can check the rule against the rows. */
  readonly rows: readonly AuxiliaryRow[];
}

/** What `readAuxiliary` needs: where the graphs, the corpus and the answers are. */
export interface AuxiliarySettings {
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly statementMs?: number;
  readonly log?: (line: string) => void;
}

/** A prediction file's row, as the arm writer and the published file both spell it. */
interface Prediction {
  readonly index: number;
  readonly predicted_sparql?: string | undefined;
  readonly refused?: boolean | undefined;
}

/**
 * The predictions, refused and blank rows dropped, keyed by index so the corpus decides the
 * population. A row whose statement is missing is *not* a statement that returned nothing: the two
 * are different facts and only one of them is an answer.
 */
export function predictionsOf(raw: unknown): Map<number, string> {
  if (!Array.isArray(raw)) throw new Error('answers: expected a JSON array of predictions');
  const byIndex = new Map<number, string>();
  for (const entry of raw as Prediction[]) {
    if (typeof entry !== 'object' || entry === null) throw new Error('answers: every row must be an object');
    if (typeof entry.index !== 'number' || !Number.isInteger(entry.index) || entry.index <= 0) {
      throw new Error(`answers: index must be a positive whole number, not ${String(entry.index)}`);
    }
    if (entry.refused === true) continue;
    const statement = entry.predicted_sparql;
    if (typeof statement !== 'string' || statement.trim() === '') continue;
    byIndex.set(entry.index, statement);
  }
  return byIndex;
}

/** The statements grouped by graph, so one graph is open while everything about it is compared. */
export function pairsByKg(pairs: readonly SparqlPair[], predicted: Map<number, string>): Map<string, SparqlPair[]> {
  const grouped = new Map<string, SparqlPair[]>();
  for (const pair of pairs) {
    if (!predicted.has(pair.index)) continue;
    const list = grouped.get(pair.kg) ?? [];
    list.push(pair);
    grouped.set(pair.kg, list);
  }
  return grouped;
}

type Counters = Pick<
  AuxiliaryReading,
  'strict' | 'loose' | 'recovered' | 'lost' | 'shedButDifferent' | 'bySide' | 'byClause'
>;

/** The counters, from the rows. Pure, so the arithmetic can be tested without a graph. */
export function tallyOfRows(rows: readonly AuxiliaryRow[]): Counters {
  const recovered: number[] = [];
  const lost: number[] = [];
  const bySide = { model: 0, gold: 0 };
  const byClause = { order: 0, group: 0, filter: 0, other: 0 };
  let strict = 0;
  let loose = 0;
  let shedButDifferent = 0;
  for (const row of rows) {
    if (row.strict) strict += 1;
    if (row.loose) loose += 1;
    if (row.shed.length > 0) {
      for (const each of row.shed) {
        // A column bound by no clause is still a column this reading removed, so it is counted under
        // `other` rather than dropped from the census: a shed the report cannot attribute is exactly
        // the case a reader needs to see.
        for (const clause of each.clauses.length === 0 ? (['other'] as const) : each.clauses) byClause[clause] += 1;
      }
      if (row.strict) {
        // Nothing to do here: a pair that was already equal and stayed equal did not move.
      } else if (!row.loose) {
        shedButDifferent += 1;
      } else {
        recovered.push(row.index);
        // The wider side is the side that shed: the rule only sheds from it.
        if (row.shed.every((each) => each.side === 'model')) bySide.model += 1;
        else bySide.gold += 1;
      }
    }
    if (row.strict && !row.loose) lost.push(row.index);
  }
  return {
    strict,
    loose,
    recovered: recovered.sort((left, right) => left - right),
    lost: lost.sort((left, right) => left - right),
    shedButDifferent,
    bySide,
    byClause,
  };
}

/** The census of what this reading could not explain, from the rows. */
export function boundaryOfRows(rows: readonly AuxiliaryRow[]): AuxiliaryReading['boundary'] {
  const boundary = { pattern: 0, bare: 0 };
  for (const row of rows) for (const each of row.extra) boundary[each.bound] += 1;
  return boundary;
}

/**
 * Read every prediction the file carries against its gold, twice.
 *
 * One graph is open at a time, as `run.ts` does it, because the twenty graphs together are far
 * larger than the questions about them. A graph that will not open is not a verdict about a column:
 * its questions go to `unreadable` and are named in the log.
 */
export async function readAuxiliary(settings: AuxiliarySettings): Promise<AuxiliaryReading> {
  const log = settings.log ?? ((line: string) => { console.log(line); });
  const pairs = loadPairs(settings.corpus);
  const predicted = predictionsOf(JSON.parse(readFileSync(settings.answers, 'utf8')) as unknown);
  const grouped = pairsByKg(pairs, predicted);
  const files = kgFilesIn(settings.kgDir);
  const rows: AuxiliaryRow[] = [];
  const failures: { index: number; side: 'gold' | 'answer'; why: string }[] = [];
  let unreadable = 0;
  let answerFailed = 0;
  let answered = 0;
  let widthOnly = 0;
  for (const [kg, group] of grouped) {
    const file = files.get(kg);
    if (file === undefined) {
      log(`auxiliary: no graph on disk for ${kg}: ${String(group.length)} question(s) unreadable`);
      unreadable += group.length;
      continue;
    }
    let engine: Awaited<ReturnType<typeof openKg>>;
    try {
      engine = await openKg(file, settings.statementMs === undefined ? {} : { statementMs: settings.statementMs });
    } catch (error) {
      log(`auxiliary: ${kg} will not open: ${reasonOf(error)}`);
      unreadable += group.length;
      continue;
    }
    try {
      for (const pair of group) {
        const statement = predicted.get(pair.index) as string;
        const goldQuery = normaliseGold(pair.gold);
        const gold: Statement = await runStatement(engine, goldQuery);
        const model: Statement = await runStatement(engine, statement);
        if (!gold.ok) {
          // A gold that will not run is a fault of the harness or the archive, not of the answer, and
          // it leaves the pair outside the comparison rather than counting it wrong.
          unreadable += 1;
          failures.push({ index: pair.index, side: 'gold', why: gold.why });
          log(`auxiliary: ${String(pair.index)} unreadable (gold): ${gold.why}`);
          continue;
        }
        if (!model.ok) {
          // The answer did not run. The board counts that wrong, so this reading counts it wrong too
          // and keeps it in the population: dropping it would make the two numbers about different
          // sets of questions while looking like the same set.
          answerFailed += 1;
          answered += 1;
          failures.push({ index: pair.index, side: 'answer', why: model.why });
          log(`auxiliary: ${String(pair.index)} answer did not run: ${model.why}`);
          rows.push({ index: pair.index, kg, strict: false, loose: false, shed: [], extra: [] });
          continue;
        }
        const verdict = compareIgnoringAuxiliary(
          { columns: gold.columns, rows: gold.rows },
          goldQuery,
          { columns: model.columns, rows: model.rows },
          statement,
          // The board's comparison, not the kit's default: `strict` has to be the number the board
          // publishes, or this reading would be measuring a second scorer rather than a second view.
          sameResult,
        );
        answered += 1;
        if (gold.columns.length !== model.columns.length) widthOnly += 1;
        rows.push({
          index: pair.index,
          kg,
          strict: verdict.strict,
          loose: verdict.loose,
          shed: verdict.shed,
          extra: unexplainable(verdict, gold.columns, goldQuery, model.columns, statement),
        });
      }
    } finally {
      // The engine is a worker: a reading that leaves twenty of them running is a reading that does
      // not exit, and a dispatch that hangs is indistinguishable from one that is still working.
      await engine.close();
    }
  }
  return {
    answers: settings.answers,
    population: rows.length,
    unanswered: Math.max(0, pairs.length - answered - unreadable),
    unreadable,
    answerFailed,
    widthOnly,
    ...tallyOfRows(rows),
    boundary: boundaryOfRows(rows),
    failures,
    rows: [...rows].sort((left, right) => left.index - right.index),
  };
}

/** Where the extra columns of one pair are bound, when this reading did not shed them. */
function unexplainable(
  verdict: AuxiliaryVerdict,
  goldColumns: readonly string[],
  goldQuery: string,
  modelColumns: readonly string[],
  modelQuery: string,
): AuxiliaryRow['extra'] {
  if (verdict.loose) return [];
  const goldWider = goldColumns.length > modelColumns.length;
  if (goldColumns.length === modelColumns.length) return [];
  const widerColumns = goldWider ? goldColumns : modelColumns;
  const widerQuery = goldWider ? goldQuery : modelQuery;
  const narrower = new Set((goldWider ? modelColumns : goldColumns).map((column) => column.toLowerCase()));
  const modifiers = modifierVariables(widerQuery);
  const elsewhere = variablesOutsideSelect(widerQuery);
  const extra: AuxiliaryRow['extra'][number][] = [];
  for (const column of widerColumns) {
    if (narrower.has(column.toLowerCase())) continue;
    if (modifiers.has(column.toLowerCase())) continue;
    extra.push({ column, bound: elsewhere.has(column.toLowerCase()) ? 'pattern' : 'bare' });
  }
  return extra;
}

/** The lines a person reads instead of the JSON. */
export function describeAuxiliary(reading: AuxiliaryReading): string[] {
  const lines = [
    `auxiliary: ${String(reading.population)} answered pairs (${String(reading.unanswered)} blank, `
      + `${String(reading.unreadable)} unreadable, ${String(reading.answerFailed)} answer did not run)`,
    `  board: ${String(reading.strict)} equal; this reading: ${String(reading.loose)} equal`,
    `  recovered ${String(reading.recovered.length)}, lost ${String(reading.lost.length)}; `
      + `shed but still different ${String(reading.shedButDifferent)}`,
    `  of ${String(reading.widthOnly)} answers whose only difference is width, recovered is `
      + `${String(reading.recovered.length)} (wider side: model ${String(reading.bySide.model)}, gold ${String(reading.bySide.gold)})`,
    `  shed column bound by: order ${String(reading.byClause.order)}, group ${String(reading.byClause.group)}, `
      + `filter ${String(reading.byClause.filter)}, other ${String(reading.byClause.other)}`,
    `  not shed, and why: bound in the pattern ${String(reading.boundary.pattern)}, bound nowhere ${String(reading.boundary.bare)}`,
  ];
  if (reading.recovered.length > 0) lines.push(`  recovered: ${reading.recovered.join(', ')}`);
  if (reading.lost.length > 0) lines.push(`  lost: ${reading.lost.join(', ')}`);
  return lines;
}

/** What `main` was asked to do, or the sentence saying which flag is wrong. */
export interface AuxiliaryArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly out: string;
  readonly statementMs?: number;
}

/** The flags, parsed strictly: a typo must not silently read the default corpus. */
export function parseAuxiliaryArgs(argv: readonly string[]): AuxiliaryArgs | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) return `unexpected argument ${flag}`;
    const name = flag.slice(2);
    if (!['kg-dir', 'corpus', 'answers', 'out', 'statement-budget'].includes(name)) return `unknown flag ${flag}`;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return `${flag} needs a value`;
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) return '--kg-dir is required: the board is read over a directory of graphs';
  const answers = values.get('answers');
  if (answers === undefined) return '--answers is required: this reading compares an answer file';
  const out = values.get('out');
  if (out === undefined) return '--out is required: a reading with no file is a number nobody can check';
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (seconds === undefined || !Number.isFinite(seconds) || seconds < 0)) {
    return `--statement-budget must be a number of seconds, not ${budget}`;
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    answers,
    out: resolve(out),
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
  };
}

/** Read, write, print. */
export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseAuxiliaryArgs(argv);
  if (typeof parsed === 'string') {
    console.error(parsed);
    return 2;
  }
  const reading = await readAuxiliary(parsed);
  mkdirSync(dirname(parsed.out), { recursive: true });
  writeFileSync(parsed.out, `${JSON.stringify(reading, null, 1)}\n`);
  for (const line of describeAuxiliary(reading)) console.log(line);
  console.log(`wrote ${parsed.out}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
