/**
 * What the answers that returned nothing are actually saying.
 *
 * Round 347 cut the empty bucket from 63 to 49 by rewriting names the graph does not hold. That
 * leaves a population whose composition is unknown, and the plan for this round (Z.171) refuses to
 * buy the empty-result turn again until it is known: if the 49 are mostly golds that are themselves
 * blank, the turn takes points away; if they are mostly filters written against a value the graph
 * stores differently, it is the right purchase. The base rate decides, and the base rate is free.
 *
 * ## The four classes, and why these four
 *
 * Every row is judged in this order, because each test is stronger than the one after it:
 *
 * 1. `blankGold` — the gold returns no rows on this graph, so an empty answer is what the board
 *    scores correct. Not a failure: a question whose archive holds no answer. Counted first because
 *    it changes what the denominator means, and because a paid turn spends calls here and loses.
 * 2. `nameAbsent` — the answer still writes a name under the archive's namespace that the schema
 *    does not hold. The vocabulary repair is a lookup; if a name is still absent after it, either
 *    the rule had two candidates or the name is spelled in a way none of the three rules covers.
 *    That is a defect in the repair, and it is addressable for free.
 * 3. `literalAbsent` — every name resolves, but a literal the answer wrote does not occur in the
 *    graph. This is the class a paid turn can plausibly fix: the model's structure is right and only
 *    the value's form is wrong. `world_1` stores `"Anguilla"` padded into a CHAR column, so
 *    `FILTER(?name = 'Anguilla')` matches nothing; the answer is not confused about the question.
 * 4. `structure` — names and literals both resolve and the statement still returns nothing. The
 *    join, the path or the class is wrong. A turn that is told only "that returned nothing" is
 *    being asked to guess which.
 *
 * `wouldNotRun` is carried as its own class rather than folded into `structure`: a statement the
 * engine rejects is a different repair, and this population is defined as answers that ran.
 *
 * ## What this census cannot see, stated rather than hidden
 *
 * A filter written with a bare number (`FILTER(?year = 2014)`) is not a quoted literal, so it is
 * invisible to class 3: those answers fall through to `structure`. The count of answers with no
 * quoted literal in the `structure` class is printed as its own row, so the blind spot has a size
 * rather than a silence. Parsing bare numerals out of the masked text was considered and rejected:
 * after masking, `?p` and `2014` are indistinguishable from the aggregate and the LIMIT, and a
 * census that guessed would be counting its own guess.
 *
 * A literal test runs `ASK { ?s ?p "value" }` against the same store, so "the graph does not hold
 * this literal" is a fact about the archive rather than about the three sampled values the schema
 * carried into the prompt.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { prefixesOf, prologueEnd, termsOf, vocabularyOfSchema } from '@agentix-e/nl2charts-ai/graph';
import type { OntologySchema } from '@agentix-e/nl2charts-spec';
import { runIfEntry } from '../graph/entry.js';
import { graphsOf, openerOf, type ArmPrediction } from './arm.js';
import { loadPairs } from './corpus.js';
import { kgFilesIn } from './kg.js';
import { attribute, predictionsOf } from './reference.js';
import type { GraphRunner } from './repair.js';
import { DEFAULT_CORPUS } from './run.js';
import { valueGapOf, type GapKind, type MissingShape } from './values.js';

/** The namespace the published archive materialises into. A name outside it is not ours to check. */
const ARCHIVE_HOST = 'http://valuenet';

export type EmptyVerdict =
  | 'blankGold'
  | 'goldWouldNotRun'
  | 'nameAbsent'
  | 'literalAbsent'
  | 'structure'
  | 'wouldNotRun';

export const EMPTY_VERDICTS: readonly EmptyVerdict[] = [
  'blankGold', 'goldWouldNotRun', 'nameAbsent', 'literalAbsent', 'structure', 'wouldNotRun',
];

export interface EmptyRow {
  readonly index: number;
  readonly kg: string;
  readonly question: string;
  /** The answer as it stands after every free correction, which is what the board scores. */
  readonly query: string;
  readonly gold: string;
}

