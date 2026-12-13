#!/usr/bin/env node
/**
 * The knowledge pages, generated from the tables that own the facts.
 *
 * ## Why generated rather than written
 *
 * The repository has three closed sets — 22 series types, 15 lint rules, 15 error codes — and every
 * page that described them by hand has drifted: the README listed 45 of 72 guides for twenty-five
 * rounds while every uniqueness assertion passed. A page generated from the set itself cannot drift,
 * because the only way to change the page is to change the set.
 *
 * The generator is also the gate. `--check` re-renders every page in memory and compares it with the
 * file on disk, so a hand edit, a stale page, or a table entry nobody re-rendered is a red build
 * rather than a page that reads correctly and is wrong. `--write` is the fix, and it is idempotent:
 * running it twice produces the same bytes.
 *
 * ## What the readings are
 *
 * Three numbers, each read from the code that owns it: the marks come from `SERIES_TYPES` (and their
 * needs from `MARKS`), the rules from `LINT_RULES`, the codes from `ERROR_CODES`. The pages state
 * those numbers because a reader wants them; the gate compares the *keys*, in both directions, so a
 * paragraph for a mark that no longer exists fails as loudly as a mark with no paragraph.
 *
 *   node tools/knowledge-docs.mjs             # check the committed pages against the tables
 *   node tools/knowledge-docs.mjs --write      # regenerate them
 *   node tools/knowledge-docs.mjs --self-test  # tamper with a render; every tamper must be refused
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertBuilt } from './stale-build.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const DIR = 'docs/knowledge';

/** The four pages, in the order the index lists them. */
export const PAGES = ['README.md', 'marks.md', 'lint-rules.md', 'errors.md'];

const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** A sentence that ends with a period even if the table omitted it. */
function sentence(text) {
  return text.endsWith('.') ? text : `${text}.`;
}

/**
 * `three`, not `3`, inside a sentence.
 *
 * Only the small numbers a clause spells out — "five numbers per row" reads as prose and "5 numbers
 * per row" reads as a table cell. The counts in the headings stay digits: a reader scanning 22 of
 * them does not want to spell it.
 */
function countWord(count) {
  return NUMBERS[count] ?? String(count);
}

/**
 * What a mark takes to draw, as one clause.
 *
 * Derived from `MarkSpec` rather than written beside it: a sentence that says "five numbers per row"
 * next to a `tuple: 5` is two answers to one question, and the one a reader checks is never the one
 * the compiler uses.
 */
export function needsClause(spec) {
  const parts = [spec.channels.map((channel) => `\`${channel}\``).join(', ')];
  if (spec.tuple !== undefined) parts.push(`${countWord(spec.tuple)} numbers per row`);
  if (spec.requiresGeo) parts.push('a map the host registered with `registerMap`');
  if (spec.requiresRenderItem) parts.push('a `renderItem` function');
  return parts.join('; ');
}

/** The overview: what the layer is, what is in it, and what keeps it true. */
export function renderReadme(tables) {
  const marks = tables.seriesTypes.length;
  const rules = tables.rules.length;
  const codes = tables.errorCodes.length;
  const presentation = tables.presentationCodes.length;
  return `# The knowledge layer

Three closed sets decide what this product can draw, what it will warn about, and how it fails. Each
one is enforced by code — an unknown member is a parse error, not a warning — and each one is
described here, in the words a caller needs to *choose* a member rather than only to spell it.

The pages are generated from the sets themselves. Nothing on them is written by hand, and nothing on
them can drift: \`pnpm gate:knowledge\` re-renders every page from the code and refuses a diff, so a
mark added to the contract without a paragraph, or a paragraph left behind by a rule that was
removed, is a red build. The counts below are read from the same place.

| Page | Answers | Entries |
|---|---|---|
| [marks.md](marks.md) | when to choose each series type, what it needs, and the mistake it invites | ${marks} |
| [lint-rules.md](lint-rules.md) | what each lint rule catches and how to repair it | ${rules} |
| [errors.md](errors.md) | what each error code means, what to do, and whether a retry can help | ${codes} product codes, ${presentation} presentation codes |

**${marks} + ${rules} + ${codes} + this page = ${marks + rules + codes + 1} documents**, which is the count
this project's plan states. It is written as arithmetic rather than as a number because it has been
quoted for several rounds with nothing checking it: the generator now reads all three counts from the
closed sets, so the sentence cannot survive a set that changed.

## How to use it

- **Choosing a picture.** Read [marks.md](marks.md) for the question shape a mark answers. The
  contract's own list is \`SERIES_TYPES\`, and \`MARKS\` in the chart package says what each one needs;
  this page is the *when*, which is the half no type can express.
- **Repairing a diagnostic.** A lint issue carries a \`hint\` field, and that string is the one in
  [lint-rules.md](lint-rules.md). A host that shows the issue can show the repair without knowing this
  directory exists.
- **Branching on a failure.** [errors.md](errors.md) is a projection of the host-facing map in the
  \`openui\` package, which is exhaustive over every code under test. The code is the contract; the
  sentence is what to say.

## What is deliberately not here

No measured number. A sentence like "preferred on 61% of rows" would be a reading with no stated
split, model or corpus, and the readings that do have a coordinate live in
[the benchmark register](../benchmarks.md). No severity per rule: severity is decided where the rule
fires, and a table beside it would be a second opinion about the same issue. No wording that reaches a
model: the strings a measured prompt sends live with the arm that measured them.
`;
}

