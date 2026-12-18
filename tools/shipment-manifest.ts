#!/usr/bin/env tsx
/**
 * The single shipment manifest: what the experiments chose, what the product declares, and the
 * byte-level contract that keeps the two from drifting apart.
 *
 * Four domains decide their shipped combination in four different ledgers:
 *
 * - Text2SQL: `eval/bird/shipment.json` (paired decisions folded by `adjudicateShipment`) against
 *   `SHIPPED_SQL` in `packages/ai/src/recipe.ts`.
 * - Text2Cypher: `eval/graph/default-arm.json` (promoted reading) against `GRAPH_RECIPE` in
 *   `packages/ai/src/graph-recipe.ts`.
 * - Text2Sparql: `eval/baseline/spider4sparql-arm.json` (the shipped reading) against the library
 *   defaults in `packages/ai/src/graph-ask.ts` (`emptyRetry: 'diagnosed'` and the vocabulary repair).
 * - Text2Viz: `eval/text2vis/baseline.json` (the shipped baseline floor) against
 *   `SHIPPED_CHART_CONSTRAINTS` in `packages/chart/src/constraints.ts`.
 *
 * Each ledger already has its own gate. What none of them had is one artifact that names all four
 * choices together, records the cost-normalized score each candidate earns from the structured
 * evidence, verifies that the winner is the product's declaration, and pins the exact bytes of that
 * declaration. That is this file.
 *
 * ## Cost-normalized score
 *
 * A candidate's score is its accuracy percent divided by its cost per case, scaled so the number is
 * readable in the unit the evidence uses:
 *
 *     score = accuracyPercent / (costPerCase / costScale)
 *
 * `tokensPerCase` uses scale 1000 (accuracy points per 1,000 bill tokens); `yuanPerCase` uses scale
 * 1 (accuracy points per CNY). Scores are only comparable inside one domain, on one denominator and
 * in one cost unit, which is exactly the comparison a selection makes. A zero-cost candidate has no
 * finite score: it is recorded with `zeroCost: true` and `normalizedScore: null` rather than an
 * invented number.
 *
 * ## Byte-level contract and refusal
 *
 * The manifest stores the SHA-256 of the exact literal bytes it read from each product source file
 * and the exact bytes of each evidence ledger. `--check` rebuilds the manifest from disk and
 * refuses (exit 1) on the first difference, naming the path: a product constant edited without its
 * ledger, a ledger edited without the manifest, an unconfirmed combination, or a gate that did not
 * pass. Nothing here calls a model or a database and nothing writes unless `--write` is asked for.
 *
 *   tsx tools/shipment-manifest.ts --check
 *   tsx tools/shipment-manifest.ts --write [--out <path>]
 *   tsx tools/shipment-manifest.ts --self-test
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adjudicateShipment,
  DEFAULT_SHIPMENT_POLICY,
  GRAPH_RECIPE,
  SHIPPED_SQL,
  SQL_RECIPES,
} from '@agentix-e/nl2charts-ai';
import type { ShipmentDecision, ShipmentRecord } from '@agentix-e/nl2charts-ai';
import { SHIPPED_CHART_CONSTRAINTS } from '@agentix-e/nl2charts-chart';
import { mcnemarExact, pairedResolution } from '@agentix-e/nl2charts-devkit';
import { decidePromotion, GUARD_SIGMAS, pooledReadingOf, PROMOTION_MIN_DELTA } from '../eval/graph/promote.js';

/** Where the manifest lives, relative to the repository root. */
export const MANIFEST_PATH = 'eval/shipment-manifest.json';

/** The four domains in the order the manifest lists them. */
export const DOMAIN_ORDER = ['text2sql', 'text2cypher', 'text2sparql', 'text2viz'] as const;
export type DomainName = (typeof DOMAIN_ORDER)[number];

export type CostUnit = 'tokensPerCase' | 'yuanPerCase';

/** The scale each cost unit is normalised by, as documented in the header. */
export const COST_SCALE: Readonly<Record<CostUnit, number>> = {
  tokensPerCase: 1000,
  yuanPerCase: 1,
};

/** The human-readable score unit for each cost unit. */
export const SCORE_UNIT: Readonly<Record<CostUnit, string>> = {
  tokensPerCase: 'accuracy points per 1,000 bill tokens per case',
  yuanPerCase: 'accuracy points per CNY per case',
};

export interface CostEvidence {
  readonly unit: CostUnit;
  readonly value: number;
  readonly source: string;
  readonly note?: string;
}

export interface ManifestCandidate {
  readonly id: string;
  readonly role: 'incumbent' | 'challenger' | 'confirmed';
  readonly correct?: number;
  readonly total?: number;
  readonly accuracyPercent: number;
  readonly cost: CostEvidence;
  readonly normalizedScore: number | null;
  readonly zeroCost?: true;
}

export interface LiteralSource {
  readonly path: string;
  readonly anchor: string;
  readonly sha256: string;
}

export interface ManifestSelection {
  readonly basis: 'cost-normalized-score' | 'single-confirmed-reading' | 'zero-token-deterministic';
  readonly winner: string;
  readonly score: number | null;
  readonly scoreUnit: string | null;
  readonly gatePassed: boolean;
  readonly agreesWithProduct: boolean;
}

