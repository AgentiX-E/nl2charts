# The validator-feedback repair arm on nvBench 2.0

`eval/nvbench2/feedback-repair.ts` buys the one answer round 514's zero-call probe could not give:
whether **one verifier-triggered repair call** on the frozen chat-dev reading moves F1@3. The
mechanism is nvAgent's `Validator` loop (`geliang0114/nvAgent`, arXiv:2502.05036) ported to a
corpus that has no executable figure judge: the deterministic verifier in `eval/nvbench2/core/verify.ts`
plays the validator, and its hard codes are the feedback the model is handed back.

## The trigger

For every scored question the arm takes the top-`k` frozen predictions and runs `verifyChart`
against the table's schema and the question's grounding. The first prediction that is a chart object
and fails (`E_MARK_UNSUPPORTED`, `E_NO_ENCODING`, `E_UNKNOWN_FIELD`, `E_TYPE_CHANNEL`,
`E_AGG_ILLEGAL`, `E_DUPLICATE_FIELD`) is the trigger:

| trigger | meaning | frozen chat-dev (R514) |
| --- | --- | --- |
| `anyHard` over top-3 | at least one prediction fails `verifyChart` | 214 of 750 questions, 108 misses and 106 hits |
| `allHard` / `anyCode` / `allCode` | not used by this arm | priced in `docs/guide/83-nvagent-validator-audit.md` |

> Round 519 note: after `verifyChart` began accepting a heat map's `color: {aggregate: "count"}`,
> re-running the probe on the same frozen arms reads `anyHard` 27 hits / 77 misses on chat-dev
> (was 106 / 108) and 12 / 44 on reasoner-dev (was 103 / 74). The arm's 214-trigger round-515
> reading and its closed lever are the historical measurement under the pre-round-519 verifier;
> the fixed verifier does not reopen the candidate (guide 86).

A chart that carries only `W_*` warnings does **not** trigger: the warning tier is already ranked
by the GVS selector and pricing it here would spend a call on a chart the corpus considers legal.
A prediction that is not a chart object is skipped rather than triggered on — there is no chart to
hand back, and the frozen arms carry none.

## The repair request

One call per triggered question. The system half is the frozen arm's own instruction
(`buildSpecPrompt` with `k = 1` under the rules the artifact names, `rules` carried by
`loadArtifact`), so the model reads the same prompt that produced the chart it is repairing and a
provider's prefix cache is the only discount. The user half is:

1. the table columns and original question, as the frozen arm saw them;
2. the rejected chart as JSON;
3. the verifier codes and one sentence per code (`REPAIR_NOTES`);
4. the request to rewrite that chart as a JSON array of exactly one corrected chart.

Nothing about the gold is in the request. The reply is parsed by `parseSpecs(reply, 1)`. The
repaired chart replaces the rejected chart **at its own slot**; the other slots of the top-`k` are
left alone, so a question that was a hit because another prediction matched cannot lose that match
to this repair — unless the rejected chart itself was the matching one, which is counted under
`touched.lost` rather than assumed away.

Replies are classified without charity:

- `truncated` — `finishReason === 'length'`, no repair;
- `malformed` — a complete reply that parses to no chart, no repair, and the gate's zero-malformed
  condition fails;
- `failed` — the endpoint call threw after retries, no repair, `failureCodes` names the error;
- `skipped` — the ceiling was reached before this call, no repair.

Every answered request is stored content-addressed on the exact repair request in the shared
answer store (`eval/.cache/nvbench2/answers`, `answerOf`), so a second dispatch of an unchanged
prompt replays at zero.

## The gate

The registered `nvagent-validator-feedback` rule (`eval/prearms/designs.json`) is:

> F1@3 +2.0pp on nvBench 2.0 dev (15 net wins, paired 95% interval excluding zero, exact McNemar
> p < 0.05) with one repair call only on triggered questions, no regression on the other dev arm
> and no malformed charts; the trigger fires on roughly as many hits as misses, so a repair must
> keep or improve the hits it touches.

The report's `gate.passed` evaluates the measurable half on one arm: `delta.f1Pp >= 2.0`,
`delta.ci95Pp.lower > 0`, `delta.mcnemarP < 0.05`, `malformed === 0`. The paired interval is a
percentile bootstrap over the per-question F1 differences (`replay-gvs.ts:bootstrapCi`, 10,000
resamples, fixed seed), and `delta.mcnemarP` is the two-sided exact McNemar over the hit-vector
discordants (`replay-gvs.ts:mcnemarExact`). `touched.kept`, `touched.lost` and `touched.recovered`
say what happened to the hits and misses the trigger fired on. The other dev arm (reasoner-dev) is
a separate dispatch and is not claimed by this report.

## Cost and the ceiling

The arm is chat-first because the registered candidate was priced that way:

| instrument | projected CNY | ceiling CNY |
| --- | ---: | ---: |
| chat-dev, 214 triggers at the measured `deepseek-chat` arm price | 0.8065 | 1.21 |
| reasoner-dev, 177 triggers at the measured `deepseek-reasoner` arm price | 4.65 | 6.98 |

Before the first call the arm quotes the dispatch with the repository's budget machinery
(`quoteOf` on `unitPriceOf(metrics, model, rules)` over the trigger share — 214/750 on chat-dev,
177/750 on reasoner-dev — and `refusalOf` against `--budget`), and it keeps a running bill during the run: once the ceiling is
reached it stops issuing calls (`budget.stoppedAtBudget`), so concurrency one makes the ceiling a
hard stop rather than a forecast. An unpriced model is refused unless the ceiling is the
deliberate `none`.

## Running it

```bash
# local, zero-spend dry pricing path only needs the cache and the frozen artifact
pnpm bench:nvbench2:feedback-repair \
  --artifact readings/506-nvbench/artifacts/chat-dev.json \
  --arm chat-dev --cache eval/.cache/nvbench2 --budget 1.21 \
  --out eval/out/nvbench2-feedback-repair.json
```

The dispatch is `.github/workflows/nvbench2-feedback-repair.yml`: dispatch-only, chat-first default,
`budget` default `1.21`, frozen `chat-dev` gzip pinned by the SHA-256 of its decompressed JSON
(`1735f6ab…`), secrets interpolated only into the job `env:` map, and the answer store cached under
a key that carries every input which changes a repair request. The workflow uploads
`eval/out/nvbench2-feedback-repair.json` on both outcomes and prints the reading and gate on the
run page.

Testing: `test/nvbench2-feedback-repair.test.ts` (trigger rules, prompt content, paired scoring,
replay, ceiling stop, CLI paths) and `test/nvbench2-feedback-repair-workflow.test.ts` (pin, secret
placement, cache key). The module holds 100% line/branch/function/statement coverage in
`eval/coverage-ledger.json`.

## First dispatch (round 515)

Runner run `53087919268` (deepseek-chat, k = 3, max_tokens 600, budget 1.21) triggered 214 of 750
questions (106 hits / 108 misses), issued 214 calls — 206 repaired, 8 malformed, 0 failed, 0
truncated — and billed CNY 0.2426 of the 1.21 ceiling (264,424 prompt / 10,980 completion tokens;
the repeated system prompt is served from the provider's prefix cache). F1@3 read 28.20% -> 26.88%
(-1.32pp, paired 95% interval [-1.94, -0.71], exact McNemar p = 0.185 over discordant 18 / 10):
88 of the 106 triggered hits were kept, 18 lost, and 10 of the 108 triggered misses recovered. The
gate fails on every clause and the lever is closed as `nvbench2-validator-feedback` in
`eval/baseline/closed-levers.json`.
