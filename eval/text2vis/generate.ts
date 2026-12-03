/**
 * The generation arm: a model writes the plotting program, not us (round 251).
 *
 * LIDA's `VizGenerator` (pinned at `d892e20`, MIT, training-free) sends a dataset summary and a goal
 * to a text model and asks for a *complete Python program*, scaffolded from a template; its
 * `ChartExecutor` then runs that program with `exec` and saves the figure. Up to r250 this repository
 * had no such arm — it always chose a mark and compiled its own `ChartIR` to matplotlib — so the
 * generation half of the 49pp gap to Step-NL2VIS was never priced. Standing instruction 16 authorises
 * an LLM/Agent arm for Text2Viz, and instruction 1 asks us to reproduce a leading competitor's
 * mechanism. This file is that mechanism, minus the risk.
 *
 * ## Why there is an allowlist and LIDA has none
 *
 * LIDA calls `exec(code)` on raw model output. That is acceptable inside its notebook demo and not
 * acceptable on a runner that holds an organisation's keys. Here the model's program crosses a static
 * allowlist before it ever reaches `render_worker.py`, which itself uses `exec` but on code this
 * repository emitted. The allowlist is deliberately small — matplotlib, pandas, numpy and the literal
 * plot calls — because the corpus asks for bars, lines, scatters and pies, and nothing in it needs
 * `os`, `sys`, `socket`, `open`, `eval`, `exec`, `__import__` or a dunder chain. A refusal is returned
 * as data with a reason; it never throws, so one hostile row cannot take the reading down.
 *
 * ## What this file is not
 *
 * It does not call a model and does not run Python. It builds the two messages, reads the reply,
 * and guards the code. The call is made by the workflow (`text2vis-generate.yml`, paid, dispatch-only)
 * and the run by the existing `render_worker.py`. Keeping the three apart is what lets every one of
 * them be tested without a key, and lets the default zero-model path stay byte-for-byte unchanged.
 */
import { applyExitCode } from './dataset.js';

/** The two messages sent for one row, in the shape every provider in this repository takes. */
export interface GenerationPrompt {
  readonly system: string;
  readonly user: string;
}

/**
 * The system turn. It mirrors LIDA's system prompt in shape — a skilled assistant, a plan first,
 * best practices, correct fields — but is rewritten so it names the one library this runner can
 * execute and the one exit the renderer watches for (`plt.show()`).
 */
export const GENERATION_SYSTEM = [
  'You are a skilled data analyst who writes correct matplotlib code.',
  'Write a brief plan, then a complete Python program that answers the question from the given data.',
  'Use only fields that appear in the data. Choose the chart type that best answers the question.',
  'Apply the correct transformation and encoding, and label the axes so the figure is legible.',
  'Return a FULL Python program enclosed in ```python fences, starting with an import statement.',
  'The program must end with plt.show(). Do not add any explanation after the code.',
].join('\n');

/** The modules a generated program may import. Everything else is refused before `exec`. */
/**
 * Third-party Python modules a generated program may import that are NOT in the worker's base
 * interpreter and must be pip-installed on the runner. `io`/`csv`/`itertools`/`math`/`statistics`/
 * `collections`/`datetime` are stdlib and need no install. Kept beside the allowlist so a widened
 * module list and the runner's install step cannot drift — round 251 widened neither but the runner
 * installed only matplotlib, dropping 23 valid programs for a missing pandas.
 */
export const RUNTIME_PYTHON_MODULES: readonly string[] = ['matplotlib', 'pandas', 'numpy', 'scipy'];

export const ALLOWED_IMPORTS: readonly string[] = [
  'matplotlib',
  'matplotlib.pyplot',
  'pandas',
  'numpy',
  // In-memory data helpers LIDA's own generator uses to parse the embedded CSV and to shape the
  // frame before plotting. Round 251's narrower list silently skipped a third of the corpus. These
  // modules have no file or network surface when used as below; the dangerous members of `io` are
  // refused by name in FORBIDDEN_NAMES.
  'io',
  'csv',
  'itertools',
  'math',
  'statistics',
  'collections',
  'datetime',
  'scipy',
];

