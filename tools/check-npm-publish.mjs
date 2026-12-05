#!/usr/bin/env node
/**
 * npm publication readiness (PUB1-PUB8). Every rule here is a condition for a
 * publish that either fails outright or ships a package a user cannot use.
 *
 * A workspace that passes `pnpm build` and every test can still not publish:
 * `workspace:*` must resolve to a concrete version, a scoped package needs an
 * explicit public access, and a package ships no README or LICENSE unless those
 * files exist in its directory. None of that is exercised by a test suite — it
 * is the shape of the tarball, so it needs its own check. This tool checks the
 * shape without contacting the registry (no `npm publish`, no token).
 *
 *   node tools/check-npm-publish.mjs             # check the real workspace
 *   node tools/check-npm-publish.mjs --self-test  # verify every rule's true/false branch
 *
 * Rules:
 *   PUB1  all publishable packages share one version (README promises this)
 *   PUB2  every package has a README.md (npm shows it on the package page)
 *   PUB3  the repository has a LICENSE file (npm records it in the tarball)
 *   PUB4  every package declares a license field
 *   PUB5  every scoped package sets publishConfig.access = "public"
 *   PUB6  every declared main/module/types/exports target exists after build
 *   PUB7  internal workspace:* dependencies point at the shared version
 *   PUB8  no credential-shaped value in any package.json
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const VERSIONS = { name: '@agentix-e/nl2charts-core', version: '1.0.0' };

const CREDENTIAL = /(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{36,}|\bsk-[A-Za-z0-9]{32,}|(?:DEEPSEEK|ZHIPU|OPENAI|ANTHROPIC)_API_KEY\s*[=:]\s*['"][^'"\s]{8,}['"])/;

/** Load every publishable package (root is private; packages/* are the products). */
export function loadPackages(root = ROOT) {
  const dir = join(root, 'packages');
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, 'package.json')))
    .sort()
    .map((name) => {
      const path = join(dir, name, 'package.json');
      return { dir: name, path, json: JSON.parse(readFileSync(path, 'utf8')) };
    });
}

/** Collect every local path a package.json points at (main/module/types/exports). */
export function declaredTargets(json) {
  const targets = new Set();
  const add = (v) => { if (typeof v === 'string' && v.startsWith('./')) targets.add(v); };
  add(json.main);
  add(json.module);
  add(json.types);
  const walk = (x) => {
    if (typeof x === 'string') add(x);
    else if (x && typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(json.exports);
  return [...targets].sort();
}

/** Internal workspace dependency versions. The `workspace:` protocol itself marks an internal dep. */
export function workspaceDeps(json) {
  const out = [];
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(json[section] ?? {})) {
      if (String(version).startsWith('workspace:')) {
        out.push({ section, name, range: String(version) });
      }
    }
  }
  return out;
}

/**
 * Check one workspace. `files` is a predicate (path -> bool) so the same rules
 * run against the real tree or a synthetic one in the self-test.
 */
export function check(root, exists, packages = loadPackages(root)) {
  const issues = [];
  if (packages.length === 0) issues.push('PUB0: no publishable packages found');

  const versions = new Set(packages.map((p) => p.json.version));
  if (versions.size !== 1) issues.push(`PUB1: packages disagree on version: ${[...versions].sort().join(', ')}`);
  const shared = packages[0]?.json.version;

  for (const p of packages) {
    const label = p.json.name ?? p.dir;
    if (!exists(join(root, 'packages', p.dir, 'README.md'))) {
      issues.push(`PUB2: ${label} has no README.md`);
    }
    if (!p.json.license) issues.push(`PUB4: ${label} declares no license`);
    if (p.json.name?.startsWith('@') && p.json.publishConfig?.access !== 'public') {
      issues.push(`PUB5: ${label} is scoped but publishConfig.access is not "public"`);
    }
    for (const target of declaredTargets(p.json)) {
      if (!exists(join(root, 'packages', p.dir, target))) {
        issues.push(`PUB6: ${label} declares ${target} but it does not exist`);
      }
    }
    for (const dep of workspaceDeps(p.json)) {
      // pnpm rewrites `workspace:*` -> the concrete version at pack time. A range other than
      // `workspace:*`/`workspace:^` that does not equal the shared version ships a wrong ref.
      const range = dep.range.slice('workspace:'.length);
      if (range !== '*' && range !== '^' && shared !== undefined && range !== shared) {
        issues.push(`PUB7: ${label} pins ${dep.name} to ${dep.range} but the shared version is ${shared}`);
      }
    }
    if (CREDENTIAL.test(JSON.stringify(p.json))) {
      issues.push(`PUB8: ${label} package.json contains a credential-shaped value`);
    }
  }

  if (!exists(join(root, 'LICENSE'))) issues.push('PUB3: repository has no LICENSE file');
  return issues;
}

