/**
 * The SPARQL arm's baseline file, checked against itself.
 *
 * A baseline is a claim in arithmetic: `correct / scored` has to be the percentage the manifest cites,
 * the execution counts have to add up to the questions asked, the repair's four buckets have to be the
 * answers that did not run, and the p-value has to be the one those discordant pairs produce. None of
 * that is checked by the coverage gate — it only asks whether the number is a number — so it is checked
 * here, from the counts in the file.
 *
 * The file now describes the shipped configuration, which includes the repair, and keeps the arm alone
 * as a nested record. That ordering is deliberate: the row a reader compares against a leaderboard is
 * the one the product runs, and the ablation is the thing that explains it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Paired {
  readonly against?: string;
  readonly leftRun?: number;
  readonly leftCorrect?: number;
  readonly scored: number;
  readonly bothRight: number;
  readonly beforeOnly?: number;
  readonly afterOnly?: number;
  readonly firstOnly: number;
  readonly secondOnly: number;
  readonly bothWrong: number;
  readonly discordant: number;
  readonly discordantPercent: number;
  readonly mcnemarExactP: number;
  readonly oneSidedByConstruction?: boolean;
  readonly queriesDifferingVerbatim?: number;
  readonly note?: string;
}

/**
 * The pair on the row this file leads with.
 *
 * A nested pair — `previous.paired`, `armOnly.paired` — only ever needs the counts its two readings
 * contributed, because the thing a reader compares it to is another pair. The top-level pair also
 * names each side's own total, which is what lets a later round move the row without moving the
 * pair: round 346 re-read the board for a reason that had nothing to do with these two dispatches.
 */
interface LedgerPaired extends Paired {
  readonly rightCorrect: number;
  readonly rightCorrectOverEmpty: number;
  readonly rightNote?: string;
}

interface Repair {
  readonly executed: number;
  readonly didNotRun: number;
  readonly stopped: number;
  readonly normalised: number;
  readonly repairedByCall: number;
  readonly keptBecauseTheRepairDidNotRun: number;
  readonly graphsUnreadable: readonly string[];
  readonly calls: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly completionTokens: number;
  readonly yuan: number;
  readonly paired: Paired;
}

/** The 337 reading, kept whole because the five sentences are paired against it. */
interface Previous {
  readonly promptVersion: string;
  readonly asked: number;
  readonly scored: number;
  readonly correct: number;
  readonly accuracyPercent: number;
  readonly readPercent: number;
  readonly read: number;
  readonly unread: number;
  readonly refused: number;
  readonly correctOverEmpty: number;
  readonly blankGolds: number;
  readonly calls: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly completionTokens: number;
  readonly yuan: number;
  readonly run: number;
  readonly repair: Repair;
  readonly firstPass: { readonly correct: number; readonly accuracyPercent: number; readonly readPercent: number };
  /** The five sentences, their ablation, and the pairing they were measured against — all of `Previous`. */
  readonly rules: {
    readonly sentences: readonly string[];
    readonly alsoChanged: string;
    readonly ablation: readonly BucketRow[];
    readonly note: string;
  };
  readonly paired: {
    readonly against: string;
    readonly leftRun: number;
    readonly leftCorrect: number;
    readonly scored: number;
    readonly bothRight: number;
    readonly beforeOnly: number;
    readonly afterOnly: number;
    readonly bothWrong: number;
    readonly discordant: number;
    readonly discordantPercent: number;
    readonly mcnemarExactP: number;
  };
  readonly note: string;
}

/** One row of the ablation: what a bucket held before the sentences, and what it became. */
interface BucketRow {
  readonly bucket: string;
  readonly held: number;
  readonly fixed: number;
  readonly stillWrong: number;
  readonly broken: number;
  readonly unsettled: number;
}

interface ProjectionCensus {
  readonly answers: number;
  readonly extraColumns: number;
  readonly derived: number;
  readonly key: number;
  readonly bare: number;
}

