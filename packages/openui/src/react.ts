/**
 * The React subpath: injection, not import.
 *
 * The main entry must stay framework-free, so the React library is assembled here from functions
 * the host passes in — `defineComponent` and `createLibrary`. Nothing in this file imports
 * `react`, `react-dom` or `@openuidev/*`; a host that has the SDK wires it, and a host that does
 * not still gets the specs, the data registry and the prompt.
 *
 * The data registry is the other half of the numeric-free guarantee. Component props carry a
 * `queryRef`, and the rows that reference names are handed to the renderer out of band through
 * `registerData`. The consequence is a property a test can check: the props object that reaches a
 * React element contains no number, and the numbers arrive through a channel the model never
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

const DATA = new Map<string, DataRows>();

/** Hand a result set to the renderer. Stored by reference and not copied: a chart of 50k rows is not a value to clone. */
export function registerData(queryRef: string, rows: DataRows): void {
  if (queryRef.length === 0) throw new Error('registerData needs a queryRef');
  DATA.set(queryRef, rows);
}

/** The rows a component asked for, or `undefined` when the host never registered them. */
export function readData(queryRef: string): DataRows | undefined {
  return DATA.get(queryRef);
}

/** Drop every registration. Called by a host between renders so one request cannot read another's data. */
export function clearData(): void {
  DATA.clear();
}

/** The props a spec declares with a numeric type — `Card` has two, `Nl2Chart` none. */
export function numericPropNames(spec: ComponentSpec): readonly string[] {
  return numericPropsOf(spec);
}

/** What the host supplies; each is one of its own SDK's functions, unmodified. */
export interface ReactLibraryInjection {
  /** `(name, props, slots) => component` — the host's component factory. */
  readonly defineComponent: (name: string, props: readonly string[]) => unknown;
  /** `(components) => library` — the host's library builder. */
  readonly createLibrary: (components: readonly unknown[]) => unknown;
  readonly specs?: readonly ComponentSpec[];
}

export interface ReactLibraryContract {
  /** The host's library object, as it returned it. Opaque here by design. */
  readonly library: unknown;
  readonly components: readonly unknown[];
  /** The signatures the components were built from, so a caller can render a prompt card. */
  readonly signatures: readonly string[];
  /** The prompt, from the library when it can speak, from the static table otherwise. */
  readonly prompt: string;
}

/**
 * Assemble the host's library from the component table.
 *
 * The order of the components is the table's order, because the prompt is rendered from the same
 * list and two orders would be two prompts. A library that cannot answer `prompt()` is not an
 * error: the static fallback is a complete prompt, and refusing here would make a host that only
 * wants components implement a method it does not need.
 */
export function createReactLibraryContract(injection: ReactLibraryInjection): ReactLibraryContract {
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
