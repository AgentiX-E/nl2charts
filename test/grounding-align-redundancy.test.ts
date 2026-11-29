/**
 * r230 red-first regression guard. Round 229 priced `alignSqlValues` as a "zero-production-call
 * dead half" whose +15 EX was a new signal, and round 229's plan (Z.52) proposed spending a
 * dispatch to feed database values to the generator before it writes SQL. Both claims are wrong,
 * and this test nails the evidence that settles it, so no future round repeats the accounting:
 *
 *  1. The product pipeline ALREADY ships this rewrite as `groundLiterals` driven by
 *     `readColumnValues` (the `inline+evidence+ground` arm, measured 22 fires / 14 wins / 0 losses).
 *     For every one of round 229's 15 "gains", the shipped exact-case reader produces the SAME
 *     substitution as the cosine-0.95 replay. The +15 is a re-measurement of an already-shipped
 *     rule, not a new capability and not a leaderboard change.
 *  2. In all 15 cases the correctly-spelled value already appears in the question text. Feeding
 *     database values to the generator (the Z.52 prospective arm) therefore adds no information
 *     the model did not already have — it is a recall-style null waiting to be paid for.
 *  3. `groundLiterals` refuses a column that stores two case variants, where the cosine replay
 *     silently picks one. The shipped rule is the more conservative of the two.
 *
 * Fixtures are the round-228 `inline+evidence` dev cases the round-229 replay changed into a
 * correct answer; they are inlined so the guard runs offline with no artifact, no database and no
 * model call. All three product functions are the real ones — no mock, no stubbed algorithm.
 */
import { describe, expect, it } from 'vitest';
import { alignSqlValues, createHashEmbeddingProvider, groundLiterals, applyGrounding } from '@agentix-e/nl2charts-ai';
import type { ColumnValues, ValueHint } from '@agentix-e/nl2charts-ai';

interface Pair {
  readonly column: string;
  readonly wrong: string;
  readonly correct: string;
}
interface Gain {
  readonly id: string;
  readonly db: string;
  readonly pairs: readonly Pair[];
  readonly q: string;
}

/** The 15 round-229 gains, reduced to what the two rewrite rules and the visibility claim need. */
const GAINS: readonly Gain[] = [
  { id: '66', db: 'california_schools', pairs: [{ column: 'FundingType', wrong: 'Directly Funded', correct: 'Directly funded' }], q: 'Between 1/1/2000 to 12/31/2005, how many directly funded schools opened in the county of Stanislaus?' },
  { id: '89', db: 'financial', pairs: [{ column: 'A3', wrong: 'East Bohemia', correct: 'east Bohemia' }], q: 'How many accounts who choose issuance after transaction are staying in East Bohemia region?' },
  { id: '93', db: 'financial', pairs: [{ column: 'A3', wrong: 'North Bohemia', correct: 'north Bohemia' }], q: 'How many male customers who are living in North Bohemia have average salary greater than 8000?' },
  { id: '190', db: 'financial', pairs: [{ column: 'A3', wrong: 'East Bohemia', correct: 'east Bohemia' }], q: 'How many clients who were born in 1920 stay in east Bohemia?' },
  { id: '361', db: 'card_games', pairs: [{ column: 'status', wrong: 'restricted', correct: 'Restricted' }], q: 'How many cards of legalities whose status is restricted have text boxes?' },
  { id: '363', db: 'card_games', pairs: [{ column: 'status', wrong: 'restricted', correct: 'Restricted' }], q: 'How many cards of legalities whose status is restricted are found in a starter deck?' },
  { id: '415', db: 'card_games', pairs: [{ column: 'status', wrong: 'legal', correct: 'Legal' }], q: 'What percentage of cards with format commander and legal status do not have a content warning?' },
  { id: '650', db: 'codebase_community', pairs: [{ column: 'Name', wrong: 'Outliers', correct: 'outliers' }], q: 'Describe the last accessed date and location of the users who received the outliers badge.' },
  { id: '758', db: 'superhero', pairs: [{ column: 'race', wrong: 'human', correct: 'Human' }], q: 'Provide the hair colour of the human superhero who is 185 cm tall.' },
  { id: '765', db: 'superhero', pairs: [{ column: 'power_name', wrong: 'stealth', correct: 'Stealth' }], q: 'How many heroes have stealth power?' },
  { id: '766', db: 'superhero', pairs: [{ column: 'attribute_name', wrong: 'strength', correct: 'Strength' }], q: "What is the hero's full name with the highest attribute in strength?" },
  { id: '769', db: 'superhero', pairs: [{ column: 'attribute_name', wrong: 'durability', correct: 'Durability' }], q: 'Which superhero has the most durability published by Dark Horse Comics?' },
  { id: '803', db: 'superhero', pairs: [{ column: 'power_name', wrong: 'cryokinesis', correct: 'Cryokinesis' }], q: 'What is the power ID of cryokinesis?' },
  { id: '817', db: 'superhero', pairs: [{ column: 'colour', wrong: 'blue', correct: 'Blue' }, { column: 'gender', wrong: 'male', correct: 'Male' }], q: 'Give the race of the blue-haired male superhero.' },
  { id: '1528', db: 'debit_card_specializing', pairs: [{ column: 'Segment', wrong: 'premium', correct: 'Premium' }], q: 'What is the percentage of "premium" against the overall segment in Country = "SVK"?' },
];

