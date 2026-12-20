import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Claims the external user-facing documents make about the shipped tree, checked against the
 * tree itself.
 *
 * Round 435 found three drifts the existing gates could not see: `USAGE.md` required Node 22
 * while `package.json` declared 20.19 (and the installation guide agreed with the manifest),
 * the installation guide quoted a `pnpm verify` receipt from a nine-package tree after the
 * tenth package shipped, and three package READMEs omitted real subpath exports
 * (`ai/graph`, `node/cache`, `spec/present`). The inventory gate counts packages and the
 * import gate resolves imports a reader copies, but neither compares the runtime floor, the
 * quoted gate receipt or the complete subpath list against the source of truth. These tests
 * close that gap so a stale sentence fails the suite instead of shipping.
 */

const ROOT = resolve(__dirname, '..');

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly exports: readonly string[];
}

function publishablePackages(): readonly WorkspacePackage[] {
  const packagesDir = join(ROOT, 'packages');
  return readdirSync(packagesDir)
    .map((entry) => join(packagesDir, entry, 'package.json'))
    .filter((path) => existsSync(path))
    .map((path) => {
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
        name?: unknown;
        private?: unknown;
        exports?: Record<string, unknown>;
      };
      return {
        name: String(manifest.name),
        dir: join(path, '..'),
        exports: Object.keys(manifest.exports ?? {}).filter((key) => key !== '.'),
      };
    })
    .filter((pkg) => pkg.name.startsWith('@agentix-e/'))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function read(relative: string): string {
  return readFileSync(join(ROOT, relative), 'utf8');
}

describe('external documents match the shipped tree', () => {
  it('every package README names every exported subpath with its full scoped specifier', () => {
    const missing: string[] = [];
    for (const pkg of publishablePackages()) {
      const readme = readFileSync(join(pkg.dir, 'README.md'), 'utf8');
      for (const key of pkg.exports) {
        const specifier = `${pkg.name}/${key.slice(2)}`;
        if (!readme.includes(specifier)) missing.push(`${pkg.name}: ${specifier}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('the Node floor quoted by the user documents is the one package.json declares', () => {
    const root = JSON.parse(read('package.json')) as { engines?: { node?: string } };
    const floor = /(\d+\.\d+)/.exec(root.engines?.node ?? '')?.[1];
    expect(floor).toBeDefined();
    const documents = ['README.md', 'docs/USAGE.md', 'docs/guide/02-installation.md'];
    for (const document of documents) {
      const text = read(document);
      expect(text, `${document} should quote the Node floor ${String(floor)}`).toContain(String(floor));
      expect(text, `${document} should not claim a floor above the manifest`).not.toMatch(
        /Node(?:\.js)?\s*(?:≥|>=)\s*(?:2[2-9]|[3-9]\d)/,
      );
    }
  });

  it('the user documents say the packages are published at the shared package version', () => {
    const versions = new Set(
      publishablePackages().map((pkg) =>
        String((JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as { version?: unknown }).version),
      ),
    );
    expect(versions.size).toBe(1);
    const version = [...versions][0]!;
    const documents = ['README.md', 'docs/USAGE.md', 'docs/guide/02-installation.md'];
    for (const document of documents) {
      const text = read(document);
      expect(text, `${document} should name the published version ${version}`).toContain(version);
      expect(text, `${document} must not claim the packages are unpublished`).not.toMatch(
        /not published to npm|npm packages are not published|prepared for\s+publication|wait for the first publish/i,
      );
    }
    const guide = read('docs/guide/02-installation.md');
    expect(guide).toContain('## From npm');
    expect(guide).toContain('npm install @agentix-e/nl2charts-spec @agentix-e/nl2charts-core');
  });

  it('the installation guide quotes the current verify receipt', () => {
    const packages = publishablePackages();
    const counts = new Map<string, number>();
    const surface = JSON.parse(read('api-surface.json')) as Record<string, readonly string[]>;
    let symbols = 0;
    for (const [entry, names] of Object.entries(surface)) {
      const owner = entry.split('/')[0]!;
      counts.set(owner, (counts.get(owner) ?? 0) + 1);
      symbols += names.length;
    }
    const guide = read('docs/guide/02-installation.md');
    expect(guide).toContain(`coverage gate: ${String(packages.length)} packages, all dimensions >= 95%`);
    expect(guide).toContain(`layering: ${String(packages.length)} packages, 0 forbidden edges`);
    expect(guide).toContain(
      `api surface: ${String(symbols)} symbols across ${String(counts.size)} packages, no drift`,
    );
  });

  it('USAGE documents the shipped server entry point and its guide', () => {
    const usage = read('docs/USAGE.md');
    expect(usage).toContain('@agentix-e/nl2charts-cli mcp --db');
    expect(usage).toContain('guide/75-running-the-server.md');
    expect(usage).toContain('guide/77-observability-metrics-and-callbacks.md');
    expect(usage).toContain('guide/78-microglia-connector.md');
  });

  it('user-facing documents never spell a package subpath without its scope', () => {
    const documents = [
      'README.md',
      'docs/USAGE.md',
      ...readdirSync(join(ROOT, 'docs/guide'))
        .filter((entry) => entry.endsWith('.md'))
        .map((entry) => `docs/guide/${entry}`),
      ...publishablePackages().map((pkg) => {
        const relative = pkg.dir.slice(ROOT.length + 1);
        return `${relative}/README.md`;
      }),
    ];
    const unscoped = /(?<!@agentix-e\/)nl2charts-(?:spec|core|ai|node|chart|studio|mcp|cli|devkit|openui)\/[a-z][a-z-]*/g;
    const offenders: string[] = [];
    for (const document of documents) {
      for (const match of read(document).matchAll(unscoped)) offenders.push(`${document}: ${match[0]}`);
    }
    expect(offenders).toEqual([]);
  });
});
