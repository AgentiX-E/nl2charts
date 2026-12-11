# What a refused statement taught

Eight of the eighteen statements a released reading counted as "the store rejected this" were not the
model failing to answer. They were the model writing the value the way SQL writes it, in a dialect
that escapes quotes differently. This guide is about the difference, what it cost, and how the
pipeline now repairs it before anyone pays to look at it.

## The two spellings

Cypher escapes a quote inside a string literal with a backslash. SQL doubles it. A model that has read
more SQL than Cypher will write the second one, and the store answers with a parse error at the quote:

```
MATCH (l:`Location` {`name`: 'King''s Landing'}) RETURN l.`name`
                              ^ Invalid input ''s Landing''
```

Three things made that worse than a single bad question.

**The literal scanner ended the literal at the first of the two quotes.** `'King'` was the value, and
`s Landing'` was read as code. So the value index — the structure that knows which column holds
`King's Landing` — was asked about `King`, found nothing, and refused to rewrite. A value the store
holds, in the column the statement named, looked like a value the store did not have.

**The executable column counted it as an engine rejection**, which is true and is why it surfaced at
all: the third column of the released board exists to separate "the statement was wrong" from "the
statement could not run".

**And the difference decided a promotion.** The nineteen rejected statements were the reason a +1.66pp
arm was refused; six of them were a quoting convention.

## What the repair does

`repairCypherQuoting` (`packages/ai/src/graph-repair.ts`) rewrites every literal into the escape this
dialect defines, and runs before the arrow repair, the identifier trim and the value link — so those
read a canonical statement rather than a half-parsed one:

```ts
repairCypherQuoting("MATCH (l:`Location` {`name`: 'King''s Landing'}) RETURN l");
// {
//   query: "MATCH (l:`Location` {`name`: 'King\\'s Landing'}) RETURN l",
//   requoted: ["'King''s Landing' to 'King\\'s Landing'"],
// }
```

Two properties are load-bearing:

- **A doubled quote is content only inside a literal that already has some.** That is what keeps
  `['', '']` — a list of two empty strings — from being read as one value spanning a comma. The
  scanner (`literalEnd`) is shared with `maskLiterals` and with the constraint parser, so the mask, the
  literal and the value cannot disagree about where a string ends.
- **The value is text, not source.** `literalValue` decodes `\'` and `''` to the same apostrophe, so a
  column index finally matches a value that carries its own quote. Before this, `L\'Équipe` in a
  statement and `L'Équipe` in the store were two different awards.

It is not an arm switch, and it has no control arm. A switch exists so one reading can be compared
with another; there is no arm under which `'King''s Landing'` is a statement, so leaving it alone was
never a control — it was a guaranteed engine error. The mechanism shows up in `rewrites` as `quoting`
when it fires, which is how its reach stays measurable without being paid for twice.

## The half that is still broken

Four of the eight wrote no escape at all:

```
MATCH (a:`Award` {`name`: 'Big Ten Conference Men's Basketball Coach of the Year'}) RETURN a
```

No scanner can tell where that literal ends: `'Big Ten Conference Men'` is a closed literal and
`s Basketball …` is not Cypher. There is a value in the store it probably meant, but recovering it
means guessing at the model's intent from prose, and a repair that guesses is worse than a refusal —
it would rewrite questions that were only *nearly* broken into answers that are *confidently* wrong.
So this shape is recorded as a gap, in the glossary and in the artifact's error column, rather than
papered over.

## What to take from it

**A column that measures an intermediate artifact must say which one.** The executable column is scored
on the *first pass's* statement; an arm that adds a second turn cannot change it. Round 329's gate had
been comparing that number across arms and calling the difference a regression. Reading the code that
produces a column is cheaper than arguing about the column, and it is the only way to know what a
refusal is a refusal about.

**A rejected statement is a bug report with three possible owners**: the model (it wrote the wrong
query), the dialect (it wrote the wrong language), and the pipeline (it could not read what the model
wrote). Only the first is the model's fault, and the other two are ours — but they are indistinguishable
in a rate, which is why the artifact keeps the store's own sentence for every rejection.

See also: [guide 66 — shipping the combination the benchmark measured](66-shipping-the-measured-combination.md),
[benchmarks § round 329](../benchmarks.md), and the two glossary entries
[Dialect quoting repair](../glossary.md) and [Standard-error guard](../glossary.md).