export interface DomainManifest {
  readonly domain: DomainName;
  readonly product: {
    readonly declaration: string;
    readonly values: Record<string, unknown>;
    readonly sources: readonly LiteralSource[];
  };
  readonly evidence: {
    readonly ledger: { readonly path: string; readonly sha256: string };
    readonly candidates: readonly ManifestCandidate[];
    readonly declarations: readonly { readonly path: string; readonly sha256: string; readonly value: unknown }[];
  };
  readonly gate: Record<string, unknown> & { readonly kind: string; readonly passed: boolean };
  readonly selection: ManifestSelection;
  readonly refusals: readonly string[];
}

export interface ShipmentManifest {
  readonly schemaVersion: 1;
  readonly kind: 'product-shipment-manifest';
  readonly generatedBy: 'tools/shipment-manifest.ts';
  readonly formula: {
    readonly score: string;
    readonly costScale: Readonly<Record<CostUnit, number>>;
    readonly scoreUnit: Readonly<Record<CostUnit, string>>;
    readonly tieBreak: string;
  };
  readonly domains: readonly DomainManifest[];
  readonly summary: {
    readonly domains: number;
    readonly agreed: number;
    readonly refused: number;
    readonly allAgree: boolean;
    readonly normalizedScoreDomains: readonly DomainName[];
    readonly zeroCostDomains: readonly DomainName[];
  };
}

/** Round half away from zero, as a plain deterministic rounding helper. */
export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function round2(value: number): number {
  return round(value, 2);
}

export function round6(value: number): number {
  return round(value, 6);
}

/**
 * The cost-normalized score for one candidate, from its stored accuracy and cost.
 *
 * Returns `null` when the cost is zero or negative: a zero-cost arm has no finite points-per-cost
 * score, and returning `Infinity` or `0` would both be claims the evidence does not make.
 */
export function costScore(accuracyPercent: number, cost: { readonly unit: CostUnit; readonly value: number }): number | null {
  const scale = COST_SCALE[cost.unit];
  if (!Number.isFinite(cost.value) || cost.value <= 0) return null;
  return round2(accuracyPercent / (cost.value / scale));
}

/** SHA-256 of UTF-8 text, as 64 lowercase hex characters. */
export function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The exact slice of `source` that starts at `marker` and ends after the first `end` that follows.
 *
 * Bytes rather than a parsed value: the contract this file checks is the source the product
 * ships, and a value printed into a manifest would not notice a literal that changed shape.
 */
export function extractBetween(source: string, marker: string, end: string): string {
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`shipment manifest: literal marker not found: ${marker}`);
  const endIndex = source.indexOf(end, start + marker.length);
  if (endIndex === -1) throw new Error(`shipment manifest: literal end not found after ${marker}`);
  return source.slice(start, endIndex + end.length);
}

