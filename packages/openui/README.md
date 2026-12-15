# @agentix-e/nl2charts-openui

The optional presentation adapter. It translates the trusted chart kernel into a generative-UI
host's protocol — components, tools, messages, errors — and decides nothing the kernel decides.

Install it only if your host speaks a generative-UI protocol. A host that renders ECharts
directly needs `@agentix-e/nl2charts-chart` and nothing here.

```bash
pnpm add @agentix-e/nl2charts-openui
```

## Three entries

| entry | what it is for | what it pulls in |
| --- | --- | --- |
| `@agentix-e/nl2charts-openui` | prompt, argument boundary, merge, A2UI and email projection, chart compilation, scoring and cost | `acorn`, `spec`, `core`, `chart` |
| `@agentix-e/nl2charts-openui/host` | component specs, an injected host library, the data registry | the same, plus whatever the host injects |
| `@agentix-e/nl2charts-openui/react` | **deprecated** alias of `/host` — the same functions, renamed | the same as `/host` |

`/host` is the canonical entry and names no framework: a host passes its own `defineComponent` and
`createLibrary` and receives the component table assembled into its library. React, Vue, Svelte and
Angular hosts all call the same function; `createReactLibraryContract` and the `ReactLibrary*` types
remain as deprecated aliases of the *same* function object (`toBe`, not an equivalent wrapper), so an
existing React integration runs unchanged and will keep working for at least one major version.

```ts
import { hostAdapter } from '@agentix-e/nl2charts-openui/host';

const contract = hostAdapter('vue', { defineComponent, createLibrary });
contract.prompt;      // rendered from the same component table
contract.signatures;  // what the components were built from
```

`react`, `react-dom` and `zod` are optional peers. Nothing in the main entry imports a UI
framework, so a server can generate a prompt and answer a tool call without one.

## What it guarantees, and how

- **The model never writes a value.** `assertNoDataLiterals` parses the program with acorn and
  refuses a numeric literal inside a data component, or a bare array of numbers, wherever it
  appears. A string that contains a digit is not a violation; a member call is.
- **The server decides the mark.** `compileChart` runs `profileRows → recommendChart →
  toChartIR → lint → supportOf → compileToECharts` and returns `decidedBy: 'server'`. A caller's
  `preferredMark` is recorded as `preferredMarkAdopted: false` rather than honoured.
- **A tool takes a reference, not a statement.** `QueryArgs` accepts a closed list of arguments;
  `sql`, `statement`, `query`, `ddl`, `script` and `exec` are refused by name, and a value that
  looks like a statement is refused under any name.
- **What leaves the process is sanitized, and the verdict is re-read.** `toEmail` strips scripts,
  event handlers, external references and `foreignObject`, then scans its own output and reports
  `safe`.
- **A refusal is a reply.** Every code in the product's closed set is mapped to a message and a
  repair instruction; an unmapped code reaches a host as an honest "no mapping" rather than a
  guess.

## Data arrives by reference

Component props carry a `queryRef` and an `alt` sentence, and the rows are handed to the renderer
through `registerData`. That is what keeps `numericProps` at zero: the props object that reaches a
React element contains no number, and the numbers travel through a channel the model never writes.

## Pinning the host contract

Three fingerprints are exposed, with different scopes:

| fingerprint | covers | when to pin it |
| --- | --- | --- |
| `presentContractHash()` | `PRESENT_CONTRACT` keys, `MARK_GROUPS` keys and each group's sorted marks | a host that enforces the marks alone (stable value `8184e0b1`) |
| `componentSignaturesHash()` | every `COMPONENT_SPECS` entry: name, data flag, rendered signature and prop declarations | a host that implements the components |
| `presentationCodesHash()` | `PRESENTATION_CODES` and every `ERROR_MAP` message, repair and `retryable` flag | a host that maps failures into its own problem document |
| `hostContractDigest()` | all three above in one value | the default pin for a host that renders, validates and maps failures |

`presentContractHash()` deliberately does not move when a prop is added to `Nl2Chart` or a new
presentation code appears; pin `hostContractDigest()` if that drift must fail closed.

## The data registry belongs to a render session

`registerData` / `readData` / `clearData` are thin wrappers over one module-level default
registry kept for current callers. A server serving two tenants, or a page that evaluates two
copies of the bundle, should create its own registry and hand it to its renderer:

```ts
const registry = createHostDataRegistry();
registry.registerData('q:1', rows);
```

Registries do not see each other's rows, and an empty `queryRef` is refused the same way.

## `queryRef` derivation

`compileChart` derives `query:${hashRows(rows)}` when the caller supplies no reference. Rows are
canonicalised per row (sorted keys, normalised values); **row order is part of the identity** by
default, so the same rows in another order are another reference. Pass `queryRefOrder: 'sorted'`
to identify the row multiset regardless of order. A host caching rows by reference must preserve
the order the compiler saw or ask for the sorted form.

## The guard and the specs

`isDataComponent(name)` answers whether a component may not carry a numeric literal. A package
test asserts that every `COMPONENT_SPECS` entry marked `data: true` is guarded, and that the only
names outside the specs are the five legacy chart names (`BarChart`, `LineChart`, `PieChart`,
`AreaChart`, `Series`) kept for backward compatibility — a new data component cannot be added
without failing the build.

## Embedding from source

A sibling repository that cannot install the workspace packages may bundle the package sources
directly. The supported entry list is exactly:

- `packages/openui/src/index.ts` (entry `.`)
- `packages/openui/src/host.ts` (entry `./host`)
- `packages/openui/src/react.ts` (deprecated alias, entry `./react`)

The peer requirements are the ones in `package.json`: `react`, `react-dom` and `zod` are optional
peers (nothing in the sources imports them), while `acorn` and the workspace packages
`@agentix-e/nl2charts-{spec,core,chart}` plus `@agentix-e/nl2charts-spec/present` are required at
bundle time. The exports a host may rely on as contract are:

`compileChart`, `assertNoDataLiterals`, `dataLiteralsIn`, `isDataComponent`, `DATA_COMPONENTS`,
`QueryArgs`, `assertQueryArgs`, `handleToolRequest`, `toToolSpecs`, `ERROR_MAP`,
`PRESENTATION_CODES`, `errorsToRepairPrompt`, `COMPONENT_SPECS`, `signatureOf`, `numericPropNames`,
`presentContractHash`, `componentSignaturesHash`, `presentationCodesHash`, `hostContractDigest`,
`markGroupsCoverChart`, `hostAdapter`, `createHostLibraryContract`, `createHostDataRegistry`,
`registerData`, `readData`, `clearData`, `HOST_FRAMEWORKS`.

`packages/openui/test/host.test.ts` reads this list and asserts every name is exported, so a
rename fails this package's CI rather than the consumer's bundler.

## Licence

Apache-2.0.
