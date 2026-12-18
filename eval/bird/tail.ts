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
 * The two single-lever candidates this audit priced, one section each.
 *
 * Both are opt-in arms on the shipped template, defined in `run.ts` and implemented in the prompt
 * builder (`userLeadOnly` in `pipeline.ts`, `closingFirst` in `template.ts`). A candidate has
 * never been dispatched, so its report prices the saving from its parent's metered ledger: the
 * section's allocated bill tokens are the **ceiling** of what moving or removing it can save, and
 * the rendered prompt is verified against the declared transform on every question before the
 * ceiling is printed. Nothing here spends a call.
 */
export const TAIL_CANDIDATES = ['tail-user-lead', 'tail-closing-first'] as const;
export type TailCandidateId = (typeof TAIL_CANDIDATES)[number];

export interface TailCandidateSpec {
  readonly arm: TailCandidateId;
  /** The shipped arm each candidate is one lever away from. */
  readonly parent: string;
  /** The prompt option the candidate turns on. */
  readonly lever: 'userLeadOnly' | 'closingFirst';
  /** The tail section the lever takes out of the billable tail. */
  readonly section: TailSectionId;
  /** `removed` deletes the section; `moved-to-prefix` moves it before the question into the cache. */
  readonly action: 'removed' | 'moved-to-prefix';
  readonly mechanism: string;
}

export const TAIL_CANDIDATE_SPECS: Readonly<Record<TailCandidateId, TailCandidateSpec>> = {
  'tail-user-lead': {
    arm: 'tail-user-lead',
    parent: 'macsql-prompt',
    lever: 'userLeadOnly',
    section: 'user-question',
    action: 'removed',
    mechanism:
      'send only the fixed lead in the user turn: the question already appears once in the system prompt, and the echoed copy follows the cached prefix',
  },
  'tail-closing-first': {
    arm: 'tail-closing-first',
    parent: 'macsql-prompt',
    lever: 'closingFirst',
    section: 'closing',
    action: 'moved-to-prefix',
    mechanism:
      'render the fixed closing instruction before the 【Question】 block, so the shared prefix cache serves it instead of every case billing it at list price',
  },
};

/** The candidate spec for an arm name, or undefined for a metered arm. */
export function tailCandidateOf(name: string): TailCandidateSpec | undefined {
  return (TAIL_CANDIDATES as readonly string[]).includes(name)
    ? TAIL_CANDIDATE_SPECS[name as TailCandidateId]
    : undefined;
}

/**
 * The conditional two-lever combination, designed but never registered or dispatched.
 *
 * The two single-lever candidates touch disjoint sections of the same parent ledger, so a
 * combined prompt can be priced as the sum of their ceilings. It is two levers from
 * `macsql-prompt`, which would break the one-lever `PAIRS` invariant in `run.ts`, so no arm of
 * this name exists: `resolveArm` refuses it and `ON_DEMAND_ARMS` does not carry it. The gate
 * below only opens after both single-lever candidates survived their first paired run and a
 * second confirming dispatch; even then the combination needs its own pre-registration and
 * ceiling approval before anything could be dispatched.
 */
export const TAIL_COMBINATION = {
  arm: 'tail-user-lead-closing-first',
  parent: 'macsql-prompt',
  levers: ['userLeadOnly', 'closingFirst'],
  sections: ['user-question', 'closing'],
  conditionalOn: ['tail-user-lead', 'tail-closing-first'],
  confirmationsRequired: 2,
  registered: false,
  dispatchable: false,
} as const;

export type TailCombinationArm = (typeof TAIL_COMBINATION)['arm'];

/** What the combined prompt is worth on the parent ledger, under both cache assumptions. */
export interface TailCombinationEstimate {
  readonly arm: TailCombinationArm;
  readonly parent: string;
  readonly levers: readonly string[];
  readonly sections: readonly TailSectionId[];
  /** Ceiling if both sections leave the billable tail: the sum of their allocated bill tokens. */
  readonly ceilingBillTokensMean: number;
  readonly ceilingShareOfBillBearingPercent: number;
  readonly parentBillBearingMean: number;
  /** Estimated bill if the moved closing is served from the prefix cache like the parent prefix. */
  readonly ifClosingCachedBillBearingMean: number;
  /** Estimated bill if the moved closing is not cached: only the duplicate question is removed. */
  readonly ifClosingNotCachedBillBearingMean: number;
  readonly conditional: true;
  readonly registered: boolean;
  readonly dispatchable: boolean;
  readonly verifiedQuestions: number;
  readonly mismatches: number;
  readonly problems: readonly string[];
}

