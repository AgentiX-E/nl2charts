# The 15 lint rules

`lint()` returns issues, and an issue is three facts plus a fourth: the rule, the severity, the
message — which names the row that broke it — and the **hint**, which names the change. The hint is
not documentation that lives near the code: it comes from `RULE_KNOWLEDGE`, a table total over
`LINT_RULES`, so a rule added without a repair sentence does not compile. A host that renders an
issue already carries the repair, whether or not it has read this page.

Severity is decided where each rule fires and is not repeated here, because the same rule can be
raised at different weights by different branches, and a table beside it would be a second answer to
a question the code already answers.

| Rule | What it catches | How to fix it |
|---|---|---|
| `empty-data` | The result set has no rows, so there is nothing to draw. | Run a query that matches at least one row, or show the empty state instead of a chart. |
| `missing-title` | The chart carries no title. | Set a title that names the measure and the grouping; a chart without one cannot be cited. |
| `missing-alt` | The chart carries no alt text, and a reader who cannot see it gets nothing. | Write alt text that states the reading, not the mark: "sales fell in the north", not "bar chart". |
| `pie-slice-overflow` | A pie or funnel has more slices than the readable cap. | Aggregate the small slices into one "other" slice, or switch to a bar chart. |
| `pie-negative-value` | A pie encodes a negative number, which an angle cannot carry. | Use a bar chart with a zero baseline; a pie of signed values has no geometry. |
| `series-overflow` | More series than the readable cap, so the legend stops matching the picture. | Group or filter to the series that carry the answer, or facet into small multiples. |
| `bar-category-overflow` | A bar chart has more categories than a reader can compare by length. | Show the top categories and combine the rest, or present the numbers as a table. |
| `line-x-not-temporal` | A line is drawn over a nominal axis, asserting an order the data does not have. | Sort the axis and declare it ordinal, or draw bars instead of a line. |
| `duplicate-encoding` | The same field is encoded on two channels. | Encode the field once; the second channel repeats the same numbers and doubles the legend. |
| `scatter-axis-not-quantitative` | A scatter has an axis that is not quantitative. | Use a bar for a categorical pair, or a heatmap for two categories and a measure. |
| `measure-without-aggregate` | Two rows land on the same bar (or the same point), so one number covers another. | Aggregate the measure (SUM, AVG) or add the dimension that separates the rows. |
| `print-relies-on-color` | A print-theme chart distinguishes series by colour alone. | Add a series or a shape encoding; print reproduces the luminance, not the hue. |
| `tuple-columns-missing` | The mark reads several numbers per row and was given fewer columns. | Select the numbers the mark reads, in the order it reads them, and point `y` at all of them. |
| `tuple-not-numeric` | A mark that reads numbers per row was given columns that hold text. | Point the encoding at the numeric columns; text in a distribution is a name match, not a meaning. |
| `encoding-unsupported` | The encoding cannot be drawn at all — a channel the mark needs is missing or mistyped. | Read the message: it names the channel and the field, and that pair is what to change. |

An issue carries a severity, and `isRenderable` is false as soon as one `error` appears. Which rules
are errors is decided at the throw site and deliberately not repeated here — `pie-negative-value` and
`scatter-axis-not-quantitative` refuse the chart, while `pie-slice-overflow` and `series-overflow`
only advise — so read `severity` on the issue rather than on this page.
