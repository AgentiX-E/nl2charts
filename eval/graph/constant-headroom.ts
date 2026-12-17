/**
 * New closed-form normalisation classes inside the post-clause CypherBench `constant` residual.
 *
 * Round 392 recounted the 331 failures left after the clause normaliser shipped: 81 are
 * `constant` failures, the second largest kind after `structure`. This tool asks, without a model
 * call or a database call, whether any gold-free literal rewrite can decide them:
 *
 * - it classifies each failing statement by the type of the first differing constant (string,
 *   year, number, date, boolean) and by where the literal sits (WHERE, a node/relationship pattern,
 *   a projection or a CASE branch);
 * - it prices eight closed-form literal families (a schema-grounded River/Lake/Ocean/Genre/
 *   FictionalUniverse/Industry/Country canonicalisation and a date-property year extraction) as an
 *   upper bound on the questions each can repair, and subtracts the questions that are *passing*
 *   today and whose literals the same rule would move away from the human query. The loss side is
 *   the point: an entity name convention that differs between questions cannot be normalised
 *   without breaking the questions that already use the other spelling.
 *
 * A family is pre-registered only when its net ceiling (gains - lossRisk) reaches the 24-net-win
 * bar and it is the unique family above it; zero or several leave the round at
 * `no-preregistration`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CYPHERBENCH_GRAPHS, parseCypherBench } from './cypherbench.js';
import { vocabularyOf } from './clause-ceiling.js';
import { applyClauseRewrites } from './clause-rewrite.js';
import { runIfEntry } from './entry.js';
import { recordedDetailsOf } from './clause-residual.js';
import { BAR_NET_WINS } from './residual-ceiling.js';
import { constantsOf, residualOf, unquoteLiteral } from './residual.js';
import { parseCypherBenchSchema } from './schema.js';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

/** Default cache holding the corpus, the seven schemas and the seven reading shards. */
export const DEFAULT_CACHE = resolve(ROOT, 'eval/.cache/cypherbench');

/** The graphs the released test set covers, in the order the corpus spells them. */
export const CONSTANT_GRAPHS = CYPHERBENCH_GRAPHS;

/** Constant types, in a fixed order. */
export const CONSTANT_TYPES = ['string', 'year', 'number', 'date', 'boolean'] as const;

export type ConstantType = (typeof CONSTANT_TYPES)[number];

/** Where the first differing literal appears, in a fixed order. */
export const CONSTANT_LOCATIONS = ['where', 'pattern', 'projection', 'case', 'other'] as const;

export type ConstantLocation = (typeof CONSTANT_LOCATIONS)[number];

/** The gold-free closed-form literal families this round prices, in a fixed order. */
export const CONSTANT_FAMILIES = [
  'river-strip',
  'lake-strip',
  'ocean-suffix',
  'genre-film-suffix',
  'universe-suffix',
  'industry-suffix',
  'country-suffix',
  'date-year-extract',
] as const;

export type ConstantFamily = (typeof CONSTANT_FAMILIES)[number];

/** The family buckets a constant failure can land in: the eight families plus `other`. */
export const CONSTANT_FAMILY_BUCKETS = [...CONSTANT_FAMILIES, 'other'] as const;

export type ConstantFamilyBucket = (typeof CONSTANT_FAMILY_BUCKETS)[number];

/** The id of the union of all literal families, priced alongside them. */
export const COMBINED_CANDIDATE = 'schema-name-normaliser';

const OCEAN_NAMES = new Set(['Pacific', 'Indian', 'Atlantic', 'Arctic']);

const FAMILY_MECHANISMS: Readonly<Record<ConstantFamily, string>> = {
  'river-strip': 'Strip the trailing " River" from a literal naming a river.',
  'lake-strip': 'Strip the leading "Lake " from a literal naming a lake.',
  'ocean-suffix': 'Append " Ocean" to an ocean literal when the question names an ocean.',
  'genre-film-suffix': 'Append " film" to a genre literal when the question says the genre films.',
  'universe-suffix': 'Append " universe" to a universe literal when the question says the universe.',
  'industry-suffix': 'Append " industry" to an industry literal when the question says the industry.',
  'country-suffix': 'Expand "United States" to "United States of America".',
  'date-year-extract': 'Rewrite a date-property comparison against a quoted year to the .year integer form.',
};

