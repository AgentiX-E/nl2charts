/**
 * What each mechanism on the pool is worth, one rung at a time.
 *
 * The white paper has promised "a price for every stage" for six rounds and the material has been in
 * `real-metrics.json` the whole time: five of the six rungs were measured as they landed, each at the
 * commit that introduced it. What was missing was the arithmetic. A reader had to find the entries,
 * subtract them by hand, and decide whether the difference was the mechanism or the noise — and three
 * rounds of doing that in prose is how a 0.30pp sampling difference came to be argued as an effect in
 * public.
 *
 * ## Two properties make this a reading rather than a table
 *
 * 1. **A step is computed from the switch table, not from the rung's name.** `recipeOf` answers
 *    "which switches does this arm resolve to", and this file diffs it. So a step that changes three
 *    switches prints three switches: `llm` → `llm-link` reads
 *    `repair, trimIdentifiers, linkValues`, because no pool reading prices the arrow repair or the
 *    identifier trim on their own. A table that printed "link" there would be attributing three
 *    mechanisms to the one named in the arm.
 * 2. **The step is stated in points and in noise, and the denominator is part of the coordinate.** A
 *    rung read on 2,348 questions and one read on 390 are two pieces of evidence about two pools;
 *    subtracting them is how a shard reading becomes a pool claim. The tool refuses that, and it
 *    refuses two rungs read at different sample counts, example counts or models for the same reason.
 *
 * ## What the noise column is, and what it is not
 *
 * `σ` is the two-proportion standard error with the pooled estimate — an **independent-samples**
 * bound, which is what the artifact can support: it keeps rates, not per-question vectors. The
 * readings are in fact *paired* (same questions, same corpus), and a paired test is far more
 * efficient: the 1.66pp step from `resolve` to `retry` is 1.4σ unpaired and 4.3σ paired. So the
 * column is a conservative bound, it is labelled `unpaired` wherever it is printed, and the paired
 * count is printed beside it whenever a reading records one — `paired: { against, won, lost }`, or a
 * list of them when a reading was compared more than once — with the exact McNemar p computed by the
 * same function the board uses. A step below 2σ unpaired is not thereby absent; it is a step this
 * column cannot settle alone.
 *
 * A reading carries more than one count when it was published with more than one comparison, and the
 * re-read of round 330 is the case that forced it: the same entry answers "what did `emptyRetry` add
 * over `resolve`" (60 won, 21 lost) and "did the quoting repair change any question relative to the
 * reading it replaced" (38 won, 38 lost). One field, two questions — and dropping either would let
 * the ladder claim a step it cannot price, or a repair it cannot see.
 *
 *   pnpm bench:graph:ladder
 *   pnpm bench:graph:ladder --metrics eval/graph/real-metrics.json --strict
 */
import { readFileSync } from 'node:fs';
import { mcnemarExact } from '@agentix-e/nl2charts-devkit';
import type { GraphRecipe } from '../../packages/ai/src/graph-recipe.js';
import { describeError } from '../errors.js';
import { runIfEntry } from './entry.js';
import { twoProportionSigma } from './promote.js';
import { armMasksExamples, armOptionsOf, armUsesExemplars } from './run.js';
import type { GraphBenchArm } from './run.js';

/**
 * Worked examples per question every pooled reading in this repository was taken at.
 *
 * A constant rather than a parameter because it is a coordinate, not a choice: the ladder refuses
 * rungs read at different counts, so the diff below can only ever describe one number. A rung read at
 * another count would have to be a different ladder.
 */
export const LADDER_SHOTS = 3;

/** One rung: an arm, and the mechanism its name claims it adds. */
export interface Rung {
  readonly arm: GraphBenchArm;
  /** What the rung is *called* — printed for the reader, never used as the source of the diff. */
  readonly name: string;
}

