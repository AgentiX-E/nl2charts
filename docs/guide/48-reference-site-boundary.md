# The reference is the boundary: why call-site alias tracking is not enough

This guide continues the render worker's second isolation layer. [Guide 45](45-worker-sandbox.md)
restricted `exec`'s builtins and imports; [guide 46](46-file-capability-boundary.md) put a data-source
boundary on file-reading members; [guide 47](47-alias-capability.md) propagated that capability
through import and assignment aliases. This page explains the round-262 fix: **the alias set was
checked in the wrong place**, and the boundary now sits at the reference itself.

## The defect: a capability can land under any name

Rounds 260 and 261 recognised a file reader at the *call* site: they collected the names a reader
could be bound to (`from pandas import read_csv as rc`, `f = pd.read_csv`, `g = f`) and refused a
call when the resolved name was a reader on a disk path. That works for the two spellings it knows,
but it cannot be complete, because a Python function object can be reached through many bindings
and then invoked by a bare name that never appears in the alias set.

A real-worker probe (no mock) confirmed the leak. This program returned the runner's marker bytes
inside a verdict error:

```python
import numpy as np
(f := np.loadtxt)          # walrus binds the reader to `f`
v = f("/path/to/marker", dtype=str)
raise RuntimeError("LEAK:" + repr(v))
```

At the call `f(...)`, `f` is an ordinary name — there is no `loadtxt` token, no attribute, and no
tracked alias — so the call-site check passed and `exec` really read the file. The same shape worked
through nine bindings:

| Binding form | Probe |
|---|---|
| named expression | `(f := np.loadtxt); f(path)` |
| annotated assignment | `f: object = np.loadtxt; f(path)` |
| `for` target | `for f in [np.loadtxt]: f(path)` |
| comprehension target | `[f(path) for f in [np.loadtxt]]` |
| dict value + subscript | `d = {"r": np.loadtxt}; d["r"](path)` |
| function parameter | `def peek(f): f(path); peek(np.loadtxt)` |
| lambda default | `lambda f=np.loadtxt: f(path)` |
| `return` value | `def get(): return np.loadtxt; get()(path)` |
| star import | `from numpy import *; loadtxt(path)` |

The last form surfaced while fixing the first nine: a star import puts the member name itself into
the local namespace, so the bare name `loadtxt` was not in the from-import alias set either.

## The fix: one legal appearance of a reader

The boundary is no longer "which names hold a reader" but "where a reader is allowed to appear".
A file-facing member is legal in exactly one position:

> as the `func` of a call whose first argument is an in-memory `StringIO`/`BytesIO`.

`render_worker.py` walks the parsed AST before `exec` and records the exact node id of every
qualifying `func`. Then, for every `ast.Attribute` or `ast.Name` reference:

- a **writer** (`to_csv`, `save`, `savemat`, …) is refused wherever it appears — a chart has no
  in-memory use for one;
- a **reader** (`read_csv`, `loadtxt`, `load`, …) is admitted only if the reference's node id is
  one of the recorded legal funcs; otherwise the program is refused.

Because the check is on the node that *mentions* the reader, it does not matter which binding form
would have carried it: the object is refused at the moment it would be taken, not later when the
alias happens to be called. This is a capability invariant, not a list of forbidden spellings, so a
new binding form cannot reopen the hole.

## Keeping legitimate charts working

The data-source rule from guide 46 is preserved. LIDA's embedded-CSV parse still renders:

```python
import pandas as pd, io
df = pd.read_csv(io.StringIO(raw))   # first argument is an in-memory buffer: admitted
```

A direct or aliased in-memory reader is admitted (`np.loadtxt(io.StringIO(...))`,
`from numpy import loadtxt as lt; lt(io.StringIO(...))`), and `np.array`-style ordinary aliases are
untouched. Precision mattered: an early version refused *any* bare name spelled like a reader, which
wrongly rejected an ordinary `loadtxt = 5` variable. The final version promotes reader member names
to bare capabilities **only when a star import is present**, so a star-free chart is unaffected.

## Verification

- Ten red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker with no
  mocks. Before the fix the probe bytes appeared in the verdict error; after the fix every form is
  refused with a sandbox message and no marker bytes. A legal in-memory reader still renders.
- `render_worker.py --self-test` stays at 3 admitted / 13 refused and is wired into `gate:all`.
- `gate:all` is green: 293 test files / 8,618 tests, every package ≥95% on all four coverage
  dimensions, 164/164 eval files at target, zero credentials.
- The committed r254 artifact, the 8.10 / 7.37 generation readings, all nine leaderboards and the
  cost ledger are byte-for-byte unchanged. No benchmark dispatch and no competitor re-measurement:
  ¥0. This round fixed an instrument boundary, not a leaderboard number.
