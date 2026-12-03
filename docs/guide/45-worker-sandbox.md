# Guide 45 — Why the render worker has a second isolation layer

Round 259 answers a question the first layer could not: what stops a generated chart program from
reading the runner's filesystem once the static allowlist has been fooled?

## The two layers, and why one was not enough

The Text2Viz generation arm lets a model write a complete Python program, which the renderer runs
with `exec`. Two things stand between that source and the interpreter:

1. **`generate.ts:staticAllowlist` (first layer)** checks the source *text* — it refuses imports of
   `os`/`sys`, literal `open(`/`eval(`/`getattr(`, dunder attributes, and the file-facing members of
   `io`. It is cheap and gives a named skip reason, so a hostile row is data, not a crash.
2. **`render_worker.py` (second layer)** is the process that actually calls `exec`. This round makes
   it constrain the environment `exec` sees, because a source-text check is not a security boundary.

A textual guard cannot see a name assembled at runtime. `globals()["__bui" + "ltins__"]` contains no
literal dunder and no `open(` token, yet indexes the real builtins for the file opener. `io.open(...)`
is an attribute of a module the first layer deliberately allows. Round 259 confirmed all of these
pass the round-258-hardened allowlist and execute in the worker. The worker handed them the
interpreter's full `__builtins__`, so a program read a marker file and returned its bytes inside a
verdict error string. That is a live escape from the benchmark runner, not a theoretical one.

## What the second layer does

`render_worker.py` now executes source with a purpose-built environment:

- **Restricted builtins.** `open`, `eval`, `exec`, `compile`, `getattr`, `setattr`, `delattr`, `vars`,
  `globals`, `locals`, `breakpoint` and `input` are removed. Without a namespace primitive there is
  nothing to index with a string-built key; without `getattr` there is no computed attribute lookup;
  without `open`/`input` there is no file or stdin-protocol access.
- **A guarded `__import__`.** Only the same top-level modules the first layer allows may be imported
  (`matplotlib`, `pandas`, `numpy`, `scipy`, `io`, `csv`, `itertools`, `math`, `statistics`,
  `collections`, `datetime`). Relative imports and any other module raise `ImportError`.
- **A scrubbed `io`.** The `io` module handed to generated source exposes only in-memory helpers
  (`StringIO`, `BytesIO` and the base/exception types). `open`, `FileIO`, `open_code` and
  `TextIOWrapper` are withheld, so `import io; io.open(...)` and `from io import open` fail.
- **An attribute-walk check.** Before `exec`, the source AST is inspected: any attribute named with
  a dunder (`__class__`, `__subclasses__`, `__globals__`) or a system capability (`os`, `sys`,
  `subprocess`, `socket`, `shutil`, `builtins`, …) refuses the whole program. This closes the paths
  through modules that re-export system objects — `matplotlib` re-exports `os`/`sys`/`subprocess`
  and `pyplot` re-exports `sys`.

The design is a capability allowlist, not a list of today's exploits: a new spelling of `open` does
not reopen it. It is a defence-in-depth boundary for a benchmark runner, not a general Python
sandbox — the executed code still shares the process — but it removes exactly the file, process and
introspection capabilities the chart task never needs.

## What still works

Legitimate rendering is unchanged. The compiler's output (`range`/`len`/list literals and `plt.*`
calls) and the LIDA-style programs that parse embedded CSV with `io.StringIO` or
`from io import StringIO` all still render. This is proved two ways with no mocks:

- `python3 eval/text2vis/render_worker.py --self-test` — admits 3 real programs, refuses 7
  capability walks. The check is wired into `gate:all`.
- `test/text2vis-worker-sandbox.test.ts` — spawns the **real** worker with hostile code injected
  directly (never through `generate.ts`), so it exercises only the second layer. Ten tests: three
  legitimate programs render, and seven escapes (string-built `globals()`, `from io import *`,
  `io.open`, direct `open`, `import os`, `eval`/`exec`, `getattr`) are refused without leaking the
  marker bytes.

## Relationship to the first layer

`generate.ts` also refuses bare `globals()`/`locals()` calls as a cheap early skip. That entry is
defence in depth, not the boundary: a string-built key still evades any textual check, and the
worker is authoritative. Six red-first tests in `test/text2vis-generate.test.ts` pin the new
first-layer refusals alongside the round-258 cases.

No benchmark was re-dispatched: the committed r254 artifact, the 8.10 / 7.37 readings, all nine
leaderboards and the cost ledger are byte-for-byte unchanged. This round spent ¥0 and moved no
leaderboard — it closed a real hole in the machine that produces the main-line result.
