# Embedding traffic control and rate-limit backoff

The hosted embedding endpoint behind the semantic grounding tier answers `429` when requests
arrive faster than the account's quota. Round 512–519 fit runs embedded 8,497 texts in 8 batched
calls, which the http provider splits into 64-text HTTP requests — a hundred-odd requests in a
burst — and the old retry loop made two attempts 500 ms apart before failing the whole run. The
provider now owns the traffic control: pacing, `Retry-After`-aware backoff and an adaptive
spacing that widens after a 429. The options live in `packages/ai/src/embedding.ts`, are forwarded
through the embedding registry and the eval provider profiles, and need no edit at a call site.

## What the http provider does

| option | default | behaviour |
| --- | ---: | --- |
| `retries` | 2 | total attempts for a 429/5xx (and a fetch rejection); one means no retry |
| `retryDelayMs` | 500 | base wait after a retryable failure, doubled per attempt and jittered |
| `retryJitter` | 0.5 | fraction of the wait that is random, so retries do not synchronise |
| `maxRetryDelayMs` | 30000 | ceiling of any single wait, an endpoint's `Retry-After` included |
| `minIntervalMs` | 0 | floor of the spacing between two requests this provider sends |
| `maxIntervalMs` | 5000 | ceiling of the adaptive spacing the provider grows to after a 429 |
| `now` | `Date.now` | clock in milliseconds, injectable so pacing tests are deterministic |

- **Pacing.** Consecutive requests leave at least `minIntervalMs` apart across batches, not only
  inside one batch.
- **`Retry-After`.** Both wire forms are honoured: delta-seconds (`retry-after: 3`) and an
  HTTP-date. A malformed header, or a date already in the past, is ignored so the exponential
  backoff applies; the wait is always capped at `maxRetryDelayMs`, so a bad header cannot stall a
  run.
- **Shared cooldown.** The wait a failure asks for is recorded as the earliest instant the next
  request may leave. The next batch waits out the remainder too, rather than only the retried
  request that saw the 429.
- **Adaptive widening.** A 429 doubles the spacing floor, up to `maxIntervalMs`, and never below
  `minIntervalMs`. A burst that drew the limit settles to a slower rate instead of being retried
  at the rate that was just refused. A non-429 retryable failure (5xx) backs off without widening.
- **Configuration guards.** Negative or fractional `maxRetryDelayMs`, `minIntervalMs` and
  `maxIntervalMs` are refused at construction rather than on the wire.

## The hosted profile

`eval/providers.ts` ships the `zhipu` profile as data, and it now carries the traffic settings:

```ts
zhipu: {
  kind: 'http',
  baseUrl: ZHIPU_EMBEDDING_BASE_URL,
  model: ZHIPU_EMBEDDING_MODEL,
  apiKeyEnv: 'ZHIPU_API_KEY',
  retries: 8,
  retryDelayMs: 1500,
  retryJitter: 0.5,
  maxRetryDelayMs: 30000,
  minIntervalMs: 200,
  maxIntervalMs: 5000,
}
```

A 64-text batch at `minIntervalMs: 200` paces at five requests a second; if the account's quota
is lower, the first 429 widens the spacing to 250 ms and doubles on each further 429 up to 5 s,
while the backoff grows 1.5 s → 3 s → 6 s → 12 s → 24 s → 30 s. A custom provider can set the same
fields through `NVBENCH2_EMBEDDING_CONFIG` (`retries`, `retryDelayMs`, `retryJitter`,
`maxRetryDelayMs`, `minIntervalMs`, `maxIntervalMs`) or a registered profile; `EmbeddingProviderSpec`
carries them into the registry's http options unchanged.

## The dispatch that used it

Round 520 dispatched the pre-registered `wide-pool-refit` on a GitHub Runner (run `53118652660`,
head `85d26791`, `nvbench2-gvs.yml` with `embedding: zhipu` and the new `pool: wide` input, folds
5, resamples 10000, seed 20270101). The fit and six priced replays embedded 8,497 texts in 8
batched calls (34,225 prompt tokens, CNY 0.0171 of the 0.05 ceiling) and the run finished in 70
seconds without exhausting the retry budget. The workflow now accepts `pool` (`legacy` default,
`wide` for the round-519 families), passes `--pool "$POOL"` to `fit-gvs.ts`, names its artifact
`nvbench2-gvs-<embedding>-<pool>` and prints the pool in the run summary.

The reading itself failed the pre-registered bar and `nvbench2-gvs-wide-pool-refit` is recorded
closed (36th lever): reasoner dev 35.26 -> 35.96 (+0.70pp, CI [0.15, 1.27], p 0.25) against the
+2.0pp bar, exploratory chat test 33.02 -> 33.67 (+0.65pp, CI [0.19, 1.19]). Shape checks passed
(0 malformed, duplicate fields 33 -> 9 and 76 -> 14); the fitted logistic policy keeps negative
weights on every new family (`sourceAxis` -1.26, `sourceAggregate` -0.71, `sourceTransform` -2.08).

Tests: `packages/ai/test/embedding.test.ts` (65 tests, includes Retry-After seconds/date,
unusable-header fallback, `maxRetryDelayMs` cap, batch pacing, adaptive widening and the option
guards), `packages/ai/test/embedding-registry.test.ts` (9), `test/nvbench2-providers.test.ts` (8,
adds config retry/pacing fields and ill-typed refusals), `test/nvbench2-gvs-workflow.test.ts` (7).
