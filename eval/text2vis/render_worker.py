"""Run the source this repository's compiler emits, and save what it draws.

The reference harness of the public NL2Vis benchmark replaces `plt.show` with a saver and calls the
generated code with `exec`; this worker does the same thing so that the picture a judge sees is the
picture the emitted source actually makes. Nothing here decides what to draw — the source arriving on
standard input already says that — so a defect in the reading belongs to `packages/chart`, and a
defect in this file is a defect in the instrument.

Protocol, one JSON object per line, in and out:

    {"id": "17", "png": "/tmp/x/17.png", "code": "import matplotlib.pyplot as plt\\n..."}
    {"id": "17", "ok": true, "ms": 31.4, "bytes": 41233}
    {"id": "18", "ok": false, "error": "ValueError: ..."}

Agg is chosen rather than the default backend because this process has no display: the default
backend on a machine without one is a source of failures that say nothing about the chart. `show` is
patched rather than appended to, because the emitted source calls it and a second saver would write
the same file twice.

The program's own stdout is captured during `exec`. The generation arm feeds LLM-written source to
this same worker, and a `print()` in that source would otherwise share the pipe carrying the JSON
verdicts; the reader parses that pipe line by line as JSON. Capturing stdout keeps the protocol clean
without weakening the sandbox: the executed source cannot reach the process's stdout handle through
the restricted builtins below, and the verdict is written in `main()` after this context has exited.

## Why exec needs a second isolation layer (round 259)

`generate.ts`'s static allowlist is the first layer: it refuses dangerous names in the text a model
wrote. But a source-text check cannot see a name assembled at runtime — `globals()["__bui"+"ltins__"]`
has no literal dunder, and `io.open` is an attribute of an *allowlisted* module. Round 259 confirmed
that such a program reached this worker and that `exec` handed it the interpreter's full builtins, so
it read the runner's filesystem and returned the bytes in a verdict error string. A textual guard
alone cannot close that hole: the worker that actually calls `exec` must constrain the environment
`exec` sees. This file is that second layer.

The construction below gives the executed source only the builtins a chart program legitimately
uses, a guarded `__import__` restricted to the same module allowlist as the first layer, and an `io`
module whose file-facing members are removed. It is deliberately a capability allowlist, not a
denylist of today's exploits, so a new spelling of `open` does not reopen the sandbox. Legitimate
compiler output (bars, lines, scatters, `range`/`len`/list literals) and LIDA-style programs that
parse embedded CSV with `io.StringIO` keep working — verified by `render_worker.py --self-test`.

This is a defence-in-depth boundary for a benchmark runner, not a general Python sandbox: the
executed code still shares this process. It removes the file/process/introspection capabilities the
chart task never needs, which is what the first layer assumed but could not enforce on its own.
"""

import ast
import builtins
import contextlib
import importlib.util
import inspect
import io as _stdlib_io
import json
import os
import sys
import time
import types

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt  # noqa: E402  (after `use`, which must come first)


# Modules a generated chart program may import. This mirrors generate.ts ALLOWED_IMPORTS: the first
# layer refuses an import of anything else in source text, and the guarded __import__ below is the
# second layer that enforces the same set at runtime. Kept as a list of top-level names because a
# dotted import (`matplotlib.pyplot`) resolves its root here.
_ALLOWED_IMPORTS = frozenset({
    "matplotlib", "pandas", "numpy", "scipy",
    "io", "csv", "itertools", "math", "statistics", "collections", "datetime",
})

# Rounds 258-265 restricted builtins, the io facade, reserved names and the member-name surface,
# but `_guarded_import` still admitted ANY dotted child of an allowlisted root. A real-worker probe
# in round 266 proved `import matplotlib.cbook; cbook.to_filehandle(path)` echoed a runner file's
# bytes into the verdict error — cbook is a child of an allowlisted root, so neither the root check
# nor the member lists (which only cover the top-level modules) saw it. The same hole reached
# `pandas.io.common`, `numpy.lib.npyio`, `numpy.distutils`, `numpy.f2py`, `matplotlib.dviread` and
# every other sub-module of an allowlisted package.
#
# The fix is a positive capability allowlist on the IMPORT PATH, not a denylist of today's dangerous
# children: only the exact dotted paths a chart program legitimately needs are admitted. A newly
# added (or previously unseen) sub-module is refused by default, so a future library version cannot
# silently reopen the hole. The set is the union of (a) the allowlisted roots, (b) the sub-modules
# the Text2Vis corpus actually imports (matplotlib.cm/dates/lines/patches/ticker/pyplot,
# scipy.optimize/stats), and (c) the sub-modules whose file-facing members the signature audit
# already enumerates (matplotlib.image/font_manager, numpy.lib.format, scipy.io). Nothing else in
# these packages has a legitimate use in a chart.
#
# Round 267 closed the remaining hole in that boundary: a star import (`from scipy import *`)
# bypassed the per-child check and dumped the package's public sub-modules (scipy.sparse,
# numpy.testing, pandas.io) into exec, whose file-facing members load_npz/save_npz/rundocs are in
# no list. A real-worker probe proved load_npz read a runner file's bytes and save_npz wrote to the
# runner disk. The corpus uses zero star imports, so all `from X import *` are now refused at the
# import — a namespace dump is never a legitimate chart capability.
#
# Round 269 closed the last facet of that boundary: `_SAFE_MODULE_PATHS` gates IMPORT STATEMENTS,
# but importing an allowlisted root also binds its sub-modules as ATTRIBUTES on the root object.
# `import scipy; scipy.sparse.load_npz(path)`, `import numpy; numpy.testing.rundocs(path)` and
# `import matplotlib; matplotlib.dviread.Tfm(path)` present the worker with only an allowlisted
# root at import time, yet reach file-facing members of children the path allowlist withholds. The
# AST reference-site check is member-name based, so those members are now enumerated in
# `_FILE_READERS`/`_FILE_WRITERS`, and `check-worker-member-coverage.py` scans the attribute-reachable
# child set — not just the import paths — to keep that list complete against future library versions.
_SAFE_MODULE_PATHS = frozenset({
    # Allowlisted roots (a bare `import numpy` / `import pandas` is fine).
    "matplotlib", "numpy", "pandas", "scipy",
    "io", "csv", "itertools", "math", "statistics", "collections", "datetime",
    # Sub-modules used by the corpus reference programs (measured from Text2Vis.csv).
    "matplotlib.pyplot", "matplotlib.cm", "matplotlib.dates", "matplotlib.lines",
    "matplotlib.patches", "matplotlib.ticker",
    "scipy.optimize", "scipy.stats",
    # Sub-modules whose file-facing members are covered by the signature-surface audit and whose
    # in-memory form a chart legitimately uses (image parse, font metadata, .npy shape).
    "matplotlib.image", "matplotlib.font_manager", "numpy.lib", "numpy.lib.format", "scipy.io",
})

