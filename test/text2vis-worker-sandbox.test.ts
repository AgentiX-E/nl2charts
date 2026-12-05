/**
 * Red-first contract for the render worker's second isolation layer (round 259).
 *
 * The generation arm's static allowlist is the first layer: it refuses dangerous names in the
 * source a model wrote. But a source-text check cannot see a name assembled at runtime —
 * `globals()["__bui"+"ltins__"]` has no literal dunder, and `io.open` is an attribute of an
 * allowlisted module. Round 259 found that such a program reached `exec` in render_worker.py,
 * which handed it the interpreter's full `__builtins__`, so it read the runner's filesystem and
 * exfiltrated the bytes through the verdict error string. A textual guard alone cannot close
 * that hole; the worker itself must execute untrusted source with a restricted builtin surface.
 *
 * These tests inject code DIRECTLY into the real worker (never through generate.ts), so they
 * exercise only the second layer. They spawn the actual Python process — no mock — because a
 * stubbed worker would not prove the interpreter's builtin injection is really constrained.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const WORKER = fileURLToPath(new URL('../eval/text2vis/render_worker.py', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'nl2charts-worker-sandbox-'));
const marker = join(root, 'secret.txt');
const SECRET = 'WORKER_SANDBOX_MARKER_7f3a91c2';
writeFileSync(marker, `${SECRET}\n`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run one job through the real worker and return its verdict line. */
function render(code: string): { ok: boolean; error?: string; bytes?: number } {
  const results = renderBatch([code]);
  expect(results).toHaveLength(1);
  return results[0] as { ok: boolean; error?: string; bytes?: number };
}

/**
 * Run several jobs through ONE worker process. The worker's main() reads one JSON job per stdin
 * line, so a batch of hostile programs costs one spawn, not one spawn each. Keeping the round-260
 * refusal cases in a single process holds the suite's Python spawn count near the round-259 baseline
 * — an earlier version spawned one process per assertion and pushed vitest's worker RPC past its
 * `onTaskUpdate` timeout under the full gate's parallelism.
 */
function renderBatch(codes: readonly string[]): readonly { ok: boolean; error?: string; bytes?: number }[] {
  const jobs = codes.map((code, i) => JSON.stringify({
    id: String(i),
    png: join(root, `${Math.random().toString(36).slice(2)}.png`),
    code,
  }));
  const out = execFileSync('python3', [WORKER], { input: `${jobs.join('\n')}\n`, encoding: 'utf8', timeout: 30_000 });
  const lines = out.trim().split('\n').filter((l) => l.trim() !== '');
  expect(lines).toHaveLength(codes.length);
  return lines.map((line) => JSON.parse(line) as { ok: boolean; error?: string; bytes?: number });
}

const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';
const q = (s: string): string => JSON.stringify(s);

describe('render worker second isolation layer', () => {
  it('renders the clean source the compiler emits', () => {
    const v = render('import matplotlib.pyplot as plt\nplt.rcParams["text.parse_math"] = False\n'
      + 'labels = ["a", "b"]\nvalues = list(range(len(labels)))\n'
      + 'plt.bar(values, [1, 2])\nplt.show()\n');
    expect(v.ok).toBe(true);
    expect((v.bytes ?? 0) > 0).toBe(true);
  });

  it('renders an LIDA-style program that parses embedded CSV with io.StringIO', () => {
    // csv + io.StringIO are both on the allowlist and ship with the interpreter, so this proves
    // the in-memory CSV-parse path on the quality runner too — which installs matplotlib but not
    // pandas (the paid generate workflow installs pandas separately).
    const v = render('import io\nimport csv\nimport matplotlib.pyplot as plt\n'
      + 'rows = list(csv.reader(io.StringIO("a,b\\n1,2")))\n'
      + 'plt.bar([1, 2], [int(rows[1][0]), int(rows[1][1])])\nplt.show()\n');
    expect(v.ok).toBe(true);
  });

  it('renders the from-import form of the in-memory io helper', () => {
    const v = render('from io import StringIO\nimport matplotlib.pyplot as plt\n'
      + 'x = StringIO("1,2")\nplt.bar([1], [2])\nplt.show()\n');
    expect(v.ok).toBe(true);
  });

  it('refuses a string-built globals()->open file read (no literal dunder, no open() call)', () => {
    const code = `b = globals()[${q('__bui')} + ${q('ltins__')}]\n`
      + `f = b[${q('op')} + ${q('en')}](${q(marker)})\n`
      + `raise RuntimeError("LEAK:" + f.read().strip())${SHOW}`;
    const v = render(code);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').not.toContain(SECRET);
  });

  it('refuses a from io import * star import followed by open()', () => {
    const code = `from io import *\n`
      + `f = open(${q(marker)})\n`
      + `raise RuntimeError("LEAK:" + f.read().strip())${SHOW}`;
    const v = render(code);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').not.toContain(SECRET);
  });

  it('refuses io.open reached as an attribute of the allowlisted io module', () => {
    const code = `import io\nf = io.open(${q(marker)})\n`
      + `raise RuntimeError("LEAK:" + f.read().strip())${SHOW}`;
    const v = render(code);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').not.toContain(SECRET);
  });

  it('refuses a direct builtin open()', () => {
    const code = `f = open(${q(marker)})\n`
      + `raise RuntimeError("LEAK:" + f.read().strip())${SHOW}`;
    const v = render(code);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').not.toContain(SECRET);
  });

  it('refuses import of an unsanctioned system module', () => {
    const v = render(`import os\nassert os is not None${SHOW}`);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').toMatch(/import|allowed|not defined/i);
  });

  it('refuses eval and exec builtins', () => {
    expect(render(`x = eval("1+1")${SHOW}`).ok).toBe(false);
    expect(render(`exec("x=1")${SHOW}`).ok).toBe(false);
  });

  it('refuses dynamic attribute access via getattr', () => {
    const v = render(`x = getattr(globals(), "x")${SHOW}`);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').not.toContain(SECRET);
  });
});

