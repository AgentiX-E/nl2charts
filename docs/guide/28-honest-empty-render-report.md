# An honest percentage for an empty render, and a claim checked against the real corpus

This guide records two things from round 233: one real reporting bug found and fixed with a
red-first test, and one reported bug that was **disproved against the actual corpus** rather than
accepted on inspection. Both come from the same discipline — a number printed as a measurement has
to survive its own edge cases, and a claim about data has to be checked against the data, not a
simplified picture of it. No leaderboard number changes and no dispatch is proposed.

## The bug: a run that scored nothing printed `NaN%`

`eval/text2vis/render.ts` summarizes a whole-corpus render and prints one line of ratios. The
`share()` helper divided by `report.scored`:

```ts
const share = (part: number): string => `${((part / report.scored) * 100).toFixed(2)}%`;
```

A zero denominator is a legitimate state, not an error. `summarize(0, { jobs: [], refusals: [] }, [])`
passes `assertRenderReport`, and `test/text2vis-render.test.ts` already pins that an empty report is
admitted. But describing that report produced:

```
text2vis: rendered 0/0 (NaN%) ...
  refusals 0 (NaN%), declined 0 (NaN%), failed 0
```

This is the same family of defect as round 231's condition-gate `worstFold`: a reader is shown a
self-contradictory or non-numeric value where it expects a measurement. The fix is one guarded
division:

```ts
const share = (part: number): string =>
  `${(report.scored === 0 ? 0 : (part / report.scored) * 100).toFixed(2)}%`;
```

"Nothing scored" is now reported as `0.00%` — an observation of zero, not a division by zero. The
red-first test builds the empty report through the real `summarize`, asserts the description
contains no `NaN`, and asserts the literal `rendered 0/0 (0.00%)` and `refusals 0 (0.00%)` lines.
It failed before the change (`expected ... not to contain 'NaN'`) and passes after. The arithmetic
of every non-empty report is untouched: `test/text2vis-render.test.ts:351` still pins
`rendered 1/4 (25.00%)`. This changes presentation only — no verdict, bar, leaderboard or coverage
ledger changes. `render.ts` stays at 100% lines / 95.96% branches over the file's test.

## The claim that did not hold: "wide rows silently shift columns in the corpus"

A source audit reported that `parseCsv` truncates over-wide rows — that a cell like
`Financial support (eg. charity, funding), 35%` with an unquoted internal comma would be read as
two columns and shift the numeric column to `nominal`, allegedly affecting dozens of rows and
changing which marks the product recommends. That claim rests on a simplified CSV picture. It was
checked against the real artifact rather than accepted.

The corpus file `eval/.cache/text2vis/Text2Vis.csv` has 24 top-level columns (`ID`, `Dataset Name`,
`Table Data`, `Question`, `Answer`, `Visualization Code`, `Summary`, `Chart Type`, …) and 1,985 rows.
`parseCsv` handles quoted fields, doubled quotes and CRLF, so a table with commas nested in the
`Table Data` cell — which is how the corpus writes it — is one cell, not several. Running the real
parser over the real file:

```
columns: 24
rows: 1985
{ short: 0, exact: 1985, wide: 0 }
```

Every row has exactly the header's width. There are no over-wide rows to truncate, so the reported
failure mode cannot occur in this corpus. The downstream `parseResultSet` in `profile.ts` reuses the
same `parseCsv` and trims each cell, so the "space after comma makes every measure nominal" case is
also already handled in the one place that produces the cells. The example in the claim silently
assumed a CSV parser without quote handling; the shipped one has it, and the tests at
`test/text2vis-dataset.test.ts:93-101` pin the quoted-comma, quoted-newline and doubled-quote cases.

This is the reason the audit is recorded as a **disproved claim** and not a fix: changing the parser
to accommodate a failure mode that the real data never exhibits would move which marks are
recommended, force a re-pinning of the decided/shipped baselines, and make the numbers worse for a
bug that does not exist. Rule 14 says a counter-intuitive result gets a code check first — here the
code check and the data check together said "no bug", so nothing was changed.

## What this round does and does not establish

Both outcomes are small and honest. One real presentation bug is fixed at zero cost and pinned by a
test that failed first. One plausible-sounding data bug is checked against the real 1,985-row corpus
and found absent, so no speculative re-pin is made. The remaining Text2Viz gap to Step-NL2VIS
(81.50 F1@3, SFT, a different claim) is unchanged and is a generation-side / model-backbone
decision, not a parser defect. `gate:all` is green with both database suites wired; all four
coverage dimensions stay above 95%; no LLM call, no dispatch, ¥0.
