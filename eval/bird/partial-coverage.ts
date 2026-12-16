/**
 * A question-level partial-coverage criterion for the value-grounding pricing experiment.
 *
 * Z.43 closed with an honest null: the full-coverage criterion in `value-pricing.ts` returned
 * neitherFull=60 and p=1. Reading the code (directive 14 — a counter-intuitive result deserves a
 * source audit) showed why that number was structurally forced, not a finding about retrieval:
 *
 * 1. `armCoversGold` demands an arm cover EVERY gold field. Gold is extracted from the whole gold
 *    SQL by `gold-fields.ts` — SELECT and JOIN columns included — while value retrieval only owns
 *    the columns a question names a value for. Both arms therefore fail full coverage on almost
 *    every question, and a McNemar test over zero discordant pairs can only return p=1.
 * 2. `buildPricedCase` stores in `semantic` only the fields the semantic arm supplied BEYOND the
 *    lexical arm. Scoring that delta as if it were the fused arm makes fusion a superset of lexical
 *    by construction, so "lexical wins" is impossible and the pair degenerates.
 *
 * This module fixes the criterion without touching the shipped prompt or the old instrument:
 *
 * - The paired arms are INDEPENDENT: the product's shipped lexical `values` retrieval versus a
 *   fresh semantic retrieval over the profile vocabulary. Neither is a subset of the other, so
 *   either can win a question. Pairing fusion (a union) against lexical would be structurally
 *   one-sided — lexical wins would be impossible — and the exact test would degenerate.
 * - `fusedArm` (the UNION) is still computed, but as EVIDENCE: it is what the shipped prompt would
 *   actually ground once both arms are fused. It is never used as a paired arm.
 * - The paired unit stays the QUESTION. Per question we compare how many gold fields the semantic
 *   arm grounded against the lexical arm, then run the repository's audited exact sign test
 *   (`mcnemarExact`) over the semantic-wins / lexical-wins discordance. Counting fields inside a
 *   question as independent pairs would be pseudoreplication; the question is the unit.
 * - `pairedResolution` reports the minimum detectable effect beside p, so a null from an
 *   underpowered run is read as "not resolved", never as "no difference".
 *
 * Field coverage, fused coverage and confirmed gain are still emitted, but explicitly as EVIDENCE
 * for why a pair moved — the pair is the price. A hash-provider run is a HARNESS PROOF; only a
 * hosted provider in the Org-secret workflow yields a priced reading, and even that prices prompt
 * grounding coverage, NOT execution accuracy. Nothing here promotes an arm into `SHIPPED_SQL`.
 */
import { mcnemarExact, pairedResolution, type PairedResolution } from '@agentix-e/nl2charts-devkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withEmbeddingCache, type DatabaseProfile, type EmbeddingProvider } from '@agentix-e/nl2charts-ai';
import { buildSemanticIndex, searchSemanticValues } from './semantic-values.js';
import { goldKeys } from './gold-fields.js';
import { buildValueIndex, findValues, type ValueMatch } from './values.js';

/** The pinned anti-misquote note carried by every report from this module. */
export function coverageNote(): string {
  return 'PARTIAL-COVERAGE PRICING — question-level paired sign test of independent lexical values '
    + 'vs semantic value retrieval; a field counts when the arm grounded it, full coverage is not '
    + 'required. A hash-provider run is a HARNESS PROOF, NOT an accuracy claim; a hosted-provider '
    + 'run prices prompt grounding coverage, NOT execution accuracy. Fused-union coverage, field '
    + 'coverage and confirmed gain are evidence, not the price. Promotion to SHIPPED_SQL needs a '
    + 'pre-registered threshold in a real dispatch.';
}

/** The union of two canonical `table.column` field sets, deduplicated. */
export function fusedArm(
  lexical: readonly string[],
  semantic: readonly string[],
): string[] {
  return [...new Set([...lexical, ...semantic])];
}

/** How many gold fields an arm actually grounded. */
export function armHits(gold: readonly string[], arm: readonly string[]): number {
  const found = new Set(arm);
  let hits = 0;
  for (const field of gold) if (found.has(field)) hits += 1;
  return hits;
}

/** One question priced on the partial-coverage criterion. */
export interface CoverageCase {
  readonly question_id: number;
  readonly question: string;
  /** Canonical gold `table.column` fields from the question's SQL. */
  readonly gold: readonly string[];
  /** Canonical fields the shipped lexical `values` arm grounded. */
  readonly lexical: readonly string[];
  /** Canonical fields the semantic arm grounded — INDEPENDENT, not the beyond-lexical delta. */
  readonly semantic: readonly string[];
}

