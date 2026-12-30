/**
 * A prompt that is the whole prompt, not one more lever on ours.
 *
 * Every instruction this project has added to its own prompt has been a *rule*: one sentence
 * appended to a list of four, measured against an arm that is the same prompt without it. That
 * design can price a rule but cannot price a prompt: the fifteen arms in `eval/bird/run.ts`
 * share `buildSqlPrompt`'s skeleton — rules, card, blocks, `Question:` — and a competitor's
 * lead can sit in the skeleton itself.
 *
 * MAC-SQL is the case that made this worth building. On the same endpoint and the same 1,532
 * dev questions it scored 4.90pp above this project's prompt (p = 3.4 × 10⁻⁶), while its card
 * rule applied here *lost* 3.43pp (p = 0.0241), its decomposition is already a source here, and
 * its refiner fires on 6.7% of dev. The parts of it that had been priced were the parts that
 * did not pay. What had never been run beside ours is the thing it actually sends: a short
 * constraint list, two worked examples, and an output shape where the model answers each
 * sub-question with its own statement and the last one is the answer.
 *
 * ## What this reproduces, and what it does not
 *
 * The information is theirs, the wording is ours. MAC-SQL carries no licence file, so its text
 * is not copied: the five constraints are stated in this project's voice, the two worked
 * examples are the corpus's own questions and statements (BIRD and Spider are public datasets),
 * and the section markers are kept because the examples and the input block have to be in one
 * format for the examples to teach anything. Three differences are deliberate and are each a
 * thing this project would not ship:
 *
 * - **The card carries the column type.** MAC-SQL's list format is `(name, description. Value
 *   examples: …)` and drops the declared type; ours is `(name, TYPE. description. …)`. A prompt
 *   that hides the type would be measured on an information deficit this project does not have,
 *   and the arm that lost to it would be reporting a self-inflicted wound.
 * - **The value examples are not compiled.** Their selector profiles every column and puts up to
 *   six stored values on each line. That block is a separate lever here (`samples-wide`, +2.02pp
 *   for +74.9% of the prompt), so an arm that carried it inside the template would be two
 *   changes in one reading. The renderer prints the examples only for the columns a caller
 *   already attached them to.
 * - **No selector.** Their pipeline prunes the card with a model call before this prompt runs;
 *   that rule is `card.ts` here and it lost 3.43pp, so the template is measured on the full card.
 *
 * The output shape is reproduced exactly, because it is the part the reader depends on: each
 * sub-question is written as a plain `Sub question <n>:` line, each statement in its own fence,
 * and the answer is the last fence. `parseDecomposed` reads that shape; `extractSql` would read
 * the first fence and return sub-question one, which is executable, plausible and answers a
 * different question — which is why `readStatement` exists and why the template is a property of
 * the prompt rather than of the arm.
 */

import { cardFieldsOf, columnLine, defaultHeaderOf, trimToBudget } from './context-budget.js';
import { SQL_LIKE_RULES } from './sql-like.js';
import type { SchemaColumn, SchemaTable } from './linking.js';

/** The templates a caller can ask for instead of the assembled prompt. */
export type PromptTemplate = 'macsql-bird' | 'macsql-bird-qp' | 'macsql-bird-os' | 'macsql-mschema' | 'macsql-askdata';

/** A question and the statement that answers it, written for one database. */
export interface SyntheticExample {
  readonly question: string;
  readonly sql: string;
}

/**
 * What a template is, in the three places templates differ.
 *
 * Two of them are one sentence each — the instruction that names the procedure, and the line
 * that asks for the reply — and the third is where the worked examples come from. Keeping the
 * three in a table rather than in three renderers is what makes a new template one row: a
 * renderer per template is a second place for the card, the evidence block and the separator
 * lines to drift, and the first `macsql-prompt` dispatch paid for exactly that drift once
 * already (`schemaLines` reached the builder and the template rendered every column).
 */
interface TemplateShape {
  /** The opening instruction, before the constraint list. */
  readonly opening: readonly string[];
  /** The line the reply is written in answer to. */
  readonly closing: string;
  /**
   * `corpus` carries this repository's two worked examples; `database` also needs the caller's;
   * `retrieved` replaces the two carried examples with the caller's retrieved demonstrations.
   */
  readonly examples: 'corpus' | 'database' | 'retrieved';
}

const OPENING = 'Given a 【Database schema】 description, a 【Evidence】 note and a 【Question】, write SQLite SQL that answers the question, and understand the database and the evidence before you write it.';

/**
 * The three procedures, and the one line that changes between them.
 *
 * `macsql-bird` ships a decomposition: MAC-SQL's own output shape, and the reason the reader
 * takes the last statement rather than the first. `macsql-bird-qp` swaps that sentence for
 * CHASE-SQL's query plan — tables, then operations, then output columns — which is a different
 * *order of work* over the same skeleton, so the pair prices a procedure rather than a prompt.
 * `macsql-bird-os` keeps the decomposition and adds examples written for the database.
 *
 * The plan arm is not the same object as the `plan` lever on the assembled prompt (−7.2pp
 * there). That one carried a plan written in an earlier call, which is an anchor the generator
 * then obeys; this one asks for the plan inside the same reply, where it is working notes and
 * costs no call — which is what CHASE-SQL's Algorithm 1 does.
 */