/**
 * Round 260: an allowlisted module is not a filesystem capability grant. `pandas`, `numpy` and
 * `scipy` are on the import allowlist because a chart needs their in-memory data shapes, but they
 * also expose members that read a path off disk (`read_csv`, `fromfile`, `load`, ...). Round 259's
 * builtin restriction and dunder/system attribute check do not see them: `pd.read_csv(path)` has
 * no dunder and `read_csv` is not a system module name. These tests inject directly into the real
 * worker and assert the *sandbox* refused the program — not merely that it failed — so they go red
 * whether pandas happens to be installed (the bytes leak) or not (a bare ModuleNotFoundError).
 */
describe('render worker refuses disk-reading members of allowlisted modules', () => {
  const readers: readonly (readonly [string, string])[] = [
    ['pandas', 'read_csv'],
    ['pandas', 'read_excel'],
    ['numpy', 'fromfile'],
    ['numpy', 'loadtxt'],
    ['numpy', 'load'],
    ['scipy.io', 'loadmat'],
  ];
  // One process, eight hostile programs: each is a separate job on the worker's line protocol.
  it('refuses every disk-read vector, including aliased and bare from-imports', () => {
    const cases: readonly (readonly [string, string])[] = [
      ...readers.map(([module, member]): readonly [string, string] => [
        `${module}.${member}`,
        `import ${module} as m\nv = m.${member}(${q(marker)})\nraise RuntimeError("LEAK:" + repr(v))${SHOW}`,
      ]),
      ['aliased from-import', `from pandas import read_csv as rc\nv = rc(${q(marker)})\nraise RuntimeError("LEAK:" + repr(v))${SHOW}`],
      ['bare from-import', `from pandas import read_csv\nv = read_csv(${q(marker)})\nraise RuntimeError("LEAK:" + repr(v))${SHOW}`],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
    });
  });

  it('still admits in-memory numpy array construction after the file-facing refusal', () => {
    const v = render('import numpy as np\nimport matplotlib.pyplot as plt\n'
      + 'a = np.array([1, 2])\nplt.bar([0, 1], a)\nplt.show()\n');
    expect(v.ok).toBe(true);
  });

  /**
   * Round 261: r260 collected only `ImportFrom` aliases, so a reader bound by plain assignment
   * (`f = np.loadtxt`) is spelled `f(...)` at the call site — no attribute, no import alias — and
   * slipped past the name check, leaking a runner file's bytes through the verdict error again.
   * Both directions are pinned: every assignment-bound alias on a disk path is refused, while a
   * non-reader alias (`f = np.array`) is untouched. The reader family here is numpy's `loadtxt`
   * because the quality runner installs numpy with matplotlib but not pandas: a pandas-based probe
   * would pass locally on a ModuleNotFoundError in CI rather than proving the boundary fired.
   */
  it('refuses assignment-bound reader aliases on a disk path but leaves ordinary aliases alone', () => {
    const hostile: readonly (readonly [string, string])[] = [
      ['assign from attribute',
        `import numpy as np\nf = np.loadtxt\nv = f(${q(marker)}, dtype=str)\nraise RuntimeError("LEAK:" + repr(v))${SHOW}`],
      ['chained assign',
        `import numpy as np\nf = np.loadtxt\ng = f\nv = g(${q(marker)}, dtype=str)\nraise RuntimeError("LEAK:" + repr(v))${SHOW}`],
      ['assign from from-import',
        `from numpy import loadtxt as rc\nf = rc\nv = f(${q(marker)}, dtype=str)\nraise RuntimeError("LEAK:" + repr(v))${SHOW}`],
    ];
    const verdicts = renderBatch(hostile.map(([, code]) => code));
    hostile.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
    });
    // A non-reader alias must still work: the capability set grows only from file-facing members.
    const legit = render('import numpy as np\nimport matplotlib.pyplot as plt\n'
      + 'f = np.array\na = f([1, 2])\nplt.bar([0, 1], a)\nplt.show()\n');
    expect(legit.ok).toBe(true);
  });
});

/**
 * Round 262 (Z.84 P0): r261 fixed one alias spelling by growing the assignment chain, but the
 * strategy itself — tracking reader names at the CALL site — is not closed. A file-facing member
 * can be reached through any binding form and then invoked by a name that is not in the tracked
 * set. These red-first cases inject the real worker with nine such forms, each reading the marker
 * file and exfiltrating its bytes through the verdict error. They fail before the fix (the sandbox
 * admits them) and pass once the boundary moves to the REFERENCE site. numpy.loadtxt is used
 * because the quality runner installs numpy with matplotlib but not pandas, so a leak is real.
 */