/** The type of a differing literal, read from the literal alone. */
export function constantTypeOf(value: string): ConstantType {
  if (/^(19|20)\d{2}$/.test(value)) return 'year';
  if (/^-?\d+(\.\d+)?$/.test(value)) return 'number';
  if (/^(true|false)$/i.test(value)) return 'boolean';
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return 'date';
  return 'string';
}

/** Collect the date-typed property names a graph's schema declares on entities and relations. */
export function datePropertiesOf(schemaText: string): readonly string[] {
  const parsed = JSON.parse(schemaText) as {
    readonly entities: readonly { readonly properties: Readonly<Record<string, string>> }[];
    readonly relations: readonly { readonly properties: Readonly<Record<string, string>> }[];
  };
  const names = new Set<string>();
  for (const item of [...parsed.entities, ...parsed.relations]) {
    for (const [name, kind] of Object.entries(item.properties)) {
      if (kind === 'date') names.add(name);
    }
  }
  return [...names].sort();
}

export interface LiteralEdit {
  readonly family: ConstantFamily;
  readonly replacement: string;
}

/** The gold-free literal edit a family would apply to this literal, if any. */
export function canonicalLiteralEdit(graph: string, literal: string, question: string): LiteralEdit | undefined {
  const lowered = question.toLowerCase();
  if (graph === 'geography' && literal.endsWith(' River')) {
    return { family: 'river-strip', replacement: literal.slice(0, -6) };
  }
  if (graph === 'geography' && literal.startsWith('Lake ')) {
    return { family: 'lake-strip', replacement: literal.slice(5) };
  }
  if (graph === 'geography' && OCEAN_NAMES.has(literal) && /\bocean\b/i.test(question)) {
    return { family: 'ocean-suffix', replacement: `${literal} Ocean` };
  }
  if (graph === 'movie' && !/film$/i.test(literal) && lowered.includes(`${literal.toLowerCase()} film`)) {
    return { family: 'genre-film-suffix', replacement: `${literal} film` };
  }
  if (
    graph === 'fictional_character'
    && !/universe$/i.test(literal)
    && lowered.includes(`${literal.toLowerCase()} universe`)
  ) {
    return { family: 'universe-suffix', replacement: `${literal} universe` };
  }
  if (graph === 'company' && !/industry$/i.test(literal) && lowered.includes(`${literal.toLowerCase()} industry`)) {
    return { family: 'industry-suffix', replacement: `${literal} industry` };
  }
  if (literal === 'United States' && /\bUnited States\b/.test(question)) {
    return { family: 'country-suffix', replacement: 'United States of America' };
  }
  return undefined;
}

/** Quoted string literals in a statement, with whichever quote style and escapes they use. */
const QUOTED = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;

function maskStrings(text: string): string {
  return text.replace(QUOTED, (match) => ' '.repeat(match.length));
}

/** Where a literal sits relative to the statement's clauses. */
export function constantLocationOf(statement: string, literal: string): ConstantLocation {
  let offset = -1;
  for (const match of statement.matchAll(QUOTED)) {
    if (unquoteLiteral(match[2] as string) === literal) {
      offset = match.index;
      break;
    }
  }
  if (offset < 0) return 'other';
  const masked = maskStrings(statement.slice(0, offset));
  let lastIndex = -1;
  let lastKeyword = '';
  let caseIndex = -1;
  for (const match of masked.matchAll(/\b(WHERE|MATCH|MERGE|CREATE|RETURN|WITH|CASE)\b/gi)) {
    const keyword = (match[1] as string).toUpperCase();
    const index = match.index;
    if (keyword === 'CASE') caseIndex = index;
    else {
      lastIndex = index;
      lastKeyword = keyword;
    }
  }
  if (lastKeyword === '') return 'other';
  if (caseIndex > lastIndex) return 'case';
  if (lastKeyword === 'WHERE') return 'where';
  if (lastKeyword === 'RETURN' || lastKeyword === 'WITH') return 'projection';
  return 'pattern';
}