/** Aggregate paired report. The discordant pair is the price; the rest is evidence. */
export interface PartialCoverageReport {
  readonly note: string;
  /** Questions with at least one resolvable gold field. */
  readonly questions: number;
  /** Questions where fusion grounded strictly more gold fields than lexical (b). */
  readonly fusedWins: number;
  /** Questions where lexical grounded strictly more gold fields than fusion (c). */
  readonly lexicalWins: number;
  /** Questions where both arms grounded the same number of gold fields. */
  readonly ties: number;
  readonly discordant: number;
  /** Two-sided exact McNemar p over (fusedWins, lexicalWins); 1 when none. */
  readonly mcnemarP: number;
  readonly goldFields: number;
  readonly lexicalHits: number;
  readonly semanticHits: number;
  /** Gold fields the fused union grounded — evidence of what the shipped prompt would see. */
  readonly fusedHits: number;
  readonly lexicalCoverage: number;
  readonly semanticCoverage: number;
  readonly fusedCoverage: number;
  readonly confirmedGain: number;
  /** Paired resolution on the same discordance: interval and minimum detectable effect. */
  readonly resolution: PairedResolution;
}

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.min(1, Math.max(0, numerator / denominator));
}

/**
 * Price a set of already-built cases. Pure: no provider, no I/O, fully auditable.
 *
 * For each question with gold, compare the independent semantic arm's gold-field hits against the
 * lexical arm's. A strict inequality is one discordant pair in that direction; equality is a tie
 * and carries no information. No-gold questions are excluded — they cannot discriminate. The
 * fused union's coverage, field coverages and gain are accumulated over the same questions and
 * reported as evidence only, never as a paired arm (a union against one of its parts cannot lose).
 */
export function pricePartialCoverage(cases: readonly CoverageCase[]): PartialCoverageReport {
  let fusedWins = 0;
  let lexicalWins = 0;
  let ties = 0;
  let goldFields = 0;
  let lexicalHits = 0;
  let semanticHits = 0;
  let fusedHits = 0;

  for (const item of cases) {
    if (item.gold.length === 0) continue;
    const lexicalHere = armHits(item.gold, item.lexical);
    const semanticHere = armHits(item.gold, item.semantic);
    if (semanticHere > lexicalHere) fusedWins += 1;
    else if (semanticHere < lexicalHere) lexicalWins += 1;
    else ties += 1;
    goldFields += item.gold.length;
    lexicalHits += lexicalHere;
    semanticHits += semanticHere;
    fusedHits += armHits(item.gold, fusedArm(item.lexical, item.semantic));
  }

  const questions = fusedWins + lexicalWins + ties;
  const discordant = fusedWins + lexicalWins;
  return {
    note: coverageNote(),
    questions,
    fusedWins,
    lexicalWins,
    ties,
    discordant,
    mcnemarP: mcnemarExact(fusedWins, lexicalWins),
    goldFields,
    lexicalHits,
    semanticHits,
    fusedHits,
    lexicalCoverage: ratio(lexicalHits, goldFields),
    semanticCoverage: ratio(semanticHits, goldFields),
    fusedCoverage: ratio(fusedHits, goldFields),
    confirmedGain: semanticHits - lexicalHits,
    // pairedResolution reports delta = (onlySecond - onlyFirst)/total. Pass lexical wins first so
    // a positive delta means "the semantic arm is ahead", matching fusedWins and confirmedGain.
    // (mcnemarExact is symmetric, so the p-value is unaffected by this order.)
    resolution: pairedResolution(lexicalWins, fusedWins, questions),
  };
}

/** Cached dev question shape, shared with the other BIRD instruments. */
export interface DevQuestion {
  readonly question_id: number;
  readonly question: string;
  readonly db_id: string;
  readonly SQL: string;
}

export interface CoverageOptions {
  readonly signal?: AbortSignal;
}

/**
 * Build one coverage case from a real dev question.
 *
 * Gold comes from the question's own SQL. Both arms are kept INDEPENDENT: the lexical arm is the
 * caller's `findValues` hits, and the semantic arm is a fresh `searchSemanticValues` over the
 * profile vocabulary. Keeping the semantic hits unfiltered — rather than the beyond-lexical delta
 * `buildPricedCase` stores — is what makes the pair symmetric and lets "lexical wins" occur.
 */
export async function buildCoverageCase(
  item: DevQuestion,
  profile: DatabaseProfile,
  lexical: readonly ValueMatch[],
  provider: EmbeddingProvider,
  options: CoverageOptions = {},
): Promise<CoverageCase> {
  const gold = [...goldKeys(item.SQL, profile)].sort();
  const lexicalFields = [...new Set(lexical.map((m) => `${m.table}.${m.column}`))].sort();
  const index = await buildSemanticIndex(profile, provider, { signal: options.signal });
  const hits = await searchSemanticValues(index, item.question, provider, { signal: options.signal });
  const semanticFields = [
    ...new Set(hits.map((hit) => `${hit.field.table}.${hit.field.column}`)),
  ].sort();
  return {
    question_id: item.question_id,
    question: item.question,
    gold,
    lexical: lexicalFields,
    semantic: semanticFields,
  };
}

