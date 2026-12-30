#!/usr/bin/env node
/**
 * Dependency layering guard (PKG1-PKG4 / PLT4).
 * A production package must never pull a package that breaks its runtime.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The packages that must exist, in the order the gate reports them. */
export const EXPECTED = ['ai', 'chart', 'cli', 'core', 'devkit', 'mcp', 'node', 'openui', 'otel', 'spec', 'studio'];

/**
 * What each package may not depend on.
 *
 * Exported because it is data, not an implementation detail: a diagram that claims to show the layering
 * must draw *this* table, and the moment it draws a copy the two disagree. `--self-test` is what keeps
 * the table itself honest.
 */
export const FORBIDDEN = {
  spec: ['*'],
  core: ['chart', 'node', 'ai', 'mcp', 'studio', 'devkit', 'openui', 'otel'],
  chart: ['core', 'ai', 'node', 'mcp', 'studio', 'devkit', 'openui', 'otel'],
  node: ['chart', 'ai', 'mcp', 'studio', 'devkit', 'openui', 'otel'],
  ai: ['chart', 'node', 'mcp', 'studio', 'devkit', 'openui', 'otel'],
  // `ai` is not listed: the server exposes the question-to-SQL pipeline as a tool, and
  // `ai` depends only on `core` and `spec`, so the runtime graph stays acyclic. `node`
  // stays forbidden — the engine reaches the server as a `Runner` from `core`, which is
  // what keeps a database driver out of the server's bundle.
  mcp: ['chart', 'node', 'studio', 'devkit', 'openui', 'otel'],
  studio: ['core', 'ai', 'node', 'chart', 'mcp', 'devkit', 'openui', 'otel'],
  devkit: ['chart', 'node', 'mcp', 'studio', 'openui', 'otel'],
  // `openui` is the ninth package and a leaf: it translates the frozen contracts into a host
  // protocol, so it may read `spec`, `core` and `chart` and nothing may read it back. A core
  // package that imported the adapter would put a UI host's vocabulary inside the kernel, which
  // is the one edge the whole separation exists to prevent.
  openui: ['ai', 'node', 'mcp', 'studio', 'devkit', 'otel'],
  // `otel` is the observability adapter: it may read `spec` and optional OpenTelemetry peer APIs,
  // and nothing else. A product package that imported it would couple the query path to a host's
  // telemetry stack; the adapter is installed only by the host that wants it.
  otel: ['ai', 'core', 'node', 'chart', 'mcp', 'studio', 'devkit', 'openui', 'cli'],
  // `cli` is the host, and it is the only package allowed to see a driver and a server at once — the
  // reason it exists. Its forbidden list is therefore short and of a different kind: not "this edge
  // would break a runtime" but "a binary must not depend on the test toolkit". Everything else it
  // wires is the point, and the edges it takes are the ones every library above is denied, so a
  // library that wants them has to become a host and say so.
  cli: ['devkit', 'otel'],
};

export function checkPackages(packages) {
  const issues = [];
  const names = packages.map((pkg) => pkg.short).sort();
  if (names.join(',') !== EXPECTED.join(',')) {
    issues.push(`PKG1: expected packages ${EXPECTED.join(',')} but found ${names.join(',')}`);
  }
  for (const pkg of packages) {
    const blocked = FORBIDDEN[pkg.short] ?? [];
    for (const dependency of Object.keys(pkg.dependencies ?? {})) {
      if (!dependency.startsWith('@agentix-e/nl2charts-')) continue;
      const target = dependency.replace('@agentix-e/nl2charts-', '');
      const forbidden = blocked.includes('*') || blocked.includes(target);
      if (forbidden) issues.push(`PLT4: ${pkg.short} must not depend on ${target}`);
    }
    if (
      pkg.short !== 'devkit' &&
      Object.keys(pkg.dependencies ?? {}).includes('@agentix-e/nl2charts-devkit')
    ) {
      issues.push(`PKG2: production package ${pkg.short} depends on devkit`);
    }
  }
  return issues;
}

function loadPackages(root) {
  const base = join(root, 'packages');
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const manifest = JSON.parse(readFileSync(join(base, entry.name, 'package.json'), 'utf8'));
      return { short: entry.name, manifest };
    })
    .map(({ short, manifest }) => ({
      short,
      name: manifest.name,
      dependencies: manifest.dependencies ?? {},
      peerDependencies: manifest.peerDependencies ?? {},
      dependenciesOnSelf: manifest.name === `@agentix-e/nl2charts-${short}`,
    }));
}

function selfTest() {
  const base = EXPECTED.map((short) => ({
    short,
    name: `@agentix-e/nl2charts-${short}`,
    dependencies: {},
  }));
  const cases = [
    ['core depends on node', base.map((pkg) => (pkg.short === 'core' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-node': 'workspace:*' } } : pkg)), 'PLT4'],
    ['chart depends on core', base.map((pkg) => (pkg.short === 'chart' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-core': 'workspace:*' } } : pkg)), 'PLT4'],
    ['spec depends on core', base.map((pkg) => (pkg.short === 'spec' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-core': 'workspace:*' } } : pkg)), 'PLT4'],
    ['mcp depends on devkit', base.map((pkg) => (pkg.short === 'mcp' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-devkit': 'workspace:*' } } : pkg)), 'PKG2'],
    ['core depends on openui', base.map((pkg) => (pkg.short === 'core' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-openui': 'workspace:*' } } : pkg)), 'PLT4'],
    ['openui depends on node', base.map((pkg) => (pkg.short === 'openui' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-node': 'workspace:*' } } : pkg)), 'PLT4'],
    ['cli depends on devkit', base.map((pkg) => (pkg.short === 'cli' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-devkit': 'workspace:*' } } : pkg)), 'PKG2'],
    ['core depends on otel', base.map((pkg) => (pkg.short === 'core' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-otel': 'workspace:*' } } : pkg)), 'PLT4'],
    ['otel depends on core', base.map((pkg) => (pkg.short === 'otel' ? { ...pkg, dependencies: { '@agentix-e/nl2charts-core': 'workspace:*' } } : pkg)), 'PLT4'],
    ['a package is missing', base.filter((pkg) => pkg.short !== 'studio'), 'PKG1'],
  ];
  let failures = 0;
  for (const [name, packages, expectedCode] of cases) {
    const issues = checkPackages(packages);
    const hit = issues.some((issue) => issue.startsWith(expectedCode));
    console.log(`${hit ? 'PASS' : 'FAIL'} mutation: ${name} -> ${issues.join('; ') || 'no issue'}`);
    if (!hit) failures += 1;
  }
  // The count comes from the case list, not from a literal: the literal said "7/7" while the list grew
  // to eight, and a self-test whose summary is typed by hand reports on itself.
  console.log(failures === 0 ? `layering self-test: ${String(cases.length)}/${String(cases.length)} mutations detected` : `layering self-test: ${String(failures)} missed`);
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const root = resolve(new URL('..', import.meta.url).pathname);
  if (process.argv.includes('--self-test')) {
    process.exit(selfTest() === 0 ? 0 : 1);
  }
  const packages = loadPackages(root);
  const issues = checkPackages(packages);
  for (const pkg of packages) {
    if (!pkg.dependenciesOnSelf) issues.push(`PKG3: directory ${pkg.short} declares ${pkg.name}`);
  }
  if (issues.length > 0) {
    for (const issue of issues) console.error(issue);
    process.exit(1);
  }
  console.log(`layering: ${packages.length} packages, 0 forbidden edges`);
}