/** The string constants one statement binds that the gold does not, and vice versa. */
export function literalMismatches(statement: string, gold: string): { readonly extra: readonly string[]; readonly missing: readonly string[] } {
  const written = constantsOf(statement);
  const human = constantsOf(gold);
  const humanSet = new Set(human);
  const folded = new Set(human.map((value) => value.toLowerCase()));
  const casts = new Set(
    [...statement.matchAll(/\bCAST\s*\((?:[^()]|\([^()]*\))*,\s*'([^']*)'\s*\)/gi)].map((match) => match[1] as string),
  );
  const extra = written.filter((value) => !casts.has(value) && !humanSet.has(value) && !folded.has(value.toLowerCase()));
  const missing = human.filter((value) => !written.some((own) => own.toLowerCase() === value.toLowerCase()));
  return { extra, missing };
}

export interface YearTrigger {
  readonly prop: string;
  readonly op: string;
  readonly year: string;
}

/** Every comparison of a schema date property against a quoted four-digit year. */
export function yearTriggersOf(statement: string, dateProperties: readonly string[]): readonly YearTrigger[] {
  if (dateProperties.length === 0) return [];
  const names = dateProperties.join('|');
  const pattern = new RegExp(`\\.\\s*\\x60?(${names})\\x60?\\s*(<=|>=|<|>|=)\\s*['"]((?:19|20)\\d{2})['"]`, 'g');
  return [...statement.matchAll(pattern)].map((match) => ({
    prop: match[1] as string,
    op: match[2] as string,
    year: match[3] as string,
  }));
}

/** Whether the human query reads the same date property's year as an integer. */
export function yearMatchesGold(prop: string, year: string, gold: string): boolean {
  const pattern = new RegExp(`\\.\\s*${prop}\\s*\\.\\s*year\\b[^\\n]{0,24}\\b${year}\\b`);
  return pattern.test(gold);
}

export interface ConstantCase {
  readonly graph: string;
  readonly question: string;
  readonly statement: string;
  readonly gold: string;
}

/** Every closed-form literal family that would repair at least one differing literal of a case. */
export function constantFamiliesOfCase(record: ConstantCase, dateProperties: readonly string[]): readonly ConstantFamily[] {
  const found = new Set<ConstantFamily>();
  const { extra, missing } = literalMismatches(record.statement, record.gold);
  for (const left of extra) {
    for (const right of missing) {
      const edit = canonicalLiteralEdit(record.graph, left, record.question);
      if (edit !== undefined && edit.replacement === right) found.add(edit.family);
    }
  }
  for (const trigger of yearTriggersOf(record.statement, dateProperties)) {
    if (yearMatchesGold(trigger.prop, trigger.year, record.gold)) found.add('date-year-extract');
  }
  return CONSTANT_FAMILIES.filter((family) => found.has(family));
}

export interface ConstantFamilyCeiling {
  readonly id: string;
  readonly mechanism: string;
  readonly closedForm: boolean;
  readonly gains: number;
  readonly lossRisk: number;
  readonly netCeiling: number;
  readonly bar: number;
  readonly clearsBar: boolean;
}

export interface ConstantVerdict {
  readonly action: 'preregister' | 'no-preregistration';
  readonly candidate: string | null;
  readonly reason: string;
}

export interface ConstantCaseReading {
  readonly graph: string;
  readonly qid: string;
  readonly type: ConstantType;
  readonly location: ConstantLocation;
  readonly family: ConstantFamilyBucket;
  readonly families: readonly ConstantFamily[];
  readonly evidence: string;
}

export interface ConstantReport {
  readonly parent: string;
  readonly failures: number;
  readonly graphs: Readonly<Record<string, number>>;
  readonly types: Readonly<Record<ConstantType, number>>;
  readonly locations: Readonly<Record<ConstantLocation, number>>;
  readonly families: Readonly<Record<ConstantFamilyBucket, number>>;
  readonly candidates: readonly ConstantFamilyCeiling[];
  readonly verdict: ConstantVerdict;
  readonly cases: readonly ConstantCaseReading[];
}

function zeroOf<T extends string>(keys: readonly T[]): Record<T, number> {
  const out = {} as Record<T, number>;
  for (const key of keys) out[key] = 0;
  return out;
}

/** Decide whether one closed-form family above the bar is the unique candidate. */
export function constantVerdictOf(candidates: readonly ConstantFamilyCeiling[]): ConstantVerdict {
  const eligible = candidates.filter((one) => one.closedForm && one.netCeiling >= BAR_NET_WINS);
  if (eligible.length === 1) {
    const chosen = eligible[0] as ConstantFamilyCeiling;
    return {
      action: 'preregister',
      candidate: chosen.id,
      reason: `Only ${chosen.id} is a closed-form class with a net ceiling of ${String(chosen.netCeiling)} against the ${String(BAR_NET_WINS)}-net-win bar.`,
    };
  }
  if (eligible.length > 1) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `More than one closed-form class clears the bar (${eligible.map((one) => one.id).join(', ')}); the one-candidate rule retires the round.`,
    };
  }
  const nonClosed = candidates.filter((one) => !one.closedForm && one.netCeiling >= BAR_NET_WINS);
  if (nonClosed.length > 0) {
    return {
      action: 'no-preregistration',
      candidate: null,
      reason: `Only non-closed-form classes reach the ${String(BAR_NET_WINS)}-net-win bar (${nonClosed.map((one) => one.id).join(', ')}); no gold-free closed-form candidate is pre-registered.`,
    };
  }
  return {
    action: 'no-preregistration',
    candidate: null,
    reason: `No closed-form class reaches the ${String(BAR_NET_WINS)}-net-win bar on this constant residual; no candidate is pre-registered.`,
  };
}

