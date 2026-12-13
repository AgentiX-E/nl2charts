# The knowledge layer

Three closed sets decide what this product can draw, what it will warn about, and how it fails. Each
one is enforced by code — an unknown member is a parse error, not a warning — and each one is
described here, in the words a caller needs to *choose* a member rather than only to spell it.

The pages are generated from the sets themselves. Nothing on them is written by hand, and nothing on
them can drift: `pnpm gate:knowledge` re-renders every page from the code and refuses a diff, so a
mark added to the contract without a paragraph, or a paragraph left behind by a rule that was
removed, is a red build. The counts below are read from the same place.

| Page | Answers | Entries |
|---|---|---|
| [marks.md](marks.md) | when to choose each series type, what it needs, and the mistake it invites | 22 |
| [lint-rules.md](lint-rules.md) | what each lint rule catches and how to repair it | 15 |
| [errors.md](errors.md) | what each error code means, what to do, and whether a retry can help | 15 product codes, 3 presentation codes |

**22 + 15 + 15 + this page = 53 documents**, which is the count
this project's plan states. It is written as arithmetic rather than as a number because it has been
quoted for several rounds with nothing checking it: the generator now reads all three counts from the
closed sets, so the sentence cannot survive a set that changed.

## How to use it

- **Choosing a picture.** Read [marks.md](marks.md) for the question shape a mark answers. The
  contract's own list is `SERIES_TYPES`, and `MARKS` in the chart package says what each one needs;
  this page is the *when*, which is the half no type can express.
- **Repairing a diagnostic.** A lint issue carries a `hint` field, and that string is the one in
  [lint-rules.md](lint-rules.md). A host that shows the issue can show the repair without knowing this
  directory exists.
- **Branching on a failure.** [errors.md](errors.md) is a projection of the host-facing map in the
  `openui` package, which is exhaustive over every code under test. The code is the contract; the
  sentence is what to say.

## What is deliberately not here

No measured number. A sentence like "preferred on 61% of rows" would be a reading with no stated
split, model or corpus, and the readings that do have a coordinate live in
[the benchmark register](../benchmarks.md). No severity per rule: severity is decided where the rule
fires, and a table beside it would be a second opinion about the same issue. No wording that reaches a
model: the strings a measured prompt sends live with the arm that measured them.
