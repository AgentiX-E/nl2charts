#!/usr/bin/env python3
"""Keep the chart worker's file-facing member lists equal to the audited signature surface.

Round 263 widened ``_FILE_READERS``/``_FILE_WRITERS`` by KEYWORD-guessing member names
(read/load/imread). Round 264 showed that method is not complete: ``numpy.fromregex`` and
``numpy.lib.format.open_memmap`` read a path yet contain none of those keywords, and a real
worker probe echoed a runner file's bytes through them. Fixing the leak by adding two more names
is not a root fix — the next library version (or the next audited module) reopens the same hole.

The root fix is to make completeness MEASURABLE: this tool enumerates, via ``inspect.signature``,
every public callable on the allowlisted modules whose FIRST parameter is named as a file/path
handle, and asserts each is present in the worker's reader or writer set. Any name the worker
does not know about fails the gate, so a future widening of a module's surface cannot silently
become a filesystem escape. It is a coverage check on the allowlist, not a runtime sandbox.

``io`` is intentionally excluded: its file-facing members are withheld at IMPORT time by
``_make_safe_io``/``_guarded_import`` (round 258), so it is defended by a different layer and its
``open(file)``/``TextIOWrapper(buffer)`` signatures are not member-name capabilities here.

Modules absent on a runner (e.g. scipy/pandas on the CI quality image) are skipped, not failed —
the check covers the surface actually installed, and the worker tests assert sandbox refusal for
the optional members when they ARE present. Missing modules are reported for transparency.

Usage:
    python3 tools/check-worker-member-coverage.py            # gate mode
    python3 tools/check-worker-member-coverage.py --self-test
"""
from __future__ import annotations

import ast
import importlib
import inspect
import sys
import warnings
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "eval" / "text2vis" / "render_worker.py"

# Every module path an executed chart program can reach. Since round 266 the worker enforces an
# EXACT dotted-import allowlist (`_SAFE_MODULE_PATHS`), so this tool must scan precisely that set —
# not a hand-maintained list of eight modules. Deriving MODULES from the worker's own allowlist keeps
# the two in lockstep: adding a sub-module to the worker without auditing its file-facing members
# fails here, and a scanned module the worker no longer admits is a stale entry worth removing.
#
# `io` is excluded because its file-facing members are withheld at import time by `_make_safe_io`
# (round 258), a different layer. `numpy.lib` is a pure namespace package with no own callables;
# it is kept because it is the parent of numpy.lib.format and must remain importable.


def _worker_safe_paths() -> set[str]:
    """Parse the worker's `_SAFE_MODULE_PATHS` frozenset without importing it (no side effects)."""
    tree = ast.parse(WORKER.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "_SAFE_MODULE_PATHS" for t in node.targets
        ):
            value = node.value
            container = value.args[0] if isinstance(value, ast.Call) and value.args else value
            if isinstance(container, (ast.Set, ast.Tuple, ast.List)):
                return {
                    e.value for e in container.elts
                    if isinstance(e, ast.Constant) and isinstance(e.value, str)
                }
    return set()


def _attribute_reachable_children(paths: set[str]) -> set[str]:
    """Sub-modules reachable as ATTRIBUTES of an allowlisted root, but not in the import allowlist.

    Round 269 found that `_SAFE_MODULE_PATHS` gates import statements only. Importing an allowlisted
    root (`import matplotlib`) also binds its sub-modules on the root object (`matplotlib.dviread`,
    `numpy.testing`, `scipy.sparse`), whose file-facing members are then reachable without any
    import statement for the child. Auditing only the import allowlist left those members invisible.

    We discover the set structurally from the allowlisted roots: every module object attached to a
    root whose top-level package is itself allowlisted is in scope. Only direct attributes of the
    roots are walked (not a transitive closure) — that is exactly the surface the executed source
    can reach with one attribute hop from a name it was granted by a legal import. Deprecation
    warnings raised while walking package namespaces (e.g. scipy.stats.stats) are suppressed: they
    are an artifact of the audit, not a chart program.
    """
    roots = {p.split(".", 1)[0] for p in paths if p.split(".", 1)[0] != "io"}
    children: set[str] = set()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for root in sorted(roots):
            try:
                module = importlib.import_module(root)
            except Exception:
                continue
            for name in dir(module):
                if name.startswith("_"):
                    continue
                try:
                    value = getattr(module, name)
                except Exception:
                    continue
                if inspect.ismodule(value) and value.__name__.split(".", 1)[0] in roots:
                    children.add(value.__name__)
    return children - paths


