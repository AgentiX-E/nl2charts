/**
 * What each closed set in this product means, in the words a caller needs.
 *
 * ## Why a table and not prose
 *
 * The product has three closed sets — 22 series types, 15 lint rules, 15 error codes — and each of
 * them was, until this file, a list of identifiers plus whatever the code around it grew. That is
 * enough to *reject* an unknown member and not enough to *choose* a known one: a caller holding
 * `boxplot` had to read `MARKS` to learn it needs five numbers a row, `lint.ts` to learn why it fires
 * `tuple-columns-missing`, and the engine's error string to learn what to do about it.
 *
 * The three sets are not equally served, and this file only writes the half that is missing:
 *
 * - **Marks** already declare what they *need* (`MARKS`: channels, tuple size, geography, a
 *   `renderItem`). What they never said is when to pick one, and which mistake each invites. That is
 *   `MARK_CHOICE`, and it is keyed by the contract's union so a new series type fails to compile
 *   until somebody writes the sentence.
 * - **Lint rules** already say what they *caught*, in the message of each issue. What they never said
 *   is what to do about it. That is `RULE_KNOWLEDGE`, and it is not documentation: `lint()` puts the
 *   sentence on every issue as `hint`, so a rule whose repair nobody wrote cannot be constructed.
 * - **Error codes** are already translated for a host by `openui`'s `ERROR_MAP` — message, repair and
 *   whether a retry can help, exhaustively and under test. Restating them here would be a second
 *   answer to the same question, which is the defect this repository has spent rounds deleting. The
 *   error half of the knowledge layer is therefore a *projection* of that map, generated into
 *   `docs/knowledge/errors.md` and checked against `ERROR_CODES` in both directions.
 *
 * ## The counts, and why they are checked rather than asserted
 *
 * 22 + 15 + 15 + 1 overview = 53 documents. Every one of those three numbers is read from the code
 * that owns the set at generation time; `pnpm gate:knowledge` regenerates the pages and refuses a
 * diff, so a mark added to `SERIES_TYPES` without a `MARK_CHOICE` entry, or a rule deleted from
 * `LINT_RULES` while its paragraph survives, is a red gate rather than a stale page. The gate's own
 * self-test tampers with the pages nine ways and requires each to be refused.
 *
 * ## What this file deliberately does not hold
 *
 * No measured number: a `when` sentence that says "preferred on 61% of rows" would be a reading with
 * no coordinate, and the corpus readings live in `eval/` where their splits and models are stated.
 * No severity: severity is decided at the throw site and varies with the branch, so a table beside it
 * would be a second opinion about the same issue. No wording that reaches a measured prompt:
 * `MARK_GLOSS` in `assist.ts` is the string `eval/text2vis/llm.ts` sends, and editing it here would
 * change a task without changing its measurement.
 */
import { SERIES_TYPES } from '@agentix-e/nl2charts-spec';
import type { ChartType } from '@agentix-e/nl2charts-spec';
import { LINT_RULES } from './lint.js';
import type { LintRule } from './lint.js';
import { describeMark, needsClause } from './marks.js';

/** When a mark is the right picture, and the mistake it invites. */
export interface MarkChoice {
  /** The question shape this mark answers, in one sentence. */
  readonly when: string;
  /** The failure it makes easy, and what to draw instead. */
  readonly pitfall: string;
}

/**
 * One entry per series type in the contract.
 *
 * `Record<ChartType, …>` rather than a lookup function with a default: a new member of
 * `SERIES_TYPES` is a compile error here, which is the cheapest possible place to be told that a
 * picture nobody described is about to become drawable.
 */
