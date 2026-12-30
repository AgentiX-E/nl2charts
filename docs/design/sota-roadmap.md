# Remaining steps to SOTA: the 2026 literature refresh and one schedule

Round 456. Round 455 answered four design questions and left them unscheduled in detail: three
documents each proposed its own four rounds. This round re-reads the external literature as of
2026-12-30, states where nl2charts actually stands, and puts every remaining step on one schedule
with a dependency order, the rounds that run in parallel, a time estimate, and a cost ceiling in
CNY. No product source changed; zero model calls; ¥0.

## 0. What this round is, and what it is not

- It is a **closing of the plan**, not a new claim: no accuracy number moves, no default parameter
  changes, and no package is published.
- It **supersedes the three per-document phasing tables** from round 455 with one list. The
  design content of those documents stands; only the round numbers and one engine name change
  (§7).
- It treats two axes separately, because conflating them is how a plan lies: **product
  completeness** (the semantic layer can answer the question in SQL, SPARQL or Cypher, in a
  session, with optional host memory) and **accuracy against the public SOTA** (execution accuracy
  on BIRD/Spider and their multi-turn and graph counterparts). Completing the first does not move
  the second; §2 says by how much it does not.

## 1. What changed outside (as of 2026-12-30)

| Area | Reference (as found 2026-12-30) | Reading | What it means here |
| --- | --- | --- | --- |
| Multi-turn SQL SOTA | MTSQL-R1 (ACL 2026, long-horizon agentic RL, Qwen3-4B) | CoSQL EX **79.9**, SParC EX **79.0**; short-horizon RL 75.2 / 75.8; base 64.0 / 62.9; GPT-4.1 60.9 / 61.8; o3 59.8 / 57.0; DeepSeek-R1 671B 58.5 / 57.6 | The top of this list is **trained** (warm-start SFT + RL with execute and memory-verify actions). A prompt-only library cannot enter that regime and must not present its arms as comparable. The prompt-only frontier baseline (GPT-4.1 60.9 / 61.8) is the right orientation for a paired prompt arm. |
| Multi-turn SQL, training-free | Rose-SQL (ACL 2026) | Role-State + evolutionary trajectories; Qwen3-8B SParC IM-EX 41.94 → 62.56; gpt-oss-20b SParC QM-EX 80.25 | Training-free gains come from **structure** (a blueprint carried across turns), not from a longer transcript. Our edit algebra is the same bet with a stronger guarantee: the structure is a validated `MetricQuery`, not a predicted role state. |
| Multi-turn Cypher | CypherTurn (2026) | 721 sessions, 5,927 turns, 7 graphs, 13 phenomena; best guided EX **64.7 %**; session-level exact < **5 %**; chain-error rate median **0.77**; more action budget does not help | Session correctness collapses long before turn correctness; one bad turn poisons the rest. This is the empirical case for **refusing** an unresolvable follow-up instead of guessing: a refusal ends a turn, a guess starts a cascade. Report session-level metrics, not only turn-level. |
| Text-to-SPARQL | TEXT2SPARQL 2026 challenge (8 systems); QRAKEN on CK25 | SPARQL-LLM ranks first overall, up to +59 % over the runner-up; QRAKEN strict F1 0.652 (GPT-5.4) / 0.643 (GPT-4.1 mini), +30–32 % relative over the strongest recomputation; empirical pattern table (TTQL) +0.31 strict F1 over shape-only | Grounding in the **populated** graph beats schema-only prompting. Our compiled target removes generation entirely for metric questions, which is a different (and stronger) claim than a better SPARQL generator. |
| Text-to-SPARQL data scale | Build2SPARQL (Oct 2026) | 6,136 executable SPARQL / 30,680 questions; 3-shot retrieval 56–65 % exact from 0.2–20 % zero-shot | Retrieval of schema-specific examples is worth tens of points; this is the same signal microglia's recall seam would carry, and it is why the recall ceiling is worth measuring before a paid arm. |
| Text-to-Cypher | CYQUARK (2026) over 4 benchmarks / 19 graphs; KG2Cypher (2026); PIPE-Cypher (2026) | CYQUARK: 0.8B 73.30 %, 4B 76.21 % vs Claude Opus 4.7 78.58 %, GPT-5.5 78.52 %, 27B zero-shot 60.67 %; KG2Cypher 95.2 % EM in-domain enterprise; PIPE-Cypher zero-shot execution accuracy < 20 %, few-shot 90 %+ | Graph-query accuracy is dominated by graph-specific grounding (synthetic grounded data, candidate-aware prompts). A metric compiled from a named model sidesteps this failure mode by construction, at the cost of a capability profile — the honest trade-off already in the target design. |
| Semantic-layer standard | Apache Ossie | Accepted into the **Apache Incubator in July 2026** (Open Semantic Interchange, launched Sept 2025); MetricFlow Apache 2.0 since 0.209 | The interchange format this repository already adapts (Ossie 0.1.1) is now an ASF-track standard. This is external validation of the "define once, compile everywhere" axis and a reason to keep the Ossie adapter first-class. |
| Semantic-layer effect on accuracy | Cube 2026 paired benchmark; dbt Labs April 2026 benchmark | A 4 KB semantic document adds **17–23 pp** to each of Claude Opus 4.7, Sonnet 4.6 and GPT-5.4; dbt Semantic Layer **100 %** on in-scope questions (11 questions × 20 runs) vs text-to-SQL **51–63 %**, rising to 84–90 % once three dbt models are added | The gain is largest when the question is **in scope** of the model and the layer may refuse out-of-scope ones. Our measured zero gain on BIRD is consistent: BIRD questions rarely map to an authored metric, so the semantic guide explains a schema the solver was already given. A semantic layer wins by changing the *interface* (metric by name, refusal out of scope), not by annotating free-form SQL prompts. |

