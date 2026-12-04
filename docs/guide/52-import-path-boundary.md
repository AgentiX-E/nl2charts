# Guide 52 — Why the chart sandbox allowlists import paths, not just root modules

## The gap this guide closes

The Text2Viz generation arm executes a model-written Python chart program in a restricted worker
(`eval/text2vis/render_worker.py`). Guides 45–51 built up the layers around `exec`: restricted
builtins, a scrubbed `io` facade, reserved in-memory names, and a reference-site check that admits
a file reader only when its first argument is an in-memory `StringIO`/`BytesIO`. The signature audit
(guide 50) keeps the reader/writer member list complete — but only for eight fixed top-level
modules.

Round 266's audit found the layer those guides did not cover: **imports**. The guarded
`__import__` checked only the root name, so any dotted child of an allowlisted root was admitted:

```python
import matplotlib.cbook                 # admitted — matplotlib is allowlisted
```

`matplotlib.cbook` exposes `to_filehandle`, `open_file_cm` and `get_sample_data`, none of which is
in the reader list (they are children of a module the audit never scanned). A real-worker probe
with a random token proved all three read the runner's file and echoed its bytes into the verdict
error:

```python
import matplotlib.cbook as cb
v = cb.get_sample_data("/runner/secret.txt")
raise RuntimeError("LEAK:" + repr(v.read()))   # the secret landed in the report
```

The same over-grant reached `pandas.io.common`, `numpy.lib.npyio`, `numpy.distutils`, `numpy.f2py`,
`matplotlib.dviread` and every other child of an allowlisted package. Fixing the three names a probe
happened to find would be the same mistake round 264 made with keywords: the next child reopens the
hole.

## The fix — a capability allowlist on the import path

The worker now enforces `_SAFE_MODULE_PATHS`, an **exact dotted-path allowlist**. A program may
import only:

- the allowlisted roots — `matplotlib`, `numpy`, `pandas`, `scipy`, `io`, `csv`, `itertools`,
  `math`, `statistics`, `collections`, `datetime`;
- the sub-modules the Text2Vis corpus actually imports — `matplotlib.pyplot`, `matplotlib.cm`,
  `matplotlib.dates`, `matplotlib.lines`, `matplotlib.patches`, `matplotlib.ticker`,
  `scipy.optimize`, `scipy.stats`;
- the sub-modules whose file-facing members the signature audit covers and whose in-memory form a
  chart legitimately uses — `matplotlib.image`, `matplotlib.font_manager`, `numpy.lib`,
  `numpy.lib.format`, `scipy.io`.

Nothing else in these packages has a legitimate use in a chart, so a newly added or previously
unseen child is refused by default. This is a positive capability allowlist, not a denylist of
today's dangerous names.

The check covers both import spellings, because Python passes them to `__import__` differently:

```python
import matplotlib.pyplot as plt     # __import__("matplotlib.pyplot", fromlist=())
from matplotlib import pyplot       # __import__("matplotlib", fromlist=("pyplot",))
```

For a dotted name, the full path must be allowlisted. For a from-import, a member that is a real
sub-module (`from matplotlib import cbook`) must be allowlisted; a plain class or function member
(`from io import StringIO`, `from scipy import stats`, `from pandas import DataFrame`) is left to
the normal import machinery and the io facade. The tool tells these apart with
`importlib.util.find_spec` on the already-imported parent — a lookup that performs no new import.

As defence in depth, the newly discovered file-facing member names were also added to the reader
list, so the capability invariant stays true even if a future allowlist adjustment lets a child
back in.

## The audit stays in lockstep

`check-worker-member-coverage.py` no longer scans a hand-maintained list of eight modules. It
parses the worker's own `_SAFE_MODULE_PATHS` and scans exactly that set (23 modules on this
runner), so adding a sub-module to the worker without auditing its file-facing members fails the
gate. Its self-test asserts that the leaked children (`matplotlib.cbook`, `pandas.io.common`,
`numpy.lib.npyio`) are not importable and that the corpus sub-modules are still present.

One precision detail: matplotlib's geometry API uses a parameter literally named `path`
(`PathPatch(path)`, `TransformedPath(path)`). That is a `Path` object, not a filesystem path. The
audit excludes the exact names `path`/`paths`/`path_effects` from its "file handle" heuristic while
still catching compound file parameters (`destpath`, `path_or_buf`, `filepath_or_buffer`, `fname`),
so legitimate chart members are never forced onto the reader list.

## No collateral

All 20 from-import forms in the corpus and every dotted import the corpus uses were checked against
the new boundary; none is refused. The committed artifact, the 8.10 / 7.37 Text2Viz readings, all
nine leaderboards and the cost ledger are byte-for-byte unchanged. This is a hardening of the
instrument, not a change to any measured result.

## Running the check

```bash
npx vitest run test/text2vis-worker-sandbox.test.ts
python3 eval/text2vis/render_worker.py --self-test          # 4 admit / 15 refuse
python3 tools/check-worker-member-coverage.py              # 23 modules, all covered
python3 tools/check-worker-member-coverage.py --self-test
```

Three red-first tests inject the real worker (no mock) and fail before the fix on the live cbook
leak and the over-granted import; they also pin all corpus/audit sub-module imports as still legal.
Both gates run on every `gate:all` and CI push.
