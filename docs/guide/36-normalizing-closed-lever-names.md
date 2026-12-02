# Guide 36: A closed lever must stay closed under respelling

This guide records an instrument correction made in round 248. It spends no model call and moves
no leaderboard. It is about the third way a guard can fail, after the two recorded in guides 34
and 35: a guard can be correct, tested, and carry the right data — and still reopen a closed lever
because the lever's name is compared by exact string equality.

## 1. The hole

Guide 34 built the closed-lever registry and fixed a rule bug (an alias declared before an id could
shadow that id). Guide 35 fixed a data gap (the vendor-switch route the team kept re-proposing was
absent from the registry). Round 248 asked the remaining question: when a guard is handed a closed
name, does it stay closed under the spellings an agent or a human actually types?

It did not. `resolveLever` compared names literally:

```js
if (lever.id === name) return lever;
if (Array.isArray(lever.aliases) && lever.aliases.includes(name)) return lever;
```

A dispatch naming `Cross-Vendor`, `CROSS-VENDOR`, ` cross-vendor `, `cross_vendor` or
`cross vendor` matched nothing. `assertNotClosed` returned `{ allowed: true, unregistered: true }`
for each — the guard waved through exactly the route that rounds 245, 246 and 247 had spent three
rounds closing. A memory that capitalization can evade is not a memory. The failure is silent
because "unregistered" is a legitimate verdict for a genuinely new mechanism; the guard cannot
tell "new" from "the same thing, retyped".

## 2. The fix

One canonical spelling, applied at all three points — ids, aliases and lookups:

```js
export function normalizeName(name) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
```

Trim removes padding, lowercase removes case, and folding every non-alphanumeric run to `-` makes
`-`, `_`, space and mixed separators equal. The collision check moved onto the same normalized keys
so the fix cannot manufacture a shadowed verdict: an alias normalized to the same key as an id (or
another alias) is reported as an issue, not silently accepted. This preserves the round-246
invariant on normalized values rather than raw strings.

`resolveLever` now normalizes the incoming name once and compares against normalized ids and
aliases. `assertNotClosed`'s contract is unchanged: a closed lever is refused with its evidence and
reason, an open lever passes, and an unknown lever passes but is flagged. The registry stays a
memory, not a permission system — `gradient-free-annealing-optimizer` still resolves to nothing and
passes, as a genuinely new mechanism must.

## 3. Verification

Nine red-first tests were written before the fix and confirmed failing (8 spelling variants and a
normalized collision), then passing after it (22 -> 31 tests in `test/closed-levers.test.ts`). The
CLI `--self-test` was extended to cover a respelled closed id, a respelled closed alias, and a
normalized alias/id collision. The shipped registry still validates 9/9. A live smoke check
confirms all six cross-vendor spellings and three respelled aliases (`DeepSeek-V4-Pro`,
`MACSQL_BIRD_OS`, ` self-taught-CoT `) now resolve to `allowed: false`, while a genuinely new name
still passes as unregistered. `gate:all` is green: 8,359 tests, four-dimension coverage
99.61/98.4/100/99.61, 158/158 eval files at target, 9/9 leaderboards, zero credentials.

## 4. What this does not do

No leaderboard moves, no SOTA claim is made, and no competitor is re-dispatched. This is the third
of three guard corrections in as many rounds, and together they close the whole class: rule
(guide 34), data (guide 35), spelling (this guide). The standing accuracy-vs-cost figures are
regenerated only to annotate the finding; all numbers are the recorded baselines. The general
lesson is narrower than "add more guards": a guard's coverage must be measured against the set of
values the project actually proposes, at the level of spelling those proposals use.
