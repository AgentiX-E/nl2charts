# Guide 57 — Why the sandbox guards what a module attribute resolves to

## The gap this guide closes

Guides 52–56 closed the import boundary against dotted paths, star dumps, attribute-reachable
sub-modules, from-import names and dunders. Each was keyed on a **name or a spelling**. Round 271
asked the next question: what if the name is perfectly ordinary, but the object it resolves to is a
module the chart was never granted?

It is a real hole. An allowlisted root re-exports standard-library modules as plain attributes:

```python
import matplotlib.pyplot as plt
plt.logging.FileHandler("/path/to/runner/file")   # writes a runner file
plt.inspect.getsourcefile(plt.inspect)            # reads runner paths
from matplotlib import tempfile                    # hands a module to exec
import statistics; statistics.random              # a stdlib module off the allowlist
```

`matplotlib`/`pyplot` expose `logging`, `inspect`, `tempfile`, `contextlib`, `functools`;
`statistics` exposes `random`/`numbers`; `csv` exposes `re`. A real-worker probe proved
`plt.logging.FileHandler(path)` created a file on the runner disk and
`from matplotlib import tempfile` returned a live module object.

## Why the earlier layers did not catch it

- **Rounds 266–269** gated import *paths* and same-package child modules. A stdlib re-export is
  neither a dotted path nor a child of the allowlisted package, so none of those checks saw it.
- **Round 270** gated dangerous *names* and dunders. `logging`/`tempfile`/`random` are ordinary
  identifiers, so a name gate cannot refuse them.
- **A name denylist cannot work here**: `np.random` is a legitimate same-package member (ten uses
  in the corpus) and `df.copy()` is a legitimate method, while `statistics.random` and
  `matplotlib.copy` are escapes. The same spelling is safe on one root and dangerous on another.

## The fix: guard the resolved object, not the spelling

The worker now wraps every module handed to `exec` in a `_GuardedModule` proxy:

```python
def __getattribute__(self, name):
    value = getattr(self._guarded_target, name)      # delegate live, so plt.show patches show through
    if inspect.ismodule(value):
        if value.__name__.split(".", 1)[0] not in _ALLOWED_IMPORTS:
            raise AttributeError(...)
        return _guarded_module(value)                # recurse: matplotlib.pyplot can't hop past it
    return value
```

Three properties make this a positive invariant:

1. **Keyed on the resolved object.** Any attribute resolving to a module whose top level is off the
   allowlist is refused, whatever it is named. A future library re-export cannot reopen the hole
   through a new name.
2. **Recursive.** A same-allowlist child (`matplotlib.pyplot`, `numpy.linalg`) is itself proxied, so
   a two-hop walk (`matplotlib.pyplot.logging`) cannot step past the guard on the first hop.
3. **Live delegation.** Reads go to the wrapped module at access time, so the worker's per-render
   `plt.show = saver` patch is visible through the proxy — deleting the re-export attributes on the
   real module would have broken matplotlib's own module-level `inspect`/`logging` names and stopped
   plotting altogether.

The `from ... import ...` path calls the same predicate (`_is_foreign_module_export`) before
resolving the fromlist, so `from matplotlib import tempfile` is refused at the import boundary too.

## Zero collateral

`np.random`, `plt.cm`, `plt.np`, `matplotlib.dates` all resolve to modules whose top level is on the
allowlist, so they stay legal. Four red-first tests in `test/text2vis-worker-sandbox.test.ts`
inject the real worker (no mock) and fail before the fix on the real write/read escapes.
`render_worker.py --self-test` grows from 4 admit / 22 refuse to 4 admit / 25 refuse, and
`check-worker-member-coverage.py --self-test` now asserts the guard is present in source, so a
future removal that no signature audit would catch still fails the gate. The committed artifact,
all nine leaderboards and the cost ledger are byte-for-byte unchanged; correctness at zero model
and zero token cost.