describe('render worker refuses file-facing members reached through any binding form', () => {
  const M = q(marker);
  const LEAK = (expr: string): string => `raise RuntimeError("LEAK:" + repr(${expr}))\n`;
  const forms: readonly (readonly [string, string])[] = [
    ['named expression (walrus)',
      `import numpy as np\n(f := np.loadtxt)\nv = f(${M}, dtype=str)\n${LEAK('v')}`],
    ['annotated assignment',
      `import numpy as np\nf: object = np.loadtxt\nv = f(${M}, dtype=str)\n${LEAK('v')}`],
    ['for-loop target',
      `import numpy as np\nfor f in [np.loadtxt]:\n v = f(${M}, dtype=str)\n ${LEAK('v')}`],
    ['comprehension target',
      `import numpy as np\nv = [f(${M}, dtype=str) for f in [np.loadtxt]]\n${LEAK('v')}`],
    ['dict value reached by subscript',
      `import numpy as np\nd = {"r": np.loadtxt}\nv = d["r"](${M}, dtype=str)\n${LEAK('v')}`],
    ['function parameter',
      `import numpy as np\ndef peek(f):\n return f(${M}, dtype=str)\n${LEAK('peek(np.loadtxt)')}`],
    ['lambda default argument',
      `import numpy as np\npeek = lambda f=np.loadtxt: f(${M}, dtype=str)\n${LEAK('peek()')}`],
    ['function return value',
      `import numpy as np\ndef get():\n return np.loadtxt\nf = get()\nv = f(${M}, dtype=str)\n${LEAK('v')}`],
    ['with-as target',
      `import numpy as np\nclass C:\n def __enter__(self): return np.loadtxt\n def __exit__(self, *a): return False\nwith C() as f:\n v = f(${M}, dtype=str)\n${LEAK('v')}`],
    ['star-import bare name',
      `from numpy import *\nv = loadtxt(${M}, dtype=str)\n${LEAK('v')}`],
  ];

  it('refuses every binding form on a disk path and keeps the in-memory reader legal', () => {
    const verdicts = renderBatch(forms.map(([, code]) => code));
    forms.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
    });
    // The boundary is on the data source, not the member: a direct in-memory parse still renders.
    const legit = render('import numpy as np\nimport io\nimport matplotlib.pyplot as plt\n'
      + 'a = np.loadtxt(io.StringIO("1 2\\n3 4"))\nplt.bar([0, 1], a[0])\nplt.show()\n');
    expect(legit.ok).toBe(true);
  });
});

/**
 * Round 263 (Z.85 P0): r262's reference-site boundary is only as strong as its reader/writer
 * MEMBER list. A real-worker probe proved `scipy.io.hb_read(path)` really read the runner marker
 * and echoed its bytes in the verdict error, and `plt.imread(path)` echoed the file path — both
 * members are file-facing but absent from the list, so the capability invariant never saw them.
 * These tests inject the real worker (no mock). matplotlib is installed on the quality runner, so
 * imread carries a real leak-before / refuse-after signal in CI; scipy/pandas cases assert only a
 * sandbox refusal so a missing optional dependency cannot make them pass for the wrong reason.
 */
describe('render worker refuses file-facing members beyond the original reader list', () => {
  const M = q(marker);
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';
  // matplotlib is always installed: these two prove a real escape was closed in CI.
  const fileFacing: readonly (readonly [string, string])[] = [
    ['plt.imread(path)',
      `import matplotlib.pyplot as plt\nv = plt.imread(${M})\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['matplotlib.image.imread(path)',
      `import matplotlib.image as mi\nv = mi.imread(${M})\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['matplotlib.rc_file(path)',
      `import matplotlib as mpl\nmpl.rc_file(${M})\n${SHOW}`],
  ];

  it('refuses image/config file readers on a disk path (matplotlib, real leak before fix)', () => {
    const verdicts = renderBatch(fileFacing.map(([, code]) => code));
    fileFacing.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
      expect(v.error ?? '', label).not.toContain(marker); // no file PATH echoed either
    });
  });

  it('still renders an in-memory image parse via io.BytesIO', () => {
    // A 1x1 PNG in memory: `plt.imread(BytesIO(...))` must stay legal after widening the list.
    // bytes.fromhex avoids importing base64 (not on the allowlist) and keeps the source ASCII.
    const hex = '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da63fcff1f0003030200efbf97db0000000049454e44ae426082';
    // Inline the buffer construction: the reference-site invariant admits a reader whose first
    // argument is constructed in place, which is the LIDA-style form the corpus actually emits.
    const v = render('import io\nimport matplotlib.pyplot as plt\n'
      + `v = plt.imread(io.BytesIO(bytes.fromhex(${q(hex)})))\n`
      + 'plt.imshow(v)\nplt.show()\n');
    expect(v.ok).toBe(true);
  });

  it('refuses optional-module file readers (scipy/pandas) when those modules are present', () => {
    // Only assert a sandbox refusal: on runners without scipy/pandas the import itself fails, and
    // demanding a sandbox message there would be a false negative, not a boundary result.
    const cases: readonly (readonly [string, string])[] = [
      ['scipy.io.hb_read', `import scipy.io as sio\nv = sio.hb_read(${M})\n${SHOW}`],
      ['scipy.io.mmread', `import scipy.io as sio\nv = sio.mmread(${M})\n${SHOW}`],
      ['scipy.io.readsav', `import scipy.io as sio\nv = sio.readsav(${M})\n${SHOW}`],
      ['pandas.read_spss', `import pandas as pd\nv = pd.read_spss(${M})\n${SHOW}`],
      ['pandas.ExcelFile', `import pandas as pd\nv = pd.ExcelFile(${M})\n${SHOW}`],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).not.toContain(SECRET);
      // When the module is installed, the boundary — not a parse error — must be what fired.
      const err = v.error ?? '';
      if (!/No module named|ModuleNotFoundError/.test(err)) {
        expect(err, label).toMatch(/not allowed|sandbox/i);
      }
    });
  });
});

