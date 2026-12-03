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
  const png = join(root, `${Math.random().toString(36).slice(2)}.png`);
  const job = JSON.stringify({ id: '0', png, code });
  const out = execFileSync('python3', [WORKER], { input: `${job}\n`, encoding: 'utf8', timeout: 30_000 });
  const lines = out.trim().split('\n').filter((l) => l.trim() !== '');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] as string) as { ok: boolean; error?: string; bytes?: number };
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