export const TEMPLATE_SHAPES: Readonly<Record<PromptTemplate, TemplateShape>> = {
  'macsql-bird': {
    opening: [
      OPENING,
      'Work by decomposition: split the question into the sub-questions it is built from and write the statement that answers each, then write the statement that answers the question itself. The last statement is the answer.',
    ],
    closing: 'Decompose the question into sub questions, considering 【Constraints】, and generate the SQL after thinking step by step:',
    examples: 'corpus',
  },
  'macsql-bird-qp': {
    opening: [
      OPENING,
      'Work by query planning, in three steps, before you write the statement: first name the tables the question needs, then name the operations it asks for (filter, join, aggregate, order), then name the columns the answer returns. One line per step, each name taken from the schema. Then write the statement the plan describes; the statement is the answer.',
    ],
    closing: 'Plan in three steps — the tables, then the operations, then the output columns — and then write the SQL:',
    examples: 'corpus',
  },
  'macsql-bird-os': {
    opening: [
      OPENING,
      'Work by decomposition: split the question into the sub-questions it is built from and write the statement that answers each, then write the statement that answers the question itself. The last statement is the answer.',
    ],
    closing: 'The examples above were written for this database. Decompose the question into sub questions, considering 【Constraints】, and generate the SQL after thinking step by step:',
    examples: 'database',
  },
  'macsql-mschema': {
    opening: [
      OPENING,
      'Work by decomposition: split the question into the sub-questions it is built from and write the statement that answers each, then write the statement that answers the question itself. The last statement is the answer.',
    ],
    closing: 'Decompose the question into sub questions, considering 【Constraints】, and generate the SQL after thinking step by step:',
    examples: 'corpus',
  },
  'macsql-askdata': {
    opening: [
      OPENING,
      'Work by decomposition: split the question into the sub-questions it is built from and write the statement that answers each, then write the statement that answers the question itself. The last statement is the answer.',
    ],
    closing: 'Decompose the question into sub questions, considering 【Constraints】, and generate the SQL after thinking step by step:',
    examples: 'retrieved',
  },
};

export const PROMPT_TEMPLATES: readonly PromptTemplate[] = ['macsql-bird', 'macsql-bird-qp', 'macsql-bird-os', 'macsql-mschema', 'macsql-askdata'];

/**
 * The constraints MAC-SQL's BIRD template states, in this project's voice.
 *
 * Five rules, and each one is a projection of a failure this repository has measured: the extra
 * projection column (`column-count`, the largest bucket in the model comparison), the table the
 * statement joins and never reads, the `MAX` that forces a second pass over the join, the
 * comparison against `NULL` that returns no rows, and the `ORDER BY` without `GROUP BY` that
 * returns one row per duplicate. Their wording is not copied; their list is.
 */
export const MACSQL_CONSTRAINTS: readonly string[] = [
  'In `SELECT <column>`, select only the columns the question asks for — no column and no value it does not mention.',
  'In `FROM <table>` or `JOIN <table>`, include only the tables the question needs.',
  'When the answer is a maximum or a minimum, join the table first and then apply `SELECT MAX(<column>)` or `SELECT MIN(<column>)`.',
  'When a column holds `None`, prefer `JOIN <table>` or `WHERE <column> IS NOT NULL` over a comparison with `NULL`.',
  'When the answer orders by a column (`ORDER BY <column> ASC|DESC`), add `GROUP BY <column>` before it so each value appears once.',
];

/**
 * The first worked example: one question, its evidence, and the two statements it decomposes to.
 *
 * This is BIRD's own question and the schema it is written for, so it teaches a value spelling
 * (`Charter School (Y/N)` = 1) and a ratio defined in the evidence rather than in the schema —
 * the two things a rule cannot state as compactly as an example.
 */