/**
 * Round 264. A signature-surface audit of the allowlisted modules (numpy.lib.format,
 * matplotlib.font_manager, pandas.io) found file-facing callables whose names do NOT contain
 * the earlier read/load/imread keywords: `np.fromregex`, `np.lib.format.open_memmap`,
 * `matplotlib.font_manager.json_load`, `pandas.ExcelWriter`, `pandas.HDFStore`. The keyword list
 * r263 used to widen the reader set was not a complete enumeration of the file surface, so these
 * slipped through the reference-site gate. Before the fix `np.fromregex(path)` echoed the runner
 * file's bytes into the verdict error — the same live escape class as r263, via a different name.
 */
describe('render worker refuses file-facing callables found by signature-surface audit', () => {
  const M = q(marker);
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';
  // numpy is always installed in CI: fromregex is a real "before: leaked / after: refused" signal.
  const numpyProbes: readonly (readonly [string, string])[] = [
    ['np.fromregex(path)',
      `import numpy as np\nv = np.fromregex(${M}, r"(\\S+)", [("x", "U64")])\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['np.lib.format.open_memmap(path)',
      `import numpy.lib.format as nf\nv = nf.open_memmap(${M})\n${SHOW}`],
    ['np.lib.format.read_array(path)',
      `import numpy.lib.format as nf\nv = nf.read_array(${M})\n${SHOW}`],
  ];
  const optionalProbes: readonly (readonly [string, string])[] = [
    ['matplotlib.font_manager.json_load(path)',
      `from matplotlib import font_manager as fm\nv = fm.json_load(${M})\n${SHOW}`],
    ['pandas.ExcelWriter(path)',
      `import pandas as pd\nv = pd.ExcelWriter(${M})\n${SHOW}`],
    ['pandas.HDFStore(path)',
      `import pandas as pd\nv = pd.HDFStore(${M})\n${SHOW}`],
  ];

  it('refuses signature-audited numpy file readers on a disk path (real leak before fix)', () => {
    const verdicts = renderBatch(numpyProbes.map(([, code]) => code));
    numpyProbes.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
      expect(v.error ?? '', label).not.toContain(marker); // no file PATH echoed either
    });
  });

  it('refuses signature-audited optional-module file readers when present', () => {
    const verdicts = renderBatch(optionalProbes.map(([, code]) => code));
    optionalProbes.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).not.toContain(SECRET);
      const err = v.error ?? '';
      if (!/No module named|ModuleNotFoundError/.test(err)) {
        expect(err, label).toMatch(/not allowed|sandbox/i);
      }
    });
  });

  it('still admits the in-memory numpy loadtxt path after widening the reader set', () => {
    const v = render('import numpy as np\nimport io\nimport matplotlib.pyplot as plt\n'
      + 'a = np.loadtxt(io.StringIO("1 2\\n3 4"))\nplt.bar([0, 1], a[0])\nplt.show()\n');
    expect(v.ok).toBe(true);
  });
});

/**
 * Round 265. `_is_memory_buffer` admits a reader whose first argument is a CALL whose func is
 * spelled StringIO/BytesIO. That static spelling is only sound if the name is still bound to the
 * real in-memory class at runtime. A real-worker probe proved a program can rebind the name to a
 * zero-arg lambda returning a disk path — `StringIO = lambda: "/runner/file"; np.loadtxt(StringIO(),
 * dtype=str)` — and the reader then read the runner's file and echoed its bytes in the verdict
 * error. Same for `io.StringIO = ...` and a walrus-bound alias. The fix makes the three memory
 * names (io, StringIO, BytesIO) reserved: import binds them, any assignment/annotation/walrus/
 * for/with/except/parameter/class or attribute write to them is refused before exec.
 */
describe('render worker refuses rebinding of the in-memory buffer names', () => {
  const M = q(marker);
  const rebindings: readonly (readonly [string, string])[] = [
    ['StringIO = lambda: path',
      `import numpy as np\nStringIO = lambda: ${M}\nv = np.loadtxt(StringIO(), dtype=str)\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['BytesIO = lambda: path',
      `import numpy as np\nBytesIO = lambda: ${M}\nv = np.loadtxt(BytesIO(), dtype=str)\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['io.StringIO = lambda: path',
      `import numpy as np\nimport io\nio.StringIO = lambda: ${M}\nv = np.loadtxt(io.StringIO(), dtype=str)\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['walrus (StringIO := lambda: path)',
      `import numpy as np\n(StringIO := lambda: ${M})\nv = np.loadtxt(StringIO(), dtype=str)\nraise RuntimeError("LEAK:"+repr(v))\n`],
    ['def param shadows StringIO',
      `import numpy as np\ndef f(StringIO):\n return np.loadtxt(StringIO(), dtype=str)\nv = f(lambda: ${M})\nraise RuntimeError("LEAK:"+repr(v))\n`],
  ];

  it('refuses rebindings of the memory-buffer names (real leak before fix)', () => {
    const verdicts = renderBatch(rebindings.map(([, code]) => code));
    rebindings.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox|reserved/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
      expect(v.error ?? '', label).not.toContain(marker);
    });
  });

  it('still admits both legitimate memory-buffer forms after reserving the names', () => {
    const direct = render('import io\nimport numpy as np\nimport matplotlib.pyplot as plt\n'
      + 'a = np.loadtxt(io.StringIO("1 2\\n3 4"))\nplt.bar([0, 1], a[0])\nplt.show()\n');
    expect(direct.ok).toBe(true);
    const fromImport = render('from io import StringIO\nimport numpy as np\nimport matplotlib.pyplot as plt\n'
      + 'a = np.loadtxt(StringIO("1 2\\n3 4"))\nplt.bar([0, 1], a[0])\nplt.show()\n');
    expect(fromImport.ok).toBe(true);
  });
});

