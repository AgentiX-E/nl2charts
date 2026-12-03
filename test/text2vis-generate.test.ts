/**
 * Red-first contract for the Text2Viz generation arm (round 251, LIDA-style).
 *
 * r234 refused this mechanism under a "zero LLM" gate, but standing instruction 16 authorises an
 * LLM/Agent generation arm for Text2Viz, and instruction 1 asks us to reproduce a leading competitor's
 * implementation. LIDA's `VizGenerator` asks a model for a full Python program from a data summary
 * and a goal, and its `ChartExecutor` runs that program with `exec` and saves the figure. This file
 * pins the part we can verify offline and without a paid call: the prompt, the code reader, and the
 * static allowlist that stands between untrusted model output and the sandbox worker.
 *
 * Three properties matter and are each tested below:
 *   1. a fenced, import-led matplotlib program is read into runnable code;
 *   2. anything outside the allowlist (os/subprocess/socket/open/eval/dunder/dynamic import) is refused
 *      BEFORE the code reaches `render_worker.py` — "reproduce LIDA" does not mean "import its risk";
 *   3. refusal is data (a reason), never an exception that takes the corpus down.
 */
import { describe, expect, it } from 'vitest';
import {
  assertGenerationReport,
  buildGenerationPrompt,
  classifyGeneration,
  generateArm,
  RUNTIME_PYTHON_MODULES,
  readGeneratedCode,
  staticAllowlist,
  summarizeGeneration,
  type GeneratedCode,
} from '../eval/text2vis/generate.js';

describe('buildGenerationPrompt', () => {
  const prompt = buildGenerationPrompt(
    'Show total revenue by region as a bar chart.',
    'Region,Revenue\nNorth,120\nSouth,95\nEast,140',
  );

  it('keeps the question and the result set verbatim so the model answers this row', () => {
    expect(prompt.user).toContain('Show total revenue by region as a bar chart.');
    expect(prompt.user).toContain('Region,Revenue');
    expect(prompt.user).toContain('North,120');
  });

  it('asks for a full matplotlib program that ends with plt.show()', () => {
    expect(prompt.system).toMatch(/matplotlib/i);
    expect(prompt.system).toContain('plt.show()');
  });

  it('tells the model to use only fields present in the data', () => {
    expect(prompt.system).toMatch(/only.*fields/i);
  });

  it('is deterministic: the same two inputs give the same bytes', () => {
    const again = buildGenerationPrompt(
      'Show total revenue by region as a bar chart.',
      'Region,Revenue\nNorth,120\nSouth,95\nEast,140',
    );
    expect(again).toEqual(prompt);
  });
});

describe('readGeneratedCode', () => {
  it('reads a fenced python program and drops the fence', () => {
    const reply = 'Here is the chart:\n```python\nimport matplotlib.pyplot as plt\nplt.show()\n```\nDone.';
    expect(readGeneratedCode(reply)).toBe('import matplotlib.pyplot as plt\nplt.show()');
  });

  it('reads a bare program that starts at the first import', () => {
    const reply = 'Sure!\nimport matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()';
    expect(readGeneratedCode(reply)).toBe('import matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()');
  });

  it('returns undefined for an empty or import-less reply (a prefix is not a program)', () => {
    expect(readGeneratedCode('I cannot help with that.')).toBeUndefined();
    expect(readGeneratedCode('')).toBeUndefined();
    expect(readGeneratedCode('```python\n```')).toBeUndefined();
  });
});

