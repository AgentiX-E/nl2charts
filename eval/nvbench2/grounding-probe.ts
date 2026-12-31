/**
 * Zero-call feasibility probe for the GVS design.
 *
 * Before any paid arm is dispatched, this tool answers one question from the corpus and the question
 * text alone: is lexical intent grounding strong enough to rank the columns the golds actually use?
 * It reads every dev/test question, its schema and its golds and reports:
 *
 * - how often a field a gold names is mentioned by the question (exact/value, token-or-better, any);
 * - where the gold's own field ranks in its channel's grounded column order (top-1, top-3);
 * - how often columns no gold uses are nevertheless mentioned (false-positive pressure);
 * - how often the gold's type assignment and aggregate/mark/bin/group/filter cues agree with the
 *   question's wording.
 *
 * No model is called and no network is touched: the number is reproducible from the cached corpus.
 * A gold is read here only to *measure* the grounding — the core under `core/` never sees one.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runIfEntry } from '../entry.js';
import { cacheDir, parseSplit, resolveTypes, type SplitRow } from './check.js';
import { compatible, groundingOf, rankedFields } from './core/intent.js';
import { aggregateOfSpec, encodingOf, fieldOfSpec, isRecordLike } from './core/signature.js';
import { CHANNELS, type Channel, type FieldType, type GroundingMap, type SchemaView } from './core/types.js';
import type { FieldTypes } from './judge.js';

/** A matched/total pair with its share, clamped to four decimals. */
export interface ProbeCount {
  readonly total: number;
  readonly matched: number;
  readonly rate: number;
}

function countOf(total: number, matched: number): ProbeCount {
  return { total, matched, rate: total === 0 ? 0 : Math.round((matched / total) * 10_000) / 10_000 };
}

/** One split's grounding statistics. */
export interface ProbeReport {
  readonly split: string;
  readonly questions: number;
  readonly golds: number;
  readonly goldFieldEncodings: number;
  /** Unique (question, field) pairs the golds use, and how many the question mentions at all. */
  readonly goldFields: ProbeCount;
  /** Gold field encodings by the strength of their best mention. */
  readonly mention: {
    readonly exactOrValue: ProbeCount;
    readonly tokenOrBetter: ProbeCount;
    readonly any: ProbeCount;
  };
  /** Where a gold's own field ranks in the channel's grounded order. */
  readonly channelRank: { readonly top1: ProbeCount; readonly top3: ProbeCount };
  /** Gold field encodings whose channel accepts the field's type. */
  readonly typeCompat: ProbeCount;
  /** Schema columns no gold of the question uses, and how many of them are mentioned anyway. */
  readonly unusedColumns: ProbeCount;
  readonly cues: {
    readonly aggregate: { readonly total: number; readonly matched: number; readonly cueAbsent: number; readonly mismatched: number };
    readonly mark: { readonly total: number; readonly matched: number; readonly cueAbsent: number; readonly mismatched: number };
    readonly bin: { readonly goldBinned: number; readonly cueBin: number; readonly matched: number };
    readonly groupBy: { readonly cueGroupBy: number; readonly goldUsesTwoFields: number };
    readonly filter: { readonly cueFilter: number; readonly goldFiltered: number };
  };
  /** Questions whose schema names no columns. */
  readonly emptySchema: number;
}

/** Whether a gold chart carries at least one filter transform. */
function goldHasFilter(chart: Record<string, unknown>): boolean {
  const transform = chart['transform'];
  if (!Array.isArray(transform)) return false;
  return transform.some((entry) => isRecordLike(entry) && isRecordLike(entry['filter']));
}