/** One section per series type, in the contract's order. */
export function renderMarks(tables) {
  const sections = tables.seriesTypes.map((name) => {
    const spec = tables.marks[name];
    const choice = tables.markChoice[name];
    return `## \`${name}\`

**Choose it when** — ${sentence(choice.when)}

**What it needs** — ${needsClause(spec)}.

**The mistake it invites** — ${sentence(choice.pitfall)}
`;
  });
  return `# The ${String(tables.seriesTypes.length)} series types

\`SERIES_TYPES\` is closed on purpose: a mark it does not carry fails at parse time rather than
degrading into a bar. Closing the list answers *may I*, and not *should I* — this page answers the
second question, one section per member, in the contract's order.

Every section has three lines, and they come from three places. **Choose it when** is
\`MARK_CHOICE\`'s sentence, the one thing no type system can express. **What it needs** is derived
from \`MARKS\` — the channels the compiler reads, the numbers per row a tuple mark consumes, and
whether it needs a registered map or a \`renderItem\` function. **The mistake it invites** names the
lint rule that fires when a plausible-looking chart is the wrong one.

${sections.join('\n')}`;
}

/** The rule table: what each rule catches and the repair `lint()` attaches to every issue. */
export function renderRules(tables) {
  const rows = tables.rules.map((rule) => {
    const knowledge = tables.ruleKnowledge[rule];
    return `| \`${rule}\` | ${knowledge.catches} | ${knowledge.fix} |`;
  });
  return `# The ${String(tables.rules.length)} lint rules

\`lint()\` returns issues, and an issue is three facts plus a fourth: the rule, the severity, the
message — which names the row that broke it — and the **hint**, which names the change. The hint is
not documentation that lives near the code: it comes from \`RULE_KNOWLEDGE\`, a table total over
\`LINT_RULES\`, so a rule added without a repair sentence does not compile. A host that renders an
issue already carries the repair, whether or not it has read this page.

Severity is decided where each rule fires and is not repeated here, because the same rule can be
raised at different weights by different branches, and a table beside it would be a second answer to
a question the code already answers.

| Rule | What it catches | How to fix it |
|---|---|---|
${rows.join('\n')}

An issue carries a severity, and \`isRenderable\` is false as soon as one \`error\` appears. Which rules
are errors is decided at the throw site and deliberately not repeated here — \`pie-negative-value\` and
\`scatter-axis-not-quantitative\` refuse the chart, while \`pie-slice-overflow\` and \`series-overflow\`
only advise — so read \`severity\` on the issue rather than on this page.
`;
}

