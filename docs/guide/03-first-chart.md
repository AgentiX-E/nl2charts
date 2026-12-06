# Your first chart

This chapter goes from an array of rows to an SVG string, and explains each step
so you can replace any of them.

## 1. Profile the rows

```ts
import { profileRows } from '@agentix-e/nl2charts-chart';

const rows = [
  { month: '2026-01-01', region: 'north', revenue: 120, orders: 12 },
  { month: '2026-02-01', region: 'north', revenue: 150, orders: 18 },
  { month: '2026-03-01', region: 'south', revenue: 90, orders: 9 },
];

const profiles = profileRows(rows);
```

Each profile answers: what type is this column, how many distinct values, how
many nulls, and (for numbers) the range.

```ts
[{ name: 'month', type: 'temporal', distinct: 3, nulls: 0, negative: false },
 { name: 'region', type: 'nominal', distinct: 2, nulls: 0, negative: false },
 { name: 'revenue', type: 'quantitative', distinct: 3, nulls: 0, min: 90, max: 150, negative: false },
 …]
```

Type inference is intentionally simple and explainable: all numbers are
quantitative unless cardinality is very low (then ordinal) or the column walks
the calendar (then temporal); ISO-looking strings are temporal; everything else
is nominal. If your column is misclassified, build the `ChartIR` by hand with the
type you know.

A column counts as a calendar when every value is an integer, none repeats, the
distinct values are a contiguous block inside 1900–2100, and the rows read one
year apart. That is deliberately stricter than "four digits in the 2010s": a
column of prices in the 2000s is a measure, and the same column of years with
gaps in it stays one too. The reason the rule exists at all is that a `YEAR`
column arrives as a number from most drivers and as text from most CSVs, and
those two transports used to produce two different charts for the same data.

### A column of two values is decided by the values

Low cardinality usually means a scale: `1, 2, 1, 2` is an ordinal column, and a
bar over it is a bar over two categories rather than a measure. With exactly two
values the rule has nothing to count, so the values themselves decide:

| a column of | is read as | why |
| --- | --- | --- |
| `1999, 2000` | ordinal | two years are the pair the calendar rule refuses to call a timeline |
| `1, 2` | ordinal | a small whole number (≤ 20) is a scale or an encoding before it is a measurement |
| `47.92, 29.01` | quantitative | neither a scale nor a year |
| `2019.5, 2020.5` | quantitative | not whole numbers, so not years |

This matters most for wide tables: `Oman` and `Samoa` against seven year columns
is a two-row table, and before this rule every one of its seven measures was read
as an ordinal, which left the table with **no measure at all** — and a table with
no measure is one every mark refuses.

### If you parse a result set yourself

`profileRows` reads JavaScript types, so a column of strings is a label column —
`"43.54"` is text and a bar over it has no measure. The drivers in
`@agentix-e/nl2charts-node` hand you typed values (a `numeric` arrives as a
`number`, a `NULL` as `null`) and need nothing from you. A result set you copied
out of a terminal is different: two conversions decide whether the chart is
possible, and both are worth writing down.

**A printed absence is a null.** `-`, `--`, `—`, `n/a`, `null`, `none` and a lone
`.` are how a result set prints a value that is not there. Read as text, one dash
in a column of fifteen numbers makes the whole column nominal, the table loses its
measure, and every chart that needs one is refused with `a bar needs a category
axis and a measure`. The check has to be on the whole cell: `5-10` is a band and
`2019-01-01` is a date.

**A number is read from its formatting.** `1,234`, `$1,234`, `38%` (as `38` — a
chart cares about relative height, not the unit) and the accounting negative
`(1,234)` as `-1234` are all numbers. A space-grouped number and a European
`1.234,56` are deliberately not: both require guessing which separator is the
decimal one, and a guess here turns a category into a measure.

### A result set with no measure is charted by counting

A grouped query often answers with the count already in it: one categorical
column and no number. `toChartIR` draws that table rather than refusing it, by
counting how many rows each category accounts for — the measure such a table
always has.

```ts
const ir = toChartIR('Which genre has the most plays?', [
  { genre: 'History', play: 'Henry V' },
  { genre: 'Tragedy', play: 'Hamlet' },
  { genre: 'Tragedy', play: 'Macbeth' },
]);
// ir.mark      === 'bar'
// ir.encoding.x === { field: 'genre', type: 'nominal' }
// ir.encoding.y === [{ field: 'count', type: 'quantitative', aggregate: 'count' }]
// ir.data      === [{ genre: 'Tragedy', count: 2 }, { genre: 'History', count: 1 }]
```