/** A single-lever candidate's outcome as the combination gate reads it. */
export interface TailCombinationCandidateVerdict {
  readonly action: 'confirm' | 'close' | 'unreadable';
  readonly confirmations: number;
}

export interface TailCombinationGate {
  readonly arm: TailCombinationArm;
  readonly eligible: boolean;
  readonly requiredConfirmations: number;
  readonly reasons: readonly string[];
}

/**
 * Decide whether both single-lever candidates have earned a combined pre-registration.
 *
 * A `confirm` verdict only earns a second confirming dispatch; the combination is two levers
 * away from the parent, so it waits until both candidates confirmed twice. The reasons name
 * the candidate and the missing step, never a silent false.
 */
export function tailCombinationGate(input: {
  readonly userLead: TailCombinationCandidateVerdict;
  readonly closingFirst: TailCombinationCandidateVerdict;
}): TailCombinationGate {
  const reasons: string[] = [];
  const inspect = (name: string, verdict: TailCombinationCandidateVerdict): void => {
    if (verdict.action !== 'confirm') {
      reasons.push(`${name} is ${verdict.action}, not confirm`);
    } else if (verdict.confirmations < TAIL_COMBINATION.confirmationsRequired) {
      reasons.push(
        `${name} has ${String(verdict.confirmations)} confirmation(s); ${String(TAIL_COMBINATION.confirmationsRequired)} ` +
          'are required before a two-lever arm may be pre-registered for dispatch',
      );
    }
  };
  inspect('tail-user-lead', input.userLead);
  inspect('tail-closing-first', input.closingFirst);
  return {
    arm: TAIL_COMBINATION.arm,
    eligible: reasons.length === 0,
    requiredConfirmations: TAIL_COMBINATION.confirmationsRequired,
    reasons,
  };
}

/**
 * Price the conditional combination from the parent report's sections and metered ledger.
 *
 * The two sections are disjoint by construction; a report missing either is refused rather
 * than priced from a partial tail. The paired band is an estimator range, not a measurement.
 */
export function estimateTailCombination(
  basis: TailCandidateBasis,
  check: TailTransformCheck = { verified: 0, mismatches: 0, problems: [] },
): TailCombinationEstimate {
  const pick = (id: TailSectionId): TailSection => {
    const found = basis.sections.find((entry) => entry.id === id);
    if (found === undefined) {
      throw new Error(`tail: the report has no ${id} section to price ${TAIL_COMBINATION.arm}`);
    }
    return found;
  };
  const moved = pick('closing');
  const removed = pick('user-question');
  const ceiling = round2(moved.billTokensMean + removed.billTokensMean);
  return {
    arm: TAIL_COMBINATION.arm,
    parent: TAIL_COMBINATION.parent,
    levers: [...TAIL_COMBINATION.levers],
    sections: [...TAIL_COMBINATION.sections],
    ceilingBillTokensMean: ceiling,
    ceilingShareOfBillBearingPercent: sharePercent(ceiling, basis.ledger.billBearingMean),
    parentBillBearingMean: basis.ledger.billBearingMean,
    ifClosingCachedBillBearingMean: round2(basis.ledger.billBearingMean - ceiling),
    ifClosingNotCachedBillBearingMean: round2(basis.ledger.billBearingMean - removed.billTokensMean),
    conditional: true,
    registered: TAIL_COMBINATION.registered,
    dispatchable: TAIL_COMBINATION.dispatchable,
    verifiedQuestions: check.verified,
    mismatches: check.mismatches,
    problems: check.problems,
  };
}

/** One prompt as the transform check reads it: the question id and the two turns. */
export interface TailPromptRow {
  readonly id: string;
  readonly system: string;
  readonly user: string;
}

/** The outcome of checking a candidate's rendered prompt against its declared single-lever change. */
export interface TailTransformCheck {
  readonly verified: number;
  readonly mismatches: number;
  readonly problems: readonly string[];
}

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

