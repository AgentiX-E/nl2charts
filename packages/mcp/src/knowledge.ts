/**
 * The knowledge layer, as two read-only tools.
 *
 * ## Why the tables arrive as an argument
 *
 * The sentences that say *when* to pick a mark and *what to do* about a lint rule live in
 * `@agentix-e/nl2charts-chart`, because `lint()` puts the repair on every issue it returns and a table
 * beside the code that fires it is the only place it cannot drift. This package may not depend on
 * `chart`: `PLT4` forbids the edge, and the reason is the bundle — a server whose import graph reached
 * the renderer would ship ECharts to answer a JSON-RPC call about SQL.
 *
 * So the tables are *injected*. `createMcpServer({ knowledge })` takes them, the host passes what
 * `chart`'s `knowledgeTables()` returns, and the dispatch reads the same value the tool list was built
 * from. That is the property `toolsFor` already enforces for `ask` and `graph`: a tool that is listed
 * and then fails on every call is a capability the server claimed and does not have, and a server with
 * no knowledge injected lists neither tool rather than listing one it cannot answer.
 *
 * ## Why two tools and not one
 *
 * A caller asks two different questions with two different vocabularies: "should this be a boxplot"
 * is about a picture, "what does `tuple-columns-missing` want me to change" is about a diagnostic it
 * was just handed. Folding them into one `explain(term)` tool would make the caller's first job
 * guessing which vocabulary a string belongs to.
 *
 * ## What these tools do not do
 *
 * They do not measure anything and they do not choose. Each returns the table's sentence verbatim, and
 * the assertion in `test/knowledge-tools.test.ts` is equality with the table rather than a `toContain`
 * — a tool that paraphrased would be a second answer to a question the code already answers, and the
 * paraphrase is the copy that goes stale.
 */
import type { ToolFailure } from './semantic.js';
import type { ToolDefinition } from './server.js';

/** One mark, as the host hands it over: the same shape `chart`'s `knowledgeTables()` returns. */
export interface MarkKnowledge {
  readonly mark: string;
  readonly when: string;
  readonly pitfall: string;
  readonly needs: string;
}

/** One lint rule, likewise. */
export interface RuleKnowledge {
  readonly rule: string;
  readonly catches: string;
  readonly fix: string;
}

/**
 * What the host injects.
 *
 * Both arrays, never one: `explain_mark` without rules and `explain_lint_rule` without marks would be
 * two options whose combination nobody can name, and the host that has one table has the other.
 */
export interface KnowledgeTables {
  readonly marks: readonly MarkKnowledge[];
  readonly rules: readonly RuleKnowledge[];
}

const INVALID = -32602;

export const MARK_TOOL: ToolDefinition = {
  name: 'explain_mark',
  description:
    'Say when a series type is the right picture, what it needs before it can draw, and the mistake it invites. Use it to choose between marks, not to spell one: an unknown name is refused rather than mapped to the nearest.',
  inputSchema: {
    type: 'object',
    properties: { mark: { type: 'string', description: 'A series type, as the contract spells it.' } },
    required: ['mark'],
    additionalProperties: false,
  },
};

export const RULE_TOOL: ToolDefinition = {
  name: 'explain_lint_rule',
  description:
    'Say what a lint rule caught and what to change about it. Use it with the `rule` field of an issue returned by a chart call; the answer is the same sentence the issue carries as `hint`.',
  inputSchema: {
    type: 'object',
    properties: { rule: { type: 'string', description: 'A lint rule id, as an issue spells it.' } },
    required: ['rule'],
    additionalProperties: false,
  },
};

/** The two tools, in the order the list should offer them. */
export const KNOWLEDGE_TOOLS: readonly ToolDefinition[] = [MARK_TOOL, RULE_TOOL];

/**
 * The tools this deployment can answer, derived from the tables it was given.
 *
 * A function rather than the constant, for the same reason `graphToolsFor` is one: the list and the
 * dispatcher must read one value, and a deployment that injected an empty table should say so at the
 * call rather than advertise a tool whose every answer is "unknown".
 */
export function knowledgeToolsFor(tables: KnowledgeTables): readonly ToolDefinition[] {
  return tables.marks.length === 0 && tables.rules.length === 0 ? [] : KNOWLEDGE_TOOLS;
}

/** `1 rule`, `2 rules`: a count in a message a person reads, spelled the way a person writes it. */
function countOf(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/** The string a caller passed, or a refusal naming the argument. */
function termOf(args: Record<string, unknown>, field: string, tool: string): string | ToolFailure {
  const value = args[field];
  if (typeof value !== 'string' || value === '') {
    return { code: INVALID, message: `${tool} requires a non-empty ${field} string` };
  }
  return value;
}

function isFailure(value: unknown): value is ToolFailure {
  return typeof value === 'object' && value !== null && 'code' in value && 'message' in value;
}

/**
 * One mark, verbatim.
 *
 * The refusal carries the whole set in `data.known` instead of guessing: "did you mean `bar`" is a
 * convenience on a twenty-two-member set, and a wrong guess costs a caller a second call with the
 * wrong name. A miss also states the count, because that is what turns "not found" into "this
 * deployment is running a different contract".
 */
export function explainMark(tables: KnowledgeTables, args: Record<string, unknown>): Record<string, unknown> | ToolFailure {
  const mark = termOf(args, 'mark', 'explain_mark');
  if (isFailure(mark)) return mark;
  const entry = tables.marks.find((candidate) => candidate.mark === mark);
  if (entry === undefined) {
    return {
      code: INVALID,
      message: `unknown mark "${mark}"; this deployment knows ${countOf(tables.marks.length, 'mark')}`,
      data: { known: tables.marks.map((candidate) => candidate.mark) },
    };
  }
  return { mark: entry.mark, when: entry.when, needs: entry.needs, pitfall: entry.pitfall };
}

/** One lint rule, verbatim. */
export function explainLintRule(tables: KnowledgeTables, args: Record<string, unknown>): Record<string, unknown> | ToolFailure {
  const rule = termOf(args, 'rule', 'explain_lint_rule');
  if (isFailure(rule)) return rule;
  const entry = tables.rules.find((candidate) => candidate.rule === rule);
  if (entry === undefined) {
    return {
      code: INVALID,
      message: `unknown lint rule "${rule}"; this deployment knows ${countOf(tables.rules.length, 'rule')}`,
      data: { known: tables.rules.map((candidate) => candidate.rule) },
    };
  }
  return { rule: entry.rule, catches: entry.catches, fix: entry.fix };
}