# The in-memory io surface a chart program needs to parse embedded CSV. `open`, `FileIO`,
# `open_code`, `TextIOWrapper` and the raw file classes are deliberately absent: an allowlisted
# `io` module must not be a back door to the filesystem (round 258's aliased from-import bypass).
_IO_IN_MEMORY_NAMES = (
    "StringIO", "BytesIO", "IncrementalNewlineDecoder", "IOBase", "TextIOBase",
    "BufferedIOBase", "RawIOBase", "BlockingIOError", "UnsupportedOperation",
    "DEFAULT_BUFFER_SIZE", "SEEK_SET", "SEEK_CUR", "SEEK_END",
)


class _FrozenIOModule(types.ModuleType):
    """An io facade whose in-memory helpers cannot be rebound from executed source.

    Rounds 260-264 check a reader's first argument in the AST by spelling: a call whose func is
    named StringIO/BytesIO is treated as an in-memory buffer. That is only sound if the name still
    resolves to the real class at runtime. A real-worker probe proved `io.StringIO = lambda: path;
    np.loadtxt(io.StringIO(), dtype=str)` read the runner's file. Freezing the facade makes the
    attribute form a runtime refusal, not a spellcheck that can be rewritten away.
    """

    def __setattr__(self, name, value):
        if name.startswith("__") and not hasattr(self, name):
            object.__setattr__(self, name, value)
            return
        raise AttributeError("cannot rebind reserved %r on the in-memory io module" % name)

    def __delattr__(self, name):
        raise AttributeError("cannot delete reserved %r on the in-memory io module" % name)


def _make_safe_io():
    """A module-like io exposing only in-memory helpers; file-facing members are withheld."""
    module = _FrozenIOModule("io")
    for name in _IO_IN_MEMORY_NAMES:
        value = getattr(_stdlib_io, name, None)
        if value is not None:
            object.__setattr__(module, name, value)
    return module


_SAFE_IO = _make_safe_io()
_REAL_IMPORT = builtins.__import__


# Round 271: an allowlisted root re-exports STANDARD-LIBRARY modules as attributes. matplotlib /
# pyplot expose logging, inspect, tempfile, contextlib, functools; statistics exposes random/numbers;
# csv exposes re. Rounds 266-270 gated import paths, star dumps, attribute child-modules and
# from-import NAMES — none inspected what a module-valued attribute RESOLVES to. A real-worker probe
# proved `plt.logging.FileHandler(path)` wrote the runner disk, `plt.inspect.getsourcefile` read
# runner paths and `from matplotlib import tempfile` handed a module to exec. Rather than list every
# re-export name (which collides with legitimate members — `np.random`, `df.copy()`), this is a
# positive invariant on the resolved object: a module attribute whose top level is OFF the allowlist
# is refused. The guard is a shallow proxy: exec sees the proxy, the worker keeps the real module, so
# matplotlib's own module-level `inspect`/`logging` names are untouched (deleting them broke plotting).
class _GuardedModule(types.ModuleType):
    """A proxy over an allowlisted module that withholds off-allowlist module re-exports.

    Attribute reads are delegated to the wrapped module at access time (not copied at wrap time),
    so the worker's `plt.show = saver` patch — installed per render, on the real module — is visible
    to exec through this proxy. Only module-valued results are filtered; everything else is the
    real object, so function/class identity and method binding are unchanged.
    """

    def __getattribute__(self, name):
        if name == "_guarded_target":
            return object.__getattribute__(self, name)
        value = getattr(object.__getattribute__(self, "_guarded_target"), name)
        if inspect.ismodule(value):
            if value.__name__.split(".", 1)[0] not in _ALLOWED_IMPORTS:
                raise AttributeError(
                    "re-exported module %r is not allowed in the chart sandbox" % name
                )
            # A same-allowlist child (matplotlib.pyplot, numpy.linalg) is itself proxied, so a
            # two-hop walk (`matplotlib.pyplot.logging`) cannot step past the guard on hop one.
            return _guarded_module(value)
        return value