export interface EmptyReading {
  readonly index: number;
  readonly kg: string;
  readonly verdict: EmptyVerdict;
  /**
   * The statement that returned nothing.
   *
   * Carried on the reading rather than looked up again, because the paid pass needs the exact text
   * and a second lookup would be a place for the census and the plan to disagree about which
   * statement was classified.
   */
  readonly query: string;
  /**
   * What each predicate only the gold used was doing there.
   *
   * A count of these is what separates "the answer dropped a filter" from "the answer dropped a hop":
   * both are a missing predicate, and only the gold's own triple says which. Empty when the answer
   * uses every predicate the gold does, which is the class no prompt rule can reach by adding text.
   */
  readonly shapes: readonly MissingShape[];
  /** Names the answer wrote under the archive's namespace that the schema does not declare. */
  readonly absentNames: readonly string[];
  /** Quoted literals the answer wrote that the graph holds nowhere. */
  readonly absentLiterals: readonly string[];
  /** How the answer's predicate set relates to the gold's: the difference between 3 and 4. */
  readonly relation: GapKind;
}

/** What a unique-candidate rewrite bought, over the rows that carried an absent name. */
export interface NameProbe {
  readonly rewrites: number;
  readonly rows: number;
  readonly returnedRows: number;
  /** The rows that returned rows after the rewrite, so the claim points at questions. */
  readonly returned: readonly number[];
}

export interface EmptyCensus {
  readonly rows: readonly EmptyReading[];
  readonly counts: Readonly<Record<EmptyVerdict, number>>;
  /** Verdict by relation, so "the structure was right" is a number per class rather than a claim. */
  readonly relations: Readonly<Record<EmptyVerdict, Readonly<Record<GapKind, number>>>>;
  /** Every predicate only the gold used, by what it was for. The missing-hop population, counted. */
  readonly shapes: Readonly<Record<MissingShape, number>>;
  /** The absent names, most written first: the repair's remaining work, if any. */
  readonly absentNames: readonly { readonly name: string; readonly times: number }[];
  readonly absentLiterals: readonly string[];
  /** Answers in `structure` that wrote no quoted literal, so class 3 could not have seen them. */
  readonly noQuotedLiteral: number;
  /** Present only when the pass was asked for it: the upper bound a better name rule could buy. */
  readonly nameProbe?: NameProbe;
  readonly graphsUnreadable: readonly string[];
}

export interface EmptySettings {
  readonly rows: readonly EmptyRow[];
  readonly schemas: ReadonlyMap<string, OntologySchema>;
  /** Opens one graph, called once per graph rather than once per question. */
  readonly open: (kg: string) => Promise<GraphRunner>;
  /** Rewrite absent names to their only same-leaf candidate and re-execute. Off unless asked. */
  readonly probeNames?: boolean;
  readonly log?: (line: string) => void;
}

/** A name as the answer wrote it, resolved to the IRI it denotes when that is possible. */
export interface WrittenName {
  /** The IRI, or `undefined` for a prefixed name whose prefix the statement never declared. */
  readonly iri: string | undefined;
  readonly written: string;
}

/**
 * Every name the statement writes, resolved through its own `PREFIX` lines.
 *
 * Strings and comments are not names; they are not returned. A prefixed name with no declaration is
 * returned with no IRI rather than dropped: the statement is then broken in a way the vocabulary
 * cannot describe, and it belongs to `nameAbsent` with the spelling the reader can search for.
 */
export function namesWritten(query: string): readonly WrittenName[] {
  const prefixes = prefixesOf(query);
  const prologue = prologueEnd(query);
  const names: WrittenName[] = [];
  for (const term of termsOf(query)) {
    // A namespace in a `PREFIX` declaration is spelled between angle brackets and looks exactly like
    // a name. It is not one: nothing is looked up under it, and a census that counted it would call
    // every statement that declares a prefix `nameAbsent` — the namespace itself is never in the
    // vocabulary, because the vocabulary holds classes and properties.
    if (term.start < prologue) continue;
    if (term.kind === 'iri') {
      names.push({ iri: term.text, written: term.text });
      continue;
    }
    if (term.kind !== 'prefixed') continue;
    const colon = term.text.indexOf(':');
    const prefix = term.text.slice(0, colon);
    const namespace = prefixes.get(prefix);
    // `PN_LOCAL_ESC` lets a local name contain `#`, `-` and the rest by escaping them. The escape is
    // spelling, not part of the IRI: leaving it in makes a declared name look absent, which is the
    // one error this census must not make, because absent names are what it reports as free to fix.
    const local = term.text.slice(colon + 1).replace(/\\(.)/gu, '$1');
    names.push({
      iri: namespace === undefined ? undefined : `${namespace}${local}`,
      written: term.text,
    });
  }
  return names;
}

