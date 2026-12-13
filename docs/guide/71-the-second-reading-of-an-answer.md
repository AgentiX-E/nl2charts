# The second reading of an answer

Two people can agree about a table and disagree about its width. `SELECT ?name` and
`SELECT ?name (COUNT(?age) AS ?n) ... ORDER BY ?n` return the same names; the second one also
returns the number it used to sort by. To a leaderboard that compares arity first, that pair is
wrong before a single cell is looked at — and that is the correct rule for a leaderboard, because
it is the rule the published number was computed under.

This guide is about the other reading: what the same two tables say when the column that exists to
order, group or filter is left out. It ships in `@agentix-e/nl2charts-devkit` as
`compareIgnoringAuxiliary`, exported beside `sameResult`, and it is **not** a score. The reference
numbers over the shipped Text2Sparql answers are 624 equal under the board and 639 under this
reading, with 0 pairs moved from right to wrong; both are computed from one file, by one function,
and neither replaces the other.

## 1. When you want it

You want it when a pair disagrees about width and you need to know whether it disagrees about
anything else. Three cases, in the order they show up in practice:

- **Your gold projects a sorting key.** `ORDER BY ?n` in SPARQL requires `?n` to be bound, and a
  query that sorts by a count usually shows it. The answer that does not show it is not answering a
  different question.
- **The system under test shows what it filtered on.** `HAVING (COUNT(*) > 2)` needs the count; a
  generator that also projects it has added a column, not changed the answer.
- **You are auditing somebody else's number.** Their board counts arity. If their misses are all
  width, their number is a lower bound on what the system knows, and you can say so with a number
  instead of an opinion.

## 2. The rule

A column is shed from a pair when **both** hold:

1. **Exactly one side projects it.** A column both sides project is part of the answer the two
   agreed to give, whatever it is used for afterwards; dropping it would be dropping agreement.
2. **The side that projects it binds it in a modifier** — `ORDER BY`, `GROUP BY`, `HAVING`. That is
   the observable form of "the column is there for the query, not for the reader": the value had to
   exist to sort, group or filter, and the projection then showed it.

Then the two tables are compared on what is left. A pair is *recovered* when it was unequal before
and is equal now, and *lost* when it was equal before and is not now. Both are counted, because the
difference between them is the claim.

```ts
import { compareIgnoringAuxiliary } from '@agentix-e/nl2charts-devkit';

const verdict = compareIgnoringAuxiliary(
  { columns: ['name'], rows: [{ name: 'Alice' }] },            // gold
  'SELECT ?name WHERE { ?s :name ?name }',
  { columns: ['name', 'n'], rows: [{ name: 'Alice', n: '1' }] }, // candidate
  'SELECT ?name (COUNT(?age) AS ?n) WHERE { ?s :name ?name ; :age ?age } GROUP BY ?name ORDER BY ?n',
);
// { strict: false, loose: true, shed: [{ column: 'n', side: 'model', clauses: ['order'] }] }
```

`strict` is the board's verdict — arity first, then values, positionally. `loose` is the verdict
after the explained columns are removed. `shed` is the evidence for the difference, so a reader can
audit the rule against the row instead of trusting the count.

## 3. Why equal width returns early

Equal width means there are no extra columns to explain. The comparison is positional, so two
answers can be equal while naming their columns differently (`?a ?b` against `?b ?a` with the values
exchanged). Shedding a column *by name* in that situation removes it from one side only and turns a
right answer into a wrong one.

So the pair is returned untouched when the widths match, before the rule is consulted at all. That
single guard is what makes `lost = 0` a property of the code rather than a fact about a corpus: a
pair the board counts as right has equal width, therefore nothing is shed, therefore it stays right.
The symmetric half — only the wider side sheds — is the same argument from the other direction: a
column is removed to explain a width difference, so the side that is not wider has nothing to
explain.

## 4. The equality is yours, and it has to be

`1` and `1.0` are the same value to a SPARQL engine and different cells to `JSON.stringify`. A rule
about *which columns to leave out* cannot also be a rule about *which cells are equal*: the second
one is a property of the engine's value model, and every scorer already has one.

So the equality is a parameter:

```ts
import { sameResult } from '@agentix-e/nl2charts-devkit';

compareIgnoringAuxiliary(gold, goldQuery, model, modelQuery, myComparer);
```

Pass the comparison you score with, and `strict` becomes the number you publish rather than a
lookalike. The default is the kit's `sameResult` (shape-preserving, positional, `1 !== '1'`), which
is right for SQL results and is deliberately not right for a SPARQL engine that canonicalises
numeric lexical forms. The eval harness passes its own `sameResult`, which is why the 639 above is
the same number its board produces: one function, two readings.

## 5. What the numbers say, and what they do not

Over the 944 answerable questions of the shipped Text2Sparql arm:

| Reading | Equal | Of the 52 the board names "columns differ" |
| --- | ---: | ---: |
| board (`sameResult`, arity first) | 624 | 0 |
| this rule | 639 | 15 |
| moved from right to wrong | 0 | — |

Three things are worth reading off that table, and one thing is not:

- The 15 recovered questions are **all inside the 52** the board itself already named as
  projection-only. The rule did not reach into a different bucket; it re-read the one bucket the
  board had already isolated.
- The 27 questions whose columns differ by name and not by count stayed wrong. A rule that also
  recovered those would be a rule that had started guessing.
- The boundary is counted rather than described: of the extra columns this rule does *not* shed, 67
  are bound inside the group pattern (a join or a filter) and 22 are bound nowhere. A rule that shed
  `pattern` would be shedding joins.
- **It is not an improvement.** It is the price of a convention, computed for free from answers that
  already exist. It does not go on a leaderboard, it is not a product change, and it must not be
  added to the 66.63 the board reports.

## 6. The other thing it will not do

`HAVING` with no aggregate — `HAVING (COUNT(*) = 0)` — is the edge the rule cannot reach: the count
it filters on lives inside the braces, at the join, so it is not a modifier and the column is not
auxiliary. That is a boundary of the rule, not a gap in the test, and it is why the census above is
printed beside the number rather than folded into it.

If your misses are width-only but the extra column is bound in the pattern, this reading will tell
you so — `shed` comes back empty and `loose` stays `false` — and the fix is in the query, not in the
comparison.