/**
 * Check that a candidate arm renders the parent prompt with exactly the one declared change.
 *
 * A candidate whose rendered prompt is not the transform its name claims is a measurement of
 * another prompt, so every case is compared against the parent render — the same message builder
 * both arms take. The expected order for `moved-to-prefix` is the parent with the closing line
 * cut from the end and placed before the live 【Question】 block; the same one-separator
 * rearrangement the renderer writes.
 */
export function verifyTailTransform(
  candidate: TailCandidateId,
  baseline: readonly TailPromptRow[],
  challenger: ReadonlyMap<string, { readonly system: string; readonly user: string }>,
  closing: string,
): TailTransformCheck {
  const spec = TAIL_CANDIDATE_SPECS[candidate];
  let verified = 0;
  let mismatches = 0;
  const problems: string[] = [];
  for (const row of baseline) {
    const other = challenger.get(row.id);
    if (other === undefined) {
      mismatches += 1;
      problems.push(`TAIL: ${candidate} render is missing question ${row.id}`);
      continue;
    }
    const parts = splitTemplatePrompt(row.system, row.user, closing);
    let mismatch: string | undefined;
    if (spec.action === 'moved-to-prefix') {
      const expected = `${parts.prefix}\n${closing}\n\n${parts.question.slice(1)}${parts.evidence}`;
      if (other.user !== row.user) mismatch = 'user turn changed';
      else if (other.system !== expected) mismatch = 'system turn is not the parent with the closing moved before 【Question】';
    } else if (other.user !== parts.userLead) {
      mismatch = 'user turn is not the parent lead alone';
    } else if (other.system !== row.system) {
      mismatch = 'system turn changed';
    }
    if (mismatch === undefined) verified += 1;
    else {
      mismatches += 1;
      problems.push(`TAIL: ${candidate} differs from the declared single-lever transform on question ${row.id}: ${mismatch}`);
    }
  }
  return { verified, mismatches, problems };
}

/**
 * Check that a combined render is the parent with both declared single-lever changes at once.
 *
 * The expected system turn is the parent with the closing moved before the live 【Question】
 * block; the expected user turn is the fixed lead alone. A render that makes only one change
 * is a measurement of a single-lever arm and is refused here.
 */