## 2. Where nl2charts actually stands

Every number below was measured in this repository; the references are external and stated with
their regimes.

| Axis | nl2charts (measured) | External reference | Gap | Why | Attack |
| --- | --- | --- | --- | --- | --- |
| Single-turn execution accuracy (BIRD dev, frozen slice, 1,532 questions) | **65.93 %** (1,010/1,532) | AskData 83.40, GrainSQL 82.95, DataGallery 82.39; DeepEye-SQL 74.48 baseline | −13.5 to −17.5 pp vs leaders; −8.6 pp vs its own baseline | Not grounding-bound in a way a guide fixes: predicate failures 108 + table-set failures 52 = 81.2 % of DeepEye-only failures; competitors spend more calls or train. Semantic guide and inline annotations both measured zero gain (rounds 451–452). | Round 467 re-bucketed the frozen 60-question slice (predicate 15/60 = 25pp reach on chat schema) and pre-registered `evidence-predicate-recovery`; round 468's slice dispatch returned +1.67pp (39→40/60), p = 1.0, ¥0.1020 — `not-supported`, axis closed in writing, full dev not dispatched. |
| Multi-turn SQL | **SParC 66.14% (793/1,199), CoSQL 68.67% (673/980) QEX** with the bounded dialogue card (arm B); stateless arm A 42.95% / 58.78%; pooled +17.21pp, p = 2.91e−82, ¥2.6954 total | MTSQL-R1 79.0 / 79.9 (trained, RL); prompt-only frontier GPT-4.1 60.9 / 61.8 | −12.9 / −11.2 pp vs trained MTSQL-R1; above the prompt-only GPT-4.1 orientation | The same assembled pipeline with only a bounded dialogue card (4 turns / 1,200 chars) differs; the whole delta is that card. The remaining gap to MTSQL-R1 is a trained regime (fine-tune/RL) this library does not enter. | No further prompt-only arm: the card is shipped as the session default; closing the trained-regime gap is out of scope. |
| Text-to-SPARQL | No compiled target yet | SPARQL-LLM (TEXT2SPARQL 2026 winner); QRAKEN CK25 strict F1 0.652 | Not a generation contest | The design compiles a `MetricQuery`, so the claim is **equivalence** (same canonical rows as SQL on the same fixture) and **named refusal** outside the profile, not higher generation accuracy. | Rounds 458, 460, 463: capability profile, SPARQL lowerer, Oxigraph equivalence, MCP surface. |
| Text-to-Cypher | No compiled target yet | CYQUARK 76.21 (4B); KG2Cypher 95.2 % EM in-domain; PIPE-Cypher zero-shot < 20 % | Same as SPARQL | Same as SPARQL: deterministic compilation, not a generator. | Rounds 458, 462, 463: Cypher lowerer, lbug equivalence, MCP surface. |
| Semantic layer conformance | Ossie 0.1.1 adapter; 10 metric kinds; derived dimensions; COLSQL offline rubric coverage 17.2 % (chat) / 15.4 % (reasoner) | Apache Ossie standard (Incubator, July 2026); Cube +17–23 pp; dbt 100 % in-scope | Model-authoring coverage is the weak spot, not the compiler | Authored models describe about one sixth of the schema's columns and restate half of those; ambiguity-prone columns are least covered (2.5–2.9 %). | No paid arm planned: coverage is an authoring workflow problem; the compiler is complete and tested. |

