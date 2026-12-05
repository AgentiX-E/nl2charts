# Guide 55 — Why the chart sandbox audits attributes of an imported root

## The gap this guide closes

Guides 52–54 built three layers around what a chart program may import and call: an exact
dotted-path import allowlist (`_SAFE_MODULE_PATHS`), a refusal of every star import, and a
signature-audited list of file-facing members checked at the reference site. Each layer was
closed against the spelling it was written for. Round 269 asked the next question: is the import
boundary the whole capability boundary?

It is not. `_SAFE_MODULE_PATHS` gates **import statements**. But importing an allowlisted root
also binds that package's sub-modules as **attributes** of the root object:

```python
import scipy                       # root is allowlisted — the worker sees only this
sp = scipy.sparse                  # sub-module reached by attribute, no import statement
sp.load_npz("/path/to/runner/file")  # file-facing member in no reader/writer list
```

The worker's guard never sees a `scipy.sparse` import. It sees `import scipy`, which is allowed.
The same shape reaches `numpy.testing.rundocs(path)` and
`matplotlib.dviread.Tfm`/`Dvi`/`PsfontsMap`/`Vf`/`find_tex_file(path)`.

## Why the member list did not catch it

The reference-site check (guide 48) refuses a file-facing member unless it is called on an
in-memory `StringIO`/`BytesIO`. It matches member **names**. That works only if the member names
are on the audited list. The signature audit (guide 50) enumerated file-facing members only on
the 23 allowlisted import paths — and `scipy.sparse`, `numpy.testing` and `matplotlib.dviread` are
not among them. So their members were in no list and the check let them through.

A real-worker probe confirmed this is a live escape, not a theoretical one:
`scipy.sparse.load_npz(marker)` read a runner file's bytes into the verdict error (the pickle
error comes from `numpy.load` after it has already opened and read the file), and
`matplotlib.dviread.Tfm(marker)` parsed a runner file.

## The fix: extend the audited surface, not chase the names

Two changes make this a capability boundary rather than a one-off patch:

1. The eight file-facing members of the attribute-reachable children are added to the worker's
   reader/writer sets — `Dvi`, `PsfontsMap`, `Tfm`, `Vf`, `find_tex_file` (`matplotlib.dviread`),
   `rundocs` (`numpy.testing`), `load_npz` / `save_npz` (`scipy.sparse`). The same first-argument
   rule applies, so a legitimate in-memory use is unaffected and a path is refused.
2. `tools/check-worker-member-coverage.py` now derives its scan set from the **union** of the
   import-path allowlist and the sub-modules reachable as attributes of the allowlisted roots —
   not just the 23 import paths. Any file-facing callable on any of those children that is absent
   from the worker's lists fails the gate and prints its name. A future library version that adds
   a file-facing member to a child therefore cannot silently reopen the surface.

This is the same discipline as guide 50: completeness is measurable on every gate run, and the
audit set and the worker's lists stay in lockstep.

## What stays legal

The fix enumerates file-facing members; it does not forbid attribute access in general.
`np.linalg.norm([3, 4])`, `np.random.default_rng(0)`, `matplotlib.cm` and ordinary chart
attributes keep working. Only members that actually take a file/path handle are gated, and those
have no legitimate use in a chart. The corpus was checked for collisions: zero of the eight
member names appear as attributes in any reference program.

## Verification

- Four red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock)
  and fail before the fix on the real member access. The matplotlib/numpy cases are deterministic
  on every runner (including CI quality, which has no scipy/pandas); the scipy case asserts a
  sandbox refusal only when scipy is present.
- `render_worker.py --self-test` grows from 4 admit / 18 refuse to 4 admit / 19 refuse with a
  CI-safe `matplotlib.dviread.Tfm` case.
- The audit tool's self-test asserts the eight members stay covered and that the
  attribute-reachable children are a subset of the scan set.

The 8.10 / 7.37 readings, committed r254 artifact, all nine leaderboards and the cost ledger are
byte-for-byte unchanged; no dispatch, ¥0.
