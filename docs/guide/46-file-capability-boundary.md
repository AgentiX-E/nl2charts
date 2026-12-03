# Guide 46 — An allowlisted module is not a filesystem capability grant

Round 260 hardens the Text2Viz render worker's second isolation layer. Round 259 removed the
interpreter's dangerous builtins and refused dunder / system-module attribute walks. This round
closes a different class of escape: a safe module with a file-reading member.

## The escape: `pd.read_csv(path)`

The generation arm lets a model write a chart program. Before it runs, two layers stand between that
source and the filesystem:

1. `generate.ts:staticAllowlist` checks the source text — imports, literal `open(`/`eval(`,
   dunder attributes, and the file-facing members of `io`.
2. `render_worker.py` calls `exec` with restricted builtins, a guarded `__import__`, a scrubbed `io`,
   and a pre-`exec` AST check.

Round 259's checks all key on names: a dunder (`__builtins__`), a system module (`os`), or `io.open`.
But `pandas`, `numpy` and `scipy` are deliberately on the import allowlist because a chart needs
their in-memory data shapes. Each of them also exposes a member that reads a path off disk:

```python
import pandas as pd
import matplotlib.pyplot as plt
v = pd.read_csv("/tmp/nl2charts-audit-marker.txt")
raise RuntimeError("LEAK:" + repr(v))
```

`read_csv` is not a dunder, not a system-module name, and there is no `open(` token. The round-259
AST check saw nothing. A probe against the real worker returned the marker file's bytes inside the
verdict error string — a live file-read escape, not a hypothesis.

## The fix: bound the data source, not the member name

A chart program already carries its data inside the source (an embedded CSV literal parsed with
`io.StringIO`). It never needs to read the runner's disk. The worker now enforces that as a
capability rule in the AST check:

- A **file-facing reader** — `read_csv`, `read_table`, `read_json`, `read_excel`, `read_parquet`,
  `numpy.fromfile`/`loadtxt`/`genfromtxt`/`load`, `scipy.io.loadmat`, and the rest — is admitted only
  when its first argument is an in-memory `StringIO`/`BytesIO` buffer. A string literal, a variable,
  or any other expression is refused.
- A **file writer** — `to_csv`, `save`, `savetxt`, `savemat`, ... — has no in-memory chart use and is
  refused unconditionally.
- An **aliased from-import** (`from pandas import read_csv as rc`) is resolved before the call check:
  the worker collects the local names bound to file-facing members, so `rc("/etc/passwd")` is refused
  even though the call site spells `rc`, not `read_csv`.

This is a capability allowlist on *where the bytes come from*, not a denylist of exploit spellings.

## Why not just ban the member name

The first implementation refused `read_csv` unconditionally. That broke a legitimate path: LIDA's own
generator parses embedded data with `pd.read_csv(io.StringIO(raw))`
(`.github/competitors/lida-generate.py`). A blanket ban would have skipped those rows — the same
engineering defect round 251 fixed when it widened the import list. Per the discipline of checking a
counter-intuitive result before accepting it, a regression test caught the broken path, and the
boundary moved from the member name to the argument. Both forms are now pinned:

- `pd.read_csv(io.StringIO(raw))` and `read_csv(StringIO(raw))` — admitted (in-memory);
- `pd.read_csv("/etc/passwd")` and `rc("/etc/passwd")` — refused (disk path).

## Verification

- `render_worker.py --self-test` now admits 3 legitimate programs and refuses 11 hostile ones
  (up from 3 / 7), wired into `gate:all`.
- Ten red-first tests in `test/text2vis-worker-sandbox.test.ts` inject directly into the real worker
  with no mocks. They failed before the fix — two of them with the real marker bytes in the error —
  and pass after.
- The committed r254 artifact, the 8.10 / 7.37 generation readings, all nine leaderboards and the
  cost ledger are byte-for-byte unchanged. No paid dispatch; this is a boundary fix, so it moves no
  number and claims no SOTA.

## What this does and does not promise

The worker is a defence-in-depth boundary for a benchmark runner, not a general Python sandbox. It
removes the file/process/introspection capabilities a chart program never needs. It does not attempt
to be a complete OS-level sandbox, and it does not change the product's zero-model chart path — that
path runs the repository's own compiler, not model-written source, and is untouched.
