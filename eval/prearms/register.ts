/**
 * Cross-domain zero-call pre-arm register: designs, cost ceilings, bars and the dispatch gate.
 *
 * Rounds 369-412 surveyed the training-free competitors in all four domains and closed most of
 * their mechanisms one axis at a time. What was missing is one machine-readable register that
 * states, for the mechanisms still worth naming, five things before any money can be spent:
 *
 * - the competitor claim and the local closed lever that owns the same axis, refusing a cited
 *   lever the registry does not hold;
 * - the benchmark denominator and the net-win bar derived from it (`ceil(n * minDeltaPp / 100)`);
 * - the zero-call ceiling, when one exists, and whether it clears that bar;
 * - the CNY cost ceiling, projected from a measured token basis or a measured arm bill with the
 *   same 1.5 safety multiple the dispatch gate applies, never from a hand-typed estimate;
 * - the approval state: registered, ceilingApproved and dispatched, all false until an owner
 *   explicitly approves a ceiling.
 *
 * A candidate can only become `ready-for-approval` when its zero-call ceiling clears the bar and
 * its cost basis is a paid one; even then it is dispatchable only when registration and ceiling
 * approval are both recorded. The committed register contains zero approved arms, so this tool
 * cannot start a paid run: `--check` is a gate, not a dispatcher. Every number is recomputed from
 * the committed ledgers and the price table, so a drifted denominator, a renamed closed lever, a
 * missing evidence file or a cheaper invented price fails the gate.
 *
 * ## Product grounding and evidence identity
 *
 * The register also reads the committed four-domain shipment manifest and rebuilds each domain
 * winner's accuracy from its own `correct / total` and its cost-normalized score from its own
 * cost unit and value. Where the manifest carries the same ledger the register bar is priced on
 * (BIRD dev, CypherBench, Spider4SPARQL) the two denominators must agree; the manifest's
 * Text2Vis baseline is a different corpus from the register's nvbench 2.0 bar, so it is verified
 * internally without equating the two populations. Every cited evidence file is hashed with
 * SHA-256 and must match the digest pinned beside it in the register, so a silently edited
 * evidence file cannot leave a stale design passing the gate.
 *
 *   tsx eval/prearms/register.ts --check
 *   tsx eval/prearms/register.ts --out readings/413/prearm-register-413.json
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNotClosed, normalizeName } from '../../tools/check-closed-levers.mjs';
import type { LeverRegistry } from '../../tools/check-closed-levers.mjs';
import { runIfEntry } from '../graph/entry.js';
import { EXPECTED as NVBENCH2 } from '../nvbench2/check.js';
import { billOf } from '../price.js';
import { SAFETY_MULTIPLE } from '../bird/spend.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** Where the committed register lives, relative to the repository root. */
export const DEFAULT_REGISTER_PATH = 'eval/prearms/designs.json';

/** Where the four-domain product shipment manifest lives, relative to the repository root. */
export const SHIPMENT_MANIFEST_PATH = 'eval/shipment-manifest.json';

export const DOMAINS = ['text2sql', 'text2viz', 'text2cypher', 'text2sparql'] as const;
export type Domain = (typeof DOMAINS)[number];

export const STATUSES = [
  'measured-closed',
  'below-bar',
  'blocked',
  'training-dependent',
  'ready-for-approval',
] as const;
export type CandidateStatus = (typeof STATUSES)[number];

export interface Benchmark {
  readonly domain: Domain;
  readonly scored: number;
  readonly metric: string;
}

export type BenchmarkMap = Readonly<Record<string, Benchmark>>;

export type CostUnit = 'tokensPerCase' | 'yuanPerCase';

/** One domain's winning shipment reading, rebuilt from the manifest's own candidate row. */
export interface ShipmentAnchor {
  readonly domain: Domain;
  readonly winner: string;
  readonly correct: number;
  readonly total: number;
  readonly accuracyPercent: number;
  readonly costUnit: CostUnit;
  readonly costValue: number;
  readonly normalizedScore: number | null;
  readonly ledgerPath: string;
}

export type ShipmentAnchors = Readonly<Record<Domain, ShipmentAnchor>>;

/** SHA-256 of one cited evidence file, pinned in the register and echoed in the report. */
export interface EvidenceDigest {
  readonly path: string;
  readonly sha256: string;
}

export interface TokenCostBasis {
  readonly kind: 'token';
  readonly model: string;
  readonly promptTokensPerCase: number;
  readonly cachedPromptTokensPerCase: number;
  readonly completionTokensPerCase: number;
  readonly callsPerCase: number;
  readonly basisNote?: string;
}

export interface MeasuredCostBasis {
  readonly kind: 'measured';
  readonly measuredYuan: number;
  readonly scored: number;
  readonly callsPerCase: number;
  readonly candidateCallsPerCase: number;
  readonly basisNote?: string;
}

export interface ZeroCostBasis {
  readonly kind: 'zero-call';
  readonly basisNote?: string;
}

export type CostBasis = TokenCostBasis | MeasuredCostBasis | ZeroCostBasis;

export interface CostProjection {
  readonly kind: CostBasis['kind'];
  readonly perCaseYuan: number;
  readonly projectedYuan: number;
  readonly ceilingYuan: number;
}

export interface BarSpec {
  readonly metric: string;
  readonly denominator: number;
  readonly minDeltaPp: number;
  readonly alpha: number;
}

