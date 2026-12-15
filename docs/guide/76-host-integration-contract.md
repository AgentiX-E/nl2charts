# The host integration contract

This chapter is the one a foreign repository reads before it pins `@agentix-e/nl2charts-openui` as
its presentation layer. It states which entry points exist, what each result shape guarantees,
which values are contract and which are diagnostic, how a host pins the contract, how data reaches a
renderer, and how a sibling repository consumes the packages when the public registry does not
carry them.

## 1. Entry points and exports

| entry | what it is for | what it pulls in |
| --- | --- | --- |
| `@agentix-e/nl2charts-openui` | compile, numeric guard, argument guard, merge, A2UI/email projection, error vocabulary, contract digests, scoring and cost | `acorn`, `spec`, `core`, `chart` |
| `@agentix-e/nl2charts-openui/host` | `hostAdapter`, `createHostLibraryContract`, `createHostDataRegistry`, `registerData`, `readData`, `clearData`, `numericPropNames`, `COMPONENT_SPECS`, `HOST_FRAMEWORKS` | the same, plus whatever the host injects |
| `@agentix-e/nl2charts-openui/react` | deprecated alias of `./host` — the same function objects, renamed | the same as `./host` |

The root entry exports `compileChart`, `assertNoDataLiterals`, `dataLiteralsIn`, `isDataComponent`,
`DATA_COMPONENTS`, `QueryArgs`, `assertQueryArgs`, `handleToolRequest`, `toToolSpecs`, `ERROR_MAP`,
`PRESENTATION_CODES`, `errorsToRepairPrompt`, `presentContractHash`, `componentSignaturesHash`,
`presentationCodesHash`, `hostContractDigest`, `markGroupsCoverChart`, `COMPONENT_SPECS`,
`signatureOf`, `numericPropNames`.

`createReactLibraryContract === createHostLibraryContract` holds as object identity: the old name is
a re-export of the same function, not a wrapper, so an existing React integration runs unchanged and
migration is a rename.

## 2. The compiled chart result

`compileChart({ question, rows, columns?, preferredMark?, title?, alt?, queryRef?, queryRefOrder? })`
returns a `CompiledChart`:

| field | meaning |
| --- | --- |
| `mark` | the mark the server chose |
| `decidedBy` | always `'server'` |
| `preferredMark?` / `preferredMarkAdopted` | what the caller asked for and whether the server happened to agree; the preference never decides the mark |
| `option` | the ECharts option the renderer draws |
| `props.queryRef` / `props.alt` | the component props passed to the host (`Nl2Chart` / `Nl2Table` / …) |
| `numericProps` | count of numbers found in `props`; `0` is the promise |
| `renderable` | whether the lint and support verdicts admit a render |
| `ir`, `lint`, `support` | the intermediate representation and diagnostics — inspection data, not a contract to parse |

An empty result set throws `NL2C_E_EMPTY_RESULT`; a shape no mark can draw throws
`NL2C_E_NOT_SUPPORTED` with the refused marks and their reasons. There is no partial chart.

## 3. Components and signatures

Five component specs form the host contract:

| component | signature | data-bearing |
| --- | --- | --- |
| `Nl2Chart` | `Nl2Chart(queryRef: string, alt: string, title?: string)` | yes |
| `Nl2Table` | `Nl2Table(queryRef: string, alt: string, pageSize?: number)` | yes |
| `MetricCard` | `MetricCard(queryRef: string, label: string, format?: string)` | yes |
| `Narrative` | `Narrative(text: string)` | yes |
| `Card` | `Card(title?: string, gap?: number, columns?: number)` | no (layout) |

A host implements these in its own framework, or uses a framework-free projection (A2UI, email). It
injects `defineComponent(name, props)` and `createLibrary(components)` into
`hostAdapter(framework, injection)`; `framework` is recorded and never branched on, so
`hostAdapter('solid', …)` is a supported call. `contract.prompt` comes from the host library when it
exposes `prompt()`, and falls back to `SYSTEM_PROMPT` otherwise.

## 4. The closed error set

`ERROR_MAP` has **18 entries**: 15 product codes (`NL2C_E_*`) and three presentation codes —
`A2UI_SURFACE_INVALID`, `EMAIL_UNSAFE`, `TOOL_ARGUMENT_DENIED`. Every entry carries `message`,
`repair` (an imperative sentence) and `retryable` (only outage codes are retryable).

`errorsToRepairPrompt(codes)` deduplicates and sorts the codes and returns one instruction per code.
An unknown code is not dropped: it maps to the honest "no mapping" message rather than a guessed
repair.

## 5. Contract digests and how to pin them

