# The provider seam: one file that knows a vendor

Round 507a closed the first instance of a defect that had been repeated across the eval harness:
an embedding tier branched on a vendor name, a base url and a key variable. The audit that
followed found the same shape in nineteen other eval files. The answer is not a rule "prefer a
constant"; it is a boundary:

> A vendor is a data record. The code that talks to a provider never spells one.

There are two halves to that boundary, and both are needed.

- `packages/ai` owns the contracts (`EmbeddingProvider`, `LlmProvider`, the registries that build
  them) and knows no vendor at all. A product integrates a provider by registering a factory.
- `eval/providers.ts` owns the records the harness ships (endpoint, model, credential variables,
  vision dialect, token budget) and the single environment-resolution seam every eval arm reads.

This document describes the second half, and the gate that keeps it from eroding.

## What lives in the seam

Three families, one shape each.

| Family | Record type | Built-in records | Resolution entry point |
| --- | --- | --- | --- |
| Embedding | `EmbeddingProfile` | `hash`, `zhipu` | `embeddingSpecFromEnv(env)` |
| Chat | `LlmProfile` | `deepseek` | `llmTargetFromEnv(env, options)` |
| Vision judge | `JudgeEndpoint` | `zhipu` | `judgeEndpointOf(name)` (through `resolveJudge`) |

An embedding record is `{ kind, baseUrl?, model?, apiKeyEnv?, dimensions?, batchSize?, timeoutMs? }`
where `kind` names a factory registered in `@agentix-e/nl2charts-ai`'s embedding registry
(`hash` and `http` are built in; a runner can add its own).

A chat record is `{ baseUrl, model, apiKeyEnv }`, where `apiKeyEnv` is tried in first-defined
order. The precedence is fixed:

1. `options.model`, then `LLM_MODEL`, then the profile's model;
2. `LLM_BASE_URL`, then `options.baseUrl`, then the profile's base url;
3. the first environment variable of `apiKeyEnv` that is defined (an empty string is *defined* —
   this matches the `??` chain every arm used before the seam).

A judge record adds the fields the vision grader needed: `imageDialect`, `temperature`,
`maxOutputTokens`, `answerBudgetCeiling`, `timeoutMs`. They are in the record because each is a
fact about the vendor's endpoint, and a default is the wrong shape for this decision: DeepSeek's
chat models are text-only, so a default that named one as vision-capable would have been a false
claim about the endpoint.

## Extending without touching code

No module needs a branch per vendor, so adding one is either a config change or a registration:

- **Embedding (no rebuild):** `NVBENCH2_EMBEDDING=config` plus `NVBENCH2_EMBEDDING_CONFIG` as a
  JSON profile, or `registerEmbeddingProfile(name, profile)` for a CLI-visible `--embedding <name>`.
- **Chat:** `registerLlmProfile(name, profile)` and `llmTargetFromEnv(env, { profile: name })`.
  An arm that wants a model the default profile never heard of supplies `options.model`; that is
  how `TEXT2VIS_LLM_MODELS` asks two models over one corpus.
- **Judge:** `registerJudgeEndpoint(endpoint)` makes `--endpoint <name>` resolve to a vision model
  this repository never shipped. A duplicate name is refused rather than silently replacing a
  graded row.

## The gate

`tools/check-provider-seams.mjs` scans every executable TypeScript file under `packages/*/src`
and `eval/` for vendor literals — endpoints, credential variables, model names, quoted vendor
names — with comments stripped so documentation prose is not coupling. It compares the per-file
counts against `tools/provider-seams-baseline.json` and enforces a one-way ratchet:

- a file outside the baseline that names a vendor literal fails (`P1`);
- a count above a file's baseline entry fails (`P2`);
- a count below it fails until `--update` records the tightening (`P3`).

One file is exempt by name rather than by a baseline entry: `eval/providers.ts` is the seam. A
baseline entry could grow; a seam file is *supposed* to hold as many vendor records as the
repository ships. The gate prints the seam's own literal count beside the legacy total so the
number is visible rather than hidden.

The ratchet only turns one way: every migrated file is a file taken off the legacy list, and the
list can never grow back.

## Migration ledger

