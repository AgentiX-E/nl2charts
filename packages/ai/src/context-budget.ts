/**
 * Which fields a card keeps when the card does not fit.
 *
 * The shipped card has one budget and it is a *line* budget: `renderMacSqlCard` writes columns
 * until `limit` lines are gone and stops. That is the cheapest possible policy to implement and it
 * is also the worst one available, because what it discards is decided by the order the loader
 * happened to read the schema in — a table that arrives late does not lose its least useful column,
 * it loses all of them.
 *
 * ## What this file adds, and what it deliberately does not
 *
 * Two policies over the same fields, the same cost model and the same counter:
 *
 * - `positional` — the shipped rule. Walk the columns in card order and stop at the first one that
 *   does not fit.
 * - `weighted` — walk them in descending weight and *skip* what does not fit rather than stopping.
 *   Skipping is the whole difference: a 40-token field that cannot pay its way no longer ends the
 *   card, it just does not get in, and a 6-token field behind it still can.
 *
 * Neither policy reorders the *output*. Selection is by weight; presentation stays in card order,
 * because a card reordered by a per-question weight is a card whose prefix changes on every
 * question — and the card is the part of the prompt a provider can cache. A selection rule that
 * buys field retention and gives up the cache hit on four thousand tokens is not a saving.
 *
 * ## The two things that are not weights
 *
 * `required` is a different kind of fact from `weight`. A weight is a guess about usefulness; a
 * `required` field is one the answer cannot be written without — the column the question spells
 * out. Both policies honour it, so the difference between them stays attributable to ordering
 * alone, and a budget too small to hold the required fields is *reported* rather than silently
 * overrun: `overCommitted` is the number of tokens the policy spends on them past the budget.
 *
 * A header is charged once per table that keeps at least one field, not once per field. That is the
 * only accounting that makes the comparison honest: the header is a shared cost, so charging it per
 * field would make wide tables look expensive and narrow ones look free, and the two policies would
 * be priced on different bases.
 *
 * ## The counter is a parameter
 *
 * `estimateTokens` is a heuristic and says so. It counts a CJK character as one token and Latin
 * text at roughly 3.5 characters per token, which is right to within a few percent on the card this
 * repository renders and wrong — in the expensive direction — on a card that is mostly Chinese. A
 * caller holding a real tokenizer passes it; the default is what a caller with no provider can use,
 * and the seam exists so that "the budget is an estimate" is a documented fact rather than an
 * assumption baked into a constant.
 */
import type { SchemaColumn, SchemaTable } from './linking.js';

/**
 * A character class with its price in tokens.
 *
 * Ordered: the first match wins, so the CJK test must precede the wide-block test that would
 * otherwise price a full-width comma like a Latin letter.
 */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;

/**
 * Tokens in one string, estimated.
 *
 * Latin text at 3.5 characters per token and CJK at one token per character. Digits are priced with
 * the Latin run because a number in a card is a type name or a sample value, and both tokenize
 * shorter than prose: this is the direction that over-estimates a budget, which is the safe one —
 * an over-estimate trims a column that would have fit, an under-estimate sends a prompt the provider
 * truncates.
 *
 * Empty text is zero tokens, not one. A card line always has text, but a caller pricing a header
 * that does not exist should not be charged for a token that no provider will bill.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let tokens = 0;
  for (const char of text) {
    tokens += CJK.test(char) ? 1 : 0.28;
  }
  // At least one: a single Latin character is not a twelfth of a token to any tokenizer.
  return Math.max(1, Math.ceil(tokens));
}

/** What the budget is measured in. Injected so a caller with a real tokenizer can pass it. */
export type TokenCounter = (text: string) => number;

/** One column of one table, as the card would render it. */
export interface CardField {
  readonly table: string;
  /**
   * The column the field was rendered from.
   *
   * Carried rather than recovered: the only consumer outside this module needs to know which column
   * a line describes, and the alternative is a second parser of text this module just formatted —
   * which is exactly the defect class round 351 fixed in the SPARQL tail, with the same shape. A
   * regex over `(Name, text. ...)` would also be wrong on the day a column name contains a comma.
   */
  readonly column: string;
  /** Position in the card, which is the only tie-break. Two fields with equal weight keep card order. */
  readonly index: number;
  /**
   * The rendered line, without the table header and without the indentation the block adds.
   *
   * This is what the budget is spent on, so it has to be the text that is actually sent rather than
   * a description of it: a budget computed from column *names* and spent on column *lines* would be
   * wrong by the descriptions and the samples, which on this corpus is most of the bytes.
   */
  readonly text: string;
  /** Higher survives first. Only ordering: a weight of zero is still a candidate. */
  readonly weight: number;
  /** Not a weight. The answer cannot be written without this field, so no policy drops it. */
  readonly required?: boolean;
}

/**
 * One field the policy did not keep, and which of the two reasons applied.
 *
 * The distinction is the difference between a budget that worked and a budget that was not asked
 * for: `budget` means the field lost to the tokens, `order` means an earlier field ended the card
 * before this one was considered. Only the positional policy can produce `order`, and a run where
 * `order` dominates is a run that says the policy, not the budget, is the constraint.
 */