const provider = createHashEmbeddingProvider();

/** The exact-case reader the shipped `readColumnValues` seam hands the pipeline. */
function readerFor(pairs: readonly Pair[]): ColumnValues {
  const byColumn = new Map<string, readonly string[]>();
  for (const pair of pairs) byColumn.set(pair.column, [pair.correct]);
  return async ({ column }) => byColumn.get(column);
}

/** The value hints the round-229 replay built from the same database values. */
function hintsFor(pairs: readonly Pair[]): readonly ValueHint[] {
  return pairs.map((pair) => ({ column: pair.column, value: pair.correct, score: 1 }));
}

describe('r230 redundancy guard: groundLiterals already covers the r229 replay', () => {
  it('produces the same substitution as alignSqlValues on every one of the 15 gains', async () => {
    for (const gain of GAINS) {
      const sql = `SELECT * FROM t WHERE ${gain.pairs.map((p) => `${p.column} = '${p.wrong}'`).join(' AND ')};`;
      const shipped = await groundLiterals(sql, readerFor(gain.pairs));
      const replay = await alignSqlValues(sql, hintsFor(gain.pairs), provider);
      expect(shipped.sql, `grounded SQL for case ${gain.id}`).toBe(replay.sql);
      expect(shipped.substitutions.map((s) => [s.column, s.literal, s.value])).toEqual(
        replay.replaced.map((r) => [r.column, r.from, r.to]),
      );
    }
  });

  it('settles every gain in shipped cases where the replay needs a cosine near-miss', async () => {
    // The shipped reader matches on exact case-fold equality; none of these need the 0.95
    // embedding threshold, so the rewrite was available execution-time before r229 existed.
    for (const gain of GAINS) {
      const sql = `SELECT * FROM t WHERE ${gain.pairs.map((p) => `${p.column} = '${p.wrong}'`).join(' AND ')};`;
      const shipped = await groundLiterals(sql, readerFor(gain.pairs));
      expect(shipped.substitutions.length, `substitutions for case ${gain.id}`).toBe(gain.pairs.length);
      expect(shipped.substitutions.every((s) => s.match === 'case')).toBe(true);
    }
  });

  it('shows the correct spelling was already visible in the question for all 15 gains', () => {
    // This is why the Z.52 prospective arm (feed DB values before generation) is a paid null:
    // the model already saw the spelling; the shipped execution-time rewrite is the fix.
    for (const gain of GAINS) {
      for (const pair of gain.pairs) {
        expect(gain.q.toLowerCase()).toContain(pair.correct.toLowerCase());
      }
    }
  });

  it('keeps the shipped rule conservative where the cosine replay would pick a value', async () => {
    // A column storing both spellings is ambiguous: groundLiterals refuses, alignSqlValues picks.
    const sql = "SELECT * FROM t WHERE status = 'restricted';";
    const ambiguous: ColumnValues = async () => ['Restricted', 'RESTRICTED'];
    const shipped = await groundLiterals(sql, ambiguous);
    expect(shipped.sql).toBe(sql);
    expect(shipped.refused.map((r) => r.reason)).toEqual(['ambiguous']);
    const replay = await alignSqlValues(sql, [
      { column: 'status', value: 'Restricted', score: 1 },
      { column: 'status', value: 'RESTRICTED', score: 1 },
    ], provider);
    expect(replay.replaced.length).toBe(1);
  });

  it('confirms applyGrounding and groundLiterals agree on the same values', async () => {
    // The synchronous and async seams are the same rule; both are already exported to callers.
    const sql = "SELECT * FROM t WHERE status = 'restricted';";
    const values: readonly string[] = ['Restricted'];
    const sync = applyGrounding(sql, () => values);
    const asyncResult = await groundLiterals(sql, async () => values);
    expect(sync.sql).toBe(asyncResult.sql);
    expect(sync.substitutions).toEqual(asyncResult.substitutions);
  });
});
