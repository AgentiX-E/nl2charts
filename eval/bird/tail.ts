/**
 * Where the billable tail of the shipped prompt goes.
 *
 * A prefix cache cannot serve text that follows the per-question question: the question and its
 * evidence differ every call, so the cache stops before them and every token after that boundary
 * is billed at list price. This instrument cuts each template prompt into its sections with zero
 * model calls and allocates the artifact's own metered miss — `prompt - cached` — over the tail by
 * the section's share of the estimated tail tokens:
 *
 * - **prefix** — opening, constraints, worked examples, schema card and foreign keys; the cacheable
 *   part, priced from the artifact's own `tokens.cached`.
 * - **question** and **evidence** — per-question content that cannot be cached.
 * - **closing** — the template's closing instruction. It repeats for every question, yet it sits
 *   after the question, so a prefix cache cannot serve it and every case pays list price for it.
 * - **user-lead** and **user-question** — the user turn `buildAskMessages` sends for every arm:
 *   a fixed lead plus the question echoed a second time after the system prompt already carried it.
 *
 * The fixed closing, the fixed lead and the echoed question are the only tail tokens that could be
 * removed without losing any per-question information. Their sum is a **ceiling** on the bill-bearing
 * saving — an upper bound under this estimator, not a measurement — and any arm that trims them
 * still needs pre-registration and a paired accuracy run before a default could move. Nothing here
 * dispatches or changes a product default.
 *
 * The estimator is the same character-proportional `estimateTokens` the width sweep uses, so
 * absolute tokens are shares of one estimator rather than the provider's tokenizer; the allocation
 * to the bill uses the artifact's metered miss, not the estimate.
 *
 *   pnpm bench:bird:tail --artifact /path/to/bird-eval.json [--arm macsql-prompt] [--out path]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { estimateTokens } from '../../packages/ai/src/context-budget.js';
import { TEMPLATE_SHAPES } from '../../packages/ai/src/template.js';
import { cacheIdMessages } from './cache.js';
import type { CacheArtifact } from './cache.js';
import { ledgerOf, readArmTokens } from './card-sweep.js';
import type { TokenLedger } from './card-sweep.js';
import { resolveArm, resolveLayout } from './run.js';
import type { BirdLayout } from './run.js';

/** The sections, in the order the prompt reads them. */
export const TAIL_SECTIONS = ['prefix', 'question', 'evidence', 'closing', 'user-lead', 'user-question'] as const;
export type TailSectionId = (typeof TAIL_SECTIONS)[number];

export interface TemplatePromptParts {
  readonly prefix: string;
  readonly question: string;
  readonly evidence: string;
  readonly closing: string;
  readonly userLead: string;
  readonly userQuestion: string;
}

interface TailShape {
  readonly key: keyof TemplatePromptParts;
  /** Sits before the question, in the shared prefix the endpoint cached. */
  readonly cached: boolean;
  /** Repeats verbatim every case yet follows the question, so the prefix cache cannot serve it. */
  readonly billableFixed: boolean;
  /** Bytes repeated in the same request that already appear once. */
  readonly duplicate: boolean;
}

/** What each section is, in one table so the classifier cannot drift from the section list. */
export const TAIL_SHAPES: Readonly<Record<TailSectionId, TailShape>> = {
  prefix: { key: 'prefix', cached: true, billableFixed: false, duplicate: false },
  question: { key: 'question', cached: false, billableFixed: false, duplicate: false },
  evidence: { key: 'evidence', cached: false, billableFixed: false, duplicate: false },
  closing: { key: 'closing', cached: false, billableFixed: true, duplicate: false },
  'user-lead': { key: 'userLead', cached: false, billableFixed: true, duplicate: false },
  'user-question': { key: 'userQuestion', cached: false, billableFixed: false, duplicate: true },
};

const QUESTION_MARK = '\n【Question】\n';
const EVIDENCE_MARK = '\n【Evidence】\n';

/**
 * Cut one template prompt into its sections.
 *
 * The last occurrence of each heading is the live question block: the same headings also appear
 * inside the worked examples, which sit in the prefix. Every check is a refusal rather than a
 * clamp — a prompt whose blocks cannot be found is not a prompt this instrument can price.
 */
