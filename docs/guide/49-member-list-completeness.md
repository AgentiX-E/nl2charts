# The boundary is only as complete as its member list

This guide continues the render worker's isolation layers. [Guide 45](45-worker-sandbox.md)
restricted `exec`; [guide 46](46-file-capability-boundary.md) put a data-source boundary on file
readers; [guide 47](47-alias-capability.md) propagated it through assignments; [guide
48](48-reference-site-boundary.md) moved the check to the reference site. This page records round
263's finding: **a capability invariant built on a member list is only as strong as that list**.

## The defect: unlisted file-facing members

Rounds 260–262 decided whether a call was a file read by matching a member name against
`_FILE_READERS` / `_FILE_WRITERS`. Any file-facing member left off those lists is invisible to the
boundary, whatever binding or reference form is used. Z.85's P0 enumerated the callable,
file-reading members exposed by the allowlisted modules (`matplotlib`, `numpy`, `scipy`, `pandas`,
`io`) and compared them to the lists. A real-worker probe — no mock — confirmed two live escapes:

```python
import scipy.io as sio
v = sio.hb_read("/path/to/runner/file")   # echoed the file's bytes in the verdict error
```

```python
import matplotlib.pyplot as plt
v = plt.imread("/path/to/runner/file")    # echoed the full path in the verdict error
```

Neither `hb_read` nor `imread` was in `_FILE_READERS`, so the reference-site check had nothing to
match and `exec` performed the read. The audit found more unlisted readers (`rc_file`,
`rc_params_from_file`, `scipy.io.mmread`/`readsav`/`FortranFile`/`netcdf_file`,
`pandas.read_spss`/`read_orc`/`read_iceberg`/`read_clipboard`/`ExcelFile`) and symmetric writers
(`imsave`/`imwrite`, `mmwrite`/`hb_write`).

## The fix: complete the audited member set

`eval/text2vis/render_worker.py` adds the audited file-facing members to the two lists. **No new
mechanism**: the same first-argument rule from guide 46 applies — a reader is admitted only when
its first argument is an in-memory `StringIO`/`BytesIO`, and a writer is refused unconditionally.
So the legitimate forms keep working:

```python
import io, matplotlib.pyplot as plt
v = plt.imread(io.BytesIO(png_bytes))       # in-memory image: admitted
df = pd.read_csv(io.StringIO(raw_csv))      # LIDA's embedded parse: admitted
```

while a filesystem path to any listed reader is refused before `exec`. This is still a capability
invariant on the data source, not a denylist of exploits: the member lists enumerate *which
members are file-facing*, and the rule decides *from what source they may read*.

One honest boundary: the invariant admits a reader only when the memory buffer is constructed
inline (`imread(io.BytesIO(...))`), which is the form the corpus and LIDA emit. A buffer first
assigned to a variable and passed later (`buf = io.BytesIO(...); imread(buf)`) is refused — the
same constraint that already applied to `pd.read_csv`. Widening that would mean reintroducing
call-site alias tracking, which round 262 proved unsound, so the strict inline form is kept.

## Verification

- Four red-first tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock).
  The two matplotlib cases prove a real leak before the fix (path echoed) and a sandbox refusal
  after; the scipy/pandas cases assert a sandbox refusal only when the optional module is installed,
  so a dependency-free runner cannot pass them for the wrong reason; the `imread(io.BytesIO(...))`
  case pins the in-memory path.
- `render_worker.py --self-test` stays at 3 admitted / 13 refused and is wired into `gate:all`.
- `gate:all` is green: every package ≥95% on all four coverage dimensions, 164/164 eval files at
  target, zero credentials.
- The committed r254 artifact, the 8.10 / 7.37 generation readings, all nine leaderboards and the
  cost ledger are byte-for-byte unchanged. No dispatch and no competitor re-measurement: ¥0.