/** Read the cache and build the constant-residual report across all seven graphs. */
export function analyseConstantHeadroom(cacheDir: string = DEFAULT_CACHE): ConstantReport {
  const corpus = parseCypherBench(readFileSync(join(cacheDir, 'test.json'), 'utf8'));
  const graphs: Record<string, number> = {};
  const types = zeroOf(CONSTANT_TYPES);
  const locations = zeroOf(CONSTANT_LOCATIONS);
  const families = zeroOf(CONSTANT_FAMILY_BUCKETS);
  const gainQids = new Map<ConstantFamily, Set<string>>();
  const lossQids = new Map<ConstantFamily, Set<string>>();
  for (const family of CONSTANT_FAMILIES) {
    gainQids.set(family, new Set<string>());
    lossQids.set(family, new Set<string>());
  }
  const combinedGain = new Set<string>();
  const combinedLoss = new Set<string>();
  const cases: ConstantCaseReading[] = [];
  for (const graph of CONSTANT_GRAPHS) {
    const recorded = recordedDetailsOf(readFileSync(join(cacheDir, `real-${graph}.json`), 'utf8'), `${graph} shard`);
    const schemaText = readFileSync(join(cacheDir, `${graph}_schema.json`), 'utf8');
    const dateProperties = datePropertiesOf(schemaText);
    const vocabulary = vocabularyOf(parseCypherBenchSchema(schemaText));
    const byQid = new Map(corpus.cases.filter((one) => one.graph === graph).map((one) => [one.qid, one]));
    let graphFailures = 0;
    for (const detail of recorded) {
      if (detail.statement === undefined) continue;
      const bench = byQid.get(detail.qid);
      if (bench === undefined) throw new Error(`${graph}: the corpus holds no question ${detail.qid}`);
      const post = applyClauseRewrites(detail.statement, bench.question, vocabulary).query;
      if (detail.outcome === 'passed') {
        const goldConstants = new Set(constantsOf(bench.gold));
        for (const literal of constantsOf(post)) {
          const edit = canonicalLiteralEdit(graph, literal, bench.question);
          if (edit !== undefined && !goldConstants.has(edit.replacement)) {
            lossQids.get(edit.family)?.add(detail.qid);
            combinedLoss.add(detail.qid);
          }
        }
        for (const trigger of yearTriggersOf(post, dateProperties)) {
          if (!yearMatchesGold(trigger.prop, trigger.year, bench.gold)) {
            lossQids.get('date-year-extract')?.add(detail.qid);
            combinedLoss.add(detail.qid);
          }
        }
        continue;
      }
      const classified = residualOf(post, bench.gold);
      if (classified.kind !== 'constant') continue;
      graphFailures += 1;
      const { extra, missing } = literalMismatches(post, bench.gold);
      const literal = (extra[0] ?? missing[0]) as string;
      const type = constantTypeOf(literal);
      const location = constantLocationOf(post, literal);
      const matched = constantFamiliesOfCase(
        { graph, question: bench.question, statement: post, gold: bench.gold },
        dateProperties,
      );
      const family = (matched[0] ?? 'other') as ConstantFamilyBucket;
      types[type] += 1;
      locations[location] += 1;
      families[family] += 1;
      cases.push({
        graph,
        qid: detail.qid,
        type,
        location,
        family,
        families: matched,
        evidence: classified.evidence,
      });
      for (const one of matched) {
        gainQids.get(one)?.add(detail.qid);
        combinedGain.add(detail.qid);
      }
    }
    graphs[graph] = graphFailures;
  }
  const candidateOf = (id: string, mechanism: string, gainSet: Set<string>, lossSet: Set<string>): ConstantFamilyCeiling => {
    const gains = gainSet.size;
    const lossRisk = lossSet.size;
    const netCeiling = gains - lossRisk;
    return {
      id,
      mechanism,
      closedForm: true,
      gains,
      lossRisk,
      netCeiling,
      bar: BAR_NET_WINS,
      clearsBar: netCeiling >= BAR_NET_WINS,
    };
  };
  const candidates: ConstantFamilyCeiling[] = CONSTANT_FAMILIES.map((family) => candidateOf(
    family,
    FAMILY_MECHANISMS[family],
    gainQids.get(family) as Set<string>,
    lossQids.get(family) as Set<string>,
  ));
  candidates.push(candidateOf(
    COMBINED_CANDIDATE,
    'Apply all eight literal families; a loss on any passing question is counted once.',
    combinedGain,
    combinedLoss,
  ));
  return {
    parent: 'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
    failures: cases.length,
    graphs,
    types,
    locations,
    families,
    candidates,
    verdict: constantVerdictOf(candidates),
    cases,
  };
}