/**
 * The ladder, bottom to top.
 *
 * Ordered by construction, not by score: each rung is the previous one plus the switch(es) the diff
 * computes. A rung that read *lower* than the one below it stays where it is, because the ladder is a
 * sequence of code states and not a ranking — and a mechanism that costs accuracy is a finding, which
 * a table sorted by EX would hide.
 *
 * The arms in `armOptionsOf` that are *not* here are the siblings, not the rungs: `llm-node`,
 * `llm-list`, `llm-listddl` and `llm-link-list` each price a different rewrite against a different
 * base, and folding one of them into this sequence would make a step that changes two things look
 * like a step that changes one.
 */
export const GRAPH_LADDER: readonly Rung[] = [
  { arm: 'llm', name: 'no rewrite' },
  { arm: 'llm-link', name: 'arrow repair, identifier trim, the store vocabulary' },
  { arm: 'llm-link-exemplar', name: 'three worked examples, unmasked' },
  { arm: 'llm-link-exemplar-mask', name: 'examples masked, so they cross a schema' },
  { arm: 'llm-link-exemplar-mask-resolve', name: 'literals fitted to the column convention' },
  { arm: 'llm-link-exemplar-mask-resolve-retry', name: 'a second turn after an empty answer' },
  { arm: 'llm-link-exemplar-mask-resolve-retry-arrow', name: 'a directional probe before that turn' },
  { arm: 'llm-link-exemplar-mask-resolve-retry-arrow-clauses', name: 'deterministic clause normalisation after the reply' },
];

/** A pooled reading as the artifact records it. Only the fields the table prints are required. */
export interface LadderReading {
  readonly graph: string;
  readonly arm: string;
  readonly model: string;
  readonly samples: number;
  readonly shots?: number;
  readonly correct: number;
  readonly total: number;
  readonly ex: number;
  readonly psjs?: { readonly rate: number };
  readonly executable?: { readonly rate: number };
  readonly spend?: { readonly yuan: number };
  readonly commit: string;
  readonly run: number;
  /**
   * The paired comparison this reading was published with, or the several it was published with.
   *
   * Named by the *entry* it was taken against rather than by position, because a count that is
   * interpreted by where the rung sits becomes a wrong comparison the moment the ladder changes.
   * A list because one reading can answer two questions at once: the step above it, and how much it
   * moved against the reading it replaced. The ladder prints a count on the step row only when the
   * entry it names is the step being printed, and prints the rest underneath.
   */
  readonly paired?: PairedRecord | readonly PairedRecord[];
}

/** One question-by-question comparison: the entry it was taken against, and the flips. */
export interface PairedRecord {
  readonly against: string;
  readonly won: number;
  readonly lost: number;
}

/**
 * The comparisons a reading records, as a list whether it recorded one or several.
 *
 * The single-object form is what every reading before round 330 used, and it stays: a schema that
 * demanded a one-element array would have rewritten thirty entries to say the same thing. The list
 * form is what a re-read needed, and reading both here keeps that choice out of every caller.
 */
export function pairsOf(reading: { readonly paired?: PairedRecord | readonly PairedRecord[] }): readonly PairedRecord[] {
  const value = reading.paired;
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly PairedRecord[]) : [value as PairedRecord];
}

/** A reading plus the key the artifact files it under. */
export interface Found extends LadderReading {
  readonly key: string;
}

/** The recipe an arm resolves to at this ladder's example count — the source of every step. */
function recipeAt(arm: GraphBenchArm): GraphRecipe {
  return {
    arm,
    ...(armUsesExemplars(arm) ? { shots: LADDER_SHOTS } : {}),
    maskedExamples: armMasksExamples(arm),
    ...armOptionsOf(arm),
  };
}

/**
 * The switches that differ between two arms, by name.
 *
 * `arm` is excluded: the name is what changes because the switches changed, not the other way round,
 * and including it would make every step look like it changed something. Sorted so a step prints the
 * same way twice, which is what lets a test pin it.
 */
