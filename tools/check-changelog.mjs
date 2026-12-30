#!/usr/bin/env node
/**
 * Does the changelog cover every round the record names?
 *
 * `CHANGELOG.md` is the release note a user reads, and its `## Unreleased` section stopped at
 * round 357 while ninety-five more rounds were recorded in `docs/benchmarks.md` and the design
 * documents. Nothing noticed, because the two documents were never compared: a release note that
 * silently stops is worse than an empty one, since it reads as the whole history.
 *
 * This gate compares the two directions. Every round between the changelog's first unreleased
 * round and the newest round named by the record must have an entry, the entries must run newest
 * first, and each entry must say something under its heading. Rounds cited from a range header
 * (`### Kind (rounds 331-332) - ...`) count for every round in the range.
 *
 * Usage: node tools/check-changelog.mjs [--self-test]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');

/**
 * The first round the `## Unreleased` section has to carry.
 *
 * Rounds before it live in the `## 1.0.0` section, which narrates the pre-release history instead
 * of numbering it; a floor rather than the first entry means deleting the oldest entry is caught.
 */
export const FIRST_UNRELEASED_ROUND = 245;

/** One round-headed entry of the `## Unreleased` section, in source order. */
export function parseEntries(markdown) {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === '## Unreleased');
  if (start < 0) return [];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  const entries = [];
  for (let i = start + 1; i < end; i += 1) {
    const match = /^###\s+.*?\(rounds?\s+(\d+)(?:\s*[–—-]\s*(\d+))?[^)]*\)/.exec(lines[i]);
    if (match === null) continue;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (to < from) throw new Error(`entry at line ${String(i + 1)} has a reversed round range`);
    let body = false;
    for (let j = i + 1; j < end; j += 1) {
      if (lines[j].startsWith('### ') || lines[j].startsWith('## ')) break;
      if (lines[j].trim() !== '') {
        body = true;
        break;
      }
    }
    entries.push({ line: i + 1, from, to, header: lines[i], hasBody: body });
  }
  return entries;
}

/** The newest round named by `docs/benchmarks.md` and `docs/design/*.md`. */
export function recordedRounds(root) {
  const rounds = [];
  const benchmarks = join(root, 'docs', 'benchmarks.md');
  if (existsSync(benchmarks)) {
    const text = readFileSync(benchmarks, 'utf8');
    for (const match of text.matchAll(/^## Round (\d+)/gm)) rounds.push(Number(match[1]));
  }
  const designs = join(root, 'docs', 'design');
  if (existsSync(designs)) {
    for (const name of readdirSync(designs)) {
      if (!name.endsWith('.md')) continue;
      const text = readFileSync(join(designs, name), 'utf8');
      for (const match of text.matchAll(/^#{2,3} .*?\(round (\d+)\)/gm)) rounds.push(Number(match[1]));
    }
  }
  return rounds;
}

/** Every rule violation as a readable sentence; an empty array means the changelog covers the record. */
export function audit(markdown, latestRound) {
  const issues = [];
  const entries = parseEntries(markdown);
  if (entries.length === 0) return ['CHG1: no round-headed entries under ## Unreleased'];
  for (let i = 0; i + 1 < entries.length; i += 1) {
    if (entries[i + 1].to > entries[i].from) {
      issues.push(
        `CHG2: entry at line ${String(entries[i + 1].line)} (round ${String(entries[i + 1].from)}) follows round ${String(
          entries[i].from,
        )} - newest first`,
      );
    }
  }
  const covered = new Set();
  for (const entry of entries) {
    for (let round = entry.from; round <= entry.to; round += 1) covered.add(round);
  }
  const highest = Math.max(...covered);
  const top = Math.max(highest, latestRound);
  const missing = [];
  for (let round = FIRST_UNRELEASED_ROUND; round <= top; round += 1) {
    if (!covered.has(round)) missing.push(round);
  }
  if (missing.length > 0) {
    const shown = missing.slice(0, 12).join(', ');
    issues.push(`CHG3: ${String(missing.length)} round(s) without a changelog entry: ${shown}${missing.length > 12 ? ', ...' : ''}`);
  }
  if (highest < latestRound) {
    issues.push(`CHG4: changelog stops at round ${String(highest)} while the record reaches round ${String(latestRound)}`);
  }
  for (const entry of entries) {
    if (!entry.hasBody) issues.push(`CHG5: entry at line ${String(entry.line)} (round ${String(entry.from)}) has no body`);
  }
  return issues;
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'check-changelog-'));
  try {
    const head = '# Changelog\n\n## Unreleased\n\n';
    const entry = (round, body = 'Something measured.') =>
      `### Added (round ${String(round)}) - a phrase\n\n${body}\n\n`;
    // A contiguous section passes.
    const ok = audit(head + entry(246) + entry(245) + '## 1.0.0\n', 246);
    if (ok.length !== 0) throw new Error(`expected a contiguous section to pass, got ${JSON.stringify(ok)}`);
    // A gap fails and names the missing round.
    const gap = audit(head + entry(247) + entry(245) + '## 1.0.0\n', 247);
    if (!gap.some((line) => line.startsWith('CHG3') && line.includes('246'))) {
      throw new Error(`expected the gap at 246 to be named, got ${JSON.stringify(gap)}`);
    }
    // Out of order fails.
    const order = audit(head + entry(245) + entry(246) + '## 1.0.0\n', 246);
    if (!order.some((line) => line.startsWith('CHG2'))) throw new Error('expected reverse order to fail');
    // A round range covers both ends.
    const range = audit(
      `${head}### Measured (rounds 245-246) - a pair\n\nCovered.\n\n## 1.0.0\n`,
      246,
    );
    if (range.length !== 0) throw new Error(`expected a range entry to cover both rounds, got ${JSON.stringify(range)}`);
    // A documented round newer than the changelog fails.
    const behind = audit(head + entry(245) + '## 1.0.0\n', 246);
    if (!behind.some((line) => line.startsWith('CHG4'))) throw new Error('expected CHG4 for a stale changelog');
    // An entry with no body fails.
    const empty = audit(`${head}### Added (round 245) - a phrase\n\n### Added (round 244) - x\n\nBody.\n\n## 1.0.0\n`, 245);
    if (!empty.some((line) => line.startsWith('CHG5'))) throw new Error('expected CHG5 for an empty entry');
    // The record reader finds the newest round in benchmarks and design documents.
    const docs = join(root, 'docs', 'design');
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(root, 'docs', 'benchmarks.md'), '## Round 10 - a\n\n## Round 12 - b\n');
    writeFileSync(join(docs, 'semantic.md'), '## A heading (round 14)\n');
    const recorded = recordedRounds(root);
    if (Math.max(...recorded) !== 14) throw new Error(`expected the record to reach 14, got ${recorded.join(',')}`);
    console.log('check-changelog: self-test passed');
    return 0;
  } catch (error) {
    console.error(`check-changelog self-test failed: ${String(error)}`);
    return 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2), root = ROOT) {
  if (argv.includes('--self-test')) return selfTest();
  if (argv.length > 0) throw new Error(`unrecognized argument ${argv[0]}: this tool takes --self-test or no arguments`);
  const markdown = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const latestRound = Math.max(...recordedRounds(root));
  const issues = audit(markdown, latestRound);
  for (const issue of issues) console.error(issue);
  const entries = parseEntries(markdown);
  console.log(
    `check-changelog: ${String(entries.length)} entries, record at round ${String(latestRound)}, ${
      issues.length === 0 ? 'every round from 245 is covered' : `${String(issues.length)} issue(s)`
    }`,
  );
  return issues.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  process.exitCode = main();
}