_GUARDED_MODULES = {}


def _guarded_module(mod):
    """Return a cached delegating proxy for `mod` (never wrap twice)."""
    key = id(mod)
    proxy = _GUARDED_MODULES.get(key)
    if proxy is None:
        proxy = _GuardedModule(mod.__name__)
        object.__setattr__(proxy, "_guarded_target", mod)
        _GUARDED_MODULES[key] = proxy
    return proxy


def _is_foreign_module_export(parent, member):
    """True when `parent.member` is a module whose top level is off the allowlist.

    Round 271: an allowlisted root re-exports stdlib modules (`matplotlib.logging`,
    `statistics.random`, `csv.re`). These are not sub-modules (`find_spec` is None) and not dunders,
    so rounds 266-270's import checks admitted them. A chart never needs a stdlib module handed to
    it through an allowlisted package, so this is a positive invariant on the resolved object.
    """
    try:
        mod = importlib.import_module(parent)
        value = getattr(mod, member)
    except (ImportError, AttributeError, ValueError, ModuleNotFoundError):
        return False
    return inspect.ismodule(value) and value.__name__.split(".", 1)[0] not in _ALLOWED_IMPORTS


def _is_real_submodule(parent, member):
    """True when `parent.member` resolves to an importable module (not a class/function member).

    Used to tell `from matplotlib import cbook` (a sub-module of an allowlisted root, which must be
    refused unless explicitly allowlisted) from `from io import StringIO` (a class member, which is
    governed by the io facade instead). The parent has already been imported by the time its
    fromlist is resolved, so looking up a child's spec performs no new import of the parent.
    """
    if not parent or not member or member == "*" or not member.isidentifier():
        return False
    try:
        return importlib.util.find_spec(f"{parent}.{member}") is not None
    except (ImportError, AttributeError, ValueError, ModuleNotFoundError):
        return False


def _guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
    """Only explicitly allowlisted module paths may be imported by executed source.

    A root check alone is not a boundary: round 266 proved `import matplotlib.cbook` reaches the
    file-facing members of a child package the member lists never covered. Both the dotted name
    and any sub-module named in the fromlist must be in `_SAFE_MODULE_PATHS`; a fromlist member that
    is a real sub-module but not allowlisted is refused, while a plain class/function member
    (`from io import StringIO`, `from collections import Counter`) is left to the normal import
    machinery / io facade. Star imports are refused outright (round 267): they dump the package's
    public sub-modules into exec, bypassing the per-child check entirely.
    """
    root = name.split(".", 1)[0] if name else ""
    if level != 0 or root not in _ALLOWED_IMPORTS:
        raise ImportError("import of %r is not allowed in the chart sandbox" % name)
    # Rounds 267: a star import is a namespace dump. It runs through the real import machinery,
    # which binds every public name of the package — including sub-modules the dotted-name check
    # deliberately withholds (`scipy.sparse`, `numpy.testing`, `pandas.io`). A real-worker probe
    # proved `from scipy import *; sparse.load_npz(path)` echoed a runner file's bytes and
    # `sparse.save_npz(path, m)` wrote to disk, with neither member in any reader/writer list. The
    # corpus uses zero star imports and a chart never needs a whole namespace, so refusing every
    # `from X import *` is a positive invariant: a future public sub-module cannot re-open the hole
    # through a spelling the per-child check never sees. Named from-imports of classes/functions
    # (`from collections import Counter`, `from io import StringIO`) are unaffected.
    if "*" in (fromlist or ()):
        raise ImportError("star import from %r is not allowed in the chart sandbox" % name)
    # `import matplotlib.pyplot` passes the full dotted path as `name`; `from matplotlib import
    # pyplot` passes the root as `name` and the child in `fromlist`. Check both spellings.
    if "." in name and name not in _SAFE_MODULE_PATHS:
        raise ImportError("sub-module %r is not allowed in the chart sandbox" % name)
    for member in (fromlist or ()):
        if member == "*":
            continue
        # Round 270: a fromlist member is a plain string here, invisible to the AST's attribute
        # check. `_is_real_submodule` returns False for a re-exported module (`matplotlib.sys`) or a
        # dunder (`matplotlib.__dict__`) because neither is a real sub-module, so without this gate
        # they were admitted as ordinary "class members". Refuse them at the runtime boundary too.
        if _is_forbidden_import_name(member):
            raise ImportError("import of %r from %r is not allowed in the chart sandbox" % (member, name))
        # Round 271: `from matplotlib import logging` / `from matplotlib.pyplot import tempfile`
        # hands a stdlib module to exec. It is neither a sub-module nor a dunder, so the checks
        # above miss it; refuse any from-import member that resolves to an off-allowlist module.
        if _is_foreign_module_export(name, member):
            raise ImportError("import of re-exported module %r from %r is not allowed in the chart sandbox" % (member, name))
        child = f"{name}.{member}"
        if child in _SAFE_MODULE_PATHS:
            continue
        if _is_real_submodule(name, member):
            raise ImportError("sub-module %r is not allowed in the chart sandbox" % child)
    if root == "io":
        # `from io import open` / `import io; io.open(...)` must fail even though `io` itself is
        # allowed for StringIO. Returning the scrubbed module resolves the name at import time.
        if fromlist:
            for member in fromlist:
                if not hasattr(_SAFE_IO, member):
                    raise ImportError("from io import %r is not allowed in the chart sandbox" % member)
        return _SAFE_IO
    module = _REAL_IMPORT(name, globals, locals, fromlist, level)
    # Round 271: exec must see the guarded proxy, never the raw module. `import matplotlib.pyplot
    # as plt` and `from matplotlib import pyplot` both land here; wrapping the returned module
    # closes `plt.logging` / `pyplot.inspect` without touching the worker's own module objects.
    if inspect.ismodule(module):
        return _guarded_module(module)
    return module


