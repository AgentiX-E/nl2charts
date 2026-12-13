/**
 * What a token budget costs the card, measured on the corpus that ships with this repository.
 *
 * The plan's structural-budget item arrived as an external experiment's number (+6.43pp at a
 * 400-token tier, on a corpus this repository does not have). That number is a *direction*, not a
 * reading here: it was taken by a different implementation over different schemas, so quoting it as
 * an expected gain would be one more cell in a table nobody can reproduce.
 *
 * This instrument prices the two policies on the schemas this repository actually sends, with zero
 * model calls, and it measures the only thing a budget can be judged on before a prompt is sent:
 * **how much of the schema survives**. Two facts make the comparison honest:
 *
 * 1. **The unit is the card's own line.** `cardFieldsOf` renders each column with the same function
 *    `renderMacSqlCard` uses, so the tokens counted are the tokens sent. Pricing names and sending
 *    descriptions is how a budget becomes a number about a prompt nobody sends.
 * 2. **Both arms pay the same headers.** A table's `# Table: x` line is charged to the first column
 *    that survives, under both policies. Charging it per column would make wide tables look
 *    expensive and narrow ones free, and the two arms would then differ in their cost model as well
 *    as in their order.
 *
 * Three pinning modes, because "which columns the answer cannot be written without" has one honest
 * answer and two things that can stand in for it:
 *
 * - `oracle` — the columns the gold statement names. An upper bound, and named as one: a product has
 *   no gold statement.
 * - `question` — the columns whose folded name appears in the question. What a product can know
 *   before it answers.
 * - `none` — no pinning at all, which isolates the policy from the pinning.
 *
 * The reading is a *pre-price* under the fourteenth acceptance clause: it says what a budget does to
 * a card, not what it does to accuracy. Promotion to a shipped default needs a paired run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSchema, loadDescriptions, loadQuestions, loadTables } from './data.js';
import type { BirdQuestion } from './data.js';
import { referencedFields } from './statement.js';
import { fold } from '../../packages/ai/src/context-budget.js';
import { cardFieldsOf, comparePolicies, estimateTokens, trimToBudget } from '../../packages/ai/src/context-budget.js';
import type { CardField } from '../../packages/ai/src/context-budget.js';
import { runIfEntry } from '../graph/entry.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

/** The tiers this reads at. 400 is the external plan's tier; the others bracket it by 2x either way. */
export const TIERS = [200, 400, 800] as const;

/** The pinning modes, named after the thing that decides what is pinned. */
export const PINNING = ['oracle', 'question', 'none'] as const;
export type Pinning = (typeof PINNING)[number];

export interface TierReading {
  readonly tier: number;
  readonly pinning: Pinning;
  /** Mean fraction of the schema a budgeted card still shows, by policy. */
  readonly positional: number;
  readonly weighted: number;
  /**
   * A third arm whose weights come from the gold statement, and which exists to say why this
   * repository's own `+3.7pp` is smaller than the external plan's `+17pp`.
   *
   * The external reading weighted fields by *relevance to the question*, which is a retrieval
   * score; the weights here distinguish a key from a value column and nothing else. This arm put a
   * gold-referenced column above the rest, so it prices what an ideal retrieval weight would buy.
   * It is an upper bound — a product has no gold statement — and it is here rather than in a
   * paragraph because the difference between the two numbers is the size of the weighting lever,
   * not of the policy.
   */
  readonly oracleWeighted: number;
  /**
   * The share of the *gold-referenced* columns that survive, by arm.
   *
   * This is the metric a budget should be judged on, and the first reading of this instrument got
   * that wrong: counting fields rewards keeping many small ones, so a relevance-weighted order
   * scores *worse* on it than a flat one while keeping the columns the answer actually needs. The
   * two numbers together are the finding — weighting does not keep more fields, it keeps the right
   * ones — and a report that quotes only the first would conclude the opposite of the truth.
   */
  readonly positionalGold: number;
  readonly weightedGold: number;
  readonly oracleGold: number;
  /** The difference, in points. Positive means the weighted policy keeps more. */
  readonly deltaPp: number;
  /** Questions where the two policies kept a different number of fields. */
  readonly questions: number;
  /** Mean tokens actually spent, which is not the tier when the required fields already exceed it. */
  readonly tokensPositional: number;
  readonly tokensWeighted: number;
}

