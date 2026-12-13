import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PINNING,
  TIERS,
  describeReading,
  goldColumnsOf,
  main,
  parseArgs,
  pinnedUnder,
  readCardBudget,
} from '../eval/bird/card-budget.js';
import type { CardField } from '../packages/ai/src/context-budget.js';

/**
 * The instrument that prices a token budget on the schemas this repository sends.
 *
 * The numbers it produces are quoted in `docs/benchmarks.md`, so the tests here are about the two
 * ways such a reading goes wrong: a fixture that does not reach the branch (and therefore reports a
 * confident zero), and a metric that measures something other than what its name says.
 */

function field(index: number, table: string, column: string, weight = 1): CardField {
  return { table, column, index, text: `(${column}, text. a column.)`, weight };
}

const QUESTION = {
  question_id: 1,
  db_id: 'shop',
  question: 'How many singers are there?',
  evidence: '',
  SQL: 'SELECT count(*) FROM singer',
  difficulty: 'simple' as const,
};

describe('goldColumnsOf', () => {
  it('reads a qualified reference as a table and a column', () => {
    const gold = goldColumnsOf({ ...QUESTION, SQL: 'SELECT T1.Name FROM singer AS T1' });
    expect([...gold.qualified]).toEqual(['singer\u0000name']);
  });

  it('reads a bare column so a single-table statement is not an empty set', () => {
    const gold = goldColumnsOf({ ...QUESTION, SQL: 'SELECT count(*) FROM singer WHERE Age > 3' });
    expect([...gold.bare]).toContain('age');
  });

  it('folds the case the corpus writes and the case a card shows', () => {
    const gold = goldColumnsOf({ ...QUESTION, SQL: 'SELECT T1.Singer_ID FROM singer AS T1' });
    expect([...gold.qualified]).toEqual(['singer\u0000singerid']);
  });

  it('pins nothing for a statement that names no column, rather than guessing one', () => {
    const FIELDS = [field(0, 'singer', 'Singer_ID'), field(1, 'singer', 'Name')];
    const out = pinnedUnder('oracle', FIELDS, { ...QUESTION, SQL: 'SELECT count(*) FROM singer' });
    expect(out.filter((entry) => entry.required === true)).toEqual([]);
  });
});

describe('pinnedUnder', () => {
  const FIELDS = [field(0, 'singer', 'Singer_ID'), field(1, 'singer', 'Name'), field(2, 'singer', 'Age')];

  it('leaves every field unpinned under the none mode', () => {
    const out = pinnedUnder('none', FIELDS, QUESTION);
    expect(out.every((entry) => entry.required === undefined)).toBe(true);
  });

  it('pins the columns the gold statement names', () => {
    const out = pinnedUnder('oracle', FIELDS, { ...QUESTION, SQL: 'SELECT T1.Name FROM singer AS T1' });
    expect(out.filter((entry) => entry.required === true).map((entry) => entry.index)).toEqual([1]);
  });

  it('pins the columns the question spells out, folded on both sides', () => {
    // The question says "singers", the column says `Singer_ID`: neither folds onto the other, and a
    // match that pretended otherwise would pin a column the question did not name.
    const out = pinnedUnder('question', FIELDS, QUESTION);
    expect(out.filter((entry) => entry.required === true)).toEqual([]);
    const named = pinnedUnder('question', FIELDS, { ...QUESTION, question: 'what is the age?' });
    expect(named.filter((entry) => entry.required === true).map((entry) => entry.index)).toEqual([2]);
  });

  it('keeps the weights it was given, so pinning and weighting stay two facts', () => {
    const out = pinnedUnder('oracle', FIELDS, { ...QUESTION, SQL: 'SELECT T1.Name FROM singer AS T1' });
    expect(out[1]?.weight).toBe(1);
  });
});

describe('parseArgs', () => {
  it('falls back to the corpus this repository caches', () => {
    const options = parseArgs([]);
    expect(options.tables).toContain('dev_tables.json');
    expect(options.questions).toContain('mini_dev_sqlite.json');
    expect(options.out).toContain('bird-card-budget.json');
  });

  it('takes every path from the command line, so a reading can be taken on another corpus', () => {
    const options = parseArgs(['--tables', 'a.json', '--questions', 'b.json', '--descriptions', 'c', '--out', 'd.json']);
    expect(options).toEqual({ tables: 'a.json', questions: 'b.json', descriptions: 'c', out: 'd.json' });
  });

  it('ignores a flag with no value rather than reading the next flag as one', () => {
    expect(parseArgs(['--tables']).tables).toContain('dev_tables.json');
  });
});

