import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Every external package a published `src` file imports must be installable from the manifest.
 *
 * The 1.1.0 sweep found `@agentix-e/nl2charts-otel` importing `@opentelemetry/api` at module load
 * while declaring it in `peerDependenciesMeta` as optional: `npm install @agentix-e/nl2charts-otel`
 * alone produced a package that failed with ERR_MODULE_NOT_FOUND on the first import, and the
 * README's "optional peers" sentence described the opposite of what the code does. Optional peers
 * are for packages the code reaches only when the host supplies it (injected providers, lazily
 * imported drivers); a static import is a hard runtime requirement.
 *
 * This test scans every `packages/<pkg>/src` file with the TypeScript preprocessor, which sees
 * static, type-only, re-exported, dynamic-import and `require` specifiers and ignores comments and
 * string literals. A bare specifier passes only when its package is a runtime dependency, an
 * optional dependency (the lazy drivers), or a required peer.
 */
const PACKAGES = join(process.cwd(), 'packages');

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** Source files under one package's `src` directory. */
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

/** Why a specifier is not installable from the manifest, or `undefined` when it is. */
export function undeclaredReason(manifest: Manifest, specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('node:') || specifier.startsWith('@agentix-e/nl2charts-')) {
    return undefined;
  }
  const name = packageNameOf(specifier);
  if (manifest.dependencies && name in manifest.dependencies) return undefined;
  if (manifest.optionalDependencies && name in manifest.optionalDependencies) return undefined;
  if (manifest.peerDependencies && name in manifest.peerDependencies) {
    const optional = manifest.peerDependenciesMeta?.[name]?.optional === true;
    return optional ? `optional peer ${name} is imported by src, which needs it installed` : undefined;
  }
  return `${name} is imported by src but not declared in the manifest`;
}

describe('published sources only import packages the manifest installs', () => {
  const shortNames = readdirSync(PACKAGES).sort();

  it('every package src file resolves every external import from its manifest', () => {
    const issues: string[] = [];
    let scanned = 0;
    for (const short of shortNames) {
      const dir = join(PACKAGES, short);
      let manifest: Manifest;
      try {
        manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
      } catch {
        continue;
      }
      for (const file of sourceFiles(join(dir, 'src'))) {
        scanned += 1;
        const content = readFileSync(file, 'utf8');
        for (const imported of ts.preProcessFile(content, true, true).importedFiles) {
          const reason = undeclaredReason(manifest, imported.fileName);
          if (reason !== undefined) {
            issues.push(`${manifest.name ?? short}: ${relative(PACKAGES, file)} imports ${imported.fileName} — ${reason}`);
          }
        }
      }
    }
    expect(scanned).toBeGreaterThan(0);
    expect(issues).toEqual([]);
  });

  it('treats a statically imported package as required, an injected or lazily imported one as optional', () => {
    // The rule is demonstrated on manifests rather than only on today's tree: a static import of an
    // optional peer is refused, while the lazy driver pattern (an optional dependency) and a
    // relative/internal import are allowed.
    const manifest: Manifest = {
      peerDependencies: { '@opentelemetry/api': '^1.9.0', 'react': '>=18' },
      peerDependenciesMeta: { '@opentelemetry/api': { optional: true }, react: { optional: true } },
      optionalDependencies: { lbug: '0.14.3' },
      dependencies: { zod: '^4.0.0' },
    };
    expect(undeclaredReason(manifest, '@opentelemetry/api')).toBe(
      'optional peer @opentelemetry/api is imported by src, which needs it installed',
    );
    expect(undeclaredReason(manifest, 'lbug')).toBeUndefined();
    expect(undeclaredReason(manifest, 'zod')).toBeUndefined();
    expect(undeclaredReason(manifest, '@agentix-e/nl2charts-core')).toBeUndefined();
    expect(undeclaredReason(manifest, 'node:fs')).toBeUndefined();
    expect(undeclaredReason(manifest, './local.js')).toBeUndefined();
    expect(undeclaredReason(manifest, 'left-pad')).toBe('left-pad is imported by src but not declared in the manifest');

    const requiredPeer: Manifest = { peerDependencies: { '@opentelemetry/api': '^1.9.0' } };
    expect(undeclaredReason(requiredPeer, '@opentelemetry/api')).toBeUndefined();
  });
});