const EXAMPLE_ONE = [
  '【Database schema】',
  '# Table: frpm',
  '[',
  "  (CDSCode, CDSCode. Value examples: ['01100170109835', '01100170112607'].),",
  '  (Charter School (Y/N), Charter School (Y/N). Value examples: [1, 0, None]. And 0: N;. 1: Y),',
  '  (Enrollment (Ages 5-17), Enrollment (Ages 5-17). Value examples: [5271.0, 4734.0].),',
  '  (Free Meal Count (Ages 5-17), Free Meal Count (Ages 5-17). Value examples: [3864.0, 2637.0]. And eligible free rate = Free Meal Count / Enrollment)',
  ']',
  '# Table: satscores',
  '[',
  "  (cds, California Department Schools. Value examples: ['10101080000000', '10101080109991'].),",
  "  (sname, school name. Value examples: ['None', 'Middle College High', 'John F. Kennedy High', 'Independence High', 'Foothill High'].),",
  '  (NumTstTakr, Number of Test Takers in this school. Value examples: [24305, 4942, 1, 0, 280]. And number of test takers in each school),',
  '  (AvgScrMath, average scores in Math. Value examples: [699, 698, 289, None, 492]. And average scores in Math),',
  '  (NumGE1500, Number of Test Takers Whose Total SAT Scores Are Greater or Equal to 1500. Value examples: [5837, 2125, 0, None, 191]. And Excellence Rate = NumGE1500 / NumTstTakr)',
  ']',
  '【Foreign keys】',
  'frpm.`CDSCode` = satscores.`cds`',
  '【Question】',
  'List school names of charter schools with an SAT excellence rate over the average.',
  '【Evidence】',
  'Charter schools refers to `Charter School (Y/N)` = 1 in the table frpm; Excellence rate = NumGE1500 / NumTstTakr',
  '',
  'Sub question 1: What is the average SAT excellence rate of charter schools?',
  'SQL',
  '```sql',
  'SELECT AVG(CAST(T2.`NumGE1500` AS REAL) / T2.`NumTstTakr`)',
  '    FROM frpm AS T1',
  '    INNER JOIN satscores AS T2',
  '    ON T1.`CDSCode` = T2.`cds`',
  '    WHERE T1.`Charter School (Y/N)` = 1',
  '```',
  '',
  'Sub question 2: Which charter schools have an SAT excellence rate above that average, and what are their names?',
  'SQL',
  '```sql',
  'SELECT T2.`sname`',
  '  FROM frpm AS T1',
  '  INNER JOIN satscores AS T2',
  '  ON T1.`CDSCode` = T2.`cds`',
  '  WHERE T2.`sname` IS NOT NULL',
  '  AND T1.`Charter School (Y/N)` = 1',
  '  AND CAST(T2.`NumGE1500` AS REAL) / T2.`NumTstTakr` > (',
  '    SELECT AVG(CAST(T4.`NumGE1500` AS REAL) / T4.`NumTstTakr`)',
  '    FROM frpm AS T3',
  '    INNER JOIN satscores AS T4',
  '    ON T3.`CDSCode` = T4.`cds`',
  '    WHERE T3.`Charter School (Y/N)` = 1',
  '  )',
  '```',
  '',
  'Question Solved.',
].join('\n');

/**
 * The second worked example, and the one that teaches the join-then-order rule.
 *
 * It is the question the constraints' `ORDER BY` clause exists for: three tables, two hops, and
 * an answer decided by which order the two keys are applied in. The `LIMIT 1` in the last
 * sub-question is the shape the caller's own arm has to beat, not an accident of the example.
 */
const EXAMPLE_TWO = [
  '【Database schema】',
  '# Table: account',
  '[',
  '  (account_id, the id of the account. Value examples: [11382, 11362, 2, 1, 2367].),',
  '  (district_id, location of branch. Value examples: [77, 76, 2, 1, 39].),',
  "  (frequency, frequency of the account. Value examples: ['POPLATEK MESICNE', 'POPLATEK TYDNE', 'POPLATEK PO OBRATU'].),",
  "  (date, the creation date of the account. Value examples: ['1997-12-29', '1997-12-28'].)",
  ']',
  '# Table: client',
  '[',
  '  (client_id, the unique number. Value examples: [13998, 13971, 2, 1, 2839].),',
  "  (gender, gender. Value examples: ['M', 'F']. And F: female. M: male),",
  "  (birth_date, birth date. Value examples: ['1987-09-27', '1986-08-13'].),",
  '  (district_id, location of branch. Value examples: [77, 76, 2, 1, 39].)',
  ']',
  '# Table: district',
  '[',
  '  (district_id, location of branch. Value examples: [77, 76, 2, 1, 39].),',
  "  (A4, number of inhabitants. Value examples: ['95907', '95616', '94812'].),",
  '  (A11, average salary. Value examples: [12541, 11277, 8114].)',
  ']',
  '【Foreign keys】',
  'account.`district_id` = district.`district_id`',
  'client.`district_id` = district.`district_id`',
  '【Question】',
  'What is the gender of the youngest client who opened account in the lowest average salary branch?',
  '【Evidence】',
  'Later birthdate refers to younger age; A11 refers to average salary',
  '',
  'Sub question 1: Which district has the lowest average salary?',
  'SQL',
  '```sql',
  'SELECT `district_id`',
  '  FROM district',
  '  ORDER BY `A11` ASC',
  '  LIMIT 1',
  '```',
  '',
  'Sub question 2: Who is the youngest client holding an account in that district?',
  'SQL',
  '```sql',
  'SELECT T1.`client_id`',
  '  FROM client AS T1',
  '  INNER JOIN district AS T2',
  '  ON T1.`district_id` = T2.`district_id`',
  '  ORDER BY T2.`A11` ASC, T1.`birth_date` DESC ',
  '  LIMIT 1',
  '```',
  '',
  'Sub question 3: What is the gender of that client?',
  'SQL',
  '```sql',
  'SELECT T1.`gender`',
  '  FROM client AS T1',
  '  INNER JOIN district AS T2',
  '  ON T1.`district_id` = T2.`district_id`',
  '  ORDER BY T2.`A11` ASC, T1.`birth_date` DESC ',
  '  LIMIT 1 ',
  '```',
  '',
  'Question Solved.',
].join('\n');

