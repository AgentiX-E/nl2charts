import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMPONENT_SPECS, HOST_FRAMEWORKS, createHostLibraryContract, hostAdapter } from '../src/host.js';
import { createReactLibraryContract } from '../src/react.js';
import type { HostFramework } from '../src/host.js';

const SRC = new URL('../src/', import.meta.url).pathname;
const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  exports: Record<string, { types: string; import: string; require: string }>;
  scripts: Record<string, string>;
};

const injection = {
  defineComponent: (name: string, props: readonly string[]) => ({ name, props }),
  createLibrary: (components: readonly unknown[]) => ({
    components,
    prompt: () => components.map((component) => (component as { name: string }).name).join(', '),
  }),
};

describe('the host contract names no framework, and proves it from the source', () => {
  const sources = readdirSync(SRC).filter((file) => file.endsWith('.ts'));

  it('has no source file importing a UI framework', () => {
    const offenders = sources.filter((file) => {
      const text = readFileSync(join(SRC, file), 'utf8');
      return /\bfrom\s+['"](?:react|react-dom|vue|svelte|@angular\/|@openuidev\/)/u.test(text) ||
        /\brequire\(\s*['"](?:react|react-dom|vue|svelte|@angular\/|@openuidev\/)/u.test(text);
    });
    expect(offenders).toEqual([]);
  });

  it('ships the host subpath next to the deprecated react one, both built from host.ts', () => {
    expect(Object.keys(PKG.exports).filter((entry) => entry === './host' || entry === './react')).toEqual(['./host', './react']);
    expect(PKG.exports['./host']?.import).toBe('./dist/host.js');
    expect(PKG.scripts.build).toContain('src/host.ts');
    // The deprecated alias is a module of its own; if it stopped being built the forwards would
    // resolve to nothing and an existing React integration would fail at import, not at call.
    expect(PKG.scripts.build).toContain('src/react.ts');
  });

  it('marks the React module deprecated in the file a reader opens first', () => {
    const text = readFileSync(join(SRC, 'react.ts'), 'utf8');
    expect(text).toContain('@deprecated');
    expect(text).toContain('nl2charts-openui/host');
  });
});

describe('the React name is the host name — the same function object', () => {
  it('aliases the implementation rather than wrapping it', () => {
    // Identity, not equivalence: a wrapper would be a second function to keep in step, and every
    // behaviour test of one would say nothing about the other.
    expect(createReactLibraryContract).toBe(createHostLibraryContract);
  });

  it('produces the same signatures and prompt from either name', () => {
    // The library object is the host's own — each call builds a fresh one, so it is compared by
    // what it carries rather than by identity. The parts this module owns must be equal.
    const old = createReactLibraryContract(injection);
    const current = createHostLibraryContract(injection);
    expect(old.signatures).toEqual(current.signatures);
    expect(old.prompt).toBe(current.prompt);
    expect(old.components).toEqual(current.components);
  });
});

describe('hostAdapter — five frameworks, one answer', () => {
  it('records the framework without changing the contract', () => {
    const base = createHostLibraryContract(injection);
    for (const framework of HOST_FRAMEWORKS) {
      const adapter = hostAdapter(framework, injection);
      expect(adapter.framework).toBe(framework);
      expect(adapter.signatures).toEqual(base.signatures);
      expect(adapter.prompt).toBe(base.prompt);
      expect(adapter.components).toHaveLength(base.components.length);
    }
  });

  it('gives every framework the same five signatures, byte for byte', () => {
    const signatures = HOST_FRAMEWORKS.map((framework) => hostAdapter(framework, injection).signatures.join('\n'));
    expect(new Set(signatures).size).toBe(1);
    expect(signatures[0]?.split('\n')).toHaveLength(COMPONENT_SPECS.length);
  });

  it('accepts a framework name that is not in the table, because it branches on nothing', () => {
    // The list is documentation and a test fixture; the type is the door. A host that calls itself
    // something else is still a host, and refusing it would be the coupling this module removes.
    const adapter = hostAdapter('solid' as HostFramework, injection);
    expect(adapter.framework).toBe('solid');
    expect(adapter.signatures).toEqual(createHostLibraryContract(injection).signatures);
  });

  it('keeps the injected library object, so the host still owns its own runtime', () => {
    const library = { prompt: () => 'from the host' };
    const adapter = hostAdapter('vue', { ...injection, createLibrary: () => library });
    expect(adapter.library).toBe(library);
    expect(adapter.prompt).toBe('from the host');
  });
});
