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
| --- | --- | --- | --- |
| `eval/providers.ts` | 8 | seam | the seam itself, now the single allowed location |
| `eval/nvbench2/arm.ts` | 1 | 0 | default chat model from `defaultLlmModel()` |
| `eval/text2vis/judge.ts` | 5 | 0 | the judge endpoint table and the default endpoint |
| `eval/text2vis/llm.ts` | 6 | 0 | primary and secondary targets from `llmTargetFromEnv`, `secondaryLlmKey` |
| `eval/text2vis/generate.ts` | 4 | 0 | the generation dispatch's older root url via `LLM_LEGACY_ROOT_URL` |
| `eval/text2vis/repair.ts` | 3 | 0 | the repair target from `llmTargetFromEnv` |

After the migration the baseline stands at 36 files / 121 literals (from 42 / 148). The remaining
files are listed so the next round can take them; none is a product path, and each fails loudly
if it grows rather than silently.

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