describe('readCardBudget over a corpus on disk', () => {
  /** Two tables, four columns, two questions: small enough to check by hand, real enough to load. */
  function corpus(): { tables: string; questions: string; descriptions: string; out: string } {
    const root = mkdtempSync(join(tmpdir(), 'card-budget-'));
    const tables = join(root, 'dev_tables.json');
    writeFileSync(tables, JSON.stringify([
      {
        db_id: 'shop',
        table_names: ['singer', 'concert'],
        table_names_original: ['singer', 'concert'],
        column_names: [[-1, '*'], [0, 'Singer_ID'], [0, 'Name'], [1, 'concert_id'], [1, 'Year']],
        column_names_original: [[-1, '*'], [0, 'Singer_ID'], [0, 'Name'], [1, 'concert_id'], [1, 'Year']],
        column_types: ['text', 'INTEGER', 'text', 'INTEGER', 'INTEGER'],
        primary_keys: [1],
        foreign_keys: [[1, 3]],
      },
    ]));
    const questions = join(root, 'mini_dev_sqlite.json');
    writeFileSync(questions, JSON.stringify([
      { ...QUESTION, question_id: 1, SQL: 'SELECT T1.Name FROM singer AS T1' },
      { ...QUESTION, question_id: 2, SQL: 'SELECT T2.Year FROM concert AS T2' },
    ]));
    const directory = join(root, 'dev_databases', 'shop', 'database_description');
    mkdirSync(directory, { recursive: true });
    // Descriptions long enough that a 200-token budget is binding: with four short columns every
    // tier fits everything, and a test that passes because nothing was trimmed measures nothing.
    // Roughly a hundred tokens a column: one column fits a 200-token tier, all four fit an
    // 800-token one, which is the spread this test needs to see a policy make a difference.
    const prose = 'a description long enough to cost a real number of tokens, which is what a schema card on this corpus actually carries '.repeat(4).trim();
    writeFileSync(join(directory, 'singer.csv'), `original_column_name,column_description,value_description\nSinger_ID,${prose},\nName,${prose},\n`);
    writeFileSync(join(directory, 'concert.csv'), `original_column_name,column_description,value_description\nconcert_id,${prose},\nYear,${prose},\n`);
    return { tables, questions, descriptions: join(root, 'dev_databases'), out: join(root, 'out.json') };
  }

  it('counts the databases, the columns and the questions it read', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    expect(reading.databases).toBe(1);
    expect(reading.columns).toBe(4);
    expect(reading.questions).toBe(2);
    expect(reading.tiers.length).toBe(TIERS.length * PINNING.length);
  });

  it('reports one row per tier per pinning mode, in that order', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    expect(reading.tiers.map((row) => `${row.pinning}:${row.tier}`)).toEqual([
      'oracle:200', 'oracle:400', 'oracle:800',
      'question:200', 'question:400', 'question:800',
      'none:200', 'none:400', 'none:800',
    ]);
  });

  it('keeps every column at a tier nothing can exhaust', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    const wide = reading.tiers.find((row) => row.pinning === 'none' && row.tier === 800);
    expect(wide?.positional).toBe(1);
    expect(wide?.weighted).toBe(1);
    expect(wide?.deltaPp).toBe(0);
  });

  it('shows a gold column at 100% only when that column was pinned', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    const oracle = reading.tiers.find((row) => row.pinning === 'oracle' && row.tier === 200);
    const none = reading.tiers.find((row) => row.pinning === 'none' && row.tier === 200);
    // Pinning is the oracle's own definition, so 100% there is a wiring check rather than a result;
    // with no pinning the same metric has to fall below it, or nothing was measured.
    expect(oracle?.oracleGold).toBe(1);
    expect(none?.oracleGold).toBe(1);
    expect(none?.positionalGold).toBeLessThan(1);
  });

  it('counts the fields it pinned, by mode', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    // Counted once per question rather than once per question per tier: the same pin under three
    // tiers is one pin, and a counter that added it three times would make a corpus look richer.
    expect(reading.pinnedByMode.oracle).toBe(2);
    expect(reading.pinnedByMode.question).toBe(0);
    expect(reading.pinnedByMode.none).toBe(0);
  });

  it('lists the fields per database widest first, because that is the database the budget hurts', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    expect(reading.fieldsPerDatabase).toEqual([{ db: 'shop', columns: 4, tokens: expect.any(Number) }]);
  });

  it('says in the artifact what the reading is not, so a reader cannot quote it as accuracy', () => {
    const reading = readCardBudget(parseArgs(Object.entries(corpus()).flatMap(([key, value]) => [`--${key}`, value])));
    expect(reading.notAnEffect).toContain('not an accuracy');
    expect(reading.notAnEffect).toContain('paired run');
  });

  it('counts the questions the two policies answered differently, which is where the lever is', () => {
    // A fixture for the counting branch rather than for a BIRD schema: the corpus caps a description
    // at 180 characters, so every field on it is about the same size and the two policies differ in
    // *which* columns they keep but rarely in *how many*. One long column name makes the positional
    // policy stop where the weighted one skips, which is the shape the branch counts. On the real
    // corpus the two policies disagree on 374 of 500 questions at the 200-token tier.
    const root = mkdtempSync(join(tmpdir(), 'card-budget-wide-'));
    const longName = `verylong${'x'.repeat(690)}`;
    writeFileSync(join(root, 'dev_tables.json'), JSON.stringify([{
      db_id: 'wide',
      table_names: ['t'],
      table_names_original: ['t'],
      column_names: [[-1, '*'], [0, longName], [0, 't_id'], [0, 'Tag'], [0, 'Note']],
      column_names_original: [[-1, '*'], [0, longName], [0, 't_id'], [0, 'Tag'], [0, 'Note']],
      column_types: ['text', 'text', 'INTEGER', 'text', 'text'],
      primary_keys: [2],
      foreign_keys: [],
    }]));
    writeFileSync(join(root, 'q.json'), JSON.stringify([{ ...QUESTION, db_id: 'wide', SQL: `SELECT T1.\`${longName}\` FROM t AS T1` }]));
    const directory = join(root, 'd', 'wide', 'database_description');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 't.csv'), `original_column_name,column_description,value_description\n${longName},a column,\nt_id,identifier,\nTag,a tag,\nNote,a note,\n`);
    const reading = readCardBudget(parseArgs([
      '--tables', join(root, 'dev_tables.json'),
      '--questions', join(root, 'q.json'),
      '--descriptions', join(root, 'd'),
      '--out', join(root, 'out.json'),
    ]));
    const tight = reading.tiers.find((row) => row.pinning === 'none' && row.tier === 200);
    expect(tight?.questions).toBe(1);
    expect(tight?.positional).toBeLessThan(tight?.weighted ?? 0);
  });

  it('skips a question whose database is not in the table file, rather than counting it as zero', () => {
    const paths = corpus();
    writeFileSync(paths.questions, JSON.stringify([{ ...QUESTION, db_id: 'missing' }]));
    const reading = readCardBudget(parseArgs(Object.entries(paths).flatMap(([key, value]) => [`--${key}`, value])));
    // The question is read but not measured, so every aggregate is over an empty population — and
    // the guard is that the aggregates are zero rather than NaN.
    expect(reading.questions).toBe(1);
    expect(reading.tiers.every((row) => Number.isFinite(row.positional) && row.positional === 0)).toBe(true);
  });
});

