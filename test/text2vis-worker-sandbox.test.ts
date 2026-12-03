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