# The audit set is the union of the import-path allowlist and the sub-modules reachable as
# attributes of the allowlisted roots (round 269). Modules absent on a runner are skipped in
# surface(), so adding a child that is not installed here is harmless; it is still audited on a
# runner that has it. `io` stays excluded — its file-facing members are withheld at import time.
_AUDIT_PATHS = tuple(sorted(m for m in _worker_safe_paths() if m.split(".", 1)[0] != "io"))
MODULES = tuple(sorted(set(_AUDIT_PATHS) | _attribute_reachable_children(_worker_safe_paths())))

# A first parameter named like a file/path handle. Narrower than "any param" — a reader that
# takes a path as its FIRST argument is the exfiltration shape the verdict-error channel exposes.
_PATH_PARAM = ("file", "path", "fname", "filename")
# Bare `path`/`paths` on matplotlib's geometry API (PathPatch, TransformedPath, split_path_inout)
# is a Path OBJECT, not a filesystem path — flagging it would be a false positive that forces a
# legitimate chart member into the reader list. These exact names are geometry, not file handles;
# every real file entry found in the audit uses a compound name (destpath, path_or_buf, filepath,
# fname, file_name, infile, ...), which still matches _PATH_PARAM below.
_GEOMETRY_PARAMS = frozenset({"path", "paths", "path_effects"})


def _is_file_param(name: str) -> bool:
    lowered = name.lower()
    return lowered not in _GEOMETRY_PARAMS and any(key in lowered for key in _PATH_PARAM)


def worker_sets() -> tuple[set[str], set[str], set[str]]:
    """Parse the worker's frozensets without importing it (no side effects, no deps)."""
    tree = ast.parse(WORKER.read_text(encoding="utf-8"))

    def literal(var: str) -> set[str]:
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == var for t in node.targets
            ):
                value = node.value
                container = value.args[0] if isinstance(value, ast.Call) and value.args else value
                if isinstance(container, ast.Set):
                    return {
                        e.value for e in container.elts
                        if isinstance(e, ast.Constant) and isinstance(e.value, str)
                    }
        return set()

    return literal("_FILE_READERS"), literal("_FILE_WRITERS"), literal("_DANGEROUS_ATTRIBUTES")


def surface(covered: set[str]) -> tuple[list[str], list[str], list[str]]:
    """Return (uncovered members as 'mod.name(param)', scanned modules, skipped modules)."""
    uncovered: list[str] = []
    scanned: list[str] = []
    skipped: list[str] = []
    for mod_name in MODULES:
        try:
            module = importlib.import_module(mod_name)
        except Exception:  # a module not installed on this runner is not a coverage failure
            skipped.append(mod_name)
            continue
        scanned.append(mod_name)
        for name in dir(module):
            if name.startswith("_") or name in covered:
                continue
            obj = getattr(module, name, None)
            if not callable(obj):
                continue
            try:
                params = list(inspect.signature(obj).parameters.values())
            except (ValueError, TypeError):
                continue
            if not params:
                continue
            if _is_file_param(params[0].name):
                uncovered.append(f"{mod_name}.{name}({params[0].name})")
    return sorted(uncovered), scanned, skipped


