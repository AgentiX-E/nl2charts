/**
 * The knowledge layer: three closed sets, one page each, and the gate that keeps them honest.
 *
 * These tests exist because the page is *generated*, and a generator can be wrong in two ways that
 * look identical from the outside: it can render the wrong table, and it can render the right table
 * into a file nobody regenerates. The first is caught here by comparing sections against the sets;
 * the second by comparing the committed files against a fresh render, which is the same comparison
 * `pnpm gate:knowledge` runs. Running it in the suite as well means a stale page fails `pnpm test`,
 * not only the gate — the two failures arrive at different times and one of them is too late.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ERROR_MAP, PRESENTATION_CODES } from '../packages/openui/src/index.js';
import {
  LINT_RULES,
  MARK_CHOICE,
  MARKS,
  RULE_KNOWLEDGE,
  knowledgeTables,
  lint,
  needsClause,
  ruleKnowledge,
  toChartIR,
} from '../packages/chart/src/index.js';
import { ERROR_CODES, SERIES_TYPES } from '../packages/spec/src/index.js';
import { PAGES, diffPages, renderPages, unexpectedPages } from '../tools/knowledge-docs.mjs';

const ROOT = join(new URL('..', import.meta.url).pathname);
const tables = {
  seriesTypes: SERIES_TYPES,
  marks: MARKS as unknown as Record<string, { channels: readonly string[]; tuple?: number; requiresGeo: boolean; requiresRenderItem: boolean }>,
  // The same binding the generator takes from `chart`'s build: a test that supplied its own clause
  // would pass while the page and the library said different things.
  needsClause: needsClause as unknown as (spec: { channels: readonly string[]; tuple?: number; requiresGeo: boolean; requiresRenderItem: boolean }) => string,
  markChoice: MARK_CHOICE,
  rules: LINT_RULES,
  ruleKnowledge: RULE_KNOWLEDGE,
  errorCodes: ERROR_CODES,
  errorMap: ERROR_MAP,
  presentationCodes: PRESENTATION_CODES,
};

/** Every `## \`key\`` heading on a page, in the order it appears. */
function sections(page: string): string[] {
  return [...page.matchAll(/^## `([^`]+)`$/gm)].map((match) => match[1] as string);
}

/** The first cell of every table row, which for these pages is the rule or the code. */
function rows(page: string): string[] {
  return [...page.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1] as string);
}

describe('the tables are total over the sets they describe', () => {
  it('describes every series type, in the contract’s own order', () => {
    expect(Object.keys(MARK_CHOICE)).toEqual([...SERIES_TYPES]);
  });

  it('describes every lint rule, in the list’s own order', () => {
    expect(Object.keys(RULE_KNOWLEDGE)).toEqual([...LINT_RULES]);
  });

  it('says something usable about each of them', () => {
    // Length is a proxy and it is the only one available: a sentence of nine characters cannot name
    // a mistake, and the failure mode this catches is a placeholder that was never filled in.
    for (const [name, choice] of Object.entries(MARK_CHOICE)) {
      expect(choice.when.length, `${name}.when`).toBeGreaterThan(30);
      expect(choice.pitfall.length, `${name}.pitfall`).toBeGreaterThan(30);
      expect(choice.when.endsWith('.'), `${name}.when ends with a period the page adds`).toBe(false);
    }
    for (const [rule, knowledge] of Object.entries(RULE_KNOWLEDGE)) {
      expect(knowledge.catches.length, `${rule}.catches`).toBeGreaterThan(20);
      expect(knowledge.fix.length, `${rule}.fix`).toBeGreaterThan(20);
      expect(knowledge.fix.endsWith('.'), `${rule}.fix is a sentence`).toBe(true);
    }
  });

  it('looks a rule up by name, and returns the row the lint issues carry', () => {
    expect(ruleKnowledge('empty-data')).toBe(RULE_KNOWLEDGE['empty-data']);
    expect(ruleKnowledge('encoding-unsupported').fix).toContain('names the channel');
  });
});

describe('the tables travel, for a consumer that may not import this package', () => {
  const tables = knowledgeTables();

  it('hands over every mark and every rule, in the sets’ own order', () => {
    expect(tables.marks.map((entry) => entry.mark)).toEqual([...SERIES_TYPES]);
    expect(tables.rules.map((entry) => entry.rule)).toEqual([...LINT_RULES]);
  });

  it('carries the sentences the tables hold, unchanged', () => {
    for (const entry of tables.marks) {
      expect(entry.when).toBe(MARK_CHOICE[entry.mark].when);
      expect(entry.pitfall).toBe(MARK_CHOICE[entry.mark].pitfall);
    }
    for (const entry of tables.rules) {
      expect(entry.catches).toBe(RULE_KNOWLEDGE[entry.rule].catches);
      expect(entry.fix).toBe(RULE_KNOWLEDGE[entry.rule].fix);
    }
  });

  it('derives what each mark needs through the one function the pages use too', () => {
    for (const entry of tables.marks) {
      expect(entry.needs).toBe(needsClause(MARKS[entry.mark]));
      expect(entry.needs.length).toBeGreaterThan(0);
    }
    // The tuple marks are where the clause earns its keep, and the exact spelling is asserted so a
    // second rendering cannot appear here without this failing.
    expect(tables.marks.find((entry) => entry.mark === 'boxplot')?.needs).toBe('`x`, `y`; five numbers per row');
  });

  it('is a plain snapshot rather than a live view of the objects', () => {
    // Structural, and it matters for the consumer: the MCP server compares and serialises these
    // entries, so a proxy or a getter would answer differently between the list and the answer.
    const first = knowledgeTables();
    expect(JSON.parse(JSON.stringify(first))).toEqual(JSON.parse(JSON.stringify(tables)));
    expect(Object.isFrozen(tables)).toBe(false);
  });
});

describe('every lint issue carries the repair sentence', () => {
  it('attaches the table’s sentence, not a copy of the message written beside the rule', () => {
    const ir = toChartIR('revenue by month', [{ month: '2024-01', revenue: 1 }]);
    const [issue] = lint({ ...ir, title: undefined, alt: undefined });
    expect(issue?.rule).toBe('missing-title');
    expect(issue?.hint).toBe(RULE_KNOWLEDGE['missing-title'].fix);
    // The message names the row; the hint names the change. They must not be the same string, or the
    // field would be a duplicate of one the issue already had.
    expect(issue?.hint).not.toBe(issue?.message);
  });

  it('gives every issue a hint from the same rule', () => {
    const ir = toChartIR('revenue by month', [{ month: '2024-01', revenue: 1 }]);
    const empty = lint({ ...ir, data: [] });
    expect(empty.length).toBeGreaterThan(0);
    for (const issue of empty) expect(issue.hint).toBe(RULE_KNOWLEDGE[issue.rule].fix);
  });
});

describe('the pages are the sets, rendered', () => {
  const pages = renderPages(tables);

  it('renders one section per series type, in the contract’s order', () => {
    expect(sections(pages['marks.md'] as string)).toEqual([...SERIES_TYPES]);
  });

  it('renders one row per rule and per code', () => {
    expect(rows(pages['lint-rules.md'] as string)).toEqual([...LINT_RULES]);
    expect(rows(pages['errors.md'] as string)).toEqual([...ERROR_CODES, ...PRESENTATION_CODES]);
  });

  it('states the counts it was rendered from', () => {
    const readme = pages['README.md'] as string;
    expect(readme).toContain(`| ${String(SERIES_TYPES.length)} |`);
    expect(readme).toContain(`| ${String(LINT_RULES.length)} |`);
    expect(readme).toContain(`| ${String(ERROR_CODES.length)} product codes, ${String(PRESENTATION_CODES.length)} presentation codes |`);
    expect(readme).toContain(
      `${String(SERIES_TYPES.length)} + ${String(LINT_RULES.length)} + ${String(ERROR_CODES.length)} + this page = `
      + `${String(SERIES_TYPES.length + LINT_RULES.length + ERROR_CODES.length + 1)} documents`,
    );
  });

  it('derives what a mark needs from its spec rather than restating it', () => {
    // Through the generator's table, which is `chart`'s own function: the assertion moved here with
    // the implementation, so this test now fails if the page and the library disagree about a spec.
    expect(tables.needsClause(tables.marks.boxplot!)).toContain('five numbers per row');
    expect(tables.needsClause(tables.marks.map!)).toContain('registerMap');
    expect(tables.needsClause(tables.marks.custom!)).toContain('renderItem');
    expect(tables.needsClause(tables.marks.bar!)).toBe('`x`, `y`, `series`');
    // A tuple mark says its size; a plain one must not invent a count.
    expect(tables.needsClause(tables.marks.line!)).not.toContain('numbers per row');
  });

  it('quotes the host-facing map instead of writing a second error table', () => {
    const page = pages['errors.md'] as string;
    for (const code of ERROR_CODES) {
      expect(page).toContain(`| \`${code}\` | ${ERROR_MAP[code].message} | ${ERROR_MAP[code].repair} |`);
    }
    expect(page).toContain(`| ${ERROR_MAP.NL2C_E_TIMEOUT.retryable ? 'yes' : 'no'} |`);
  });
});

describe('the gate refuses a page that disagrees with the tables', () => {
  const pages = renderPages(tables);
  const disk = (name: string): string => readFileSync(join(ROOT, 'docs', 'knowledge', name), 'utf8');

  it('accepts the committed pages, which is the same check CI runs', () => {
    expect(diffPages(pages, disk)).toEqual([]);
  });

  it('names the line when a page is edited by hand', () => {
    const edited = (pages['marks.md'] as string).replace('the slope is the message', 'the slope is nice');
    const issues = diffPages(pages, (name) => (name === 'marks.md' ? edited : disk(name)));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^marks\.md: the committed page differs from the tables at line \d+/);
    expect(issues[0]).toContain('the slope is nice');
  });

  it('refuses a page that is missing rather than treating absence as agreement', () => {
    const issues = diffPages(pages, (name) => {
      if (name === 'errors.md') throw new Error('ENOENT');
      return disk(name);
    });
    expect(issues).toEqual(['errors.md: missing; run `pnpm docs:knowledge`']);
  });

  it('refuses a file no table generates, and accepts the four it does', () => {
    expect(unexpectedPages(readdirSync(join(ROOT, 'docs', 'knowledge')))).toEqual([]);
    expect(unexpectedPages(['marks.md', 'stale.md'])).toEqual(['docs/knowledge/stale.md: no table generates this page']);
  });

  it('generates exactly the four pages the index lists', () => {
    expect([...PAGES].sort()).toEqual(['README.md', 'errors.md', 'lint-rules.md', 'marks.md']);
    expect(Object.keys(pages).sort()).toEqual([...PAGES].sort());
  });
});