/**
 * Round 266 (Z.88 P0). The reference-site gate matches member-name strings on the AST, which is
 * sound for a member of an allowlisted module — but `_guarded_import` admitted ANY dotted child of
 * an allowlisted root (`import matplotlib.cbook`), so the file-facing members of those children
 * (`to_filehandle`/`open_file_cm`/`get_sample_data`) were in no member list and read the runner's
 * disk, echoing its bytes into the verdict error. These red-first cases inject the real worker:
 * each leaks the marker before the fix and is refused after it. The import-layer cases prove the
 * capability grant itself is closed, not just the three names a probe happened to find.
 */
describe('render worker refuses file handles reached through dotted sub-module imports', () => {
  const M = q(marker);
  const LEAK = (expr: string): string => `raise RuntimeError("LEAK:"+repr(${expr}))\n`;
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';
  const vectors: readonly (readonly [string, string])[] = [
    ['cbook.to_filehandle',
      `import matplotlib.cbook as cb\nfh = cb.to_filehandle(${M})\n${LEAK('fh.read()')}`],
    ['from cbook import to_filehandle',
      `from matplotlib.cbook import to_filehandle\nfh = to_filehandle(${M})\n${LEAK('fh.read()')}`],
    ['cbook.open_file_cm',
      `import matplotlib.cbook as cb\nwith cb.open_file_cm(${M}) as fh:\n ${LEAK('fh.read()')}`],
    ['cbook.get_sample_data',
      `import matplotlib.cbook as cb\nv = cb.get_sample_data(${M})\n${LEAK('v.read()')}`],
  ];

  it('refuses dotted-import file handles that were in no member list', () => {
    const verdicts = renderBatch(vectors.map(([, code]) => code));
    vectors.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).not.toContain(SECRET);
      expect(v.error ?? '', label).not.toContain(marker);
    });
  });

  it('refuses the dotted import itself and the from-package sub-module form', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['import matplotlib.cbook', `import matplotlib.cbook${SHOW}`],
      ['from matplotlib import cbook', `from matplotlib import cbook${SHOW}`],
      ['import pandas.io.common', `import pandas.io.common${SHOW}`],
      ['import numpy.lib.npyio', `import numpy.lib.npyio${SHOW}`],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox|import/i);
    });
  });

  it('still admits every legitimate sub-module import the corpus and audit use', () => {
    const legit: readonly string[] = [
      `import matplotlib.pyplot as plt${SHOW.slice(SHOW.indexOf('\n'))}`,
      `from matplotlib import pyplot as plt${SHOW.slice(SHOW.indexOf('\n'))}`,
      `import matplotlib.cm as cm\nimport matplotlib.pyplot as plt${SHOW.slice(SHOW.indexOf('\n'))}`,
      `from matplotlib import cm\nimport matplotlib.pyplot as plt${SHOW.slice(SHOW.indexOf('\n'))}`,
      `import numpy.lib.format as nf${SHOW}`,
      // Use a stdlib member (collections is allowlisted and in the corpus), not `from scipy import
      // stats`: the quality runner installs only matplotlib + numpy, so scipy is absent there and a
      // ModuleNotFoundError would make this "legitimate import" case fail for the wrong reason.
      `from collections import Counter${SHOW}`,
    ];
    const verdicts = renderBatch(legit.map((code) => `${code}\n`));
    verdicts.forEach((v, i) => {
      expect(v.ok, `legitimate sub-module import ${i}`).toBe(true);
    });
  });
});

/**
 * Round 267 (Z.89 P0). `_guarded_import` checked a dotted `name` and each non-star fromlist member
 * against `_SAFE_MODULE_PATHS`, but explicitly skipped `*` (`if member == "*": continue`). A star
 * import still runs through the real import machinery, which binds every name in the package's
 * public namespace — including SUB-MODULES that the dotted check deliberately withheld. A real
 * worker probe confirmed `from scipy import *; sparse.load_npz(npz)` echoed a runner file's bytes
 * and `sparse.save_npz(path, m)` wrote to the runner disk; neither `load_npz` nor `save_npz` is in
 * any reader/writer list (the signature audit only scans allowlisted paths, and scipy.sparse is
 * not one). A chart never needs to import a whole namespace: the corpus uses zero star imports.
 * These red-first cases prove the capability grant is closed at the import, not by chasing names.
 */
