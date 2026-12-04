# Guide 50 — Why the render sandbox audits file-facing members by signature, not by name

## The problem this guide solves

The Text2Viz generation arm asks a model for a short Python chart program and executes it in a
restricted worker (`eval/text2vis/render_worker.py`). A chart only needs in-memory data, so the
worker must never let a program read a file from the runner and echo its bytes through the verdict
error. Rounds 259–263 built that boundary in layers:

1. **Restricted builtins and imports** — `open`, `eval`, `exec`, `getattr`, `globals` and friends are
   removed, and only a fixed module allowlist can be imported.
2. **A scrubbed `io` module** — `io.StringIO`/`BytesIO` are available for parsing embedded CSV, but
   `io.open`/`FileIO`/`open_code` are withheld at import time.
3. **A reference-site capability check** — a file-facing member is legal only as the callee of a
   call whose first argument is an in-memory buffer constructed in place; a disk path is refused.

Layer 3 is only as complete as the list of members it guards. Round 263 found that a
keyword-based list (names containing `read`/`load`/`imread`) missed members such as
`scipy.io.hb_read` and `plt.imread`, and fixed the leak by adding the missing names.

## Why adding names was not enough

Round 264 asked a sharper question: **how do we know the list is complete?** Keyword guessing is
not enumeration. An `inspect.signature` pass over the allowlisted modules found file readers whose
names contain none of the round-263 keywords:

- `numpy.fromregex(file, ...)` — reads a path named `file`;
- `numpy.lib.format.open_memmap(filename, ...)` — memory-maps a file by name;
- `numpy.lib.format.read_array(fp, ...)`, `read_magic(fp)`;
- `matplotlib.font_manager.json_load(filename)`, `get_font(font_filepaths)`;
- `pandas.ExcelWriter(path)`, `HDFStore(path)`.

A real-worker probe confirmed the first two were live escapes: `np.fromregex(marker_path, ...)`
echoed the runner file's bytes into the verdict error, because the member was not in the list and
layer 3 never saw it. Adding `fromregex` and `open_memmap` would close those two holes and leave
the next library version free to reopen the same class of gap.

## The fix: make completeness measurable

`tools/check-worker-member-coverage.py` turns "is the list complete?" into a gate check:

- It parses `_FILE_READERS`, `_FILE_WRITERS` and `_DANGEROUS_ATTRIBUTES` out of the worker source
  without importing it.
- It enumerates every public callable on `numpy`, `numpy.lib.format`, `scipy.io`, `pandas`,
  `matplotlib`, `matplotlib.image`, `matplotlib.font_manager` and `csv` whose **first parameter**
  is named as a file/path handle (`file`, `path`, `fname`, `filename`).
- Any such callable not present in one of the worker's sets fails the check and is printed by name.
- `io` is excluded deliberately: its file members are removed at import time by the scrubbed io
  layer, so they are not member-name capabilities in the executed program.
- Modules absent on a runner are skipped and reported, not failed — the check covers the surface
  actually installed, and the worker tests assert refusal for optional members when present.

The tool runs on every `gate:all` and on the CI quality job through the `pnpm gate:worker-coverage`
script. Its red-first behaviour is part of its self-test: removing `fromregex` from the worker's
list makes a fresh enumeration report it as uncovered.

## What this guarantees, and what it does not

**Guarantees.** If a future version of an allowlisted module exposes a new callable whose first
argument is a file path, the gate fails until that member is added to the worker's reader/writer
sets or explicitly justified as guarded by another layer. The list can no longer drift silently
into a filesystem escape.

**Limits.** A callable that takes a file-like object under a neutral parameter name (for example
`fp` or `source`) is not flagged by the first-parameter heuristic; the real-worker tests cover the
known cases of that shape. The check measures the member surface, not runtime behaviour — it
complements, and does not replace, the injected worker tests and the `--self-test` matrix.

## Running it

```bash
pnpm gate:worker-coverage                              # gate mode + self-test
python3 tools/check-worker-member-coverage.py          # gate mode only
python3 tools/check-worker-member-coverage.py --self-test
```

A passing run prints the number of scanned/skipped modules and covered members, then confirms that
all signature-audited file-facing members are covered. A failing run lists each uncovered callable
as `module.name(param)` and exits non-zero.
