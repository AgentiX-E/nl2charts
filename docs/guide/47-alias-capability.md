# Guide 47 — A renamed capability is still a capability

Round 260 closed a live file-read escape in the Text2Viz render worker: a file-facing member of an
allowlisted module (`pd.read_csv(path)`) could read the runner's disk, so the worker began admitting
such a reader only when its first argument was an in-memory `StringIO`/`BytesIO`. Round 261 closes a
way around that rule: binding the reader to a local name hides it from a check that reads the call
site by member name.

## The escape: bound by assignment

The round-260 check resolves `from ... import reader as alias` bindings, but the call check itself
still asked "what is this called here?" — and a plain assignment changes the answer:

```python
import pandas as pd
import matplotlib.pyplot as plt
f = pd.read_csv                       # the member is bound to a local name
v = f("/tmp/nl2charts-audit-marker.txt")
raise RuntimeError("LEAK:" + repr(v))
```

At the call site `f(...)` there is no `read_csv` attribute and no import alias — just a plain name.
A probe against the real worker returned the marker file's bytes inside the verdict error. Chained
assignment (`g = f; g(path)`) leaked the same way. This is the same class of defect as round 260's
`from ... import ... as ...`: the capability was renamed, and the check followed the name instead of
the capability.

## The fix: propagate the capability through every binding

A name that holds a file-facing member *is* that member, no matter how many times it is renamed. The
worker now collects the local names a capability reaches before running the call check:

1. **Import aliases first** — `from pandas import read_csv as rc` binds `rc` as a reader, so a later
   `f = rc` starts from a name already known to be a reader.
2. **Assignment chains to a fixed point** — for `f = pd.read_csv`, `g = f`, `g(path)`, the worker
   walks `Assign` statements until no new name is added: `f` inherits from the `read_csv` attribute,
   then `g` inherits from `f`. Both are refused on a disk path.
3. **Argument rule unchanged** — a reader is still admitted when its first argument is an in-memory
   buffer, so `f = pd.read_csv; f(io.StringIO(raw))` — the LIDA-style parse — keeps working. Nothing
   was banned by name; a blanket ban would have broken that legitimate path (as round 251 did).

The result is a capability allowlist on *data sources* that survives renaming. Writers have no
in-memory chart use and stay refused unconditionally.

## Why this is a boundary, not a patch

The worker runs untrusted, model-written source. A source-text guard cannot see a capability that
was renamed at assign time, so the authoritative check belongs in the worker's own AST pass, where
the names are resolved. Both layers matter: `generate.ts` keeps refusing dangerous source cheaply,
and the worker remains the last boundary that cannot be renamed around.

## Verification

One red-first test injects the real worker process with no mock. It failed before the fix with real
byte leakage across three vectors — assignment from an attribute, chained assignment, and a
from-import then assignment — and passes after, while an ordinary non-reader alias still renders.
The vectors use `numpy.loadtxt` (a reader on the list) rather than `pandas.read_csv`: the quality
runner installs numpy with matplotlib but not pandas, so a pandas probe would "pass" in CI on a
ModuleNotFoundError rather than proving the boundary fired. Against the pre-fix worker the numpy
probe really returned the marker bytes (`LEAK:array('...')`); after the fix all three are refused
with a named sandbox reason. `render_worker.py --self-test` grows from 3 admitted / 11 refused to
3 admitted / 13 refused and is wired into `gate:all`. The committed r254 artifact, the 8.10 / 7.37
readings, all nine leaderboards and the cost ledger are byte-for-byte unchanged: no dispatch, zero
cost, no leaderboard moved.
