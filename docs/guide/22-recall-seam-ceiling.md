# Measuring the recall-to-prompt seam before you pay for execution

Guide 21 welded a seam: the zero-LLM vector recall can now be injected into the same
**Likely columns** hint the shipped prompt renders. That raises the obvious next question — is
the seam worth spending a model call on? This guide documents the free instrument that answers
it, and a real bug it surfaced on the way.

The instrument is a **zero-LLM ceiling**, not an accuracy claim. It runs in seconds, makes no
network call, and needs no API key. It answers one narrow question: *of the columns a gold SQL
statement reads, how many does each arm's hint surface?*

## Why prompt coverage was the wrong ruler

An earlier instrument (`bench:bird:recall`) measured whether a gold identifier appears anywhere
in the prompt. On BIRD that reads 100%: the schema card already renders every column, so both
arms trivially "cover" every gold column. A ruler that reads 100% for both arms cannot tell you
which arm is better, and cannot justify a dispatch.

What the seam actually changed is the **hint** — the short `Likely columns: ...` line the linker
puts in front of the card. That is a ranking signal the model sees first. The right ruler is hint
coverage: how many gold columns the hint names. This instrument measures exactly that.

## The two arms share one renderer

Both arms go through the same `buildAskMessages`, differing only in `extraLinked`:

- the **lexical** arm uses the linker's name/alias/sample recallers;
- the **union** arm adds the zero-LLM vector recall from guide 20 via `extraLinked`.

Because the union hint is a superset of the lexical hint, it can never *lose* a gold column the
lexical arm surfaced. A run that reports a loss would mean the arms were swapped — the paired
test records that direction explicitly so such a regression cannot be reported as all-gains.

## Running it

```console
$ pnpm bench:bird:recall-seam                 # Mini-Dev, default
$ BIRD_SPLIT=dev pnpm bench:bird:recall-seam   # full BIRD dev
```

The artifact is written to `recall-seam-<split>.json` beside (never over) the ceiling artifact.
A representative full-dev reading:

```console
seam dev: 1530 questions measured, 7672 gold columns
  lexical hint recall: 2466/7672 (32.1%)
  union  hint recall: 2832/7672 (36.9%)
  paired: 281 gained, 0 lost, McNemar p=0.0000
  prompt cost: 47490 chars total
  HARNESS PROOF (zero LLM); hint recall is not an accuracy claim
```

The +4.8 points and 281/0 discordant pairs are a strong, cheap signal that the seam moves the
hint substantially. They are **still not accuracy**: a surfaced column is an input the model
*could* use, not a correct SQL statement. The dispatch that prices this in execution accuracy is
a separate, Org-secret step; this instrument exists so that step is taken only when the free
ceiling says there is something worth buying.

## The bug it found

Running the vector recaller over the real corpus crashed it:

```
TypeError: function is not iterable (cannot read property Symbol(Symbol.iterator))
```

The question-word injector did `QUESTION_WORDS[token] ?? []`. `QUESTION_WORDS` is an object
literal, so for a token that happens to be an `Object.prototype` key — `constructor`, `toString`,
`valueOf` — the lookup returns an inherited **function**, not `undefined`. The `?? []` fallback
never fires, and `for...of` a function throws. Mini-Dev alone contains 37 questions with the
token `constructor`, so the retriever was unusable on real data even though the 25-case audit
fixture and every unit test passed. The fix guards with `Object.hasOwn(QUESTION_WORDS, token)`;
a red-first test now pins both the crash and the inherited-key case.

This is the point of a ceiling run before a priced one: it exercises the whole prompt pipeline on
the real corpus at zero cost, which is where a fixture-shaped gap like this becomes visible.

## What this does not do

No LLM is called, no model API key is read, no dispatch is made, and no published number moves.
The instrument is a gate on *whether to spend* — it is not a result in its own right.