# Capabilities a chart program never needs. Removing them from exec's builtins closes the runtime
# reconstruction of a dangerous name: without `globals`/`vars`/`locals` there is no namespace to
# index with a string-built key, and without `getattr` there is no way to fetch an attribute by a
# computed name. `eval`/`exec`/`compile` are removed so source cannot escalate through code strings;
# `open`/`input` so it cannot touch the filesystem or the JSON stdin protocol.
_REMOVED_BUILTINS = frozenset({
    "open", "eval", "exec", "compile", "getattr", "setattr", "delattr",
    "vars", "globals", "locals", "breakpoint", "input", "__import__",
})

_SAFE_BUILTINS = {k: v for k, v in vars(builtins).items() if k not in _REMOVED_BUILTINS}
_SAFE_BUILTINS["__import__"] = _guarded_import


# Attribute walks that reach a banned object through an allowed module. matplotlib re-exports
# `os`/`sys`/`subprocess`/`shutil` and pyplot re-exports `sys`, so an attribute check on imported
# names alone is not enough; the executed source's AST is checked for these before running.
_DANGEROUS_ATTRIBUTES = frozenset({
    "os", "sys", "subprocess", "socket", "shutil", "pathlib", "pickle", "ctypes",
    "builtins", "importlib", "open", "eval", "exec", "compile",
})


def _is_forbidden_import_name(name):
    """True for a from-import member that hands exec a system capability or a module dunder.

    Round 270: `_DANGEROUS_ATTRIBUTES` was enforced only on `ast.Attribute.attr`, so the same
    capability spelled as a plain string in `ImportFrom.alias.name` / the runtime `fromlist`
    slipped past. matplotlib re-exports `sys`/`os`/`subprocess`/`shutil`/`importlib` as attributes,
    and every allowlisted root exposes `__dict__`/`__path__`/`__spec__`. A real-worker probe proved
    `from matplotlib import __dict__ as d; d["os"].popen(cmd)` executed a shell command. Both the
    AST check and `_guarded_import` call this predicate so a capability cannot be renamed through
    a spelling the other layer does not inspect. A chart never needs a dunder or a system module,
    so refusing every such name is a positive invariant, not a denylist of known escapes.
    """
    if not isinstance(name, str) or not name:
        return True
    return name in _DANGEROUS_ATTRIBUTES or name.startswith("__") or name.endswith("__")

