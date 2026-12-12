/**
 * The React spelling of `./host` — kept, and deprecated.
 *
 * This file used to be the implementation, and its name was the only thing React about it: there
 * is no `import 'react'` here or in the module it now forwards to, `react` and `react-dom` are
 * optional peers, and the two arguments a caller passes are its own SDK's functions. The name was
 * therefore a claim the code did not make, and it cost the plugin every Vue and Svelte host that
 * read the exports table and moved on.
 *
 * The implementation moved to `host.ts`; this module re-exports it. Re-exports, not wrappers:
 * `createReactLibraryContract === createHostLibraryContract` holds, so a caller that never migrates
 * is running the same function object rather than an equivalent one — which is what lets the
 * migration be a rename instead of a re-verification.
 *
 * @deprecated Import from `@agentix-e/nl2charts-openui/host` instead. These aliases will be removed
 * in the next major version; they are kept for at least one major version so an existing React
 * integration does not have to change to stay correct.
 */
export {
  clearData,
  createHostLibraryContract as createReactLibraryContract,
  hostAdapter,
  numericPropNames,
  readData,
  registerData,
  COMPONENT_SPECS,
  HOST_FRAMEWORKS,
  normalizeOption,
} from './host.js';
export type {
  DataRows,
  HostAdapter as ReactHostAdapter,
  HostFramework,
  HostLibraryContract as ReactLibraryContract,
  HostLibraryInjection as ReactLibraryInjection,
} from './host.js';