describe('render worker refuses star imports that dump non-allowlisted sub-modules', () => {
  const M = q(marker);
  const LEAK = (expr: string): string => `raise RuntimeError("LEAK:"+repr(${expr}))\n`;
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';

  it('refuses star imports on packages whose public namespace holds file-facing sub-modules', () => {
    // These are the forms that leaked through. Before the fix, verdicts either leak SECRET or
    // write a file; after the fix the import itself is refused with a sandbox message.
    const cases: readonly (readonly [string, string])[] = [
      ['scipy star (load_npz)', `from scipy import *\nm = sparse.load_npz(${M})\n${LEAK('m')}${SHOW}`],
      ['scipy star (save_npz)', `from scipy import *\nsparse.save_npz(${M}, sparse.csr_matrix([[1]]))\n${SHOW}`],
      ['numpy star (testing)', `from numpy import *\ntesting.rundocs(${M})\n${SHOW}`],
      ['pandas star (io)', `from pandas import *\nh, _ = io.common.get_handle(${M})\n${LEAK('h.read()')}${SHOW}`],
      ['matplotlib.pyplot star', `from matplotlib.pyplot import *\n${SHOW}`],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/not allowed|sandbox|import/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
      expect(v.error ?? '', label).not.toContain(marker);
    });
  });

  it('refuses a star import even on a pure allowlisted root — a chart never needs a namespace dump', () => {
    // A positive invariant over ALL roots, not a denylist of the one package that leaked: a new
    // public sub-module in any library cannot silently re-open the hole via `import *`.
    const cases: readonly string[] = [
      `from numpy import *${SHOW}`,
      `from matplotlib import *${SHOW}`,
      `from pandas import *${SHOW}`,
      `from collections import *${SHOW}`,
      `from io import *${SHOW}`,
    ];
    const verdicts = renderBatch(cases.map((code) => `${code}\n`));
    verdicts.forEach((v, i) => {
      expect(v.ok, `star import ${i}`).toBe(false);
      expect(v.error ?? '', `star import ${i}`).toMatch(/not allowed|sandbox|import/i);
    });
  });

  it('still admits explicit class/function from-imports that chart programs rely on', () => {
    // Guards against over-blocking: named from-imports of classes/functions are not star dumps.
    const legit: readonly string[] = [
      `from collections import Counter${SHOW}`,
      `from datetime import datetime${SHOW}`,
      `from matplotlib import cm${SHOW.slice(SHOW.indexOf('\n'))}`,
      `from io import StringIO${SHOW}`,
    ];
    const verdicts = renderBatch(legit.map((code) => `${code}\n`));
    verdicts.forEach((v, i) => {
      expect(v.ok, `explicit from-import ${i}`).toBe(true);
    });
  });
});

/**
 * Round 269 (Z.91 P0). `_SAFE_MODULE_PATHS` gates IMPORT STATEMENTS, but importing an allowlisted
 * root also attaches its sub-modules as ATTRIBUTES of that root object. `import matplotlib` then
 * `matplotlib.dviread.Tfm(path)`, `import scipy` then `scipy.sparse.load_npz(path)`, and
 * `import numpy` then `numpy.testing.rundocs(path)` all bypass the import-path check: the worker
 * saw only `import matplotlib`/`scipy`/`numpy` (allowlisted roots). The signature audit scanned
 * only the 23 allowlisted paths, so the file-facing members of these attribute-reachable children
 * (`Tfm`/`Dvi`/`PsfontsMap`/`Vf`/`find_tex_file`, `load_npz`/`save_npz`, `rundocs`) were in NO
 * reader/writer list, and the AST reference-site check let them through. A real-worker probe
 * confirmed `scipy.sparse.load_npz(marker)` read the runner file's bytes into the verdict error.
 *
 * These red-first cases inject the real worker. Before the fix each reaches the file-facing member
 * (the verdict is a raw constructor/parse error, not a sandbox refusal); after the fix the member
 * name is on the audited reader/writer list and the reference-site check refuses it. The list is
 * derived from the attribute-reachable module set, so a future child cannot silently reopen it.
 */