**Conclusion, stated plainly.** nl2charts is **not SOTA** on any accuracy axis, and this roadmap
does not claim it will be. It is a **governed semantic layer** whose differentiator is that a
metric is compiled once to three targets with guarantees a generator cannot give (grain, fan-out,
named refusals, byte-identical history). The SOTA gaps that can be attacked without leaving the
repository's regime are the grounding failures on BIRD (rounds 467–468) and the prompt-only
multi-turn arm, which round 465 measured at 66.14% SParC / 68.67% CoSQL (+17.21pp pooled, ¥2.6954
against a ¥10 cap). The trained-regime multi-turn numbers (MTSQL-R1 class) require fine-tuning
or RL and are out of scope
for a library repository; pretending otherwise would be a false comparison.

## 3. Two axes, one schedule

- **Product path (P)** — completes the four answers: session engine, host contracts, SPARQL and
  Cypher targets, MCP/CLI surfaces, guides, zero-call ceilings. Deterministic, **¥0**.
- **Accuracy path (S)** — the pre-registered paid arms: multi-turn prompt arm, optional graph arm,
  BIRD grounding arm. Every one is blocked behind a ceiling and a written pre-registration; a
  failed arm closes its axis in writing.

## 4. Unified remaining schedule

Rounds 456–469. "Time" is active work per round; wall-clock per wave is in §5. Every deterministic
round has **0 model calls and ¥0**; only rounds marked paid can spend, up to the stated cap.

