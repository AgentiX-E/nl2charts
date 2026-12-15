/**
 * The host subpath: injection, not import.
 *
 * A generative-UI host supplies two factories — `defineComponent` and `createLibrary` — and gets
 * back the component table assembled into that host's library, the prompt rendered from the same
 * table, and the signatures the components were built from. Nothing here imports `react`,
 * `react-dom`, `vue`, `svelte` or `@openuidev/*`: a host that has an SDK wires it, and a host that
 * does not still gets the specs, the data registry and the prompt.
 *
 * The name is `host` and not `react` because the file never contained a React import. It was
 * called `react.ts` for one release, with `ReactLibraryInjection` /
 * `createReactLibraryContract`, and the name did real damage: a Vue or Svelte team reading the
 * exports table concluded the adapter was React-only and skipped the subpath. Both names remain
 * as deprecated aliases in `react.ts` — re-exports of the *same* function, not wrappers, so an
 * existing call keeps working and a test can assert identity rather than equivalence.
 *
 * The data registry is the other half of the numeric-free guarantee. Component props carry a
 * `queryRef`, and the rows that reference names are handed to the renderer out of band through
 * `registerData`. The consequence is a property a test can check: the props object that reaches a
 * rendered element contains no number, and the numbers arrive through a channel the model never
 * writes to.
 */
import { COMPONENT_SPECS, numericPropNames as numericPropsOf, signatureOf } from './specs.js';
import type { ComponentSpec } from './specs.js';
import { PROMPT_OPTIONS } from './prompt.js';
import type { PromptLibrary } from './prompt.js';

export { COMPONENT_SPECS };
export { normalizeOption } from './ssr.js';

/** A row set a renderer may draw, keyed by the reference a component prop names. */
export type DataRows = readonly Readonly<Record<string, unknown>>[];

/** One render session's data registry: the rows a component may read, scoped to the caller. */
export interface HostDataRegistry {
  /** Hand a result set to the renderer. Stored by reference and not copied: a chart of 50k rows is not a value to clone. */
  registerData(queryRef: string, rows: DataRows): void;
  /** The rows a component asked for, or `undefined` when this registry never saw the reference. */
  readData(queryRef: string): DataRows | undefined;
  /** Drop every registration in this registry. */
  clearData(): void;
}

/**
 * A fresh data registry.
 *
 * The module-level functions below are a default instance kept for current callers. A server that
 * compiles descriptors for one tenant while another tenant's request is in flight, or a page that
 * evaluates two copies of this bundle, must create its own registry and pass it to the renderer:
 * a module-scoped map is invisible across bundle copies and shared across tenants.
 */
export function createHostDataRegistry(): HostDataRegistry {
  const data = new Map<string, DataRows>();
  return {
    registerData(queryRef, rows) {
      if (queryRef.length === 0) throw new Error('registerData needs a queryRef');
      data.set(queryRef, rows);
    },
    readData(queryRef) {
      return data.get(queryRef);
    },
    clearData() {
      data.clear();
    },
  };
}

const DEFAULT_DATA = createHostDataRegistry();

/** Hand a result set to the renderer. Stored by reference and not copied: a chart of 50k rows is not a value to clone. */
export function registerData(queryRef: string, rows: DataRows): void {
  DEFAULT_DATA.registerData(queryRef, rows);
}

/** The rows a component asked for, or `undefined` when the host never registered them. */
export function readData(queryRef: string): DataRows | undefined {
  return DEFAULT_DATA.readData(queryRef);
}

/** Drop every registration. Called by a host between renders so one request cannot read another's data. */
export function clearData(): void {
  DEFAULT_DATA.clearData();
}

/** The props a spec declares with a numeric type — `Card` has two, `Nl2Chart` none. */
export function numericPropNames(spec: ComponentSpec): readonly string[] {
  return numericPropsOf(spec);
}

/** What the host supplies; each is one of its own SDK's functions, unmodified. */
export interface HostLibraryInjection {
  /** `(name, props, slots) => component` — the host's component factory. */
  readonly defineComponent: (name: string, props: readonly string[]) => unknown;
  /** `(components) => library` — the host's library builder. */
  readonly createLibrary: (components: readonly unknown[]) => unknown;
  readonly specs?: readonly ComponentSpec[];
}

export interface HostLibraryContract {
  /** The host's library object, as it returned it. Opaque here by design. */
  readonly library: unknown;
  readonly components: readonly unknown[];
  /** The signatures the components were built from, so a caller can render a prompt card. */
  readonly signatures: readonly string[];
  /** The prompt, from the library when it can speak, from the static table otherwise. */
  readonly prompt: string;
}

/**
 * The host frameworks this contract has been exercised with.
 *
 * A list, not a switch: nothing below branches on these names, and adding a sixth host is a string
 * rather than an edit to this module. It exists so a test can assert that every name produces the
 * same signatures from the same table — the property that makes "framework-agnostic" checkable.
 */
export const HOST_FRAMEWORKS = ['react', 'vue', 'svelte', 'angular', 'openui', 'custom'] as const;
export type HostFramework = (typeof HOST_FRAMEWORKS)[number];

/**
 * Assemble the host's library from the component table.
 *
 * The order of the components is the table's order, because the prompt is rendered from the same
 * list and two orders would be two prompts. A library that cannot answer `prompt()` is not an
 * error: the static fallback is a complete prompt, and refusing here would make a host that only
 * wants components implement a method it does not need.
 */
export function createHostLibraryContract(injection: HostLibraryInjection): HostLibraryContract {
  const specs = injection.specs ?? COMPONENT_SPECS;
  const components = specs.map((spec) => injection.defineComponent(spec.name, spec.props.map((prop) => prop.name)));
  const library = injection.createLibrary(components);
  const speaks = typeof library === 'object' && library !== null && typeof (library as PromptLibrary).prompt === 'function';
  return {
    library,
    components,
    signatures: specs.map((spec) => signatureOf(spec)),
    prompt: speaks ? (library as PromptLibrary).prompt() : PROMPT_OPTIONS.system,
  };
}

/** A contract that remembers which host built it, for provenance in a trace. */
export interface HostAdapter extends HostLibraryContract {
  readonly framework: HostFramework;
}

/**
 * Name the host that assembled a contract.
 *
 * The framework is recorded and never consulted: a `svelte` adapter that behaved differently from a
 * `react` one would be two adapters, and the point of this module is that there is one. What it buys
 * is a trace that says which renderer drew a dashboard, and a test that can name five hosts and get
 * one answer.
 */
export function hostAdapter(framework: HostFramework, injection: HostLibraryInjection): HostAdapter {
  return { framework, ...createHostLibraryContract(injection) };
}