export interface DroppedField {
  readonly table: string;
  readonly index: number;
  readonly reason: 'budget' | 'order';
}

/** The two policies. Spelled as data so a reading can name the arm it measured. */
export const CARD_POLICIES = ['positional', 'weighted'] as const;
export type CardPolicy = (typeof CARD_POLICIES)[number];

export interface BudgetOptions {
  /** Tokens the card may spend on columns and headers together. */
  readonly budget: number;
  readonly policy?: CardPolicy;
  readonly countTokens?: TokenCounter;
  /**
   * The header a table costs when it keeps a field, e.g. `# Table: singer`.
   *
   * A function rather than a string because the header names the table, and because a caller may
   * render it differently — the one thing this module may not do is assume the header's text, since
   * the header is charged to the budget and a wrong charge moves every number below it.
   */
  readonly headerOf?: (table: string) => string;
}

export interface BudgetResult {
  /** The surviving fields, in card order rather than selection order. */
  readonly kept: readonly CardField[];
  /** The rest, with the reason each one lost. */
  readonly dropped: readonly DroppedField[];
  /** Tokens the kept fields and their headers cost. */
  readonly tokens: number;
  readonly budget: number;
  readonly policy: CardPolicy;
  /**
   * Kept over offered, in fields.
   *
   * Fields rather than tokens, because the question the budget answers is "how much of the schema
   * can the model still see", and a token ratio answers a different one. Both policies are offered
   * the same fields, so the denominator is the same and the two numbers are comparable.
   */
  readonly retention: number;
  /** Tables with at least one surviving field. */
  readonly tables: number;
  /**
   * Tokens the required fields alone cost, past the budget.
   *
   * Zero when they fit. Non-zero is not a failure of the policy — it is the caller having asked for
   * a card smaller than the answer requires — and it is reported so that a reading cannot present
   * an over-committed card as a trimmed one.
   */
  readonly overCommitted: number;
}

/** Default header, matching the format `renderMacSqlCard` writes. */
export function defaultHeaderOf(table: string): string {
  return `# Table: ${table}`;
}

/**
 * Pick the fields a budget can hold.
 *
 * The two policies differ in exactly one decision — whether a field that does not fit ends the walk
 * — and both are written as one function so that a change to the cost model cannot reach one arm
 * and miss the other. That is the same reason the second reading of a SPARQL answer shipped as one
 * function with the equality as a parameter: two copies of a rule is how the two arms stop being
 * comparable while both still look plausible.
 */
export function trimToBudget(fields: readonly CardField[], options: BudgetOptions): BudgetResult {
  const policy = options.policy ?? 'weighted';
  const count = options.countTokens ?? estimateTokens;
  const headerOf = options.headerOf ?? defaultHeaderOf;
  const budget = options.budget;

  const order = policy === 'positional'
    ? [...fields].sort((a, b) => a.index - b.index)
    : [...fields].sort((a, b) => (b.weight - a.weight) || (a.index - b.index));

  const keptIndex = new Set<number>();
  const dropped: DroppedField[] = [];
  const headers = new Set<string>();
  let tokens = 0;
  let overCommitted = 0;

  const costOf = (field: CardField): number => {
    const header = headers.has(field.table) ? 0 : count(headerOf(field.table));
    return header + count(field.text);
  };

  // Required fields first under both policies, in the policy's own order and with no fit test: a
  // required field is not a candidate, so there is nothing to decide. Charging them first is the
  // only order that leaves the remaining budget honest.
  for (const field of order) {
    if (field.required !== true) continue;
    const cost = costOf(field);
    headers.add(field.table);
    tokens += cost;
    keptIndex.add(field.index);
    if (tokens > budget) overCommitted = tokens - budget;
  }

  for (let at = 0; at < order.length; at += 1) {
    const field = order[at] as CardField;
    if (field.required === true) continue;
    const cost = costOf(field);
    if (tokens + cost <= budget) {
      headers.add(field.table);
      tokens += cost;
      keptIndex.add(field.index);
      continue;
    }
    dropped.push({ table: field.table, index: field.index, reason: 'budget' });
    // The positional policy is a prefix: the first field that does not fit ends the card. Everything
    // behind it lost to the order rather than to the budget, and that difference is what a reading
    // of the two arms reads.
    if (policy === 'positional') {
      for (const later of order.slice(at + 1)) {
        if (later.required === true || keptIndex.has(later.index)) continue;
        dropped.push({ table: later.table, index: later.index, reason: 'order' });
      }
      break;
    }
  }

  // Back to card order: the output is a schema, not a ranking. A caller that rendered `kept` as it
  // arrives would send a differently ordered card for every question, which is a prompt no provider
  // can cache and a diff no reader can follow.
  const kept = fields.filter((field) => keptIndex.has(field.index)).sort((a, b) => a.index - b.index);
  return {
    kept,
    dropped: dropped.sort((a, b) => a.index - b.index),
    tokens,
    budget,
    policy,
    retention: fields.length === 0 ? 0 : kept.length / fields.length,
    tables: new Set(kept.map((field) => field.table)).size,
    overCommitted,
  };
}