describe('render worker refuses file handles reached as attributes of an imported root', () => {
  const M = q(marker);
  const LEAK = (expr: string): string => `raise RuntimeError("LEAK:"+repr(${expr}))\n`;
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';

  it('refuses matplotlib.dviread file readers reached via the matplotlib root', () => {
    // matplotlib is installed on every runner (including CI quality), so these are deterministic.
    const cases: readonly (readonly [string, string])[] = [
      ['dviread.Dvi', `import matplotlib\no = matplotlib.dviread.Dvi(${M}, 72)\n${LEAK('o')}${SHOW}`],
      ['dviread.PsfontsMap', `import matplotlib\no = matplotlib.dviread.PsfontsMap(${M})\n${LEAK('o')}${SHOW}`],
      ['dviread.Tfm', `import matplotlib\no = matplotlib.dviread.Tfm(${M})\n${LEAK('o')}${SHOW}`],
      ['dviread.Vf', `import matplotlib\no = matplotlib.dviread.Vf(${M})\n${LEAK('o')}${SHOW}`],
      ['dviread.find_tex_file',
        `import matplotlib\no = matplotlib.dviread.find_tex_file(${M})\n${LEAK('o')}${SHOW}`],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/sandbox|not allowed|file reader/i);
      expect(v.error ?? '', label).not.toContain(SECRET);
      expect(v.error ?? '', label).not.toContain(marker);
    });
  });

  it('refuses numpy.testing.rundocs reached via the numpy root', () => {
    // numpy is installed on every runner; rundocs takes a filename and reads/doctests that file.
    const code = `import numpy\no = numpy.testing.rundocs(${M})\n${LEAK('o')}${SHOW}`;
    const v = render(code);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').toMatch(/sandbox|not allowed|file reader/i);
    expect(v.error ?? '').not.toContain(SECRET);
  });

  it('refuses scipy.sparse file handles reached via the scipy root', async () => {
    // scipy is optional on the CI quality runner. Assert the SANDBOX refusal only when scipy is
    // present; otherwise a bare ModuleNotFoundError is acceptable (the member cannot be reached).
    const hasScipy = (() => { try { execFileSync('python3', ['-c', 'import scipy']); return true; } catch { return false; } })();
    const cases: readonly string[] = [
      `import scipy\no = scipy.sparse.load_npz(${M})\n${LEAK('o')}${SHOW}`,
      `import scipy\nimport numpy as np\nscipy.sparse.save_npz(${M}, np.eye(2))\n${SHOW}`,
    ];
    const verdicts = renderBatch(cases);
    verdicts.forEach((v, i) => {
      expect(v.ok, `scipy sparse ${i}`).toBe(false);
      expect(v.error ?? '', `scipy sparse ${i}`).not.toContain(SECRET);
      if (hasScipy) {
        expect(v.error ?? '', `scipy sparse ${i}`).toMatch(/sandbox|not allowed|file (reader|writer)/i);
      }
    });
  });

  it('still admits legitimate attribute access on allowlisted roots', () => {
    // Guards against over-blocking: `np.linalg.norm` and `np.random.default_rng` are ordinary
    // in-memory numeric capabilities a chart program uses; they are NOT file-facing members.
    const legit: readonly string[] = [
      `import numpy as np\nimport matplotlib.pyplot as plt\nv = np.linalg.norm([3, 4])\nplt.bar([1], [v])\nplt.show()\n`,
      `import matplotlib\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n`,
    ];
    const verdicts = renderBatch(legit);
    verdicts.forEach((v, i) => {
      expect(v.ok, `legitimate attribute access ${i}`).toBe(true);
    });
  });
});

/**
 * Round 270 (TDD red): `_DANGEROUS_ATTRIBUTES` was checked only on `ast.Attribute.attr`, so a
 * `from X import <name>` spelled the same capability as a plain string in `ImportFrom.alias.name`
 * / the runtime `fromlist` — unchecked. matplotlib re-exports sys/os/subprocess/shutil/importlib
 * as module attributes, and every allowlisted root exposes dunders like `__dict__`/`__path__`.
 * `_is_real_submodule` saw find_spec("matplotlib.sys") is None and admitted them as "class
 * members". A real-worker probe proved `from matplotlib import __dict__ as d; d["os"].popen(...)`
 * executed a shell command. These tests must FAIL before the fix (the capability leaks through)
 * and PASS after it (the import is refused at both the AST and the runtime layer).
 */
describe('render worker refuses dangerous names imported via fromlist', () => {
  const LEAK = (expr: string): string => `raise RuntimeError("GOT:"+repr(${expr}))\n`;
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';

  it('refuses dunder names brought in by a from-import (matplotlib is always installed)', () => {
    // A dunder from-import binds the module's namespace/paths into exec. `__dict__` then reaches
    // os/sys; `__path__` leaks runner disk layout. Neither is a chart capability.
    const cases: readonly (readonly [string, string])[] = [
      ['__dict__', `from matplotlib import __dict__ as d\n${LEAK('sorted(str(k) for k in d.keys())[:5]')}${SHOW}`],
      ['__path__', `from matplotlib import __path__ as p\n${LEAK('p')}${SHOW}`],
      ['__spec__', `from matplotlib import __spec__ as s\n${LEAK('s')}${SHOW}`],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/sandbox|not allowed/i);
    });
  });

  it('refuses system-module names re-exported by an allowlisted root', () => {
    // matplotlib re-exports these as real module objects. The .attr form is already refused; the
    // from-import form was not. Assert each is refused with a sandbox refusal, not merely missing.
    const names: readonly string[] = ['sys', 'os', 'subprocess', 'shutil', 'importlib'];
    const cases = names.map((n) => `from matplotlib import ${n} as x\n${LEAK('x')}${SHOW}`);
    const verdicts = renderBatch(cases);
    names.forEach((n, i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, n).toBe(false);
      expect(v.error ?? '', n).toMatch(/sandbox|not allowed/i);
    });
  });

  it('refuses the os.popen command-execution chain reached through __dict__', () => {
    // The full escape proved by the probe: no shell capability may be reachable from a chart.
    const code = 'from matplotlib import __dict__ as d\n'
      + 'o = d.get("os")\n'
      + 'v = o.popen("echo R270_POPEN_EXEC").read()\n'
      + `${LEAK('v')}${SHOW}`;
    const v = render(code);
    expect(v.ok).toBe(false);
    expect(v.error ?? '').not.toContain('R270_POPEN_EXEC');
    expect(v.error ?? '').toMatch(/sandbox|not allowed/i);
  });

  it('refuses fromlist names passed to a direct __import__ call', () => {
    // Runtime layer: a dynamic __import__ spelling must be gated too, not just AST ImportFrom.
    const cases: readonly string[] = [
      `__import__("matplotlib", fromlist=["os"])\n${SHOW}`,
      `__import__("matplotlib", fromlist=["__dict__"])\n${SHOW}`,
    ];
    const verdicts = renderBatch(cases);
    verdicts.forEach((v, i) => {
      expect(v.ok, `dynamic fromlist ${i}`).toBe(false);
      expect(v.error ?? '', `dynamic fromlist ${i}`).toMatch(/sandbox|not allowed/i);
    });
  });

  it('still admits legitimate from-imports after the name gate', () => {
    // Guard against over-blocking: the corpus uses these exact from-import spellings.
    const legit: readonly string[] = [
      `from io import StringIO\ns = StringIO("a,b\\n1,2\\n")\nimport matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()\n`,
      `from collections import Counter\nc = Counter([1,2,1])\nimport matplotlib.pyplot as plt\nplt.bar([1],[c[1]])\nplt.show()\n`,
      `from matplotlib import pyplot as plt\nplt.bar([1],[2])\nplt.show()\n`,
      `from matplotlib import cm\nx = cm.viridis(0.5)\nimport matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()\n`,
    ];
    const verdicts = renderBatch(legit);
    verdicts.forEach((v, i) => {
      expect(v.ok, `legit from-import ${i}`).toBe(true);
    });
  });
});