export function splitTemplatePrompt(system: string, user: string, closing: string): TemplatePromptParts {
  const questionAt = system.lastIndexOf(QUESTION_MARK);
  const evidenceAt = system.lastIndexOf(EVIDENCE_MARK);
  const closingAt = system.lastIndexOf(`\n\n${closing}`);
  if (questionAt === -1 || evidenceAt === -1 || closingAt === -1 || !(questionAt < evidenceAt && evidenceAt < closingAt)) {
    throw new Error('tail: the prompt does not carry the template 【Question】, 【Evidence】 and closing blocks in order');
  }
  if (!system.endsWith(closing)) throw new Error('tail: the system prompt does not end with the template closing');
  const questionText = system.slice(questionAt + QUESTION_MARK.length, evidenceAt);
  if (!user.endsWith(questionText)) throw new Error('tail: the user turn does not end with the question');
  return {
    prefix: system.slice(0, questionAt),
    question: system.slice(questionAt, evidenceAt),
    evidence: system.slice(evidenceAt, closingAt),
    closing: system.slice(closingAt),
    userLead: user.slice(0, user.length - questionText.length),
    userQuestion: questionText,
  };
}

export interface TailSection {
  readonly id: TailSectionId;
  readonly cached: boolean;
  readonly billableFixed: boolean;
  readonly duplicate: boolean;
  readonly charsMean: number;
  readonly tokensMean: number;
  readonly shareOfPromptPercent: number;
  /** Estimated tokens allocated to the artifact's metered miss; zero for the cached prefix. */
  readonly billTokensMean: number;
  readonly shareOfBillBearingPercent: number;
}

export interface TailEstimates {
  readonly totalTokensMean: number;
  readonly prefixTokensMean: number;
  readonly tailTokensMean: number;
  readonly billableFixedTokensMean: number;
  readonly duplicateTokensMean: number;
  readonly reducibleTokensMean: number;
  readonly reducibleShareOfTailPercent: number;
  readonly reducibleCeilingBillTokensMean: number;
  readonly reducibleCeilingShareOfBillBearingPercent: number;
}

export interface TailReport {
  readonly split: string;
  readonly arm: string;
  readonly source: { readonly path: string; readonly generatedAt?: string };
  readonly questions: number;
  readonly ledger: TokenLedger;
  readonly sections: readonly TailSection[];
  readonly estimates: TailEstimates;
  readonly verdict: string;
  readonly problems: readonly string[];
}