/** Measure grounding against the golds of one split. */
export function probeOf(split: string, rows: readonly SplitRow[], types: Readonly<Record<string, FieldTypes>>): ProbeReport {
  let golds = 0;
  let fieldEncodings = 0;
  let mentionedExact = 0;
  let mentionedToken = 0;
  let mentionedAny = 0;
  let uniqueGoldFields = 0;
  let uniqueGoldMentioned = 0;
  let rankTotal = 0;
  let rankTop1 = 0;
  let rankTop3 = 0;
  let compatTotal = 0;
  let compatOk = 0;
  let unusedTotal = 0;
  let unusedMentioned = 0;
  let emptySchema = 0;
  const aggregate = { total: 0, matched: 0, cueAbsent: 0, mismatched: 0 };
  const mark = { total: 0, matched: 0, cueAbsent: 0, mismatched: 0 };
  const bin = { goldBinned: 0, cueBin: 0, matched: 0 };
  const groupBy = { cueGroupBy: 0, goldUsesTwoFields: 0 };
  const filter = { cueFilter: 0, goldFiltered: 0 };

  for (const row of rows) {
    if (row.columns.length === 0) emptySchema += 1;
    const rowTypes = types[row.csv] ?? {};
    const schema: SchemaView = {
      columns: row.columns,
      types: rowTypes as Readonly<Record<string, FieldType>>,
      examples: row.examples,
      counts: row.counts,
    };
    const grounding: GroundingMap = groundingOf(row.question, schema);
    const rankedByChannel = new Map<Channel, string[]>();
    const rankedFor = (channel: Channel): string[] => {
      const cached = rankedByChannel.get(channel);
      if (cached !== undefined) return cached;
      const ranked = rankedFields(schema, grounding, channel);
      rankedByChannel.set(channel, ranked);
      return ranked;
    };
    const usedFields = new Set<string>();
    let binSeen = false;
    let twoFieldsSeen = false;
    let filterSeen = false;
    for (const gold of row.golds) {
      if (!isRecordLike(gold)) continue;
      golds += 1;
      const encoding = encodingOf(gold) ?? {};
      const chartFields = new Set<string>();
      for (const channel of CHANNELS) {
        const spec = encoding[channel];
        if (spec === undefined) continue;
        if (channel === 'x' && isRecordLike(spec) && spec['bin'] !== undefined) binSeen = true;
        const field = fieldOfSpec(spec);
        const agg = aggregateOfSpec(spec);
        if (agg !== undefined) {
          aggregate.total += 1;
          if (grounding.cues.aggregates.length === 0) aggregate.cueAbsent += 1;
          else if ((grounding.cues.aggregates as readonly string[]).includes(agg)) aggregate.matched += 1;
          else aggregate.mismatched += 1;
        }
        if (field === undefined) continue;
        chartFields.add(field);
        usedFields.add(field);
        fieldEncodings += 1;
        const best = grounding.byField.get(field)?.[0]?.score ?? 0;
        if (best >= 0.9) mentionedExact += 1;
        if (best >= 0.8) mentionedToken += 1;
        if (best > 0) mentionedAny += 1;
        compatTotal += 1;
        if (compatible(channel, schema.types[field])) compatOk += 1;
        rankTotal += 1;
        const index = rankedFor(channel).indexOf(field);
        if (index === 0) rankTop1 += 1;
        if (index >= 0 && index < 3) rankTop3 += 1;
      }
      mark.total += 1;
      if (grounding.cues.marks.length === 0) mark.cueAbsent += 1;
      else if (typeof gold['mark'] === 'string' && (grounding.cues.marks as readonly string[]).includes(gold['mark'])) mark.matched += 1;
      else mark.mismatched += 1;
      if (chartFields.size >= 2) twoFieldsSeen = true;
      if (goldHasFilter(gold)) filterSeen = true;
    }
    for (const field of usedFields) {
      uniqueGoldFields += 1;
      if (grounding.byField.has(field)) uniqueGoldMentioned += 1;
    }
    for (const column of row.columns) {
      if (usedFields.has(column)) continue;
      unusedTotal += 1;
      if (grounding.byField.has(column)) unusedMentioned += 1;
    }
    if (grounding.cues.bin) bin.cueBin += 1;
    if (binSeen) bin.goldBinned += 1;
    if (grounding.cues.bin && binSeen) bin.matched += 1;
    if (grounding.cues.groupBy) {
      groupBy.cueGroupBy += 1;
      if (twoFieldsSeen) groupBy.goldUsesTwoFields += 1;
    }
    if (grounding.cues.filters.length > 0) {
      filter.cueFilter += 1;
      if (filterSeen) filter.goldFiltered += 1;
    }
  }

  return {
    split,
    questions: rows.length,
    golds,
    goldFieldEncodings: fieldEncodings,
    goldFields: countOf(uniqueGoldFields, uniqueGoldMentioned),
    mention: {
      exactOrValue: countOf(fieldEncodings, mentionedExact),
      tokenOrBetter: countOf(fieldEncodings, mentionedToken),
      any: countOf(fieldEncodings, mentionedAny),
    },
    channelRank: { top1: countOf(rankTotal, rankTop1), top3: countOf(rankTotal, rankTop3) },
    typeCompat: countOf(compatTotal, compatOk),
    unusedColumns: countOf(unusedTotal, unusedMentioned),
    cues: { aggregate, mark, bin, groupBy, filter },
    emptySchema,
  };
}