export interface CardBudgetReading {
  readonly corpus: string;
  readonly split: string;
  readonly databases: number;
  readonly columns: number;
  readonly questions: number;
  readonly tiers: readonly TierReading[];
  /** Fields per database, as the card is sent: the denominator of every retention above. */
  readonly fieldsPerDatabase: readonly { readonly db: string; readonly columns: number; readonly tokens: number }[];
  readonly pinnedByMode: { readonly oracle: number; readonly question: number; readonly none: number };
  readonly notAnEffect: string;
}

export interface Options {
  readonly tables: string;
  readonly questions: string;
  readonly descriptions: string;
  readonly out: string;
}

export function parseArgs(argv: readonly string[]): Options {
  const read = (name: string, fallback: string): string => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 && argv[at + 1] !== undefined ? (argv[at + 1] as string) : fallback;
  };
  return {
    tables: read('tables', join(ROOT, 'eval/.cache/bird/minidev/MINIDEV/dev_tables.json')),
    questions: read('questions', join(ROOT, 'eval/.cache/bird/minidev/MINIDEV/mini_dev_sqlite.json')),
    descriptions: read('descriptions', join(ROOT, 'eval/.cache/bird/minidev/MINIDEV/dev_databases')),
    out: read('out', join(ROOT, 'eval/baseline/bird-card-budget.json')),
  };
}

/** The tokens a tokenizer written for a question-splitting regex would charge, for the un-pinned run. */
function mentionsOf(question: string): readonly string[] {
  return question.split(/[^A-Za-z0-9_]+/u).filter((token) => token.length > 0);
}

/**
 * Which fields a question pins, under one mode.
 *
 * The oracle mode reads the *original* column names, because the gold statement is written against
 * them; the question mode folds both sides, because a question says "singer id" and the column says
 * `Singer_ID`. Comparing a folded question against an unfolded column would pin nothing at all and
 * would look like a finding about pinning rather than a defect in the match.
 */
export function pinnedUnder(
  mode: Pinning,
  fields: readonly CardField[],
  question: BirdQuestion,
): readonly CardField[] {
  if (mode === 'none') return fields;
  if (mode === 'oracle') {
    const gold = goldColumnsOf(question);
    return fields.map((entry) => (isGold(entry, gold) ? { ...entry, required: true } : entry));
  }
  const said = new Set(mentionsOf(question.question).map((token) => fold(token)));
  return fields.map((entry) => (said.has(fold(entry.column)) ? { ...entry, required: true } : entry));
}

/**
 * The columns a gold statement names, folded, as keys and as bare names.
 *
 * Bare names are matched too because a one-table statement writes `SELECT Name FROM singer` and the
 * reference set would otherwise be empty on exactly the questions with the least context.
 */
export function goldColumnsOf(question: BirdQuestion): { qualified: Set<string>; bare: Set<string> } {
  const named = referencedFields(question.SQL);
  return {
    qualified: new Set(named.qualified.map((ref) => `${fold(ref.table)}\u0000${fold(ref.column)}`)),
    bare: new Set(named.bare.map((name) => fold(name))),
  };
}

/** Whether a field is named by the gold statement. */
function isGold(field: CardField, gold: { qualified: Set<string>; bare: Set<string> }): boolean {
  const column = fold(field.column);
  return gold.qualified.has(`${fold(field.table)}\u0000${column}`) || gold.bare.has(column);
}