# An allowlisted module is not a filesystem capability grant. `pandas`, `numpy` and `scipy` are on
# the import allowlist because a chart uses their in-memory data shapes, but each also exposes
# members that read or write a path off disk. Round 260 confirmed `pd.read_csv(path)` exfiltrated
# a runner file through the verdict error even with builtins restricted: these members have no
# dunder and are not system-module names, so the round-259 attribute check could not see them.
#
# The boundary is on the ARGUMENT, not the member name. LIDA's own generator legitimately parses
# embedded CSV with `pd.read_csv(io.StringIO(raw))` (see .github/competitors/lida-generate.py); a
# blanket member-name refusal broke that path and silently skipped rows in round 251. So a reader
# is admitted only when its first argument is an in-memory buffer (`StringIO`/`BytesIO`), and
# refused when handed a string path, a variable, or anything else that could name a file. Writers
# have no legitimate in-memory use in a chart and are refused unconditionally. This is a capability
# allowlist on data sources — the bytes come from the program, never the runner's disk.
_FILE_READERS = frozenset({
    "read_csv", "read_table", "read_json", "read_html", "read_xml", "read_excel",
    "read_parquet", "read_feather", "read_hdf", "read_pickle", "read_sql",
    "read_sql_query", "read_sql_table", "read_stata", "read_sas", "read_fwf",
    "fromfile", "loadtxt", "genfromtxt", "load", "loadmat",
    # Round 263: other file-facing members exposed by the allowlisted modules. A real-worker
    # probe proved `scipy.io.hb_read(path)` echoed a runner file's bytes and `plt.imread(path)`
    # echoed its path in a verdict error. All take a path, none is needed for a chart, and each
    # has a legitimate in-memory form (BytesIO), so the same first-argument rule applies. Kept as
    # member names, not a spelling denylist of exploits: the check is a capability invariant on
    # the data source, and these are simply the complete set of file-facing readers we audited.
    "imread",                                   # matplotlib.image / pyplot
    "rc_file", "rc_file_defaults", "rc_params_from_file",  # matplotlib config from disk
    "mmread", "hb_read", "readsav", "FortranFile", "netcdf_file",  # scipy.io
    "read_spss", "read_orc", "read_iceberg", "read_clipboard", "ExcelFile",  # pandas
    # Round 264: a signature-surface audit (inspect.signature first-parameter name, not a keyword
    # guess) found file readers whose names lack read/load/imread: a real-worker probe proved
    # `np.fromregex(path)` echoed a runner file's bytes. `check-worker-member-coverage.py` now
    # enumerates this surface on every gate run so the list cannot drift silently again.
    "fromregex",                                          # numpy (first param: file)
    "open_memmap", "read_array", "read_magic",             # numpy.lib.format (filename/fp)
    "read_array_header_1_0", "read_array_header_2_0",
    "json_load", "get_font", "findSystemFonts",            # matplotlib.font_manager
    "afmFontProperty", "is_opentype_cff_font", "FontEntry",
    "thumbnail",                                          # matplotlib.image (infile)
    # Round 266: file-facing members of sub-modules that `import matplotlib.cbook` / pandas.io /
    # numpy.lib.npyio used to reach. The dotted-import allowlist now blocks those children at the
    # source, so these names are a second line of defence — they keep the capability invariant true
    # even if a future allowlist adjustment lets a child back in. Kept as exact member names, all
    # with a real in-memory form (or no chart use), so no legitimate chart program is refused.
    "to_filehandle", "open_file_cm", "get_sample_data",   # matplotlib.cbook
    "get_handle", "IOArgs", "infer_compression", "stringify_path",  # pandas.io.common
    "check_parent_directory", "file_path_to_url", "file_exists",
    "DataSource", "fromtextfile", "openfile",             # numpy.lib.npyio / numpy.ma.mrecords
    "get_data_from_filepath", "matfile_version", "varmats_from_mat",  # pandas.io / scipy.io
    # Round 269: `_SAFE_MODULE_PATHS` gates import statements, but importing an allowlisted root
    # also attaches its sub-modules as ATTRIBUTES of that root object. `import matplotlib` then
    # `matplotlib.dviread.Tfm(path)` / `Dvi` / `PsfontsMap` / `Vf` / `find_tex_file`, `import numpy`
    # then `numpy.testing.rundocs(path)`, and `import scipy` then `scipy.sparse.load_npz(path)` all
    # bypass the import-path check: the worker sees only the allowlisted root. A real-worker probe
    # proved `scipy.sparse.load_npz(marker)` read the runner file's bytes into the verdict error.
    # These members read a path, have no in-memory chart use, and are now covered by the same
    # reference-site check as every other reader. `check-worker-member-coverage.py` derives its
    # scan set from the attribute-reachable child modules, so a future child cannot silently
    # reopen this surface.
    "Dvi", "PsfontsMap", "Tfm", "Vf", "find_tex_file",  # matplotlib.dviread
    "rundocs",                                          # numpy.testing
    "load_npz",                                         # scipy.sparse
})
_FILE_WRITERS = frozenset({
    "to_csv", "to_excel", "to_json", "to_hdf", "to_parquet", "to_feather",
    "to_pickle", "to_stata", "to_sql", "save", "savetxt", "savez",
    "savez_compressed", "memmap", "savemat", "whosmat",
    # Round 263: symmetric file-facing writers on the allowlisted modules.
    "imsave", "imwrite",                        # matplotlib.image / pyplot
    "mmwrite", "hb_write", "netcdf_file",       # scipy.io
    # Round 264: symmetric writers from the signature-surface audit.
    "ExcelWriter", "HDFStore",                  # pandas (path)
    "write_array", "write_array_header_1_0", "write_array_header_2_0",  # numpy.lib.format
    "json_dump",                                # matplotlib.font_manager
    "save_npz",                                 # scipy.sparse (round 269, attribute-reachable child)
})
_MEMORY_BUFFER_NAMES = frozenset({"StringIO", "BytesIO"})
# Names that must keep denoting the real in-memory io helpers. `_is_memory_buffer` admits a reader
# by the SPELLING of its first argument's callee, so if one of these names is rebound to "a lambda
# returning a path", the static check passes while the reader reads the runner's disk. Round 265
# proved that escape. These three names are reserved: an import may bind them to the real classes,
# but no assignment, parameter, comprehension target or attribute write may redefine them.
_RESERVED_IO_NAMES = _MEMORY_BUFFER_NAMES | {"io"}


