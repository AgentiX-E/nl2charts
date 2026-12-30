/**
 * The round-468 deterministic evidence-to-predicates preprocessor, exercised without a model.
 *
 * Every step the round-467 registration fixed is checked directly: clause splitting on ';' and
 * sentence-final '.' outside quotes, the keep rule (comparison, function or "refers to"),
 * case-insensitive schema resolution with optional table qualifier, literal extraction and
 * grounding with at most three stored spellings, the six-clause / 600-character caps and the
 * omission rules. Lookups are stubs here; the SQLite-backed lookup is tested in
 * `predicate-arm.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PREDICATE_CLAUSES,
  MAX_STORED_SPELLINGS,
  PREDICATE_BLOCK_LEAD,
  buildPredicateBlock,
  createSchemaIndex,
  isPredicateClause,
  resolveIdentifier,
  splitEvidenceClauses,
} from '../eval/bird/evidence-predicate.js';
import type { PredicateSchema, StoredLookup } from '../eval/bird/evidence-predicate.js';

const SCHEMA: PredicateSchema = {
  tables: [
    {
      name: 'cards',
      columns: [
        { name: 'name', type: 'string' },
        { name: 'score', type: 'number' },
        { name: 'tag', type: 'string' },
        { name: 'number', type: 'string' },
      ],
    },
    {
      name: 'sets',
      columns: [
        { name: 'name', type: 'string' },
        { name: 'code', type: 'string' },
      ],
    },
    {
      name: 'team',
      columns: [
        { name: 'age', type: 'integer' },
        { name: 'date', type: 'date' },
      ],
    },
  ],
};

function quietLookup(result: readonly string[] = []): ReturnType<typeof vi.fn<StoredLookup>> {
  return vi.fn<StoredLookup>(() => result);
}

function blockOf(evidence: string, lookup: StoredLookup = quietLookup(), options: { maxChars?: number; maxClauses?: number } = {}): Promise<string> {
  return buildPredicateBlock({ evidence, schema: SCHEMA, lookup, ...options });
}

describe('clause splitting and keep rule', () => {
  it('splits on semicolons and sentence-final periods outside quotes only', () => {
    expect(splitEvidenceClauses('first; second.')).toEqual(['first', 'second']);
    expect(splitEvidenceClauses('refers to drivers.dob; on 2014-01-01. price = 10.5; "a. b" refers to name = \'x; y\'')).toEqual([
      'refers to drivers.dob',
      'on 2014-01-01',
      'price = 10.5',
      '"a. b" refers to name = \'x; y\'',
    ]);
    expect(splitEvidenceClauses("name = 'O''Brien; Jr.' and more")).toEqual(["name = 'O''Brien; Jr.' and more"]);
    expect(splitEvidenceClauses('trailing clause')).toEqual(['trailing clause']);
    expect(splitEvidenceClauses('')).toEqual([]);
    expect(splitEvidenceClauses('  ;  ; ')).toEqual([]);
    expect(splitEvidenceClauses('quote "that""doubles; inside" then dot. next; end')).toEqual([
      'quote "that""doubles; inside" then dot',
      'next',
      'end',
    ]);
  });

  it('keeps only clauses that state a comparison, a function or refers-to', () => {
    expect(isPredicateClause('refers to name')).toBe(true);
    expect(isPredicateClause('cards refer to artist')).toBe(true);
    expect(isPredicateClause('Lewis Hamiltonrefers to the full name')).toBe(true);
    expect(isPredicateClause('name = \'Coldsnap\'')).toBe(true);
    expect(isPredicateClause('height > 180')).toBe(true);
    expect(isPredicateClause('date >= \'2014-01-01\'')).toBe(true);
    expect(isPredicateClause('date > = \'2014-01-01\'')).toBe(true);
    expect(isPredicateClause('id <> 4')).toBe(true);
    expect(isPredicateClause('id != 4')).toBe(true);
    expect(isPredicateClause('x IS NOT NULL')).toBe(true);
    expect(isPredicateClause('x is null')).toBe(true);
    expect(isPredicateClause('date LIKE \'2010-02-22%\'')).toBe(true);
    expect(isPredicateClause('date BETWEEN \'2014\' AND \'2015\'')).toBe(true);
    expect(isPredicateClause('name IN (1, 2)')).toBe(true);
    expect(isPredicateClause('best lap refers to MIN(time)')).toBe(true);
    expect(isPredicateClause('Average score = AVG(points)')).toBe(true);
    expect(isPredicateClause('Spain is a name of country')).toBe(false);
    expect(isPredicateClause('simple prose only')).toBe(false);
  });
});

describe('schema resolution', () => {
  it('resolves qualified and bare identifiers case-insensitively', () => {
    const index = createSchemaIndex(SCHEMA);
    expect(resolveIdentifier(index, 'Cards.Name')).toEqual([{ table: 'cards', column: 'name', type: 'string' }]);
    expect(resolveIdentifier(index, 'name')).toEqual([
      { table: 'cards', column: 'name', type: 'string' },
      { table: 'sets', column: 'name', type: 'string' },
    ]);
    expect(resolveIdentifier(index, 'TEAM.AGE')).toEqual([{ table: 'team', column: 'age', type: 'integer' }]);
    expect(resolveIdentifier(index, 'nope')).toEqual([]);
    expect(resolveIdentifier(index, 'cards.nope')).toEqual([]);
    expect(resolveIdentifier(index, 'nope.name')).toEqual([]);
    expect(resolveIdentifier(createSchemaIndex({ tables: [] }), 'name')).toEqual([]);
  });
});

describe('predicate block building', () => {
  it('returns an empty block for empty evidence or evidence without predicate fragments', async () => {
    const lookup = quietLookup();
    expect(await blockOf('', lookup)).toBe('');
    expect(await blockOf('simple prose only; another sentence.', lookup)).toBe('');
    expect(await blockOf('full name refers to name; best refers to MIN(score)', lookup)).toBe('');
    expect(lookup).not.toHaveBeenCalled();
    expect(PREDICATE_BLOCK_LEAD).toBe('Evidence-grounded predicates (values as stored in the database):');
    expect(MAX_PREDICATE_CLAUSES).toBe(6);
    expect(MAX_STORED_SPELLINGS).toBe(3);
  });

  it('grounds a quoted literal to its stored spelling across the resolved owners', async () => {
    const lookup = vi.fn<StoredLookup>((table, column) => {
      if (table === 'cards' && column === 'name') return ['Jim Pavelec'];
      return [];
    });
    const block = await blockOf("described by Jim Pavelec refers to name = 'jim pavelec'", lookup);
    expect(block).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.name, sets.name = 'Jim Pavelec'`);
    expect(lookup).toHaveBeenCalledWith('cards', 'name', 'jim pavelec');
    expect(lookup).toHaveBeenCalledWith('sets', 'name', 'jim pavelec');
  });

  it('reports numeric affinity and renders numeric literals unquoted without lookup', async () => {
    const lookup = quietLookup(['never']);
    expect(await blockOf('team.age >= 18', lookup)).toBe(`${PREDICATE_BLOCK_LEAD}\n- team.age (numeric) >= 18`);
    expect(await blockOf("team.age = '18'", lookup)).toBe(`${PREDICATE_BLOCK_LEAD}\n- team.age (numeric) = 18`);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('keeps the marker and still grounds a non-numeric literal on a numeric column', async () => {
    const lookup = quietLookup([]);
    expect(await blockOf("team.age = 'old'", lookup)).toBe(`${PREDICATE_BLOCK_LEAD}\n- team.age (numeric) = 'old'`);
    expect(lookup).toHaveBeenCalledWith('team', 'age', 'old');
  });

  it('renders a text column with a numeric literal grounded or raw', async () => {
    const miss = quietLookup([]);
    expect(await blockOf('cards.number = 4', miss)).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.number = 4`);
    const hit = quietLookup(['004']);
    expect(await blockOf('cards.number = 4', hit)).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.number = '004'`);
  });

  it('caps stored spellings at three, dedupes, and joins alternatives with a pipe', async () => {
    const lookup = vi.fn<StoredLookup>((table) => (table === 'cards' ? ['A', 'B'] : ['B', 'C', 'D', 'E']));
    const block = await blockOf("x refers to name = 'a'", lookup);
    expect(block).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.name, sets.name = 'A' | 'B' | 'C'`);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('accepts a synchronous lookup and falls back to the original literal when nothing grounds', async () => {
    const lookup: StoredLookup = () => ['Normal'];
    expect(await blockOf("class refers to code = 'normal'", lookup)).toBe(`${PREDICATE_BLOCK_LEAD}\n- sets.code = 'Normal'`);
    expect(await blockOf("name = 'Coldsnap'", () => [])).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.name, sets.name = 'Coldsnap'`);
    expect(await blockOf('cards.name = "O\'Brien"', () => [])).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.name = 'O''Brien'`);
  });

  it('emits IS NULL and IS NOT NULL fragments without lookup', async () => {
    const lookup = quietLookup();
    const block = await blockOf('cards.tag is not null; cards.score is null', lookup);
    expect(block).toBe(`${PREDICATE_BLOCK_LEAD}\n- cards.tag IS NOT NULL\n- cards.score (numeric) IS NULL`);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('supports BETWEEN with two grounded literals', async () => {
    const lookup = vi.fn<StoredLookup>((_table, _column, literal) =>
      literal === '2014-01-01' ? ['2014-01-01 00:00:00'] : [],
    );
    const block = await blockOf("date range refers to team.date between '2014-01-01' and '2014-01-31'", lookup);
    expect(block).toBe(
      `${PREDICATE_BLOCK_LEAD}\n- team.date BETWEEN '2014-01-01 00:00:00' AND '2014-01-31'`,
    );
  });

  it('normalizes spaced operators and joins several fragments of one clause with AND', async () => {
    const block = await blockOf('range refers to score > 10 and score < = 20; bounds refers to team.date > = \'2014-01-01\'', quietLookup());
    expect(block).toBe(
      `${PREDICATE_BLOCK_LEAD}\n- cards.score (numeric) > 10 AND cards.score (numeric) <= 20` +
        "\n- team.date >= '2014-01-01'",
    );
  });

  it('drops clauses whose identifiers do not resolve and keeps resolved fragments of the same clause', async () => {
    expect(await blockOf('below 100 on EDHRec refers to edhrec < 100', quietLookup())).toBe('');
    const block = await blockOf('mixed refers to nope = 1 AND team.age > 5; year(dob) = 1970', quietLookup());
    expect(block).toBe(`${PREDICATE_BLOCK_LEAD}\n- team.age (numeric) > 5`);
  });

  it('handles LIKE wildcards by grounding the literal value and its tokens', async () => {
    const lookup = vi.fn<StoredLookup>(() => ['2014-02-22 00:00:00']);
    const block = await blockOf("on refers to team.date LIKE '2014-02-22%'", lookup);
    expect(lookup).toHaveBeenCalledWith('team', 'date', '2014-02-22%');
    expect(block).toBe(`${PREDICATE_BLOCK_LEAD}\n- team.date LIKE '2014-02-22 00:00:00'`);
  });

  it('dedupes identical lines and caps the number of clauses', async () => {
    const lines: string[] = [];
    for (let index = 1; index <= 8; index += 1) lines.push(`rule refers to team.age = ${String(index)}`);
    const block = await blockOf(`${lines.slice(0, 7).join('; ')}; rule refers to team.age = 1`, quietLookup());
    expect(block.split('\n')).toHaveLength(1 + 6);
    expect(block).not.toContain('- team.age (numeric) = 7');
    const capped = await blockOf(lines.join('; '), quietLookup(), { maxClauses: 2 });
    expect(capped.split('\n')).toHaveLength(1 + 2);
    expect(capped).toContain('- team.age (numeric) = 2');
  });

  it('honours the character cap by skipping lines that would overflow', async () => {
    const long = "a refers to name = 'A very long stored value that will not fit'";
    const short = 'b refers to team.age = 3';
    const headerOnly = `${PREDICATE_BLOCK_LEAD}\n- team.age (numeric) = 3`.length;
    const block = await blockOf(`${long}; ${short}`, quietLookup(), { maxChars: headerOnly });
    expect(block).toBe(`${PREDICATE_BLOCK_LEAD}\n- team.age (numeric) = 3`);
    expect(await blockOf(short, quietLookup(), { maxChars: 10 })).toBe('');
  });

  it('keeps the default block under the registered 600-character cap', async () => {
    const clauses = Array.from({ length: 8 }, (_, index) =>
      `rule ${String(index)} refers to cards.name = 'Some Long Stored Card Name Number ${String(index)}'`,
    );
    const block = await blockOf(clauses.join('; '), quietLookup(['Some Long Stored Card Name Number 0']));
    expect(block.length).toBeLessThanOrEqual(600);
    expect(block.split('\n').length).toBeLessThanOrEqual(1 + MAX_PREDICATE_CLAUSES);
  });
});