/**
 * The card in the format the examples are written in.
 *
 * The heading is `# Table: <name>` and each column is one bracketed line, because the two
 * worked examples above are written that way and an example teaches a format as well as a
 * method. `TYPE` is the one addition to their line (their format states no type), and value
 * examples appear only where the caller attached them: compiling them is a lever of its own
 * here (`samples-wide`), and a template that compiled them would be two changes in one arm.
 *
 * A column with neither a description nor samples still gets its line: a table whose every line
 * is empty of prose is still a table, and dropping the line would make the arm's card a
 * different card from the one its parent sends.
 */
export interface MacSqlCardOptions {
  readonly descriptions?: boolean;
  readonly samples?: boolean;
  readonly limit?: number;
  /**
   * A token budget for the card, which replaces the line budget when present.
   *
   * Absent by default, and absent has to stay byte-identical: every reading this repository has
   * taken of this card was taken under the line budget, so a card that silently started trimming
   * by tokens would make those readings describe a prompt nobody sends. A caller that wants the
   * token budget opts in, and `context-budget.ts` names the policy it gets.
   *
   * Two budgets rather than one converted into the other, because a line is not a token: the same
   * forty lines are 180 tokens of bare column names or 900 with the descriptions on, so a
   * conversion would have to assume which card it is converting, and the assumption would be wrong
   * for exactly the cards that need a budget.
   */
  readonly tokenBudget?: number;
}

export function renderMacSqlCard(
  schema: readonly SchemaTable[],
  options: MacSqlCardOptions = {},
): string {
  if (options.tokenBudget !== undefined) {
    return renderBudgetedCard(schema, options.tokenBudget, options);
  }
  // The same budget the assembled prompt gives its card, counted the only way this format can
  // count it: one line per column. It was not honoured at first, and the omission is the reason
  // the first clean reading of the template was confounded — the arm sent 12,668 characters of
  // prompt against the parent's 2,604, because `schemaLines: 40` reached `buildSqlPrompt` and the
  // template rendered every column of every table. A template is not exempt from a card budget,
  // and an option a caller sets and nothing reads is the defect this module's own guard exists for.
  const limit = options.limit ?? 40;
  let written = 0;
  const blocks: string[] = [];
  for (const table of schema) {
    if (written >= limit) break;
    const lines = table.columns.slice(0, Math.max(0, limit - written)).map((column) => {
      // The same function the budgeted card uses, so that a budget computed from a line and a card
      // that renders one are the same string. Two renderings of one line is how a budget ends up
      // pricing a prompt nobody sends.
      return `  ${columnLine(column, options)}`;
    });
    if (lines.length === 0) break;
    written += lines.length;
    blocks.push([`# Table: ${table.table}`, '[', lines.join(',\n'), ']'].join('\n'));
  }
  return blocks.join('\n');
}

/**
 * The card, trimmed to a token budget instead of a line count.
 *
 * Same format as the shipped card, byte for byte, because the point of the budget is to send a
 * *smaller* card rather than a different one: a table that survives keeps its header, its columns
 * stay in schema order, and the only difference a reader can see is which columns are gone.
 *
 * A table that loses every column loses its header with them — the header is a shared cost, and a
 * header with nothing under it is a line the model pays for and cannot use. `trimToBudget` charges
 * the header to the first surviving column of each table, so the two facts are one decision rather
 * than two.
 */
function renderBudgetedCard(
  schema: readonly SchemaTable[],
  budget: number,
  options: MacSqlCardOptions,
): string {
  const fields = cardFieldsOf(schema, [], options);
  const trimmed = trimToBudget(fields, { budget, headerOf: defaultHeaderOf });
  if (trimmed.kept.length === 0) return '';
  const blocks: string[] = [];
  let current: { table: string; lines: string[] } | undefined;
  for (const field of trimmed.kept) {
    if (current?.table !== field.table) {
      if (current !== undefined) blocks.push(blockOf(current.table, current.lines));
      current = { table: field.table, lines: [] };
    }
    // `field.text` already carries the trailing stop; the two-space indent is the block's, and the
    // comma between lines belongs to the list rather than to the column.
    current.lines.push(`  ${field.text}`);
  }
  if (current !== undefined) blocks.push(blockOf(current.table, current.lines));
  return blocks.join('\n');
}