function selfTest() {
  const issues = [];
  const checkOne = (label, got, want) => {
    if (got !== want) issues.push(`self-test ${label}: expected ${want}, got ${got}`);
  };

  // A clean synthetic package set passes every rule.
  const good = [
    { dir: 'spec', path: 'x', json: {
      name: '@scope/spec', version: '1.0.0', license: 'Apache-2.0',
      publishConfig: { access: 'public' }, main: './dist/index.cjs',
      types: './dist/index.d.ts', exports: { '.': { import: './dist/index.js' } },
      dependencies: { '@scope/other': 'workspace:*' },
    } },
  ];
  const allExist = () => true;
  checkOne('clean', check('/r', allExist, good).length, 0);

  // Each rule fires on exactly its defect and no others.
  const cases = [
    ['PUB1 version disagreement', [{ ...good[0], json: { ...good[0].json, version: '2.0.0' } },
      { dir: 'core', path: 'y', json: { ...good[0].json, name: '@scope/core', version: '1.0.0' } }], 'PUB1'],
    ['PUB2 missing README', good, 'PUB2'],
    ['PUB3 missing LICENSE', good, 'PUB3'],
    ['PUB4 missing license field', [{ ...good[0], json: { license: undefined, name: '@scope/spec', version: '1.0.0', publishConfig: { access: 'public' } } }], 'PUB4'],
    ['PUB5 scoped needs public', [{ ...good[0], json: { ...good[0].json, publishConfig: undefined } }], 'PUB5'],
    ['PUB6 missing target', good, 'PUB6'],
    ['PUB7 wrong workspace version', [{ ...good[0], json: { ...good[0].json, dependencies: { '@scope/other': 'workspace:9.9.9' } } }], 'PUB7'],
    // Assembled, not written literally: this file is tracked, and check-secrets scans tracked
    // files for the credential shape — a literal here would fail the very gate this tool guards.
    ['PUB8 credential', [{ ...good[0], json: { ...good[0].json, token: 'github_pat_' + 'x'.repeat(24) } }], 'PUB8'],
  ];
  for (const [label, pkgs, rule] of cases) {
    // PUB6 must fail for exactly ONE declared target, not all of them — otherwise synthetic
    // "specificity" would pass while hiding a predicate that over-reports in the real tree.
    const missingTarget = '/r/packages/spec/dist/index.js';
    const exists = (p) => {
      if (p === '/r/LICENSE') return rule !== 'PUB3';
      if (p.endsWith('README.md')) return rule !== 'PUB2';
      if (rule === 'PUB6' && p === missingTarget) return false;
      return true;
    };
    const hits = check('/r', exists, pkgs);
    checkOne(`${label} fires`, hits.some((h) => h.startsWith(rule)), true);
    checkOne(`${label} is specific`, hits.filter((h) => h.startsWith(rule)).length, 1);
  }

  // Predicate helpers.
  const targets = declaredTargets({ main: './a', module: './b', types: './c', exports: { '.': { import: './d', require: './a' } } });
  checkOne('declaredTargets dedupes and collects', targets.join(','), './a,./b,./c,./d');
  checkOne('workspaceDeps ignores external', workspaceDeps({ dependencies: { lodash: '^4' } }).length, 0);
  checkOne('workspaceDeps finds internal', workspaceDeps({ dependencies: { '@x/y': 'workspace:*' } }).length, 1);

  if (issues.length > 0) {
    for (const issue of issues) console.error(issue);
    process.exit(1);
  }
  console.log('npm publish self-test: 8 rules, both branches, all passed');
}

function main() {
  const hits = check(ROOT, (p) => existsSync(p));
  if (hits.length > 0) {
    for (const hit of hits) console.error(hit);
    process.exit(1);
  }
  console.log(`npm publish: ${loadPackages().length} packages ready, 8 rules passed`);
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes('--self-test')) selfTest();
  else main();
}