/** Both error tables: the product's fifteen codes, then the host's three. */
export function renderErrors(tables) {
  const row = (code) => {
    const mapping = tables.errorMap[code];
    return `| \`${code}\` | ${mapping.message} | ${mapping.repair} | ${mapping.retryable ? 'yes' : 'no'} |`;
  };
  const product = tables.errorCodes.map(row).join('\n');
  const presentation = tables.presentationCodes.map(row).join('\n');
  return `# The ${String(tables.errorCodes.length)} error codes

A failure this product raises is one object: a code from a closed set, a message, and optional
details. The code is what a caller branches on; the sentence is what a person reads. Both are already
in the library — \`openui\`'s \`ERROR_MAP\` is exhaustive over this set and a test refuses a code that
nobody translated — so this page is a projection of that map rather than a second copy of it. Editing
a sentence here has no effect; edit the map, then run \`pnpm docs:knowledge\`.

**Retry** answers one question: may the identical request succeed later? A timeout or an unreachable
endpoint may; a refused statement will not, and retrying it spends the caller's budget to learn
nothing.

| Code | What happened | What to do | Retry the same request? |
|---|---|---|---|
${product}

## Presentation codes

Three more codes exist only at the host boundary, where a program becomes a surface. They are in the
same namespace so a client can branch on one alphabet, and they are not product failures: the
pipeline succeeded and the projection did not.

| Code | What happened | What to do | Retry the same request? |
|---|---|---|---|
${presentation}
`;
}

/** Every page, keyed by file name. */
export function renderPages(tables) {
  return {
    'README.md': renderReadme(tables),
    'marks.md': renderMarks(tables),
    'lint-rules.md': renderRules(tables),
    'errors.md': renderErrors(tables),
  };
}

/**
 * The pages that disagree with what a reader returns, as printable issues.
 *
 * The reader is an argument so the self-test can drive the comparison with tampered content: a
 * comparison that can only be exercised by editing the tree is a comparison nobody exercises. It may
 * throw, which is the missing-file case — `docs/knowledge/errors.md` deleted is the same class of
 * drift as a paragraph that no longer matches, and both must be refused.
 */
export function diffPages(pages, read) {
  const issues = [];
  for (const name of PAGES) {
    let actual;
    try {
      actual = read(name);
    } catch {
      issues.push(`${name}: missing; run \`pnpm docs:knowledge\``);
      continue;
    }
    if (actual === pages[name]) continue;
    const expectedLines = pages[name].split('\n');
    const actualLines = actual.split('\n');
    const at = expectedLines.findIndex((line, index) => line !== actualLines[index]);
    const line = at === -1 ? Math.min(expectedLines.length, actualLines.length) : at;
    issues.push(
      `${name}: the committed page differs from the tables at line ${line + 1} — `
      + `expected ${JSON.stringify(expectedLines[line] ?? '<end of page>')}, `
      + `found ${JSON.stringify(actualLines[line] ?? '<end of page>')}`,
    );
  }
  return issues;
}

/**
 * Files in the directory that no table generates.
 *
 * The other direction of the same claim. A page describing a rule that was deleted is caught by the
 * comparison above; a *page nobody generates* is caught only by looking at the directory, and it is
 * the shape a rename leaves behind.
 */
export function unexpectedPages(files) {
  return files.filter((name) => !PAGES.includes(name)).map((name) => `${DIR}/${name}: no table generates this page`);
}

async function load() {
  const spec = await import(pathToFileURL(join(ROOT, 'packages/spec/dist/index.js')).href);
  const chart = await import(pathToFileURL(join(ROOT, 'packages/chart/dist/index.js')).href);
  const openui = await import(pathToFileURL(join(ROOT, 'packages/openui/dist/index.js')).href);
  return {
    seriesTypes: spec.SERIES_TYPES,
    marks: chart.MARKS,
    markChoice: chart.MARK_CHOICE,
    rules: chart.LINT_RULES,
    ruleKnowledge: chart.RULE_KNOWLEDGE,
    errorCodes: spec.ERROR_CODES,
    errorMap: openui.ERROR_MAP,
    presentationCodes: openui.PRESENTATION_CODES,
  };
}

/**
 * A page with one `## \`name\`` section removed.
 *
 * Split rather than a regular expression: an escaping mistake in a hand-built pattern turns a
 * mutation into a no-op, and a no-op mutation is a self-test that passes by testing nothing.
 */
function withoutSection(page, heading) {
  const parts = page.split('\n## ');
  const kept = parts.filter((part, index) => index === 0 || !part.startsWith(`\`${heading}\``));
  return kept.join('\n## ');
}

/** A page with one table row removed, matched by its first cell. */
function withoutRow(page, cell) {
  return page
    .split('\n')
    .filter((line) => !line.startsWith(`| \`${cell}\``))
    .join('\n');
}

/** Stands in for a page the mutation deletes, so the reader throws exactly as a missing file does. */
const GONE = Symbol('gone');