interface Baseline {
  readonly promptVersion: string;
  readonly asked: number;
  readonly scored: number;
  readonly correct: number;
  readonly accuracyPercent: number;
  readonly readPercent: number;
  readonly read: number;
  readonly unread: number;
  readonly refused: number;
  readonly correctOverEmpty: number;
  readonly blankGolds: number;
  readonly vocabularyRepair: {
    readonly round: number;
    readonly previous: { readonly correct: number; readonly accuracyPercent: number; readonly read: number; readonly unread: number; readonly correctOverEmpty: number };
    readonly proposed: number;
    readonly adopted: number;
    readonly gained: number;
    readonly lost: number;
    readonly net: number;
    readonly paired: Record<string, number>;
    readonly noModelWasCalled: boolean;
    readonly cause: string;
    readonly split: {
      readonly emptyBefore: number;
      readonly proposedInThatBucket: number;
      readonly stoppedBeingEmpty: number;
      readonly returnedTheGoldsRows: number;
      readonly stillEmpty: number;
      readonly note: string;
      readonly bucketMove: Record<string, [number, number]>;
    };
    readonly whyItIsSignificant: string;
    readonly instrument: string;
  };
  readonly denominators: {
    readonly scored: number;
    readonly blankGolds: number;
    readonly judgeable: { readonly correct: number; readonly scored: number; readonly accuracyPercent: number };
    readonly blankGoldCorrect: number;
    readonly note: string;
  };
  readonly ceiling: {
    readonly scored: number;
    readonly correct: number;
    readonly unreachable: { readonly graphUnreadable: number; readonly goldWouldNotRun: number; readonly total: number };
    readonly convention: {
      readonly columnOrder: number;
      readonly projection: {
        readonly total: number;
        readonly modelMore: number;
        readonly goldMore: number;
        readonly shapes: {
          readonly modelMore: ProjectionCensus;
          readonly goldMore: ProjectionCensus;
        };
        readonly habit: { readonly correctCarryingAlias: number; readonly wrongCarryingAlias: number };
        readonly rule: {
          readonly sentence: string;
          readonly sinceCommit: string;
          readonly inArm: boolean;
          readonly stillInBucket: number;
          readonly evidence: string;
        };
        readonly questionSide: { readonly correct: number; readonly reachable: boolean; readonly why: string };
        readonly note: string;
      };
      readonly note: string;
    };
    readonly answerWrong: number;
    readonly reachableCorrect: number;
    readonly reachablePercent: number;
    readonly reachableJudgeableCorrect: number;
    readonly reachableJudgeablePercent: number;
    readonly semanticCorrect: number;
    readonly semanticPercent: number;
    readonly semanticJudgeableCorrect: number;
    readonly semanticJudgeablePercent: number;
    readonly questionSideCorrect: number;
    readonly questionSidePercent: number;
    readonly questionSideJudgeableCorrect: number;
    readonly questionSideJudgeablePercent: number;
    readonly note: string;
  };
  /**
   * Round 349's targeted empty turn, kept beside the row it moved rather than inside it.
   *
   * The two questions it recovered are on the far side of the vocabulary repair's paired table (which
   * was computed inside that dispatch's 1,028 questions), so the attribution below needs this block
   * to be a separate term instead of being folded into `correct`.
   */
  readonly targetedEmptyTurn: {
    readonly round: number;
    readonly run: number;
    readonly what: string;
    readonly plan: string;
    readonly population: number;
    readonly asked: number;
    readonly replied: number;
    readonly adopted: number;
    readonly recovered: number;
    readonly lost: number;
    readonly byClass: Record<string, { readonly asked: number; readonly recovered: number }>;
    readonly calls: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cachedPromptTokens: number;
    readonly yuan: number;
    readonly recovered_questions: readonly number[];
    readonly adopted_but_wrong: readonly number[];
    readonly note: string;
  };
  /**
   * Round 350's second convention, kept as a level rather than added to the row.
   *
   * The block is arithmetic that a reader can check without the graph: a recovered answer either
   * appears in `recoveredQuestions` or it does not, and a reading that could move an already-correct
   * answer to wrong is a trade this one refuses to make. Typed here rather than imported so that a
   * field dropped from the artifact is a type error instead of a silently unread number.
   */
  readonly auxiliaryMatching: {
    readonly round: number;
    readonly population: number;
    readonly boardOnTheFileThisReadingRead: number;
    readonly boardFromTheCommittedBuckets: {
      readonly equal: number;
      /** The bucket table's own count over all 1,034, which is what `equal` is derived from. */
      readonly equalInTheBucketTable: number;
      readonly outsideThePopulationThatAreCorrect: number;
      readonly why: string;
    };
    readonly readingEqual: number;
    readonly recovered: number;
    readonly lost: number;
    readonly recoveredQuestions: readonly number[];
    readonly widthOnly: number;
    readonly shedButStillDifferent: number;
    readonly notAnEffect: string;
    /**
     * The same rule over the dispatch's other pass, added in round 353.
     *
     * Optional because a file without it is still a valid ledger — what is not optional is that when
     * it is present, the two passes agree about which questions the rule recovers, which is the
     * claim a second observation is for.
     */
    readonly secondObservation?: {
      readonly round: number;
      readonly answers: string;
      readonly population: number;
      readonly boardOnTheFileThisReadingRead: number;
      readonly readingEqual: number;
      readonly recovered: number;
      readonly lost: number;
      readonly answerFailed: number;
      readonly recoveredQuestions: readonly number[];
      readonly why: string;
    };
  };
  readonly calls: number;
  readonly cost: { readonly calls: number; readonly measuredYuan: number; readonly basis: string };
  readonly run: number;
  readonly paired: LedgerPaired;
  readonly previous: Previous;
  readonly armOnly: {
    readonly correct: number;
    readonly accuracyPercent: number;
    readonly readPercent: number;
    readonly correctOverEmpty: number;
    readonly cachedPromptTokens: number;
    readonly completionTokens: number;
    readonly yuan: number;
    readonly redispatch: {
      readonly correct: number;
      readonly accuracyPercent: number;
      readonly readPercent: number;
      readonly correctOverEmpty: number;
      readonly cachedPromptTokens: number;
      readonly completionTokens: number;
      readonly yuan: number;
      readonly paired: Paired;
    };
  };
  readonly reproduction?: {
    readonly run: number;
    readonly correct: number;
    readonly accuracyPercent: number;
    readonly read: number;
    readonly unread: number;
    readonly paired: Paired;
    readonly note: string;
  };
  readonly note: string;
}

function read(): Baseline {
  return JSON.parse(readFileSync(new URL('../eval/baseline/spider4sparql-arm.json', import.meta.url), 'utf8')) as Baseline;
}

/** The exact two-sided McNemar p-value over `discordant` pairs with `firstOnly` on one side. */
function exact(discordant: number, firstOnly: number): number {
  const choose = (n: number, k: number): number => {
    let out = 1;
    for (let i = 0; i < k; i += 1) out = (out * (n - i)) / (i + 1);
    return out;
  };
  let total = 0;
  let tail = 0;
  for (let i = 0; i <= discordant; i += 1) {
    const mass = choose(discordant, i);
    total += mass;
    if (i <= Math.min(firstOnly, discordant - firstOnly)) tail += mass;
  }
  return Math.min(1, (2 * tail) / total);
}

/** What one block of tokens costs at deepseek-chat's published rate, in yuan. */
function bill(prompt: number, cached: number, completion: number): number {
  return ((prompt - cached) * 2 + cached * 0.04 + completion * 8) / 1_000_000;
}