/** The quoted literals the statement writes, without their quotes. */
export function literalsWritten(query: string): readonly string[] {
  const out: string[] = [];
  for (const term of termsOf(query)) {
    if (term.kind !== 'string') continue;
    const quote = term.text[0] as string;
    // `"""x"""` is one literal of three-character delimiters, and reading it as `""` around `"x`
    // leaves a stray pair on both ends — the shape a value with spaces is written in.
    const long = term.text.startsWith(quote.repeat(3));
    const width = long ? 3 : 1;
    const closed = term.text.length >= width * 2 && term.text.endsWith(quote.repeat(width));
    out.push(term.text.slice(width, closed ? term.text.length - width : term.text.length));
  }
  return out;
}

/**
 * The names under the archive's namespace that its schema does not declare.
 *
 * Only the archive's own namespace is checked. `xsd:integer` and the RDF vocabulary are not the
 * graph's names: a census that called them absent would report every typed literal as a defect.
 */
export function absentNamesIn(query: string, vocabulary: readonly string[]): readonly string[] {
  const known = new Set(vocabulary);
  const absent: string[] = [];
  for (const name of namesWritten(query)) {
    if (name.iri === undefined) {
      absent.push(name.written);
      continue;
    }
    if (!name.iri.startsWith(ARCHIVE_HOST)) continue;
    if (known.has(name.iri)) continue;
    // An individual is not a name the schema could hold. `…/stadium/9` sits under the class
    // `…/stadium`, and reporting it absent would call every answer that mentions a row a spelling
    // error — the census would then explain a structural failure as a free repair's fault.
    const slash = name.iri.lastIndexOf('/');
    if (slash > name.iri.lastIndexOf('#') && known.has(name.iri.slice(0, slash))) continue;
    absent.push(name.iri);
  }
  return [...new Set(absent)];
}

/**
 * Rewrite every name that has exactly one same-leaf candidate, and say how many were rewritten.
 *
 * This is not a repair anyone ships: it is the question "would a better name rule help here?" asked
 * as a measurement. A name whose leaf matches exactly one entry in the vocabulary is the strongest
 * case a rule could have — the schema holds one spelling and the statement wrote another — so if a
 * statement still returns nothing after this rewrite, the name was not its only defect, and another
 * name rule would buy nothing on this population.
 */
export function rewriteToUniqueCandidates(
  query: string,
  vocabulary: readonly string[],
): { readonly query: string; readonly rewritten: readonly string[] } {
  let out = query;
  const rewritten: string[] = [];
  for (const name of namesWritten(query)) {
    if (name.iri === undefined || !name.iri.startsWith(ARCHIVE_HOST)) continue;
    if (vocabulary.includes(name.iri)) continue;
    const leaf = name.iri.slice(Math.max(name.iri.lastIndexOf('#'), name.iri.lastIndexOf('/')) + 1);
    const candidates = vocabulary.filter((iri) => iri.endsWith(`#${leaf}`));
    if (candidates.length !== 1) continue;
    const written = name.iri === name.written ? `<${name.written}>` : name.written;
    if (!out.includes(written)) continue;
    out = out.split(written).join(`<${candidates[0]!}>`);
    rewritten.push(`${name.iri} -> ${candidates[0]!}`);
  }
  return { query: out, rewritten };
}