/** Whether the card renders a column's description, which is most of the bytes when it is on. */
export interface FieldTextOptions {
  /** Defaults to true, matching `renderMacSqlCard`. */
  readonly descriptions?: boolean;
  /** Defaults to false, matching `renderMacSqlCard`. */
  readonly samples?: boolean;
}

/**
 * One column line, byte-identical to the one `renderMacSqlCard` writes.
 *
 * The separator is `, `, the stop is added only when the field does not already end in one, and the
 * description and the samples are appended in that order. A budget computed on a different line
 * than the one sent is a budget for a prompt nobody sends, which is why this function exists rather
 * than being inlined at the one place that renders.
 */
export function columnLine(column: SchemaColumn, options: FieldTextOptions = {}): string {
  const parts: string[] = [];
  const comment = column.comment?.trim();
  if (options.descriptions !== false && comment !== undefined && comment.length > 0) parts.push(stop(comment));
  if (options.samples === true && column.samples !== undefined && column.samples.length > 0) {
    parts.push(stop(`Value examples: [${column.samples.join(', ')}]`));
  }
  return `(${[`${column.name},`, stop(column.type), ...parts].join(' ')})`;
}

function stop(text: string): string {
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/**
 * One field per column of every table, in card order, with the weights this module can defend.
 *
 * The weights are two facts, not a tuned vector, and each one is a statement about what a card is
 * for:
 *
 * 1. **A key column outranks a value column.** A primary or foreign key is how the statement names
 *    the join; losing it costs the whole question, while losing a description costs a word. It is
 *    also the column a card can least afford to lose silently, because a model cannot infer a join
 *    from the name of a table.
 * 2. **A column the question spells out is `required`, not heavy.** Matching the question's own
 *    words is a fact about this question, not an opinion about this column.
 *
 * Everything else is flat at one. A card has no signal that says one non-key column matters more
 * than another until a question is read, and inventing one — a length heuristic, an entropy proxy —
 * would be a tuned weight with no reading behind it. Flat weights still beat positional, because
 * skipping is the thing the positional policy cannot do.
 *
 * `mentions` is the tokenized question. A token is matched against the column name with underscores
 * and punctuation folded out, so `Singer_ID` matches `singer id` and `singerid` alike.
 */
export function cardFieldsOf(
  schema: readonly SchemaTable[],
  mentions: readonly string[] = [],
  options: FieldTextOptions = {},
): readonly CardField[] {
  const said = new Set(
    mentions.map((token) => fold(token)).filter((token) => token.length > 0),
  );
  const fields: CardField[] = [];
  let index = 0;
  for (const table of schema) {
    for (const column of table.columns) {
      const folded = fold(column.name);
      const spelled = folded.length > 0 && said.has(folded);
      fields.push({
        table: table.table,
        column: column.name,
        index,
        text: columnLine(column, options),
        weight: isKeyColumn(column.name, table.foreignKeys ?? []) ? 3 : 1,
        ...(spelled ? { required: true } : {}),
      });
      index += 1;
    }
  }
  return fields;
}

/** Lowercase, letters and digits only — the fold a question token and a column name share. */
export function fold(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Whether a column is a key, judged from the name and the table's own join hints.
 *
 * Name-based, and it is the same heuristic every BIRD schema rewards: `id`, a name ending in `_id`,
 * and the columns the foreign-key hints name. A schema whose keys are spelled otherwise loses only
 * the weight — the field is still a candidate, and only `required` is decisive.
 */
export function isKeyColumn(name: string, foreignKeys: readonly string[]): boolean {
  const folded = name.toLowerCase();
  if (folded === 'id' || folded.endsWith('_id')) return true;
  // The hints look like `singer.Singer_ID = concert.Singer_ID`; the column is the part after the
  // last dot on either side, so a match against the whole string would never fire.
  return foreignKeys.some((hint) =>
    hint.split('=').some((side) => {
      const tail = side.trim().split('.').pop();
      return tail !== undefined && tail.toLowerCase() === folded;
    }));
}

/**
 * The same fields priced by both policies, so a reading can report one number per arm.
 *
 * A pair rather than two calls at the call site, because the two arms must be handed the identical
 * field list, budget and counter. Round 351 learned this the expensive way with an equality: two
 * arms that differ in anything but the lever are not two arms.
 */
export function comparePolicies(
  fields: readonly CardField[],
  budget: number,
  countTokens: TokenCounter = estimateTokens,
  headerOf: (table: string) => string = defaultHeaderOf,
): { positional: BudgetResult; weighted: BudgetResult } {
  const options = { budget, countTokens, headerOf };
  return {
    positional: trimToBudget(fields, { ...options, policy: 'positional' }),
    weighted: trimToBudget(fields, { ...options, policy: 'weighted' }),
  };
}
