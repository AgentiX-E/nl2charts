# Guide 56 — Why the chart sandbox gates names brought in by `from ... import ...`

## The gap this guide closes

Guides 52–55 built four layers around what a chart program may import and call: an exact
dotted-path allowlist (`_SAFE_MODULE_PATHS`), a refusal of every star import, a signature-audited
list of file-facing members checked at the reference site, and an audit of the sub-modules an
imported root binds as attributes. Each layer was closed against the **spelling** it was written
for. Round 270 asked the next question: is the attribute boundary the whole name boundary?

It is not. `_DANGEROUS_ATTRIBUTES` was enforced only on `ast.Attribute.attr` — the part after a
dot:

```python
import matplotlib
matplotlib.sys          # refused: `sys` is checked as an Attribute.attr
```

But the very same capability can be spelled as a plain **string** in a from-import, where there is
no attribute node at all:

```python
from matplotlib import sys          # `sys` is ImportFrom.alias.name — NOT an Attribute.attr
from matplotlib import __dict__ as d
o = d.get("os")
o.popen("echo hello").read()        # arbitrary shell command executed inside the worker
```

`matplotlib` re-exports `sys`, `os`, `subprocess`, `shutil` and `importlib` as module attributes,
and every allowlisted root exposes `__dict__`, `__path__` and `__spec__`. A real-worker probe
proved the chain above executed a shell command, and that `from matplotlib import __path__` leaked
the runner's filesystem layout into the verdict.

## Why the earlier layers did not catch it

- **The attribute walk** sees `node.attr`, so it refuses `matplotlib.sys` but is blind to
  `alias.name = "sys"` — a string literal, not an attribute.
- **`_is_real_submodule`** decides whether a from-import member is a sub-module via
  `find_spec("matplotlib.sys")`. A re-exported module and a dunder are **not** sub-modules, so
  `find_spec` returns `None` and the member was admitted as an ordinary "class member" — the same
  bucket that legitimately holds `from io import StringIO` and `from collections import Counter`.
- **The runtime `_guarded_import`** checked the dotted name and the star and the fromlist
  sub-modules, but not the fromlist **names** themselves. A direct
  `__import__("matplotlib", fromlist=["os"])` therefore slipped past the AST too.

## The fix: one predicate, called at both layers

A single helper, `_is_forbidden_import_name`, decides the capability:

```python
def _is_forbidden_import_name(name):
    if not isinstance(name, str) or not name:
        return True
    return name in _DANGEROUS_ATTRIBUTES or name.startswith("__") or name.endswith("__")
```

It is called in two places, so a capability cannot be renamed through a layer the other does not
inspect:

1. **AST layer** (`_reject_dangerous_attributes`): every `ImportFrom` alias name is checked and a
   dangerous or dunder name is refused before `exec`.
2. **Runtime layer** (`_guarded_import`): every `fromlist` member is checked with the same
   predicate, closing the direct-`__import__` spelling that the AST cannot see.

This is a **positive invariant**, not a denylist of known escapes: a chart never needs a system
module or a dunder, so refusing every such name means a future re-export in a library version
cannot reopen the hole through a name nobody thought to list.

## Zero collateral on the corpus

The Text2Vis reference programs import 24 distinct names by `from ... import ...`:
`StringIO`, `Counter`, `datetime`, `linregress`, `skew`, `pearsonr`, `curve_fit`, `cm`, `stats`,
and others. None is a system module and none is a dunder, so all still render. Five red-first
tests in `test/text2vis-worker-sandbox.test.ts` inject the real worker (no mock) and fail before
the fix on the real capability leak; the matplotlib/numpy cases are deterministic on every CI
runner. `render_worker.py --self-test` grows from 4 admit / 19 refuse to 4 admit / 22 refuse.

## What this establishes

The capability boundary is now the same set of names whether a program reaches them through an
attribute, a dotted import, a from-import string, or a direct `__import__` call. The committed
artifact, all nine leaderboards and the cost ledger are byte-for-byte unchanged; this is a
correctness fix at zero model and zero token cost.