export function changesBetween(from: GraphBenchArm | undefined, to: GraphBenchArm): string[] {
  if (from === undefined) return [];
  const before = recipeAt(from) as unknown as Record<string, unknown>;
  const after = recipeAt(to) as unknown as Record<string, unknown>;
  const changed: string[] = [];
  // The union of both sides, not just the fields the later recipe has: a switch that is *dropped*
  // between two rungs (`shots`, on an arm that stops showing examples) changes the prompt as surely
  // as one that is added, and iterating one side would report the step as "nothing changed".
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const field of fields) {
    if (field === 'arm') continue;
    if (before[field] !== after[field]) changed.push(field);
  }
  // A switch that is absent on one side and present on the other (the example count) is caught by the
  // same comparison above: `undefined !== 3`. Nothing else can be absent.
  //
  // Left in the recipe's own order rather than sorted: that order is the order `graph-recipe.ts`
  // declares and the order a reader meets the switches in, and a step printed `linkValues, repair,
  // trimIdentifiers` would read as if the vocabulary came first.
  return changed;
}

/** The readings an artifact holds, keyed as it keys them. */
type Readings = Record<string, unknown>;

/**
 * The readings in whatever was handed in: an artifact (`{ readings: {…} }`) or the map itself.
 *
 * Both, because two callers exist and neither should have to know the other's shape: `main` reads the
 * file the workflow publishes, and a test builds the map directly. A reader that only accepted one of
 * them would be a tool that cannot run on its own artifact.
 */
export function readingsOf(input: Readings): Readings {
  const inner = input['readings'];
  if (typeof inner === 'object' && inner !== null) return inner as Readings;
  return input;
}

function isReading(value: unknown): value is LadderReading {
  return typeof value === 'object' && value !== null
    && typeof (value as { arm?: unknown }).arm === 'string'
    && typeof (value as { total?: unknown }).total === 'number'
    && typeof (value as { ex?: unknown }).ex === 'number';
}

/**
 * The reading for one arm that divides by the widest denominator — the pool, not a shard.
 *
 * Two readings at the same widest denominator are refused rather than resolved by key order: the key
 * is a filing decision, and two different rates at one denominator are two pieces of evidence, which
 * is exactly the case a table must not collapse. The newest reading wins only when they agree.
 */
export function pooledFor(input: Readings, arm: GraphBenchArm): Found | undefined {
  const candidates: Found[] = [];
  for (const [key, value] of Object.entries(readingsOf(input))) {
    if (!isReading(value)) continue;
    if (value.arm !== arm) continue;
    candidates.push({ ...value, key });
  }
  if (candidates.length === 0) return undefined;
  const widest = Math.max(...candidates.map((candidate) => candidate.total));
  const atWidest = candidates.filter((candidate) => candidate.total === widest);
  if (atWidest.length === 1) return atWidest[0];
  const distinct = new Set(atWidest.map((candidate) => `${candidate.ex}@${candidate.commit}`));
  if (distinct.size === 1) return atWidest[atWidest.length - 1];
  throw new Error(
    `${arm} has two readings on ${widest} questions that disagree (`
    + `${atWidest.map((candidate) => `${candidate.key} ${(candidate.ex * 100).toFixed(2)}%`).join(', ')}): `
    + 'the pool is one number, and a table that picked one by file order would be quoting a coin flip',
  );
}