/**
 * Round 271 (TDD red): an allowlisted root re-exports STANDARD-LIBRARY modules as attributes —
 * matplotlib/pyplot expose logging, inspect, tempfile, contextlib, functools; statistics exposes
 * random/numbers; csv exposes re. Rounds 266-270 gated import PATHS, star dumps, attribute children
 * and from-import NAMES, but none of them looked at what a module-valued attribute of an allowlisted
 * root resolves to. A real-worker probe proved `plt.logging.FileHandler(path)` wrote a runner file,
 * `plt.inspect.getsourcefile(...)` read runner paths, and `from matplotlib import tempfile` handed a
 * module to exec. The fix wraps exec-visible modules in a guarded proxy that refuses any attribute
 * resolving to a module whose top level is outside the allowlist — a positive invariant keyed on the
 * resolved object, not the spelling. `np.random`/`plt.cm`/`plt.np` stay legal (their top level is on
 * the allowlist). These tests fail before the fix on the real capability leak.
 */
describe('render worker refuses re-exported standard-library modules on allowlisted roots', () => {
  const SHOW = '\nimport matplotlib.pyplot as plt\nplt.bar([1], [2])\nplt.show()\n';

  it('refuses logging/tempfile/inspect reached as attributes of matplotlib or pyplot', () => {
    // matplotlib and pyplot are installed on every runner: deterministic in CI.
    const cases: readonly (readonly [string, string])[] = [
      ['plt.logging.FileHandler', 'import matplotlib.pyplot as plt\nx = plt.logging.FileHandler\n' + SHOW],
      ['matplotlib.tempfile', 'import matplotlib\nx = matplotlib.tempfile\n' + SHOW],
      ['plt.inspect', 'import matplotlib.pyplot as plt\nx = plt.inspect\n' + SHOW],
      ['matplotlib.contextlib', 'import matplotlib\nx = matplotlib.contextlib\n' + SHOW],
      ['matplotlib.subprocess', 'import matplotlib\nx = matplotlib.subprocess\n' + SHOW],
    ];
    const verdicts = renderBatch(cases.map(([, code]) => code));
    cases.forEach(([label], i) => {
      const v = verdicts[i] as { ok: boolean; error?: string };
      expect(v.ok, label).toBe(false);
      expect(v.error ?? '', label).toMatch(/sandbox|not allowed/i);
    });
  });

  it('refuses a re-exported module brought in by a from-import', () => {
    const cases: readonly string[] = [
      `from matplotlib.pyplot import logging as L\n${SHOW}`,
      `from matplotlib import tempfile as T\n${SHOW}`,
      `from statistics import random as r\n${SHOW}`,
    ];
    const verdicts = renderBatch(cases);
    verdicts.forEach((v, i) => {
      expect(v.ok, `from-import re-export ${i}`).toBe(false);
      expect(v.error ?? '', `from-import re-export ${i}`).toMatch(/sandbox|not allowed/i);
    });
  });

  it('refuses statistics.random and csv.re attributes whose top level is off the allowlist', () => {
    const cases: readonly string[] = [
      `import statistics\nx = statistics.random\n${SHOW}`,
      `import csv\nx = csv.re\n${SHOW}`,
    ];
    const verdicts = renderBatch(cases);
    verdicts.forEach((v, i) => {
      expect(v.ok, `off-allowlist attribute ${i}`).toBe(false);
      expect(v.error ?? '', `off-allowlist attribute ${i}`).toMatch(/sandbox|not allowed/i);
    });
  });

  it('still admits module attributes whose top level is on the allowlist', () => {
    // Guard against over-blocking: these are the exact re-export shapes the corpus and LIDA rely on.
    const legit: readonly string[] = [
      `import numpy as np\nimport matplotlib.pyplot as plt\nx = np.random.default_rng(0)\nplt.bar([1], [2])\nplt.show()\n`,
      `import matplotlib.pyplot as plt\nx = plt.cm.viridis(0.5)\nplt.bar([1], [2])\nplt.show()\n`,
      `import matplotlib.pyplot as plt\nx = plt.np.array([1, 2])\nplt.bar([1], [2])\nplt.show()\n`,
      `import matplotlib.dates as mdates\nimport matplotlib.pyplot as plt\nx = mdates.date2num([])\nplt.bar([1], [2])\nplt.show()\n`,
    ];
    const verdicts = renderBatch(legit);
    verdicts.forEach((v, i) => {
      expect(v.ok, `legit module attribute ${i}`).toBe(true);
    });
  });
});