/** Arguments of the probe CLI. */
export interface ProbeArgs {
  readonly split: 'dev' | 'test' | 'both';
  readonly cache?: string;
  readonly out?: string;
}

/** Parse `--split`, `--cache` and `--out`, refusing anything else. */
export function parseArgs(argv: readonly string[]): ProbeArgs {
  let split: ProbeArgs['split'] = 'both';
  let cache: string | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !['--split', '--cache', '--out'].includes(flag)) {
      throw new Error(`nvbench2-grounding-probe: bad argument '${String(flag)}' (usage: --split dev|test|both --cache <dir> --out <path>)`);
    }
    if (flag === '--split') {
      if (value !== 'dev' && value !== 'test' && value !== 'both') {
        throw new Error(`nvbench2-grounding-probe: split must be dev, test or both, got '${value}'`);
      }
      split = value;
    } else if (flag === '--cache') {
      cache = value;
    } else {
      out = value;
    }
  }
  return { split, ...(cache === undefined ? {} : { cache }), ...(out === undefined ? {} : { out }) };
}

/** The message of a thrown value, whether it is an Error or something else. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The one-line summary printed for each split. */
export function summaryLine(report: ProbeReport): string {
  const pct = (count: ProbeCount): string => `${(count.rate * 100).toFixed(2)}%`;
  return `nvbench2 grounding probe [${report.split}]: questions ${String(report.questions)} golds ${String(report.golds)} `
    + `goldFields mentioned ${String(report.goldFields.matched)}/${String(report.goldFields.total)} (${pct(report.goldFields)}) `
    + `exact ${pct(report.mention.exactOrValue)} token+ ${pct(report.mention.tokenOrBetter)} any ${pct(report.mention.any)} `
    + `rank top1 ${pct(report.channelRank.top1)} top3 ${pct(report.channelRank.top3)} `
    + `unused mentioned ${pct(report.unusedColumns)} typeCompat ${pct(report.typeCompat)}`;
}

/**
 * Run the probe over one or both splits in the cache.
 *
 * Exit codes: 0 measured, 2 unreadable cache or bad arguments.
 */
export function main(argv: readonly string[] = process.argv.slice(2), log: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): number {
  try {
    const args = parseArgs(argv);
    const cache = cacheDir(args.cache);
    const typesPath = join(cache, 'metadata.json');
    if (!existsSync(typesPath)) {
      throw new Error(`metadata is cold: ${typesPath} — run fetch and metadata.py first`);
    }
    const types = resolveTypes(JSON.parse(readFileSync(typesPath, 'utf8')));
    const splits: Array<'dev' | 'test'> = args.split === 'both' ? ['dev', 'test'] : [args.split];
    const reports: Record<string, ProbeReport> = {};
    for (const split of splits) {
      const path = join(cache, `${split}.json`);
      if (!existsSync(path)) throw new Error(`split is cold: ${path} — run \`node eval/nvbench2/fetch.mjs\``);
      const report = probeOf(split, parseSplit(readFileSync(path, 'utf8')), types);
      reports[split] = report;
      log(summaryLine(report));
    }
    if (args.out !== undefined) writeFileSync(args.out, `${JSON.stringify({ cache, splits: reports }, null, 2)}\n`);
    return 0;
  } catch (error) {
    log(`nvbench2 grounding probe: ${errorMessage(error)}`);
    return 2;
  }
}

runIfEntry(process.argv[1], import.meta.url, () => main());