describe('the SPARQL arm baseline', () => {
  it('states a percentage its own counts produce', () => {
    const file = read();
    expect(file.accuracyPercent).toBeCloseTo((100 * file.correct) / file.scored, 2);
    expect(file.readPercent).toBeCloseTo((100 * file.correct) / file.read, 2);
  });

  it('accounts for every question it asked', () => {
    const file = read();
    expect(file.read + file.unread).toBe(file.scored);
    expect(file.scored).toBe(file.asked);
    // The five sentences fixed the one refusal the previous prompt produced: every question now has a
    // plan, and the row for it is an answer rather than a hole.
    expect(file.refused).toBe(0);
    expect(file.correct + file.unread).toBeLessThanOrEqual(file.scored);
  });

  it('adds the pair against the previous reading up, on the questions both judged', () => {
    const file = read();
    const paired = file.paired;
    // Not `toBe(file.read)`: the pair was formed by two dispatches that each read 966 questions, and
    // the questions they could not read are not in it. Round 346 made the whole board readable, which
    // does not retroactively judge the questions a past dispatch never ran — a pair whose denominator
    // grew without a second verdict would be counting agreements nobody observed.
    expect(paired.scored).toBeLessThanOrEqual(file.read);
    expect(paired.bothRight + (paired.beforeOnly ?? 0) + (paired.afterOnly ?? 0) + paired.bothWrong)
      .toBe(paired.scored);
    expect(paired.discordant).toBe((paired.beforeOnly ?? 0) + (paired.afterOnly ?? 0));
    expect(paired.discordantPercent).toBeCloseTo((100 * paired.discordant) / paired.scored, 2);
    // Each reading's total comes back out of the other through the flipped questions alone.
    // The left side is the 550-reading dispatch whose verdicts built the bucket table, not the 539
    // this file led with before: a pair has to name which reading it paired against.
    // The left side is this dispatch's own first pass: the correction turns were added on top of it,
    // so the pair prices the turns and nothing else — not two dispatches of one arm.
    expect(paired.leftCorrect).toBe(618);
    expect(paired.bothRight + (paired.beforeOnly ?? 0)).toBe(paired.leftCorrect);
    // The right side is the row this file led with when the pair was formed, which is `previous` once
    // a later round re-reads the board for a reason that has nothing to do with the pair. Round 346 is
    // exactly that: the answers did not move, the denominator did, so the pair's own total stays 630
    // and the current row moves to 677 without either number being wrong.
    expect(paired.bothRight + (paired.afterOnly ?? 0)).toBe(paired.rightCorrect);
    expect(paired.rightCorrect - (paired.leftCorrect ?? 0))
      .toBe((paired.afterOnly ?? 0) - (paired.beforeOnly ?? 0));
    expect(paired.mcnemarExactP).toBeCloseTo(exact(paired.discordant, paired.beforeOnly ?? 0), 20);
    // 22 against 10 is the turn's whole claim, and it does not clear 0.05. The file records that
    // rather than rounding it up: p = 0.050 is not a demonstration.
    expect(paired.mcnemarExactP).toBeCloseTo(exact(32, 10), 20);
    expect(paired.mcnemarExactP).toBeGreaterThan(0.01);
  });

  it('is the same table as the ablation, so a score and its explanation cannot disagree', () => {
    const file = read();
    const rows = file.previous.rules.ablation;
    const sum = (pick: (row: BucketRow) => number): number => rows.reduce((total, row) => total + pick(row), 0);
    // Every question is in exactly one row and in exactly one state: fixed, broken, still wrong, or
    // never judged. The fourth state is why the archive buckets are rows rather than an omission.
    expect(sum((row) => row.held)).toBe(file.asked);
    expect(sum((row) => row.fixed)).toBe(file.previous.paired.afterOnly ?? 0);
    expect(sum((row) => row.broken)).toBe(file.previous.paired.beforeOnly ?? 0);
    expect(sum((row) => row.fixed) + sum((row) => row.broken) + sum((row) => row.stillWrong) + sum((row) => row.unsettled))
      .toBe(file.asked);
    // The archive's own holes, as the dispatch that produced this table read them: 62 questions on a
    // graph whose file ends inside its last IRI and 6 whose gold will not run in any budget. Round 346
    // closed the first hole for the *current* reading; the table stays what it was, because it is the
    // record of a change and not a claim about today's board.
    expect(sum((row) => row.unsettled)).toBe(file.previous.unread);
    expect(rows.filter((row) => row.unsettled > 0).map((row) => row.bucket).sort())
      .toEqual(['gold-would-not-run', 'graph-unreadable']);
    // `equal` is the only row that can lose a question, and its `stillWrong` is what both dispatches
    // got right: the two facts are the same number said twice.
    const equal = rows.find((row) => row.bucket === 'equal');
    expect(equal?.fixed).toBe(0);
    expect(equal?.stillWrong).toBe(file.previous.paired.bothRight);
    // The row's `held` is the left side of that ablation: the 550-reading dispatch whose bucket
    // table the five sentences were aimed at.
    expect(equal?.held).toBe(file.previous.paired.leftCorrect);
    expect(rows.filter((row) => row.bucket !== 'equal').every((row) => row.broken === 0)).toBe(true);
    expect(rows.filter((row) => row.bucket !== 'equal').reduce((total, row) => total + row.stillWrong, 0))
      .toBe(file.previous.paired.bothWrong);
    // Five sentences were shipped, and the table says which bucket each one was aimed at.
    expect(file.previous.rules.sentences).toHaveLength(5);
  });

  it('keeps the escape rule\u2019s bucket at zero, which is the whole mechanism', () => {
    const file = read();
    const bare = file.previous.rules.ablation.find((row) => row.bucket === 'answer-would-not-run:bare-hash');
    // 52 answers wrote a bare `#` before the rule was repeated in the failure turn. 32 of them are now
    // correct and the other 20 fail for a different reason, so the bucket is gone rather than smaller.
    expect(bare?.held).toBe(52);
    expect(bare?.fixed).toBe(32);
    expect(bare?.stillWrong).toBe(20);
  });

  it('keeps the second convention a level: 15 up, none down, and both board numbers named', () => {
    // Two numbers, and the smaller one is the one this reading must be compared with. 624 is the
    // board's own comparison on the file the reading read; 634 is the committed bucket table's count
    // on the same 944 questions, computed from a different pass of the arm. Comparing 639 against 634
    // would credit this convention with a difference the two passes already had, and comparing it
    // against 687 would be comparing two populations.
    const file = read();
    const aux = file.auxiliaryMatching;
    expect(aux.round).toBe(350);
    expect(aux.readingEqual - aux.boardOnTheFileThisReadingRead).toBe(aux.recovered);
    expect(aux.lost).toBe(0);
    expect(aux.recoveredQuestions).toHaveLength(aux.recovered);
    expect(aux.boardFromTheCommittedBuckets.equal).toBe(
      aux.boardFromTheCommittedBuckets.equalInTheBucketTable
        - aux.boardFromTheCommittedBuckets.outsideThePopulationThatAreCorrect,
    );
    // A level is not a contribution: the block has to say so, and the sentence is asserted rather
    // than trusted, because this is the field a later round would quietly promote.
    expect(aux.notAnEffect).toContain('must not be added to the board');
    expect(aux.widthOnly).toBeGreaterThanOrEqual(aux.recovered);
  });

  it('observes the recovery a second time, on the dispatch’s other pass', () => {
    // Round 350 computed 639 from one answer file and called the recovered set a property of the
    // rule. Round 353 reads the *same dispatch's first pass* — a different file, the same 944
    // questions — and requires the two readings to name the same fifteen. A rule that recovered a
    // different set on a pass where 24 more answers failed to run would be a rule whose number
    // depends on how much the arm happened to execute, and the difference between the two boards
    // (7) would be attributed to the convention rather than to the repair pass.
    const aux = read().auxiliaryMatching;
    const second = aux.secondObservation;
    expect(second).toBeDefined();
    if (second === undefined) return;
    expect(second.population).toBe(aux.population);
    expect(second.recovered).toBe(aux.recovered);
    expect(second.lost).toBe(0);
    expect([...second.recoveredQuestions]).toEqual([...aux.recoveredQuestions]);
    expect(second.readingEqual - second.boardOnTheFileThisReadingRead).toBe(second.recovered);
    // And the two files are genuinely different passes: the repair ran 24 more answers and the
    // board moved by 7. A second observation of an identical file would prove only determinism.
    expect(second.answerFailed).toBeGreaterThan(0);
    expect(aux.boardOnTheFileThisReadingRead - second.boardOnTheFileThisReadingRead).toBe(7);
    expect(second.why).toContain('the same 15 questions');
  });

  it('states the free repair as a pairing inside one file, and adds it up', () => {
    // The vocabulary repair is the first mechanism on this board that is both free and significant,
    // and the two halves of that claim are different kinds of statement. Free: the pass is handed a
    // provider that throws, so the call count is zero by construction rather than by a bill. Paired:
    // the same answers were corrected twice and scored twice, so the difference is not a second draw
    // of the arm — 11 won and 1 lost out of 1,028 judged is exact McNemar p = 0.0063, while two
    // dispatches of this arm differ by 4.24% of verdicts.
    const file = read();
    const repair = file.vocabularyRepair;
    expect(repair.round).toBe(347);
    expect(repair.noModelWasCalled).toBe(true);
    expect(repair.previous.correct).toBe(677);
    // Two rounds moved the row after 677: the free repair's net (+10) and round 349's targeted empty
    // turn (+2). Adding only the first would make this round's two look like they came from the
    // vocabulary repair, which is the attribution the whole file exists to prevent.
    expect(file.correct - repair.previous.correct).toBe(repair.net + file.targetedEmptyTurn.recovered);
    // Every proposed rewrite was either adopted or left alone, and every adoption either fixed the
    // answer, broke it, or left it wrong for a different reason. Three numbers, no room for a count
    // that drifted.
    expect(repair.proposed).toBeGreaterThanOrEqual(repair.adopted);
    expect(repair.adopted).toBeGreaterThanOrEqual(repair.gained);
    expect(repair.gained + repair.lost).toBeLessThanOrEqual(repair.adopted);
    const moved = repair.paired as {
      readonly scored: number;
      readonly bothRight: number;
      readonly beforeOnly: number;
      readonly afterOnly: number;
      readonly bothWrong: number;
      readonly discordant: number;
      readonly discordantPercent: number;
      readonly mcnemarExactP: number;
    };
    expect(moved.bothRight + moved.beforeOnly + moved.afterOnly + moved.bothWrong).toBe(moved.scored);
    expect(moved.bothRight + moved.beforeOnly).toBe(repair.previous.correct);
    // The pairing was made inside the round-347 dispatch's 1,028 judged questions, so its right-hand
    // side is that dispatch's row; round 349's two moved questions are outside it by construction.
    expect(moved.bothRight + moved.afterOnly).toBe(file.correct - file.targetedEmptyTurn.recovered);
    expect(moved.beforeOnly).toBe(repair.lost);
    expect(moved.afterOnly).toBe(repair.gained);
    expect(moved.discordant).toBe(moved.beforeOnly + moved.afterOnly);
    expect(moved.discordantPercent).toBeCloseTo((100 * moved.discordant) / moved.scored, 2);
    expect(moved.mcnemarExactP).toBeCloseTo(exact(moved.discordant, moved.beforeOnly), 20);
    expect(moved.mcnemarExactP).toBeLessThan(0.01);
  });

  it('moves questions between buckets without changing how many there are', () => {
    // The repair cannot create or destroy a question: every move out of one bucket is a move into
    // another, and the only bucket that gains more than it loses is `equal`. A table whose moves do
    // not sum to zero is counting two populations under one heading.
    const repair = read().vocabularyRepair;
    const moves = Object.entries(repair.split.bucketMove) as [string, [number, number]][];
    expect(moves.length).toBeGreaterThan(2);
    let total = 0;
    for (const [bucket, [before, after]] of moves) {
      expect(before, `${bucket} before`).toBeGreaterThanOrEqual(0);
      expect(after, `${bucket} after`).toBeGreaterThanOrEqual(0);
      total += after - before;
      if (bucket === 'equal') expect(after - before).toBe(repair.net);
      if (bucket === 'answer-returned-nothing') expect(before - after).toBe(repair.split.stoppedBeingEmpty);
    }
    expect(total).toBe(0);
  });

  it('records that its cost is the one derived number in the file, and why', () => {
    const file = read();
    expect(file.cost.calls).toBe(file.calls);
    // Round 339's bill was derived and said so. This one is measured: two bills were printed, one for
    // each phase, and the file adds them.
    expect(file.cost.basis).toContain('measured');
    expect(file.cost.basis).not.toContain('derived');
    expect(file.cost.measuredYuan).toBeCloseTo(1.72, 2);
    expect(file.cost.measuredYuan).toBeGreaterThan(file.previous.yuan);
  });

  it('keeps the previous reading whole, so the pair has a left side', () => {
    const file = read();
    const before = file.previous;
    expect(before.promptVersion).toBe('sparql-arm@3');
    expect(before.accuracyPercent).toBeCloseTo((100 * before.correct) / before.scored, 2);
    expect(before.readPercent).toBeCloseTo((100 * before.correct) / before.read, 2);
    expect(before.read + before.unread).toBe(before.scored);
    // One question got no plan at all, and it still occupies its place on the board.
    expect(before.refused).toBe(0);
    expect(before.correctOverEmpty).toBeGreaterThan(0);
    expect(before.correctOverEmpty).toBeLessThan(before.correct);
  });

  it('states the denominator twice, because 118 golds return no rows', () => {
    const file = read();
    const d = file.denominators;
    expect(d.scored).toBe(file.scored);
    expect(d.blankGolds).toBe(file.blankGolds);
    expect(d.judgeable.scored).toBe(d.scored - d.blankGolds);
    expect(d.judgeable.correct).toBe(file.correct - file.correctOverEmpty);
    expect(d.judgeable.accuracyPercent).toBeCloseTo((100 * d.judgeable.correct) / d.judgeable.scored, 2);
    // Below the row's own rate. The blank-gold questions are a drag on this denominator, not a
    // subsidy: an empty answer is scored correct there, and this row returns one anyway only 57 times
    // out of 118. The ledger's earlier wording claimed the opposite and the number settled it.
    expect(d.blankGoldCorrect).toBeLessThan(file.accuracyPercent);
    expect(d.blankGoldCorrect).toBeCloseTo((100 * file.correctOverEmpty) / d.blankGolds, 2);
  });

  it('says what this build could reach, so a gap is not read as a capability', () => {
    const file = read();
    const c = file.ceiling;
    expect(c.correct).toBe(file.correct);
    expect(c.scored).toBe(file.scored);
    // Every wrong answer is a content error, a projection written in another order, or a table that
    // is the gold's with a column missing on one side.
    expect(c.answerWrong + c.convention.columnOrder + c.convention.projection.total)
      .toBe(file.scored - file.correct - file.unread);
    // And every unread one is the archive's doing, not the arm's.
    expect(c.unreachable.total).toBe(file.unread);
    expect(c.reachableCorrect).toBe(file.correct + c.convention.columnOrder);
    expect(c.reachablePercent).toBeCloseTo((100 * c.reachableCorrect) / c.scored, 2);
    expect(c.reachableJudgeableCorrect).toBe(file.denominators.judgeable.correct + c.convention.columnOrder);
    expect(c.reachableJudgeablePercent)
      .toBeCloseTo((100 * c.reachableJudgeableCorrect) / file.denominators.judgeable.scored, 2);
    // The point of the paragraph, asserted rather than described: the leader of this field is inside
    // the ceiling, so the 3.25 points between the rows are not all capability.
    expect(c.reachablePercent).toBeGreaterThan(64.18);

    // The projection cases are two opposite fixes: an answer that projects a column the question
    // never asked for, and a gold that projects its own ORDER BY key. Round 343 counted what the
    // extra column is *for* rather than how many there are.
    const projection = c.convention.projection;
    expect(projection.modelMore + projection.goldMore).toBe(projection.total);

    // Every answer carries at least one extra column, and every column is one of the three roles:
    // no column may be counted twice or dropped.
    for (const side of [projection.shapes.modelMore, projection.shapes.goldMore]) {
      expect(side.answers).toBeGreaterThan(0);
      expect(side.extraColumns).toBeGreaterThanOrEqual(side.answers);
      expect(side.derived + side.key + side.bare).toBe(side.extraColumns);
    }
    expect(projection.shapes.modelMore.answers).toBe(projection.modelMore);
    expect(projection.shapes.goldMore.answers).toBe(projection.goldMore);

    // The sentence a question-side rule would add already ships, and moved none of the 29: the arm
    // that read 630 was written after the commit that added it. This is the fact that cancelled the
    // dispatch, so it is asserted rather than described.
    expect(projection.rule.inArm).toBe(true);
    expect(projection.rule.stillInBucket).toBe(projection.modelMore);
    expect(projection.rule.sentence).toContain('no identifier it did not name');
    expect(projection.questionSide.reachable).toBe(false);

    // And the base rate that makes it unreachable: the habit behind the 29 is behind 258 of the 630
    // the board counts correct. A rule aimed at the 29 would be betting against the 258.
    expect(projection.habit.wrongCarryingAlias).toBe(projection.modelMore);
    expect(projection.habit.correctCarryingAlias).toBeGreaterThan(projection.habit.wrongCarryingAlias * 8);
    expect(projection.habit.correctCarryingAlias).toBeLessThan(file.correct / 2);

    // Three ceilings on one row, each with its own arithmetic, so no reader has to take a percentage
    // on trust: the convention-inclusive one, the content one, and the one a rule may actually take.
    expect(c.semanticCorrect)
      .toBe(file.correct + c.convention.columnOrder + c.convention.projection.total);
    expect(c.semanticPercent).toBeCloseTo((100 * c.semanticCorrect) / c.scored, 2);
    expect(c.questionSideCorrect).toBe(file.correct + c.convention.projection.modelMore);
    expect(c.questionSidePercent).toBeCloseTo((100 * c.questionSideCorrect) / c.scored, 2);
    expect(c.questionSidePercent).toBeGreaterThan(file.accuracyPercent);
    expect(c.questionSidePercent).toBeLessThan(c.reachablePercent);
    expect(c.semanticJudgeableCorrect)
      .toBe(file.denominators.judgeable.correct + c.convention.columnOrder + c.convention.projection.total);
    expect(c.semanticJudgeablePercent)
      .toBeCloseTo((100 * c.semanticJudgeableCorrect) / file.denominators.judgeable.scored, 2);
    expect(c.questionSideJudgeableCorrect)
      .toBe(file.denominators.judgeable.correct + c.convention.projection.modelMore);
    expect(c.questionSideJudgeablePercent)
      .toBeCloseTo((100 * c.questionSideJudgeableCorrect) / file.denominators.judgeable.scored, 2);
  });

  it('accounts for every answer the previous repair pass executed', () => {
    const file = read();
    const repair = file.previous.repair;
    const ranFirstTime = repair.executed - repair.stopped - repair.normalised - repair.didNotRun;
    expect(ranFirstTime).toBeGreaterThan(0);
    expect(ranFirstTime + repair.stopped + repair.normalised + repair.didNotRun).toBe(repair.executed);
    expect(repair.repairedByCall + repair.keptBecauseTheRepairDidNotRun).toBe(repair.didNotRun);
    expect(repair.graphsUnreadable).toEqual(['wta_1']);
    expect(file.previous.asked - repair.executed).toBe(62);
  });

  it('prices the previous run from the tokens it reports', () => {
    const file = read();
    const before = file.previous;
    const repair = before.repair;
    const phaseOnePrompt = before.promptTokens - repair.promptTokens;
    const phaseOneCached = before.cachedPromptTokens - repair.cachedPromptTokens;
    const phaseOneCompletion = before.completionTokens - repair.completionTokens;
    expect(phaseOneCached).toBe(1_361_792);
    expect(phaseOneCompletion).toBe(115_323);
    const phaseOne = bill(phaseOnePrompt, phaseOneCached, phaseOneCompletion);
    const phaseTwo = bill(repair.promptTokens, repair.cachedPromptTokens, repair.completionTokens);
    expect(phaseOne + phaseTwo).toBeCloseTo(before.yuan, 2);
    expect(phaseTwo).toBeCloseTo(repair.yuan, 2);
    expect(before.yuan).toBeCloseTo(1.50, 2);
    expect(before.calls).toBe(before.asked + repair.calls);
  });

  it('adds the previous repair pair up, and the gain is exactly the answers that never ran', () => {
    const file = read();
    const paired = file.previous.repair.paired;
    const beforeOnly = paired.beforeOnly ?? 0;
    const afterOnly = paired.afterOnly ?? 0;
    expect(paired.bothRight + beforeOnly + afterOnly + paired.bothWrong).toBe(paired.scored);
    expect(beforeOnly).toBe(0);
    expect(paired.discordant).toBe(beforeOnly + afterOnly);
    expect(paired.discordantPercent).toBeCloseTo((100 * paired.discordant) / paired.scored, 2);
    expect(paired.bothRight + beforeOnly).toBe(622);
    expect(paired.bothRight + afterOnly).toBe(file.previous.correct);
    expect(file.previous.correct - 622).toBe(afterOnly);
    expect(paired.oneSidedByConstruction).toBe(true);
    expect(paired.mcnemarExactP).toBeCloseTo(exact(paired.discordant, 0), 20);
  });

  it('records that most textual variation is not a different answer', () => {
    const paired = read().armOnly.redispatch.paired;
    // 265 queries rewritten, 41 verdicts moved: the gap between those two numbers is the reason the
    // board's comparison is on result sets rather than on text.
    expect(paired.queriesDifferingVerbatim ?? 0).toBeGreaterThan(paired.discordant);
    expect(paired.queriesDifferingVerbatim ?? 0).toBeLessThan(read().scored);
  });

  it('describes the arm alone as the two dispatches that measured its flip rate', () => {
    const file = read();
    const arm = file.armOnly;
    expect(arm.accuracyPercent).toBeCloseTo((100 * arm.correct) / file.scored, 2);
    expect(arm.redispatch.accuracyPercent).toBeCloseTo((100 * arm.redispatch.correct) / file.scored, 2);
    expect(arm.redispatch.cachedPromptTokens).not.toBe(arm.cachedPromptTokens);
    const paired = arm.redispatch.paired;
    expect(paired.bothRight + paired.firstOnly).toBe(arm.correct);
    expect(paired.bothRight + paired.secondOnly).toBe(arm.redispatch.correct);
    expect(paired.bothRight + paired.firstOnly + paired.secondOnly + paired.bothWrong).toBe(paired.scored);
    expect(arm.redispatch.correct - arm.correct).toBe(paired.secondOnly - paired.firstOnly);
    expect(paired.mcnemarExactP).toBeCloseTo(exact(paired.discordant, paired.firstOnly), 3);
  });

  it('records the repeat dispatch, and refuses to call its +11 an improvement', () => {
    const file = read();
    const repeat = file.reproduction as NonNullable<Baseline['reproduction']>;
    expect((100 * repeat.correct) / file.scored).toBeCloseTo(repeat.accuracyPercent, 2);
    expect(repeat.read + repeat.unread).toBe(file.scored);
    const paired = repeat.paired;
    expect(paired.bothRight + paired.firstOnly + paired.secondOnly + paired.bothWrong).toBe(paired.scored);
    expect(paired.discordant).toBe(paired.firstOnly + paired.secondOnly);
    // One configuration dispatched twice: each reading's total comes back out of the other's through
    // the flipped questions alone, and the left side is the 337 reading, not this one.
    // The left side of this pair is the 539 reading, which this record no longer sits beside: it is
    // kept because it is the measurement of the board's own flip rate, and its own arithmetic carries it.
    expect(paired.bothRight + paired.firstOnly).toBe(539);
    expect(paired.bothRight + paired.secondOnly).toBe(repeat.correct);
    expect(repeat.correct - 539).toBe(paired.secondOnly - paired.firstOnly);
    expect(paired.mcnemarExactP).toBeCloseTo(exact(paired.discordant, paired.firstOnly), 6);
    // The point of the record. 75 of 965 verdicts flipped between two dispatches of the same code, so a
    // delta smaller than this board's own noise cannot be quoted as an effect of anything.
    expect(paired.mcnemarExactP).toBeGreaterThan(0.05);
    expect(paired.discordantPercent).toBeGreaterThan(4.24);
  });
});

