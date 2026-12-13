# The 22 series types

`SERIES_TYPES` is closed on purpose: a mark it does not carry fails at parse time rather than
degrading into a bar. Closing the list answers *may I*, and not *should I* — this page answers the
second question, one section per member, in the contract's order.

Every section has three lines, and they come from three places. **Choose it when** is
`MARK_CHOICE`'s sentence, the one thing no type system can express. **What it needs** is derived
from `MARKS` — the channels the compiler reads, the numbers per row a tuple mark consumes, and
whether it needs a registered map or a `renderItem` function. **The mistake it invites** names the
lint rule that fires when a plausible-looking chart is the wrong one.

## `bar`

**Choose it when** — compare one measure across a set of categories, where the bar length is the comparison.

**What it needs** — `x`, `y`, `series`.

**The mistake it invites** — More than about thirty categories: the bars become a texture and a table reads faster (`bar-category-overflow` fires at thirty-one).

## `line`

**Choose it when** — show a measure over an ordered axis — usually time — where the slope is the message.

**What it needs** — `x`, `y`, `series`.

**The mistake it invites** — A nominal axis: a line between unordered categories asserts a continuity the data does not have, which is what `line-x-not-temporal` names.

## `pie`

**Choose it when** — split one whole into a few shares, where the reader needs the proportion rather than the amount.

**What it needs** — `theta`, `y`, `color`.

**The mistake it invites** — Negative values or many slices: angles cannot carry a sign and stop being comparable past the slice cap (`pie-negative-value`, `pie-slice-overflow`).

## `scatter`

**Choose it when** — relate two measures, one point per row, where the shape of the cloud is the answer.

**What it needs** — `x`, `y`, `size`.

**The mistake it invites** — Categorical axes: a scatter of labels puts points at arbitrary distances, which is what `scatter-axis-not-quantitative` refuses.

## `effectScatter`

**Choose it when** — the same as `scatter`, when a handful of points carry the decision and the rest is context.

**What it needs** — `x`, `y`, `size`.

**The mistake it invites** — ripples as decoration: the effect draws the eye to points chosen by nothing measured.

## `radar`

**Choose it when** — one profile across several named metrics, on axes that share a scale.

**What it needs** — `x`, `y`, `series`.

**The mistake it invites** — Comparing entities by polygon area: the area is not a quantity, and two profiles crossing twice read as agreement. Parallel coordinates compare rows without inventing one.

## `tree`

**Choose it when** — a hierarchy whose depth is the point — a path from root to leaf.

**What it needs** — `x`, `y`.

**The mistake it invites** — hundreds of leaves: a branching diagram of them is a hairball; a `treemap` carries size.

## `treemap`

**Choose it when** — a hierarchy where each node has a size, and the area is that size.

**What it needs** — `x`, `y`.

**The mistake it invites** — zero or negative values: an area cannot encode either, and the rectangle disappears or lies.

## `sunburst`

**Choose it when** — two or three levels of a hierarchy, as rings a reader can drill into.

**What it needs** — `x`, `y`.

**The mistake it invites** — more than three rings: the labels collide and the outer rings carry no readable area.

## `boxplot`

**Choose it when** — show a distribution as its five numbers per group, one box per group.

**What it needs** — `x`, `y`; five numbers per row.

**The mistake it invites** — A table with one measure per row: the mark reads five numbers per row and a raw result set has one, which is `tuple-columns-missing`.

## `candlestick`

**Choose it when** — open, high, low and close per period — four numbers per row, in that order.

**What it needs** — `x`, `y`; four numbers per row.

**The mistake it invites** — a single measure: the mark reads four numbers per row and will not invent the other three.

## `heatmap`

**Choose it when** — a measure over two categories, where colour is the third dimension.

**What it needs** — `x`, `y`, `color`.

**The mistake it invites** — A scale dominated by one outlier (the colour saturates) or a print theme: the palette is the only encoding and print loses it.

## `map`

**Choose it when** — a measure per region, on a map the host has registered.

**What it needs** — `x`, `y`; a map the host registered with `registerMap`.

**The mistake it invites** — Assuming a map exists: the mark needs `registerMap` and a result set carries no geometry, so the series draws nothing until the host registers one.

## `parallel`

**Choose it when** — several measures as parallel axes, so rows read as profiles and crossings read as trade-offs.

**What it needs** — `x`, `y`.

**The mistake it invites** — Axes in different units with no normalisation: the crossings imply a comparison between quantities that were never made commensurable.

## `lines`

**Choose it when** — routes between ordered pairs of points — an origin and a destination per row.

**What it needs** — `x`, `y`, `series`.

**The mistake it invites** — Confusing it with `line`: `lines` draws flows on a coordinate system, `line` draws a series over an axis, and a time series sent to `lines` draws nothing legible.

## `graph`

**Choose it when** — nodes and weighted links, where the structure is the answer.

**What it needs** — `x`, `series`.

**The mistake it invites** — hundreds of nodes: the force layout is noise; aggregate to communities first.

## `sankey`

**Choose it when** — flow volumes from sources to targets, where what leaves one node enters another.

**What it needs** — `x`, `series`.

**The mistake it invites** — Cycles or unbalanced flows: the mark assumes a directed acyclic graph and conservation, and draws a picture that violates both without saying so.

## `funnel`

**Choose it when** — stages of a process that narrow, where each count is a subset of the one before.

**What it needs** — `theta`, `y`, `color`.

**The mistake it invites** — stages that can grow: a funnel asserts monotonic loss, and a stage that gains reads as an error.

## `gauge`

**Choose it when** — one value against a fixed range, where the range is the context.

**What it needs** — `y`, `theta`.

**The mistake it invites** — a series or a comparison: a gauge holds one number and silently keeps the last row it read.

## `pictorialBar`

**Choose it when** — a bar for a lay audience, where a symbol carries the meaning faster than a rectangle.

**What it needs** — `x`, `y`.

**The mistake it invites** — Symbols that scale by height while the eye reads area: the difference is exaggerated by the square of the ratio.

## `themeRiver`

**Choose it when** — how several categories contribute over time, as a river of widths.

**What it needs** — `x`, `y`, `series`; three numbers per row.

**The mistake it invites** — a two-column table: the mark reads three numbers per row (time, value, category).

## `custom`

**Choose it when** — anything the other twenty-one marks cannot draw, given a `renderItem` function.

**What it needs** — `x`, `y`; a `renderItem` function.

**The mistake it invites** — Expecting it to serialise: a function cannot cross a JSON boundary, so the compiler emits an empty series rather than a picture.
