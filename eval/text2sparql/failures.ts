/**
 * What the answers that did not answer were, counted by mechanism.
 *
 * ## Why this is a tool and not a paragraph
 *
 * Round 337 ended with two numbers it could not explain: 100 answers the repair loop could not make
 * run, and 254 that ran and returned something else. "492 of 1,034 are wrong" is not a finding —
 * it is a total. A total cannot tell a prompt change from a schema change, and it cannot be ablation:
 * a rule added for one mechanism moves the total by however many questions that mechanism held, which
 * nobody knows until the mechanisms are counted.
 *
 * So this tool replays every answer through the board's own engine and the board's own comparison,
 * and sorts each question into exactly one bucket. The buckets are named after **what would have to
 * change** — a parse rule, a `DISTINCT`, an aggregate, a filter value — rather than after what the
 * answer looks like, because the next round's work is a rule per bucket and a rule per bucket needs
 * the buckets to be disjoint and exhaustive.
 *
 * ## The three decisions in it
 *
 * 1. **The comparison is `diagnose`, not a second opinion.** `sameResult` is now
 *    `diagnose(...).kind === 'equal'`, so the bucket that says `equal` is the count the board counts
 *    as correct. A dissection that re-implemented equality would eventually disagree with the score
 *    it is explaining, and the disagreement would be found by a reader months later.
 * 2. **A question the corpus could not even ask is not an answer's failure.** A gold query that
 *    will not run, or a graph that is not on disk, lands in its own bucket: on this archive 130 pairs
 *    name a predicate their graph does not hold, and folding those into "the model was wrong" is how
 *    a board starts reporting the archive's gaps as the arm's.
 * 3. **An answer that returned nothing is its own bucket.** It is a plan that matched nothing — a
 *    predicate the graph does not hold, a literal spelled differently — and it is repaired by a
 *    different mechanism than a plan that returned the wrong rows. Round 337's repair loop could
 *    only see "did not run"; this bucket is the part of "ran and was wrong" that a retry can reach.
 *
 * ## The cost
 *
 * No model is called. The engine is local, the answers are a file, and a full dissection of 1,034
 * questions runs in the time the scorer takes to replay the gold — which is why it can run inside the
 * dispatch that produced the answers, for the price of the archive it already downloaded.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { diagnose } from './ea.js';
import { aliasesInSelect, roleOfColumn, type ColumnRole } from './projection.js';
import { censusOf as gapCensusOf, describeValues, valueGapOf, type GapCensus, type GapRow } from './values.js';
import { kgFilesIn, openKg } from './kg.js';
import { loadPairs, normaliseGold } from './corpus.js';
import { DEFAULT_CORPUS, runStatement, type Statement } from './run.js';
import { attribute, predictionsOf } from './reference.js';
import type { SparqlPair } from './corpus.js';
import { runIfEntry } from '../graph/entry.js';

/**
 * The buckets, in the order a report prints them.
 *
 * Exported and ordered because a report is read by comparing this dispatch against the last one: a
 * bucket list that reordered itself with the counts would make two runs look different when only
 * their numbers moved.
 */
export const BUCKETS = [
  'equal',
  'answer-would-not-run:bare-hash',
  'answer-would-not-run:other',
  'answer-would-not-run:stopped',
  'answer-returned-nothing',
  'columns-differ',
  /**
   * The answer is the gold's table with one side's columns missing, and the rows agree once the
   * columns are paired by value. Split by which side is wider, because the two need opposite fixes:
   * an answer that projects a count the question never asked for is repaired by dropping it, while a
   * gold that projects its own `ORDER BY` key can only be matched by adding it back — which is
   * serving the annotation rather than the question.
   */
  'columns-projection:model-more',
  'columns-projection:gold-more',
  'columns-reordered',
  'row-count-differs',
  'duplicates-differ',
  'values-differ',
  'no-query',
  'gold-would-not-run',
  'graph-not-on-disk',
  'graph-unreadable',
] as const;

export type Bucket = (typeof BUCKETS)[number];