export const MARK_CHOICE: Readonly<Record<ChartType, MarkChoice>> = {
  bar: {
    when: 'compare one measure across a set of categories, where the bar length is the comparison',
    pitfall:
      'More than about thirty categories: the bars become a texture and a table reads faster '
      + '(`bar-category-overflow` fires at thirty-one).',
  },
  line: {
    when: 'show a measure over an ordered axis — usually time — where the slope is the message',
    pitfall:
      'A nominal axis: a line between unordered categories asserts a continuity the data does not '
      + 'have, which is what `line-x-not-temporal` names.',
  },
  pie: {
    when: 'split one whole into a few shares, where the reader needs the proportion rather than the amount',
    pitfall:
      'Negative values or many slices: angles cannot carry a sign and stop being comparable past the '
      + 'slice cap (`pie-negative-value`, `pie-slice-overflow`).',
  },
  scatter: {
    when: 'relate two measures, one point per row, where the shape of the cloud is the answer',
    pitfall:
      'Categorical axes: a scatter of labels puts points at arbitrary distances, which is what '
      + '`scatter-axis-not-quantitative` refuses.',
  },
  effectScatter: {
    when: 'the same as `scatter`, when a handful of points carry the decision and the rest is context',
    pitfall: 'ripples as decoration: the effect draws the eye to points chosen by nothing measured',
  },
  radar: {
    when: 'one profile across several named metrics, on axes that share a scale',
    pitfall:
      'Comparing entities by polygon area: the area is not a quantity, and two profiles crossing '
      + 'twice read as agreement. Parallel coordinates compare rows without inventing one.',
  },
  tree: {
    when: 'a hierarchy whose depth is the point — a path from root to leaf',
    pitfall: 'hundreds of leaves: a branching diagram of them is a hairball; a `treemap` carries size',
  },
  treemap: {
    when: 'a hierarchy where each node has a size, and the area is that size',
    pitfall: 'zero or negative values: an area cannot encode either, and the rectangle disappears or lies',
  },
  sunburst: {
    when: 'two or three levels of a hierarchy, as rings a reader can drill into',
    pitfall: 'more than three rings: the labels collide and the outer rings carry no readable area',
  },
  boxplot: {
    when: 'show a distribution as its five numbers per group, one box per group',
    pitfall:
      'A table with one measure per row: the mark reads five numbers per row and a raw result set has '
      + 'one, which is `tuple-columns-missing`.',
  },
  candlestick: {
    when: 'open, high, low and close per period — four numbers per row, in that order',
    pitfall: 'a single measure: the mark reads four numbers per row and will not invent the other three',
  },
  heatmap: {
    when: 'a measure over two categories, where colour is the third dimension',
    pitfall:
      'A scale dominated by one outlier (the colour saturates) or a print theme: the palette is the '
      + 'only encoding and print loses it.',
  },
  map: {
    when: 'a measure per region, on a map the host has registered',
    pitfall:
      'Assuming a map exists: the mark needs `registerMap` and a result set carries no geometry, so '
      + 'the series draws nothing until the host registers one.',
  },
  parallel: {
    when: 'several measures as parallel axes, so rows read as profiles and crossings read as trade-offs',
    pitfall:
      'Axes in different units with no normalisation: the crossings imply a comparison between '
      + 'quantities that were never made commensurable.',
  },
  lines: {
    when: 'routes between ordered pairs of points — an origin and a destination per row',
    pitfall:
      'Confusing it with `line`: `lines` draws flows on a coordinate system, `line` draws a series '
      + 'over an axis, and a time series sent to `lines` draws nothing legible.',
  },
  graph: {
    when: 'nodes and weighted links, where the structure is the answer',
    pitfall: 'hundreds of nodes: the force layout is noise; aggregate to communities first',
  },
  sankey: {
    when: 'flow volumes from sources to targets, where what leaves one node enters another',
    pitfall:
      'Cycles or unbalanced flows: the mark assumes a directed acyclic graph and conservation, and '
      + 'draws a picture that violates both without saying so.',
  },
  funnel: {
    when: 'stages of a process that narrow, where each count is a subset of the one before',
    pitfall: 'stages that can grow: a funnel asserts monotonic loss, and a stage that gains reads as an error',
  },
  gauge: {
    when: 'one value against a fixed range, where the range is the context',
    pitfall: 'a series or a comparison: a gauge holds one number and silently keeps the last row it read',
  },
  pictorialBar: {
    when: 'a bar for a lay audience, where a symbol carries the meaning faster than a rectangle',
    pitfall:
      'Symbols that scale by height while the eye reads area: the difference is exaggerated by the '
      + 'square of the ratio.',
  },
  themeRiver: {
    when: 'how several categories contribute over time, as a river of widths',
    pitfall: 'a two-column table: the mark reads three numbers per row (time, value, category)',
  },
  custom: {
    when: 'anything the other twenty-one marks cannot draw, given a `renderItem` function',
    pitfall:
      'Expecting it to serialise: a function cannot cross a JSON boundary, so the compiler emits an '
      + 'empty series rather than a picture.',
  },
};

/** What a lint rule catches, and the repair it asks for. */
export interface RuleKnowledge {
  /** The defect, in the terms the rule fires on — not the message, which names the row. */
  readonly catches: string;
  /** The repair, imperative, because it is read as an instruction. */
  readonly fix: string;
}

/**
 * One entry per lint rule.
 *
 * The `fix` sentence is not documentation that happens to live near the code: `lint()` attaches it to
 * every issue as `hint`, so the type system refuses a rule whose repair is missing and a host reading
 * `openui`'s diagnostics receives it without knowing this file exists.
 */
