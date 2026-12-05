# Guide 53 — Why the chart sandbox refuses `from X import *`

## The gap this guide closes

Guide 52 made the chart worker's import boundary an exact dotted-path allowlist: a program may
import only the allowlisted roots and a measured set of sub-modules. The check covered a dotted
name (`import matplotlib.pyplot`) and each named member of a from-import (`from matplotlib import
cbook`) — but it explicitly skipped the wildcard spelling:

```python
if member == "*":
    continue
```

A star import does not bypass the guard by itself; it runs through Python's real import machinery,
which binds **every public name in the package's namespace** — including sub-modules the dotted
check deliberately withheld. So the per-child allowlist was only as strong as the spelling the
chart program happened to use.

## The escape a real-worker probe confirmed

Round 267's audit enumerated the sub-module objects each star import binds. Three packages carry
file-facing members on those sub-modules that are in no reader/writer list (the signature audit in
guide 50 scans allowlisted paths only, and these children are not allowlisted):

- `numpy.testing.rundocs(filename)`
- `scipy.sparse.load_npz(file)` / `scipy.sparse.save_npz(file)`

A real worker, fed a random token, proved two live escapes:

```python
from scipy import *
m = sparse.load_npz("/runner/payload.npz")
raise RuntimeError("LEAK:" + repr(bytes(m.toarray().flatten())))  # token in the verdict

from scipy import *
sparse.save_npz("/runner/created.npz", sparse.csr_matrix([[1]]))  # file written on the runner
```

Both succeeded while every direct spelling (`import scipy.sparse`, `from scipy import sparse`) was
already refused by guide 52's allowlist. Adding `load_npz`/`save_npz` to the member lists would
have closed only these two names — round 264 already showed why chasing names by keyword is not a
boundary.

## The fix — refuse every star import at the gate

A chart program never needs to dump a whole namespace into its globals; the Text2Vis corpus uses
**zero** star imports, and the generation arm emits explicit names. So the worker now refuses
`from X import *` for **every** root, at the import:

```python
if "*" in (fromlist or ()):
    raise ImportError("star import from %r is not allowed in the chart sandbox" % name)
```

This is a positive invariant over all roots, not a denylist of the one package that leaked: if a
library later publishes a new public sub-module, a `from X import *` cannot reopen the hole through
a spelling the per-child check never sees. The refusal happens before module resolution, so it does
not depend on whether an optional dependency (such as scipy or pandas) is installed on the runner.

Named from-imports of classes and functions are unaffected:

```python
from collections import Counter     # fine
from io import StringIO             # fine
from matplotlib import cm           # fine
```

The AST reference-site check (guide 48) keeps its star-import handling as defence in depth: a star
import promotes the reader/writer member names to bare-name capabilities, so even a program that
somehow reached `exec` with a star import could not call a bare `loadtxt(path)` on a disk path.

## No collateral, no measurement change

All corpus programs render unchanged — none uses a star import. Three red-first tests in
`test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock): they fail before the fix
on the real read/write escapes and pass after, on runners with and without scipy/pandas. The
`render_worker.py --self-test` grows from 4 admit / 15 refuse to 4 admit / 18 refuse; the signature
audit still derives its 23-module scan set from `_SAFE_MODULE_PATHS`. The committed r254 artifact,
the 8.10 / 7.37 Text2Viz readings, all nine leaderboards and the cost ledger are byte-for-byte
unchanged. No dispatch, ¥0.

## Running the check

```bash
npx vitest run test/text2vis-worker-sandbox.test.ts
python3 eval/text2vis/render_worker.py --self-test     # 4 admit / 18 refuse
python3 tools/check-worker-member-coverage.py          # 23 modules, all covered
```

Both gates run on every `gate:all` and CI push.
