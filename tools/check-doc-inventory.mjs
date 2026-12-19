#!/usr/bin/env node
/**
 * The package inventory the user-facing documents promise.
 *
 * Every publishable package in `packages/*` is part of the product surface, and the external
 * documents are where a user learns which packages exist: README capability table, USAGE table,
 * OIDC release guide, the homepage package table and `site/llms.txt`. When a package was added
 * and only some of those documents were updated, the site still advertised eight packages while
 * the workspace built ten, and the release guide listed eight trusted-publisher entries — so a
 * reader following it would leave two packages unpublished.
 *
 * This gate derives the inventory from `packages/<dir>/package.json` and checks both halves of the
 * claim: every inventory document names every package, and every present-tense count phrase in
 * the current-facing documents matches the real package count. Historical measurements in
 * CHANGELOG / docs/benchmarks.md are deliberately out of scope: they describe a past tree, not
 * the inventory a user installs today.
 *
 * The npm-publication readiness guide is also checked against `tools/check-npm-publish.mjs`: a
 * rule table that stops at PUB8 cannot prepare a deployer for PUB9–PUB11 either.
 *
 * Usage: node tools/check-doc-inventory.mjs [--self-test]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');

/** Documents whose tables or bullets are the package inventory a reader relies on. */
export const INVENTORY_DOCS = [
  'README.md',
  'docs/USAGE.md',
  'docs/guide/58-oidc-release.md',
  'site/index.html',
  'site/llms.txt',
];

/** Documents that state the package count in present tense. */
export const COUNT_DOCS = [
  'README.md',
  'docs/USAGE.md',
  'docs/design-contracts.md',
  'docs/guide/54-npm-publication-readiness.md',
  'docs/guide/58-oidc-release.md',
  'docs/runbooks/06-version-rollback.md',
  'packages/devkit/README.md',
  'site/index.html',
  'site/llms.txt',
];

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
];

/** The package names in `packages/*`, sorted so an issue list is stable across filesystems. */
export function packagesOf(root) {
  const dir = join(root, 'packages');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((entry) => join(dir, entry, 'package.json'))
    .filter((file) => existsSync(file))
    .map((file) => JSON.parse(readFileSync(file, 'utf8')).name)
    .sort();
}

/**
 * Present-tense package-count phrases that disagree with the real inventory.
 *
 * `other` narrows the noun to the packages beside the speaker's own (ten packages -> nine other
 * manifests), which is the layering sentence in docs/design-contracts.md; every other adjective
 * is descriptive and leaves the count unchanged.
 */
export function countIssues(file, text, packageCount) {
  const issues = [];
  const words = NUMBER_WORDS.filter((word) => word !== 'zero').join('|');
  const nounPattern = new RegExp(
    `\\b(${words})\\s+((?:(?:small|scoped|publishable|npm|other|package)\\s+)*)(packages?|manifests?)\\b`,
    'gi',
  );
  for (const match of text.matchAll(nounPattern)) {
    const word = match[1].toLowerCase();
    const adjectives = match[2].toLowerCase().trim().split(/\s+/).filter(Boolean);
    const expected = adjectives.includes('other') ? packageCount - 1 : packageCount;
    const expectedWord = NUMBER_WORDS[expected];
    if (expectedWord !== undefined && word !== expectedWord) {
      issues.push(`${file}: "${match[0]}" does not match the ${String(packageCount)}-package inventory`);
    }
  }
  const together = new RegExp(`\\ball\\s+(${words})\\s+together\\b`, 'gi');
  for (const match of text.matchAll(together)) {
    const word = match[1].toLowerCase();
    const expectedWord = NUMBER_WORDS[packageCount];
    if (expectedWord !== undefined && word !== expectedWord) {
      issues.push(`${file}: "${match[0]}" does not match the ${String(packageCount)}-package inventory`);
    }
  }
  return issues;
}

/** The PUB rule codes declared by the npm-publication gate, in numeric order. */
export function pubRules(root) {
  const file = join(root, 'tools', 'check-npm-publish.mjs');
  if (!existsSync(file)) return [];
  const codes = new Set();
  for (const match of readFileSync(file, 'utf8').matchAll(/\bPUB(\d+)\b/g)) {
    if (Number(match[1]) >= 1) codes.add(`PUB${match[1]}`);
  }
  return [...codes].sort((left, right) => Number(left.slice(3)) - Number(right.slice(3)));
}