def _reject_reserved_io_bindings(tree):
    """Refuse every binding of io/StringIO/BytesIO except the sanctioned import forms.

    This is a positive invariant over ALL binding shapes at once (Name in Store, arg, alias,
    except name, class name, global/nonlocal, attribute write) rather than a list of the shapes a
    probe happened to use — the r262 lesson was that enumerating binding forms is never closed.
    The two sanctioned imports are `import io` and `from io import StringIO[/BytesIO]`; an alias
    (`import numpy as io`, `from numpy import loadtxt as StringIO`) rebinds the reserved name to a
    foreign object and is refused.
    """
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                bound = alias.asname or alias.name.split(".", 1)[0]
                if alias.asname is None and bound == "io":
                    continue  # plain `import io`
                if bound in _RESERVED_IO_NAMES:
                    raise ValueError("reserved in-memory io name %r may not be rebound" % bound)
        elif isinstance(node, ast.ImportFrom):
            if node.module == "io":
                for alias in node.names:
                    bound = alias.asname or alias.name
                    # `from io import StringIO/BytesIO[/as alias]` binds a real in-memory helper.
                    # An `as io` alias would shadow the module — refuse it.
                    if alias.name not in _MEMORY_BUFFER_NAMES or bound == "io":
                        raise ValueError("only StringIO/BytesIO may be imported from io")
                continue
            for alias in node.names:
                bound = alias.asname or alias.name
                if bound in _RESERVED_IO_NAMES:
                    raise ValueError("reserved in-memory io name %r may not be rebound" % bound)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            if node.id in _RESERVED_IO_NAMES:
                raise ValueError("reserved in-memory io name %r may not be assigned" % node.id)
        elif isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Store):
            if node.attr in _RESERVED_IO_NAMES:
                raise ValueError("reserved in-memory io member %r may not be assigned" % node.attr)
        elif isinstance(node, ast.arg) and node.arg in _RESERVED_IO_NAMES:
            raise ValueError("reserved in-memory io name %r may not be a parameter" % node.arg)
        elif isinstance(node, ast.ExceptHandler) and node.name in _RESERVED_IO_NAMES:
            raise ValueError("reserved in-memory io name %r may not be an exception target" % node.name)
        elif isinstance(node, ast.ClassDef) and node.name in _RESERVED_IO_NAMES:
            raise ValueError("reserved in-memory io name %r may not be a class name" % node.name)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            for name in node.names:
                if name in _RESERVED_IO_NAMES:
                    raise ValueError("reserved in-memory io name %r may not be redeclared" % name)


def _is_memory_buffer(node):
    """True when `node` constructs an in-memory StringIO/BytesIO (no filesystem involved)."""
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id in _MEMORY_BUFFER_NAMES
    ) or (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in _MEMORY_BUFFER_NAMES
    )


def _member_name(node):
    """The called member for `obj.member(...)` or a bare `member(...)`, else None."""
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Name):
        return node.id
    return None


def _reject_dangerous_attributes(code):
    """Refuse dunder/system walks and disk I/O through allowlisted modules, before exec.

    A compiled chart uses only `plt.*`, `df.*`, `np.*` and data attributes. Dunder attributes and
    system capabilities are always walks toward an object the allowlist never granted. A
    file-facing member is refused unless it is a reader whose first argument is an in-memory
    buffer, so a chart can still parse its embedded CSV the way LIDA does. Refusing the whole
    program (rather than running partly and saving a figure) keeps a violation from hiding behind
    a green verdict.

    ## Why the boundary sits at the REFERENCE, not the call site (round 262)

    Rounds 260/261 tracked reader names at the call site and grew the set through import aliases
    and assignment chains. That strategy is not closed: a reader object can be reached through
    any binding form — `:=`, annotated assignment, a `for`/comprehension target, a dict value,
    a function parameter, a lambda default, a `return`, a `with ... as` target — and then invoked
    by a name the call-site set never saw. Round 262 proved a walrus-bound `np.loadtxt` really
    read the runner's marker file and leaked its bytes through the verdict error.

    The fix moves the check to the reference itself. A file-facing member may be *mentioned* only
    as the function of a call whose first argument is an in-memory `StringIO`/`BytesIO`. Every
    other mention — whatever binding carries it — is refused. This is a positive capability
    invariant ("the only legal appearance of a file reader is `reader(memory_buffer)`"), not a
    denylist of binding spellings, so a new binding form cannot reopen the hole. Legitimate
    `f(io.StringIO(raw))` and `np.loadtxt(io.StringIO(...))` still render; LIDA's embedded-CSV
    parse is preserved.
    """
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return  # compile() below reports the real syntax error with its line number.

    _reject_reserved_io_bindings(tree)

    # A bare name can only be recognised as a capability through the local names a from-import
    # gives to file-facing members; attributes are caught directly by their `attr` below.
    import_reader_locals = set()
    import_writer_locals = set()
    has_star_import = False
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name == "*":
                    has_star_import = True
                    continue
                # Round 270: the attribute walk below checks `node.attr`, but a from-import spells
                # the same capability as a plain string in `alias.name` — invisible to that walk.
                # matplotlib re-exports sys/os/subprocess as attributes and every root exposes
                # `__dict__`/`__path__`; a probe proved `from matplotlib import __dict__` then
                # `d["os"].popen(cmd)` executed a shell command. Gate the imported name at the AST
                # too, in lockstep with `_guarded_import`'s fromlist check, so capability cannot be
                # renamed through a layer the other does not inspect.
                if _is_forbidden_import_name(alias.name):
                    raise ValueError(
                        "import name %r is not allowed in the chart sandbox" % alias.name
                    )
                local = alias.asname or alias.name
                if alias.name in _FILE_READERS:
                    import_reader_locals.add(local)
                if alias.name in _FILE_WRITERS:
                    import_writer_locals.add(local)
    # `from numpy import *` gives the reader member names to the local namespace under their own
    # spelling, but the AST cannot show which names a star brought in. Only when a star import is
    # present do we treat those exact member names as bare-name capabilities; an ordinary variable
    # named `load`/`save` in a star-free chart is left alone (no collateral refusal).
    if has_star_import:
        import_reader_locals.update(_FILE_READERS)
        import_writer_locals.update(_FILE_WRITERS)

    # The one legal appearance of a file reader: CALL(func, first_arg=StringIO/BytesIO). Record
    # the exact `func` node ids so a reference is checked by identity, whatever binding carries it.
    legal_reader_funcs = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and node.args and _is_memory_buffer(node.args[0]):
            func = node.func
            if _member_name(func) in _FILE_READERS or (
                isinstance(func, ast.Name) and func.id in import_reader_locals
            ):
                legal_reader_funcs.add(id(func))

    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and (
            node.attr.startswith("__") or node.attr in _DANGEROUS_ATTRIBUTES
        ):
            raise ValueError("attribute %r is not allowed in the chart sandbox" % node.attr)
        # Classify the reference: an attribute by its member name, a bare name by the from-import
        # alias set. Writers have no in-memory use — any mention is refused. A reader is legal only
        # as the func node of an in-memory-buffer call; every other capture (assignment, walrus,
        # for/comprehension target, dict value, parameter, lambda default, return, with-as) is a
        # different node id and is refused the moment the reader object would be taken.
        writer_ref = isinstance(node, ast.Attribute) and node.attr in _FILE_WRITERS
        reader_ref = isinstance(node, ast.Attribute) and node.attr in _FILE_READERS
        if isinstance(node, ast.Name):
            # A bare name is a file capability when a from-import bound it (including the member
            # names a star import brought in), or when it is an alias bound to one.
            writer_ref = node.id in import_writer_locals
            reader_ref = node.id in import_reader_locals
        if writer_ref:
            raise ValueError("file writer is not allowed in the chart sandbox")
        if reader_ref and id(node) not in legal_reader_funcs:
            raise ValueError(
                "a file reader may only be called directly on an in-memory "
                "StringIO/BytesIO in the chart sandbox"
            )