/** `ASK { ?s ?p "value" }`, so "the graph does not hold it" is a fact about the archive. */
async function holdsLiteral(graph: GraphRunner, literal: string): Promise<boolean> {
  const escaped = literal.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\n/gu, '\\n');
  const outcome = await graph.run(`ASK { ?s ?p "${escaped}" }`);
  // A literal the engine refuses to parse is not evidence either way; treating it as held keeps the
  // row in `structure`, where a reader sees the statement rather than a class invented by a failure.
  return !outcome.ok || outcome.rows?.length !== 0;
}

/**
 * One fresh value per verdict.
 *
 * A factory rather than a shared value: `emptyGrid(noRelations())` was written first, and every
 * verdict then pointed at the same object, so the six rows of the relation table were one cumulative
 * total printed six times. The numbers looked plausible, which is the failure mode a test can only
 * catch by asserting two rows that must differ.
 */
const emptyGrid = <T>(make: () => T): Record<EmptyVerdict, T> => ({
  blankGold: make(),
  goldWouldNotRun: make(),
  nameAbsent: make(),
  literalAbsent: make(),
  structure: make(),
  wouldNotRun: make(),
});

const noRelations = (): Record<GapKind, number> => ({ equal: 0, subset: 0, superset: 0, mixed: 0 });

async function judge(graph: GraphRunner, row: EmptyRow, schema: OntologySchema): Promise<EmptyReading> {
  const gap = valueGapOf(row.query, row.gold, row.question);
  const relation = gap.kind;
  const shapes = gap.shapes.map((shape) => shape.shape);
  const goldOutcome = await graph.run(row.gold);
  if (!goldOutcome.ok) {
    // The board has a bucket for this, and it is not a statement about the answer. Carried as its
    // own class so the census cannot be read as "the model failed here".
    return {
      index: row.index, kg: row.kg, verdict: 'goldWouldNotRun', query: row.query, shapes,
      absentNames: [], absentLiterals: [], relation,
    };
  }
  if ((goldOutcome.rows?.length ?? 0) === 0) {
    return {
      index: row.index, kg: row.kg, verdict: 'blankGold', query: row.query, shapes,
      absentNames: [], absentLiterals: [], relation,
    };
  }
  const absent = absentNamesIn(row.query, vocabularyOfSchema(schema));
  if (absent.length > 0) {
    return {
      index: row.index, kg: row.kg, verdict: 'nameAbsent', query: row.query, shapes,
      absentNames: absent, absentLiterals: [], relation,
    };
  }
  const missing: string[] = [];
  for (const literal of literalsWritten(row.query)) {
    if (!(await holdsLiteral(graph, literal))) missing.push(literal);
  }
  return {
    index: row.index,
    kg: row.kg,
    verdict: missing.length > 0 ? 'literalAbsent' : 'structure',
    query: row.query,
    shapes,
    absentNames: [],
    absentLiterals: missing,
    relation,
  };
}