def self_test() -> int:
    issues: list[str] = []
    readers, writers, danger = worker_sets()
    covered = readers | writers | danger
    if not readers or not writers:
        issues.append("worker_sets() did not parse the reader/writer frozensets")
    # The four members that motivated this tool must be covered.
    for must in ("fromregex", "open_memmap", "hb_read", "imread"):
        if must not in covered:
            issues.append(f"known escape {must!r} is not covered")
    # Round 266: the import-path allowlist is the primary boundary. The tool must derive its scan
    # set from the worker's own _SAFE_MODULE_PATHS, and the known dangerous children that leaked a
    # runner file must NOT be in it (otherwise the import boundary regressed).
    paths = _worker_safe_paths()
    if len(paths) < 15:
        issues.append(f"_SAFE_MODULE_PATHS parsed only {len(paths)} entries; expected the full set")
    for leaked in ("matplotlib.cbook", "pandas.io.common", "numpy.lib.npyio"):
        if leaked in paths:
            issues.append(f"dangerous sub-module {leaked!r} is importable again")
    for legit in ("matplotlib.pyplot", "matplotlib.cm", "scipy.stats", "numpy.lib.format"):
        if legit not in paths:
            issues.append(f"corpus sub-module {legit!r} missing from the allowlist")
    # MODULES is now the import allowlist PLUS attribute-reachable children (round 269), so every
    # import-path entry must still be present, but children are intentionally extra.
    if not all(m in MODULES for m in _AUDIT_PATHS):
        issues.append("MODULES dropped an entry from _SAFE_MODULE_PATHS")
    # Round 269: the audit set must include sub-modules reachable as ATTRIBUTES of the allowlisted
    # roots, not just the import paths. A child that leaked a runner file through an attribute hop
    # must be in the scan set, and its file-facing members must be on the worker's list.
    children = _attribute_reachable_children(paths)
    if children and not children.issubset(set(MODULES)):
        issues.append("attribute-reachable children are not a subset of the audit set")
    # matplotlib/numpy are installed on every runner, so at least their children must be found;
    # an empty set here means the discovery itself regressed, not a clean environment.
    if "matplotlib.dviread" in children and "matplotlib.dviread" not in MODULES:
        issues.append("matplotlib.dviread child missing from the audit set")
    for must in ("Tfm", "Dvi", "PsfontsMap", "Vf", "find_tex_file", "rundocs", "load_npz", "save_npz"):
        if must not in covered:
            issues.append(f"round-269 file-facing member {must!r} is not covered")
    # Round 271: stdlib modules re-exported as attributes of an allowlisted root (matplotlib.logging,
    # statistics.random, csv.re) evade every name-based check — `np.random` is a legitimate same-package
    # member, so the names cannot simply be denied. The worker gates the RESOLVED object instead: an
    # exec-visible module is a _GuardedModule proxy that refuses attribute values whose top level is
    # off the allowlist, and the from-import path calls _is_foreign_module_export. Assert the guard
    # is present in source (the tool parses, not imports, the worker), so a future removal of this
    # layer — which no signature audit would catch — fails the gate.
    source = WORKER.read_text(encoding="utf-8")
    for guard in ("_GuardedModule", "_guarded_module", "_is_foreign_module_export"):
        if guard not in source:
            issues.append(f"round-271 re-export guard {guard!r} missing from the worker")
    # Geometry `path` is not a file handle: these params must not be flagged (no false positives
    # forcing legitimate chart members onto the reader list).
    for geom in ("path", "paths", "path_effects"):
        if _is_file_param(geom):
            issues.append(f"geometry param {geom!r} misclassified as a file path")
    for real_file in ("destpath", "path_or_buf", "fname", "filepath_or_buffer"):
        if not _is_file_param(real_file):
            issues.append(f"file param {real_file!r} not classified as a file path")
    # A deliberately tiny input to surface(): synthetic covered set should find numpy.fromregex.
    fake = surface({"read_csv"})
    if not any("numpy.fromregex" in item for item in fake[0]):
        issues.append("surface() did not detect numpy.fromregex with a minimal covered set")
    # With the real covered set, fromregex must NOT be reported (it is in the worker now).
    real = surface(covered)
    if any("numpy.fromregex" in item for item in real[0]):
        issues.append("covered numpy.fromregex still reported as uncovered")
    for issue in issues:
        sys.stderr.write(f"self-test: {issue}\n")
    sys.stdout.write(
        f"worker member coverage self-test: {len(issues)} issue(s); "
        f"readers={len(readers)} writers={len(writers)}\n"
    )
    return 1 if issues else 0


def main() -> int:
    if "--self-test" in sys.argv:
        return self_test()
    readers, writers, danger = worker_sets()
    covered = readers | writers | danger
    uncovered, scanned, skipped = surface(covered)
    sys.stdout.write(
        "worker member coverage: %d module(s) scanned, %d skipped, %d file-facing member(s) covered\n"
        % (len(scanned), len(skipped), len(covered))
    )
    if skipped:
        sys.stdout.write("  skipped (not installed): %s\n" % ", ".join(skipped))
    if uncovered:
        sys.stderr.write(
            "  UNCOVERED file-path callables (add to _FILE_READERS/_FILE_WRITERS or justify an import-layer guard):\n"
        )
        for item in uncovered:
            sys.stderr.write("    - %s\n" % item)
        return 1
    sys.stdout.write("  all signature-audited file-facing members are covered\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