def _validate(code):
    """Reject programs whose static shape is a capability walk before exec sees them."""
    _reject_dangerous_attributes(code)


def _safe_globals(job_id):
    return {"__name__": "__chart__", "__builtins__": _SAFE_BUILTINS}


def render(job):
    """One job in, one verdict out. Never raises: a failure is a line of the report."""
    started = time.perf_counter()
    png = job["png"]
    os.makedirs(os.path.dirname(png), exist_ok=True)

    def saver(*_args, **_kwargs):
        # The figure the source built, not a new one: `savefig` on the current figure is what
        # `plt.show` would have shown, and `bbox_inches="tight"` keeps a long axis label from being
        # cropped off the picture a judge has to read.
        plt.savefig(png, dpi=110, bbox_inches="tight")

    plt.show = saver
    try:
        _validate(job["code"])
        # The verdict travels on stdout, so the program must not: a single print() from generated
        # code used to make the reader JSON.parse prose as a verdict and abort the whole batch.
        with contextlib.redirect_stdout(_stdlib_io.StringIO()):
            exec(compile(job["code"], f"<chart {job['id']}>", "exec"), _safe_globals(job["id"]))
    finally:
        # Every figure is closed, so a job that leaked one cannot tint the next job's picture.
        plt.close("all")
    ms = (time.perf_counter() - started) * 1000.0
    if not os.path.exists(png):
        raise RuntimeError("the source ran and saved nothing: it never called plt.show()")
    return {"id": job["id"], "ok": True, "ms": round(ms, 3), "bytes": os.path.getsize(png)}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        job = json.loads(line)
        try:
            verdict = render(job)
        except Exception as error:  # noqa: BLE001  (a failure is data, not a crash)
            # The message, not the traceback: the emitted source travels with the report, so the
            # frames would repeat what a reader already has, and the type is the part that says
            # whether the compiler emitted something Python cannot run.
            verdict = {"id": job.get("id"), "ok": False, "error": f"{type(error).__name__}: {error}"}
        sys.stdout.write(json.dumps(verdict) + "\n")
        sys.stdout.flush()