export function readCardBudget(options: Options = parseArgs(process.argv.slice(2))): CardBudgetReading {
  const tables = loadTables(options.tables);
  const questions = loadQuestions(options.questions);
  const fieldsPerDatabase: { db: string; columns: number; tokens: number }[] = [];
  const byDatabase = new Map<string, readonly CardField[]>();
  let columns = 0;
  for (const [db, table] of tables) {
    const notes = loadDescriptions(join(options.descriptions, db, 'database_description'), table.tableNames);
    const schema = buildSchema(table, notes, { withNotes: true });
    const fields = cardFieldsOf(schema);
    byDatabase.set(db, fields);
    columns += fields.length;
    fieldsPerDatabase.push({
      db,
      columns: fields.length,
      tokens: fields.reduce((sum, entry) => sum + estimateTokens(entry.text), 0),
    });
  }

  const tiers: TierReading[] = [];
  const pinned = { oracle: 0, question: 0, none: 0 };
  for (const pinning of PINNING) {
    for (const tier of TIERS) {
      let positional = 0;
      let weighted = 0;
      let oracleWeighted = 0;
      let positionalGold = 0;
      let weightedGold = 0;
      let oracleGold = 0;
      let differing = 0;
      let tokensPositional = 0;
      let tokensWeighted = 0;
      let seen = 0;
      let goldSeen = 0;
      for (const question of questions) {
        const fields = byDatabase.get(question.db_id);
        if (fields === undefined) continue;
        const pinnedFields = pinnedUnder(pinning, fields, question);
        if (pinning !== 'none' && tier === TIERS[0]) {
          pinned[pinning] += pinnedFields.filter((entry) => entry.required === true).length;
        }
        const arms = comparePolicies(pinnedFields, tier);
        positional += arms.positional.retention;
        weighted += arms.weighted.retention;
        const gold = goldColumnsOf(question);
        // The same fields, the same budget, one different weight: a column the gold statement names
        // outranks everything. This is the arm that says what a retrieval weight could be worth.
        const oracleFields = pinnedFields.map((entry) => ({ ...entry, weight: isGold(entry, gold) ? 9 : 1 }));
        const oracleArms = trimToBudget(oracleFields, { budget: tier });
        oracleWeighted += oracleArms.retention;
        const goldFields = pinnedFields.filter((entry) => isGold(entry, gold));
        if (goldFields.length > 0) {
          const share = (kept: readonly CardField[]): number => {
            const have = new Set(kept.map((entry) => entry.index));
            return goldFields.filter((entry) => have.has(entry.index)).length / goldFields.length;
          };
          positionalGold += share(arms.positional.kept);
          weightedGold += share(arms.weighted.kept);
          oracleGold += share(oracleArms.kept);
          goldSeen += 1;
        }
        tokensPositional += arms.positional.tokens;
        tokensWeighted += arms.weighted.tokens;
        if (arms.positional.kept.length !== arms.weighted.kept.length) differing += 1;
        seen += 1;
      }
      tiers.push({
        tier,
        pinning,
        positional: seen === 0 ? 0 : positional / seen,
        weighted: seen === 0 ? 0 : weighted / seen,
        oracleWeighted: seen === 0 ? 0 : oracleWeighted / seen,
        positionalGold: goldSeen === 0 ? 0 : positionalGold / goldSeen,
        weightedGold: goldSeen === 0 ? 0 : weightedGold / goldSeen,
        oracleGold: goldSeen === 0 ? 0 : oracleGold / goldSeen,
        deltaPp: seen === 0 ? 0 : ((weighted - positional) / seen) * 100,
        questions: differing,
        tokensPositional: seen === 0 ? 0 : tokensPositional / seen,
        tokensWeighted: seen === 0 ? 0 : tokensWeighted / seen,
      });
    }
  }

  return {
    corpus: 'BIRD Mini-Dev',
    split: 'minidev',
    databases: tables.size,
    columns,
    questions: questions.length,
    tiers,
    fieldsPerDatabase: fieldsPerDatabase.sort((a, b) => b.columns - a.columns),
    pinnedByMode: pinned,
    notAnEffect:
      'A retention is how much of the schema a budgeted card still shows. It is not an accuracy: '
      + 'this reading makes no model calls and a promotion to a shipped default needs a paired run.',
  };
}

/** Six lines: the tiers, the two policies, and the sentence that says what this is not. */
export function describeReading(reading: CardBudgetReading): readonly string[] {
  const lines: string[] = [];
  lines.push(
    `${reading.corpus} ${reading.split}: ${reading.databases} databases, ${reading.columns} columns, `
    + `${reading.questions} questions`,
  );
  for (const pinning of PINNING) {
    const rows = reading.tiers.filter((entry) => entry.pinning === pinning);
    lines.push(`pinned=${pinning}`);
    for (const row of rows) {
      lines.push(
        `  ${String(row.tier).padStart(4)} tokens   positional ${(row.positional * 100).toFixed(2)}%`
        + `   weighted ${(row.weighted * 100).toFixed(2)}%`
        + `   gold-weighted ${(row.oracleWeighted * 100).toFixed(2)}%`
        + `  |  gold columns kept: ${(row.positionalGold * 100).toFixed(1)}`
        + `/${(row.weightedGold * 100).toFixed(1)}/${(row.oracleGold * 100).toFixed(1)}%`
        + `   ${row.deltaPp >= 0 ? '+' : ''}${row.deltaPp.toFixed(2)}pp`
        + `   (${row.questions} questions differ)`,
      );
    }
  }
  lines.push(`pinned fields: oracle ${reading.pinnedByMode.oracle}, question ${reading.pinnedByMode.question}`);
  lines.push(reading.notAnEffect);
  return lines;
}

export async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  const reading = readCardBudget(options);
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(reading, null, 2)}\n`);
  for (const line of describeReading(reading)) console.log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
