#!/usr/bin/env node
/**
 * The configuration contract is a claim about two directions, and this gate is the only thing that
 * checks the second one.
 *
 * A lever table can be internally consistent — unique paths, a default inside its bounds, a sentence
 * explaining each number — and still describe a product that reads none of it. That is the failure
 * `renderMacSqlCard` paid for: an option a caller set and nothing read. So the check is:
 *
 * 1. **Declared implies consumed.** Every path in `CONFIG_LEVERS` appears in exactly one consuming
 *    package's `SYSTEM_CONFIG_KEYS`. A lever no package claims is a field that resolves to a number
 *    and changes nothing.
 * 2. **Consumed implies declared.** Every path a package claims is in the table. A consumer reading
 *    a path the schema would refuse is a line that can never run.
 * 3. **Documented is the same set.** `docs/guide/73-*.md` carries a table with one row per lever, and
 *    the comparison is in both directions — the sixteenth acceptance rule, which exists because the
 *    README index listed 45 of 72 guides for twenty-five rounds while every uniqueness and
 *    reachability assertion passed.
 * 4. **The defaults are in their own bounds.** A table whose default the schema would reject is a
 *    product that cannot start.
 *
 * What it does not check is whether a value is *right*. That is a measurement, and the sentence
 * beside each default is where the measurement is named.
 *
 *   node tools/check-config-contract.mjs             # check the tree, exit 1 on any broken claim
 *   node tools/check-config-contract.mjs --self-test  # mutate the inputs; every mutation must be refused
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertBuilt } from './stale-build.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const GUIDE = 'docs/guide/73-the-configuration-a-caller-can-see.md';
const CONSUMERS = [
  { package: 'core', export: 'SYSTEM_CONFIG_KEYS' },
  { package: 'chart', export: 'SYSTEM_CONFIG_KEYS' },
  { package: 'ai', export: 'SYSTEM_CONFIG_KEYS' },
];
const KINDS = new Set(['count', 'nullable-count', 'fraction', 'flag']);

/**
 * The contract, checked over values rather than over files.
 *
 * `levers` is the table, `claims` is one group per consuming package, `documented` is the list of
 * paths the guide's table names. Everything the gate knows arrives as an argument, so the self-test
 * below is the same function over mutated inputs — a gate whose rules can only be exercised by
 * editing the tree is a gate nobody exercises.
 */
export function checkContract({ levers, claims, documented }) {
  const issues = [];
  const paths = levers.map((lever) => lever.path);

  const seen = new Set();
  for (const path of paths) {
    if (seen.has(path)) issues.push(`CONFIG: ${path} is declared twice`);
    seen.add(path);
  }

  for (const lever of levers) {
    if (typeof lever.path !== 'string' || !/^[a-z]+\.[a-zA-Z]+$/.test(lever.path)) {
      issues.push(`CONFIG: ${String(lever.path)} is not a group.field path`);
    }
    if (!KINDS.has(lever.kind)) issues.push(`CONFIG: ${lever.path} has an unknown kind ${String(lever.kind)}`);
    if (typeof lever.why !== 'string' || lever.why.length < 20) {
      issues.push(`CONFIG: ${lever.path} has no sentence saying why its default is that number`);
    }
    if (typeof lever.default === 'number') {
      if (lever.min !== undefined && lever.default < lever.min) {
        issues.push(`CONFIG: ${lever.path} defaults to ${lever.default}, below its own floor ${lever.min}`);
      }
      if (lever.max !== undefined && lever.default > lever.max) {
        issues.push(`CONFIG: ${lever.path} defaults to ${lever.default}, above its own ceiling ${lever.max}`);
      }
    } else if (lever.default !== null && typeof lever.default !== 'boolean') {
      issues.push(`CONFIG: ${lever.path} has a default that is neither a number, a flag nor null`);
    }
    if (lever.kind === 'flag' && typeof lever.default !== 'boolean') {
      issues.push(`CONFIG: ${lever.path} is a flag with a non-boolean default`);
    }
  }

  const claimed = new Map();
  for (const claim of claims) {
    for (const key of claim.keys) {
      if (claimed.has(key)) {
        issues.push(`CONFIG: ${key} is claimed by both ${claimed.get(key)} and ${claim.package}`);
      } else {
        claimed.set(key, claim.package);
      }
    }
  }
  for (const path of paths) {
    if (!claimed.has(path)) issues.push(`CONFIG: ${path} is declared and no package reads it`);
  }
  for (const key of claimed.keys()) {
    if (!paths.includes(key)) issues.push(`CONFIG: ${key} is read by ${claimed.get(key)} and is not in the table`);
  }

  const documentedOnce = new Set();
  for (const path of documented) {
    if (documentedOnce.has(path)) issues.push(`CONFIG: ${path} is documented twice`);
    documentedOnce.add(path);
  }
  for (const path of paths) {
    if (!documentedOnce.has(path)) issues.push(`CONFIG: ${path} is not documented in ${GUIDE}`);
  }
  for (const path of documentedOnce) {
    if (!paths.includes(path)) issues.push(`CONFIG: ${path} is documented and is not in the table`);
  }

  return issues;
}