| Round | Lane | Depends on | Scope | Model calls | Time | CNY | Gate / exit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 456 | L0 | — | This round: 2026 literature refresh, gap statement, unified schedule | 0 | 0.75 h | 0 | gates green; CHANGELOG entry |
| 457 | A1 | 456 | Session + host contracts in core: `ConversationTurn`, `DialogueState`, `ConversationStore` port + memory store, fold, digests (`schemaDigest`, `semanticModelDigest`), five refusal detail codes, `RecallSource` + `renderRecallText` | 0 | 1.5 h | 0 | conformance suites; single-turn prompt byte-identical; 4-dim coverage ≥ 95 % |
| 458 | B1 | 456 | Target capability layer: capability profiles, `assertTargetSupports`, `TableDef.key`, `deriveGraphMapping`, `CompiledQuery` shape, `MISSING_GRAPH_KEY` / `TARGET_UNSUPPORTED_*` | 0 | 1.5 h | 0 | SQL byte-identical; every capability cell has a refusal test; coverage ≥ 95 % |
| 459 | A2 | 457 | Semantic edit algebra + utterance classifier + dialogue card renderer; `PromptOptions.dialogue`; `createConversation`; `FollowUpResolver` port and one adapter; deterministic conversation-script benchmark on the 49-question fixture | 0 | 2.5 h | 0 | 100 % on rule scripts; every non-classifiable utterance refused by name |
| 460 | B2 | 458 | SPARQL lowerer + renderer; `rowsToTriples`; Oxigraph equivalence on the fixture | 0 | 2.5 h | 0 | all in-profile questions equal canonical rows; out-of-profile refused by name |
| 461 (done) | A3 | 459 | MCP `sessionId` + `conversation` across `ask_question`/`ask_sparql`/`ask_cypher`/`query_metric`; CLI `--session` journal; guide 79; host-side fixtures (cortex `ConversationStore`/`DialogueContextPort`, microglia `RecallSource` two seams); zero-call ceiling report per seam | 0 | 1.5 h | 0 | tool contract tests; `check-exports`/`check-commands`; product packages import neither library |
| 462 (done) | B3 | 458 | Cypher lowerer + renderer; `rowsToNodesEdges`; lbug (LadybugDB) equivalence; kuzu injectable | 0 | 2 h | 0 | same as 460 — 27/27 matched, 9/9 refused |
| 463 (done) | B4 | 460, 462 | MCP `target`/`backend` + `describe_model` capability output; guide 80; `eval/semantic-targets.ts` + `bench:semantic-targets` ledger | 0 | 1.5 h | 0 | 31 MCP semantic-tool tests; `describe_model` targets per model; report 27/27 matched, 9/9 refused, zero mismatches |
| 464 (done) | P0 | 461 | SParC/CoSQL paired-arm protocol + pre-registration document; ceiling computed from frozen dev data (no dispatch) | 0 | 1 h | 0 | frozen digest + per-dialogue counts committed; pooled ceiling 37.47% clears +5pp bar; slice 63 turns, 23 dependent; staged cap ¥1/¥10; no dispatch |
| 465 (done) | P1 | 464 | Pre-registered conversation arm: 60-question slice first; extend to full dev only if the slice clears the bar | 3 dispatches | 1.5 h | ¥2.6954 (cap ¥10) | harness, cache fetcher and dispatch workflow committed; slice 52735371433 cleared (+15.87pp, p=0.00635); SParC full 52735631398 +23.19pp, p=2.23e−62; CoSQL full 52736860156 +9.90pp, p=3.52e−21; pooled full 50.07% → 67.28%; verdict `supported` |
| 466 | P2 | 463 | Optional pre-registered graph arm: NL → `MetricQuery` → SPARQL/Cypher vs direct generation on one graph dataset (skippable) | per dispatch | 1.5 h | ≤ 10 | ceiling first; negative closes the axis |
| 467 (done) | S1 | — | Zero-call BIRD failure re-bucket on the frozen dev slice and design of one candidate mechanism (`evidence-predicate-recovery`), pre-registered | 0 | 1 h | 0 | frozen slice artifact `eval/baseline/bird-slice-60.json`; six-arm census; reach 15/60 (25pp) clears the +5pp bar; paired slice ¥0.113 / safety ¥0.170 (cap ¥1), full dev ¥2.90 / safety ¥4.34 (cap ¥10); registered-not-dispatched |
| 468 (done, negative) | S2 | 467 | Pre-registered BIRD arm on a 60-question slice (chat); full dev only if the slice clears the bar | 1 dispatch | 1.5 h | ¥0.1020 (cap ¥10) | slice run 52745522930: baseline 39/60 = 65.00% vs treatment 40/60 = 66.67%, +1.67pp, p = 1.0, bill ¥0.1020; `not-supported` against +5.0pp → axis closed in writing, full dev not dispatched |
| 469 (done) | L1 | 461, 463, 465, 466, 468 | Outcome integration: positive card stays shipped, 468 negative closed in writing; CHANGELOG, guides, benchmarks, docs repo; release-readiness re-check (10 tarballs, PUB1–PUB11) | 0 | 0.75 h | 0 | PUB1–PUB11 pass, 10 tarballs / 952,951 B audited, API 1,196 symbols no drift, 10/10 budgets, 13,494 tests; `ready-to-publish`, npm/tag stay with the owner |

Parallelism, explicitly:

- **Wave 1**: 457 ∥ 458 (contracts vs target capability layer — disjoint files).
- **Wave 2**: 459 ∥ 460 (edit algebra vs SPARQL lowerer — disjoint).
- **Wave 3**: 461 ∥ 462 (MCP/CLI session + fixtures vs Cypher lowerer — disjoint).
- **Wave 4**: 463 ∥ 464 (MCP targets vs multi-turn pre-registration — disjoint).
- **Wave 5–6**: 465 ∥ 466 ∥ 467 ∥ 468 may overlap; 467 is zero-call and can start any time after
  456. 465 and 466 are paid and independent; 467 is zero-call.