/**
 * A `#` inside the local part of a prefixed name, which the parser reads as the start of a comment.
 *
 * The rule is `PN_LOCAL_ESC`: `:singer\#name` is a name, `:singer#name` is `:singer` followed by a
 * comment. The check has to strip what a `#` is legitimately inside — an IRI reference and a string
 * literal — and has to keep `\#` out of the finding, or the repair rule it motivates would fire on
 * the answers that are already correct.
 *
 * The prefix is optional in the pattern because the corpus's own vocabulary uses the default one:
 * every gold query writes `:singer\#name`, so the failure that cost 121 answers is `:has_pet#ref-petid`
 * and a pattern that required a name before the colon would miss all of it.
 */
const PREFIXED_NAME = /([A-Za-z_][A-Za-z0-9_]*)?:([^\s{}()"'<>]+)/gu;

export function bareHashInPrefixedName(statement: string): string | undefined {
  // Blanked rather than removed, so an offset in the finding still points at the same place in the
  // statement a reader is looking at.
  const bare = statement
    .replace(/<[^>]*>/gu, (iri) => ' '.repeat(iri.length))
    .replace(/"(?:[^"\\]|\\.)*"/gu, (literal) => ' '.repeat(literal.length))
    .replace(/'(?:[^'\\]|\\.)*'/gu, (literal) => ' '.repeat(literal.length));
  for (const match of bare.matchAll(PREFIXED_NAME)) {
    // The local part is at least one character: `ont:` with nothing after it is a namespace, not a
    // name, and it cannot hold a `#` that the parser would read as a comment.
    const local = match[2] as string;
    if (/(^|[^\\])#/u.test(local)) return `${match[1] ?? ''}:${local}`;
  }
  return undefined;
}

/**
 * What a refused load says, as one line.
 *
 * A function rather than an inline ternary so both arms are reachable from a test: the engine throws
 * `Error`, so the `String(error)` arm can only be entered by a caller that is not the engine, and a
 * branch that no test can enter is a branch the coverage gate will report as untested code.
 */
export function reasonFor(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The identity of an answer file, so a table can name the bytes it was read from.
 *
 * A committed table names an answer file by path, and the path is a name that the next dispatch
 * overwrites — `eval/out/sparql4-arm.json` has held a 46.23% arm and a 60.93% arm within a day. A
 * replay against the wrong one produces a different table with no error, which is how a bucket table
 * stops being evidence. The digest is the file's identity and the run id is where to fetch it.
 */
export function digestOf(bytes: Buffer | string): AnswersDigest {
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { algorithm: 'sha256', hex: hash, bytes: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length };
}

export interface AnswersDigest {
  readonly algorithm: 'sha256';
  readonly hex: string;
  readonly bytes: number;
}

/** The evidence a bucket keeps: enough to look at one question, not enough to bloat a dispatch. */
export interface FailureExample {
  readonly index: number;
  readonly kg: string;
  readonly question: string;
  /** The answer's own first 240 characters — a whole query would be a second copy of the artifact. */
  readonly statement: string;
  readonly why?: string;
}

export interface BucketTally {
  readonly bucket: Bucket;
  readonly count: number;
  readonly examples: readonly FailureExample[];
}

export interface FailureReport {
  readonly corpus: string;
  readonly answers: string;
  /**
   * The bytes the table was read from. A replay against a file with the same name and different
   * bytes is a different measurement, and this is what lets a reader say so without re-deriving it.
   */
  readonly answersDigest: AnswersDigest;
  readonly asked: number;
  /** Pairs that had an answer to replay. The rest are `no-query` or `graph-not-on-disk`. */
  readonly scored: number;
  readonly blankGolds: number;
  /**
   * How many of those blank-gold questions were scored correct.
   *
   * A blank gold says the human query returned nothing on the graph as materialised, and the board's
   * rule then scores an answer correct when it also returns nothing. That is the right rule — the two
   * results are equal — but it is not a measurement of the model, and a total that folded it in would
   * read as one. The count is beside `blankGolds` so a reader can subtract: this round's archive has
   * one graph whose materialisation holds no `rdf:type` triple at all, so every class-scoped question
   * on it can only be answered with nothing, and 32 of its questions scored correct on exactly that.
   */
  readonly blankGoldCorrect: number;
  readonly buckets: readonly BucketTally[];
  /**
   * Which bucket each question landed in, `[index, bucket]`, ordered by index.
   *
   * The tallies alone answer "how many" and not "which ones", and the next round needs "which ones":
   * a rule is judged by the questions it moved, and a delta can only be attributed to a mechanism if
   * the bucket a question was in *before* the rule is on the same row as the verdict it has *after*.
   * Round 338 could pair two dispatches and could not attribute the difference; this field is what
   * makes the next pairing an ablation instead of a comparison.
   *
   * It costs no model time — it is a by-product of the replay that already ran — and it is ordered so
   * two dispatches can be joined without loading either one's answers.
   */
  readonly assignments: readonly (readonly [number, Bucket])[];
  /**
   * What the 41 projection answers are made of, by the role the extra column plays in the query that
   * showed it.
   *
   * The bucket says the answer is the gold's table with a column on one side. This says which side
   * and what for, because the three roles have different fixes — and, as it turned out, wildly
   * different populations: the habit behind a `derived` column is behind 271 of the 630 answers the
   * board counts *correct*, which is why `equalCarryingAlias` sits beside the tallies rather than in
   * a document. A round that priced the 29 as free would have been pricing a 90%-correct habit.
   */
  readonly projection: ProjectionReading;
  /**
   * What the `values-differ` answers did to the gold's predicate set, and how often the same
   * behaviour produced a correct answer.
   *
   * The bucket name says values and the cause is usually a property: round 344 measured that 58 of
   * the 64 traverse a different predicate set, and split them into "dropped a constraint" and
   * "chose a different property" — the two halves a rule can and cannot reach. `correct.subset` is
   * the half of that table a document cannot supply: how many of the board's *right* answers also
   * dropped a predicate, which is the base rate that decides whether the drop is a defect.
   */
  readonly values: GapCensus;
}

/** How many answers of one direction are wider, and what each extra column is for. */
export interface ProjectionCensus {
  /** Answers with a column the other side does not have. */
  readonly answers: number;
  /** Columns those answers carry between them: one answer can be wide by eleven. */
  readonly extraColumns: number;
  /** The extra column is a computed expression in the wider query. */
  readonly derived: number;
  /** The extra column is a variable the wider query orders or groups by. */
  readonly key: number;
  /** The extra column appears in the projection and nowhere else. */
  readonly bare: number;
}

/** The projection census, both directions, plus the base rate the decision needs. */
export interface ProjectionReading {
  readonly modelMore: ProjectionCensus;
  readonly goldMore: ProjectionCensus;
  /** Of the answers scored `equal`, how many project a column they computed: 271 of 630. */
  readonly equalCarryingAlias: number;
}

/**
 * Which bucket one question lands in.
 *
 * A function rather than a branch inside the loop so the ordering of the rules is a thing a test can
 * pin: "the answer did not run" has to win over "the answer returned the wrong rows", because an
 * answer that did not run has no rows to compare and a bucket that compared them anyway would report
 * an arity difference for a syntax error.
 */
export function bucketOf(one: {
  readonly statement: string;
  readonly gold: Statement;
  readonly answer?: Statement;
}): Bucket {
  if (one.statement.trim() === '') return 'no-query';
  if (!one.gold.ok) return 'gold-would-not-run';
  const answer = one.answer;
  if (answer === undefined) return 'answer-would-not-run:other';
  if (!answer.ok) {
    if (answer.stopped === true) return 'answer-would-not-run:stopped';
    if (bareHashInPrefixedName(one.statement) !== undefined) return 'answer-would-not-run:bare-hash';
    return 'answer-would-not-run:other';
  }
  const diagnosis = diagnose(one.gold, answer);
  if (diagnosis.kind === 'equal') return 'equal';
  if (answer.rows.length === 0 && one.gold.rows.length > 0) return 'answer-returned-nothing';
  switch (diagnosis.kind) {
    case 'arity':
      return 'columns-differ';
    case 'projection':
      return diagnosis.right > diagnosis.left ? 'columns-projection:model-more' : 'columns-projection:gold-more';
    case 'reordered':
      return 'columns-reordered';
    case 'row-count':
      return 'row-count-differs';
    case 'duplicates':
      return 'duplicates-differ';
    case 'values':
      return 'values-differ';
  }
}

export interface DissectionSettings {
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly statementMs?: number;
  /** How many example questions a bucket keeps. Three is enough to see a pattern, small enough to read. */
  readonly samples: number;
  readonly limit?: number;
  readonly log?: (line: string) => void;
  /**
   * The digest the caller believes this answer file has.
   *
   * Supplied, a mismatch is a refusal rather than a warning: the cost of replaying the wrong file is
   * a full bucket table that looks plausible and explains a different measurement, and no reader can
   * see that from the table alone.
   */
  readonly expectDigest?: string;
}

/**
 * Replay every answer and count the mechanisms.
 *
 * Grouped by graph, one engine open per graph, because the archive is parsed per file: opening an
 * engine per question would re-read `world_1`'s 2.2 MB sixty times and turn a five-minute dissection
 * into an hour.
 */
export async function diagnoseAnswers(settings: DissectionSettings): Promise<FailureReport> {
  const log = settings.log ?? ((line: string) => { console.log(line); });
  const all = loadPairs(settings.corpus);
  const pairs = settings.limit === undefined ? all : all.slice(0, settings.limit);
  const bytes = readFileSync(settings.answers);
  const answersDigest = digestOf(bytes);
  if (settings.expectDigest !== undefined && settings.expectDigest !== answersDigest.hex) {
    throw new Error(
      `${settings.answers} is not the answer file this table was made from: `
      + `expected sha256 ${settings.expectDigest}, read ${answersDigest.hex} (${String(answersDigest.bytes)} bytes) — `
      + 'fetch the artifact the table names rather than replaying a file that happens to share its name',
    );
  }
  const matched = attribute(pairs, predictionsOf(JSON.parse(bytes.toString('utf8')) as unknown));
  if (matched.pairsWithoutPrediction > 0 || matched.predictionsWithoutPair > 0) {
    log(
      `attribution: ${String(matched.pairsWithoutPrediction)} pairs have no answer, `
      + `${String(matched.predictionsWithoutPair)} answers have no pair`,
    );
  }
  const answerByIndex = new Map<number, string>();
  for (const item of matched.matched) answerByIndex.set(item.pair.index, item.prediction.query);

  const byGraph = new Map<string, SparqlPair[]>();
  for (const pair of pairs) {
    const key = pair.kg.toLowerCase();
    const group = byGraph.get(key);
    if (group === undefined) byGraph.set(key, [pair]);
    else group.push(pair);
  }

  const counts = new Map<Bucket, number>();
  const examples = new Map<Bucket, FailureExample[]>();
  const assignments: (readonly [number, Bucket])[] = [];
  const censusOf = (): { answers: number; extraColumns: number; derived: number; key: number; bare: number } =>
    ({ answers: 0, extraColumns: 0, derived: 0, key: 0, bare: 0 });
  const modelMore = censusOf();
  const goldMore = censusOf();
  const bump = (
    census: { answers: number; extraColumns: number; derived: number; key: number; bare: number },
    roles: readonly ColumnRole[],
  ): void => {
    census.answers += 1;
    for (const role of roles) {
      census.extraColumns += 1;
      census[role] += 1;
    }
  };
  let equalCarryingAlias = 0;
  const gapRows: GapRow[] = [];
  const files = kgFilesIn(settings.kgDir);
  let scored = 0;
  let blankGolds = 0;
  let blankGoldCorrect = 0;

  const record = (bucket: Bucket, example: FailureExample): void => {
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    assignments.push([example.index, bucket]);
    if (settings.samples === 0) return;
    const kept = examples.get(bucket);
    if (kept === undefined) examples.set(bucket, [example]);
    else if (kept.length < settings.samples) kept.push(example);
  };

  for (const [key, group] of byGraph) {
    const file = files.get(key);
    if (file === undefined) {
      // Not an answer's failure: a question over a graph the archive does not hold was never asked.
      for (const pair of group) {
        record('graph-not-on-disk', { index: pair.index, kg: pair.kg, question: pair.question, statement: '' });
      }
      continue;
    }
    // A graph that will not load is the archive's defect, not the arm's, and it must not take the
    // other nine buckets with it: one truncated file in this archive holds 62 questions, and a tool
    // that threw on it would produce no table at all rather than a table with a row for the file.
    let engine;
    try {
      engine = await openKg(file, settings.statementMs === undefined ? {} : { statementMs: settings.statementMs });
    } catch (error) {
      log(`unreadable: ${key} — ${reasonFor(error)}`);
      for (const pair of group) {
        record('graph-unreadable', { index: pair.index, kg: pair.kg, question: pair.question, statement: '' });
      }
      continue;
    }
    try {
      for (const pair of group) {
        const gold = await runStatement(engine, pair.gold);
        const statement = answerByIndex.get(pair.index) ?? '';
        if (gold.ok && gold.rows.length === 0) blankGolds += 1;
        const answer = statement.trim() === '' ? undefined : await runStatement(engine, normaliseGold(statement));
        if (answer !== undefined) scored += 1;
        const bucket = bucketOf({ statement, gold, ...(answer === undefined ? {} : { answer }) });
        const why = answer !== undefined && !answer.ok ? answer.why : undefined;
        if (bucket === 'equal' && aliasesInSelect(statement).size > 0) equalCarryingAlias += 1;
        if (bucket === 'equal' && gold.ok && gold.rows.length === 0) blankGoldCorrect += 1;
        // Only the two populations the census is about. Both are text facts about a statement that
        // was written, so neither needs the engine — but a row for a bucket the census ignores would
        // be a row nobody reads, and one comparison per question is cheap only while it is honest
        // about being skipped.
        if (bucket === 'equal' || bucket === 'values-differ') {
          gapRows.push({ bucket, gap: valueGapOf(statement, pair.gold, pair.question) });
        }
        if (answer !== undefined && answer.ok && gold.ok
          && (bucket === 'columns-projection:model-more' || bucket === 'columns-projection:gold-more')) {
          // The same diagnosis `bucketOf` just made, read for the wider side's column names instead
          // of for the bucket: a bucket is a count and a name is what a rule has to be written for.
          const verdict = diagnose(gold, answer);
          if (verdict.kind === 'projection') {
            const widerQuery = verdict.wider === 'right' ? statement : pair.gold;
            const census = bucket === 'columns-projection:model-more' ? modelMore : goldMore;
            bump(census, verdict.columns.map((column) => roleOfColumn(column, widerQuery)));
          }
        }
        record(bucket, {
          index: pair.index,
          kg: pair.kg,
          question: pair.question,
          statement: statement.length <= 240 ? statement : `${statement.slice(0, 240)}…`,
          ...(why === undefined ? {} : { why }),
        });
      }
    } finally {
      await engine.close();
    }
  }

  const buckets: BucketTally[] = BUCKETS
    .map((bucket) => ({
      bucket,
      count: counts.get(bucket) ?? 0,
      examples: examples.get(bucket) ?? [],
    }))
    .filter((tally) => tally.count > 0);
  const report: FailureReport = {
    corpus: settings.corpus,
    answers: settings.answers,
    answersDigest,
    asked: pairs.length,
    scored,
    blankGolds,
    blankGoldCorrect,
    buckets,
    // Ordered by index because a join across two dispatches must not depend on the order the archive
    // happened to group its graphs in: `wta_1` sorts differently from `world_1`, and a report whose
    // rows move when a file is added is a report nobody can diff.
    assignments: assignments.sort((left, right) => left[0] - right[0]),
    projection: { modelMore, goldMore, equalCarryingAlias },
    values: gapCensusOf(gapRows),
  };
  for (const line of describeDissection(report)) log(line);
  return report;
}

/** The lines a dissection prints: the total, then one line per bucket. */
export function describeDissection(report: FailureReport): readonly string[] {
  const lines: string[] = [];
  lines.push(
    `dissection: ${String(report.asked)} asked, ${String(report.scored)} replayed, `
    + `${String(report.blankGolds)} with a blank gold (${String(report.blankGoldCorrect)} of them scored correct)`,
  );
  for (const tally of report.buckets) {
    const first = tally.examples[0];
    const where = first === undefined ? '' : `  e.g. ${String(first.index)} (${first.kg})`;
    lines.push(`  ${tally.bucket.padEnd(32)} ${String(tally.count).padStart(5)}${where}`);
  }
  // The projection rows are the two that a count cannot explain on its own: what the extra column is
  // for decides which side's fix it is, and `equalCarryingAlias` is the base rate the decision needs.
  const { modelMore, goldMore, equalCarryingAlias } = report.projection;
  const shape = (census: typeof modelMore): string =>
    `${String(census.derived)} computed, ${String(census.key)} sorted-by, ${String(census.bare)} plain`;
  lines.push(
    `  projection: ${String(modelMore.answers)} answers wider by ${String(modelMore.extraColumns)} `
    + `columns (${shape(modelMore)}); ${String(goldMore.answers)} wider on the gold's side by `
    + `${String(goldMore.extraColumns)} (${shape(goldMore)})`,
  );
  lines.push(
    `  base rate: ${String(equalCarryingAlias)} answers scored correct also project a computed column, `
    + `so the habit behind them is right ${String(equalCarryingAlias)} times and wrong `
    + `${String(modelMore.answers)}`,
  );
  for (const line of describeValues(report.values)) lines.push(line);
  return lines;
}

export interface DissectionArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly out?: string;
  readonly samples: number;
  readonly statementMs?: number;
  readonly limit?: number;
  /** The digest of the answer file this table is expected to be made from, when the caller knows it. */
  readonly expectDigest?: string;
}

/** Everything this tool reads. A flag that is not here is a typo, and a typo is a paid-for wrong number. */
const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  'kg-dir', 'corpus', 'answers', 'out', 'samples', 'statement-budget', 'limit', 'expect-digest',
]);