/** A human-readable rendering with the note, the pair, p and MDE on separate lines. */
export function renderPartialCoverage(report: PartialCoverageReport): string {
  const lines = [
    report.note,
    `questions priced: ${String(report.questions)}`,
    `paired hits — fused wins: ${String(report.fusedWins)}  lexical wins: ${String(report.lexicalWins)}  `
      + `ties: ${String(report.ties)}  discordant: ${String(report.discordant)}`,
    `discordant McNemar exact p = ${report.mcnemarP.toFixed(4)}  `
      + `delta = ${(report.resolution.delta * 100).toFixed(2)}pp  `
      + `95% CI [${(report.resolution.low * 100).toFixed(2)}, ${(report.resolution.high * 100).toFixed(2)}]pp  `
      + `MDE = ${(report.resolution.mde * 100).toFixed(2)}pp`,
    `field coverage — lexical: ${(report.lexicalCoverage * 100).toFixed(2)}%  `
      + `semantic: ${(report.semanticCoverage * 100).toFixed(2)}%  `
      + `confirmed gain (fields): ${String(report.confirmedGain)}`,
  ];
  return lines.join('\n');
}

/** Real filesystem reader for the CLI, exported so its behaviour is testable without the cache. */
export function fsReader(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8');
}

export const DEFAULT_PROFILE_CACHE = join('eval', '.cache', 'bird', 'profiles');

/**
 * Run the partial-coverage proof over cached dev questions with injected seams.
 *
 * Reader, logger and provider are injected: CI has no gitignored cache and no key, so the same
 * pure functions are exercised there with in-memory strings and a hash provider. A hosted provider
 * supplied by the Org-secret workflow turns the identical path into a priced reading. Each case
 * embeds the profile vocabulary once and the question once — one semantic search per question —
 * so this adds no second embedding pass over the older full-coverage instrument.
 */
export async function runPartialCoverage(
  read: (path: string) => string,
  log: (text: string) => void,
  provider: EmbeddingProvider,
  limit: number,
  profileCache: string = DEFAULT_PROFILE_CACHE,
): Promise<PartialCoverageReport> {
  const cache = join('eval', '.cache', 'bird');
  const dev = JSON.parse(read(join(cache, 'dev', 'dev_20240627', 'dev.json'))) as DevQuestion[];
  const loadProfile = (dbId: string): DatabaseProfile => JSON.parse(
    read(join(profileCache, `${dbId}.json`)),
  ) as DatabaseProfile;
  const profiles = new Map<string, DatabaseProfile>();
  const cases: CoverageCase[] = [];
  // Every question rebuilds the profile's semantic index, so the same vocabulary texts would be
  // embedded again per question over the same database. One cache for the run pays each text once
  // and leaves the vectors and the report unchanged.
  const cached = withEmbeddingCache(provider);
  for (const item of dev.slice(0, limit)) {
    let profile = profiles.get(item.db_id);
    if (profile === undefined) {
      profile = loadProfile(item.db_id);
      profiles.set(item.db_id, profile);
    }
    // The baseline is the product's own `values` arm — never a hand-written stand-in weaker than
    // the shipped prompt, which would inflate the semantic arm's apparent gain.
    const lexical = findValues(buildValueIndex(profile), item.question);
    cases.push(await buildCoverageCase(item, profile, lexical, cached));
  }
  const report = pricePartialCoverage(cases);
  log(JSON.stringify(report, null, 2));
  return report;
}

/** Whether this module is the CLI entry rather than imported. */
export function isEntryPoint(argv1: string | undefined): boolean {
  return argv1 !== undefined && argv1.endsWith('partial-coverage.ts');
}

/** The real stdout logger, exported so its behaviour is testable like the other CLI seams. */
export function stdoutLogger(text: string): void {
  console.log(text);
}

/**
 * CLI entry. The provider is chosen from the environment by `providerFromEnv` in the pricing
 * module: hash locally (a harness proof), hosted when the Org-secret workflow injects a real one.
 * Keeping provider construction out of `runPartialCoverage` keeps that substitution one line.
 */
export async function main(
  read: (path: string) => string = fsReader,
  log: (text: string) => void = stdoutLogger,
): Promise<void> {
  const limit = Number(process.env.PARTIAL_COVERAGE_LIMIT ?? '60');
  const rawCeiling = process.env.VALUE_PRICING_ACCEPT_COST;
  const ceiling = rawCeiling === undefined || rawCeiling === '' ? undefined : Number(rawCeiling);
  if (ceiling !== undefined && (!Number.isFinite(ceiling) || ceiling <= 0)) {
    throw new Error(`VALUE_PRICING_ACCEPT_COST must be a positive number of yuan, got ${rawCeiling}`);
  }
  const { providerFromEnv, enforceCostCeiling } = await import('./value-pricing.js');
  const provider = providerFromEnv();
  // Cost parity with the full-coverage ruler: the same workflow injects accept_cost for both, so
  // both must refuse an over-budget or unpriceable hosted dispatch BEFORE the first embed call.
  // The hash provider has no price row and no ceiling, so a harness proof is never blocked.
  enforceCostCeiling(provider.model, limit, ceiling);
  const profileCache = process.env.BIRD_PROFILE_CACHE ?? DEFAULT_PROFILE_CACHE;
  await runPartialCoverage(read, log, provider, limit, profileCache);
}

if (isEntryPoint(process.argv[1])) {
  void main();
}
