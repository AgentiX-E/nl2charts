import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every import a reader copies out of the external docs must resolve against the workspace
 * packages that are actually published. Round 405 found two broken examples: guides 13 and 14
 * imported from a bare `@agentix-e/nl2charts` package that does not exist, and USAGE plus guide
 * 64 imported `createGraphLlmGenerator` from the `ai` root instead of its `/graph` subpath. The
 * test walks every Markdown file a user reads, resolves each `@agentix-e/nl2charts*` specifier
 * through the package's `exports` map, and checks that every named import is exported by the
 * target source file.
 */

const ROOT = join(__dirname, '..');

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

function packages(): readonly WorkspacePackage[] {
  const packagesDir = join(ROOT, 'packages');
  return readdirSync(packagesDir)
    .map((entry) => join(packagesDir, entry, 'package.json'))
    .filter((path) => existsSync(path))
    .map((path) => {
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
        name?: unknown;
        exports?: Record<string, unknown>;
      };
      return {
        name: String(manifest.name),
        dir: join(path, '..'),
        exports: manifest.exports ?? {},
      };
    });
}

function docsFiles(): readonly string[] {
  const files = ['docs/USAGE.md', 'docs/architecture.md', 'docs/glossary.md']
    .map((relative) => join(ROOT, relative))
    .filter((path) => existsSync(path));
  for (const directory of ['docs/guide', 'docs/runbooks']) {
    const path = join(ROOT, directory);
    if (!existsSync(path)) continue;
    for (const entry of readdirSync(path).sort()) {
      if (entry.endsWith('.md')) files.push(join(path, entry));
    }
  }
  return files;
}

function resolveSpecifier(specifier: string, all: readonly WorkspacePackage[]): { pkg: WorkspacePackage; subpath: string } | undefined {
  // Longest prefix first so `@agentix-e/nl2charts-ai/graph` is not mistaken for `@agentix-e/nl2charts`.
  const sorted = [...all].sort((left, right) => right.name.length - left.name.length);
  for (const pkg of sorted) {
    if (specifier === pkg.name) return { pkg, subpath: '.' };
    if (specifier.startsWith(`${pkg.name}/`)) return { pkg, subpath: `.${specifier.slice(pkg.name.length)}` };
  }
  return undefined;
}

function sourceFileFor(pkg: WorkspacePackage, subpath: string): string | undefined {
  const entry = pkg.exports[subpath];
  if (entry === undefined) return undefined;
  const importTarget = typeof entry === 'string'
    ? entry
    : (entry as { import?: string }).import;
  if (importTarget === undefined) return undefined;
  const relative = importTarget.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts').replace(/\.cjs$/, '.ts');
  const path = join(pkg.dir, relative);
  return existsSync(path) ? path : undefined;
}

function exportedNames(source: string, names: readonly string[]): { exported: Set<string>; missing: string[] } {
  const exported = new Set<string>();
  for (const match of source.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/gs)) {
    for (const part of (match[1] as string).split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      const name = cleaned.split(/\s+as\s+/).pop()?.trim();
      if (name !== undefined && name.length > 0) exported.add(name);
    }
  }
  for (const match of source.matchAll(/export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+([A-Za-z0-9_$]+)/g)) {
    exported.add(match[1] as string);
  }
  const missing = names.filter((name) => !exported.has(name));
  return { exported, missing };
}

interface ImportRef {
  readonly file: string;
  readonly specifier: string;
  readonly names: readonly string[];
}

function importsIn(file: string): readonly ImportRef[] {
  const text = readFileSync(file, 'utf8');
  const refs: ImportRef[] = [];
  const pattern = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'(@agentix-e\/[^']+)'/gs;
  for (const match of text.matchAll(pattern)) {
    const names = (match[1] as string)
      .split(',')
      .map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim() ?? '')
      .filter((name) => name.length > 0);
    refs.push({ file, specifier: match[2] as string, names });
  }
  return refs;
}

describe('external documentation imports', () => {
  const all = packages();
  const refs = docsFiles().flatMap(importsIn);

  it('resolves every @agentix-e specifier through a published package export', () => {
    expect(all.length).toBeGreaterThanOrEqual(9);
    expect(refs.length).toBeGreaterThan(50);
    const unresolved = refs.filter((ref) => {
      const resolved = resolveSpecifier(ref.specifier, all);
      if (resolved === undefined) return true;
      return sourceFileFor(resolved.pkg, resolved.subpath) === undefined;
    });
    expect(unresolved.map((ref) => `${ref.file.split(`${ROOT}/`)[1]}: ${ref.specifier}`)).toEqual([]);
  });

  it('imports only symbols the target package exports', () => {
    const broken: string[] = [];
    for (const ref of refs) {
      const resolved = resolveSpecifier(ref.specifier, all);
      if (resolved === undefined) continue;
      const source = sourceFileFor(resolved.pkg, resolved.subpath);
      if (source === undefined) continue;
      const { missing } = exportedNames(readFileSync(source, 'utf8'), ref.names);
      for (const name of missing) {
        broken.push(`${ref.file.split(`${ROOT}/`)[1]}: ${name} from ${ref.specifier}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('does not import a bare unscoped package name that the workspace never publishes', () => {
    const bare = refs.filter((ref) => ref.specifier === '@agentix-e/nl2charts');
    expect(bare).toEqual([]);
  });
});