| File | Before | After | What moved |
| --- | ---: | ---: | --- |
| `eval/adversarial/run.ts` | 3 | 0 | settings target via vendorFirst |
| `eval/bird/catalog-arm.ts` | 4 | 0 | `read('model', defaultLlmModel())`, target and `llmKeyHint()` |
| `eval/bird/grain-arm.ts` | 4 | 0 | `llmTargetFromEnv(env)` and `llmKeyHint()` |
| `eval/bird/predicate-arm.ts` | 4 | 0 | `llmTargetFromEnv(env)` and `llmKeyHint()` |
| `eval/bird/produce-run.ts` | 3 | 0 | default provider factory via vendorFirst target |
| `eval/bird/run.ts` | 5 | 0 | settings target via vendorFirst; second key via `SECONDARY_LLM_KEY_ENVS` |
| `eval/bird/stability.ts` | 3 | 0 | settings target via vendorFirst; `secondaryLlmKey` |
| `eval/graph/endpoint.ts` | 1 | 0 | model from `llmTargetFromEnv(env)` |
| `eval/graph/official-protocol.ts` | 1 | 0 | `DEFAULT_MODEL = defaultLlmModel()` |
| `eval/graph/probe.ts` | 3 | 0 | `vendorFirst` target and `llmKeyHint('vendorFirst')` |
| `eval/graph/real.ts` | 4 | 0 | default model and provider target from the seam |
| `eval/graph/repair-arm.ts` | 1 | 0 | `providerFromEnv(env, llmTargetFromEnv(env).model)` |
| `eval/graph/repair-residual.ts` | 1 | 0 | `DEFAULT_MODEL = defaultLlmModel()` |
| `eval/graph/repair-turn2.ts` | 1 | 0 | `providerFromEnv(env, llmTargetFromEnv(env).model)` |
| `eval/graph/run.ts` | 4 | 0 | `DEFAULT_LLM_BASE_URL`, vendorFirst provider target, `llmKeyHint('vendorFirst')` |
| `eval/live/run.ts` | 4 | 0 | settings target via vendorFirst; message via `llmKeyHint('vendorFirst')` |
| `eval/multi-turn-arm.ts` | 4 | 0 | `llmTargetFromEnv(env)` and `llmKeyHint()` |
| `eval/multi-turn-ceiling.ts` | 2 | 0 | `billOf(defaultLlmModel(), ...)` |
| `eval/preflight.ts` | 7 | 0 | both targets via the seam; role hints from `llmKeyHint()` |
| `eval/present/run.ts` | 1 | 0 | `tariffOf(PRICES, defaultLlmModel())` |
| `eval/semantic-bench.ts` | 4 | 0 | `keyOrder: 'vendorOrProduct'` target and hint |
| `eval/text2sparql/arm.ts` | 4 | 0 | `llmTargetFromEnv(env, { model: env.SPARQL_LLM_MODEL })` |
| `eval/text2sparql/emptyTurn.ts` | 1 | 0 | `llmKeyHint()` message |
| `eval/wikisql/ask.ts` | 4 | 0 | `llmTargetFromEnv(env)` and `llmKeyHint()` |

After round 511 the baseline stands at **12 files / 48 literals** (from 36 / 121; the seam itself
holds 21 literals, from 19). The twelve files left are documents rather than arms: price and
billing tables (`eval/price.ts`, `eval/bird/spend.ts`), recorded measurements
(`eval/bird/freshness.ts`, `eval/bird/prereg.ts`, `eval/bird/slice-freeze.ts`,
`eval/bird/slice-rebucket.ts`, `eval/text2vis/prior.ts`), a placeholder probe
(`eval/bird/deepeye-probe.ts`), CLI defaults (`eval/bird/microglia-live.ts`) and the product's own
environment-variable listings (`packages/cli/src/main.ts`, `packages/cli/src/ask.ts`,
`eval/ux/live.ts`). Each is listed so the next round can take the ones that are truly coupling,
and each fails loudly if it grows rather than silently.

## Why a characterization test per migration

Every arm's request is a function of its resolved target, so the migration must be provably
byte-stable: `test/provider-seams-llm.test.ts` re-derives each arm's target from the seam and
pins it against the literal the arm used to spell. `eval/text2vis/judge.ts` and
`eval/text2vis/llm.ts` keep their exported table and type (`JUDGE_ENDPOINTS`, `JudgeEndpoint`), so
a caller that imported the table from the module it used to live in keeps reading it.

The generation dispatch keeps its older root url (`https://api.deepseek.com`, no `/v1`) as a
named data constant rather than being "fixed" to the `/v1` form: both serve the same API, the two
arms were written a week apart, and a migration that changed a request to tidy a constant is the
kind of change that makes a reading unattributable.