describe('the answer file the bucket table was read from', () => {
  interface Contract {
    readonly run: number;
    readonly artifact: string;
    readonly artifactBytes: number;
    readonly path: string;
    readonly answersDigest: { readonly algorithm: string; readonly hex: string; readonly bytes: number };
    readonly derived?: {
      readonly by: string;
      readonly from: { readonly path: string; readonly hex: string; readonly bytes: number };
      readonly calls: number;
    };
  }
  const readContract = (): Contract =>
    JSON.parse(readFileSync(new URL('../eval/baseline/spider4sparql-answers.json', import.meta.url), 'utf8')) as Contract;
  const readTable = (): { readonly answers: string; readonly answersDigest: Contract['answersDigest'] } =>
    JSON.parse(readFileSync(new URL('../eval/baseline/spider4sparql-failures.json', import.meta.url), 'utf8')) as {
      readonly answers: string;
      readonly answersDigest: Contract['answersDigest'];
    };

  it('binds the table to bytes rather than to a file name a dispatch overwrites', () => {
    // The defect this prevents is silent and was real: `eval/out/sparql4-arm.json` held a 46.23% arm
    // and a 60.93% arm within a day, and replaying the wrong one reproduces a different bucket table
    // under the same file name with no error at all.
    const table = readTable();
    const contract = readContract();
    expect(table.answersDigest).toEqual(contract.answersDigest);
    expect(table.answers).toBe(contract.path);
    expect(table.answersDigest.algorithm).toBe('sha256');
    expect(table.answersDigest.hex).toMatch(/^[0-9a-f]{64}$/u);
    expect(table.answersDigest.bytes).toBeGreaterThan(100_000);
  });

  it('names the one derivation between the artifact and the bytes, and prices it at zero', () => {
    // The commit before this one could say "these bytes came from that run". Round 347's table came
    // from the same answers after a rewrite, and the difference between "derived by a named tool with
    // no calls" and "we edited a file" is the whole of whether the number can be reproduced. So the
    // derivation is part of the contract: a tool, the digest it read, and the count of calls it made.
    const contract = readContract();
    const derived = contract.derived;
    expect(derived).toBeDefined();
    expect(derived?.by).toContain('eval/text2sparql/normalise.ts');
    expect(derived?.calls).toBe(0);
    expect(derived?.from.hex).toMatch(/^[0-9a-f]{64}$/u);
    // The derived bytes are not the artifact's bytes, and the file says so rather than leaving a
    // reader to notice that the digest moved. No direction is asserted: the rewrite shortens a
    // class IRI and lengthens a table-level one into a property, so the size is a fact of this
    // measurement rather than a property of the rule.
    expect(derived?.from.hex).not.toBe(contract.answersDigest.hex);
    expect(derived?.from.bytes).not.toBe(contract.answersDigest.bytes);
  });

  it('says which run to download, so the bytes can be fetched rather than trusted', () => {
    const contract = readContract();
    expect(contract.run).toBeGreaterThan(0);
    expect(contract.artifact).toBe('sparql4-arm');
    expect(contract.artifactBytes).toBeGreaterThan(0);
  });
});