- **Join**: 469 waits for 461, 463 and the outcomes of the paid rounds.

## 5. Time and cost summary

| Wave | Rounds (parallel) | Wall-clock | Model calls | CNY |
| --- | --- | --- | --- | --- |
| 0 | 456 | 0.75 h | 0 | 0 |
| 1 | 457 ∥ 458 | 1.5 h | 0 | 0 |
| 2 | 459 ∥ 460 | 2.5 h | 0 | 0 |
| 3 | 461 ∥ 462 | 2.0 h | 0 | 0 |
| 4 | 463 ∥ 464 | 1.5 h | 0 | 0 |
| 5–6 | 465 ∥ 466 ∥ 467 ∥ 468 | 3.0 h (paid arms add dispatch latency, not working time) | per dispatch | ≤ 30 (each arm ≤ 10) |
| 7 | 469 | 0.75 h | 0 | 0 |
| **Total** | **14 rounds (11 deterministic + 3 gated paid)** | **≈ 12 h** (≈ 8.25 h to product completion, rounds 456–464) | 0 outside paid arms | **≤ ¥30** (¥0 on the product path) |

Notes on the cost ceiling:

- ¥10 per paid arm is the same cap the round 455 design set; a 60-question chat slice has cost
  ¥0.2–0.3 per run historically (round 452: ¥0.239 for 60 questions on `deepseek-chat`), so the
  slice gate costs ≈ ¥0.25 and the full 1,532-question dev at chat prices is ≈ ¥6.1. A reasoner
  full-dev run would cost ≈ ¥25 and is **not** in this plan; it would need its own written cap.
- If all three paid arms run to their caps the total is ≤ ¥30; if none clears its ceiling, the
  total is ¥0.
- Dispatch latency (queueing, rate-limit backoff for the embedding provider) is not counted as
  working time; the 429 rate-limit path stays as round 452 left it (backoff, offline fallback),
  and no arm depends on the embedding provider.

## 6. What is explicitly out of the plan

- **Publishing an npm version.** `1.0.0` was published by the owner at round 437; subsequent tags
  remain with the owner. Round 469 re-checks readiness and stops at the tag.
- **Fine-tuning or RL.** The trained-regime multi-turn SOTA is out of scope for this repository;
  naming it as a target would be the false comparison §2 rejects.
- **Changing default prompts or default parameters.** Any prompt change requires a positive
  pre-registered arm first; the dialogue card is absent (byte-identical prompt) when no session is
  used.
- **Making the semantic layer a generator for graph queries.** The compiled target replaces
  generation for metric questions; `ask_sparql`/`ask_cypher` remain the natural-language path.

## 7. Decisions that changed with this round

1. **Round numbering shifts by one.** Round 456 is this refresh; the three round-455 design
   documents' phasing tables are renumbered to the unified schedule above (457–464).
2. **The Cypher equivalence engine is lbug, not Kùzu.** Kùzu was archived in October 2025; the
   repository's default Cypher driver is `lbug` 0.14.3 (LadybugDB, the fork), with `kuzu` still
   injectable as a `CypherDriver`. The equivalence harness runs DuckDB
   (`@duckdb/node-api` 1.5.6-r.1), Oxigraph 0.5.13 and lbug 0.14.3 — all three already
   dependencies of `packages/node`.
3. **The multi-turn reference orientation is MTSQL-R1 (79.9 / 79.0, trained), not Track-SQL.**
   Track-SQL (QM-EX 57.81 / IM-EX 50.71 SParC; 28.67 / 45.05 CoSQL) remains a fine-tuned reference;
   neither is comparable to a prompt-only arm. The prompt-only orientation is GPT-4.1 60.9 / 61.8.
4. **Session-level correctness is a first-class metric.** CypherTurn's session-level exact < 5 %
   and chain-error median 0.77 mean a multi-turn evaluation that reports only turn-level EX would
   hide the dominant failure; round 464's protocol requires session-level reporting.