/** Parse `--cache <dir> --out <path>`. */
export function parseArgs(argv: readonly string[]): { readonly cacheDir: string; readonly out: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--cache', '--out'].includes(flag)) {
      throw new Error(`constant-headroom: bad argument '${String(flag)}' (usage: --cache <dir> --out <path>)`);
    }
    values.set(flag, value);
  }
  const out = values.get('--out');
  if (out === undefined) throw new Error('constant-headroom: --out <path> is required');
  return { cacheDir: values.get('--cache') ?? DEFAULT_CACHE, out };
}

/** Format one family ceiling as a line a report can quote. */
export function formatCeiling(one: ConstantFamilyCeiling, detail: string): string {
  return `candidate ${one.id}: ${detail} (${one.clearsBar ? 'clears' : 'below bar'}; closed-form=${String(one.closedForm)})`;
}

/** Run the tool and write the JSON report. */
export function main(argv: readonly string[] = process.argv.slice(2), log: (line: string) => void = (line) => { console.log(line); }): number {
  const args = parseArgs(argv);
  const report = analyseConstantHeadroom(args.cacheDir);
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  log(`constant-headroom: ${String(report.failures)} post-normaliser constant failures across ${String(Object.keys(report.graphs).length)} graphs`);
  for (const one of report.candidates) {
    log(formatCeiling(
      one,
      `gains ${String(one.gains)}, lossRisk ${String(one.lossRisk)}, net ${String(one.netCeiling)} / bar ${String(one.bar)}`,
    ));
  }
  log(`verdict: ${report.verdict.action}; candidate ${report.verdict.candidate ?? 'null'}; ${report.verdict.reason}`);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
