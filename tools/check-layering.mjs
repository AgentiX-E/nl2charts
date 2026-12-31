#!/usr/bin/env node
/**
 * Dependency layering guard (PKG1-PKG4 / PLT4 / DEV1-DEV3).
 * A production package must never pull a package that breaks its runtime.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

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

/**
 * The devkit import guard (DEV1-DEV3).
 *
 * PKG2 refuses a *declared* production dependency on the devkit; this refuses the import itself.
 * `packages/ai/test/select.test.ts` imported the devkit without declaring it and passed only
 * because the workspace hoists every package into one `node_modules`. An undeclared import is one
 * isolated install away from a broken test suite, so the guard reads the source files rather than
 * the manifests alone:
 *
 *   DEV1  no `packages/<pkg>/src` file may import the devkit
 *   DEV2  a `packages/<pkg>/test` file importing the devkit needs that package's devDependencies
 *   DEV3  a root `test/` or `eval/` file importing the devkit needs the root devDependencies
 */
const DEVKIT_SPECIFIER = /(?:^|[\s;{}()])(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]@agentix-e\/nl2charts-devkit(?:\/[^'"]*)?['"]/m;

export function importsDevkit(content) {
  return DEVKIT_SPECIFIER.test(content);
}

/**
 * @param {{ rootDevDependencies: Record<string, string>, packages: {short: string, devDependencies?: Record<string, string>}[], files: {path: string, content: string}[] }} input
 */
export function checkDevkitImports({ rootDevDependencies, packages, files }) {
  const issues = [];
  const devDeps = new Map(packages.map((pkg) => [pkg.short, pkg.devDependencies ?? {}]));
  for (const file of files) {
    if (!importsDevkit(file.content)) continue;
    const parts = file.path.split('/');
    if (parts[0] === 'packages' && parts.length >= 4) {
      const short = parts[1];
      const area = parts[2];
      if (short === 'devkit') continue;
      if (area === 'src') {
        issues.push(`DEV1: packages/${short}/src/${parts.slice(3).join('/')} imports the devkit`);
      } else if (area === 'test') {
        const declared = devDeps.get(short) ?? {};
        if (!Object.keys(declared).includes('@agentix-e/nl2charts-devkit')) {
          issues.push(
            `DEV2: packages/${short}/test/${parts.slice(3).join('/')} imports the devkit without declaring it in devDependencies`,
          );
        }
      }
    } else if (parts[0] === 'test' || parts[0] === 'eval') {
      if (!Object.keys(rootDevDependencies ?? {}).includes('@agentix-e/nl2charts-devkit')) {
        issues.push(`DEV3: ${file.path} imports the devkit but the root package.json does not declare it`);
      }
    }
  }
  return issues;
}

const SOURCE_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];

/** Every source file the devkit guard reads, as repository-relative POSIX paths. */
function collectSourceFiles(root, packages) {
  const files = [];
  const read = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) read(path);
      else if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        files.push({ path: relative(root, path).split('\\').join('/'), content: readFileSync(path, 'utf8') });
      }
    }
  };
  for (const short of packages.map((pkg) => pkg.short)) {
    read(join(root, 'packages', short, 'src'));
    read(join(root, 'packages', short, 'test'));
  }
  read(join(root, 'test'));
  read(join(root, 'eval'));
  return files;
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
      devDependencies: manifest.devDependencies ?? {},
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
  const devkitPackages = [
    { short: 'ai', devDependencies: {} },
    { short: 'openui', devDependencies: { '@agentix-e/nl2charts-devkit': 'workspace:*' } },
    { short: 'devkit', devDependencies: {} },
  ];
  const declaredRoot = { '@agentix-e/nl2charts-devkit': 'workspace:*' };
  const devkitCases = [
    [
      'production source imports devkit',
      { rootDevDependencies: declaredRoot, packages: devkitPackages, files: [{ path: 'packages/ai/src/select.ts', content: "import { resultKey } from '@agentix-e/nl2charts-devkit';\n" }] },
      'DEV1',
    ],
    [
      'test imports an undeclared devkit',
      { rootDevDependencies: declaredRoot, packages: devkitPackages, files: [{ path: 'packages/ai/test/select.test.ts', content: "import { judgeOfficial } from '@agentix-e/nl2charts-devkit';\n" }] },
      'DEV2',
    ],
    [
      'test imports a declared devkit',
      { rootDevDependencies: {}, packages: devkitPackages, files: [{ path: 'packages/openui/test/scoring-bill.test.ts', content: "import { mcnemarExact } from '@agentix-e/nl2charts-devkit';\n" }] },
      'none',
    ],
    [
      'root test imports an undeclared devkit',
      { rootDevDependencies: {}, packages: devkitPackages, files: [{ path: 'test/a.test.ts', content: "import { judgeOfficial } from '@agentix-e/nl2charts-devkit';\n" }] },
      'DEV3',
    ],
    [
      'root test imports a declared devkit',
      { rootDevDependencies: declaredRoot, packages: devkitPackages, files: [{ path: 'test/a.test.ts', content: "import { judgeOfficial } from '@agentix-e/nl2charts-devkit';\n" }] },
      'none',
    ],
    [
      'dynamic import of the devkit',
      { rootDevDependencies: declaredRoot, packages: devkitPackages, files: [{ path: 'packages/ai/src/lazy.ts', content: "const m = await import('@agentix-e/nl2charts-devkit');\n" }] },
      'DEV1',
    ],
    [
      'devkit own sources are exempt',
      { rootDevDependencies: {}, packages: devkitPackages, files: [{ path: 'packages/devkit/src/judge.ts', content: "import { x } from '@agentix-e/nl2charts-devkit';\n" }] },
      'none',
    ],
    [
      'a comment naming the devkit is not an import',
      { rootDevDependencies: {}, packages: devkitPackages, files: [{ path: 'packages/ai/test/select.test.ts', content: '// mirrors `resultKey` in `@agentix-e/nl2charts-devkit`\n' }] },
      'none',
    ],
  ];
  for (const [name, input, expectedCode] of devkitCases) {
    const issues = checkDevkitImports(input);
    const hit = expectedCode === 'none' ? issues.length === 0 : issues.some((issue) => issue.startsWith(expectedCode));
    console.log(`${hit ? 'PASS' : 'FAIL'} mutation: ${name} -> ${issues.join('; ') || 'no issue'}`);
    if (!hit) failures += 1;
  }
  const total = cases.length + devkitCases.length;
  // The count comes from the case list, not from a literal: the literal said "7/7" while the list grew
  // to eight, and a self-test whose summary is typed by hand reports on itself.
  console.log(failures === 0 ? `layering self-test: ${String(total)}/${String(total)} mutations detected` : `layering self-test: ${String(failures)} missed`);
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
  const files = collectSourceFiles(root, packages);
  const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  issues.push(
    ...checkDevkitImports({
      rootDevDependencies: rootManifest.devDependencies ?? {},
      packages,
      files,
    }),
  );
  if (issues.length > 0) {
    for (const issue of issues) console.error(issue);
    process.exit(1);
  }
  console.log(`layering: ${packages.length} packages, ${files.length} files, 0 forbidden edges and 0 undeclared devkit imports`);
}