export function parseDissectionArgs(argv: readonly string[]): DissectionArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) throw new Error('--kg-dir is required: the answers are only readable against a graph');
  const answers = values.get('answers');
  if (answers === undefined) throw new Error('--answers is required: this tool dissects an answer file');
  const samples = Number(values.get('samples') ?? 3);
  if (!Number.isInteger(samples) || samples < 0) throw new Error('--samples must be a non-negative integer');
  const limit = values.get('limit');
  if (limit !== undefined && (!Number.isInteger(Number(limit)) || Number(limit) <= 0)) {
    throw new Error(`--limit must be a positive integer, not ${limit}`);
  }
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (!Number.isFinite(seconds) || (seconds as number) < 0)) {
    throw new Error(`--statement-budget must be a number of seconds, not ${budget}`);
  }
  const out = values.get('out');
  const expectDigest = values.get('expect-digest');
  if (expectDigest !== undefined && !/^[0-9a-f]{64}$/u.test(expectDigest)) {
    throw new Error(`--expect-digest must be a sha256 in lower-case hex, not ${expectDigest}`);
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    answers,
    ...(out === undefined ? {} : { out }),
    samples,
    ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
    ...(expectDigest === undefined ? {} : { expectDigest }),
  };
}

export interface DissectionDeps {
  readonly log?: (line: string) => void;
}

/** The tool. Returns zero on success, because the guard turns the return value into an exit code. */
export async function main(argv: readonly string[], deps: DissectionDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => { console.log(line); });
  const args = parseDissectionArgs(argv);
  const report = await diagnoseAnswers({
    kgDir: args.kgDir,
    corpus: args.corpus,
    answers: args.answers,
    samples: args.samples,
    ...(args.statementMs === undefined ? {} : { statementMs: args.statementMs }),
    ...(args.limit === undefined ? {} : { limit: args.limit }),
    ...(args.expectDigest === undefined ? {} : { expectDigest: args.expectDigest }),
    log,
  });
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
    log(`wrote ${args.out} (${String(report.buckets.length)} buckets)`);
  }
  return 0;
}

/** One line, and a non-zero exit: the only line a failed dispatch prints. */
export function onFailure(error: unknown): number {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)).catch(onFailure));