| digest | inputs | what a change means |
| --- | --- | --- |
| `presentContractHash()` | `PRESENT_CONTRACT` keys, `MARK_GROUPS` keys and each group's sorted marks | the marks contract moved; current value `8184e0b1` |
| `componentSignaturesHash()` | every `COMPONENT_SPECS` entry: name, data flag, rendered signature, prop declarations | a component or prop changed; a host that pins it must be rebuilt |
| `presentationCodesHash()` | `PRESENTATION_CODES` and every `ERROR_MAP` message, repair and `retryable` flag | the error vocabulary changed |
| `hostContractDigest()` | all three above in one value | the full host contract changed |

Pin `hostContractDigest()` at startup and fail closed when it differs from the value you built
against: that is the guard against one node rendering a different chart from another.
`presentContractHash()` alone does not move when a prop is added or a presentation code appears, and
its doc comment and the package README say so.

## 6. Data registry lifetime

Component props carry a `queryRef`; the rows arrive out of band. `registerData(queryRef, rows)` stores
by reference, `readData(queryRef)` returns them, and `clearData()` drops them. Those three
module-level functions are wrappers over one default registry.

The default is module state: one instance per loaded copy of the bundle, invisible across copies
(server and browser bundles, or two bundles in one page) and shared across tenants in one process.
For any of those cases create a registry per render session and pass it to the renderer:

```ts
const registry = createHostDataRegistry();
registry.registerData('q:1', rows);
```

Registries are isolated from each other and from the default. An empty `queryRef` is refused with
`registerData needs a queryRef`.

## 7. `queryRef` derivation

When `compileChart` receives no `queryRef`, it derives `query:${hashRows(rows)}`. `hashRows`
canonicalises each row (sorted keys, normalised values) and folds rows **in the order given**: two
identical result sets in different row orders produce different references. Pass
`queryRefOrder: 'sorted'` (or `hashRows(rows, { order: 'sorted' })`) to identify the row multiset
regardless of order, or supply your own `queryRef`. A host that caches rows by reference must know
which of these it is using.

## 8. Guard and spec synchronisation

`isDataComponent(name)` answers whether a component may not carry a numeric literal. `COMPONENT_SPECS`
is authoritative for which components exist and which are data-bearing; `DATA_COMPONENTS` is the
guard's set and keeps the five legacy chart names (`BarChart`, `LineChart`, `PieChart`, `AreaChart`,
`Series`) for backward compatibility beside the four data-bearing specs. A package test asserts that
every `COMPONENT_SPECS` entry marked `data: true` is guarded and that the legacy names are the only
names outside the specs, so adding a data-bearing component without guarding it fails the build.

## 9. Consuming the packages from a sibling repository

No `@agentix-e/nl2charts-*` package is published on the public registry yet, and an offline
workspace install from a sibling repository can fail on unrelated tarballs. The supported path is to
bundle the sources directly:

- entries: `packages/openui/src/index.ts` (`.`), `packages/openui/src/host.ts` (`./host`) and
  `packages/openui/src/react.ts` (deprecated `./react`);
- peers: `react`, `react-dom` and `zod` are optional — nothing in the sources imports them;
  `acorn`, `@agentix-e/nl2charts-spec`, `@agentix-e/nl2charts-spec/present`,
  `@agentix-e/nl2charts-core` and `@agentix-e/nl2charts-chart` are required at bundle time;
- contract exports: the root and host lists in section 1. `packages/openui/test/host.test.ts` reads
  the package README's export list and asserts each name resolves, so a rename fails this package's
  CI rather than the consumer's bundler;
- the workspace `tsconfig.json` maps both `@agentix-e/nl2charts-openui/host` and
  `@agentix-e/nl2charts-openui/react`, so source resolution reaches the canonical entry.

## 10. Which numbers are upstream

Numbers quoted in these documents belong to the instrument and corpus named beside them. Readings
measured upstream are not measurements of this package: `thesysdev/openui`'s token table (4,800 vs
10,180 JSON-Render vs 9,948 Thesys C1 JSON, measured upstream with tiktoken on GPT-5) is one such
row. This repository's own headline readings carry their corpus and run id — BIRD Mini-Dev on 496 of
498 questions, the dev split's three-arm progression (42.2% / 60.6–61.0% / 61.4–61.5%, and 63.0% with
prompts and selector), the guard's 29-attack 0.0% ASR with 100% utility against 69.0% unguarded, the
schema-linking recall@3 of 20.0% / 56.0% / 84.0%, and the semantic compiler's 200/200 equal results
with CTE reduction 7.40 → 4.88. When a document cites a number, it names the instrument that
produced it.

## What a host must not do

1. **Do not send SQL from the client.** `QueryArgs` refuses `sql`, `statement`, `query`, `ddl`,
   `script` and `exec` by name and refuses statement-shaped values under any name; tools accept a
   question or a `queryRef`.
2. **Do not put values in component props.** The numeric guard rejects numeric literals inside data
   components and bare arrays of numbers; values arrive through the registry under a `queryRef`.
3. **Do not let the model pick the mark.** `compileChart` decides on the server and records a caller
   preference as `preferredMarkAdopted` only when it coincides with the server's choice.