/** Every mismatch between the documents and the workspace inventory. */
export function audit(root = ROOT) {
  const packages = packagesOf(root);
  const issues = [];
  if (packages.length === 0) issues.push('packages/: no publishable package was found');
  for (const file of INVENTORY_DOCS) {
    const path = join(root, file);
    if (!existsSync(path)) {
      issues.push(`${file}: inventory document is missing`);
      continue;
    }
    const text = readFileSync(path, 'utf8');
    for (const name of packages) {
      if (!text.includes(name)) issues.push(`${file}: does not list ${name}`);
    }
  }
  for (const file of COUNT_DOCS) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    issues.push(...countIssues(file, readFileSync(path, 'utf8'), packages.length));
  }
  const guide = join(root, 'docs', 'guide', '54-npm-publication-readiness.md');
  if (existsSync(guide)) {
    const text = readFileSync(guide, 'utf8');
    for (const rule of pubRules(root)) {
      if (!new RegExp(`\\|\\s*${rule}\\s*\\|`).test(text)) {
        issues.push(`docs/guide/54-npm-publication-readiness.md: rule table does not document ${rule}`);
      }
    }
  }
  return { packages, issues };
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), 'doc-inventory-'));
  try {
    for (const name of ['a', 'b']) {
      mkdirSync(join(root, 'packages', name), { recursive: true });
      writeFileSync(
        join(root, 'packages', name, 'package.json'),
        JSON.stringify({ name: `@agentix-e/nl2charts-${name}`, version: '1.0.0' }),
      );
    }
    mkdirSync(join(root, 'docs', 'guide'), { recursive: true });
    mkdirSync(join(root, 'docs', 'runbooks'), { recursive: true });
    mkdirSync(join(root, 'packages', 'devkit'), { recursive: true });
    mkdirSync(join(root, 'site'), { recursive: true });
    mkdirSync(join(root, 'tools'), { recursive: true });
    const names = '@agentix-e/nl2charts-a @agentix-e/nl2charts-b';
    writeFileSync(join(root, 'README.md'), `${names} — Two packages.`);
    writeFileSync(join(root, 'docs', 'USAGE.md'), `${names} — Two packages.`);
    writeFileSync(join(root, 'docs', 'design-contracts.md'), 'Two packages share one version; one other manifest.');
    writeFileSync(join(root, 'docs', 'guide', '54-npm-publication-readiness.md'), '| PUB1 | rule |');
    writeFileSync(join(root, 'docs', 'guide', '58-oidc-release.md'), `${names} — Two packages.`);
    writeFileSync(join(root, 'docs', 'runbooks', '06-version-rollback.md'), 'Roll back all two together.');
    writeFileSync(join(root, 'packages', 'devkit', 'README.md'), 'Two packages.');
    writeFileSync(join(root, 'site', 'index.html'), `${names} — Two packages.`);
    writeFileSync(join(root, 'site', 'llms.txt'), `${names} — Two packages.`);
    writeFileSync(join(root, 'tools', 'check-npm-publish.mjs'), '// PUB1\n');

    const clean = audit(root).issues;
    if (clean.length !== 0) throw new Error(`clean fixture reported ${clean.join('; ')}`);
    writeFileSync(join(root, 'README.md'), `${names} — Eight packages.`);
    if (!audit(root).issues.some((issue) => issue.startsWith('README.md:') && issue.includes('Eight packages'))) {
      throw new Error('a stale package count in README.md was accepted');
    }
    writeFileSync(join(root, 'README.md'), `${names} — Two packages.`);
    writeFileSync(join(root, 'docs', 'USAGE.md'), '@agentix-e/nl2charts-a — Two packages.');
    if (!audit(root).issues.some((issue) => issue.includes('does not list @agentix-e/nl2charts-b'))) {
      throw new Error('a missing package row in USAGE was accepted');
    }
    writeFileSync(join(root, 'docs', 'USAGE.md'), `${names} — Two packages.`);
    writeFileSync(join(root, 'docs', 'guide', '54-npm-publication-readiness.md'), '| PUB1 | rule |');
    writeFileSync(join(root, 'tools', 'check-npm-publish.mjs'), '// PUB1\n// PUB2\n');
    if (!audit(root).issues.some((issue) => issue.includes('does not document PUB2'))) {
      throw new Error('a gate rule missing from guide 54 was accepted');
    }
    console.log('check-doc-inventory: self-test passed');
    return 0;
  } catch (error) {
    console.error(`check-doc-inventory self-test failed: ${String(error)}`);
    return 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2), root = ROOT) {
  if (argv.includes('--self-test')) return selfTest();
  if (argv.length > 0) throw new Error(`unrecognized argument ${argv[0]}: this tool takes --self-test or no arguments`);
  const { packages, issues } = audit(root);
  for (const issue of issues) console.error(issue);
  console.log(
    `check-doc-inventory: ${String(packages.length)} package(s), ${
      issues.length === 0 ? 'every inventory document agrees' : `${String(issues.length)} mismatch(es)`
    }`,
  );
  return issues.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  process.exitCode = main();
}