export interface ZeroCallCeiling {
  readonly kind: 'net-wins' | 'delta-pp';
  readonly value: number;
  readonly source: string;
}

export interface Approval {
  readonly registered: boolean;
  readonly ceilingApproved: boolean;
  readonly dispatched: boolean;
}

export interface ReportCandidate {
  readonly id: string;
  readonly domain: Domain;
  readonly status: CandidateStatus;
  readonly benchmark: string;
  readonly requiredNetWins: number;
  readonly ceilingMeetsBar: boolean | null;
  readonly cost: CostProjection | null;
  readonly evidence: readonly EvidenceDigest[];
  readonly approval: Approval;
  readonly dispatchable: boolean;
}

export interface PrearmReport {
  readonly schemaVersion: 1;
  readonly kind: 'prearm-design-report';
  readonly generatedBy: 'eval/prearms/register.ts';
  readonly ok: true;
  readonly closedLevers: { readonly total: number; readonly byDomain: Readonly<Record<Domain, number>> };
  readonly benchmarks: BenchmarkMap;
  readonly shipment: ShipmentAnchors;
  readonly candidates: readonly ReportCandidate[];
  readonly decision: {
    readonly action: 'dispatchable' | 'awaiting-approval' | 'no-dispatch';
    readonly reason: string;
    readonly awaitingApproval: readonly string[];
    readonly dispatchable: readonly string[];
  };
  readonly refusals: readonly string[];
}

interface Analysis {
  readonly problems: string[];
  readonly closed: LeverRegistry | null;
  readonly benchmarks: BenchmarkMap | null;
  readonly anchors: ShipmentAnchors | null;
  readonly entries: readonly ReportCandidate[];
}

const MANIFEST_LEDGER: Readonly<Record<Domain, string>> = {
  text2sql: 'eval/bird/shipment.json',
  text2cypher: 'eval/graph/default-arm.json',
  text2sparql: 'eval/baseline/spider4sparql-arm.json',
  text2viz: 'eval/text2vis/baseline.json',
};

const COST_SCALE: Readonly<Record<CostUnit, number>> = { tokensPerCase: 1000, yuanPerCase: 1 };

/** The register benchmarks whose population is the same ledger the manifest anchors. */
const ALIGNED_BENCHMARK: Readonly<Partial<Record<Domain, string>>> = {
  text2sql: 'bird-dev',
  text2cypher: 'cypherbench-test',
  text2sparql: 'spider4sparql-dev',
};

interface CliOptions {
  readonly check: boolean;
  readonly out?: string;
  readonly file?: string;
}