/**
 * The self-test's mutations, as page contents that must be refused.
 *
 * Each is wrong in a way a reader would not notice: a dropped section, a stale section, a count that
 * no longer matches the set, a reworded repair, a removed row, a flipped retry flag, a deleted page,
 * a lost newline and a paragraph edited in passing. Every mutation must *change* its page — a
 * mutation that changes nothing tests nothing — and the untouched render must be accepted, because a
 * gate that refuses everything proves nothing.
 */
function tampered(pages) {
  const marks = pages['marks.md'];
  const errors = pages['errors.md'];
  const rules = pages['lint-rules.md'];
  return [
    ['a mark section removed', { 'marks.md': withoutSection(marks, 'boxplot') }],
    ['a stale mark section added', { 'marks.md': `${marks}\n## \`waterfall\`\n\n**Choose it when** never.\n` }],
    ['a count in the index changed', { 'README.md': pages['README.md'].replace('| 22 |', '| 23 |') }],
    ['a repair reworded', { 'lint-rules.md': rules.replace('Aggregate the small slices into one "other" slice', 'Fold the extras in') }],
    ['a rule row removed', { 'lint-rules.md': withoutRow(rules, 'series-overflow') }],
    ['an error row removed', { 'errors.md': withoutRow(errors, 'NL2C_E_TIMEOUT') }],
    ['a retry flag flipped', { 'errors.md': errors.replace('| no |', '| yes |') }],
    ['a page deleted', { 'errors.md': GONE }],
    ['a trailing newline removed', { 'marks.md': marks.replace(/\n$/, '') }],
    ['a paragraph reworded', { 'marks.md': marks.replace('the slope is the message', 'the slope is nice') }],
  ];
}

async function main(argv) {
  await assertBuilt(ROOT, ['spec', 'chart', 'openui']);
  const tables = await load();
  const pages = renderPages(tables);
  const read = (name) => readFileSync(join(ROOT, DIR, name), 'utf8');

  if (argv.includes('--write')) {
    for (const name of Object.keys(pages)) writeFileSync(join(ROOT, DIR, name), pages[name]);
    console.log(`wrote ${String(Object.keys(pages).length)} pages to ${DIR}`);
    return;
  }

  if (argv.includes('--self-test')) {
    const clean = diffPages(pages, (name) => pages[name]);
    if (clean.length > 0) {
      console.error(`the untouched render must be accepted, and it is not: ${clean.join('; ')}`);
      process.exit(1);
    }
    if (unexpectedPages([]).length > 0) {
      console.error('unexpectedPages reported something for an empty listing');
      process.exit(1);
    }
    let refused = 0;
    for (const [what, overrides] of tampered(pages)) {
      const changed = Object.keys(overrides).some((name) => overrides[name] !== pages[name]);
      if (!changed) {
        console.error(`NO-OP MUTATION: ${what}`);
        process.exit(1);
      }
      const read = (name) => {
        const value = overrides[name] ?? pages[name];
        if (value === GONE) throw new Error('gone');
        return value;
      };
      const issues = diffPages(pages, read);
      if (issues.length === 0) {
        console.error(`NOT REFUSED: ${what}`);
        process.exit(1);
      }
      refused += 1;
    }
    const stray = unexpectedPages(['stale.md']);
    if (stray.length !== 1) {
      console.error('unexpectedPages did not refuse a page no table generates');
      process.exit(1);
    }
    console.log(`self-test: ${String(refused)} tampered renders refused, the untouched one accepted`);
    return;
  }

  const issues = [...diffPages(pages, read), ...unexpectedPages(readdirSync(join(ROOT, DIR)))];
  if (issues.length > 0) {
    for (const issue of issues) console.error(issue);
    console.error('the knowledge pages are generated: run `pnpm docs:knowledge` and commit the result');
    process.exit(1);
  }
  const counts = `${String(tables.seriesTypes.length)} marks, ${String(tables.rules.length)} rules, `
    + `${String(tables.errorCodes.length)} codes (+${String(tables.presentationCodes.length)} presentation)`;
  console.log(`knowledge: ${String(PAGES.length)} pages agree with ${counts}`);
}

const invoked = process.argv[1] ?? '';
if (invoked.endsWith('knowledge-docs.mjs')) {
  await main(process.argv.slice(2));
}
