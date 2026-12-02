# Guide 38: When a stronger aggregator loses — pool width and conversion are a product

Round 250 dispatched the second pre-registered full-loaded arm from guide 37 and got a negative
result that is more informative than a win would have been. It spends one registered dispatch,
moves no leaderboard, and closes the last training-free mechanism lever with evidence.

## 1. The question left open by round 249

Guide 37 re-read the 8.67pp same-model OpenSearch-SQL gap and found it had been measured with our
weak `metadata+evidence` arm — one prompt, zero mechanisms — against the competitor's loaded
pipeline. Installing mechanisms on a 9-candidate pool (`select-mixed-rule-spread3`) cut the gap to
5.49pp. The pool held a correct statement on 69.9% of questions but the result-set aggregator
converted only 88% of them, so round 249's working hypothesis was: **the aggregator is the
bottleneck; install the strong one.**

`askdata-shape` is that strong aggregator — a five-variant schema-alignment linker rebuilt from the
leader's published shape (the leader releases no code). Its bars were registered before the run.

## 2. The result: a resolved-size negative

On the same locked 346-question coordinate (three databases excluded, question-set hash
`753fe1ea7653e21c`, set diff 0 against the baseline, same model and judge, competitor not
re-dispatched):

| arm | EX on 346 | paired vs competitor | p | MDE |
| --- | --- | --- | --- | --- |
| competitor OpenSearch-SQL (loaded, lower bound) | 67.05% (232/346) | — | — | — |
| ours `metadata+evidence` (zero mechanisms) | 58.38% | −8.67pp | 0.0004 | 6.77pp |
| ours `select-mixed-rule-spread3` (9-candidate + vote) | 61.56% (213/346) | −5.49pp | 0.0226 | 6.43pp |
| ours `askdata-shape` (5-variant alignment linker) | 58.96% (204/346) | −8.09pp | 0.0009 | 6.68pp |

The linker scored *below* the competitor by 8.09pp with |delta| > MDE — a resolved-size negative —
and below the cheaper weak-aggregator arm by 2.6pp. It is not adopted. Artifact:
`eval/baseline/opensearch-askdata-parity.json`; seven red-first tests in
`test/askdata-parity-readout.test.ts` pin every number so it cannot be re-read as a parity win.

## 3. Why the "strong" aggregator lost: the product, not the factor

The artifact was audited first (rule 14): cases are question-for-question identical, the base
fingerprint matches, the arm really spent 8.29 calls/case running all five variants — so this is not
a measurement bug. The decomposition explains the sign:

| arm | pool ceiling (correct statement present) | aggregation conversion | score = ceiling × conversion |
| --- | --- | --- | --- |
| `select-mixed-rule-spread3` | 69.9% (242/346) | 88.0% (213/242) | 213/346 = 61.56% |
| `askdata-shape` | 63.0% (218/346) | 93.6% (204/218) | 204/346 = 58.96% |

The linker's aggregator is genuinely better — it converted 93.6% of the answers sitting in its pool
against the weak rule's 88.0% — but its five-variant field union **narrowed the pool**: the number of
questions with a correct statement fell from 242 to 218. The 24-question ceiling loss outweighs the
conversion gain. Score is a *product* of pool recall and aggregation precision; improving one factor
while shrinking the other is a net loss.

This corrects round 249's hypothesis. The bottleneck is not the aggregator alone; it is the joint
of a deep pool **and** a strong aggregator. It also matches this repository's independent audit of
the leader's rebuild: the shape reproduces the linking recall but not the score, because the score
lives in eight retrieved demonstrations and template fusion that were never published. A
precision-leaning field union, here as there, cuts recall below a wide pool.

## 4. The engineering fix found on the way: subset declarations

The dispatch produced its artifact but the structural gate went red — not because the measurement
failed, but because the gate compared a 346-question database-exclusion subset against the full
split's 496-question floor (pin `7f9b23...` vs subset `0c0eef...`). The gate's subset exemption only
recognized `requested < available` (a limit sample); an exclusion subset has `requested ==
available` by construction, so the exemption was silent.

The fix follows the gate's own declaration philosophy. The runner now writes `excludedDatabases`
into the artifact whenever `BIRD_EXCLUDE_DBS` is set, and the gate reads that declaration to switch
off the corpus-pin and full-sample checks — out loud, as notes — while leaving every quality check
untouched. An artifact that loses questions *without* declaring them is still rejected. Four
red-first assertions in the gate's self-test pin the behavior; a local dry-run confirms the field is
written and the real subset artifact now passes (exit 0). This is a root-cause fix, not a threshold
loosening, and it makes future competitor-aligned subset dispatches green without hiding a changed
sample.

## 5. State and honest bounds

Both full-loaded arms are now measured; neither closes the 5.49pp residual to the competitor's
lower bound at this sample size. The residual is generation/demonstrations/backbone — stated as a
negative with its artifact, not an unread mechanism. No SOTA claim; no leaderboard number moved;
the rival was not re-dispatched. The `opensearch-mechanisms` lever is now closed with both readings
cited. The remaining training-free space is exhausted; the next lever would be a decision about
demonstrations/backbone or sample size, not another mechanism.