/** One printed row. */
export interface RungRow {
  readonly rung: Rung;
  readonly changes: readonly string[];
  readonly reading?: Found;
  /** The rung this one is subtracted from — the last rung above it that has a reading. */
  readonly against?: { readonly arm: GraphBenchArm; readonly reading: Found };
  readonly delta?: {
    readonly points: number;
    readonly sigma: number;
    readonly yuan?: number;
    readonly paired?: { readonly won: number; readonly lost: number; readonly p: number };
    /**
     * The same step on the other two columns, in points and in standard errors.
     *
     * A mechanism that raises EX and lowers the executable column is the case the gate exists for, so
     * the table cannot price one column and leave the other two to the reader. There is no paired count
     * here: the artifact keeps a rate per column, not a per-question vector for each of them, so these
     * are unpaired bounds and are labelled with the same σ as Δ EX.
     */
    readonly psjs?: { readonly points: number; readonly sigma: number };
    readonly executable?: { readonly points: number; readonly sigma: number };
  };
  /**
   * The counts this reading carries that are not the step above it, with what they are.
   *
   * A reading can be compared more than once, and only one of those comparisons is the step. The
   * others are still facts about it — a re-read against its own earlier artifact is the one number
   * that says a repair changed nothing — so they are carried here and printed under the table.
   * `sameArm` is resolved against the ledger rather than guessed from the key, because the entry a
   * re-read names is usually *not* on the ladder: it was superseded by the reading that names it.
   */
  readonly comparisons?: readonly {
    readonly against: string;
    readonly won: number;
    readonly lost: number;
    readonly p: number;
    readonly sameArm: boolean;
  }[];
  /**
   * Why this rung has no reading and cannot have one on this corpus, when the artifact says so.
   *
   * A hole and an impossibility are different facts: one is worth a purchase and the other is worth
   * a sentence. `blocked` in the ledger carries the run that measured the refusal, so the table can
   * tell a reader which of the two it is looking at.
   */
  readonly blocked?: { readonly because: string; readonly run?: number };
  readonly yuanPerQuestion?: number;
}

/**
 * The table, refusing every comparison its input cannot support.
 *
 * The coordinate check runs over the rungs that *have* readings, and it compares the whole coordinate
 * — denominator, samples, example count, model — because each of those has already produced a wrong
 * reading in this repository once: a 390-question shard beside a 2,348-question pool, a one-pass run
 * beside a three-pass one, an unmasked prompt attributed to a masked arm.
 */