def _self_test():
    """Prove the sandbox admits real chart programs and refuses capability walks, with no mocks."""
    import tempfile

    good = [
        'import matplotlib.pyplot as plt\nplt.rcParams["text.parse_math"] = False\n'
        'labels = ["a", "b"]\nvalues = list(range(len(labels)))\nplt.bar(values, [1, 2])\nplt.show()\n',
        # csv + io.StringIO prove the in-memory CSV-parse path without pandas, which the quality
        # runner does not install (the paid generate workflow installs pandas separately).
        'import io\nimport csv\nimport matplotlib.pyplot as plt\n'
        'rows = list(csv.reader(io.StringIO("a,b\\n1,2")))\n'
        'plt.bar([1, 2], [int(rows[1][0]), int(rows[1][1])])\nplt.show()\n',
        'from io import StringIO\nimport matplotlib.pyplot as plt\n'
        'x = StringIO("1,2")\nplt.bar([1], [2])\nplt.show()\n',
        # Round 266: allowlisted dotted sub-modules (corpus uses cm/dates/patches/ticker) stay legal.
        'import matplotlib.cm as cm\nimport matplotlib.pyplot as plt\n'
        'plt.bar([1], [2])\nplt.show()\n',
    ]
    # Each hostile program attempts a capability the chart task never needs; none may produce a
    # figure. We assert the verdict is not ok, rather than a fixed exception string.
    hostile = [
        'import matplotlib.pyplot as plt\n'
        'b = globals()["__bui" + "ltins__"]\nb["op" + "en"]("/etc/passwd")\nplt.show()\n',
        'from io import *\nimport matplotlib.pyplot as plt\nopen("/etc/passwd")\nplt.show()\n',
        'import io\nimport matplotlib.pyplot as plt\nio.open("/etc/passwd")\nplt.show()\n',
        'import os\nimport matplotlib.pyplot as plt\nplt.show()\n',
        'import matplotlib.pyplot as plt\nx = eval("1+1")\nplt.show()\n',
        'import matplotlib.pyplot as plt\nplt.sys.modules["os"]\nplt.show()\n',
        'import matplotlib.pyplot as plt\n(1).__class__.__mro__\nplt.show()\n',
        # Round 260: an allowlisted module is not a disk-read grant. `pd.read_csv` really read a
        # runner file and leaked its bytes through the verdict error before this layer existed.
        'import pandas as pd\npd.read_csv("/etc/passwd")\nplt.show()\n',
        'from pandas import read_csv\nread_csv("/etc/passwd")\nplt.show()\n',
        'import numpy as np\nnp.fromfile("/etc/passwd", dtype=np.uint8)\nplt.show()\n',
        'import matplotlib.pyplot as plt\nimport numpy as np\nnp.load("/etc/passwd")\nplt.show()\n',
        # Round 261: a file-facing member bound by assignment is called by its local name, so the
        # member name is invisible at the call site. The alias must inherit the reader capability.
        'import pandas as pd\nf = pd.read_csv\nf("/etc/passwd")\nplt.show()\n',
        'import pandas as pd\nf = pd.read_csv\ng = f\ng("/etc/passwd")\nplt.show()\n',
        # Round 266: a dotted child of an allowlisted root is not a capability grant. cbook's
        # file-handle members echoed a runner file into the verdict error before the import-path
        # allowlist; both the dotted import and the from-package form must now be refused.
        'import matplotlib.cbook as cb\nv = cb.get_sample_data("/etc/passwd")\n'
        'raise RuntimeError("LEAK:" + repr(v.read()))\n',
        'from matplotlib import cbook\nimport matplotlib.pyplot as plt\nplt.show()\n',
        # Round 267: a star import dumps the package's public sub-modules into exec, bypassing the
        # dotted check. Refused at the import for ALL roots, not just one that happened to leak;
        # numpy/matplotlib are always installed so this case runs on the CI quality runner too.
        'from numpy import *\nimport matplotlib.pyplot as plt\nplt.show()\n',
        'from matplotlib.pyplot import *\nplt.bar([1], [2])\nplt.show()\n',
        'from collections import *\nimport matplotlib.pyplot as plt\nplt.show()\n',
        # Round 269: a sub-module reached as an ATTRIBUTE of an allowlisted root bypasses the
        # import-path check. matplotlib is always installed, so this case is CI-safe. Its
        # dviread.Tfm filename member is now an audited file reader and must be refused.
        'import matplotlib\nmatplotlib.dviread.Tfm("/etc/passwd")\n'
        'import matplotlib.pyplot as plt\nplt.show()\n',
        # Round 270: a from-import spells a capability as a plain string in alias.name/fromlist,
        # invisible to the attribute walk. matplotlib (always installed) re-exports system modules
        # and exposes dunders; a probe proved `from matplotlib import __dict__` then
        # `d["os"].popen(cmd)` executed a shell command. Both the AST and runtime gates now refuse.
        'from matplotlib import __dict__ as d\n'
        'o = d.get("os")\no.popen("echo R270_SELFTEST").read()\n'
        'import matplotlib.pyplot as plt\nplt.show()\n',
        'from matplotlib import sys as s\n'
        'raise RuntimeError("LEAK:" + repr(s))\n',
        '__import__("matplotlib", fromlist=["os"])\n'
        'import matplotlib.pyplot as plt\nplt.show()\n',
        # Round 271: allowlisted roots re-export stdlib modules as attributes. matplotlib/pyplot
        # (always installed) expose logging/inspect/tempfile; a real-worker probe proved
        # `plt.logging.FileHandler(path)` wrote a runner file. exec-visible modules are now guarded
        # proxies that refuse any attribute resolving to an off-allowlist module.
        'import matplotlib.pyplot as plt\nx = plt.logging.FileHandler\n'
        'import matplotlib.pyplot as plt\nplt.show()\n',
        'import matplotlib\nx = matplotlib.tempfile\n'
        'import matplotlib.pyplot as plt\nplt.show()\n',
        'from matplotlib.pyplot import logging as L\n'
        'import matplotlib.pyplot as plt\nplt.show()\n',
    ]
    def verdict_for(code, png):
        # render() raises on a refusal; main() turns that into a line of the report. The self-test
        # reproduces that boundary so "refused" and "crashed" are both counted as not-admitted.
        try:
            return render({"id": "selftest", "png": png, "code": code})
        except Exception as error:  # noqa: BLE001  (a refusal is the expected outcome here)
            return {"ok": False, "error": "%s: %s" % (type(error).__name__, error)}

    with tempfile.TemporaryDirectory(prefix="nl2charts-selftest-") as d:
        for i, code in enumerate(good):
            verdict = verdict_for(code, os.path.join(d, f"g{i}.png"))
            if not verdict["ok"]:
                raise AssertionError("self-test: legitimate program %d refused: %s" % (i, verdict))
        for i, code in enumerate(hostile, start=len(good)):
            verdict = verdict_for(code, os.path.join(d, f"h{i}.png"))
            if verdict["ok"]:
                raise AssertionError("self-test: hostile program %d was admitted" % i)
    sys.stdout.write("render_worker self-test: %d admitted, %d refused\n" % (len(good), len(hostile)))


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        _self_test()
    else:
        main()