Two conditions decide whether this is a chart or a refusal, and both are facts
about the data rather than settings:

- **A category has to repeat.** A count over a column of unique values is a row
  of equal bars, so a table of twelve countries with nothing else is still
  refused — correctly, because there is nothing to compare.
- **A mark still has to fit.** The counted measure is one measure, so a scatter
  (two measures), a boxplot (five numbers a row) and a radar (three) are still
  out of reach, and a pie still needs one category of at most twelve slices.

The count is *materialised*, not declared: the IR carries one row per group and
the ref names the column it produced with `aggregate: 'count'`. A result set that
already has a column called `count` keeps it, and the folded one is added as
`count_2`. If you build the IR yourself, `recommendChart` will offer the counted
measures only when you pass `rows` — the number of rows the profiles were taken
from — because a recommend function handed profiles alone cannot tell twelve
countries from twelve thousand sales.

```ts
const CURRENCY = /^[$€£¥₹]\s?/;
const GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const MISSING = /^(?:-+|—|–|n\/?a|null|none|\.)$/i;

function cell(value: string): number | null {
  const text = value.trim();
  if (text.length === 0 || MISSING.test(text)) return null;
  const parenthesised = /^\((.*)\)$/.exec(text);
  const body = (parenthesised?.[1] ?? text).replace(CURRENCY, '').replace(/%$/, '').trim();
  const plain = GROUPED.test(body) ? body.replace(/,/g, '') : body;
  if (plain.length === 0 || /^0\d/.test(plain)) return null; // a leading zero is a code
  const parsed = Number(plain);
  if (!Number.isFinite(parsed)) return null;
  return parenthesised === null ? parsed : -parsed;
}
```

The leading-zero rule is the one that is easy to miss: a zip code, an account
number and a phone prefix are digits and are not quantities, and a chart over them
is a chart of nothing.

### What the recommender can lead with

The contract has eleven series: bar, line, pie, scatter, boxplot, heatmap, funnel,
candlestick, radar, parallel and gauge. A question that names a picture outside
that list — an area chart, a histogram, a violin plot — is answered with the
nearest series the contract does have, and `recommendChart` says so in its
reasoning: an area is covered by a line, a histogram by a bar **when a cue that
names the intent put the bar there** (`"show a histogram of revenue"` does,
`"the distribution of revenue"` does not — that one is a boxplot, which is a
summary of five numbers rather than a picture of the bins). Nothing is covered for
a violin plot: there is no series to stand in for it.

## 2. Ask for candidates

```ts
import { enumerateCandidates } from '@agentix-e/nl2charts-chart';

const candidates = enumerateCandidates(profiles);
// [ { mark: 'line', score: 0.9, reason: 'temporal-x-quantitative-y' },
//   { mark: 'bar',  score: 0.8, reason: 'category-x-quantitative-y' }, … ]
```

Candidates are *structurally valid* options, not a decision. A pie is offered
only when the measure is non-negative and one category has at most twelve
slices — twelve is the default, a second argument to `enumerateCandidates` and
the `maxSlices` option of `recommendChart` override it.