function blockOf(table: string, lines: readonly string[]): string {
  return [`# Table: ${table}`, '[', lines.join(',\n'), ']'].join('\n');
}

/** One selected table of the M-Schema card, columns in schema order. */
interface MSchemaTable {
  readonly table: string;
  readonly columns: readonly SchemaColumn[];
}

/**
 * The columns the M-Schema card keeps, using the same budget as `renderMacSqlCard`.
 *
 * Identical selection is the point: the two arms differ in how the kept columns are *written*, not
 * in which ones are sent. A second trimming rule here would make the pair price a budget as well as
 * a representation.
 */
function mschemaSelection(schema: readonly SchemaTable[], options: MacSqlCardOptions): MSchemaTable[] {
  const byKey = new Map<string, SchemaColumn>();
  for (const table of schema) for (const column of table.columns) byKey.set(`${table.table}\u0000${column.name}`, column);
  if (options.tokenBudget !== undefined) {
    const trimmed = trimToBudget(cardFieldsOf(schema, [], options), { budget: options.tokenBudget, headerOf: defaultHeaderOf });
    const selected: MSchemaTable[] = [];
    for (const field of trimmed.kept) {
      let block = selected.find((entry) => entry.table === field.table);
      if (block === undefined) {
        block = { table: field.table, columns: [] };
        selected.push(block);
      }
      const column = byKey.get(`${field.table}\u0000${field.column}`) as SchemaColumn;
      (block.columns as SchemaColumn[]).push(column);
    }
    return selected;
  }
  const limit = options.limit ?? 40;
  let written = 0;
  const selected: MSchemaTable[] = [];
  for (const table of schema) {
    if (written >= limit) break;
    const columns = table.columns.slice(0, Math.max(0, limit - written));
    if (columns.length === 0) break;
    written += columns.length;
    selected.push({ table: table.table, columns });
  }
  return selected;
}

/** The foreign-key targets a column carries, read from the table's join hints. */
function foreignKeyTargets(table: SchemaTable, column: SchemaColumn): string[] {
  const source = `${table.table}.${column.name}`;
  const targets: string[] = [];
  for (const hint of table.foreignKeys ?? []) {
    const sides = hint.split('=');
    if (sides.length !== 2) continue;
    if ((sides[0] as string).trim().toLowerCase() !== source.toLowerCase()) continue;
    const target = (sides[1] as string).trim();
    if (target.length > 0) targets.push(target);
  }
  return targets;
}