export const RULE_KNOWLEDGE: Readonly<Record<LintRule, RuleKnowledge>> = {
  'empty-data': {
    catches: 'The result set has no rows, so there is nothing to draw.',
    fix: 'Run a query that matches at least one row, or show the empty state instead of a chart.',
  },
  'missing-title': {
    catches: 'The chart carries no title.',
    fix: 'Set a title that names the measure and the grouping; a chart without one cannot be cited.',
  },
  'missing-alt': {
    catches: 'The chart carries no alt text, and a reader who cannot see it gets nothing.',
    fix: 'Write alt text that states the reading, not the mark: "sales fell in the north", not "bar chart".',
  },
  'pie-slice-overflow': {
    catches: 'A pie or funnel has more slices than the readable cap.',
    fix: 'Aggregate the small slices into one "other" slice, or switch to a bar chart.',
  },
  'pie-negative-value': {
    catches: 'A pie encodes a negative number, which an angle cannot carry.',
    fix: 'Use a bar chart with a zero baseline; a pie of signed values has no geometry.',
  },
  'series-overflow': {
    catches: 'More series than the readable cap, so the legend stops matching the picture.',
    fix: 'Group or filter to the series that carry the answer, or facet into small multiples.',
  },
  'bar-category-overflow': {
    catches: 'A bar chart has more categories than a reader can compare by length.',
    fix: 'Show the top categories and combine the rest, or present the numbers as a table.',
  },
  'line-x-not-temporal': {
    catches: 'A line is drawn over a nominal axis, asserting an order the data does not have.',
    fix: 'Sort the axis and declare it ordinal, or draw bars instead of a line.',
  },
  'duplicate-encoding': {
    catches: 'The same field is encoded on two channels.',
    fix: 'Encode the field once; the second channel repeats the same numbers and doubles the legend.',
  },
  'scatter-axis-not-quantitative': {
    catches: 'A scatter has an axis that is not quantitative.',
    fix: 'Use a bar for a categorical pair, or a heatmap for two categories and a measure.',
  },
  'measure-without-aggregate': {
    catches: 'Two rows land on the same bar (or the same point), so one number covers another.',
    fix: 'Aggregate the measure (SUM, AVG) or add the dimension that separates the rows.',
  },
  'print-relies-on-color': {
    catches: 'A print-theme chart distinguishes series by colour alone.',
    fix: 'Add a series or a shape encoding; print reproduces the luminance, not the hue.',
  },
  'tuple-columns-missing': {
    catches: 'The mark reads several numbers per row and was given fewer columns.',
    fix: 'Select the numbers the mark reads, in the order it reads them, and point `y` at all of them.',
  },
  'tuple-not-numeric': {
    catches: 'A mark that reads numbers per row was given columns that hold text.',
    fix: 'Point the encoding at the numeric columns; text in a distribution is a name match, not a meaning.',
  },
  'encoding-unsupported': {
    catches: 'The encoding cannot be drawn at all — a channel the mark needs is missing or mistyped.',
    fix: 'Read the message: it names the channel and the field, and that pair is what to change.',
  },
};

/** The repair sentence for a rule, total over the rule list. */
export function ruleKnowledge(rule: LintRule): RuleKnowledge {
  return RULE_KNOWLEDGE[rule];
}

/** One mark, as a consumer that must not import this package can hold it: strings only. */
export interface MarkKnowledgeEntry {
  readonly mark: ChartType;
  /** The question shape this mark answers. */
  readonly when: string;
  /** The failure it makes easy. */
  readonly pitfall: string;
  /** What it needs before it can draw: channels, tuple size, host registrations. */
  readonly needs: string;
}

/** One lint rule, likewise. */
export interface RuleKnowledgeEntry {
  readonly rule: LintRule;
  readonly catches: string;
  readonly fix: string;
}

/**
 * The knowledge layer as data, for a consumer that is not allowed to depend on this package.
 *
 * `README` of the knowledge pages and this function are two readers of one table; a server that wants
 * to answer "when should I use a boxplot" must not import `chart` (the MCP package is forbidden that
 * edge, because the server's bundle would then carry the renderer). It is handed this instead, and the
 * `needs` clause is derived by `needsClause` — the same function the generated pages use, so the two
 * answers to one question cannot diverge.
 *
 * The order is the contract's, not this file's: `SERIES_TYPES` and `LINT_RULES` decide it, so a member
 * added there appears here without an edit, and `gate:knowledge` notices if its paragraph did not.
 */
export function knowledgeTables(): { readonly marks: readonly MarkKnowledgeEntry[]; readonly rules: readonly RuleKnowledgeEntry[] } {
  return {
    marks: SERIES_TYPES.map((mark) => ({
      mark,
      when: MARK_CHOICE[mark].when,
      pitfall: MARK_CHOICE[mark].pitfall,
      needs: needsClause(describeMark(mark)),
    })),
    rules: LINT_RULES.map((rule) => ({ rule, catches: RULE_KNOWLEDGE[rule].catches, fix: RULE_KNOWLEDGE[rule].fix })),
  };
}