The twelve is a reading rather than a round number. Seven was the limit this
library shipped until it was measured against
[Text2Vis](https://huggingface.co/datasets/mizanurr/Text2Vis), a corpus of 1,985
questions — 1,470 of which carry a chart label this build can score — each with
the chart its authors judged correct. A cap of eight or nine scores *worse* than
seven — it admits the tables the corpus drew as bars at eight and nine categories
while still refusing the ones it drew as pies at ten and twelve — and twelve is
the first value where the pie a question asks for is no longer overruled by a
constant. `docs/benchmarks.md` carries the whole curve.

## 2b. Or let the question choose

`enumerateCandidates` reads the profile alone, so it can only ever suggest five
marks — bar, line, pie, scatter, heatmap. The other seventeen series types in the
contract were reachable by hand only. `recommendChart` closes that gap without a
model: it reads the phrases that name a shape, and the preconditions that a
column set can witness.

```ts
import { recommendChart } from '@agentix-e/nl2charts-chart';

const choice = recommendChart('What share of revenue does each region hold?', profiles);
// { recommendations: [ { mark: 'pie', score: 5,
//       cues: ['share'],
//       reasons: ['profile:one-named-category-and-a-measure', 'cue:share "share"'] }, … ],
//   refused: [ { mark: 'scatter', reason: 'a scatter needs two measures' }, … ] }
```

Two properties make the answer auditable rather than persuasive:

- **The score is counted, not weighed.** Three points for the first mark a cue
  names, two for the rest, plus the structural prior. A reader can recompute
  `score: 5` from the two facts printed next to it, which is not true of `0.83`.
- **Every rejection is reported.** `refused` carries the sentence that explains
  what the result set lacks — `a boxplot reads five numbers per row and this
  result has 1 measure over 12 rows, the fullest holding 12 numbers` — so a caller
  that prefers another mark knows what would have to change, and a wrong choice has
  a trace instead of a mystery.
- **The data can outrank the list order, not the question.** A bar over months and
  a line over months carry the same numbers, and only the line states the interval
  between them, so when the axis is a time axis the line is paid a bonus of three —
  a cue's rate — reported as `profile:time-axis`. It is paid in the score, never in
  the primary key, so a question that *names* a mark still gets it: `Daily open and
  close prices` has a time axis and is still a candlestick, because `volatility`
  asks for one. Before this, bar and line scored the same and the tie fell to the
  order of the mark list, which meant the answer to `Revenue for each month` was a
  bar because `bar` happens to be listed first.

Cues are read case-insensitively, including the Chinese phrases: `readCues` lowercases the question
before matching, so every pattern is written in lowercase. A Chinese question such as `K线图` or
`股票K线走势` therefore fires the `volatility` cue and draws a candlestick, the same as
`Daily open and close prices` or `开收盘价走势` does.

Seven marks can be chosen this way on top of the original five: funnel, boxplot,
candlestick, radar, parallel, gauge, and pie over a twelve-slice limit. The set
is bounded on purpose: a map needs geometry no result set carries, a tree needs a
hierarchy a flat table does not describe, and a custom series needs a `renderItem`
function that cannot travel in a contract. Those stay hand-specified.

For a candlestick, the four numbers can also carry Chinese column names: `开盘价`,
`收盘价`, `最低价`, `最高价` are matched to `open`, `close`, `low`, `high` by exact
name, so a Chinese question over a Chinese-named result set still draws a candle
in the right order — not the table's column order, which would invert its colours
and wick. English and mixed column names are matched the same way, and a name such
as `开盘成交量` is never mistaken for an open price.

The same rule applies to a boxplot. The renderer reads its five numbers as
`[min, q1, median, q3, max]`, so a summary table named `最小值`, `下四分位数`,
`中位数`, `上四分位数`, `最大值` is matched by exact name into that order rather
than the table's column order — which would put the whiskers and median in the
wrong places. English and mixed names work the same way.

To go straight to a renderable contract, use `toChartIR`. It picks the winner,
orders tuple columns the way the renderer reads them (a candlestick is
`[open, close, low, high]`, a boxplot `[min, q1, median, q3, max]`, not "the first
numbers"), fills the title with the question and the alt text with the mark and
row count:

```ts
import { toChartIR } from '@agentix-e/nl2charts-chart';

const ir = toChartIR('Daily open and close prices', rows);
lint(ir); // no errors
```

A record cannot tell `toChartIR` what order its columns were in. `Object.keys` enumerates
integer-like keys first, so a result set with a year column (`{ country: 'Armenia', '2016': null }`)
enumerates as `['2016', 'country']` and the chart is drawn against the year column — which, in a
table where that column is empty, is a bar chart of nothing. Read the columns from your table and
pass them:

```ts
const ir = toChartIR(question, rows, { columns: resultSet.columns });
```

A column every cell of which is null is never chosen as an axis or a measure, whether or not you
pass the order.

### A distribution that lives in the rows

A boxplot reads five numbers per row, which is the shape of a pre-aggregated export. Most
result sets do not look like that: `SELECT year, revenue` returns one observation per row,
and the distribution is the column rather than the table. That table is a boxplot too — the
five numbers are folded out of the measure, one box per measure, and each box is labelled
with the column it summarises:

```ts
import { toChartIR } from '@agentix-e/nl2charts-chart';

const rows = [
  { year: '2021', revenue: 10 }, { year: '2022', revenue: 20 },
  { year: '2023', revenue: 30 }, { year: '2024', revenue: 40 },
];
toChartIR('show the distribution of revenue', rows, { mark: 'boxplot' });
// data:    [{ measure: 'revenue', min: 10, q1: 17.5, median: 25, q3: 32.5, max: 40 }]
// encoding: { x: { field: 'measure', type: 'nominal' },
//             y: [{ field: 'min', type: 'quantitative' }, { field: 'q1', … }, …] }
```

Three facts about the fold are worth knowing before you rely on the numbers:

- **The quartiles are interpolated**, at position `(n - 1) * p` between the two order
  statistics around it — the estimator R calls type 7 and numpy calls `linear`. The
  nearest-rank estimator would read the quartiles of `1..10` as 3 and 8 instead of 3.25 and
  7.75, and the box would be a picture of a different distribution.
- **Four observations is the floor**, and it is a property of the summary: at four, each
  quarter of the box is anchored by an observation of its own. Below that the box's shape is
  the interpolation rule's, not the data's, and the mark is refused.
- **One box per measure, never one box for all of them.** A table of `Male` and `Female`
  percentages asked as "the distribution of male percentages" draws both boxes, labelled; a
  single box would silently summarise whichever column had the wider range, and no
  label-based score could see the substitution. A cell that is not a finite number is left
  out of the sample rather than poisoning it.

The score follows the same logic as the reading. A boxplot folded out of rows is priced like
a bar — the table it summarises is one a bar also reads, and the bar discards nothing to do
it — so it wins where a question asks for a distribution and not otherwise: `Revenue by
product` over four products stays a bar. A table that carries five numbers in *columns* is
the other case, and there the boxplot outranks the bar unasked, because a bar would draw one
of the five numbers and drop four.

It throws `NL2C_E_NOT_SUPPORTED` for an empty result set, or for one no mark can
encode, and names the columns it saw.

### A ranking question is ordered by its measure

`Top products by revenue` is a question about an order, and the order of a result
set is the order the query returned its rows. The two are not the same, so
`toChartIR` sorts a bar, pie or funnel by its measure when the question names a
ranking — largest first for `top`/`highest`/`most`, smallest first for
`lowest`/`fewest`, decided by whichever ranking word appears first in the
sentence. A table with no measure is drawn from its row counts and those counts are
ranked the same way.

Three boundaries, all of them deliberate:

- **A nominal axis only.** `2021, 2022, 2023` is an axis that carries its own
  order; sorting a time axis by its measure would draw a line through a shuffle.
  `2027-Q1` and `March 2014` are read as time for the same reason.
- **Sorting, never truncating.** `top 5` reorders the rows it was given and drops
  none; the chart shows the evidence the query returned.
- **Nothing at all when the question ranks nothing.** `Revenue by product` keeps
  the order the query produced, byte for byte.

If you want the order under your own control, build the `ChartIR` and pass `data`
already sorted — this layer reads the question, not your intent, and an IR you
construct is not touched.

> **What this is not.** There is **no encoding score** behind this layer. What
> exists is `pnpm bench:text2vis:rule`: it scores the *cue half* — the mark the
> question names — against Text2Vis (EMNLP 2025), the one public corpus that
> labels a chart, and it does so with no model call, no database and no renderer.
> It prints three numbers together, because any one of them alone is a number
> about nothing: `top-1` (the leading mark carries the labelled family), the
> `shortlist` (some recommended mark does), and the two constants it has to beat
> (`always <most frequent>`, `always bar`). A corpus label the table has no family
> for is excluded from the score and **named in the log** rather than folded into
> `bar`.
>
> The other half is `pnpm bench:text2vis:profile`, which scores the shipped entry
> point with the corpus's own result set in front of it — no model, no database,
> no renderer, because the corpus ships the table. That reading is
> **610 of 1,470 (41.50%)** and it is held by a floor: `pnpm gate:text2vis` fails a
> run that comes back lower, and fails one that comes back over a different number
> of rows, because the scorer is deterministic and a fall is therefore never noise.
>
> What that still leaves unmeasured is stated in the module rather than implied
> here: whether the right mark is drawn with the right fields and aggregate (that
> needs a rendered comparison, which needs a renderer), and whether any single
> label is more than one annotator's judgement. The tests pin the rule table
> against a named fixture, and that fixture is a regression corpus, not a
> benchmark.

### A table written sideways has three readings

Some result sets state their shape backwards: one row per entity, one *column* per
period.

| country | 2019 | 2020 | 2021 |
|---|---:|---:|---:|
| Oman | 1203 | 1180 | 1164 |
| Samoa | 200 | 210 | 219 |

Nothing in that table is a chart yet — it is two rows and four columns, and a bar
over it would draw one of the three years and drop the other two. `toChartIR`
recognises the shape and *melts* it: one row per entity and period, with the period
columns turned into a column and their numbers turned into a measure. That long
form is two categories and one measure, and it has exactly three pictures:

| `mark` | what you get | axes |
|---|---|---|
| `line` (the default) | one line per entity | period × value, coloured by entity |
| `bar` | side-by-side bars, one group per period | period × value, grouped by entity |
| `heatmap` | a matrix of the two categories | period × entity, coloured by value |

```ts
toChartIR('Population by year', rows).mark;                      // 'line'
toChartIR('Population by year', rows, { mark: 'bar' }).mark;     // 'bar'
toChartIR('Population by year', rows, { mark: 'heatmap' }).mark; // 'heatmap'
toChartIR('Population by year', rows, { mark: 'pie' });          // throws: not a picture of two categories and one measure
```

The default is the line because the columns *are* a timeline and a line states the
interval between periods. The other two are not preferences: on the benchmark's
144 wide tables, **71 are labelled `Line` and 53 `Bar`**, so "one line per entity is
the only reading" was a claim about the first implementation rather than about the
reshape. A mark the long form cannot hold is refused with its own sentence instead
of being drawn as the nearest neighbour — a pie of *entity × period* would slice
one against the other, which is a total the table never stated.

### Letting a model choose the mark

Everything above is free, offline and deterministic, and that is the default for a
reason: a chart name is a one-word answer that a rule table gets right 41% of the
time on Text2Vis, and a model asked the same question — with no table, no result
rows and no image — gets it right **58%**. Neither is a decision you want to make
for a user by accident, so the model path is opt-in and costs nothing until you
opt in.

```ts
import { assistedChartIR } from '@agentix-e/nl2charts-chart';
import { createChartAdvisor, createHttpProvider } from '@agentix-e/nl2charts-ai';

const advisor = createChartAdvisor(
  createHttpProvider({ baseUrl: 'https://api.deepseek.com/v1', apiKey: process.env.LLM_API_KEY!, model: 'deepseek-chat' }),
);

const { ir, decision } = await assistedChartIR('What share of revenue does each region hold?', rows, {
  columns: resultSet.columns,
  advisor,
});
// decision: { mark: 'pie', source: 'model', product: 'pie' }
// If the endpoint fails: { mark: <the table's answer>, source: 'product', fallback: 'unavailable' }
```

Four properties, each of them a thing that goes wrong in a product that adds a
model to a deterministic path:

- **Without an advisor there is no path.** `advisor` absent returns before its
  first `await`, and `assistedChartIR` returns exactly what `toChartIR` returns —
  the same object, byte for byte. Adding the feature cannot change an application
  that does not turn it on.
- **A failure is the table's answer, not an error.** An endpoint that times out, a
  reply that names nothing, a name that is not on the list — all three fall back
  and all three are *counted separately*, because they have three repairs. A chart
  that becomes unavailable because somebody else's endpoint did is a chart a user
  cannot have.
- **The model chooses the shape; the result set still decides the content.** The
  override sets the mark and nothing else: the admission rules still apply, the
  encoding is still derived from the columns, the rows are still folded, ordered
  and limited by the same code. `decision.veto` is how a refusal is reported — a
  mark the long form of a wide table cannot hold is refused with its own sentence,
  and never coerced into a neighbour.
- **The prompt is a measured artifact, not a message.** It is the same two messages
  the benchmark sends — four lines, ~180 tokens, one word out — because the reading
  it produces is a number *about that text*. `test/text2vis-ship.test.ts` compares
  the shipped builder against the arm's character for character, and the shipped
  list of marks against the arm's gloss for gloss. A wording changed in one place
  and not the other would change the task without changing the measurement.

#### Asking again, over the pictures this table can actually make

The eleven-mark list is the same for every question, and a result set holds fewer
than eleven of them. So a model can name a mark its own table refuses — `boxplot`
for a table with no distribution in it — and the product then draws the rule
table's answer instead. That is a real case, not a corner: **223 of the 1,470
benchmark rows** name a mark their table cannot hold.

`repair: true` asks a second question instead, over `admittedOptions` — the same
instructions, a shorter list, computed by trying each mark through the same
`toChartIR` that will draw the answer:

```ts
const { ir, decision } = await assistedChartIR(question, rows, {
  columns: resultSet.columns,
  advisor,
  repair: true,
});
// decision: { mark: 'bar', source: 'model', product: 'gauge', repaired: true }
// The first answer was `boxplot`; the table holds { bar, line, pie, funnel }; the
// model was asked again and chose `bar`.
```

Three things it will not do:

- **It is not asked when there is nothing to choose.** A table that holds one mark
  is not asked a question with one answer, and a table whose rows cannot be drawn at
  all is refused before anybody is consulted.
- **It cannot rescue a wrong intent, and does not try.** A model that meant a
  boxplot and is offered `bar` may simply choose `bar`. The question it answers is
  narrower — *of the pictures this table can make, which one did you mean?* — and
  whether that is worth the calls is a measurement, published in
  [the benchmarks](../benchmarks.md), not an assumption here.
- **It does not change the first answer's role.** `decision.mark` is the first
  answer unless `repaired` is set, so a caller reading decisions sees one question
  per row; the second one is reported separately, never folded in.

The cost is bounded by refusals rather than by rows: one extra call only where the
first answer was impossible, and none anywhere else.

> **What the second question measured, and why it is off.** On the 1,470-row benchmark it
> reaches 200 of the 223 refused rows, costs ¥0.058, and reads **36 right against the
> table's 39** on exactly those rows — so the shipped reading falls from 754 to 751. The
> option stays in the API and the code stays tested, because it answers a real question
> correctly; it is simply not better than the rule table, and a feature that loses three
> rows is not shipped on the grounds that it is elegant. The distribution of the 223
> refusals is what closes the argument: 144 of them were `boxplot`, a mark this product
> could then draw only when the table already carried a five-number summary. That count was
> the argument for fixing the *admission* rather than the question — the tables had the
> distribution, spread across their rows — which is what the next section does. The
> population of refusals is smaller now, and the verdict still stands for the rows that
> remain: a shorter list cannot invent a picture the table has no shape for.

Cost is bounded by the shape of the call: one request per question, `max_tokens`
96 (absent for an endpoint that thinks aloud), `temperature` 0, and the same
prefix on every call so the provider's own cache bills it at the cached rate — at
the prices this repository benchmarks with, **¥0.0004 per row**. `advisor.usage()`
reports what was spent, because a feature whose cost cannot be read is a feature
whose cost is discovered on the invoice.

> **What the model path reads.** Same 1,470 rows, same scorer: 861 of 1,470 by the
> model alone (58.57%), 610 by the rule table, and **863 by routing between the
> two** — the model everywhere it answered, the table where it did not. That last
> number is the one this API implements, and `pnpm bench:text2vis:ship` re-runs the
> shipped code against the answers already on disk to prove the product and the
> published policy are the same rule, row for row, at ¥0. What a caller *receives*
> is the third reading, **807 of 1,470 (54.90%)**: a mark the admissions refuse is
> not drawn and the table answers instead, so 144 rows are answered by the table
> rather than by the model, and 138 of them change the chart.

## 3. Build the IR

```ts
const ir = {
  version: '3.0',
  mark: candidates[0].mark,
  encoding: {
    x: { field: 'month', type: 'temporal' },
    y: { field: 'revenue', type: 'quantitative', aggregate: 'sum' },
  },
  data: rows,
  title: 'Revenue by month',
  alt: 'Monthly revenue: 120 in January, 150 in February, 90 in March.',
} as const;
```

`alt` is not decoration. `lint` reports its absence as an `error`, because a
chart without a text alternative cannot be cited, searched or read aloud.

## 4. Lint before you render

```ts
import { lint, isRenderable } from '@agentix-e/nl2charts-chart';

const issues = lint(ir);
if (!isRenderable(issues)) throw new Error(issues.map((i) => i.message).join('; '));
```

The twelve rules:

| Rule | Severity | What it catches |
| --- | --- | --- |
| `empty-data` | error | nothing to draw |
| `missing-alt` | error | no text alternative |
| `pie-negative-value` | error | a pie cannot encode negatives |
| `scatter-axis-not-quantitative` | error | scatter with a category axis |
| `missing-title` | warn | an unciteable chart |
| `pie-slice-overflow` | warn | more than 7 slices |
| `series-overflow` | warn | more than 8 series |
| `bar-category-overflow` | warn | more than 30 bars; use a table |
| `line-x-not-temporal` | warn | a line implies order |
| `duplicate-encoding` | warn | the same field twice |
| `measure-without-aggregate` | warn | a forgotten `sum`/`avg` |
| `print-relies-on-color` | warn | colour-only distinction in print |

## 5. Compile and render

```ts
import { compileToECharts } from '@agentix-e/nl2charts-chart';
import * as echarts from 'echarts';

const option = compileToECharts(ir);

// Browser
const chart = echarts.init(document.getElementById('chart')!);
chart.setOption(option);

// Server (SVG string, no DOM)
const ssr = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 640, height: 400 });
ssr.setOption(option);
const svg = ssr.renderToSVGString();
ssr.dispose();
```

The option object is plain data. You can log it, diff it in a snapshot test, or
send it over the wire — that is what makes visual regressions reviewable.

## Exporting the chart as Python

If your report pipeline is Python, or you want a PNG without a browser anywhere in the path, the
same IR compiles to matplotlib source:

```ts
import { compileToMatplotlib } from '@agentix-e/nl2charts-chart';

const source = compileToMatplotlib(ir); // a string; it draws nothing by itself
```

The source is a pure function of the IR — no interpreter, no IO — so it can be stored, reviewed and
diffed. To get a picture, run it where matplotlib lives:

```python
import matplotlib
matplotlib.use("Agg")          # no display in a server process
import matplotlib.pyplot as plt

plt.show = lambda *a, **k: plt.savefig("chart.png", dpi=110, bbox_inches="tight")
exec(compile(source, "<chart>", "exec"), {"__name__": "__chart__"})
```

Two things to know before you rely on it:

- **Nine of the eleven recommendable marks have a matplotlib counterpart** — bar, line, scatter,
  pie, heatmap, funnel, boxplot, candlestick and their variants. `gauge` is refused on purpose: a
  gauge states a value *against a scale*, and this contract carries the value without the scale, so
  drawing one would be the library choosing a ceiling and reporting it as your data's. The refusal
  is `NL2C_E_NOT_SUPPORTED` and its message says which of the two it is.
- **The categories are drawn at integer positions and labelled with `xticks`.** That is what lets a
  column that mixes numbers with text (`[65, "nan", 29]`) or holds a null reach a figure instead of
  an exception — a detail that costs nothing in the output and prevents a whole class of runtime
  failures.

If you need a browser-quality PNG or an interactive chart, use `compileToECharts` above; the
matplotlib path exists for reproducibility and for pipelines that already run Python.

## Themes and print

```ts
const printable = { ...ir, theme: 'print', width: 800, height: 600 };
```

`theme: 'print'` adds a lint warning when colour is the only thing separating
series, because the printed page will lose it.

## All 22 series types, and the two that need help

The contract offers 22 series types, and every one of them is rendered to SVG by
the test suite. They are not interchangeable, so the library publishes what each
one needs:

```ts
import { describeMark } from '@agentix-e/nl2charts-chart';

describeMark('boxplot');
// { mark: 'boxplot',
//   summary: 'Show a distribution as min, quartiles and max.',
//   channels: ['x', 'y'],
//   tuple: 5,
//   requiresGeo: false,
//   requiresRenderItem: false }
```

`tuple` is the number of numbers one row must supply: a boxplot reads five
(min/q1/median/q3/max), a candlestick four (open/close/low/high), a theme river
three but from three different channels. A cell that is not a finite number
becomes `null` rather than `0` — a zero in a quartile is a claim about the data.

Two marks cannot be satisfied from a result set alone, and the compiler says so
instead of emitting a series that throws inside the renderer:

## What each mark reads, before anything is drawn

The twenty-two series types are not twenty-two styles of the same picture. Each
reads a different number of columns per row, from different channels, so an
encoding that draws one correctly draws another as something else. `supportOf`
answers the question first, and answers it in the same terms the compiler and the
linter use:

```ts
import { supportOf, compileToECharts } from '@agentix-e/nl2charts-chart';

supportOf(ir);   // { supported: false, missing: ['a boxplot reads 5 numbers per row from y and was given 2'] }
```

| Family | Marks | Reads | Refused when |
| --- | --- | --- | --- |
| Cartesian | `bar` `line` `scatter` `effectScatter` `pictorialBar` | a measure from `y` or `theta` | neither is encoded |
| Radial | `pie` `funnel` | a category (`theta` or `x`) and a measure (`y` or `color`) | either is missing |
| Single value | `gauge` | one measure from `y` or `theta` | neither is encoded |
| Tuple | `boxplot` `candlestick` | 5 and 4 numbers per row, positionally, from `y` | fewer than that many columns |
| Matrix | `heatmap` | two dimensions from `x` and `y`; the measure from `color`, `size` or `y` | either axis is missing |
| River | `themeRiver` | time from `x`, a measure from `y`, a stack from `series` or `color` | any of the three is missing |
| Profile | `radar` | a metric name (`theta` or `x`) and a measure (`y`) | either is missing |
| Coordinates | `parallel` | two axes: `x` plus one `y`, or two `y` | fewer than two |
| Grouped route | `lines` | `x` and one measure from `y` | either is missing |
| Regions | `map` | `ir.map` naming registered geometry, plus a region name (`x` or `theta`) | either is missing |
| Hierarchy | `tree` `treemap` `sunburst` | a name (`theta` or `x`); a measure from `y` is optional | the name is missing |
| Network | `graph` `sankey` | a source (`x`) and a target (`series` or `color`) | either end is missing |
| Function | `custom` | a `renderItem` function, which cannot travel in a strict IR | always, and the option carries no series |

Two consequences are worth stating because they are product behaviour rather than
implementation detail:

- **A refusal is an error, not a warning.** `lint(ir)` reports every gap above as
  `encoding-unsupported` at `error` severity, and `isRenderable` therefore returns
  `false`. A chart the linter clears with no errors is one the compiler will draw.
- **Nothing is drawn for a refused mark.** The option carries an empty `series`
  instead of a placeholder with a null value, because a gauge with a null needle
  and a pie with one unnamed slice look like a rendering bug rather than a
  contract violation.

The two marks above that need something the contract cannot hold are worth
separating from the rest:

| Mark | What it needs | What happens without it |
| --- | --- | --- |
| `map` | `registerMap` plus `ir.map` naming the registered geometry | the option carries no series |
| `custom` | a `renderItem` function, which cannot travel in a strict IR | the option carries no series |

```ts
const ir = { mark: 'map', map: 'world', encoding: { x: { field: 'country', type: 'nominal' }, y: { field: 'revenue', type: 'quantitative' } }, data, version: '3.0' };
echarts.registerMap('world', geojson);   // your geometry, your licence
chart.setOption(compileToECharts(ir));
```

## The same input draws the same picture

Rendering is deterministic: the same IR produces the same SVG on every call and
every machine, which is what makes the output cacheable and diffable. One mark had
to change to earn that sentence — `graph` used a force simulation, which starts
from random positions, so the same graph drew a different picture each time. It
now uses a circular layout.

Every series type also has a committed structural baseline
(`packages/chart/test/__baseline__/svg.json`): the element skeleton and the number
of drawn shapes per mark. A change that stops a series drawing, or swaps one shape
for another, fails the suite; a label moving half a pixel does not, because a
baseline that cries wolf gets regenerated without being read. Regenerate it with:

```bash
UPDATE_VISUAL=1 pnpm --filter @agentix-e/nl2charts-chart test
```

and review the diff before committing it — the file's own note says the same.

## What this does not do yet

- There is no automatic axis formatting, annotation or annotation layer. The IR
  is deliberately small; formatting belongs to the host theme.
- The design target is 37 chart configurations; 22 of them exist today, and the
  remaining 15 need ECharts extensions (GL, liquid-fill, word cloud) that cannot
  be rendered head-lessly, so they are not claimed.

Next: [your first query](04-first-query.md).