function sentence(text: string): string {
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/** What one M-Schema column line says, before the indent is added. */
function mschemaColumnText(
  column: SchemaColumn,
  options: MacSqlCardOptions,
  targets: readonly string[],
  comma: string,
): string {
  const head = [`${column.name} ${column.type}`, ...targets.map((target) => `FK->${target}`)].join(' ');
  const annotations: string[] = [];
  const comment = column.comment?.trim();
  if (options.descriptions !== false && comment !== undefined && comment.length > 0) {
    annotations.push(`-- ${sentence(comment)}`);
  }
  if (options.samples === true && column.samples !== undefined && column.samples.length > 0) {
    annotations.push(sentence(`Value examples: [${column.samples.join(', ')}]`));
  }
  return annotations.length === 0 ? `${head}${comma}` : `${head}${comma} ${annotations.join(' ')}`;
}

/** A piece of the baseline card that the M-Schema rendering failed to carry. */
export interface MSchemaLoss {
  readonly kind: 'table' | 'column' | 'comment' | 'samples' | 'foreign-key';
  readonly detail: string;
}

/**
 * Every table, column, comment, sample list and foreign key the baseline card carries, missing from
 * the M-Schema card.
 *
 * Exported so the lossless claim is a testable function rather than a comment: the renderer throws
 * on any loss, and a test can hand it a damaged rendering to prove the guard actually fires.
 */
export function mschemaLosses(
  schema: readonly SchemaTable[],
  options: MacSqlCardOptions,
  rendered: string,
): MSchemaLoss[] {
  const losses: MSchemaLoss[] = [];
  const selection = mschemaSelection(schema, options);
  if (selection.length === 0) return losses;
  const tables = new Map(schema.map((table) => [table.table, table]));
  for (const block of selection) {
    if (!rendered.includes(`${block.table}(`)) losses.push({ kind: 'table', detail: block.table });
    const table = tables.get(block.table) as SchemaTable;
    for (const column of block.columns) {
      if (!rendered.includes(column.name)) losses.push({ kind: 'column', detail: `${block.table}.${column.name}` });
      const comment = column.comment?.trim();
      if (options.descriptions !== false && comment !== undefined && comment.length > 0 && !rendered.includes(sentence(comment))) {
        losses.push({ kind: 'comment', detail: `${block.table}.${column.name}` });
      }
      if (options.samples === true && column.samples !== undefined && column.samples.length > 0) {
        const about = `Value examples: [${column.samples.join(', ')}]`;
        if (!rendered.includes(about)) losses.push({ kind: 'samples', detail: `${block.table}.${column.name}` });
      }
      for (const target of foreignKeyTargets(table, column)) {
        if (!rendered.includes(`FK->${target}`)) losses.push({ kind: 'foreign-key', detail: `${block.table}.${column.name}` });
      }
    }
  }
  return losses;
}

/**
 * The schema card in M-Schema's compact declaration style.
 *
 * One block per table — `table(` — with one column per line in schema order: `name TYPE`, an inline
 * `FK->target` per join hint, and the description as a SQL comment. The same column budget and the
 * same options as `renderMacSqlCard` decide what is kept, so the pair `macsql-bird` / `macsql-mschema`
 * prices the representation alone. The loop throws if the guard finds a loss, because a card that
 * silently dropped a comment would turn a representation reading into an information-deficit reading.
 */
export function renderMSchemaCard(
  schema: readonly SchemaTable[],
  options: MacSqlCardOptions = {},
): string {
  const selection = mschemaSelection(schema, options);
  if (selection.length === 0) return '';
  const tableByName = new Map(schema.map((table) => [table.table, table]));
  const blocks = selection.map((block) => {
    const table = tableByName.get(block.table) as SchemaTable;
    const lines = block.columns.map((column, index) => {
      const comma = index === block.columns.length - 1 ? '' : ',';
      return `  ${mschemaColumnText(column, options, foreignKeyTargets(table, column), comma)}`;
    });
    return `${block.table}(\n${lines.join('\n')}\n)`;
  });
  return assertMSchemaLossless(schema, options, blocks.join('\n'));
}

/**
 * Refuse an M-Schema rendering that dropped something the baseline card carried.
 *
 * The renderer calls this on every prompt, and a test hands it a damaged card to prove the guard
 * fires: a guard that only ever saw its own correct output would be a comment with a stack trace.
 */
export function assertMSchemaLossless(
  schema: readonly SchemaTable[],
  options: MacSqlCardOptions,
  rendered: string,
): string {
  const losses = mschemaLosses(schema, options, rendered);
  if (losses.length > 0) {
    throw new Error(
      `the M-Schema card lost ${losses.map((loss) => `${loss.kind} ${loss.detail}`).join(', ')}; ` +
        'the representation lever may not drop information the baseline card carried',
    );
  }
  return rendered;
}

/**
 * Every join hint in the card, in the spelling their examples use.
 *
 * `foreignKeys` is rendered per table because that is where the loader put it; the template has
 * one block for the whole database, and a block that repeated the table name would read as two
 * hints for two tables. An empty list renders `None` rather than an empty block, which is what
 * their template does with a database that declares no key: the heading stays, so the model is
 * never left wondering whether the section was omitted by accident.
 */
export function renderMacSqlForeignKeys(schema: readonly SchemaTable[]): string {
  const hints = schema.flatMap((table) => table.foreignKeys ?? []);
  return hints.length === 0 ? 'None' : hints.join('\n');
}

/** What a caller supplies; the rest of the prompt is fixed text. */
export interface MacSqlPromptInput {
  readonly question: string;
  readonly schema: readonly SchemaTable[];
  readonly evidence?: string;
  readonly descriptions?: boolean;
  readonly samples?: boolean;
  /** Column lines the card may spend; the assembled prompt's `schemaLines` means the same thing. */
  readonly schemaLines?: number;
  /**
   * A token budget for the card, which replaces the line budget when present.
   *
   * Carried into `renderMacSqlCard` rather than accepted and dropped: the template's card is the
   * one every shipped BIRD reading sends, so a budget the prompt builder accepted and did not
   * forward would turn a paired dispatch into a measurement of the same prompt twice.
   */
  readonly tokenBudget?: number;
  /** Which of `PROMPT_TEMPLATES` to render; absent is `macsql-bird`, the shipped one. */
  readonly template?: PromptTemplate;
  /**
   * Examples written for this database, for the one template that wants them.
   *
   * Required there and refused everywhere else: `macsql-bird-os` renders a block whose content
   * is per database, so a caller that supplies none is asking for a prompt the renderer cannot
   * write, and a caller that supplies them to the other two is asking for a block with no slot.
   */
  readonly examples?: readonly SyntheticExample[];
  /**
   * Retrieved demonstrations from another corpus, for the template that asks for them.
   *
   * The block is already rendered by the caller: the renderer's job is the prompt's order, not
   * retrieval. An empty block is refused rather than rendered as an empty section.
   */
  readonly demonstrations?: string;
  /**
   * Ordered foreign-key join paths between the tables a question names.
   *
   * Rendered by the caller from the database's own FK graph (SchemaGraphSQL, EACL 2026 Findings,
   * injects an explicit join path before generation); the template places it after the evidence
   * and before the closing decomposition request, so the cached card prefix is unchanged. Only the
   * shipped template carries the slot: the block is a lever on that skeleton, and the other
   * templates refuse it like every option they cannot render.
   */
  readonly joinPaths?: string;
  /**
   * Ask for the labelled SQL-Like working notes before the statement.
   *
   * A slot of the shipped template only: the block is a second procedure inside the same reply
   * and costs no call, so the pair against `macsql-bird` without it prices the format rather
   * than a second change. Other templates refuse it, like every other block they cannot render.
   */
  readonly reasoning?: 'sql-like';
  /**
   * Render the closing instruction immediately before the 【Question】 block instead of at the end.
   *
   * The closing sentence is fixed text that repeats for every question. In the shipped order it
   * follows the per-question question, so a prefix cache cannot serve it and every case bills it
   * at list price; moving it in front of the question puts it inside the shared prefix and leaves
   * the per-question block at the end. Opt-in and absent by default: the shipped order is
   * byte-identical unless a caller asks for the reorder, because it changes what the model reads
   * last and therefore needs a paired accuracy run before anything could prefer it.
   */
  readonly closingFirst?: boolean;
}

/** One generated pair, in the shape the two carried examples are written in. */
function renderDatabaseExamples(examples: readonly SyntheticExample[]): string {
  return [
    '【Examples for this database】',
    ...examples.flatMap((example) => [
      '',
      '【Question】',
      example.question,
      '【Evidence】',
      'None',
      '',
      // One sub-question and its statement, which is the shape the closing line asks the model
      // for: a block of bare statements would teach a reply shape the prompt then contradicts.
      'Sub question 1:',
      example.question,
      '',
      'SQL',
      '```sql',
      example.sql,
      '```',
    ]),
  ].join('\n');
}

/**
 * The whole prompt MAC-SQL's BIRD template is, with our card in its slot.
 *
 * The assembly is a concatenation rather than a `format` over a template string, because a
 * template string with four placeholders is a second language to validate: a placeholder the
 * caller forgot leaves `{desc_str}` in a prompt and the model reads it as an instruction, and
 * nothing on the way out checks for it. Concatenation cannot leave a placeholder behind.
 */
export function renderMacSqlBirdPrompt(input: MacSqlPromptInput): string {
  const template = input.template ?? 'macsql-bird';
  const shape = TEMPLATE_SHAPES[template];
  const given = input.examples ?? [];
  // The renderer refuses both directions itself rather than trusting the caller to have asked
  // `assertTemplateCarries` first: this function is exported, and a template that renders an
  // empty examples block is a prompt that says "the examples above" about nothing.
  if (shape.examples === 'database' && given.length === 0) {
    throw new Error(
      `prompt template '${template}' carries examples written for the database, and received none; ` +
        'write them before the prompt is built or use the assembled prompt',
    );
  }
  if (shape.examples !== 'database' && given.length > 0) {
    throw new Error(`prompt template '${template}' has no slot for examples written for the database; drop them or use 'macsql-bird-os'`);
  }
  if (input.reasoning !== undefined && template !== 'macsql-bird') {
    throw new Error(`prompt template '${template}' has no slot for reasoning; drop the option or use 'macsql-bird'`);
  }
  if (input.joinPaths !== undefined && template !== 'macsql-bird') {
    throw new Error(`prompt template '${template}' has no slot for joinPaths; drop the option or use 'macsql-bird'`);
  }
  const joinPaths = (input.joinPaths ?? '').trim();
  // Retrieved demonstrations have a normal empty state: a question whose tokens match no
  // training row retrieves nothing, and the prompt is then the same skeleton without an examples
  // section. The arm's funnel records how many cases carried one, so an arm that never does is
  // still refused by `assertDemonstrationsFired`.
  const demonstrations = (input.demonstrations ?? '').trim();
  const worked =
    shape.examples === 'database'
      ? [EXAMPLE_ONE, EXAMPLE_TWO, renderDatabaseExamples(given)]
      : shape.examples === 'retrieved'
        ? demonstrations.length === 0
          ? []
          : [`【Retrieved examples】\n${demonstrations}`]
        : [EXAMPLE_ONE, EXAMPLE_TWO];
  return [
    ...shape.opening,
    '',
    '【Constraints】',
    ...MACSQL_CONSTRAINTS.map((rule) => `- ${rule}`),
    '',
    // The separators are regenerated rather than written around the two blocks by hand, because
    // the third block makes the hand-written version wrong in a way that reads as a rendering
    // bug: the examples would run together with no line between them.
    ...worked.flatMap((block) => ['==========', '', block, '']),
    '==========',
    '',
    '【Database schema】',
    (template === 'macsql-mschema' ? renderMSchemaCard : renderMacSqlCard)(input.schema, {
      ...(input.descriptions === undefined ? {} : { descriptions: input.descriptions }),
      ...(input.samples === undefined ? {} : { samples: input.samples }),
      ...(input.schemaLines === undefined ? {} : { limit: input.schemaLines }),
      ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
    }),
    '【Foreign keys】',
    renderMacSqlForeignKeys(input.schema),
    ...(input.closingFirst === true ? [shape.closing, ''] : []),
    '【Question】',
    input.question,
    '【Evidence】',
    input.evidence !== undefined && input.evidence.trim().length > 0 ? input.evidence.trim() : 'None',
    ...(joinPaths.length > 0 ? ['', '【Join paths】', joinPaths] : []),
    ...(input.reasoning === 'sql-like' ? ['', ...SQL_LIKE_RULES] : []),
    ...(input.closingFirst === true ? [] : ['', shape.closing]),
  ].join('\n');
}

/**
 * The options the template cannot carry, and the reason each one has to be refused.
 *
 * A template owns the whole prompt, so an option that only exists in the assembled one is not
 * "ignored" — it is a lever the caller believes is on. Silently dropping it is the failure class
 * this repository has paid for twice (`emptyRetry` wired to a hook that never fired, `values`
 * read by a harness and never passed down), and both times the reading looked like a mechanism
 * that simply did not help. Throwing turns that into a stack trace at the first call.
 *
 * `evidence`, `descriptions`, `samples` and `foreignKeys` are absent from this list on purpose:
 * the template has a slot for the first and honours the other three in its card.
 */
export const TEMPLATE_CONFLICTS: readonly string[] = ['definitions', 'demonstrations', 'values', 'rowSamples', 'plan', 'interpretation', 'decompose', 'reasoning', 'joinPaths', 'notes', 'dialogue'];

/** The one template whose skeleton has a slot for retrieved demonstrations. */
export const RETRIEVED_DEMONSTRATION_TEMPLATE: PromptTemplate = 'macsql-askdata';

/**
 * Refuse a prompt that asks for the template and a lever the template has no slot for.
 *
 * The check is exported so a caller can ask before it builds anything — the harness asserts the
 * same rule at arm declaration, and the two must not be able to disagree about which levers are
 * incompatible.
 */
export function assertTemplateCarries(options: {
  readonly template: PromptTemplate;
  readonly definitions?: string;
  readonly demonstrations?: string;
  readonly values?: string;
  readonly rowSamples?: string;
  readonly plan?: string;
  readonly interpretation?: string;
  readonly decompose?: boolean;
  readonly reasoning?: 'sql-like';
  readonly joinPaths?: string;
  readonly notes?: readonly string[];
  readonly dialogue?: string;
  readonly dialect?: string;
  readonly examples?: readonly SyntheticExample[];
}): void {
  const conflicts: string[] = [];
  for (const key of TEMPLATE_CONFLICTS) {
    const value = (options as unknown as Record<string, unknown>)[key];
    if (value === undefined) continue;
    // The retrieved-demonstrations template owns that block; every other template refuses it.
    if (key === 'demonstrations' && options.template === RETRIEVED_DEMONSTRATION_TEMPLATE) continue;
    // The working-note block is a slot of the shipped template: its renderer writes the labelled
    // lines before the closing instruction, so this option is carried rather than dropped.
    if (key === 'reasoning' && options.template === 'macsql-bird') continue;
    // The join-path block is the other slot of the shipped template: it renders after the evidence
    // and before the closing instruction, and every other template refuses it.
    if (key === 'joinPaths' && options.template === 'macsql-bird') continue;
    // An empty block is not a block: the enumerator above omits a block whose text is empty, so a
    // caller that passes `''` is asking for nothing rather than for something the template drops.
    if (value === '') continue;
    // A boolean lever set to `false` is a lever that is off, and `buildAskMessages` sets
    // `decompose` on every call (`input.decompose === true || input.prompt?.decompose === true`),
    // so a template prompt arriving through the message builder carries `decompose: false` whether
    // or not anyone asked for a decomposition. Reading that as a conflict made every case of the
    // first `macsql-prompt` dispatch fail inside the harness: 600 rows at 0.0%, no call spent, and
    // a guard two layers away reporting a missing format profile. The test that would have caught
    // it goes through `buildAskMessages`, not `buildSqlPrompt`, and exists now.
    if (value === false) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    conflicts.push(key);
  }
  // The template states its dialect in the instruction and in the examples, so a caller asking for
  // another one is asking for a prompt that contradicts itself. `SQLite` is what both examples are.
  if (options.dialect !== undefined && options.dialect !== 'SQLite') conflicts.push('dialect');
  // Examples are the one block a template can carry, and exactly one of them carries it. This is
  // checked here as well as in the renderer because the harness asks this function at arm
  // declaration, before any synthesis has run: an arm that names `macsql-bird` and intends to
  // attach per-database examples has to fail at the declaration rather than at the first call.
  const examples = options.examples ?? [];
  if (examples.length > 0 && TEMPLATE_SHAPES[options.template].examples !== 'database') {
    conflicts.push('examples');
  }
  if (conflicts.length > 0) {
    throw new Error(
      `prompt template '${options.template}' is the whole prompt and has no slot for ${conflicts.join(', ')}; ` +
        'drop the option or use the assembled prompt',
    );
  }
}