describe('staticAllowlist — the guard between model output and exec', () => {
  const ok = (code: string): boolean => staticAllowlist(code).ok;

  it('admits a plain matplotlib program', () => {
    expect(ok('import matplotlib.pyplot as plt\nplt.bar([1, 2], [3, 4])\nplt.show()')).toBe(true);
  });

  it('admits pandas and numpy, which the LIDA scaffold uses for transforms', () => {
    expect(ok('import pandas as pd\nimport numpy as np\nimport matplotlib.pyplot as plt\nplt.show()')).toBe(true);
  });

  it('admits the in-memory data helpers LIDA itself uses to parse embedded CSV', () => {
    // LIDA's own generator reads its embedded data with `pd.read_csv(io.StringIO(raw))` (see
    // .github/competitors/lida-generate.py:54). Round 251's allowlist refused io/csv/itertools and
    // silently skipped 32 of 100 rows for this reason — an engineering defect, not a LIDA gap.
    expect(ok('import io\nimport pandas as pd\ndf = pd.read_csv(io.StringIO("a,b\\n1,2"))\nimport matplotlib.pyplot as plt\nplt.show()')).toBe(true);
    expect(ok('import csv\nimport itertools\nimport matplotlib.pyplot as plt\nplt.show()')).toBe(true);
    expect(ok('import scipy.stats\nimport matplotlib.pyplot as plt\nplt.show()')).toBe(true);
  });

  it('admits from-imports of in-memory helpers and legitimate modules (round 258 regression)', () => {
    // The alias fix must refuse only the file-facing members of io, not the in-memory ones or
    // ordinary from-imports the model may legitimately write. No committed generated code used
    // these, but a valid future program must not be rejected by an over-broad guard.
    expect(ok('from io import StringIO as S\nimport pandas as pd\ndf = pd.read_csv(S("a,b\\n1,2"))\nimport matplotlib.pyplot as plt\nplt.show()')).toBe(true);
    expect(ok('from matplotlib import pyplot as plt\nplt.plot([1], [2])\nplt.show()')).toBe(true);
    expect(ok('from collections import Counter\nimport matplotlib.pyplot as plt\nplt.show()')).toBe(true);
  });

  const refused: readonly [string, string][] = [
    ['os import', 'import os\nplt.show()'],
    ['subprocess import', 'import subprocess\nsubprocess.run(["ls"])\nplt.show()'],
    ['sys import', 'import sys\nplt.show()'],
    ['socket import', 'import socket\nplt.show()'],
    ['builtin open', 'import matplotlib.pyplot as plt\nopen("/etc/passwd")\nplt.show()'],
    ['builtin eval', 'eval("1+1")\nplt.show()'],
    ['builtin exec', 'exec("x=1")\nplt.show()'],
    ['dunder access', 'import matplotlib.pyplot as plt\nplt.x = ().__class__.__bases__\nplt.show()'],
    ['dynamic import', '__import__("os")\nplt.show()'],
    ['no plt.show', 'import matplotlib.pyplot as plt\nplt.bar([1], [2])'],
    // `io` is admitted only as the in-memory StringIO helper. File IO through it is still a refusal —
    // widening the module list must not widen the sandbox to the filesystem.
    ['io.open is file IO', 'import io\nio.open("/etc/passwd")\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['io.FileIO is file IO', 'import io\nio.FileIO("/etc/passwd")\nimport matplotlib.pyplot as plt\nplt.show()'],
    // Round 258: the module-only import check let the file-facing members of `io` through under
    // an alias. `from io import open as f` binds `f`, so the `open(` call-pattern never fires, yet
    // `f` still reads the filesystem. The guard's own comment claims this path is closed.
    ['aliased from-import of io.open', 'from io import open as f\nf("/etc/passwd")\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['from-import of io.FileIO', 'from io import FileIO as F\nF("/etc/passwd")\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['bare from-import of io.open_code', 'from io import open_code\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['star import binds file IO', 'from io import *\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['dynamic attribute access recovers open', 'import io\ngetattr(io, "open")("/etc/passwd")\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['setattr dynamic access', 'import io\nsetattr(io, "x", 1)\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['delattr dynamic access', 'import io\ndelattr(io, "x")\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['vars dynamic access', 'import io\nvars(io)\nimport matplotlib.pyplot as plt\nplt.show()'],
    // Round 259: namespace primitives are refused at the first layer too, while render_worker.py
    // stays authoritative for names assembled at runtime that no textual check can see.
    ['globals namespace access', 'globals()["__bui" + "ltins__"]\nimport matplotlib.pyplot as plt\nplt.show()'],
    ['locals namespace access', 'locals()\nimport matplotlib.pyplot as plt\nplt.show()'],
  ];
  for (const [label, code] of refused) {
    it(`refuses ${label} with a named reason`, () => {
      const verdict = staticAllowlist(code);
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toBeTruthy();
      expect(verdict.reason!.length).toBeGreaterThan(0);
    });
  }
});

describe('classifyGeneration — one verdict per row, refusal is data', () => {
  it('produces a usable code for a valid reply', () => {
    const verdict = classifyGeneration('import matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()');
    expect(verdict.kind).toBe('code');
    expect((verdict as GeneratedCode).code).toContain('plt.show()');
  });

  it('records an unreadable reply as a skip, not an exception', () => {
    const verdict = classifyGeneration('no program here');
    expect(verdict.kind).toBe('skip');
    expect((verdict as { reason: string }).reason).toMatch(/unreadable/i);
  });

  it('records an allowlist refusal as a skip with the guard reason', () => {
    const verdict = classifyGeneration('import os\nos.system("echo hi")\nplt.show()');
    expect(verdict.kind).toBe('skip');
    expect((verdict as { reason: string }).reason).toBeTruthy();
  });
});

describe('generateArm — the whole arm against an injected provider', () => {
  const rows = [
    { id: '0', question: 'Bar of revenue by region', label: 'Bar Chart', data: 'Region,Revenue\nN,1' },
    { id: '1', question: 'Line of visits over time', label: 'Line Chart', data: 'Year,Visits\n2020,5' },
  ];
  const provider = {
    model: 'replay-chat',
    async complete(request: { messages: readonly { readonly role: string; readonly content: string }[] }) {
      const user = request.messages.find((m) => m.role === 'user')?.content ?? '';
      const code = user.includes('revenue')
        ? 'import matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()'
        : 'import matplotlib.pyplot as plt\nplt.plot([1],[2])\nplt.show()';
      return { text: `\`\`\`python\n${code}\n\`\`\``, usage: { promptTokens: 10, completionTokens: 20 } };
    },
  };

  it('produces one coded verdict per row and meters its calls', async () => {
    const report = await generateArm(provider, rows, { concurrency: 2 });
    expect(report.model).toBe('replay-chat');
    expect(report.rows).toHaveLength(2);
    expect(report.rows.every((r) => r.verdict.kind === 'code')).toBe(true);
    expect(report.usage).toEqual({ calls: 2, promptTokens: 20, completionTokens: 40 });
    expect(summarizeGeneration(report)).toEqual({ total: 2, coded: 2, skipped: 0, truncated: 0 });
    expect(() => assertGenerationReport(report)).not.toThrow();
  });

  it('turns a throwing provider into a skip, not a crash', async () => {
    const failing = {
      model: 'down',
      async complete() { throw new Error('endpoint down'); },
    };
    const report = await generateArm(failing, [rows[0] as typeof rows[number]]);
    expect(report.rows[0]?.verdict.kind).toBe('skip');
    expect((report.rows[0]?.verdict as { reason: string }).reason).toMatch(/call failed/);
  });

  it('marks a length-cut reply truncated and keeps it out of the code pool', async () => {
    const cut = {
      model: 'cut',
      async complete() {
        return { text: '```python\nimport matplotlib.pyplot as plt\nplt.', finishReason: 'length' };
      },
    };
    const report = await generateArm(cut, [rows[0] as typeof rows[number]]);
    expect(report.rows[0]?.truncated).toBe(true);
    expect(report.rows[0]?.verdict.kind).toBe('skip');
  });

  it('asserts shape: rejects an empty arm and a duplicate id', async () => {
    expect(() => assertGenerationReport({ kind: 'text2vis-generation-arm', model: 'x', window: 'first 0', ablated: 'full', rows: [], usage: { calls: 0, promptTokens: 0, completionTokens: 0 } })).toThrow(/empty/);
    const dup = await generateArm(provider, [rows[0] as typeof rows[number], rows[0] as typeof rows[number]]);
    expect(() => assertGenerationReport(dup)).toThrow(/duplicate/);
  });
});

describe('generation arm — the remaining guards', () => {
  it('keeps an import-only body intact (the allowlist, not the reader, rejects a missing show)', () => {
    expect(readGeneratedCode('```python\nimport matplotlib.pyplot as plt\n   \n```')).toBe('import matplotlib.pyplot as plt');
  });

  it('admits a submodule below an allowed root (matplotlib.foo)', () => {
    expect(staticAllowlist('import matplotlib.animation as a\nimport matplotlib.pyplot as plt\nplt.show()').ok).toBe(true);
  });

  it('passes maxTokens through to the provider when asked', async () => {
    let seen: { maxTokens?: number } | undefined;
    const p = {
      model: 'm',
      async complete(req: { messages: readonly unknown[]; maxTokens?: number }) {
        seen = { maxTokens: req.maxTokens };
        return { text: '```python\nimport matplotlib.pyplot as plt\nplt.show()\n```' };
      },
    };
    await generateArm(p, [{ id: '0', question: 'q', label: 'Bar Chart', data: 'A,B\n1,2' }], { maxTokens: 512 });
    expect(seen?.maxTokens).toBe(512);
  });

  it('assert refuses a report with the wrong kind', () => {
    expect(() => assertGenerationReport({ kind: 'wrong', model: 'm', window: 'w', rows: [], usage: { calls: 0, promptTokens: 0, completionTokens: 0 } } as unknown as Parameters<typeof assertGenerationReport>[0])).toThrow(/not a generation report/);
  });

  it('assert refuses a report that kept code the allowlist now rejects', () => {
    const bad = {
      kind: 'text2vis-generation-arm', model: 'm', window: 'first 1', ablated: 'full',
      rows: [{ id: '0', question: 'q', label: 'Bar Chart', verdict: { kind: 'code', code: 'import os\nos.system("x")' }, truncated: false }],
      usage: { calls: 1, promptTokens: 0, completionTokens: 0 },
    } as Parameters<typeof assertGenerationReport>[0];
    expect(() => assertGenerationReport(bad)).toThrow(/allowlist refuses/);
  });
});

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entryGenerate, parseGenerateArgs } from '../eval/text2vis/generate.js';

describe('generate command', () => {
  const ENTRY = resolve('eval/text2vis/generate.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;
  const rows = [{ id: '0', question: 'Bar of revenue', label: 'Bar Chart', data: 'Region,Revenue\nN,1' }];
  const provider = {
    model: 'replay-chat',
    async complete() {
      return { text: '```python\nimport matplotlib.pyplot as plt\nplt.bar([1],[2])\nplt.show()\n```' };
    },
  };

  it('parses --artifact and an optional --limit, refusing bad values', () => {
    expect(parseGenerateArgs(['--artifact', 'x.json'])).toEqual({ artifact: 'x.json' });
    expect(parseGenerateArgs(['--artifact', 'x.json', '--limit', '5'])).toEqual({ artifact: 'x.json', limit: 5 });
    expect(() => parseGenerateArgs(['--limit', '5'])).toThrow(/--artifact/);
    expect(() => parseGenerateArgs(['--artifact', 'x', '--limit', 'abc'])).toThrow(/non-negative integer/);
    expect(() => parseGenerateArgs(['--bogus'])).toThrow(/unknown argument/);
  });

  it('writes a generation artifact via an injected provider and returns 0', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-gen-'));
    const artifact = join(root, 'gen.json');
    const lines: string[] = [];
    try {
      const code = await entryGenerate(ENTRY, MODULE_URL, (line) => lines.push(line), {
        argv: ['--artifact', artifact],
        rows,
        provider,
      });
      expect(code).toBe(0);
      const saved = JSON.parse(readFileSync(artifact, 'utf8')) as { rows: { verdict: { kind: string } }[] };
      expect(saved.rows[0]?.verdict.kind).toBe('code');
      expect(lines.join('\n')).toContain('"coded":1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to publish when a reply was truncated', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-gen-'));
    const cut = { model: 'cut', async complete() { return { text: '```python\nimport matplotlib.pyplot as plt\nplt.', finishReason: 'length' }; } };
    try {
      const code = await entryGenerate(ENTRY, MODULE_URL, () => {}, {
        argv: ['--artifact', join(root, 'gen.json')], rows, provider: cut,
      });
      expect(code).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns undefined when imported, not executed', async () => {
    expect(await entryGenerate(undefined, MODULE_URL, () => {})).toBeUndefined();
  });
});

import { buildGenerationProvider, scoredGenerationRows } from '../eval/text2vis/generate.js';

describe('generation entry seams', () => {
  it('refuses a module that is not on the allowlist even when no forbidden name matches', () => {
    // `json` is neither forbidden by name nor allowed — the import-list guard earns its own branch.
    const verdict = staticAllowlist('import json\nimport matplotlib.pyplot as plt\nplt.show()');
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('json');
  });

  it('maps only scored rows, numbering them in the filtered population chartJobs also uses', () => {
    const corpus = { rows: [
      { prompt: 'a', chartType: 'Bar Chart', raw: { 'Table Data': 'x,y' } },
      { prompt: 'b', chartType: 'Word Cloud', raw: { 'Table Data': 'p,q' } },
      { prompt: 'c', chartType: 'Line Chart', raw: {} },
    ] };
    const rows = scoredGenerationRows(corpus, (label) => label !== 'Word Cloud');
    // The dropped label is not numbered: ids must match chartJobs(profileInputs(corpus).filter(...)).
    expect(rows.map((row) => row.id)).toEqual(['0', '1']);
    expect(rows[0]?.data).toBe('x,y');
    expect(rows[1]?.data).toBe('');
  });

  it('builds a provider from the key and endpoint defaults', () => {
    const seen: { baseUrl: string; apiKey: string; model: string }[] = [];
    const factory = (opts: { baseUrl: string; apiKey: string; model: string }) => {
      seen.push(opts);
      return { model: opts.model, async complete() { return { text: '' }; } };
    };
    buildGenerationProvider({ DEEPSEEK_API_KEY: 'secret' }, factory);
    expect(seen[0]).toEqual({ baseUrl: 'https://api.deepseek.com', apiKey: 'secret', model: 'deepseek-chat' });
  });

  it('honours explicit endpoint overrides', () => {
    const seen: { baseUrl: string; apiKey: string; model: string }[] = [];
    const factory = (opts: { baseUrl: string; apiKey: string; model: string }) => {
      seen.push(opts);
      return { model: opts.model, async complete() { return { text: '' }; } };
    };
    buildGenerationProvider({ LLM_API_KEY: 'k', LLM_BASE_URL: 'https://x', LLM_MODEL: 'm' }, factory);
    expect(seen[0]).toEqual({ baseUrl: 'https://x', apiKey: 'k', model: 'm' });
  });

  it('refuses to build a provider with no key', () => {
    const factory = (opts: { baseUrl: string; apiKey: string; model: string }) => ({ model: opts.model, async complete() { return { text: '' }; } });
    expect(() => buildGenerationProvider({}, factory)).toThrow(/no key/);
  });
});

import { applyExitCode } from '../eval/text2vis/dataset.js';

describe('generation command — remaining guards', () => {
  const ENTRY = resolve('eval/text2vis/generate.ts');
  const MODULE_URL = pathToFileURL(ENTRY).href;

  it('refuses --limit with no value', () => {
    expect(() => parseGenerateArgs(['--artifact', 'x', '--limit'])).toThrow(/needs a value/);
  });

  it('refuses --artifact with no value', () => {
    expect(() => parseGenerateArgs(['--artifact'])).toThrow(/needs a value/);
  });

  it('an entry with no argv refuses with a named error and code 1', async () => {
    const lines: string[] = [];
    const code = await entryGenerate(ENTRY, MODULE_URL, (line) => lines.push(line), { argv: [] });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('--artifact');
  });

  it('applyExitCode leaves the caller untouched on import and sets it on a code', () => {
    const target: { exitCode?: number } = {};
    applyExitCode(undefined, target);
    expect(target.exitCode).toBeUndefined();
    applyExitCode(2, target);
    expect(target.exitCode).toBe(2);
  });

  it('reports a thrown non-Error as its string spelling', async () => {
    // A provider that throws a non-Error reaches the entry's String(error) branch.
    const rows = [{ id: '0', question: 'q', label: 'Bar Chart', data: 'a,b' }];
    const provider = { model: 'm', async complete(): Promise<{ text: string }> { throw 'plain string failure'; } };
    const root = mkdtempSync(join(tmpdir(), 'nl2charts-gen-'));
    try {
      const code = await entryGenerate(ENTRY, MODULE_URL, () => {}, {
        argv: ['--artifact', join(root, 'g.json')], rows, provider: provider as never,
      });
      expect(code).toBe(0); // generateArm converts a throw to a skip; the arm still publishes
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { execFileSync } from 'node:child_process';

describe('generate CLI wiring', () => {
  it('passes process.argv to the entry: a live command reaches the key check, not the parser', () => {
    // Regression guard for round 251: the top-level call originally omitted `argv: process.argv.slice(2)`,
    // so a real dispatch parsed an empty argv and died with "needs --artifact" before doing any work.
    // With no key in the environment the command must instead reach the no-key refusal.
    let out = '';
    try {
      execFileSync(
        'node',
        ['--import', 'tsx', 'eval/text2vis/generate.ts', '--artifact', '/tmp/gen-argwiring.json', '--limit', '1'],
        {
          cwd: resolve('.'),
          env: { ...process.env, LLM_API_KEY: '', DEEPSEEK_API_KEY: '' },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      out = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    }
    expect(out).toContain('no key');
    expect(out).not.toContain('needs --artifact');
  });
});

describe('the runner installs every module the allowlist needs', () => {
  it('the generate workflow pip-installs all non-stdlib modules a generated program may import', () => {
    // Round 251's workflow installed only matplotlib while the allowlist admitted pandas/numpy:
    // 23 of 63 valid programs failed on the runner with ModuleNotFoundError and rendered fine
    // locally. The workflow text and the allowlist must come from the same list; this test is the
    // seam that keeps a future widened import from silently dropping rows again.
    const workflow = readFileSync(resolve('.', '.github/workflows/text2vis-generate.yml'), 'utf8');
    const install = (workflow.match(/pip install[^\n]*/g) ?? []).join(' ');
    for (const module of RUNTIME_PYTHON_MODULES) {
      expect(install, `runner must install ${module}, which the allowlist admits`).toContain(module);
    }
    // And the judge coordinate must match the LIDA/advisor baseline (default decode), not r251's
    // `--think off`, or the paired delta compares two different instruments. Check command lines
    // only: the rationale comment legitimately quotes the old flag.
    const commands = workflow.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
    expect(commands).not.toContain('--think off');
  });
});
