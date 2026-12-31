# Pre-registration: CypherBench official zero-shot protocol with deepseek-chat (round 487)

## Question

Every number this repository has reported on the CypherBench corpus is a composition reading: the
released schema masked, retrieved demonstrations, deterministic clause normalisers, an arrow probe,
a repair turn, and three-sample majority voting. The comparison the paper publishes is a different
instrument: one zero-shot prompt, one sample, greedy decoding, the released Neo4j graph, scored by
the same execution accuracy. This round runs **that** instrument on `deepseek-chat` over the full
released test split (2,348 questions, seven graphs), so the repository has a reading that can sit
beside the paper's rows without an asterisk about arm composition.

The registration is machine-readable at `eval/prearms/cypher-official-protocol.json`.

## Protocol (taken from the released baseline, unchanged)

| field | value |
| --- | --- |
| prompt | `NL2CYPHER_PROMPT_DEFAULT` from `cypherbench/baseline/zero_shot_nl2cypher.py`, one user message |
| schema | `PropertyGraphSchema.from_json(..., add_meta_properties={'name': str}).to_sorted().to_str(exclude_description=True)` |
| model | `deepseek-chat`, temperature 0 |
| samples | 1 |
| exemplars | 0 |
| retries / repairs | 0 / 0 |
| post-processing | stop at `\n````, drop a ` ```cypher ` / ` ``` ` fence, trim; empty replies are not executed |
| engine | Neo4j 5.26-community, one store per graph |
| scoring | `rowsAgree` on the full row set; `orderMatters` iff the gold query contains `ORDER BY` |
| instrument | `eval/graph/official-protocol.ts` (`pnpm bench:graph:official-protocol`) |
| workflow | `.github/workflows/graph-official-protocol.yml` |

The rendered schema string was verified byte for byte against the released Python
`json.dumps(..., indent=2)` output for the `flight_accident` schema (1,851 bytes, sha256
`c0926ce58e0ca6ba466007bedb165300a0a281c8faedbf0965ad0751b03c213c`). The prompt template is
asserted line by line in `test/graph-official-protocol.test.ts`, including the trailing space after
`Cypher:`.

## Why this is a comparison, not a claim of parity

The paper's zero-shot table pairs several models with the same template and the same graph. This
run fixes the backbone to `deepseek-chat` and changes nothing else, so the row is directly
comparable to the other rows of that table as a **same-protocol** reading. It is not comparable to
the repository's composed arm (91.52% at three samples with mask, exemplars, clause normaliser and
two repair turns): that number is a different instrument with a different cost and a different
implied model call count.

Reference rows kept beside the reading: gpt-4o-mini 31.43%, gpt-4o 60.18%, Claude 3.5 Sonnet
61.58% (paper zero-shot); CypherGuard 88.50% (gpt-5.4-mini, database-grounded correction);
Cheon et al. Cypher-0.8B 87.95% (question average, fine-tuned). They use other backbones and, for
the last two, more than one pass.

## Cost

The pool cap is **CNY 10.00**, allocated by question count and floored to four decimals so the
allocations sum to CNY 9.9996:

| graph | questions | prompt chars | pre-call estimate | 1.5x safety | allocation |
| --- | ---: | ---: | ---: | ---: | ---: |
| movie | 401 | 1,204,453 | 0.8075 | 1.2113 | 1.7078 |
| politics | 390 | 1,362,191 | 0.8808 | 1.3212 | 1.6609 |
| fictional_character | 385 | 1,089,413 | 0.7418 | 1.1127 | 1.6396 |
| geography | 366 | 1,225,213 | 0.8000 | 1.2000 | 1.5587 |
| company | 347 | 762,302 | 0.5588 | 0.8382 | 1.4778 |
| nba | 270 | 782,141 | 0.5293 | 0.7940 | 1.1499 |
| flight_accident | 189 | 479,032 | 0.3363 | 0.5044 | 0.8049 |
| **total** | **2,348** | **6,904,745** | **4.6545** | **6.9818** | **9.9996** |

Prices are `deepseek-chat` list prices (CNY 2/M input, CNY 0.04/M cached input, CNY 8/M output);
the estimate assumes a 64-token completion per question and zero cache hits, which is conservative
because the schema prefix is shared across the questions of a graph.

Before any call the arm checks the schema string, the per-graph question count (347/385/189/366/
401/270/390) and that `1.5 x estimate` is within the graph allocation. After the run the measured
bill from the provider's own token counts is compared with the allocation; an overrun sets
`gate.allowed = false` and exits 3. The merge re-checks the pooled bill against CNY 10.00 and every
shard gate, and refuses a merge that is missing any graph, has duplicate or unknown graphs, drifts
in total, disagrees with its own outcome counts, or was taken under a different protocol object.

## What a low reading would and would not mean

A low EX says `deepseek-chat` under the exact released template and store misses questions for
reasons the composed arm's extra machinery (mask, exemplars, normalisers, repairs, voting) is
designed to fix. It does not, by itself, attribute the gap to any one lever; those levers have
their own pre-registered readings. An EX near the composed arm would say the extra machinery is
buying little on this corpus and would put the composed arm's cost under review.

## Verification before dispatch (zero model calls)

- `test/graph-official-protocol.test.ts`: 27 tests at 100% statements/branches/functions/lines
  covering schema serialisation (byte-for-byte golden and 14 malformed inputs), the prompt template
  and placeholder safety, reply cleaning, cap allocation, pricing and safety gate, the full
  outcome taxonomy and per-case record, unreachable-store abort, zero-usage fallback, merge
  invariants (40 refusals and pooled reading), CLI parsing, environment resolution and exit codes.
- `eval/coverage-ledger.json` records `eval/graph/official-protocol.ts`.
- No model call is made by the tests or by the pre-dispatch checks.