/** The census over one population of answers that returned nothing. */
export async function emptyCensus(settings: EmptySettings): Promise<EmptyCensus> {
  const log = settings.log ?? (() => {});
  const rows: EmptyReading[] = [];
  const counts = emptyGrid(() => 0);
  const relations = emptyGrid(noRelations);
  const unreadable: string[] = [];
  const nameCounts = new Map<string, number>();
  const literalSet = new Set<string>();
  let noQuotedLiteral = 0;
  const shapeCounts: Record<MissingShape, number> = { class: 0, literal: 0, join: 0, path: 0 };
  const probe = { rewrites: 0, rows: 0, returnedRows: 0, returned: [] as number[] };

  const byGraph = new Map<string, EmptyRow[]>();
  for (const row of settings.rows) {
    const bucket = byGraph.get(row.kg);
    if (bucket === undefined) byGraph.set(row.kg, [row]);
    else bucket.push(row);
  }

  for (const [spelling, group] of byGraph) {
    // `graphsOf` and `kgFilesIn` key the archive by the lower-cased graph name, which is how the
    // files are named; the corpus keeps the published spelling. Reading with the corpus spelling left
    // `cre_Doc_Template_Mgt`'s 84 answers out of the census on the first run — once as "no schema",
    // and once as "no graph on disk", which is the same defect reached from two directions.
    const kg = spelling.toLowerCase();
    const schema = settings.schemas.get(kg);
    if (schema === undefined) {
      unreadable.push(kg);
      log(`empties: [${kg}] no schema was read for this graph; its ${String(group.length)} answers are left out`);
      continue;
    }
    let graph: GraphRunner;
    try {
      graph = await settings.open(kg);
    } catch (error: unknown) {
      const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
      unreadable.push(kg);
      log(`empties: [${kg}] the graph did not load (${why.slice(0, 160)}); its answers are left out`);
      continue;
    }
    try {
      for (const row of group) {
        if (row.query.trim() === '') {
          const relation = valueGapOf(row.query, row.gold, row.question).kind;
          rows.push({
            index: row.index, kg, verdict: 'wouldNotRun', query: row.query,
            shapes: valueGapOf(row.query, row.gold, row.question).shapes.map((shape) => shape.shape),
            absentNames: [], absentLiterals: [], relation,
          });
          continue;
        }
        let reading: EmptyReading | undefined;
        try {
          const outcome = await graph.run(row.query);
          if (!outcome.ok) {
            const gap = valueGapOf(row.query, row.gold, row.question);
            reading = {
              index: row.index, kg, verdict: 'wouldNotRun', query: row.query,
              shapes: gap.shapes.map((shape) => shape.shape),
              absentNames: [], absentLiterals: [], relation: gap.kind,
            };
          } else if ((outcome.rows?.length ?? 0) > 0) {
            // Not this population. The census classifies answers that returned nothing, and an
            // answer that returned rows is not one — counting it reported 950 "empty" answers on a
            // board whose empty bucket holds 49, which is what the first run of this tool printed.
            reading = undefined;
          } else {
            reading = await judge(graph, row, schema);
          }
        } catch {
          const gap = valueGapOf(row.query, row.gold, row.question);
          reading = {
            index: row.index, kg, verdict: 'wouldNotRun', query: row.query,
            shapes: gap.shapes.map((shape) => shape.shape),
            absentNames: [], absentLiterals: [], relation: gap.kind,
          };
        }
        if (reading === undefined) continue;
        rows.push(reading);
        if (reading.verdict === 'structure' && literalsWritten(row.query).length === 0) noQuotedLiteral += 1;
        if (settings.probeNames === true && reading.verdict === 'nameAbsent') {
          const attempt = rewriteToUniqueCandidates(row.query, vocabularyOfSchema(schema));
          if (attempt.rewritten.length > 0) {
            probe.rewrites += attempt.rewritten.length;
            probe.rows += 1;
            const after = await graph.run(attempt.query);
            if (after.ok && (after.rows?.length ?? 0) > 0) {
              probe.returnedRows += 1;
              probe.returned.push(row.index);
            }
          }
        }
        for (const shape of reading.shapes) shapeCounts[shape] += 1;
        for (const name of reading.absentNames) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
        for (const literal of reading.absentLiterals) literalSet.add(literal);
      }
    } finally {
      await graph.close();
    }
  }

  rows.sort((left, right) => left.index - right.index);
  for (const reading of rows) {
    counts[reading.verdict] += 1;
    relations[reading.verdict][reading.relation] += 1;
  }
  return {
    rows,
    counts,
    relations,
    shapes: shapeCounts,
    absentNames: [...nameCounts.entries()]
      .map(([name, times]) => ({ name, times }))
      .sort((left, right) => right.times - left.times || left.name.localeCompare(right.name)),
    absentLiterals: [...literalSet].sort(),
    noQuotedLiteral,
    graphsUnreadable: unreadable,
    ...(settings.probeNames === true ? { nameProbe: probe } : {}),
  };
}

/** How many predicates the answers missed, over every class. */
const missingTotal = (census: EmptyCensus): number =>
  census.shapes.class + census.shapes.literal + census.shapes.join + census.shapes.path;

