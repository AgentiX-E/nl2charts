# The in-context pool selector on nvBench 2.0

`pnpm bench:nvbench2:llm-select` asks the model to choose from the Generate-Verify-Select candidate
pool. The pool is a deterministic function of the frozen reply and the schema — the model's own
charts plus zero-call edits of them — and every fitted selector this repository tried cannot convert
its ceiling into a reading. This arm replaces the fitted weights with one in-context call per
question: the model reads the question, the table columns and the numbered candidates, and returns
the ordered indices of the three charts that answer it. It is the training-free analogue of the
selection step Step-Text2Vis trains with Step-DPO.

## Why the selection step is the bottleneck

The frozen chat-dev arm reads 31.96% F1@3 (hit@3 58.13%) after the shipped constraints, and its GVS
pool carries a gold-bearing chart for **506 of 750 questions (67.47%)**; perfect selection over that
pool is the 53.83% F1@3 oracle. Every attempt to close that gap with a score failed the registered
bar: the default five-feature prior reads 23.81%, the fitted policy reads +0.62pp at best, and each
refit on a single edit family closed with its family priced negative (`nvbench2-gvs-default-prior`,
`-fitted-policy`, `-embedding-refit`, `-candidate-features`, `-coerce-refit`, `-axis-refit`). The
pool is wide enough; the selector is what the model has not yet been asked to do.

## What one selector call sees

- **system** — a byte-identical instruction (1,182 characters) that describes the task, the chart
  grammar the candidates use, the channel conventions and the strict answer format (`[1, 4, 7]`).
  It is the same on every question so the provider's prefix cache is a discount rather than a hope.
- **user** — four lines: the table columns as `name (kind) [n distinct]: examples`, the question
  verbatim, the word `Candidates:`, and the pool numbered from one in pool order. Candidates are
  charts only: no provenance label, no feature score, no gold. A preference for "the model's own
  chart" cannot be read off the list; only the chart content is evidence.
- **reply** — a JSON array of 1-based integers. `parseSelection` reads the first bracket pair,
  requires integers inside `1..pool.length`, keeps the first occurrence of each and refuses anything
  else (non-integers, out-of-range indices, empty arrays, unparseable JSON) as malformed.

## What the arm does with the reply

- The pool is built exactly as `replay-gvs` builds it: the shipped chart constraints applied to the
  frozen predictions, lexical grounding, `enumeratePool` with `POOL_MAX` 64, dedupe by signature.
- A question is **eligible** when its pool is wider than `k`; the picks become the leading charts in
  reply order and unfilled slots are padded from the baseline's own order, duplicates dropped, the
  result sliced to `k`. A question whose pool is no wider than `k` is **trivial**: a set that small
  is already the whole answer, so it is left exactly as the model wrote it and no call is spent.
- A malformed reply, a truncated reply, a failed call or a budget stop leaves the baseline top-3 in
  place; each is counted separately in the report. The baseline is the champion reading (the
  constrained top-3), and both readings are taken by the ported judge question by question, with the
  paired bootstrap interval (10,000 resamples, seed 20270101) and exact McNemar over discordant hits.

## The registered gate

+2.0pp F1@3 on dev (15 net wins), paired 95% interval lower bound above zero, exact McNemar
p < 0.05, and zero malformed replies. A pass is a chat-first reading; the other dev arm is a
separate confirmation dispatch, so no champion changes on this evidence alone.

## Cost and where it is bounded

The candidate is registered with a measured cost basis: the frozen chat-dev bill (CNY 2.826358 for
750 one-call questions) charged at one selector call per question gives a projected CNY 2.8264 and a
ceiling of CNY 4.24. Before the first call the dispatch is quoted at the dearest measured arm for
`deepseek-chat` (CNY 0.0041067 a question, 682 eligible questions, CNY 2.8007) and refused above the
ceiling; during the run a running bill stops issuing calls once the ceiling is reached. Answers live
in the shared content-addressed store (`.cache/nvbench2/answers`), so a second dispatch of an
unchanged prompt costs nothing.

## Running it

```bash
# local dry pricing and a full run need the cached corpus and the frozen artifact
pnpm bench:nvbench2:llm-select \
  --artifact readings/506-nvbench/artifacts/chat-dev.json \
  --arm chat-dev --cache eval/.cache/nvbench2 --budget 4.24 \
  --out eval/out/nvbench2-llm-select.json
```

