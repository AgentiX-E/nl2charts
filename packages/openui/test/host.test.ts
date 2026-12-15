import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMPONENT_SPECS, HOST_FRAMEWORKS, clearData, createHostDataRegistry, createHostLibraryContract, hostAdapter, readData, registerData } from '../src/host.js';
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

describe('the data registry — one session, one map', () => {
  it('keeps two registries isolated from each other and from the default instance', () => {
    const first = createHostDataRegistry();
    const second = createHostDataRegistry();
    const rows = [{ total: 7 }];
    first.registerData('q:1', rows);
    expect(first.readData('q:1')).toBe(rows);
    expect(second.readData('q:1')).toBeUndefined();
    expect(readData('q:1')).toBeUndefined();
    second.registerData('q:2', rows);
    first.clearData();
    expect(first.readData('q:1')).toBeUndefined();
    expect(second.readData('q:2')).toBe(rows);
  });

  it('keeps the module-level functions as the default registry', () => {
    const rows = [{ total: 3 }];
    registerData('q:3', rows);
    expect(readData('q:3')).toBe(rows);
    clearData();
    expect(readData('q:3')).toBeUndefined();
  });

  it('refuses an empty query reference in a scoped registry', () => {
    expect(() => createHostDataRegistry().registerData('', [])).toThrow('registerData needs a queryRef');
  });
});

describe('source and package resolution tell the same story', () => {
  it('maps the canonical host subpath in tsconfig paths', () => {
    const tsconfig = JSON.parse(readFileSync(new URL('../../../tsconfig.json', import.meta.url), 'utf8')) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    expect(tsconfig.compilerOptions.paths['@agentix-e/nl2charts-openui/host']).toEqual(['packages/openui/src/host.ts']);
    expect(tsconfig.compilerOptions.paths['@agentix-e/nl2charts-openui/react']).toEqual(['packages/openui/src/react.ts']);
  });
});

describe('the documented embed-from-source contract', () => {
  const CONTRACT_EXPORTS = [
    'compileChart',
    'assertNoDataLiterals',
    'dataLiteralsIn',
    'isDataComponent',
    'DATA_COMPONENTS',
    'QueryArgs',
    'assertQueryArgs',
    'handleToolRequest',
    'toToolSpecs',
    'ERROR_MAP',
    'PRESENTATION_CODES',
    'errorsToRepairPrompt',
    'COMPONENT_SPECS',
    'signatureOf',
    'numericPropNames',
    'presentContractHash',
    'componentSignaturesHash',
    'presentationCodesHash',
    'hostContractDigest',
    'markGroupsCoverChart',
    'hostAdapter',
    'createHostLibraryContract',
    'createHostDataRegistry',
    'registerData',
    'readData',
    'clearData',
    'HOST_FRAMEWORKS',
  ];

  it('names the recipe, its entries and its peers in the package README', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('## Embedding from source');
    expect(readme).toContain('packages/openui/src/host.ts');
    expect(readme).toContain('`react`, `react-dom` and `zod` are optional');
    for (const name of CONTRACT_EXPORTS) expect(readme, name).toContain(`\`${name}\``);
  });

  it('resolves every listed contract export from the source entries', async () => {
    const root = await import('../src/index.js');
    const host = await import('../src/host.js');
    const available = new Set([...Object.keys(root), ...Object.keys(host)]);
    for (const name of CONTRACT_EXPORTS) expect(available.has(name), name).toBe(true);
  });
});