/** The lines a dissection prints for this census. */
export function describeEmpties(census: EmptyCensus): readonly string[] {
  const { counts } = census;
  const total = EMPTY_VERDICTS.reduce((sum, verdict) => sum + counts[verdict], 0);
  const equalShare = (verdict: EmptyVerdict): number => census.relations[verdict].equal;
  return [
    `  empties: ${String(total)} answers returned nothing (blank gold ${String(counts.blankGold)}, `
    + `gold failed ${String(counts.goldWouldNotRun)}, name absent ${String(counts.nameAbsent)}, `
    + `literal absent ${String(counts.literalAbsent)}, structure ${String(counts.structure)}, `
    + `would not run ${String(counts.wouldNotRun)})`,
    counts.literalAbsent === 0
      // A ratio whose denominator is zero reads as a defect in the report rather than as a class
      // nothing landed in, so the sentence changes shape instead of printing `0 of 0`.
      ? `  empties structure: no answer is in the literal class; ${String(census.noQuotedLiteral)} of the `
        + `${String(counts.structure)} structural answers wrote no quoted literal at all`
      : `  empties structure: ${String(equalShare('literalAbsent'))} of the ${String(counts.literalAbsent)} literal `
        + `answers write the gold's own predicate set; ${String(census.noQuotedLiteral)} of the `
        + `${String(counts.structure)} structural answers wrote no quoted literal at all`,
    ...(missingTotal(census) === 0
      ? []
      : [`  empties shapes: ${String(missingTotal(census))} predicates only the gold used — `
        + `class ${String(census.shapes.class)}, literal ${String(census.shapes.literal)}, `
        + `join ${String(census.shapes.join)}, path ${String(census.shapes.path)}`]),
    ...(census.nameProbe === undefined
      ? []
      : [`  empties probe: ${String(census.nameProbe.rewrites)} names rewritten to their only same-leaf `
        + `candidate in ${String(census.nameProbe.rows)} answers; ${String(census.nameProbe.returnedRows)} of them `
        + 'then returned rows']),
    ...(census.absentNames.length === 0
      ? []
      : [`  empties names: ${census.absentNames.slice(0, 5).map((entry) => `${entry.name} (${String(entry.times)})`).join(', ')}`]),
  ];
}

export interface EmptiesArgs {
  readonly kgDir: string;
  readonly corpus: string;
  readonly answers: string;
  readonly out: string;
  readonly probeNames?: boolean;
  readonly statementMs?: number;
  /**
   * Where to write the population a paid turn would be spent on.
   *
   * The census classifies; this names the rows it classified as addressable (`nameAbsent` and
   * `structure` — the two classes where the gold returns rows). A dispatch that buys the empty turn
   * needs the 49 indices and the statements that returned nothing, and it does not need the other
   * 985 answers: shipping the whole file into the job would make the job's input larger than the
   * job's effect. Written by the free pass so the paid pass has nothing to decide.
   */
  readonly emitPlan?: string;
  readonly log?: (line: string) => void;
}

const KNOWN_FLAGS = new Set([
  'kg-dir', 'corpus', 'answers', 'out', 'statement-budget', 'probe-names', 'emit-plan',
]);
/** Flags that carry no value: they turn a measurement on rather than naming a path. */
const SWITCHES = new Set(['probe-names']);