The dispatch is `.github/workflows/nvbench2-llm-select.yml`: dispatch-only, chat-first default,
`budget` default `4.24`, frozen `chat-dev` gzip pinned by the SHA-256 of its decompressed JSON
(`1735f6ab…`), secrets interpolated only into the job `env:` map, and the answer store cached under
a key that carries every input which changes a selector request. The workflow uploads
`eval/out/nvbench2-llm-select.json` on both outcomes and prints the reading and gate on the run page.

## First dispatch (round 517)

Runner run `53092527786` (head `ac3a9bdd`, `deepseek-chat`, k = 3, max_tokens 160, budget 4.24)
passed the registered gate on all four clauses:

| quantity | value |
| --- | ---: |
| eligible / trivial | 682 / 68 |
| calls / replayed / failed / truncated / malformed / skipped | 680 / 2 / 0 / 0 / 0 / 0 |
| candidates shown | 18,750 |
| pool oracle (gold in pool) | 506 / 750 = 67.47% |
| F1@3 baseline → after selection | 31.96% → 33.99% (**+2.03pp**) |
| hit@3 baseline → after selection | 58.13% → 62.00% |
| paired 95% bootstrap interval | [0.88, 3.18]pp |
| exact McNemar p (discordant 10 / 39) | 3.85×10⁻⁵ |
| touched: changed / kept / lost / recovered | 382 / 171 / 10 / 39 |
| cost (1,066,712 prompt / 4,776 completion tokens) | CNY 1.9230 of the 4.24 ceiling |

The registered decision rule is chat-first with a confirmation on the reasoner arm before any
champion changes, so this pass does not move the champion: the reasoner confirmation is a separate
dispatch (`arm: reasoner-dev`, `model: deepseek-reasoner`). The workflow's `arm` input selects
between the two frozen artefacts and both digests are constants of the workflow file, not inputs;
the answer store is content-addressed on the selector request, so an unchanged prompt replays at
zero.

Testing: `test/nvbench2-llm-select.test.ts` (19 tests: pool construction and constraints, the column
line, the prompt, reply parsing, slot application, the paired run with a scripted provider, gate
pass and fail, replay, ceiling stops, unpriced model, missing type map, misaligned rows, and the CLI
paths) and `test/nvbench2-llm-select-workflow.test.ts` (7 tests: pin, secret placement, cache key,
summary). The module holds 100% line/branch/function/statement coverage in the eval coverage ledger.


## Confirmation dispatch (round 518)

The registered confirmation on the frozen `reasoner-dev` reading (run `53103926034`, head
`2821e55b`, deepseek-reasoner, k = 3, max_tokens 4096, budget 44.60) read:

| quantity | value |
| --- | ---: |
| eligible / trivial | 665 / 85 |
| calls / replayed / failed / truncated / malformed / skipped | 240 / 425 / 0 / 0 / 0 / 0 |
| candidates shown | 17,016 |
| pool oracle (gold in pool) | 522 / 750 = 69.60% |
| F1@3 baseline → after selection | 35.26% → 37.04% (**+1.78pp**) |
| hit@3 baseline → after selection | 60.27% → 62.80% |
| paired 95% bootstrap interval | [0.81, 2.81]pp |
| exact McNemar p (discordant 9 / 28) | 0.00256 |
| touched: changed / kept / lost / recovered | 299 / 151 / 9 / 28 |
| cost (454,816 prompt / 592,902 completion tokens) | CNY 5.3857 of the 44.60 ceiling |

The confirmation misses the +2.0pp bar: +1.78pp is below it, so the registered rule closes the
lever (`nvbench2-llm-select`, the 35th closed lever) and the champion is unchanged. The selector
remains an arm over the frozen readings rather than a product default.

Operational note: the first confirmation dispatch (run `53094193839`, head `04ec9275`) was
cancelled by the 90-minute job ceiling after 425 of 665 questions. The answer store held those
answers, so the resumed run replayed them at zero. The workflow now sets `timeout-minutes: 240` and
keys each run's save with its run id (`…-<hash>-r${{ github.run_id }}`) restored through the
prefix, so a re-dispatch resumes and appends instead of colliding with an existing key or dropping
the answers it adds.