export interface MainDeps {
  readonly root?: string;
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
  readonly write?: typeof writeFileSync;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`prearm register: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`prearm register: ${label} must be a positive integer`);
  }
  return value;
}

function readJson(root: string, relPath: string): unknown {
  const path = resolve(root, relPath);
  if (!existsSync(path)) throw new Error(`prearm register: missing ${relPath}`);
  let text: string;
  text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`prearm register: invalid JSON in ${relPath}`);
  }
}

/** Read the four-domain denominators from their own ledgers, never from a copied constant. */
export function loadBenchmarks(root: string): Record<string, Benchmark> {
  const shipment = asRecord(readJson(root, 'eval/bird/shipment.json'), 'shipment');
  if (!Array.isArray(shipment.decisions) || shipment.decisions.length === 0) {
    throw new Error('prearm register: shipment.decisions must be a non-empty array');
  }
  const decision = asRecord(shipment.decisions[shipment.decisions.length - 1], 'shipment decision');
  const challenger = asRecord(decision.challenger, 'shipment challenger');
  const cypher = asRecord(readJson(root, 'eval/graph/default-arm.json'), 'default arm');
  const cypherEvidence = asRecord(cypher.evidence, 'default arm evidence');
  const sparql = asRecord(readJson(root, 'eval/baseline/spider4sparql-arm.json'), 'sparql arm');
  return {
    'bird-dev': { domain: 'text2sql', scored: positiveInteger(challenger.total, 'shipment challenger total'), metric: 'EX' },
    'cypherbench-test': {
      domain: 'text2cypher',
      scored: positiveInteger(cypherEvidence.total, 'default arm total'),
      metric: 'EX',
    },
    'spider4sparql-dev': {
      domain: 'text2sparql',
      scored: positiveInteger(sparql.scored, 'sparql arm scored'),
      metric: 'EA',
    },
    'nvbench2-dev': { domain: 'text2viz', scored: NVBENCH2.splits.dev.questions, metric: 'F1@3' },
    'nvbench2-test': { domain: 'text2viz', scored: NVBENCH2.splits.test.questions, metric: 'F1@3' },
  };
}

/** Read the closed-lever registry that every candidate's mapping is checked against. */
export function readClosedRegistry(root: string): LeverRegistry {
  const parsed = asRecord(readJson(root, 'eval/baseline/closed-levers.json'), 'closed-levers');
  if (!Array.isArray(parsed.levers)) {
    throw new Error('prearm register: closed-levers.levers must be an array');
  }
  return parsed as unknown as LeverRegistry;
}

function sameMembers(actual: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((item) => (actual as unknown[]).includes(item))
  );
}

/**
 * Rebuild the four winning shipment anchors from the product manifest itself.
 *
 * Accuracy is `correct / total` rounded to two decimals and the normalized score is
 * `accuracyPercent / (costValue / costScale)` in the unit the evidence declares. Nothing is
 * copied from the manifest's printed score: a printed number that does not survive its own
 * arithmetic is a refusal, and so is a gate that did not pass or a winner the evidence does not
 * contain.
 */
export function loadShipmentAnchors(root: string): ShipmentAnchors {
  const manifest = asRecord(readJson(root, SHIPMENT_MANIFEST_PATH), 'shipment manifest');
  if (manifest.schemaVersion !== 1) throw new Error('prearm register: shipment manifest schemaVersion must be 1');
  if (manifest.kind !== 'product-shipment-manifest') {
    throw new Error('prearm register: shipment manifest kind must be product-shipment-manifest');
  }
  if (manifest.generatedBy !== 'tools/shipment-manifest.ts') {
    throw new Error('prearm register: shipment manifest generatedBy must be tools/shipment-manifest.ts');
  }
  const formula = asRecord(manifest.formula, 'shipment formula');
  const costScale = asRecord(formula.costScale, 'shipment costScale');
  if (
    costScale.tokensPerCase !== COST_SCALE.tokensPerCase ||
    costScale.yuanPerCase !== COST_SCALE.yuanPerCase
  ) {
    throw new Error('prearm register: shipment formula.costScale must be tokensPerCase=1000 and yuanPerCase=1');
  }
  const summary = asRecord(manifest.summary, 'shipment summary');
  if (
    summary.domains !== DOMAINS.length ||
    summary.agreed !== DOMAINS.length ||
    summary.refused !== 0 ||
    summary.allAgree !== true
  ) {
    throw new Error(`prearm register: shipment summary must report ${String(DOMAINS.length)} agreed domains with 0 refusals`);
  }
  if (!Array.isArray(manifest.domains)) throw new Error('prearm register: shipment manifest domains must be an array');
  if (manifest.domains.length !== DOMAINS.length) {
    throw new Error(`prearm register: shipment manifest must list ${String(DOMAINS.length)} domains`);
  }
  const anchors: Partial<Record<Domain, ShipmentAnchor>> = {};
  for (const rawDomain of manifest.domains as unknown[]) {
    const entry = asRecord(rawDomain, 'shipment domain');
    const domainRaw = entry.domain;
    const domain = typeof domainRaw === 'string' && (DOMAINS as readonly string[]).includes(domainRaw)
      ? (domainRaw as Domain)
      : undefined;
    if (domain === undefined) {
      throw new Error(`prearm register: shipment manifest domain must be one of ${DOMAINS.join(', ')}`);
    }
    if (anchors[domain] !== undefined) {
      throw new Error(`prearm register: shipment manifest repeats domain ${domain}`);
    }
    const gate = asRecord(entry.gate, `shipment ${domain} gate`);
    if (gate.passed !== true) throw new Error(`prearm register: shipment ${domain} gate did not pass`);
    if (!Array.isArray(entry.refusals) || entry.refusals.length !== 0) {
      throw new Error(`prearm register: shipment ${domain} must have no refusals`);
    }
    const selection = asRecord(entry.selection, `shipment ${domain} selection`);
    if (selection.gatePassed !== true) {
      throw new Error(`prearm register: shipment ${domain} selection gatePassed must be true`);
    }
    if (selection.agreesWithProduct !== true) {
      throw new Error(`prearm register: shipment ${domain} selection must agree with product`);
    }
    if (typeof selection.winner !== 'string' || selection.winner.trim() === '') {
      throw new Error(`prearm register: shipment ${domain} selection winner must be a non-empty string`);
    }
    const evidence = asRecord(entry.evidence, `shipment ${domain} evidence`);
    const ledger = asRecord(evidence.ledger, `shipment ${domain} ledger`);
    if (ledger.path !== MANIFEST_LEDGER[domain]) {
      throw new Error(`prearm register: shipment ${domain} ledger must be ${MANIFEST_LEDGER[domain]}`);
    }
    if (!Array.isArray(evidence.candidates) || evidence.candidates.length === 0) {
      throw new Error(`prearm register: shipment ${domain} candidates must be a non-empty array`);
    }
    const winner = (evidence.candidates as unknown[])
      .map((rawCandidate) => asRecord(rawCandidate, `shipment ${domain} candidate`))
      .find((candidate) => candidate.id === selection.winner);
    if (winner === undefined) {
      throw new Error(`prearm register: shipment ${domain} winner '${selection.winner}' is not among its candidates`);
    }
    const correct = positiveInteger(winner.correct, `shipment ${domain} winner correct`);
    const total = positiveInteger(winner.total, `shipment ${domain} winner total`);
    const accuracyPercent = winner.accuracyPercent;
    if (typeof accuracyPercent !== 'number' || !Number.isFinite(accuracyPercent)) {
      throw new Error(`prearm register: shipment ${domain} winner accuracyPercent must be a finite number`);
    }
    const recomputedAccuracy = roundTo((correct / total) * 100, 2);
    if (recomputedAccuracy !== accuracyPercent) {
      throw new Error(
        `prearm register: shipment ${domain} accuracyPercent ${String(accuracyPercent)} drifts from `
        + `${String(correct)}/${String(total)}=${String(recomputedAccuracy)}`,
      );
    }
    const cost = asRecord(winner.cost, `shipment ${domain} winner cost`);
    const unit =
      cost.unit === 'tokensPerCase' || cost.unit === 'yuanPerCase' ? (cost.unit as CostUnit) : undefined;
    if (unit === undefined) {
      throw new Error(`prearm register: shipment ${domain} cost unit must be tokensPerCase or yuanPerCase`);
    }
    const costValue = cost.value;
    if (typeof costValue !== 'number' || !Number.isFinite(costValue) || costValue < 0) {
      throw new Error(`prearm register: shipment ${domain} cost value must be a non-negative number`);
    }
    let normalizedScore: number | null;
    if (costValue === 0) {
      if (winner.zeroCost !== true || winner.normalizedScore !== null) {
        throw new Error(`prearm register: zero-cost shipment ${domain} must set zeroCost true and normalizedScore null`);
      }
      normalizedScore = null;
    } else {
      normalizedScore = roundTo(accuracyPercent / (costValue / COST_SCALE[unit]), 2);
      if (winner.normalizedScore !== normalizedScore) {
        throw new Error(
          `prearm register: shipment ${domain} normalizedScore ${String(winner.normalizedScore)} `
          + `drifts from recomputed ${String(normalizedScore)}`,
        );
      }
    }
    if (selection.score !== normalizedScore) {
      throw new Error(
        `prearm register: shipment ${domain} selection score must equal the winner score ${String(normalizedScore)}`,
      );
    }
    anchors[domain] = {
      domain,
      winner: selection.winner,
      correct,
      total,
      accuracyPercent,
      costUnit: unit,
      costValue,
      normalizedScore,
      ledgerPath: ledger.path as string,
    };
  }
  const anchored = anchors as Record<Domain, ShipmentAnchor>;
  const scoredDomains = DOMAINS.filter((domain) => anchored[domain].normalizedScore !== null);
  const zeroDomains = DOMAINS.filter((domain) => anchored[domain].normalizedScore === null);
  if (
    !sameMembers(summary.normalizedScoreDomains, scoredDomains) ||
    !sameMembers(summary.zeroCostDomains, zeroDomains)
  ) {
    throw new Error('prearm register: shipment summary cost domains drift from the winner scores');
  }
  return anchored;
}

/**
 * The manifest winner's denominator when the register benchmark reads the same population.
 *
 * Text2SQL, Text2Cypher and Text2SPARQL bars are priced on the exact ledger the manifest anchors;
 * the register's Text2Viz bar is nvbench 2.0 dev while the manifest anchors the 1,470-row Text2Vis
 * baseline, so there is no shared denominator to equate.
 */
export function manifestTotalFor(
  anchors: ShipmentAnchors | null,
  domain: Domain | undefined,
  benchmarkId: string,
): number | null {
  if (anchors === null || domain === undefined) return null;
  const aligned = ALIGNED_BENCHMARK[domain];
  if (aligned === undefined || aligned !== benchmarkId) return null;
  return anchors[domain].total;
}

/** Net wins needed to clear a +minDeltaPp accuracy bar on `denominator` questions. */
export function requiredNetWins(denominator: number, minDeltaPp: number): number {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    throw new Error('prearm register: bar denominator must be a positive number');
  }
  if (!Number.isFinite(minDeltaPp) || minDeltaPp <= 0) {
    throw new Error('prearm register: bar minDeltaPp must be a positive number');
  }
  return Math.ceil((denominator * minDeltaPp) / 100 - 1e-9);
}

const roundTo = (value: number, digits: number): number => Number(value.toFixed(digits));
const ceilingOf = (projectedYuan: number): number =>
  Math.ceil(projectedYuan * SAFETY_MULTIPLE * 100 - 1e-9) / 100;

/** Price one candidate's cost basis against its denominator under the shared safety multiple. */
export function computeCost(basis: CostBasis, denominator: number): CostProjection {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    throw new Error('prearm register: cost denominator must be positive');
  }
  if (basis.kind === 'zero-call') {
    return { kind: 'zero-call', perCaseYuan: 0, projectedYuan: 0, ceilingYuan: 0 };
  }
  if (basis.kind === 'measured') {
    if (!Number.isFinite(basis.measuredYuan) || basis.measuredYuan <= 0) {
      throw new Error('prearm register: costBasis.measuredYuan must be positive');
    }
    if (!Number.isInteger(basis.scored) || basis.scored <= 0) {
      throw new Error('prearm register: costBasis.scored must be a positive integer');
    }
    if (basis.scored !== denominator) {
      throw new Error('prearm register: costBasis.scored must equal the bar denominator');
    }
    if (!Number.isFinite(basis.callsPerCase) || basis.callsPerCase <= 0) {
      throw new Error('prearm register: costBasis.callsPerCase must be positive');
    }
    if (!Number.isFinite(basis.candidateCallsPerCase) || basis.candidateCallsPerCase <= 0) {
      throw new Error('prearm register: costBasis.candidateCallsPerCase must be positive');
    }
    const projected = basis.measuredYuan * (basis.candidateCallsPerCase / basis.callsPerCase);
    return {
      kind: 'measured',
      perCaseYuan: roundTo(basis.measuredYuan / basis.scored, 6),
      projectedYuan: roundTo(projected, 4),
      ceilingYuan: ceilingOf(projected),
    };
  }
  if (basis.kind === 'token') {
    const prompt = basis.promptTokensPerCase;
    const cached = basis.cachedPromptTokensPerCase;
    const completion = basis.completionTokensPerCase;
    if (!Number.isFinite(prompt) || prompt < 0 || !Number.isFinite(completion) || completion < 0) {
      throw new Error('prearm register: token counts must be non-negative numbers');
    }
    if (!Number.isFinite(cached) || cached < 0 || cached > prompt) {
      throw new Error('prearm register: costBasis.cachedPromptTokensPerCase must be between 0 and promptTokensPerCase');
    }
    if (!Number.isFinite(basis.callsPerCase) || basis.callsPerCase <= 0) {
      throw new Error('prearm register: costBasis.callsPerCase must be positive');
    }
    const perCall = billOf(basis.model, {
      promptTokens: prompt,
      cachedPromptTokens: cached,
      completionTokens: completion,
    });
    if (perCall === undefined) throw new Error(`prearm register: model '${basis.model}' has no price row`);
    const perCase = perCall * basis.callsPerCase;
    const projected = perCase * denominator;
    return {
      kind: 'token',
      perCaseYuan: roundTo(perCase, 6),
      projectedYuan: roundTo(projected, 4),
      ceilingYuan: ceilingOf(projected),
    };
  }
  throw new Error(`prearm register: costBasis.kind '${String((basis as { kind?: unknown }).kind)}' is not token, measured or zero-call`);
}

function analyseRegister(root: string, raw: unknown): Analysis {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { problems: ['prearm register: register must be an object'], closed: null, benchmarks: null, anchors: null, entries: [] };
  }
  const register = raw as Record<string, unknown>;
  const problems: string[] = [];
  if (register.schemaVersion !== 1) problems.push('prearm register: schemaVersion must be 1');
  if (register.kind !== 'prearm-design-register') problems.push('prearm register: kind must be prearm-design-register');
  if (register.generatedBy !== 'eval/prearms/register.ts') {
    problems.push('prearm register: generatedBy must be eval/prearms/register.ts');
  }
  if (typeof register.note !== 'string' || register.note.trim() === '') {
    problems.push('prearm register: note must be a non-empty string');
  }
  if (!Array.isArray(register.candidates) || register.candidates.length === 0) {
    problems.push('prearm register: candidates must be a non-empty array');
    return { problems, closed: null, benchmarks: null, anchors: null, entries: [] };
  }
  let benchmarks: BenchmarkMap;
  let closed: LeverRegistry;
  try {
    benchmarks = loadBenchmarks(root);
  } catch (error) {
    problems.push(String(error));
    return { problems, closed: null, benchmarks: null, anchors: null, entries: [] };
  }
  try {
    closed = readClosedRegistry(root);
  } catch (error) {
    problems.push(String(error));
    return { problems, closed: null, benchmarks: null, anchors: null, entries: [] };
  }
  let anchors: ShipmentAnchors | null = null;
  try {
    anchors = loadShipmentAnchors(root);
  } catch (error) {
    problems.push(String(error));
  }

  const seen = new Map<string, string>();
  const entries: ReportCandidate[] = [];
  for (const [index, rawCandidate] of (register.candidates as unknown[]).entries()) {
    const at = `candidates[${String(index)}]`;
    if (rawCandidate === null || typeof rawCandidate !== 'object' || Array.isArray(rawCandidate)) {
      problems.push(`prearm register: ${at} must be an object`);
      continue;
    }
    const before = problems.length;
    const candidate = rawCandidate as Record<string, unknown>;
    const id = typeof candidate.id === 'string' && candidate.id.trim() !== '' ? candidate.id : undefined;
    if (id === undefined) problems.push(`prearm register: ${at}.id must be a non-empty string`);
    let aliases: string[] = [];
    if (
      !Array.isArray(candidate.aliases) ||
      candidate.aliases.some((alias) => typeof alias !== 'string' || alias.trim() === '')
    ) {
      problems.push(`prearm register: ${at}.aliases must be an array of non-empty strings`);
    } else {
      aliases = candidate.aliases as string[];
    }
    for (const name of [...(id === undefined ? [] : [id]), ...aliases]) {
      const key = normalizeName(name);
      const existing = seen.get(key);
      if (existing !== undefined) {
        problems.push(`prearm register: duplicate candidate name '${name}' (already used by ${existing})`);
      } else {
        seen.set(key, id ?? at);
      }
      const verdict = assertNotClosed(name, closed);
      if (!verdict.allowed) {
        problems.push(`prearm register: ${at} name '${name}' collides with a closed lever: ${verdict.reason}`);
      }
    }

    const domainRaw = candidate.domain;
    const domain = typeof domainRaw === 'string' && (DOMAINS as readonly string[]).includes(domainRaw)
      ? (domainRaw as Domain)
      : undefined;
    if (domain === undefined) problems.push(`prearm register: ${at}.domain must be one of ${DOMAINS.join(', ')}`);

    const benchmarkId = typeof candidate.benchmark === 'string' ? candidate.benchmark : '';
    const benchmark = benchmarks[benchmarkId];
    if (typeof candidate.benchmark !== 'string' || benchmark === undefined) {
      problems.push(`prearm register: ${at}.benchmark '${benchmarkId}' is not a known benchmark`);
    } else if (domain !== undefined && benchmark.domain !== domain) {
      problems.push(
        `prearm register: ${at}.benchmark '${benchmarkId}' belongs to ${benchmark.domain}, not ${domain}`,
      );
    }

    let required: number | undefined;
    let minDeltaPp: number | undefined;
    let barDenominator: number | undefined;
    const barRaw = candidate.bar;
    if (barRaw === null || typeof barRaw !== 'object' || Array.isArray(barRaw)) {
      problems.push(`prearm register: ${at}.bar must be an object`);
    } else {
      const bar = barRaw as Record<string, unknown>;
      if (typeof bar.metric !== 'string' || bar.metric.trim() === '') {
        problems.push(`prearm register: ${at}.bar.metric must be a non-empty string`);
      } else if (benchmark !== undefined && bar.metric !== benchmark.metric) {
        problems.push(
          `prearm register: ${at}.bar.metric '${bar.metric}' does not match benchmark metric '${benchmark.metric}'`,
        );
      }
      const denominator = bar.denominator;
      if (typeof denominator !== 'number' || !Number.isInteger(denominator) || denominator <= 0) {
        problems.push(`prearm register: ${at}.bar.denominator must be a positive integer`);
      } else if (benchmark !== undefined && denominator !== benchmark.scored) {
        problems.push(
          `prearm register: ${at}.bar.denominator ${String(denominator)} does not match benchmark scored ${String(benchmark.scored)}`,
        );
      }
      if (typeof bar.minDeltaPp !== 'number' || !Number.isFinite(bar.minDeltaPp) || bar.minDeltaPp <= 0) {
        problems.push(`prearm register: ${at}.bar.minDeltaPp must be a positive number`);
      } else {
        minDeltaPp = bar.minDeltaPp;
      }
      if (typeof denominator === 'number' && Number.isInteger(denominator) && denominator > 0) {
        barDenominator = denominator;
      }
      if (typeof bar.alpha !== 'number' || !Number.isFinite(bar.alpha) || bar.alpha <= 0 || bar.alpha >= 1) {
        problems.push(`prearm register: ${at}.bar.alpha must be in (0, 1)`);
      }
      if (
        typeof denominator === 'number' &&
        Number.isInteger(denominator) &&
        denominator > 0 &&
        minDeltaPp !== undefined
      ) {
        required = requiredNetWins(denominator, minDeltaPp);
      }
    }

    const manifestTotal = manifestTotalFor(anchors, domain, benchmarkId);
    if (manifestTotal !== null && barDenominator !== undefined && barDenominator !== manifestTotal) {
      problems.push(
        `prearm register: ${at}.benchmark '${benchmarkId}' denominator ${String(barDenominator)} `
        + `drifts from shipment manifest ${domain} winner total ${String(manifestTotal)}`,
      );
    }

    for (const key of ['competitor', 'reference', 'mechanism', 'decisionRule'] as const) {
      if (typeof candidate[key] !== 'string' || (candidate[key] as string).trim() === '') {
        problems.push(`prearm register: ${at}.${key} must be a non-empty string`);
      }
    }

    let mapped: string[] = [];
    if (
      !Array.isArray(candidate.mappedLevers) ||
      candidate.mappedLevers.some((lever) => typeof lever !== 'string' || lever.trim() === '')
    ) {
      problems.push(`prearm register: ${at}.mappedLevers must be an array of non-empty strings`);
    } else {
      mapped = candidate.mappedLevers as string[];
      for (const leverId of mapped) {
        const lever = closed.levers.find((entry) => normalizeName(entry.id) === normalizeName(leverId));
        if (lever === undefined) {
          problems.push(`prearm register: ${at} mapped lever '${leverId}' is not a closed lever`);
        } else if (lever.verdict !== 'closed') {
          problems.push(`prearm register: ${at} mapped lever '${leverId}' is not closed`);
        } else if (domain !== undefined && lever.domain !== domain) {
          problems.push(
            `prearm register: ${at} mapped lever '${leverId}' belongs to domain ${lever.domain}, not ${domain}`,
          );
        }
      }
    }

    let readableEvidence: string[] | null = null;
    const evidenceDigests: EvidenceDigest[] = [];
    if (
      !Array.isArray(candidate.evidence) ||
      candidate.evidence.length === 0 ||
      candidate.evidence.some((path) => typeof path !== 'string' || path.trim() === '')
    ) {
      problems.push(`prearm register: ${at}.evidence must be a non-empty array of repository paths`);
    } else {
      readableEvidence = [];
      for (const rel of candidate.evidence as string[]) {
        const target = resolve(root, rel);
        const relToRoot = relative(root, target);
        if (isAbsolute(rel) || relToRoot.startsWith('..') || !existsSync(target)) {
          problems.push(`prearm register: ${at}.evidence '${rel}' is not a readable file inside the repository`);
          continue;
        }
        try {
          const bytes = readFileSync(target);
          readableEvidence.push(rel);
          evidenceDigests.push({ path: rel, sha256: createHash('sha256').update(bytes).digest('hex') });
        } catch {
          problems.push(`prearm register: ${at}.evidence '${rel}' is not a readable file inside the repository`);
        }
      }
      const rawDigests = candidate.evidenceSha256;
      if (rawDigests === null || typeof rawDigests !== 'object' || Array.isArray(rawDigests)) {
        problems.push(`prearm register: ${at}.evidenceSha256 must be an object mapping each evidence path to its sha256`);
      } else {
        const declared = rawDigests as Record<string, unknown>;
        const keys = Object.keys(declared);
        if (keys.length !== readableEvidence.length || readableEvidence.some((rel) => !(rel in declared))) {
          problems.push(`prearm register: ${at}.evidenceSha256 must map exactly the evidence paths`);
        }
        for (const digest of evidenceDigests) {
          const expected = declared[digest.path];
          if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
            problems.push(`prearm register: ${at}.evidenceSha256['${digest.path}'] must be a 64-character lowercase sha256`);
          } else if (expected !== digest.sha256) {
            problems.push(
              `prearm register: ${at}.evidenceSha256['${digest.path}'] sha256 drift: `
              + `expected ${expected}, computed ${digest.sha256}`,
            );
          }
        }
      }
    }

    const statusRaw = candidate.status;
    const status = typeof statusRaw === 'string' && (STATUSES as readonly string[]).includes(statusRaw)
      ? (statusRaw as CandidateStatus)
      : undefined;
    if (status === undefined) {
      problems.push(`prearm register: ${at}.status must be one of ${STATUSES.join(', ')}`);
    }

    const blocker = typeof candidate.blocker === 'string' && candidate.blocker.trim() !== ''
      ? candidate.blocker
      : undefined;
    if (candidate.blocker !== undefined && blocker === undefined) {
      problems.push(`prearm register: ${at}.blocker must be a non-empty string when present`);
    }

    let ceilingMeetsBar: boolean | null = null;
    const hasCeiling = candidate.zeroCallCeiling !== undefined;
    if (hasCeiling) {
      const rawCeiling = candidate.zeroCallCeiling;
      if (rawCeiling === null || typeof rawCeiling !== 'object' || Array.isArray(rawCeiling)) {
        problems.push(`prearm register: ${at}.zero-call ceiling must be an object`);
      } else {
        const ceiling = rawCeiling as Record<string, unknown>;
        const kindValid = ceiling.kind === 'net-wins' || ceiling.kind === 'delta-pp';
        const value = ceiling.value;
        const source = ceiling.source;
        if (!kindValid) {
          problems.push(`prearm register: ${at}.zero-call ceiling kind must be net-wins or delta-pp`);
        }
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value < 0 ||
          (ceiling.kind === 'net-wins' && !Number.isInteger(value))
        ) {
          problems.push(
            `prearm register: ${at}.zero-call ceiling value must be a non-negative ${ceiling.kind === 'net-wins' ? 'integer' : 'number'}`,
          );
        }
        if (typeof source !== 'string' || source.trim() === '') {
          problems.push(`prearm register: ${at}.zero-call ceiling source must be a non-empty string`);
        }
        if (
          kindValid &&
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 0 &&
          required !== undefined &&
          minDeltaPp !== undefined
        ) {
          ceilingMeetsBar = ceiling.kind === 'net-wins' ? value >= required : value >= minDeltaPp;
        }
      }
    }

    let cost: CostProjection | null = null;
    if (candidate.costBasis !== undefined) {
      const costRaw = candidate.costBasis;
      if (costRaw === null || typeof costRaw !== 'object' || Array.isArray(costRaw)) {
        problems.push(`prearm register: ${at}.costBasis must be an object`);
      } else {
        try {
          cost = computeCost(costRaw as CostBasis, barDenominator ?? 0);
        } catch (error) {
          problems.push(String(error));
        }
      }
    }

    const approvalRaw = candidate.approval;
    let approval: Approval = { registered: false, ceilingApproved: false, dispatched: false };
    if (approvalRaw === null || typeof approvalRaw !== 'object' || Array.isArray(approvalRaw)) {
      problems.push(`prearm register: ${at}.approval must be an object`);
    } else {
      const a = approvalRaw as Record<string, unknown>;
      if (
        typeof a.registered !== 'boolean' ||
        typeof a.ceilingApproved !== 'boolean' ||
        typeof a.dispatched !== 'boolean'
      ) {
        problems.push(`prearm register: ${at}.approval flags must be booleans`);
      } else {
        approval = { registered: a.registered, ceilingApproved: a.ceilingApproved, dispatched: a.dispatched };
        if (a.ceilingApproved && !a.registered) {
          problems.push(`prearm register: ${at}.approval ceilingApproved requires registered`);
        }
        if (a.dispatched && !(a.registered && a.ceilingApproved)) {
          problems.push(`prearm register: ${at}.approval dispatched requires registered and ceilingApproved`);
        }
        if (
          status !== undefined &&
          status !== 'ready-for-approval' &&
          (a.registered || a.ceilingApproved || a.dispatched)
        ) {
          problems.push(`prearm register: ${at}.approval flags must stay false while status is ${status}`);
        }
      }
    }

    if (status === 'measured-closed' && mapped.length === 0) {
      problems.push(`prearm register: ${at} (measured-closed) needs at least one mapped closed lever`);
    }
    if (status === 'below-bar') {
      if (!hasCeiling) {
        problems.push(`prearm register: ${at} (below-bar) needs a zero-call ceiling`);
      } else if (ceilingMeetsBar === true) {
        problems.push(`prearm register: ${at} (below-bar) zero-call ceiling meets its bar; use ready-for-approval`);
      }
    }
    if ((status === 'blocked' || status === 'training-dependent') && blocker === undefined) {
      problems.push(`prearm register: ${at} (${status}) needs a non-empty blocker`);
    }
    if (status === 'ready-for-approval') {
      if (cost === null || cost.kind === 'zero-call') {
        problems.push(`prearm register: ${at} (ready-for-approval) needs a paid cost basis`);
      }
      if (ceilingMeetsBar === false) {
        problems.push(`prearm register: ${at} (ready-for-approval) zero-call ceiling does not meet its bar`);
      }
    }

    if (problems.length === before && id !== undefined && domain !== undefined && status !== undefined && required !== undefined) {
      entries.push({
        id,
        domain,
        status,
        benchmark: benchmarkId,
        requiredNetWins: required,
        ceilingMeetsBar,
        cost,
        evidence: evidenceDigests,
        approval,
        dispatchable: status === 'ready-for-approval' && approval.registered && approval.ceilingApproved,
      });
    }
  }

  for (const domain of DOMAINS) {
    if (!entries.some((entry) => entry.domain === domain)) {
      problems.push(`prearm register: the register must cover all four domains; no candidate for ${domain}`);
    }
  }
  return { problems, closed, benchmarks, anchors, entries };
}

/** Validate the register and report every problem; an empty array is the gate's pass. */
export function validateRegister(root: string, raw: unknown): string[] {
  return analyseRegister(root, raw).problems;
}

function reportFromAnalysis(
  analysis: Analysis & {
    readonly closed: LeverRegistry;
    readonly benchmarks: BenchmarkMap;
    readonly anchors: ShipmentAnchors;
  },
): PrearmReport {
  const { closed, benchmarks, anchors, entries } = analysis;
  const byDomain: Record<Domain, number> = { text2sql: 0, text2viz: 0, text2cypher: 0, text2sparql: 0 };
  let total = 0;
  for (const lever of closed.levers) {
    if (lever.verdict === 'closed') {
      total += 1;
      byDomain[lever.domain] += 1;
    }
  }
  const awaitingApproval = entries.filter((entry) => entry.status === 'ready-for-approval').map((entry) => entry.id);
  const dispatchable = entries.filter((entry) => entry.dispatchable).map((entry) => entry.id);
  const action = dispatchable.length > 0 ? 'dispatchable' : awaitingApproval.length > 0 ? 'awaiting-approval' : 'no-dispatch';
  const reason = dispatchable.length > 0
    ? `Dispatchable after both approvals: ${dispatchable.join(', ')}`
    : awaitingApproval.length > 0
      ? `Awaiting registration and ceiling approval: ${awaitingApproval.join(', ')}`
      : 'No candidate is ready for approval: every candidate is measured-closed, below-bar, blocked or training-dependent.';
  return {
    schemaVersion: 1,
    kind: 'prearm-design-report',
    generatedBy: 'eval/prearms/register.ts',
    ok: true,
    closedLevers: { total, byDomain },
    benchmarks,
    shipment: anchors,
    candidates: entries,
    decision: { action, reason, awaitingApproval, dispatchable },
    refusals: [],
  };
}

/** Build the machine-readable report; an invalid register is refused, never reported as passing. */
export function buildReport(root: string, raw: unknown): PrearmReport {
  const analysis = analyseRegister(root, raw);
  if (
    analysis.problems.length > 0 ||
    analysis.closed === null ||
    analysis.benchmarks === null ||
    analysis.anchors === null
  ) {
    throw new Error(`prearm register: ${analysis.problems.join('; ')}`);
  }
  return reportFromAnalysis({
    ...analysis,
    closed: analysis.closed,
    benchmarks: analysis.benchmarks,
    anchors: analysis.anchors,
  });
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let check = false;
  let out: string | undefined;
  let file: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === '--check') {
      check = true;
    } else if (token === '--out' || token === '--file') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`prearm register: ${token} needs a value`);
      }
      if (token === '--out') out = value;
      else file = value;
      index += 1;
    } else {
      throw new Error(`prearm register: unrecognized argument ${token}`);
    }
  }
  if (check && out !== undefined) throw new Error('prearm register: pass one of --check or --out, not both');
  if (!check && out === undefined) throw new Error('prearm register: pass --check or --out');
  const options: { check: boolean; out?: string; file?: string } = { check };
  if (out !== undefined) options.out = out;
  if (file !== undefined) options.file = file;
  return options;
}

export function main(argv: readonly string[], deps: MainDeps = {}): number {
  const root = deps.root ?? ROOT;
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const write = deps.write ?? writeFileSync;
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (caught) {
    error(String(caught));
    return 1;
  }
  let raw: unknown;
  try {
    raw = readJson(root, options.file ?? DEFAULT_REGISTER_PATH);
  } catch (caught) {
    error(String(caught));
    return 1;
  }
  const analysis = analyseRegister(root, raw);
  if (analysis.problems.length > 0) {
    for (const problem of analysis.problems) error(problem);
    return 1;
  }
  const report = reportFromAnalysis({
    ...analysis,
    closed: analysis.closed as LeverRegistry,
    benchmarks: analysis.benchmarks as BenchmarkMap,
    anchors: analysis.anchors as ShipmentAnchors,
  });
  if (options.out !== undefined) {
    const outPath = resolve(root, options.out);
    mkdirSync(dirname(outPath), { recursive: true });
    write(outPath, `${JSON.stringify(report, null, 2)}\n`);
    log(`prearm register: wrote ${outPath} (${String(report.candidates.length)} candidates, ${report.decision.action})`);
    return 0;
  }
  log(
    `prearm register: ${String(report.candidates.length)} candidates across ${String(DOMAINS.length)} domains; `
    + `${String(report.decision.awaitingApproval.length)} ready, ${String(report.decision.dispatchable.length)} dispatchable; `
    + `decision ${report.decision.action}`,
  );
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)));