/** The arguments, or the exception that says which one is wrong. */
export function parseEmptiesArgs(argv: readonly string[]): Omit<EmptiesArgs, 'log'> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] as string;
    if (!flag.startsWith('--')) throw new Error(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag ${flag}`);
    if (SWITCHES.has(name)) {
      values.set(name, 'true');
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(name, value);
    index += 1;
  }
  const kgDir = values.get('kg-dir');
  if (kgDir === undefined) throw new Error('--kg-dir is required: an empty answer is only readable against a graph');
  const answers = values.get('answers');
  if (answers === undefined) throw new Error('--answers is required: this census classifies an answer file');
  const out = values.get('out');
  if (out === undefined) throw new Error('--out is required: this census writes what it found');
  const budget = values.get('statement-budget');
  const seconds = budget === undefined ? undefined : Number(budget);
  if (budget !== undefined && (!Number.isFinite(seconds) || (seconds as number) < 0)) {
    throw new Error(`--statement-budget must be a number of seconds, not ${budget}`);
  }
  return {
    kgDir,
    corpus: values.get('corpus') ?? DEFAULT_CORPUS,
    answers,
    out,
    ...(values.get('probe-names') === 'true' ? { probeNames: true } : {}),
    ...(values.get('emit-plan') === undefined ? {} : { emitPlan: values.get('emit-plan') as string }),
    ...(seconds === undefined ? {} : { statementMs: Math.round(seconds * 1000) }),
  };
}

/** The answers as the corpus pairs them, with the gold each one was asked against. */
export function emptyRowsOf(corpus: string, answers: string, log: (line: string) => void): EmptyRow[] {
  const pairs = loadPairs(corpus);
  const parsed = predictionsOf(JSON.parse(readFileSync(answers, 'utf8')) as unknown);
  const matched = attribute(pairs, parsed);
  if (matched.pairsWithoutPrediction > 0 || matched.predictionsWithoutPair > 0) {
    log(
      `empties: ${String(matched.pairsWithoutPrediction)} questions have no answer, `
      + `${String(matched.predictionsWithoutPair)} answers have no question`,
    );
  }
  return matched.matched.map(({ pair, prediction }) => ({
    index: pair.index,
    kg: pair.kg,
    question: pair.question,
    query: prediction.query,
    gold: pair.gold,
  }));
}

/** Classify every answer that returned nothing, and write the census beside it. */
export async function readEmpties(settings: EmptiesArgs): Promise<EmptyCensus> {
  const log = settings.log ?? ((line: string) => { console.log(line); });
  const rows = emptyRowsOf(settings.corpus, settings.answers, log);
  const { schemas } = graphsOf(settings.kgDir, (line) => log(line));
  const census = await emptyCensus({
    rows,
    schemas,
    open: openerOf(kgFilesIn(settings.kgDir), settings.statementMs),
    ...(settings.probeNames === true ? { probeNames: true } : {}),
    log,
  });
  mkdirSync(dirname(settings.out), { recursive: true });
  const basket = census.rows.filter((row) => row.verdict !== 'blankGold' && row.verdict !== 'wouldNotRun');
  writeFileSync(settings.out, `${JSON.stringify({ ...census, rows: basket }, null, 1)}\n`);
  writeFileSync(settings.out.replace(/\.json$/u, '-reading.json'), `${JSON.stringify({ ...census, rows: undefined }, null, 2)}\n`);
  if (settings.emitPlan !== undefined) {
    // The statement, not the verdict: a turn is a conversation continued from the answer that
    // returned nothing, and the classification is already in the census beside it. Read back from
    // the rows rather than from the readings because the readings dropped the text — and in corpus
    // order, so two emissions of one answer file are the same file.
    // The class travels with the target so the paid pass can attribute what it recovered: "22 names
    // and 27 structures" is the reason the turn was bought, and a report that could not say which
    // class paid would answer a different question than the one the census asked.
    const targets = basket.map((reading) => ({
      index: reading.index,
      kg: reading.kg,
      previous: reading.query,
      class: reading.verdict,
    }));
    mkdirSync(dirname(settings.emitPlan), { recursive: true });
    writeFileSync(settings.emitPlan, `${JSON.stringify({
      note: 'The answers that returned nothing where the gold returns rows: the population an empty-result '
        + 'turn can address. `previous` is the statement the turn is continued from. Emitted by the free '
        + 'census so the paid pass has nothing to choose.',
      population: targets.length,
      targets,
    }, null, 1)}\n`);
    log(`wrote ${settings.emitPlan} (${String(targets.length)} answers a turn could be spent on)`);
  }
  for (const line of describeEmpties(census)) log(line);
  log(`wrote ${settings.out} (${String(basket.length)} answers to classify, ${String(rows.length)} read)`);
  return census;
}

/** The entry point a `package.json` script calls. */
export async function main(argv: readonly string[]): Promise<number> {
  await readEmpties(parseEmptiesArgs(argv));
  return 0;
}

/** One line, and a non-zero exit: the only line a failed dispatch prints. */
export function onFailure(error: unknown): number {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2)).catch(onFailure));

/** Present so a caller can name the shape of an answer file without importing `arm`. */
export type ClassifiedAnswer = ArmPrediction;
