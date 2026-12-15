/**
 * `@agentix-e/nl2charts-openui` — the optional presentation adapter.
 *
 * It translates: the trusted kernel's ports, contracts and errors on one side, a generative-UI
 * host's components, tools and messages on the other. It decides nothing the kernel decides —
 * the mark, the guard, the provenance and the semantic compilation all stay in `core` and
 * `chart` — and it imports no framework: a host's component factories arrive through `/host` as
 * injected functions, with `/react` kept as the deprecated spelling of the same entry.
 *
 * The modules are grouped by the question they answer:
 *
 * | question | module |
 * | --- | --- |
 * | may this program write data? | `numeric-guard` |
 * | what changed between two programs? | `merge` |
 * | what may a tool accept? | `tools` |
 * | what does a renderer receive? | `a2ui` |
 * | what do we tell the model when it fails? | `errors` |
 * | what prompt describes the components? | `prompt` and `specs` |
 * | is the frozen contract the one we built against? | `contract` |
 * | what chart does this result set produce? | `adapter` |
 * | did it actually help? | `scoring` and `bill` |
 * | what did we render, and from what data? | `ssr` |
 */
export { DATA_COMPONENTS, assertNoDataLiterals, dataLiteralsIn, isDataComponent } from './numeric-guard.js';
export type { DataComponent, DataLiteralFinding } from './numeric-guard.js';
export { mergeStatements, parseStatements, patchShare, pruneUnreachable, serialize } from './merge.js';
export type { NamedStatement } from './merge.js';
export { DENIED_ARGS, QueryArgs, assertQueryArgs, handleToolRequest, toToolSpecs } from './tools.js';
export type { HostToolDefinition, HostToolSpec, QueryArgsResult, QueryArgsValue, ToolResponse } from './tools.js';
export { isSafeSvg, sanitizeSvg, surfaceId, toA2uiSurface, toEmail } from './a2ui.js';
export type { A2uiComponent, A2uiMessage, A2uiSurface, EmailDocument, EmailOptions } from './a2ui.js';
export { ERROR_MAP, PRESENTATION_CODES, errorsToRepairPrompt } from './errors.js';
export type { ErrorMapping, PresentationCode } from './errors.js';
export { GUARDRAIL_RULES, PROMPT_OPTIONS, SYSTEM_PROMPT, buildNativePromptOptions, nativeSystemPrompt } from './prompt.js';
export type { PromptLibrary, PromptOptions } from './prompt.js';
export { COMPONENT_SPECS, numericPropNames, signatureOf } from './specs.js';
export type { ComponentPropSpec, ComponentSpec, PropType } from './specs.js';
export {
  MARK_GROUPS,
  PRESENT_CONTRACT,
  componentSignaturesHash,
  coreImportGraphHash,
  hostContractDigest,
  markGroupsCoverChart,
  presentContractHash,
  presentationCodesHash,
} from './contract.js';
export { compileChart, numericValuesIn } from './adapter.js';
export type { ChartComponentProps, CompileChartRequest, CompiledChart } from './adapter.js';
export { aaVerdict, exactSetMatch, f1AtK, mcnemarExact, pairedBootstrap } from './scoring.js';
export type { BootstrapOptions, Interval, PairedBootstrap, Row, Verdict } from './scoring.js';
export { billHash, costOf, recomputeBill } from './bill.js';
export type { Bill, BillRecord, Tariff, Usage } from './bill.js';
export { dataFromOption, normalizeOption, optionCarriesData, optionToSvg } from './ssr.js';
export type { Renderer } from './ssr.js';