/** The full trimmed line that contains `needle`, refusing when no line does. */
export function extractLine(source: string, needle: string): string {
  const index = source.indexOf(needle);
  if (index === -1) throw new Error(`shipment manifest: source line not found: ${needle}`);
  const lineStart = source.lastIndexOf('\n', index) + 1;
  const newline = source.indexOf('\n', index);
  const lineEnd = newline === -1 ? source.length : newline;
  return source.slice(lineStart, lineEnd).trim();
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`shipment manifest: ${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function numberField(row: Record<string, unknown>, name: string, where: string): number {
  const value = row[name];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`shipment manifest: ${where}.${name} must be a finite number`);
  }
  return value;
}

function stringField(row: Record<string, unknown>, name: string, where: string): string {
  const value = row[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`shipment manifest: ${where}.${name} must be a non-empty string`);
  }
  return value;
}

interface Context {
  readonly root: string;
  readonly read: (path: string) => string;
}

function readJson(ctx: Context, path: string): { readonly raw: string; readonly value: Record<string, unknown> } {
  const raw = ctx.read(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`shipment manifest: ${path} is not valid JSON`);
  }
  return { raw, value: record(parsed, path) };
}

function acc(fn: () => void, refusals: string[]): void {
  try {
    fn();
  } catch (error) {
    refusals.push((error as Error).message);
  }
}

function rankCandidates(candidates: readonly ManifestCandidate[]): ManifestCandidate | undefined {
  return [...candidates].sort((left, right) => {
    const scoreDiff = (right.normalizedScore ?? Number.NEGATIVE_INFINITY) - (left.normalizedScore ?? Number.NEGATIVE_INFINITY);
    if (scoreDiff !== 0) return scoreDiff;
    if (right.accuracyPercent !== left.accuracyPercent) return right.accuracyPercent - left.accuracyPercent;
    return left.id.localeCompare(right.id);
  })[0];
}

function domainText2sql(ctx: Context): DomainManifest {
  const sourcePath = 'packages/ai/src/recipe.ts';
  const source = ctx.read(sourcePath);
  const literal = extractBetween(source, 'export const SHIPPED_SQL: SqlRecipe = {', '\n};');
  const values = {
    name: SHIPPED_SQL.name,
    arm: SHIPPED_SQL.arm,
    template: SHIPPED_SQL.template,
    descriptions: SHIPPED_SQL.descriptions,
    foreignKeys: SHIPPED_SQL.foreignKeys,
    samples: SHIPPED_SQL.samples,
    schemaLines: SHIPPED_SQL.schemaLines,
    linking: SHIPPED_SQL.linking,
    repairs: SHIPPED_SQL.repairs,
    dialects: [...SHIPPED_SQL.dialects],
    reading: SHIPPED_SQL.reading,
  };
  const refusals: string[] = [];
  if (!literal.includes(`arm: '${SHIPPED_SQL.arm}'`)) {
    refusals.push(`SHIPPED_SQL literal does not name the exported arm '${SHIPPED_SQL.arm}'`);
  }

  const ledger = readJson(ctx, 'eval/bird/shipment.json');
  if (ledger.value.schemaVersion !== 1) throw new Error('shipment manifest: eval/bird/shipment.json schemaVersion must be 1');
  const rawDecisions = ledger.value.decisions;
  if (!Array.isArray(rawDecisions) || rawDecisions.length === 0) {
    throw new Error('shipment manifest: eval/bird/shipment.json carries no decisions');
  }
  const records = rawDecisions as ShipmentRecord[];
  const candidatesByArm = new Map<string, ManifestCandidate>();
  for (const entry of records) {
    for (const [role, arm] of [['incumbent', entry.incumbent], ['challenger', entry.challenger]] as const) {
      const accuracyPercent = round2((arm.correct / arm.total) * 100);
      const cost: CostEvidence = {
        unit: 'tokensPerCase',
        value: arm.tokensPerCase,
        source: 'eval/bird/shipment.json',
        note: 'bill-bearing tokens per case: cache-miss prompt plus completion',
      };
      candidatesByArm.set(arm.arm, {
        id: arm.arm,
        role,
        correct: arm.correct,
        total: arm.total,
        accuracyPercent,
        cost,
        normalizedScore: costScore(accuracyPercent, cost),
      });
    }
  }
  const candidates = [...candidatesByArm.values()];
  const decisions: ShipmentDecision[] = records.map((entry) => {
    const { onlyChallenger, onlyIncumbent } = entry.paired;
    const interval = pairedResolution(onlyIncumbent, onlyChallenger, entry.challenger.total);
    return {
      ...entry,
      p: mcnemarExact(onlyChallenger, onlyIncumbent),
      ci: { low: interval.low * 100, high: interval.high * 100 },
    };
  });
  const result = adjudicateShipment(decisions, DEFAULT_SHIPMENT_POLICY, SQL_RECIPES);
  const verdicts = result.steps.map((step) => ({
    run: step.run,
    arm: step.arm,
    deltaPp: round2(step.deltaPp),
    costRatio: round2(step.costRatio),
    requiredPp: round2(step.requiredPp),
    p: round6(step.p),
    ship: step.ship,
    reasons: [...step.reasons],
    problems: [...step.problems],
  }));
  const gatePassed =
    result.recipe === SHIPPED_SQL.name &&
    verdicts.length > 0 &&
    verdicts.every((verdict) => verdict.ship && verdict.reasons.length === 0 && verdict.problems.length === 0);

  const supporting: { path: string; value: unknown }[] = [];
  let birdShipped: unknown;
  let vesArm: unknown;
  acc(
    () => {
      const bird = readJson(ctx, 'eval/baseline/bird.json');
      const splits = record(bird.value.shippedBySplit, 'eval/baseline/bird.json shippedBySplit');
      birdShipped = splits.dev;
      supporting.push({ path: 'eval/baseline/bird.json', value: splits.dev });
    },
    refusals,
  );
  acc(
    () => {
      const ves = readJson(ctx, 'eval/baseline/bird-ves.json');
      vesArm = ves.value.arm;
      supporting.push({ path: 'eval/baseline/bird-ves.json', value: ves.value.arm });
    },
    refusals,
  );
  const winner = rankCandidates(candidates);
  const winnerId = winner?.id ?? '';
  if (winnerId !== SHIPPED_SQL.arm) {
    refusals.push(`highest cost-normalized candidate '${winnerId}' is not the shipped arm '${SHIPPED_SQL.arm}'`);
  }
  if (birdShipped !== winnerId) {
    refusals.push(`eval/baseline/bird.json shippedBySplit.dev is '${String(birdShipped)}', not the winner '${winnerId}'`);
  }
  if (vesArm !== winnerId) {
    refusals.push(`eval/baseline/bird-ves.json arm is '${String(vesArm)}', not the winner '${winnerId}'`);
  }
  if (!gatePassed) refusals.push(`the paired shipment gate ended on '${result.recipe}', not '${SHIPPED_SQL.name}'`);

  return {
    domain: 'text2sql',
    product: {
      declaration: 'SHIPPED_SQL',
      values,
      sources: [
        {
          path: sourcePath,
          anchor: 'export const SHIPPED_SQL: SqlRecipe = {',
          sha256: digestOf(literal),
        },
      ],
    },
    evidence: {
      ledger: { path: 'eval/bird/shipment.json', sha256: digestOf(ledger.raw) },
      candidates,
      declarations: supporting.map((entry) => ({
        path: entry.path,
        sha256: digestOf(ctx.read(entry.path)),
        value: entry.value,
      })),
    },
    gate: {
      kind: 'paired-shipment',
      passed: gatePassed,
      alpha: DEFAULT_SHIPMENT_POLICY.alpha,
      minDeltaPp: DEFAULT_SHIPMENT_POLICY.minDeltaPp,
      tokenTariff: DEFAULT_SHIPMENT_POLICY.tokenTariff,
      recipe: result.recipe,
      steps: verdicts,
    },
    selection: {
      basis: 'cost-normalized-score',
      winner: winnerId,
      score: winner?.normalizedScore ?? null,
      scoreUnit: SCORE_UNIT.tokensPerCase,
      gatePassed,
      agreesWithProduct: refusals.length === 0,
    },
    refusals,
  };
}

function domainText2cypher(ctx: Context): DomainManifest {
  const sourcePath = 'packages/ai/src/graph-recipe.ts';
  const source = ctx.read(sourcePath);
  const literal = extractBetween(source, 'export const GRAPH_RECIPE: GraphRecipe = {', '\n};');
  const refusals: string[] = [];
  try {
    const jsonPart = literal.slice(literal.indexOf('{'), literal.lastIndexOf('}') + 1);
    const parsed = JSON.parse(jsonPart) as unknown;
    if (JSON.stringify(parsed) !== JSON.stringify(GRAPH_RECIPE)) {
      refusals.push('the GRAPH_RECIPE literal does not equal the exported recipe value');
    }
  } catch {
    refusals.push('the GRAPH_RECIPE literal is not parseable JSON');
  }

  const ledger = readJson(ctx, 'eval/graph/default-arm.json');
  const ledgerEvidence = record(ledger.value.evidence, 'eval/graph/default-arm.json evidence');
  const ledgerArm = stringField(ledger.value, 'arm', 'eval/graph/default-arm.json');
  const metrics = readJson(ctx, 'eval/graph/real-metrics.json');
  const readings = record(metrics.value.readings, 'eval/graph/real-metrics.json readings');
  const arrowRaw = record(readings['pooled-arrow-364'], 'readings.pooled-arrow-364');
  const clausesRaw = record(readings['pooled-clauses-390'], 'readings.pooled-clauses-390');
  const arrow = pooledReadingOf(arrowRaw, 'eval/graph/real-metrics.json#readings.pooled-arrow-364');
  const clauses = pooledReadingOf(clausesRaw, 'eval/graph/real-metrics.json#readings.pooled-clauses-390');

  if (arrow.commit !== ledgerEvidence.commit || clauses.commit !== ledgerEvidence.commit) {
    refusals.push('the pooled readings are not at the ledger commit');
  }
  if (arrow.total !== ledgerEvidence.total || clauses.total !== ledgerEvidence.total) {
    refusals.push('the pooled readings are not on the ledger denominator');
  }
  if (arrow.samples !== ledgerEvidence.samples || clauses.samples !== ledgerEvidence.samples) {
    refusals.push('the pooled readings do not share the ledger sample count');
  }
  const ledgerMatches =
    clauses.arm === ledgerArm &&
    clauses.ex === ledgerEvidence.ex &&
    clauses.psjs === ledgerEvidence.psjs &&
    clauses.executable === ledgerEvidence.executable &&
    (ledgerEvidence.shots === undefined ? clauses.shots === undefined : clauses.shots === ledgerEvidence.shots);
  if (!ledgerMatches) refusals.push('the ledger evidence is not the promoted arm reading');

  const arrowSpend = record(arrowRaw.spend, 'readings.pooled-arrow-364.spend');
  const promptTokens = numberField(arrowSpend, 'promptTokens', 'readings.pooled-arrow-364.spend');
  const completionTokens = numberField(arrowSpend, 'completionTokens', 'readings.pooled-arrow-364.spend');
  const cases = arrow.samples * arrow.total;
  if (!(promptTokens + completionTokens > 0) || cases <= 0) {
    throw new Error('shipment manifest: pooled-arrow-364 records no spend for a billed reading');
  }
  const tokensPerCase = round2((promptTokens + completionTokens) / cases);
  const arrowCostNote = 'bill tokens per case from the same commit and denominator reading pooled-arrow-364';
  const clausesCostNote =
    'pooled-clauses-390 is a replay of the frozen reading with zero incremental spend; the prompt bytes ' +
    'are unchanged, so its prompt cost is the same commit and denominator reading pooled-arrow-364';
  const arrowCost: CostEvidence = {
    unit: 'tokensPerCase',
    value: tokensPerCase,
    source: 'eval/graph/real-metrics.json#readings.pooled-arrow-364.spend',
    note: arrowCostNote,
  };
  const clausesCost: CostEvidence = {
    unit: 'tokensPerCase',
    value: tokensPerCase,
    source: 'eval/graph/real-metrics.json#readings.pooled-arrow-364.spend',
    note: clausesCostNote,
  };
  const candidates: ManifestCandidate[] = [
    {
      id: arrow.arm,
      role: 'incumbent',
      correct: Math.round(arrow.ex * arrow.total),
      total: arrow.total,
      accuracyPercent: round2(arrow.ex * 100),
      cost: arrowCost,
      normalizedScore: costScore(round2(arrow.ex * 100), arrowCost),
    },
    {
      id: clauses.arm,
      role: 'challenger',
      correct: Math.round(clauses.ex * clauses.total),
      total: clauses.total,
      accuracyPercent: round2(clauses.ex * 100),
      cost: clausesCost,
      normalizedScore: costScore(round2(clauses.ex * 100), clausesCost),
    },
  ];

  const promotion = decidePromotion(clauses, arrow);
  const gatePassed = promotion.adopt && ledgerMatches && clauses.arm === GRAPH_RECIPE.arm;
  if (!promotion.adopt) refusals.push(`the promotion gate refused the challenger: ${promotion.because}`);
  if (clauses.arm !== GRAPH_RECIPE.arm) {
    refusals.push(`ledger arm '${clauses.arm}' is not GRAPH_RECIPE.arm '${GRAPH_RECIPE.arm}'`);
  }
  const winner = rankCandidates(candidates);
  const winnerId = winner?.id ?? '';
  if (winnerId !== GRAPH_RECIPE.arm) {
    refusals.push(`highest cost-normalized candidate '${winnerId}' is not GRAPH_RECIPE.arm '${GRAPH_RECIPE.arm}'`);
  }

  return {
    domain: 'text2cypher',
    product: {
      declaration: 'GRAPH_RECIPE',
      values: JSON.parse(JSON.stringify(GRAPH_RECIPE)) as Record<string, unknown>,
      sources: [
        {
          path: sourcePath,
          anchor: 'export const GRAPH_RECIPE: GraphRecipe = {',
          sha256: digestOf(literal),
        },
      ],
    },
    evidence: {
      ledger: { path: 'eval/graph/default-arm.json', sha256: digestOf(ledger.raw) },
      candidates,
      declarations: [
        {
          path: 'eval/graph/real-metrics.json',
          sha256: digestOf(metrics.raw),
          value: { promoted: clauses.arm, incumbent: arrow.arm },
        },
      ],
    },
    gate: {
      kind: 'paired-promotion',
      passed: gatePassed,
      adopt: promotion.adopt,
      deltaPp: round2(promotion.deltaEx * 100),
      minDeltaPp: round2(PROMOTION_MIN_DELTA * 100),
      guardSigmas: GUARD_SIGMAS,
      because: promotion.because,
    },
    selection: {
      basis: 'cost-normalized-score',
      winner: winnerId,
      score: winner?.normalizedScore ?? null,
      scoreUnit: SCORE_UNIT.tokensPerCase,
      gatePassed,
      agreesWithProduct: refusals.length === 0,
    },
    refusals,
  };
}

function domainText2sparql(ctx: Context): DomainManifest {
  const recipeSourcePath = 'packages/ai/src/graph-recipe.ts';
  const recipeSource = ctx.read(recipeSourcePath);
  const recipeLiteral = extractBetween(recipeSource, 'export const GRAPH_RECIPE: GraphRecipe = {', '\n};');

  const askPath = 'packages/ai/src/graph-ask.ts';
  const askSource = ctx.read(askPath);
  const retryLine = extractLine(askSource, 'retry: options.emptyRetry ?? \'diagnosed\'');
  const match = /emptyRetry \?\? '([a-z]+)'/.exec(retryLine);
  const emptyRetryDefault = match?.[1] ?? '';
  const repairLine = extractLine(
    askSource,
    'const repair = repairVocabulary(statement, vocabularyOfSchema((chosen as OntologyDbPort).schema));',
  );
  const vocabularyRepair = repairLine.includes('repairVocabulary');
  const refusals: string[] = [];
  if (emptyRetryDefault !== GRAPH_RECIPE.emptyRetry) {
    refusals.push(`the asker default '${emptyRetryDefault}' is not GRAPH_RECIPE.emptyRetry '${GRAPH_RECIPE.emptyRetry}'`);
  }
  if (!vocabularyRepair) refusals.push('the asker no longer applies the vocabulary repair on an empty answer');

  const ledger = readJson(ctx, 'eval/baseline/spider4sparql-arm.json');
  const promptVersion = stringField(ledger.value, 'promptVersion', 'spider4sparql-arm.json');
  const model = stringField(ledger.value, 'model', 'spider4sparql-arm.json');
  const instrument = stringField(ledger.value, 'instrument', 'spider4sparql-arm.json');
  const correct = numberField(ledger.value, 'correct', 'spider4sparql-arm.json');
  const scored = numberField(ledger.value, 'scored', 'spider4sparql-arm.json');
  const accuracyPublished = numberField(ledger.value, 'accuracyPercent', 'spider4sparql-arm.json');
  const calls = numberField(ledger.value, 'calls', 'spider4sparql-arm.json');
  const costBlock = record(ledger.value.cost, 'spider4sparql-arm.json cost');
  const measuredYuan = numberField(costBlock, 'measuredYuan', 'spider4sparql-arm.json cost');
  const pairedBlock = record(ledger.value.paired, 'spider4sparql-arm.json paired');

  const accuracyPercent = round2((correct / scored) * 100);
  if (accuracyPercent !== accuracyPublished) {
    refusals.push(`accuracy ${accuracyPercent}% from counts disagrees with the published ${accuracyPublished}%`);
  }
  if (!instrument.includes('createGraphAsk') || !instrument.includes('options.emptyRetry')) {
    refusals.push('the reading instrument does not name the createGraphAsk product path');
  }
  const yuanPerCase = round6(measuredYuan / scored);
  const cost: CostEvidence = {
    unit: 'yuanPerCase',
    value: yuanPerCase,
    source: 'eval/baseline/spider4sparql-arm.json#cost.measuredYuan',
    note: `${String(measuredYuan)} CNY over ${String(scored)} scored cases (${String(calls)} calls)`,
  };
  const normalized = costScore(accuracyPercent, cost);
  const candidates: ManifestCandidate[] = [
    {
      id: promptVersion,
      role: 'confirmed',
      correct,
      total: scored,
      accuracyPercent,
      cost,
      normalizedScore: normalized,
    },
  ];
  const winner = rankCandidates(candidates);
  const winnerId = winner?.id ?? '';
  const gatePassed =
    winnerId === promptVersion &&
    emptyRetryDefault === 'diagnosed' &&
    vocabularyRepair &&
    GRAPH_RECIPE.emptyRetry === 'diagnosed' &&
    accuracyPercent === accuracyPublished;
  if (!gatePassed) refusals.push('the confirmed reading does not match the shipped asker defaults');

  return {
    domain: 'text2sparql',
    product: {
      declaration: 'createGraphAsk defaults + GRAPH_RECIPE',
      values: {
        recipeArm: GRAPH_RECIPE.arm,
        emptyRetryDefault,
        vocabularyRepair,
      },
      sources: [
        {
          path: recipeSourcePath,
          anchor: 'export const GRAPH_RECIPE: GraphRecipe = {',
          sha256: digestOf(recipeLiteral),
        },
        {
          path: askPath,
          anchor: "retry: options.emptyRetry ?? 'diagnosed'",
          sha256: digestOf(retryLine),
        },
        {
          path: askPath,
          anchor: 'const repair = repairVocabulary(statement, vocabularyOfSchema((chosen as OntologyDbPort).schema));',
          sha256: digestOf(repairLine),
        },
      ],
    },
    evidence: {
      ledger: { path: 'eval/baseline/spider4sparql-arm.json', sha256: digestOf(ledger.raw) },
      candidates,
      declarations: [],
    },
    gate: {
      kind: 'single-confirmed-reading',
      passed: gatePassed,
      promptVersion,
      model,
      correct,
      scored,
      calls,
      measuredYuan,
      beforeOnly: numberField(pairedBlock, 'beforeOnly', 'spider4sparql-arm.json paired'),
      afterOnly: numberField(pairedBlock, 'afterOnly', 'spider4sparql-arm.json paired'),
    },
    selection: {
      basis: 'single-confirmed-reading',
      winner: winnerId,
      score: winner?.normalizedScore ?? null,
      scoreUnit: SCORE_UNIT.yuanPerCase,
      gatePassed,
      agreesWithProduct: refusals.length === 0,
    },
    refusals,
  };
}

function domainText2viz(ctx: Context): DomainManifest {
  const sourcePath = 'packages/chart/src/constraints.ts';
  const source = ctx.read(sourcePath);
  const literal = extractLine(source, 'export const SHIPPED_CHART_CONSTRAINTS');
  const refusals: string[] = [];
  for (const constraint of SHIPPED_CHART_CONSTRAINTS) {
    if (!literal.includes(`'${constraint}'`)) {
      refusals.push(`SHIPPED_CHART_CONSTRAINTS literal does not name '${constraint}'`);
    }
  }

  const ledger = readJson(ctx, 'eval/text2vis/baseline.json');
  const scored = numberField(ledger.value, 'scored', 'text2vis/baseline.json');
  const top1 = numberField(ledger.value, 'top1', 'text2vis/baseline.json');
  const shortlist = numberField(ledger.value, 'shortlist', 'text2vis/baseline.json');
  const declined = numberField(ledger.value, 'declined', 'text2vis/baseline.json');
  const census = record(ledger.value.census, 'text2vis/baseline.json census');
  const censusHit = numberField(census, 'hit', 'text2vis/baseline.json census');
  if (censusHit !== top1) {
    refusals.push(`census hit ${String(censusHit)} disagrees with the baseline top-1 ${String(top1)}`);
  }
  const accuracyPercent = round2((top1 / scored) * 100);
  const cost: CostEvidence = {
    unit: 'tokensPerCase',
    value: 0,
    source: 'eval/text2vis/baseline.json',
    note: 'deterministic rule recommender: no model call',
  };
  const candidates: ManifestCandidate[] = [
    {
      id: 'rule-recommender',
      role: 'confirmed',
      correct: top1,
      total: scored,
      accuracyPercent,
      cost,
      normalizedScore: null,
      zeroCost: true,
    },
  ];
  const gatePassed = censusHit === top1 && refusals.length === 0 && SHIPPED_CHART_CONSTRAINTS.length > 0;
  if (!gatePassed) refusals.push('the shipped baseline floor does not match the shipped constraint declaration');
  const winner = rankCandidates(candidates);
  const winnerId = winner?.id ?? '';

  return {
    domain: 'text2viz',
    product: {
      declaration: 'SHIPPED_CHART_CONSTRAINTS',
      values: { constraints: [...SHIPPED_CHART_CONSTRAINTS] },
      sources: [
        {
          path: sourcePath,
          anchor: 'export const SHIPPED_CHART_CONSTRAINTS',
          sha256: digestOf(literal),
        },
      ],
    },
    evidence: {
      ledger: { path: 'eval/text2vis/baseline.json', sha256: digestOf(ledger.raw) },
      candidates,
      declarations: [],
    },
    gate: {
      kind: 'baseline-floor',
      passed: gatePassed,
      scored,
      top1,
      shortlist,
      declined,
      censusHit,
      constraints: [...SHIPPED_CHART_CONSTRAINTS],
    },
    selection: {
      basis: 'zero-token-deterministic',
      winner: winnerId,
      score: null,
      scoreUnit: null,
      gatePassed,
      agreesWithProduct: refusals.length === 0,
    },
    refusals,
  };
}

/** Build the manifest from the files under `root`, reading the product constants from the library. */
export function buildManifest(root: string = defaultRoot()): ShipmentManifest {
  const ctx: Context = {
    root,
    read: (path) => readFileSync(resolve(root, path), 'utf8'),
  };
  const domains = [domainText2sql(ctx), domainText2cypher(ctx), domainText2sparql(ctx), domainText2viz(ctx)];
  const agreed = domains.filter((domain) => domain.selection.agreesWithProduct).length;
  return {
    schemaVersion: 1,
    kind: 'product-shipment-manifest',
    generatedBy: 'tools/shipment-manifest.ts',
    formula: {
      score: 'accuracyPercent / (costPerCase / costScale)',
      costScale: COST_SCALE,
      scoreUnit: SCORE_UNIT,
      tieBreak: 'higher accuracyPercent, then lexicographically smaller id',
    },
    domains,
    summary: {
      domains: domains.length,
      agreed,
      refused: domains.length - agreed,
      allAgree: agreed === domains.length,
      normalizedScoreDomains: domains
        .filter((domain) => domain.selection.score !== null)
        .map((domain) => domain.domain),
      zeroCostDomains: domains
        .filter((domain) => domain.evidence.candidates.some((candidate) => candidate.zeroCost === true))
        .map((domain) => domain.domain),
    },
  };
}

/** The domain-level refusals inside a manifest, independent of whether the stored copy matches. */
export function internalProblems(manifest: ShipmentManifest): string[] {
  const problems: string[] = [];
  for (const domain of manifest.domains) {
    if (!domain.gate.passed) problems.push(`${domain.domain}: gate '${domain.gate.kind}' did not pass`);
    if (domain.selection.gatePassed !== domain.gate.passed) {
      problems.push(`${domain.domain}: selection gatePassed does not match the gate verdict`);
    }
    const ranked = rankCandidates(domain.evidence.candidates);
    if (ranked === undefined || domain.selection.winner !== ranked.id) {
      problems.push(
        `${domain.domain}: selection winner '${domain.selection.winner}' is not the top-ranked candidate ` +
          `'${ranked?.id ?? 'none'}'`,
      );
    } else if (domain.selection.score !== (ranked.normalizedScore ?? null)) {
      problems.push(
        `${domain.domain}: selection score ${String(domain.selection.score)} does not match the candidate score ` +
          `${String(ranked.normalizedScore ?? null)}`,
      );
    }
    if (!domain.selection.agreesWithProduct) {
      problems.push(`${domain.domain}: selection winner '${domain.selection.winner}' does not agree with the product declaration`);
    }
    for (const refusal of domain.refusals) problems.push(`${domain.domain}: ${refusal}`);
  }
  return problems;
}

/** The first path at which two JSON values differ, or `null` when they are equal. */
export function firstDifference(left: unknown, right: unknown, path = ''): string | null {
  if (left === right) return null;
  if (typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)) return null;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
    return path === '' ? '<root>' : path;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return path === '' ? '<root>' : path;
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      if (index >= left.length || index >= right.length) {
        return `${path}[${String(index)}]`.replace(/^\./, '');
      }
      const diff = firstDifference(left[index], right[index], `${path}[${String(index)}]`);
      if (diff !== null) return diff;
    }
    return null;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])].sort();
  for (const key of keys) {
    const next = path === '' ? key : `${path}.${key}`;
    if (!(key in leftRecord) || !(key in rightRecord)) return next;
    const diff = firstDifference(leftRecord[key], rightRecord[key], next);
    if (diff !== null) return diff;
  }
  return null;
}

/** Rebuild the manifest and compare it byte-for-byte with the stored file under `root`. */
export function manifestProblems(root: string = defaultRoot()): string[] {
  const path = resolve(root, MANIFEST_PATH);
  if (!existsSync(path)) {
    return [`missing manifest at ${MANIFEST_PATH}; run tsx tools/shipment-manifest.ts --write`];
  }
  const raw = readFileSync(path, 'utf8');
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return [`${MANIFEST_PATH} is not valid JSON`];
  }
  let fresh: ShipmentManifest;
  try {
    fresh = buildManifest(root);
  } catch (error) {
    return [`cannot rebuild the manifest: ${(error as Error).message}`];
  }
  const problems = internalProblems(fresh);
  const expected = `${JSON.stringify(fresh, null, 2)}\n`;
  if (raw !== expected) {
    const diff = firstDifference(stored, fresh, '');
    if (diff === null) {
      problems.push(`${MANIFEST_PATH} formatting differs from the rebuild; run tsx tools/shipment-manifest.ts --write`);
    } else {
      problems.push(`${MANIFEST_PATH} differs from the rebuild at ${diff}; run tsx tools/shipment-manifest.ts --write`);
    }
  }
  return problems;
}

function defaultRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

/** One-line summary printed by both CLI modes. */
export function summaryLine(manifest: ShipmentManifest): string {
  const winners = manifest.domains.map((domain) => `${domain.domain}=${domain.selection.winner}`);
  return (
    `shipment manifest: ${String(manifest.summary.agreed)}/${String(manifest.summary.domains)} domains agree, ` +
    `${String(manifest.summary.refused)} refused — ${winners.join(' · ')}`
  );
}

/** Self-test: the fresh manifest passes, and three structurally tampered copies are refused. */
export function selfTest(log: (line: string) => void = console.log): number {
  const problems: string[] = [];
  let checks = 0;
  const expect = (condition: boolean, message: string): void => {
    checks += 1;
    if (!condition) problems.push(message);
  };
  const fresh = buildManifest();
  expect(internalProblems(fresh).length === 0, 'the fresh manifest has internal problems');
  expect(fresh.summary.allAgree, 'the fresh manifest does not have all four domains agreeing');
  expect(costScore(65.93, { unit: 'tokensPerCase', value: 317 }) === 207.98, 'costScore changed for the shipped SQL arm');
  expect(costScore(66.63, { unit: 'tokensPerCase', value: 0 }) === null, 'a zero-cost arm was given a finite score');
  expect(extractBetween('a export const X = { b: 1 };\n}; z', 'export const X = {', '\n};') === 'export const X = { b: 1 };\n};', 'extractBetween returned the wrong bytes');

  type MutableManifest = ShipmentManifest & { domains: DomainManifest[] };
  const clone = (): MutableManifest => JSON.parse(JSON.stringify(fresh)) as MutableManifest;
  const edit = (target: MutableManifest, index: number, change: (current: DomainManifest) => DomainManifest): void => {
    const current = target.domains[index];
    if (current === undefined) throw new Error(`self-test: domain ${String(index)} is missing`);
    target.domains[index] = change(current);
  };

  const tampered = clone();
  edit(tampered, 0, (current) => ({
    ...current,
    selection: { ...current.selection, agreesWithProduct: false },
  }));
  expect(internalProblems(tampered).some((problem) => problem.includes('selection winner')), 'a tampered selection was accepted');
  expect(firstDifference(fresh, tampered) === 'domains[0].selection.agreesWithProduct', 'firstDifference did not name the tampered selection path');

  const gateTampered = clone();
  edit(gateTampered, 1, (current) => ({
    ...current,
    gate: { ...current.gate, passed: false },
  }));
  expect(internalProblems(gateTampered).some((problem) => problem.includes('did not pass')), 'a failed gate was accepted');

  const scoreTampered = clone();
  edit(scoreTampered, 2, (current) => ({
    ...current,
    selection: { ...current.selection, winner: 'other-arm' },
  }));
  expect(firstDifference(fresh, scoreTampered) === 'domains[2].selection.winner', 'firstDifference missed a tampered winner');

  const refused = [tampered, gateTampered, scoreTampered].filter((copy) => internalProblems(copy).length > 0).length;
  for (const problem of problems) log(`FAILED ${problem}`);
  log(`shipment manifest self-test: ${String(checks)} checks, ${String(refused)} tampered manifests refused, ${String(problems.length)} problems`);
  return problems.length === 0 ? 0 : 1;
}

/** CLI entry point. `--check` by default, `--write [--out path]` to regenerate, `--self-test`. */
export function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = console.log,
  root: string = defaultRoot(),
): number {
  try {
    if (argv.includes('--self-test')) return selfTest(log);
    if (argv.includes('--write')) {
      const manifest = buildManifest(root);
      const problems = internalProblems(manifest);
      if (problems.length > 0) {
        for (const problem of problems) log(`FAILED ${problem}`);
        return 1;
      }
      const outIndex = argv.indexOf('--out');
      const out = outIndex >= 0 ? resolve(argv[outIndex + 1] ?? '') : resolve(root, MANIFEST_PATH);
      writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
      log(`shipment manifest: wrote ${relative(root, out) || out} — ${summaryLine(manifest)}`);
      return 0;
    }
    const problems = manifestProblems(root);
    if (problems.length > 0) {
      for (const problem of problems) log(`FAILED ${problem}`);
      return 1;
    }
    const stored = JSON.parse(readFileSync(resolve(root, MANIFEST_PATH), 'utf8')) as ShipmentManifest;
    log(summaryLine(stored));
    log(
      `shipment manifest: ${String(stored.summary.normalizedScoreDomains.length)} numeric cost-normalized selections ` +
        `(${stored.summary.normalizedScoreDomains.join(', ')}), zero-cost: ${stored.summary.zeroCostDomains.join(', ') || 'none'}`,
    );
    return 0;
  } catch (error) {
    log(`FAILED shipment manifest: ${(error as Error).message}`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