/** Bare names whose presence anywhere in the source is a refusal, with the reason each one earns. */
const FORBIDDEN_NAMES: readonly (readonly [RegExp, string])[] = [
  [/\b__import__\b/, 'dynamic import __import__ is not allowed'],
  [/\beval\s*\(/, 'eval() is not allowed'],
  [/\bexec\s*\(/, 'exec() is not allowed'],
  [/\bopen\s*\(/, 'open() is not allowed'],
  [/\bcompile\s*\(/, 'compile() is not allowed'],
  [/\b__\w+__\b/, 'dunder attribute access is not allowed'],
  [/\b(?:os|sys|subprocess|socket|requests|urllib|shutil|pathlib|pickle|ctypes)\b/, 'a system or network module is not allowed'],
  // `io` is allowed only as the in-memory StringIO/BytesIO helper. Its file-facing members would
  // otherwise turn a widened module list into filesystem access, which is the one thing the
  // allowlist exists to keep out.
  [/\bio\s*\.\s*(?:open|FileIO|open_code)\b/, 'file IO through io is not allowed'],
  // Round 258. A name-based guard is only as strong as its ability to see the name that will be
  // called. `from io import open as f` binds the file-opener to `f`, so neither the `open(` pattern
  // nor the `io.open` pattern fires while `f("/etc/passwd")` still reads the filesystem. The member
  // check below closes that door; these reflection primitives close the other one — `getattr(io,
  // 'open')` looks the member up at runtime, past any textual name check, and `setattr`/`delattr`/
  // `vars` are the same class of indirection over an admitted module object.
  [/\b(?:getattr|setattr|delattr|vars)\s*\(/, 'dynamic attribute access is not allowed'],
  // Round 259. The first layer refuses the namespace primitives by name so a hostile row is a
  // cheap skip before it ever reaches the worker. A name built at runtime (globals()["__bui"+
  // "ltins__"]) still evades any textual check, which is why render_worker.py is the authoritative
  // second layer — this entry is defence in depth, not the boundary itself.
  [/\b(?:globals|locals)\s*\(/, 'namespace access globals()/locals() is not allowed'],
];

/**
 * Member names that may not be bound by a `from io import NAME` statement (round 258).
 *
 * `io` is admitted for the in-memory `StringIO`/`BytesIO` helper LIDA uses to parse embedded CSV.
 * Its three file-facing members open the real filesystem. The module-level allowlist cannot see a
 * member alias, so each imported name is checked against this set; a star import is refused whole
 * because it binds every member, including these. Kept beside `ALLOWED_IMPORTS` so widening the
 * module list cannot silently widen the sandbox to the filesystem.
 */
const FORBIDDEN_IO_MEMBERS: readonly string[] = ['open', 'FileIO', 'open_code'];

/**
 * Build the two messages for one row.
 *
 * `question` and `data` are embedded verbatim: the model has to answer *this* question over *this*
 * result set, and any summarisation here would be a second, unaudited transformation. The system turn
 * is a constant so a provider's prefix cache can discount all 94 rows of a paired run.
 */
export function buildGenerationPrompt(question: string, data: string): GenerationPrompt {
  return {
    system: GENERATION_SYSTEM,
    user: [
      'Question:',
      question,
      '',
      'Data (CSV, first row is the header):',
      data,
    ].join('\n'),
  };
}

/**
 * The four removable mechanisms of the generation arm, named after the LIDA part each came from.
 * Kept here — in the leaf the runner and the offline pricer both import — so a mechanism name and
 * the exact bytes that remove it have a single source of truth. Round 255 defined these in the
 * offline pricer alone; the paid runner could not see them and would have re-bought the full prompt
 * three times under three "ablated" labels (a paid no-op). See generation-ablation.ts for pricing.
 */
export const ABLATION_MECHANISMS = ['goal', 'data', 'guard', 'scaffold'] as const;
export type AblationMechanism = (typeof ABLATION_MECHANISMS)[number];
/** The three mechanisms whose whole effect lives in the prompt; `guard` is a runtime allowlist. */
export const PROMPT_ABLATION_MECHANISMS = ['goal', 'data', 'scaffold'] as const;

const GOAL_SENTENCE = 'Write a brief plan, then a complete Python program that answers the question from the given data.';
const GOAL_ABLATED = 'Write a complete Python program that answers the question from the given data.';
const SCAFFOLD_FENCES = '\nReturn a FULL Python program enclosed in ```python fences, starting with an import statement.';
const SCAFFOLD_SHOW = '\nThe program must end with plt.show(). Do not add any explanation after the code.';
const DATA_MARKER = '\nData (CSV, first row is the header):\n';
const DATA_ABLATED = '\nData: not provided — the data is unavailable, do not read any file.';

/**
 * Remove exactly the named mechanisms from a generated prompt, leaving every other byte intact.
 *
 * The transform refuses to guess: if the expected sentence is absent from `base`, it throws rather
 * than silently returning an unchanged prompt that a readout would mislabel as an ablation. The
 * offline pricer (`generation-ablation.ts:ablatePrompt`) delegates here, so a paid variant and the
 * priced variant are literally the same function — not two copies that can drift apart.
 */
export function buildAblatedPrompt(
  base: GenerationPrompt,
  removed: readonly AblationMechanism[],
): GenerationPrompt {
  let system = base.system;
  let user = base.user;
  if (removed.includes('goal')) {
    if (!system.includes(GOAL_SENTENCE)) throw new Error('ablation: the goal sentence moved; cannot remove it byte-exactly');
    system = system.replace(GOAL_SENTENCE, GOAL_ABLATED);
  }
  if (removed.includes('scaffold')) {
    if (!system.includes(SCAFFOLD_FENCES) || !system.includes(SCAFFOLD_SHOW)) {
      throw new Error('ablation: the scaffold contract moved; cannot remove it byte-exactly');
    }
    system = system.replace(SCAFFOLD_FENCES, '').replace(SCAFFOLD_SHOW, '');
  }
  if (removed.includes('data')) {
    const at = user.indexOf(DATA_MARKER);
    if (at === -1) throw new Error('ablation: the data block moved; cannot withhold it byte-exactly');
    user = `${user.slice(0, at)}${DATA_ABLATED}`;
  }
  return { system, user };
}

/** A code block, extracted with its fence removed and no surrounding prose. */
export function readGeneratedCode(reply: string): string | undefined {
  const fenced = /```(?:python|py)?\s*\n([\s\S]*?)```/i.exec(reply);
  const body = fenced === null ? reply : fenced[1] as string;
  const importAt = body.search(/^\s*(?:import|from)\s/m);
  // The slice always starts with the import the search just found, so it cannot be empty; a
  // trailing `|| undefined` here would be a branch no reply reaches.
  if (importAt === -1) return undefined;
  return body.slice(importAt).replace(/\s+$/, '');
}

export interface AllowlistVerdict {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * The static guard. Pure and synchronous: it reads the source, never runs it.
 *
 * Order matters. A missing `plt.show()` is checked last so a program that both imports `os` and
 * never shows is reported for the dangerous import first — the reason a reader needs is the one
 * that would have stopped the program, not the one that would only have produced no picture.
 *
 * Round 258 closes two aliasing holes that let `io`'s file-facing members reach `exec`: a
 * `from io import open as f` member alias (the module passes the allowlist, the member did not get
 * checked) and runtime reflection (`getattr(io, 'open')`, which has no textual `open(` to match).
 * Both are refused with a named reason; the in-memory `io.StringIO` helper and ordinary `from`
 * imports of other allowlisted modules remain admitted.
 */
export function staticAllowlist(code: string): AllowlistVerdict {
  for (const pattern of FORBIDDEN_NAMES) {
    if (pattern[0].test(code)) return { ok: false, reason: pattern[1] };
  }
  for (const line of code.split('\n')) {
    const match = /^\s*(?:import|from)\s+([A-Za-z_][\w.]*)/.exec(line);
    if (match === null) continue;
    const module = match[1] as string;
    if (!ALLOWED_IMPORTS.some((allowed) => module === allowed || module.startsWith(`${allowed}.`))) {
      return { ok: false, reason: `import of ${module} is not allowed` };
    }
    // A `from` import binds names under the module's authority. The module check above cannot see
    // which names it grants, so inspect them: an aliased `io.open` is still `io.open`, and a star
    // import grants every member at once. Both reached `exec` before round 258.
    const fromMatch = /^\s*from\s+[A-Za-z_][\w.]*\s+import\s+(.+)$/.exec(line);
    if (fromMatch !== null) {
      const members = (fromMatch[1] as string).trim();
      if (members === '*') {
        return { ok: false, reason: 'a star import binds every member of the module, including file IO' };
      }
      for (const part of members.split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]!.trim();
        if (FORBIDDEN_IO_MEMBERS.includes(name)) {
          return { ok: false, reason: `from-import of ${name} is not allowed` };
        }
      }
    }
  }
  if (!/\bplt\.show\s*\(/.test(code)) {
    return { ok: false, reason: 'the program never calls plt.show(), so the renderer would save nothing' };
  }
  return { ok: true };
}

export interface GeneratedCode {
  readonly kind: 'code';
  readonly code: string;
}

export interface GeneratedSkip {
  readonly kind: 'skip';
  readonly reason: string;
}

export type GenerationVerdict = GeneratedCode | GeneratedSkip;

/**
 * Turn one model reply into one row's verdict.
 *
 * Unreadable and refused replies are skips, not exceptions: a paired run grades the rows that drew,
 * and publishes the skips beside them so a reader can see what the arm failed to produce. This is the
 * same "a failure is a line of the report" rule the renderer applies to a Python exception.
 */
export function classifyGeneration(reply: string): GenerationVerdict {
  const code = readGeneratedCode(reply);
  if (code === undefined) return { kind: 'skip', reason: 'unreadable: no import-led program in the reply' };
  const verdict = staticAllowlist(code);
  if (!verdict.ok) return { kind: 'skip', reason: verdict.reason as string };
  return { kind: 'code', code };
}

/** One row's generation, as the artifact records it. */
export interface GeneratedRow {
  readonly id: string;
  readonly question: string;
  readonly label: string;
  readonly verdict: GenerationVerdict;
  /** A provider whose reply was cut is a truncated answer, not a program; the run refuses to publish. */
  readonly truncated: boolean;
}

/** The artifact a generation dispatch writes, and the readout recomputes. */
export interface GenerationReport {
  readonly kind: 'text2vis-generation-arm';
  readonly model: string;
  readonly window: string;
  /** `full` for the main arm, or the single mechanism withheld in an ablation variant. */
  readonly ablated: AblationMechanism | 'full';
  readonly rows: readonly GeneratedRow[];
  readonly usage: {
    readonly calls: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
  };
}

/** Bounded parallelism, identical to `llm.ts:pool` — two copies would be two wall clocks. */
export async function pool<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Ask the model for one program per row. The provider is injected so the whole arm runs against a
 * `createReplayProvider` in CI and against an HTTP provider on the runner — the same code, no mock.
 *
 * A call that throws is a skip with the reason, never a crash: one unreachable row cannot take the
 * reading down. A `length` finish reason is marked truncated and the caller refuses to publish,
 * because a cut program is not a program (the same rule the choice arm learned at 96 tokens).
 */
export async function generateArm(
  provider: {
    readonly model: string;
    complete(request: {
      messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[];
      maxTokens?: number;
      temperature?: number;
    }): Promise<{
      text: string;
      finishReason?: string;
      usage?: { promptTokens?: number; completionTokens?: number };
    }>;
  },
  rows: readonly { readonly id: string; readonly question: string; readonly label: string; readonly data: string }[],
  options: { readonly concurrency?: number; readonly maxTokens?: number; readonly ablate?: AblationMechanism } = {},
): Promise<GenerationReport> {
  const concurrency = options.concurrency ?? 6;
  const removed = options.ablate === undefined ? [] : [options.ablate];
  let promptTokens = 0;
  let completionTokens = 0;
  let calls = 0;
  const generated = await pool(rows, concurrency, async (row) => {
    const prompt = buildAblatedPrompt(buildGenerationPrompt(row.question, row.data), removed);
    const messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[] = [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ];
    calls += 1;
    let reply;
    try {
      reply = await provider.complete({
        messages,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        temperature: 0,
      });
    } catch {
      return { id: row.id, question: row.question, label: row.label, verdict: { kind: 'skip' as const, reason: 'call failed' }, truncated: false };
    }
    promptTokens += reply.usage?.promptTokens ?? 0;
    completionTokens += reply.usage?.completionTokens ?? 0;
    const truncated = reply.finishReason === 'length';
    const verdict = truncated
      ? ({ kind: 'skip' as const, reason: 'truncated: reply cut at the token cap' } as GenerationVerdict)
      : classifyGeneration(reply.text);
    return { id: row.id, question: row.question, label: row.label, verdict, truncated };
  });
  return {
    kind: 'text2vis-generation-arm',
    model: provider.model,
    window: `first ${String(rows.length)} questions`,
    ablated: options.ablate ?? 'full',
    rows: generated,
    usage: { calls, promptTokens, completionTokens },
  };
}

/** The shape assertion the readout and the workflow both run before trusting an artifact. */
export function assertGenerationReport(report: GenerationReport): void {
  if (report.kind !== 'text2vis-generation-arm') throw new Error('generation: not a generation report');
  if (report.rows.length === 0) throw new Error('generation: an empty arm is not a reading');
  const ids = new Set(report.rows.map((row) => row.id));
  if (ids.size !== report.rows.length) throw new Error('generation: duplicate row ids');
  for (const row of report.rows) {
    if (row.verdict.kind === 'code' && !staticAllowlist(row.verdict.code).ok) {
      throw new Error(`generation: row ${row.id} kept code the allowlist refuses`);
    }
  }
}

/** What a generation arm paid, in rows that drew and rows that were skipped. */
export function summarizeGeneration(report: GenerationReport): {
  readonly total: number;
  readonly coded: number;
  readonly skipped: number;
  readonly truncated: number;
} {
  return {
    total: report.rows.length,
    coded: report.rows.filter((row) => row.verdict.kind === 'code').length,
    skipped: report.rows.filter((row) => row.verdict.kind === 'skip').length,
    truncated: report.rows.filter((row) => row.truncated).length,
  };
}

/** Args for the generation command. `--limit` bounds a paired smoke run; `--ablate` selects a variant. */
export interface GenerateArgs {
  readonly artifact: string;
  readonly limit?: number;
  readonly ablate?: AblationMechanism;
}

export function parseGenerateArgs(argv: readonly string[]): GenerateArgs {
  let artifact: string | undefined;
  let limit: number | undefined;
  let ablate: AblationMechanism | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (flag === '--artifact' || flag === '--limit' || flag === '--ablate') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--artifact') artifact = value;
      else if (flag === '--limit') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0) throw new Error(`--limit needs a non-negative integer, got ${value}`);
        limit = n;
      } else {
        // `guard` is a runtime allowlist, not a prompt layer: it cannot be withheld by rewriting the
        // prompt, so an ablation dispatch must not accept it (its action is priced offline instead).
        if (!PROMPT_ABLATION_MECHANISMS.includes(value as (typeof PROMPT_ABLATION_MECHANISMS)[number])) {
          throw new Error(`--ablate needs one of ${PROMPT_ABLATION_MECHANISMS.join(', ')}, got ${value}`);
        }
        ablate = value as AblationMechanism;
      }
      index += 1;
      continue;
    }
    throw new Error(`unknown argument ${flag}: generation takes --artifact <path> [--limit <n>] [--ablate <mechanism>]`);
  }
  if (artifact === undefined) throw new Error('generation needs --artifact <path>');
  return { artifact, ...(limit === undefined ? {} : { limit }), ...(ablate === undefined ? {} : { ablate }) };
}

export interface GenerationRowInput {
  readonly id: string;
  readonly question: string;
  readonly label: string;
  readonly data: string;
}

export interface GenerateEntryOptions {
  readonly argv?: readonly string[];
  readonly env?: Record<string, string | undefined>;
  /** Scored rows; injected in tests. */
  readonly rows?: readonly GenerationRowInput[];
  /** Provider; injected in tests with a replay provider. */
  readonly provider?: Parameters<typeof generateArm>[0];
}

/**
 * Map a parsed corpus to the scored rows the arm asks, dropping labels the caller's family test
 * refuses. `isScored` is injected rather than importing `rule.ts`, so this module stays a pure leaf
 * and the family rule — which is the corpus's, not the generation arm's — is named at the call site.
 */
export function scoredGenerationRows(
  corpus: {
    readonly rows: readonly { readonly prompt: string; readonly chartType: string; readonly raw: Record<string, string | undefined> }[];
  },
  isScored: (label: string) => boolean,
): readonly GenerationRowInput[] {
  return corpus.rows
    .filter((row) => isScored(row.chartType))
    .map((row, index) => ({
      id: String(index),
      question: row.prompt,
      label: row.chartType,
      data: row.raw['Table Data'] ?? '',
    }));
}

/**
 * The provider a dispatch builds from its environment. Kept separate so the no-key refusal and the
 * endpoint defaults are testable without a real key — a test never reaches a network here.
 */
export function buildGenerationProvider(
  env: Record<string, string | undefined>,
  createHttpProvider: (options: { baseUrl: string; apiKey: string; model: string }) => Parameters<typeof generateArm>[0],
): Parameters<typeof generateArm>[0] {
  const key = env.LLM_API_KEY ?? env.DEEPSEEK_API_KEY;
  if (key === undefined || key === '') {
    throw new Error('text2vis generate: no key. Set LLM_API_KEY or DEEPSEEK_API_KEY in the environment, never in the repository');
  }
  return createHttpProvider({
    baseUrl: env.LLM_BASE_URL ?? 'https://api.deepseek.com',
    apiKey: key,
    model: env.LLM_MODEL ?? 'deepseek-chat',
  });
}

/**
 * The generation command. Writes one generation artifact; rendering and grading are separate steps
 * so each can be run and priced on its own. A dispatch without a key is refused before any work.
 */
export async function entryGenerate(
  argv1: string | undefined,
  moduleUrl: string,
  log: (line: string) => void,
  options: GenerateEntryOptions = {},
): Promise<number | undefined> {
  if (argv1 === undefined) return undefined;
  const { isEntry } = await import('./dataset.js');
  if (!isEntry(argv1, moduleUrl)) return undefined;
  try {
    const args = parseGenerateArgs(options.argv ?? []);
    const env = options.env ?? process.env;
    let rows = options.rows;
    if (rows === undefined) {
      const { loadText2Vis } = await import('./dataset.js');
      const { familyOfLabel } = await import('./rule.js');
      const { corpus, source, path } = await loadText2Vis();
      log(`text2vis generate: ${source} ${path}`);
      rows = scoredGenerationRows(corpus, (label) => familyOfLabel(label) !== undefined);
    }
    const selected = args.limit === undefined ? rows : rows.slice(0, args.limit);
    let provider = options.provider;
    if (provider === undefined) {
      const { createHttpProvider } = await import('@agentix-e/nl2charts-ai');
      provider = buildGenerationProvider(env, createHttpProvider);
    }
    const report = await generateArm(provider as Parameters<typeof generateArm>[0], selected, {
      ...(args.ablate === undefined ? {} : { ablate: args.ablate }),
    });
    assertGenerationReport(report);
    const summary = summarizeGeneration(report);
    if (summary.truncated > 0) {
      throw new Error(`text2vis generate: ${String(summary.truncated)} replies were cut at the token cap; refusing to publish a partial program`);
    }
    const { mkdir, writeFile, rename } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await mkdir(dirname(args.artifact), { recursive: true });
    await writeFile(`${args.artifact}.part`, `${JSON.stringify(report, null, 2)}\n`);
    await rename(`${args.artifact}.part`, args.artifact);
    log(`text2vis generate: ${JSON.stringify(summary)} → ${args.artifact}`);
    return 0;
  } catch (error) {
    log(`text2vis generate: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

void entryGenerate(process.argv[1], import.meta.url, (line) => process.stdout.write(`${line}\n`), {
  argv: process.argv.slice(2),
}).then((code) => {
  applyExitCode(code, process);
});