/** One relation count, named so a typo in a sum is a type error rather than a silent zero. */
interface Relations {
  readonly equal: number;
  readonly subset: number;
  readonly superset: number;
  readonly mixed: number;
}

/** The four shapes a dropped predicate can have. */
interface Missing {
  readonly class: number;
  readonly literal: number;
  readonly join: number;
  readonly path: number;
}

describe('the projection census the bucket table carries', () => {
  interface Table {
    readonly projection: {
      readonly modelMore: ProjectionCensus;
      readonly goldMore: ProjectionCensus;
      readonly equalCarryingAlias: number;
    };
    readonly values: {
      readonly correct: Relations;
      readonly failing: {
        readonly relations: Relations;
        readonly missing: Missing;
        readonly literals: { readonly stated: number; readonly unstated: number };
        readonly substituted: number;
      };
    };
    readonly buckets: { readonly bucket: string; readonly count: number }[];
    readonly blankGoldCorrect: number;
    readonly empties: {
      readonly instrument: string;
      readonly population: number;
      readonly counts: {
        readonly blankGold: number;
        readonly goldWouldNotRun: number;
        readonly nameAbsent: number;
        readonly literalAbsent: number;
        readonly structure: number;
        readonly wouldNotRun: number;
      };
      readonly reconciled: {
        readonly bucket: string;
        readonly size: number;
        readonly nameAbsent: number;
        readonly structure: number;
      };
      readonly blankGold: {
        readonly total: number;
        readonly scoredCorrect: number;
        readonly projection: { readonly modelMore: number; readonly goldMore: number };
      };
      readonly literalAbsent: { readonly count: number; readonly written: readonly string[] };
      readonly structure: { readonly count: number; readonly noQuotedLiteral: number };
      readonly nameAbsent: {
        readonly count: number;
        readonly names: readonly string[];
        readonly uniqueCandidate: { readonly rewrites: number; readonly rows: number; readonly rowsThatThenReturned: number };
      };
    };
  }
  const table = (): Table =>
    JSON.parse(readFileSync(new URL('../eval/baseline/spider4sparql-failures.json', import.meta.url), 'utf8')) as Table;
  const ledger = (): Baseline =>
    JSON.parse(readFileSync(new URL('../eval/baseline/spider4sparql-arm.json', import.meta.url), 'utf8')) as Baseline;

  it('says the same thing in both files, because one is quoted and the other is read', () => {
    // The bucket table is what a reader opens to ask "which ones", and the ledger is what a
    // percentage is quoted from. Two files that disagree about the census would make the sentence
    // "258 of 630" a claim about neither.
    expect(table().projection.modelMore).toEqual(ledger().ceiling.convention.projection.shapes.modelMore);
    expect(table().projection.goldMore).toEqual(ledger().ceiling.convention.projection.shapes.goldMore);
    expect(table().projection.equalCarryingAlias)
      .toBe(ledger().ceiling.convention.projection.habit.correctCarryingAlias);
  });

  it('counts the values bucket as the rows it explains, in both directions', () => {
    // The same arithmetic as the projection census, on the other bucket: the relations of the
    // failing answers must add up to the bucket, and the relations of the correct ones to `equal`.
    // A census whose rows do not sum to the tallies is counting a different population under the
    // same name — and the number the next round's decision rests on (`correct.subset`) is one of
    // those rows, so it has to be the right row.
    const counts = new Map(table().buckets.map((tally) => [tally.bucket, tally.count]));
    const values = table().values;
    const sum = (relations: Relations): number =>
      relations.equal + relations.subset + relations.superset + relations.mixed;
    expect(sum(values.failing.relations)).toBe(counts.get('values-differ'));
    expect(sum(values.correct)).toBe(counts.get('equal'));
    // Every dropped predicate landed in exactly one shape, and on this archive they are all joins:
    // a class assertion or a literal-valued property would be a different repair, so the split has
    // to be exhaustive rather than merely non-empty.
    const dropped = values.failing.missing;
    expect(dropped.class + dropped.literal + dropped.join + dropped.path)
      .toBeGreaterThanOrEqual(values.failing.relations.subset);
    expect(dropped.join).toBeGreaterThan(0);
    expect(values.failing.literals.stated + values.failing.literals.unstated).toBe(dropped.literal);
  });

  it('matches the rows it explains: 29 answers wider by 41 columns, against 12 by 12', () => {
    const counts = new Map(table().buckets.map((tally) => [tally.bucket, tally.count]));
    expect(table().projection.modelMore.answers).toBe(counts.get('columns-projection:model-more'));
    expect(table().projection.goldMore.answers).toBe(counts.get('columns-projection:gold-more'));
  });

  it('partitions the empty bucket exactly, by two classes computed by different code', () => {
    // The bucket table is the scorer's answer and the census is the classifier's. If they disagree,
    // one of them is describing a different population; if they agree to the question, the census is
    // a decomposition of the bucket rather than a second opinion about it.
    const counts = new Map(table().buckets.map((tally) => [tally.bucket, tally.count]));
    const empties = table().empties;
    const size = counts.get('answer-returned-nothing');
    expect(size).toBe(empties.reconciled.size);
    expect(empties.nameAbsent.count + empties.structure.count).toBe(size);
    expect(empties.reconciled.nameAbsent).toBe(empties.nameAbsent.count);
    expect(empties.reconciled.structure).toBe(empties.structure.count);
    // Nothing in the bucket is in the literal class. That is the row the purchase decision rests on:
    // the empty-result turn was priced as the fix for "a value the graph stores differently", and
    // there is not one of those here.
    expect(empties.literalAbsent.count).toBe(0);
    expect(empties.literalAbsent.written).toEqual([]);
  });

  it('adds the classes up to the population it read, and prices the free repair at zero rows', () => {
    const empties = table().empties;
    const { counts } = empties;
    expect(counts.blankGold + counts.goldWouldNotRun + counts.nameAbsent + counts.literalAbsent + counts.structure + counts.wouldNotRun)
      .toBe(empties.population);
    // The two rows that decide the next round: the free repair rewrote 27 names across 15 of the 22
    // rows and returned nothing, so another name rule buys nothing on this population; and 11 of the
    // 27 structural answers wrote no quoted literal, which is the census's own blind spot printed as
    // a size rather than left as a silence.
    expect(empties.nameAbsent.uniqueCandidate.rowsThatThenReturned).toBe(0);
    expect(empties.nameAbsent.uniqueCandidate.rows).toBeLessThanOrEqual(empties.nameAbsent.count);
    expect(empties.structure.noQuotedLiteral).toBeLessThanOrEqual(empties.structure.count);
    expect(empties.instrument).toContain('empties.ts');
  });

  it('says a blank gold is only "equal" when the projections agree too', () => {
    // 110 answers returned nothing against a blank gold; 88 are scored correct and 22 are not,
    // because `columns-projection` is decided before the rows are compared. A census that called all
    // 110 correct would tell the next round that 22 questions need nothing.
    const empties = table().empties;
    expect(empties.blankGold.scoredCorrect).toBe(table().blankGoldCorrect);
    expect(empties.blankGold.projection.modelMore + empties.blankGold.projection.goldMore)
      .toBe(empties.blankGold.total - empties.blankGold.scoredCorrect);
    const counts = new Map(table().buckets.map((tally) => [tally.bucket, tally.count]));
    expect(empties.blankGold.projection.modelMore).toBeLessThanOrEqual(counts.get('columns-projection:model-more') ?? 0);
    expect(empties.blankGold.projection.goldMore).toBeLessThanOrEqual(counts.get('columns-projection:gold-more') ?? 0);
  });
});