/** Every `group.field` the guide's table names, in the order it names them. */
export function documentedPathsOf(markdown, groups) {
  const found = [];
  for (const match of markdown.matchAll(/^\|\s*`([a-z]+\.[a-zA-Z]+)`\s*\|/gm)) {
    const path = match[1];
    if (groups.has(path.split('.')[0])) found.push(path);
  }
  return found;
}

async function load() {
  const spec = await import(pathToFileURL(join(ROOT, 'packages/spec/dist/index.js')).href);
  const levers = spec.CONFIG_LEVERS.map((lever) => ({ ...lever }));
  const claims = [];
  for (const consumer of CONSUMERS) {
    const module = await import(pathToFileURL(join(ROOT, 'packages', consumer.package, 'dist/index.js')).href);
    const keys = module[consumer.export];
    if (!Array.isArray(keys)) {
      throw new Error(`CONFIG: ${consumer.package} does not export ${consumer.export}`);
    }
    claims.push({ package: consumer.package, keys: [...keys] });
  }
  const markdown = readFileSync(join(ROOT, GUIDE), 'utf8');
  const groups = new Set(spec.CONFIG_GROUPS);
  return { levers, claims, documented: documentedPathsOf(markdown, groups) };
}

/** Eight mutations, each one a claim this gate exists to refuse. */
function selfTest(loaded) {
  const cases = [
    [
      'a lever no package reads',
      { ...loaded, claims: loaded.claims.map((claim) => ({ ...claim, keys: claim.keys.filter((key) => key !== 'style.maxSeries') })) },
    ],
    [
      'a path a package reads that the table does not declare',
      {
        ...loaded,
        claims: loaded.claims.map((claim, index) =>
          index === 0 ? { ...claim, keys: [...claim.keys, 'style.maxBars'] } : claim,
        ),
      },
    ],
    [
      'a path two packages both claim',
      { ...loaded, claims: [...loaded.claims, { package: 'duplicate', keys: ['judge.alpha'] }] },
    ],
    [
      'a lever declared twice',
      { ...loaded, levers: [...loaded.levers, { ...loaded.levers[0] }] },
    ],
    [
      'a default below its own floor',
      { ...loaded, levers: loaded.levers.map((lever) => (lever.path === 'budgets.cardLines' ? { ...lever, default: 0 } : lever)) },
    ],
    [
      'a lever with no reason',
      { ...loaded, levers: loaded.levers.map((lever) => (lever.path === 'guard.maxLength' ? { ...lever, why: '' } : lever)) },
    ],
    [
      'a lever the guide does not document',
      { ...loaded, documented: loaded.documented.filter((path) => path !== 'judge.tokenTariff') },
    ],
    [
      'a documented path the table does not declare',
      { ...loaded, documented: [...loaded.documented, 'style.maxBars'] },
    ],
    [
      'a flag whose default is a number',
      { ...loaded, levers: loaded.levers.map((lever) => (lever.path === 'knowledge.plan' ? { ...lever, default: 1 } : lever)) },
    ],
  ];
  let failed = 0;
  for (const [name, mutated] of cases) {
    const issues = checkContract(mutated);
    if (issues.length === 0) {
      console.error(`SELF-TEST: ${name} was accepted`);
      failed += 1;
    } else {
      console.log(`  refused: ${name} — ${issues[0]}`);
    }
  }
  // And the unmutated control: a gate that refuses everything proves nothing.
  const control = checkContract(loaded);
  if (control.length > 0) {
    console.error(`SELF-TEST: the shipped tree was refused: ${control[0]}`);
    failed += 1;
  }
  if (failed > 0) {
    console.error(`SELF-TEST: ${failed} mutation(s) not refused`);
    return 1;
  }
  console.log(`SELF-TEST: ${cases.length} mutations refused, the tree itself accepted`);
  return 0;
}

async function main() {
  // Before anything is read: a stale `dist` reports the previous table as current, and "no drift"
  // from stale files is the one answer this check must never give.
  const stale = assertBuilt(ROOT, ['spec', 'core', 'chart', 'ai']);
  if (stale.length > 0) {
    for (const problem of stale) console.error(problem);
    return 1;
  }
  const loaded = await load();
  if (process.argv.includes('--self-test')) return selfTest(loaded);
  const issues = checkContract(loaded);
  if (issues.length > 0) {
    for (const issue of issues) console.error(issue);
    return 1;
  }
  const byKind = loaded.levers.reduce((counts, lever) => {
    counts[lever.kind] = (counts[lever.kind] ?? 0) + 1;
    return counts;
  }, {});
  const groups = new Set(loaded.levers.map((lever) => lever.path.split('.')[0]));
  console.log(
    `CONFIG: ${loaded.levers.length} levers over ${groups.size} groups `
    + `(${Object.entries(byKind).map(([kind, count]) => `${kind} ${count}`).join(', ')}), `
    + `${loaded.claims.length} consumers, every path documented once`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
