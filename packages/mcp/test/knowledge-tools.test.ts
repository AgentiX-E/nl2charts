/**
 * The knowledge layer's two tools: injected, listed only when injected, and answered verbatim.
 *
 * ## The three claims
 *
 * 1. **A server without the tables lists neither tool.** That is the rule `ask` and `graph` already
 *    follow, and it is the one that keeps `tools/list` honest: a client reads the list to decide what
 *    it may call, so a tool listed and then failing on every call is a capability the server claimed
 *    and does not have.
 * 2. **An answer is the table, not a paraphrase of it.** The assertion is equality. A tool that
 *    rewrote a sentence would be a second answer to a question `chart` already answers, and the
 *    rewrite is the copy that goes stale when the table changes.
 * 3. **A miss names the whole set.** "unknown mark" costs a caller a second call with a wrong word;
 *    the set is one field and it is the answer to "what could I have meant".
 *
 * The tables are built here from literal objects rather than imported from `chart`: this package may
 * not depend on `chart` (PLT4), and a test that reached around the rule would be proving the rule
 * does not matter. What the *wiring* between the two looks like is `packages/cli`, which is allowed
 * both and asserts the same sentences end to end.
 */
import { describe, expect, it } from 'vitest';
import { createRunner } from '@agentix-e/nl2charts-core';
import { createSqliteEngine } from '@agentix-e/nl2charts-node';
import { KNOWLEDGE_TOOLS, MARK_TOOL, RULE_TOOL, createMcpServer, explainLintRule, explainMark, knowledgeToolsFor } from '../src/index.js';
import type { KnowledgeTables } from '../src/index.js';

const TABLES: KnowledgeTables = {
  marks: [
    {
      mark: 'bar',
      when: 'compare one measure across a set of categories',
      needs: '`x`, `y`, `series`',
      pitfall: 'more than about thirty categories',
    },
    {
      mark: 'boxplot',
      when: 'show a distribution as its five numbers per group',
      needs: '`x`, `y`; five numbers per row',
      pitfall: 'a table with one measure per row',
    },
  ],
  rules: [
    {
      rule: 'tuple-columns-missing',
      catches: 'the mark reads several numbers per row and was given fewer columns',
      fix: 'select the numbers the mark reads, in the order it reads them',
    },
  ],
};

/** A server over a real SQLite: the knowledge tools need no engine, but the server needs a runner. */
async function server(knowledge: KnowledgeTables | undefined) {
  const engine = await createSqliteEngine({ path: ':memory:', readOnly: false });
  const runner = createRunner({ engine });
  const target = createMcpServer({ runner, ...(knowledge === undefined ? {} : { knowledge }) });
  return {
    target,
    async close() { await engine.close(); },
  };
}

/** One `tools/call`, answered as the transport would answer it. */
async function call(target: ReturnType<typeof createMcpServer>, name: string, args: Record<string, unknown>) {
  const response = await target.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const result = response?.result as { content: { text: string }[] } | undefined;
  return {
    error: response?.error,
    payload: result === undefined ? undefined : JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>,
  };
}

describe('a tool is listed only when it can be answered', () => {
  it('lists neither knowledge tool when nothing was injected', async () => {
    const { target, close } = await server(undefined);
    try {
      expect(target.tools.map((tool) => tool.name)).toEqual(['run_sql', 'engine_info', 'query_metric', 'explain_metric', 'describe_model']);
      // And a client that calls one anyway gets a named refusal rather than `unknown tool`, which
      // would read as "this server never had the capability".
      const { error } = await call(target, 'explain_mark', { mark: 'bar' });
      expect(error?.message).toBe('explain_mark requires injected knowledge tables');
    } finally {
      await close();
    }
  });

  it('lists both when both tables arrived, and refuses neither', async () => {
    const { target, close } = await server(TABLES);
    try {
      expect(target.tools.map((tool) => tool.name)).toEqual([
        'run_sql',
        'engine_info',
        'query_metric',
        'explain_metric',
        'describe_model',
        'explain_mark',
        'explain_lint_rule',
      ]);
    } finally {
      await close();
    }
  });

  it('lists nothing from an empty injection, rather than two tools with no answers', async () => {
    // A deployment whose tables failed to load should say so by omission: two tools that answer
    // "unknown mark" to every question are worse than absent, because the client will keep calling.
    expect(knowledgeToolsFor({ marks: [], rules: [] })).toEqual([]);
    expect(knowledgeToolsFor(TABLES).map((tool) => tool.name)).toEqual(['explain_mark', 'explain_lint_rule']);
  });

  it('names the tools and their arguments in the schema a client reads', () => {
    expect(KNOWLEDGE_TOOLS).toEqual([MARK_TOOL, RULE_TOOL]);
    expect(MARK_TOOL.inputSchema).toMatchObject({ required: ['mark'], additionalProperties: false });
    expect(RULE_TOOL.inputSchema).toMatchObject({ required: ['rule'], additionalProperties: false });
    // A tool that accepted anything would answer a call with no argument and one with the wrong one
    // identically, which is the shape that hides a client's bug.
    expect(MARK_TOOL.description).toContain('refused rather than mapped to the nearest');
  });
});

describe('an answer is the table', () => {
  it('returns the mark entry field for field', async () => {
    const { target, close } = await server(TABLES);
    try {
      const { payload } = await call(target, 'explain_mark', { mark: 'boxplot' });
      expect(payload).toEqual(TABLES.marks[1]);
    } finally {
      await close();
    }
  });

  it('returns the rule entry field for field', async () => {
    const { target, close } = await server(TABLES);
    try {
      const { payload } = await call(target, 'explain_lint_rule', { rule: 'tuple-columns-missing' });
      expect(payload).toEqual(TABLES.rules[0]);
    } finally {
      await close();
    }
  });

  it('refuses an empty or missing argument without looking the empty string up', () => {
    // `''` would otherwise be a lookup that finds nothing and then reports "unknown mark """, which
    // reads like the table's fault rather than the call's.
    expect(explainMark(TABLES, {})).toMatchObject({ code: -32602, message: 'explain_mark requires a non-empty mark string' });
    expect(explainMark(TABLES, { mark: '' })).toMatchObject({ code: -32602 });
    expect(explainMark(TABLES, { mark: 7 })).toMatchObject({ code: -32602 });
    expect(explainLintRule(TABLES, { rule: null })).toMatchObject({ code: -32602, message: 'explain_lint_rule requires a non-empty rule string' });
  });
});

describe('a miss names the set it missed', () => {
  it('reports the count and every known name for a mark', () => {
    const answer = explainMark(TABLES, { mark: 'boxplt' });
    expect(answer).toEqual({
      code: -32602,
      message: 'unknown mark "boxplt"; this deployment knows 2 marks',
      data: { known: ['bar', 'boxplot'] },
    });
  });

  it('does the same for a rule, which is a different closed set with a different count', async () => {
    const { target, close } = await server(TABLES);
    try {
      const { error } = await call(target, 'explain_lint_rule', { rule: 'tuple-column-missing' });
      expect(error?.message).toBe('unknown lint rule "tuple-column-missing"; this deployment knows 1 rule');
      expect(error?.data).toEqual({ known: ['tuple-columns-missing'] });
    } finally {
      await close();
    }
  });
});