describe('main', () => {
  it('writes the ledger it read, and exits zero', async () => {
    // The program is the deliverable, not the function: a runner that computes a reading and writes
    // no artifact is the failure round 314 shipped when `if-no-files-found: warn` hid it.
    const root = mkdtempSync(join(tmpdir(), 'card-budget-main-'));
    const out = join(root, 'nested', 'ledger.json');
    const paths = { tables: join(root, 'dev_tables.json'), questions: join(root, 'q.json'), descriptions: join(root, 'd') };
    writeFileSync(paths.tables, JSON.stringify([{
      db_id: 'shop',
      table_names: ['singer'],
      table_names_original: ['singer'],
      column_names: [[-1, '*'], [0, 'Name']],
      column_names_original: [[-1, '*'], [0, 'Name']],
      column_types: ['text', 'text'],
      primary_keys: [1],
      foreign_keys: [],
    }]));
    writeFileSync(paths.questions, JSON.stringify([{ ...QUESTION }]));
    mkdirSync(join(root, 'd', 'shop', 'database_description'), { recursive: true });
    writeFileSync(join(root, 'd', 'shop', 'database_description', 'singer.csv'), 'original_column_name,column_description,value_description\nName,the singer,\n');
    const argv = ['--tables', paths.tables, '--questions', paths.questions, '--descriptions', paths.descriptions, '--out', out];
    const code = await main(argv);
    expect(code).toBe(0);
    expect(existsSync(out)).toBe(true);
    const written = JSON.parse(readFileSync(out, 'utf8'));
    expect(written.databases).toBe(1);
    expect(written.tiers.length).toBe(TIERS.length * PINNING.length);
  });
});

describe('describeReading', () => {
  const READING = {
    corpus: 'BIRD Mini-Dev',
    split: 'minidev',
    databases: 1,
    columns: 4,
    questions: 2,
    tiers: [{
      tier: 400,
      pinning: 'none' as const,
      positional: 0.405,
      weighted: 0.445,
      oracleWeighted: 0.42,
      positionalGold: 0.5,
      weightedGold: 0.59,
      oracleGold: 1,
      deltaPp: 4,
      questions: 2,
      tokensPositional: 375,
      tokensWeighted: 387,
    }],
    fieldsPerDatabase: [],
    pinnedByMode: { oracle: 0, question: 0, none: 0 },
    notAnEffect: 'x',
  };

  it('prints one block per pinning mode, including the modes with no rows', () => {
    const lines = describeReading(READING);
    expect(lines.filter((line) => line.startsWith('pinned='))).toEqual(['pinned=oracle', 'pinned=question', 'pinned=none']);
  });

  it('prints a signed delta, so a policy that lost cannot read as one that won', () => {
    const lines = describeReading({ ...READING, tiers: [{ ...READING.tiers[0]!, deltaPp: -2.5 }] });
    expect(lines.join('\n')).toContain('-2.50pp');
  });

  it('ends on the sentence that says what the number is not', () => {
    expect(describeReading(READING).at(-1)).toBe('x');
  });
});