export interface TailSettings {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly out?: string;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sharePercent(part: number, whole: number): number {
  return whole === 0 ? 0 : round2((part / whole) * 100);
}

function emptyEstimates(): TailEstimates {
  return {
    totalTokensMean: 0,
    prefixTokensMean: 0,
    tailTokensMean: 0,
    billableFixedTokensMean: 0,
    duplicateTokensMean: 0,
    reducibleTokensMean: 0,
    reducibleShareOfTailPercent: 0,
    reducibleCeilingBillTokensMean: 0,
    reducibleCeilingShareOfBillBearingPercent: 0,
  };
}

function emptySections(): TailSection[] {
  return TAIL_SECTIONS.map((id) => ({
    id,
    cached: TAIL_SHAPES[id].cached,
    billableFixed: TAIL_SHAPES[id].billableFixed,
    duplicate: TAIL_SHAPES[id].duplicate,
    charsMean: 0,
    tokensMean: 0,
    shareOfPromptPercent: 0,
    billTokensMean: 0,
    shareOfBillBearingPercent: 0,
  }));
}

function tailProblems(questions: number, ledger: TokenLedger): string[] {
  const problems: string[] = [];
  if (questions === 0) problems.push('TAIL: no question was read');
  if (questions > 0 && ledger.billBearingMean === 0) {
    problems.push('TAIL: the artifact metered no bill-bearing tokens, so the tail has no bill to compare against');
  }
  return problems;
}

/** Price the sections of the shipped template prompt from one artifact, with zero model calls. */
export function runTail(settings: TailSettings): TailReport {
  const body = JSON.parse(readFileSync(settings.artifact, 'utf8')) as CacheArtifact & {
    split?: string;
    generatedAt?: string;
    cases?: readonly { readonly arm?: string; readonly id?: string | number }[];
  };
  const arm = resolveArm(settings.arm);
  if (arm === undefined) throw new Error(`${settings.layout.split}: there is no arm called ${settings.arm}`);
  if (arm.template === undefined) {
    throw new Error(`tail: arm ${settings.arm} sends the assembled skeleton, whose tail has no template blocks; this instrument reads template prompts`);
  }
  const closing = TEMPLATE_SHAPES[arm.template].closing;
  const ledger = ledgerOf(readArmTokens(body, settings.arm));
  const messages = cacheIdMessages(settings.arm, body, settings.layout);
  const caseIds = new Set(
    (body.cases ?? [])
      .filter((entry) => entry.arm === settings.arm && entry.id !== undefined)
      .map((entry) => String(entry.id)),
  );
  const allCases = body.cases ?? [];
  const rows = allCases.length === 0 ? messages : messages.filter((message) => caseIds.has(message.id));
  const split = body.split ?? settings.layout.split;
  const source = {
    path: settings.artifact,
    ...(body.generatedAt === undefined ? {} : { generatedAt: body.generatedAt }),
  };
  const problems = tailProblems(rows.length, ledger);
  if (rows.length === 0) {
    return {
      split,
      arm: settings.arm,
      source,
      questions: 0,
      ledger,
      sections: emptySections(),
      estimates: emptyEstimates(),
      verdict: 'no question was read',
      problems,
    };
  }
  const totals = new Map<TailSectionId, { chars: number; tokens: number }>(
    TAIL_SECTIONS.map((id) => [id, { chars: 0, tokens: 0 }]),
  );
  for (const row of rows) {
    const parts = splitTemplatePrompt(row.system, row.user, closing);
    for (const id of TAIL_SECTIONS) {
      const text = parts[TAIL_SHAPES[id].key];
      const total = totals.get(id) as { chars: number; tokens: number };
      total.chars += text.length;
      total.tokens += estimateTokens(text);
    }
  }
  const meanOf = (id: TailSectionId): { charsMean: number; tokensMean: number } => {
    const total = totals.get(id) as { chars: number; tokens: number };
    return { charsMean: round2(total.chars / rows.length), tokensMean: round2(total.tokens / rows.length) };
  };
  const means = new Map<TailSectionId, { charsMean: number; tokensMean: number }>(TAIL_SECTIONS.map((id) => [id, meanOf(id)]));
  const totalTokensMean = round2(TAIL_SECTIONS.reduce((sum, id) => sum + (means.get(id) as { tokensMean: number }).tokensMean, 0));
  const tailTokensMean = round2(
    TAIL_SECTIONS.filter((id) => !TAIL_SHAPES[id].cached).reduce((sum, id) => sum + (means.get(id) as { tokensMean: number }).tokensMean, 0),
  );
  const sections: TailSection[] = TAIL_SECTIONS.map((id) => {
    const mean = means.get(id) as { charsMean: number; tokensMean: number };
    const shape = TAIL_SHAPES[id];
    const billTokensMean = shape.cached
      ? 0
      : round2((ledger.missMean * sharePercent(mean.tokensMean, tailTokensMean)) / 100);
    return {
      id,
      cached: shape.cached,
      billableFixed: shape.billableFixed,
      duplicate: shape.duplicate,
      charsMean: mean.charsMean,
      tokensMean: mean.tokensMean,
      shareOfPromptPercent: sharePercent(mean.tokensMean, totalTokensMean),
      billTokensMean,
      shareOfBillBearingPercent: sharePercent(billTokensMean, ledger.billBearingMean),
    };
  });
  const sumOf = (predicate: (shape: TailShape) => boolean): number =>
    round2(
      TAIL_SECTIONS.filter((id) => predicate(TAIL_SHAPES[id])).reduce(
        (sum, id) => sum + (means.get(id) as { tokensMean: number }).tokensMean,
        0,
      ),
    );
  const billableFixedTokensMean = sumOf((shape) => shape.billableFixed);
  const duplicateTokensMean = sumOf((shape) => shape.duplicate);
  const reducibleTokensMean = round2(billableFixedTokensMean + duplicateTokensMean);
  const reducibleShareOfTailPercent = sharePercent(reducibleTokensMean, tailTokensMean);
  const reducibleCeilingBillTokensMean = round2((ledger.missMean * reducibleShareOfTailPercent) / 100);
  const estimates: TailEstimates = {
    totalTokensMean,
    prefixTokensMean: (means.get('prefix') as { tokensMean: number }).tokensMean,
    tailTokensMean,
    billableFixedTokensMean,
    duplicateTokensMean,
    reducibleTokensMean,
    reducibleShareOfTailPercent,
    reducibleCeilingBillTokensMean,
    reducibleCeilingShareOfBillBearingPercent: sharePercent(reducibleCeilingBillTokensMean, ledger.billBearingMean),
  };
  const cachedSharePercent = sharePercent(ledger.cachedMean, ledger.promptMean);
  const prefixSharePercent = sharePercent(estimates.prefixTokensMean, totalTokensMean);
  const verdict =
    `the prefix carries ${String(prefixSharePercent)}% of the estimated prompt tokens and the endpoint served ` +
    `${String(cachedSharePercent)}% of the metered prompt from cache; ${String(reducibleTokensMean)} of the ` +
    `${String(tailTokensMean)} estimated tail tokens (${String(estimates.reducibleShareOfTailPercent)}%) are fixed or ` +
    `duplicated text after the question, so removing what the prefix cache cannot serve could save at most ` +
    `${String(reducibleCeilingBillTokensMean)} bill-bearing tokens a case ` +
    `(${String(estimates.reducibleCeilingShareOfBillBearingPercent)}% of the bill-bearing ledger) — a ceiling ` +
    'that only a pre-registered paired accuracy run can test';
  return {
    split,
    arm: settings.arm,
    source,
    questions: rows.length,
    ledger,
    sections,
    estimates,
    verdict,
    problems,
  };
}

/** Human-readable lines for one tail report. */
export function describeTail(report: TailReport): readonly string[] {
  const cachedSharePercent = sharePercent(report.ledger.cachedMean, report.ledger.promptMean);
  const lines = [
    `tail audit · ${report.arm} · ${report.split} · ${String(report.questions)} question(s) · ` +
      `ledger: prompt ${String(report.ledger.promptMean)} (cached ${String(report.ledger.cachedMean)}, ${String(cachedSharePercent)}%), ` +
      `completion ${String(report.ledger.completionMean)}, bill-bearing ${String(report.ledger.billBearingMean)}`,
  ];
  for (const section of report.sections) {
    const role = section.cached ? 'cached-prefix' : section.billableFixed ? 'fixed-tail' : section.duplicate ? 'duplicate' : 'dynamic-tail';
    lines.push(
      `  ${section.id.padEnd(14)} ${String(section.tokensMean).padStart(8)} est tokens (${String(section.shareOfPromptPercent)}% of prompt) · ` +
        `bill ${String(section.billTokensMean)} (${String(section.shareOfBillBearingPercent)}% of bill) · ${role}`,
    );
  }
  lines.push(`  ${report.verdict}`);
  return lines;
}

export interface TailOptions {
  readonly root: string;
  readonly artifact: string;
  readonly arm: string;
  readonly layout: BirdLayout;
  readonly out: string;
}

export function resolveTailSettings(
  argv: readonly string[],
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): TailOptions {
  const takesValue = new Set(['--artifact', '--arm', '--out']);
  let artifact: string | undefined;
  let arm = 'macsql-prompt';
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (!takesValue.has(token)) {
      throw new Error(`unrecognized argument ${token}: this harness takes --artifact, --arm and --out`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (token === '--artifact') artifact = value;
    else if (token === '--arm') arm = value;
    else out = value;
    index += 1;
  }
  const layout = resolveLayout(env, root);
  return {
    root,
    artifact: artifact === undefined ? layout.out : artifact,
    arm,
    layout,
    out: out ?? join(root, 'eval/out', `tail-${arm}-${layout.split}.json`),
  };
}

export interface TailMainDeps {
  readonly run?: (settings: TailOptions) => TailReport;
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  root = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: TailMainDeps = {},
): number {
  const settings = resolveTailSettings(argv, root, env);
  const report = (deps.run ?? runTail)(settings);
  mkdirSync(dirname(settings.out), { recursive: true });
  writeFileSync(settings.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const line of describeTail(report)) console.log(line);
  console.log(`  written to ${settings.out}`);
  for (const problem of report.problems) console.log(`  ${problem}`);
  return report.problems.length === 0 ? 0 : 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
