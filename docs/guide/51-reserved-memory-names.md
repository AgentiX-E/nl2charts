# Guide 51 — Why `io`, `StringIO` and `BytesIO` are reserved names in the chart sandbox

## The gap this guide closes

The Text2Viz generation arm executes a model-written Python chart program in a restricted worker
(`eval/text2vis/render_worker.py`). Since rounds 260–264, a file reader is admitted only as the
callee of a call whose first argument is an in-memory buffer:

```python
np.loadtxt(io.StringIO("1 2\n3 4"))     # admitted — bytes come from the program
np.loadtxt("/runner/secret.txt")        # refused — bytes would come from the runner's disk
```

The worker decides "in-memory buffer" in the AST by the **spelling** of the first argument's
callee: `_is_memory_buffer` returns true when that call's func is named `StringIO` or `BytesIO`.
That is only sound if, at runtime, the name still denotes the real in-memory class.

Round 265's audit proved it does not have to. A program can rebind the name and keep the spelling:

```python
import numpy as np
StringIO = lambda: "/runner/secret.txt"   # rebind the name
v = np.loadtxt(StringIO(), dtype=str)     # spelling still says "in-memory"...
raise RuntimeError("LEAK:" + repr(v))     # ...but the reader read a real file
```

A real-worker probe with a random token confirmed the bytes landed in the verdict error. The same
worked with `BytesIO = ...`, `io.StringIO = ...`, a walrus `StringIO := ...`, and a function
parameter that shadows the name. This is the same class of problem round 262 found one layer up:
**a static spelling check is only as strong as the binding it assumes**.

## The fix — two layers, one invariant

The invariant is simple: `io`, `StringIO` and `BytesIO` are reserved. Only an import may bind them
to the real in-memory helpers; nothing else may redefine them.

1. **Runtime layer — frozen io facade.** `_FrozenIOModule` overrides `__setattr__`/`__delattr__`
   so `io.StringIO = ...` and `del io.StringIO` fail inside `exec`. The scrubbed `io` module the
   program receives cannot be rewritten from the outside.

2. **Static layer — reserved-name check.** Before `exec`, `_reject_reserved_io_bindings` walks the
   AST once and refuses any binding of the three names in **every** binding shape: assignment or
   deletion, annotated assignment, walrus, `for`/comprehension target, `with`/`except` target,
   function or lambda parameter, class name, `global`/`nonlocal`, and attribute writes. It is one
   positive check over all shapes, not a list of the forms a probe happened to try — the r262
   lesson was that enumerating binding forms is never closed.

The two sanctioned forms still work:

```python
import io
np.loadtxt(io.StringIO("1 2\n3 4"))      # direct — admitted

from io import StringIO
np.loadtxt(StringIO("1 2\n3 4"))         # from-import — admitted
```

An alias that rebinds a reserved name to a foreign object is refused: `import numpy as io`,
`from numpy import loadtxt as StringIO`. An alias on a real io member (`from io import StringIO as
S`) is accepted as an import, though note the separate, documented boundary below.

## Honest boundaries

- **The buffer call must still be inline.** `_is_memory_buffer` recognises `StringIO(...)` written
  in place; `b = io.StringIO(...); np.loadtxt(b)` is refused. Widening this would require tracking
  aliases at the call site, which round 262 proved unsound. The corpus and LIDA's generator emit
  the inline form, so no published reading changes.
- **An `as` alias of the buffer is not itself recognised as a buffer spelling.** `from io import
  StringIO as S; np.loadtxt(S(...))` is refused by the reference-site check even though `S` holds a
  real `StringIO`. It is safe (a reserved name cannot be rebound to a path), just not admitted. No
  corpus program uses this form.

## Running the check

```bash
npx vitest run test/text2vis-worker-sandbox.test.ts
python3 eval/text2vis/render_worker.py --self-test
```

Three red-first tests inject the real worker and fail before the fix on the live `StringIO = ...`
leak; they also pin both legitimate memory-buffer forms and the LIDA embedded-CSV parse. The
self-test matrix stays 3 admitted / 13 refused. The signature-surface gate from guide 50 is
unchanged and still runs on every `gate:all` and CI push.