export function verifyCombinedTransform(
  baseline: readonly TailPromptRow[],
  challenger: ReadonlyMap<string, { readonly system: string; readonly user: string }>,
  closing: string,
): TailTransformCheck {
  let verified = 0;
  let mismatches = 0;
  const problems: string[] = [];
  for (const row of baseline) {
    const other = challenger.get(row.id);
    if (other === undefined) {
      mismatches += 1;
      problems.push(`TAIL: ${TAIL_COMBINATION.arm} render is missing question ${row.id}`);
      continue;
    }
    const parts = splitTemplatePrompt(row.system, row.user, closing);
    const expected = `${parts.prefix}\n${closing}\n\n${parts.question.slice(1)}${parts.evidence}`;
    let mismatch: string | undefined;
    if (other.user !== parts.userLead) mismatch = 'user turn is not the parent lead alone';
    else if (other.system !== expected) mismatch = 'system turn is not the parent with the closing moved before 【Question】';
    if (mismatch === undefined) verified += 1;
    else {
      mismatches += 1;
      problems.push(
        `TAIL: ${TAIL_COMBINATION.arm} differs from the declared two-lever transform on question ${row.id}: ${mismatch}`,
      );
    }
  }
  return { verified, mismatches, problems };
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

/** The bill and section information a candidate estimate is computed from. */
export interface TailCandidateBasis {
  readonly questions: number;
  readonly ledger: TokenLedger;
  readonly sections: readonly TailSection[];
}

/** What one single-lever candidate is worth on the shipped ledger, as a ceiling. */
export interface TailCandidateEstimate {
  readonly arm: TailCandidateId;
  readonly parent: string;
  readonly lever: TailCandidateSpec['lever'];
  readonly section: TailSectionId;
  readonly action: TailCandidateSpec['action'];
  readonly mechanism: string;
  /** Estimated tokens the section carries a case, on the report's character-proportional estimator. */
  readonly sectionTokensMean: number;
  /** Ceiling of the bill-bearing saving: the section's allocated share of the metered miss. */
  readonly ceilingBillTokensMean: number;
  readonly ceilingShareOfBillBearingPercent: number;
  /** Parent bill-bearing ledger less the ceiling: what the candidate would be judged against. */
  readonly estimatedBillBearingMean: number;
  /** Questions whose rendered candidate prompt matched the declared transform. */
  readonly verifiedQuestions: number;
  readonly mismatches: number;
  readonly problems: readonly string[];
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
  /** The arm whose metered ledger priced the sections; equals `arm` unless `arm` is a candidate. */
  readonly ledgerArm: string;
  readonly source: { readonly path: string; readonly generatedAt?: string };
  readonly questions: number;
  readonly ledger: TokenLedger;
  readonly sections: readonly TailSection[];
  readonly estimates: TailEstimates;
  /** Present when `arm` is one of `TAIL_CANDIDATES`. */
  readonly candidate?: TailCandidateEstimate;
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

/**
 * Price one candidate from the parent report's sections and metered ledger.
 *
 * The ceiling is the section's allocated bill tokens (`billTokensMean`) — the same allocation
 * every section of the report carries — and the candidate's estimated bill-bearing ledger is the
 * parent's less that ceiling. The numbers are estimates on the tail estimator's scale, not a
 * measurement: only a pre-registered paired run can test what the candidate actually bills.
 */
export function estimateTailCandidate(
  basis: TailCandidateBasis,
  arm: TailCandidateId,
  check: TailTransformCheck = { verified: 0, mismatches: 0, problems: [] },
): TailCandidateEstimate {
  const spec = TAIL_CANDIDATE_SPECS[arm];
  const section = basis.sections.find((entry) => entry.id === spec.section);
  if (section === undefined) throw new Error(`tail: the report has no ${spec.section} section to price ${arm}`);
  return {
    arm,
    parent: spec.parent,
    lever: spec.lever,
    section: spec.section,
    action: spec.action,
    mechanism: spec.mechanism,
    sectionTokensMean: section.tokensMean,
    ceilingBillTokensMean: section.billTokensMean,
    ceilingShareOfBillBearingPercent: section.shareOfBillBearingPercent,
    estimatedBillBearingMean: round2(basis.ledger.billBearingMean - section.billTokensMean),
    verifiedQuestions: check.verified,
    mismatches: check.mismatches,
    problems: check.problems,
  };
}

/** The verdict line for one candidate estimate. */
function candidateVerdict(estimate: TailCandidateEstimate): string {
  const what =
    estimate.action === 'removed'
      ? `removes the ${estimate.section} section`
      : `moves the ${estimate.section} section before the question into the shared prefix`;
  return (
    `candidate ${estimate.arm} (${estimate.lever}) ${what}: ${String(estimate.sectionTokensMean)} estimated tokens a case, ` +
    `at most ${String(estimate.ceilingBillTokensMean)} bill-bearing tokens a case ` +
    `(${String(estimate.ceilingShareOfBillBearingPercent)}% of the bill-bearing ledger), estimated bill-bearing ` +
    `${String(estimate.estimatedBillBearingMean)}; the declared transform matched ` +
    `${String(estimate.verifiedQuestions)} of ${String(estimate.verifiedQuestions + estimate.mismatches)} question(s) ` +
    `against ${estimate.parent} — a ceiling that only a pre-registered paired accuracy run can test`
  );
}

/** Price the sections of the shipped template prompt from one artifact, with zero model calls. */
export function runTail(settings: TailSettings): TailReport {
  const body = JSON.parse(readFileSync(settings.artifact, 'utf8')) as CacheArtifact & {
    split?: string;
    generatedAt?: string;
    cases?: readonly { readonly arm?: string; readonly id?: string | number }[];
  };
  const candidateId = tailCandidateOf(settings.arm) === undefined ? undefined : (settings.arm as TailCandidateId);
  const ledgerArm = candidateId === undefined ? settings.arm : TAIL_CANDIDATE_SPECS[candidateId].parent;
  const arm = resolveArm(ledgerArm);
  if (arm === undefined) throw new Error(`${settings.layout.split}: there is no arm called ${ledgerArm}`);
  if (arm.template === undefined) {
    throw new Error(`tail: arm ${ledgerArm} sends the assembled skeleton, whose tail has no template blocks; this instrument reads template prompts`);
  }
  const closing = TEMPLATE_SHAPES[arm.template].closing;
  const ledger = ledgerOf(readArmTokens(body, ledgerArm));
  const messages = cacheIdMessages(ledgerArm, body, settings.layout);
  const caseIds = new Set(
    (body.cases ?? [])
      .filter((entry) => entry.arm === ledgerArm && entry.id !== undefined)
      .map((entry) => String(entry.id)),
  );
  const allCases = body.cases ?? [];
  const rows = allCases.length === 0 ? messages : messages.filter((message) => caseIds.has(message.id));
  const split = body.split ?? settings.layout.split;
  const source = {
    path: settings.artifact,
    ...(body.generatedAt === undefined ? {} : { generatedAt: body.generatedAt }),
  };
  const problems: string[] = tailProblems(rows.length, ledger);
  if (rows.length === 0) {
    const sections = emptySections();
    const estimates = emptyEstimates();
    const candidate =
      candidateId === undefined ? undefined : estimateTailCandidate({ questions: 0, ledger, sections }, candidateId);
    return {
      split,
      arm: settings.arm,
      ledgerArm,
      source,
      questions: 0,
      ledger,
      sections,
      estimates,
      ...(candidate === undefined ? {} : { candidate }),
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
  let candidate: TailCandidateEstimate | undefined;
  if (candidateId !== undefined) {
    const candidateMessages = cacheIdMessages(candidateId, body, settings.layout);
    const challenger = new Map(candidateMessages.map((message) => [message.id, { system: message.system, user: message.user }]));
    const check = verifyTailTransform(candidateId, rows, challenger, closing);
    problems.push(...check.problems);
    candidate = estimateTailCandidate({ questions: rows.length, ledger, sections }, candidateId, check);
  }
  const cachedSharePercent = sharePercent(ledger.cachedMean, ledger.promptMean);
  const prefixSharePercent = sharePercent(estimates.prefixTokensMean, totalTokensMean);
  const headline = candidate === undefined ? undefined : candidateVerdict(candidate);
  const verdict =
    headline ??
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
    ledgerArm,
    source,
    questions: rows.length,
    ledger,
    sections,
    estimates,
    ...(candidate === undefined ? {} : { candidate }),
    verdict,
    problems,
  };
}

/** Human-readable lines for one tail report. */
export function describeTail(report: TailReport): readonly string[] {
  const cachedSharePercent = sharePercent(report.ledger.cachedMean, report.ledger.promptMean);
  const ledgerNote = report.ledgerArm === report.arm ? '' : ` (ledger from ${report.ledgerArm})`;
  const lines = [
    `tail audit · ${report.arm} · ${report.split} · ${String(report.questions)} question(s) · ` +
      `ledger${ledgerNote}: prompt ${String(report.ledger.promptMean)} (cached ${String(report.ledger.cachedMean)}, ${String(cachedSharePercent)}%), ` +
      `completion ${String(report.ledger.completionMean)}, bill-bearing ${String(report.ledger.billBearingMean)}`,
  ];
  for (const section of report.sections) {
    const role = section.cached ? 'cached-prefix' : section.billableFixed ? 'fixed-tail' : section.duplicate ? 'duplicate' : 'dynamic-tail';
    lines.push(
      `  ${section.id.padEnd(14)} ${String(section.tokensMean).padStart(8)} est tokens (${String(section.shareOfPromptPercent)}% of prompt) · ` +
        `bill ${String(section.billTokensMean)} (${String(section.shareOfBillBearingPercent)}% of bill) · ${role}`,
    );
  }
  if (report.candidate !== undefined) {
    const candidate = report.candidate;
    lines.push(
      `  candidate ${candidate.arm} · lever ${candidate.lever} · section ${candidate.section} (${candidate.action}) · ` +
        `est ${String(candidate.sectionTokensMean)} tokens · ceiling ${String(candidate.ceilingBillTokensMean)} bill ` +
        `(${String(candidate.ceilingShareOfBillBearingPercent)}% of bill) · estimated bill-bearing ${String(candidate.estimatedBillBearingMean)} · ` +
        `transform verified ${String(candidate.verifiedQuestions)}/${String(candidate.verifiedQuestions + candidate.mismatches)}`,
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
