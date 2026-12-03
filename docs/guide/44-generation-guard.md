# The generation guard: a real file-IO bypass, found and closed

Round 258 did not buy a number. It found and fixed a security defect in the guard that stands
between untrusted model output and the Python sandbox — the same guard that protects the
generation arm, the current Text2Viz main line at this instrument.

## The defect

`staticAllowlist(code)` is the static check that runs before `exec` in the render worker. Its own
comment states that `io` is admitted only as the in-memory `StringIO`/`BytesIO` helper, and that
"file IO through `io` is not allowed". One regular expression enforced that claim:

```
/io\s*\.\s*(?:open|FileIO|open_code)\b/
```

It matches the attribute form `io.open(...)`. It does not match the same call reached any other
way. Three forms passed the guard and reached `exec` with filesystem access:

| Bypass | What the guard saw | What the program did |
| --- | --- | --- |
| `from io import open as f` | an allowed module (`io`), no `open(` token, no `io.open` | `f("/etc/passwd")` reads a file |
| `from io import FileIO as F` | same | `F("/etc/passwd")` opens a file |
| `getattr(io, "open")("/etc/passwd")` | an allowed module and an unmatched name | runtime lookup returns `open` |

`from io import open_code` and a star import (`from io import *`) passed for the same reason. The
module-level allowlist checks *which module* a line imports, never *which names* a `from` import
binds. A name-based guard is only as strong as its ability to see the name that will be called;
aliasing and reflection both hide it.

This is a defect in the guard's stated invariant, not a hypothetical: the code path it protects
runs LLM-written source moments before `exec`. No committed generated program used any of these
forms, so the fix changes no published reading.

## The fix

`eval/text2vis/generate.ts` now:

1. Checks the **members** of every `from ... import ...` line. For an allowlisted module, each
   imported name (before an `as` alias) is compared against `FORBIDDEN_IO_MEMBERS =
   ['open', 'FileIO', 'open_code']`; a star import is refused whole because it binds every member
   at once. `from io import StringIO as S`, `from matplotlib import pyplot as plt`, and other
   legitimate from-imports remain admitted.
2. Refuses the reflection primitives `getattr`, `setattr`, `delattr`, and `vars` as calls. There is
   no textual `open(` in `getattr(io, "open")`, so only refusing the lookup itself closes that door.

Both refusals carry a named reason, consistent with the rest of the guard: an unparseable or
refused reply becomes a `skip` row in the report, not a thrown exception. The in-memory data helper
LIDA's generator actually uses — `pd.read_csv(io.StringIO(raw))` — is unchanged and still admitted.

## Verification

Eight red-first tests were written against the current guard and failed before the fix: the three
aliased/star import forms, `open_code`, and the four reflection primitives. After the fix all 59
tests in `test/text2vis-generate.test.ts` pass, including a regression test that keeps legitimate
from-imports admitted. A direct probe of the nine bypass/legitimate cases confirms every bypass is
now refused with a named reason and every legitimate form still passes. The committed r254 artifact
is unchanged and `bench:text2vis:generation-readout` reprints the same 8.10 / 7.37 readings — no
dispatch, no re-measurement, ¥0. Four-dimension coverage of `generate.ts` rose to
97.06 / 97.06 / 100 / 96.55; the ledger holds 164 files at target.

## Why this is the round's work

Every training-free Text2Viz lever on this instrument is already priced and sub-MDE: the prompt
ablation has an empty minimum mechanism set (round 256) and even a perfect execution-feedback repair
is bounded at +0.70, below the 2.0-point MDE (round 257). A paid re-test is cost-blocked by that
arithmetic. The highest-value zero-cost work is to make the winning mechanism's guard correct — a
real bug, fixed with evidence, without spending money or moving a leaderboard.