export function ladderRows(input: Readings): RungRow[] {
  const readings = readingsOf(input);
  // Every entry the artifact can name, including the retired ones: a re-read points at the reading it
  // replaced, which by definition is not on the ladder any more, and "the same arm measured twice" is
  // only sayable if the arm of the retired entry is known.
  const armByKey = new Map<string, string>();
  for (const [key, value] of Object.entries(readings)) {
    if (isReading(value)) armByKey.set(key, value.arm);
  }
  const retired = input['superseded'];
  if (Array.isArray(retired)) {
    for (const item of retired) {
      if (typeof item !== 'object' || item === null) continue;
      const { key, arm } = item as { key?: unknown; arm?: unknown };
      if (typeof key === 'string' && typeof arm === 'string') armByKey.set(key, arm);
    }
  }
  const blockedByArm = new Map<string, { because: string; run?: number }>();
  const blocked = input['blocked'];
  if (Array.isArray(blocked)) {
    for (const item of blocked) {
      if (typeof item !== 'object' || item === null) continue;
      const { arm, because, run } = item as { arm?: unknown; because?: unknown; run?: unknown };
      if (typeof arm !== 'string' || typeof because !== 'string') continue;
      blockedByArm.set(arm, { because, ...(typeof run === 'number' ? { run } : {}) });
    }
  }
  const found = GRAPH_LADDER.map((rung) => ({ rung, reading: pooledFor(readings, rung.arm) }));
  const measured = found.filter((entry): entry is { rung: Rung; reading: Found } => entry.reading !== undefined);
  const first = measured[0]?.reading;
  if (first !== undefined) {
    for (const { reading } of measured.slice(1)) {
      if (reading.total !== first.total) {
        throw new Error(
          `cannot put ${reading.arm} (${reading.total} questions) on a ladder with ${first.arm} `
          + `(${first.total}): a denominator is part of the coordinate`,
        );
      }
      if (reading.samples !== first.samples) {
        throw new Error(
          `cannot put ${reading.arm} (${reading.samples} samples) on a ladder with ${first.arm} `
          + `(${first.samples}): a sample count is part of the coordinate`,
        );
      }
      if (reading.model !== first.model) {
        throw new Error(
          `cannot put ${reading.arm} (${reading.model}) on a ladder with ${first.arm} (${first.model}): `
          + 'the model is the largest single term, so it cannot be the thing that varies inside one table',
        );
      }
    }
  }

  // The example count is one number for the whole ladder, not one per rung: an arm that shows no
  // examples records none, so the set of *declared* counts has to be a singleton. Two counts in one
  // table would mean two prompts, and the step between them would be adding a mechanism to a prompt
  // change.
  const counts = new Set(measured.map(({ reading }) => reading.shots).filter((shots): shots is number => shots !== undefined));
  if (counts.size > 1) {
    throw new Error(
      `cannot read one ladder over shots ${[...counts].sort((a, b) => a - b).join(' and ')}: `
      + 'an example count is part of the coordinate',
    );
  }

  const rows: RungRow[] = [];
  let above: { arm: GraphBenchArm; reading: Found } | undefined;
  for (let index = 0; index < found.length; index += 1) {
    const entry = found[index]!;
    const previous = GRAPH_LADDER[index - 1]?.arm;
    // The switches printed on a row are the ones the *step* carries, so the row is diffed against the
    // rung it is subtracted from rather than against the rung above it: when a rung between them has
    // no reading, the anchor is further up and the step spans more than one row's worth of switches.
    // Printing the adjacent diff there would attribute a two-switch step to the switch named last.
    const anchor = above?.arm ?? previous;
    const changes = changesBetween(anchor, entry.rung.arm);
    if (entry.reading === undefined) {
      const reason = blockedByArm.get(entry.rung.arm);
      rows.push({
        rung: entry.rung,
        changes,
        ...(above === undefined ? {} : { against: above }),
        ...(reason === undefined ? {} : { blocked: reason }),
      });
      continue;
    }
    const reading = entry.reading;
    const yuanPerQuestion = reading.spend === undefined ? undefined : reading.spend.yuan / reading.total;
    // The count that belongs to this row is the one naming the rung it is subtracted from. A reading
    // can carry several; the others are not this step's test and are printed as their own lines.
    const incumbent = above;
    const step = incumbent === undefined
      ? undefined
      : pairsOf(reading).find((pair) => pair.against === incumbent.reading.key);
    const stepOf = (before?: { readonly rate: number }, after?: { readonly rate: number }) =>
      before === undefined || after === undefined
        ? undefined
        : { points: (after.rate - before.rate) * 100, sigma: twoProportionSigma(after.rate, before.rate, reading.total) };
    const psjsStep = above === undefined ? undefined : stepOf(above.reading.psjs, reading.psjs);
    const executableStep = above === undefined ? undefined : stepOf(above.reading.executable, reading.executable);
    const delta = above === undefined ? undefined : {
      points: (reading.ex - above.reading.ex) * 100,
      sigma: twoProportionSigma(reading.ex, above.reading.ex, reading.total),
      ...(psjsStep === undefined ? {} : { psjs: psjsStep }),
      ...(executableStep === undefined ? {} : { executable: executableStep }),
      ...(reading.spend === undefined || above.reading.spend === undefined
        ? {}
        : { yuan: reading.spend.yuan - above.reading.spend.yuan }),
      ...(step === undefined
        ? {}
        : { paired: { won: step.won, lost: step.lost, p: mcnemarExact(step.won, step.lost) } }),
    };
    const comparisons = pairsOf(reading)
      .filter((pair) => pair.against !== step?.against)
      .map((pair) => ({
        against: pair.against,
        won: pair.won,
        lost: pair.lost,
        p: mcnemarExact(pair.won, pair.lost),
        sameArm: armByKey.get(pair.against) === reading.arm,
      }));
    rows.push({
      rung: entry.rung,
      changes,
      reading,
      ...(above === undefined ? {} : { against: above }),
      ...(delta === undefined ? {} : { delta }),
      ...(comparisons.length === 0 ? {} : { comparisons }),
      ...(yuanPerQuestion === undefined ? {} : { yuanPerQuestion }),
    });
    above = { arm: entry.rung.arm, reading };
  }
  return rows;
}

