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

## Licence

Apache-2.0.