const MISSING = 'no reading';

/** A step with its sign, so a decline reads as one rather than as an unsigned number. */
function signed(points: number): string {
  return `${points >= 0 ? '+' : ''}${points.toFixed(2)}pp`;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/**
 * The table as markdown, with the two sentences a reader needs to not misread it.
 *
 * The sum of the steps is printed because it is the one arithmetic a reader would otherwise do
 * silently and get wrong: the steps are differences of rounded rates, so they need not add to the
 * difference of the endpoints to the last digit, and a table that did not say so would be accused of
 * one.
 */
export function formatLadder(rows: readonly RungRow[]): string[] {
  const lines: string[] = [];
  lines.push('| rung | changes from the rung above | EX | PSJS | exec | ¥/question | Δ EX | σ (unpaired) | paired p |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const row of rows) {
    const cells = [
      `| ${row.rung.arm} |`,
      row.changes.length === 0 ? '— |' : `${row.changes.join(', ')} |`,
      row.reading === undefined ? `${MISSING} |` : `${percent(row.reading.ex)} |`,
      row.reading?.psjs === undefined ? '— |' : `${row.reading.psjs.rate.toFixed(4)} |`,
      row.reading?.executable === undefined ? '— |' : `${percent(row.reading.executable.rate)} |`,
      row.yuanPerQuestion === undefined ? '— |' : `${row.yuanPerQuestion.toFixed(4)} |`,
      row.delta === undefined ? '— |' : `${row.delta.points >= 0 ? '+' : ''}${row.delta.points.toFixed(2)}pp |`,
      row.delta === undefined ? '— |' : `${row.delta.sigma.toFixed(2)} |`,
      row.delta?.paired === undefined
        ? '— |'
        : `${row.delta.paired.won}/${row.delta.paired.lost}, p = ${row.delta.paired.p.toExponential(1)} |`,
    ];
    lines.push(cells.join(' '));
  }

  const measured = rows.filter((row) => row.reading !== undefined);
  const bottom = measured[0];
  const top = measured[measured.length - 1];
  if (bottom !== undefined && top !== undefined && bottom !== top) {
    const sum = rows.reduce((total, row) => total + (row.delta?.points ?? 0), 0);
    lines.push('');
    lines.push(
      `endpoints ${percent(bottom.reading!.ex)} → ${percent(top.reading!.ex)} `
      + `(${((top.reading!.ex - bottom.reading!.ex) * 100).toFixed(2)}pp); `
      + `sum of steps ${sum.toFixed(2)}pp over ${measured.length} measured rungs`,
    );
  }
  // The same steps on the other two columns. Printed as its own small table rather than three more
  // columns above, because the column a promotion is decided on is the paired EX count, and widening
  // that row would put the decision and its guardrails at the same visual weight.
  const columnar = rows.filter((row) => row.delta?.psjs !== undefined || row.delta?.executable !== undefined);
  if (columnar.length > 0) {
    lines.push('');
    lines.push('steps by column — unpaired σ, the same bound as above; no paired count exists for these two');
    lines.push('| step | Δ EX | Δ PSJS | Δ exec |');
    lines.push('|---|---:|---:|---:|');
    for (const row of columnar) {
      const cell = (step?: { points: number; sigma: number }) =>
        step === undefined ? '— |' : `${signed(step.points)} (${step.sigma.toFixed(2)}σ) |`;
      // A row with a delta always spans a switch: two rungs with the same recipe are the same rung,
      // and the ladder refuses to hold one twice. So the name is never empty here.
      const name = row.changes.join(', ');
      lines.push(
        `| ${name} | ${signed(row.delta!.points)} (${row.delta!.sigma.toFixed(2)}σ) | `
        + cell(row.delta!.psjs) + ' ' + cell(row.delta!.executable),
      );
    }
  }

  // A paired count that is not the step above the rung. Two cases produce one: an arm was re-read
  // (the count is against *itself*, which is a different question from what the mechanism above it
  // added) and a reading compared against a rung it is not adjacent to. Both are printed, and named
  // for what they are, because dropping them would lose the one number that says a re-read changed
  // nothing — and a reading that carries both would otherwise have to choose which fact to keep.
  for (const row of rows) {
    for (const comparison of row.comparisons ?? []) {
      lines.push('');
      lines.push(
        `re-read: ${row.reading!.key} against ${comparison.against} — ${comparison.won} won, `
        + `${comparison.lost} lost, exact McNemar p = ${comparison.p.toExponential(1)} `
        + (comparison.sameArm
          ? '(the same arm, so this is a re-reading rather than a step)'
          : '(not the rung above, so this is not the step)'),
      );
    }
  }

  // A hole the artifact calls impossible is printed before the generic sentence about holes, because
  // the generic sentence invites a purchase and this one forbids it.
  for (const row of rows) {
    if (row.blocked === undefined) continue;
    lines.push('');
    lines.push(
      `blocked: ${row.rung.arm} — ${row.blocked.because}`
      + (row.blocked.run === undefined ? '' : ` (run ${String(row.blocked.run)})`),
    );
  }

  // A blocked rung is not a hole: it has no reading and no dispatch can give it one, so counting it
  // among the holes would suggest a purchase that cannot be made.
  const holes = rows.filter((row) => row.reading === undefined && row.blocked === undefined);
  if (holes.length > 0) {
    lines.push('');
    lines.push(
      `${holes.length} rung(s) ${MISSING}: ${holes.map((row) => row.rung.arm).join(', ')} — `
      + 'the step above each of them is priced against the last rung that was read, and it is diffed '
      + 'against that rung, so the switches printed on it are the ones the step actually carries',
    );
  }
  lines.push('');
  lines.push(
    'σ is the two-proportion standard error with the pooled estimate, computed from rates on the same '
    + 'denominator: an unpaired bound. The readings are paired, and a paired test is more efficient — '
    + 'this column alone cannot settle a step below 2σ, which is why a reading that records its paired '
    + 'count prints the exact McNemar p beside it.',
  );
  return lines;
}

/** The artifact the tool reads when nobody says. */
export const DEFAULT_METRICS = 'eval/graph/real-metrics.json';

/**
 * Read, print, exit.
 *
 * `--strict` turns a hole in the ladder into a non-zero exit, for the round that wants to know the
 * ladder is complete. It is off by default because a hole is this file's normal state: two rungs have
 * never been read on the pool, and a tool that failed while a measurement was outstanding would be
 * turned off rather than finished.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const metricsAt = argv.indexOf('--metrics');
  const path = metricsAt === -1 ? DEFAULT_METRICS : argv[metricsAt + 1];
  if (path === undefined) {
    log('--metrics needs a path');
    return 1;
  }
  let artifact: Readings;
  try {
    artifact = JSON.parse(readFileSync(path, 'utf8')) as Readings;
  } catch (error) {
    log(`cannot read ${path}: ${describeError(error)}`);
    return 1;
  }
  // The whole artifact, not just its `readings` map: a re-read names the entry it replaced, and that
  // entry is in `superseded`. Handing the table only the current readings would make every re-read
  // look like a comparison against a rung that is not on the ladder.
  const rows = ladderRows(artifact);
  for (const line of formatLadder(rows)) log(line);
  if (!argv.includes('--strict')) return 0;
  const holes = rows.filter((row) => row.reading === undefined && row.blocked === undefined);
  if (holes.length === 0) return 0;
  log(`--strict: ${holes.length} rung(s) have no pooled reading`);
  return 1;
}

runIfEntry(process.argv[1], import.meta.url, () => main());
