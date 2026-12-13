import { describe, expect, it } from 'vitest';
import { renderMacSqlCard } from '@agentix-e/nl2charts-ai';
import type { SchemaTable } from '@agentix-e/nl2charts-ai';
import {
  CARD_POLICIES,
  cardFieldsOf,
  columnLine,
  comparePolicies,
  estimateTokens,
  fold,
  isKeyColumn,
  trimToBudget,
} from '../packages/ai/src/context-budget.js';
import type { CardField } from '../packages/ai/src/context-budget.js';

/**
 * The budget that decides what a card keeps, tested where it can be wrong.
 *
 * Every case below is a shape a real schema has produced, not a shape invented to make a branch
 * reachable: the two policies are compared on the fields a schema loader gives them, the header is
 * charged as a shared cost because that is what the card sends, and the `required` class exists
 * because a question that spells a column out cannot be answered from a card that dropped it.
 */

function field(index: number, table: string, text: string, weight = 1, required = false): CardField {
  // The column name is carried, not parsed back out of `text`: a helper that recovered it from the
  // line would make these tests agree with the defect the interface exists to prevent.
  return { table, column: `c${index}`, index, text, weight, ...(required ? { required: true } : {}) };
}

describe('estimateTokens', () => {
  it('prices an empty string at zero, because no provider bills a token for it', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('prices a single character at one, because no tokenizer charges a twelfth', () => {
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens(' ')).toBe(1);
  });

  it('prices Latin text at about 3.5 characters per token', () => {
    // 35 characters: 35 * 0.28 = 9.8, rounded up to 10.
    const latin = 'a'.repeat(35);
    expect(estimateTokens(latin)).toBe(10);
    // Twice the text is about twice the tokens, which is the property a budget needs.
    expect(estimateTokens('a'.repeat(70))).toBe(20);
  });

  it('prices a CJK character at one token, not at a quarter of one', () => {
    // The defect this case exists for: `text.length / 4` prices ten Chinese characters at three
    // tokens, and a card that is mostly Chinese then sends a prompt 2.7x over the budget it thought
    // it had. The estimator has to be wrong in the cheap direction, never in the expensive one.
    expect(estimateTokens('员工姓名')).toBe(4);
    expect(estimateTokens('四'.repeat(20))).toBe(20);
    expect(estimateTokens('四'.repeat(20))).toBeGreaterThan(estimateTokens('a'.repeat(20)) * 2);
  });

  it('counts a mixed string as the sum of its runs', () => {
    // 1 CJK (1) + 7 Latin (1.96) = 2.96 -> 3.
    expect(estimateTokens('表singer')).toBe(3);
  });

  it('counts kana, hangul and bopomofo as CJK, because they tokenize the same way', () => {
    expect(estimateTokens('ひらがな')).toBe(4);
    expect(estimateTokens('한국어')).toBe(3);
    expect(estimateTokens('ㄅㄆㄇ')).toBe(3);
  });
});

describe('fold', () => {
  it('folds a column name and a question token onto the same string', () => {
    expect(fold('Singer_ID')).toBe('singerid');
    expect(fold('singer id')).toBe('singerid');
    expect(fold('singerid')).toBe('singerid');
    expect(fold('  -- ')).toBe('');
  });
});

describe('isKeyColumn', () => {
  it('calls the column named id a key', () => {
    expect(isKeyColumn('id', [])).toBe(true);
    expect(isKeyColumn('ID', [])).toBe(true);
  });

  it('calls a suffixed _id column a key', () => {
    expect(isKeyColumn('Singer_ID', [])).toBe(true);
    expect(isKeyColumn('singer_id', [])).toBe(true);
  });

  it('calls a column a key when a join hint names it', () => {
    const hints = ['singer.Singer_ID = concert.Singer_ID'];
    expect(isKeyColumn('Singer_ID', hints)).toBe(true);
    // The tail is what is compared: the hint's own table name never becomes a key.
    expect(isKeyColumn('singer', hints)).toBe(false);
  });

  it('does not call an ordinary column a key', () => {
    expect(isKeyColumn('name', [])).toBe(false);
    expect(isKeyColumn('country', [])).toBe(false);
    // A name that merely ends in the letters "id" is not an identifier: `paid` and `void` are data.
    expect(isKeyColumn('paid', [])).toBe(false);
  });

  it('ignores a hint with no dot, rather than matching its whole text', () => {
    expect(isKeyColumn('singer', ['singer'])).toBe(true);
    expect(isKeyColumn('something else', ['singer'])).toBe(false);
  });
});

describe('columnLine', () => {
  const COLUMN = { name: 'Name', type: 'text', comment: 'the singer' };

  it('writes the line the card writes', () => {
    expect(columnLine(COLUMN)).toBe('(Name, text. the singer.)');
  });

  it('drops the description when the caller turned descriptions off', () => {
    expect(columnLine(COLUMN, { descriptions: false })).toBe('(Name, text.)');
  });

  it('appends value examples after the description, and only when asked', () => {
    const withSamples = { ...COLUMN, samples: ['Joe', 'Rose'] };
    expect(columnLine(withSamples, { samples: true })).toBe('(Name, text. the singer. Value examples: [Joe, Rose].)');
    expect(columnLine(withSamples)).toBe('(Name, text. the singer.)');
  });

  it('adds no second stop to a description that already has one', () => {
    expect(columnLine({ name: 'a', type: 'text', comment: 'already stopped.' })).toBe('(a, text. already stopped.)');
  });

  it('treats a question mark and an exclamation mark as stops', () => {
    // The shipped check was `endsWith('.')`, which turned a description ending in `?` into `?.`.
    // Zero of the 799 Mini-Dev descriptions end in either, so this is a no-op on every card this
    // repository has measured — and the intent was already written in the docstring, which is the
    // definition of a code/comment mismatch rather than a design choice.
    expect(columnLine({ name: 'a', type: 'text', comment: 'is it?' })).toBe('(a, text. is it?)');
    expect(columnLine({ name: 'a', type: 'text', comment: 'look!' })).toBe('(a, text. look!)');
  });

  it('trims the padding a loader leaves on a description', () => {
    expect(columnLine({ name: 'a', type: 'text', comment: '  padded  ' })).toBe('(a, text. padded.)');
  });

  it('skips a description that is only whitespace', () => {
    expect(columnLine({ name: 'a', type: 'text', comment: '   ' })).toBe('(a, text.)');
  });

  it('writes a column with no description and no samples as its name and type alone', () => {
    expect(columnLine({ name: 'id', type: 'INTEGER' })).toBe('(id, INTEGER.)');
  });
});

describe('cardFieldsOf', () => {
  const SCHEMA: SchemaTable[] = [
    {
      table: 'singer',
      columns: [{ name: 'Singer_ID', type: 'INTEGER' }, { name: 'Name', type: 'text' }],
      foreignKeys: [],
    },
    { table: 'concert', columns: [{ name: 'concert_id', type: 'INTEGER' }, { name: 'Year', type: 'INTEGER' }] },
  ];

  it('numbers the fields in card order across tables', () => {
    expect(cardFieldsOf(SCHEMA).map((entry) => entry.index)).toEqual([0, 1, 2, 3]);
  });

  it('weighs a key above an ordinary column and leaves the rest flat', () => {
    const weights = cardFieldsOf(SCHEMA).map((entry) => entry.weight);
    expect(weights).toEqual([3, 1, 3, 1]);
  });

  it('marks a column the question spells out as required rather than heavy', () => {
    const fields = cardFieldsOf(SCHEMA, ['Which', 'name', 'sang']);
    expect(fields.filter((entry) => entry.required === true).map((entry) => entry.index)).toEqual([1]);
    // Required is not a weight: the field keeps the weight its role gives it.
    expect(fields[1]?.weight).toBe(1);
  });

  it('matches a multi-word column name against a question that writes it as words', () => {
    const fields = cardFieldsOf(SCHEMA, ['singer', 'id']);
    // `singer` and `id` are two tokens, and neither folds onto `singerid`; only the column written
    // as one token matches. This is the honest limit of token matching, and it is why `required`
    // supplements the weights rather than replacing them.
    expect(fields.filter((entry) => entry.required === true)).toEqual([]);
  });

  it('takes the rendered line from the same options the card renders with', () => {
    const described: SchemaTable[] = [{ table: 't', columns: [{ name: 'a', type: 'text', comment: 'why' }] }];
    expect(cardFieldsOf(described)[0]?.text).toBe('(a, text. why.)');
    expect(cardFieldsOf(described, [], { descriptions: false })[0]?.text).toBe('(a, text.)');
  });
});

describe('trimToBudget, the positional policy', () => {
  const FIELDS = [
    field(0, 'a', 'x'.repeat(35)), // 10 tokens
    field(1, 'a', 'x'.repeat(35)), // 10 tokens
    field(2, 'b', 'x'.repeat(35)), // 10 tokens + header
  ];

  it('stops the card at the first field that does not fit', () => {
    // A 35-character field is 10 tokens and `# Table: a` is 3 (10 chars * 0.28 = 2.8), so the first
    // field costs 13 and the second 10: 23 of a 24-token budget, and the third cannot fit in the
    // single token that is left.
    const result = trimToBudget(FIELDS, { budget: 24, policy: 'positional' });
    expect(result.kept.map((entry) => entry.index)).toEqual([0, 1]);
    expect(result.tokens).toBe(23);
  });

  it('names the field that did not fit as a budget loss', () => {
    // The field that was considered and did not fit lost to the budget; only the fields *behind* it
    // lost to the order. Keeping the two apart is what makes `reason` a reading rather than a label.
    const result = trimToBudget(FIELDS, { budget: 24, policy: 'positional' });
    expect(result.dropped).toEqual([{ table: 'b', index: 2, reason: 'budget' }]);
  });

  it('drops the field that did not fit as a budget loss, so the two reasons stay countable', () => {
    const result = trimToBudget(FIELDS, { budget: 20, policy: 'positional' });
    expect(result.dropped).toEqual([
      { table: 'a', index: 1, reason: 'budget' },
      { table: 'b', index: 2, reason: 'order' },
    ]);
  });
});

describe('trimToBudget, the weighted policy', () => {
  it('skips a field that does not fit instead of ending the card behind it', () => {
    const fields = [
      field(0, 'a', 'x'.repeat(35), 3), // 10 tokens, heavy
      field(1, 'a', 'x'.repeat(70), 3), // 20 tokens, heavier but too large
      field(2, 'a', 'x'.repeat(14), 1), // 4 tokens, light
    ];
    const result = trimToBudget(fields, { budget: 20 });
    // The 20-token field is considered second and does not fit; the 4-token field behind it does.
    // Under the positional policy the card would have ended at index 1 and kept 20 of 34 tokens.
    expect(result.kept.map((entry) => entry.index)).toEqual([0, 2]);
    expect(result.tokens).toBeLessThanOrEqual(20);
  });

  it('keeps the output in card order even though it selected by weight', () => {
    const fields = [field(0, 'a', 'x'.repeat(7), 1), field(1, 'a', 'x'.repeat(7), 9)];
    const result = trimToBudget(fields, { budget: 100 });
    expect(result.kept.map((entry) => entry.index)).toEqual([0, 1]);
  });

  it('breaks a tie by card order, so the same schema always gives the same card', () => {
    const fields = [field(7, 'a', 'x', 1), field(2, 'a', 'x', 1), field(5, 'a', 'x', 1)];
    // Header 3 + one token per field: two fit in five, the third does not.
    const result = trimToBudget(fields, { budget: 5 });
    expect(result.kept.map((entry) => entry.index)).toEqual([2, 5]);
  });
});

describe('trimToBudget, what both policies share', () => {
  it('never drops a required field, whatever the budget', () => {
    const fields = [field(0, 'a', 'x'.repeat(35), 1, true), field(1, 'a', 'x'.repeat(35))];
    for (const policy of CARD_POLICIES) {
      const result = trimToBudget(fields, { budget: 0, policy });
      expect(result.kept.map((entry) => entry.index), policy).toEqual([0]);
    }
  });

  it('reports a budget smaller than the required fields instead of pretending it trimmed', () => {
    const fields = [field(0, 'a', 'x'.repeat(35), 1, true)];
    // 10 tokens of field + 4 of header against a budget of 1.
    const result = trimToBudget(fields, { budget: 1 });
    expect(result.overCommitted).toBe(12);
    expect(result.retention).toBe(1);
  });

  it('charges a table header once, not once per field', () => {
    const one = trimToBudget([field(0, 'a', 'x'.repeat(35))], { budget: 100 });
    const two = trimToBudget([field(0, 'a', 'x'.repeat(35)), field(1, 'a', 'x'.repeat(35))], { budget: 100 });
    // The second field costs its own 10 tokens and no second header.
    expect(two.tokens - one.tokens).toBe(10);
  });

  it('gives a table whose fields all lost no header, because a header with nothing under it is a line', () => {
    // Table `a` keeps one field (6 + 3 = 9); table `b`'s only field is 20 tokens and never fits, so
    // `b` contributes no header either.
    const fields = [field(0, 'a', 'x'.repeat(20)), field(1, 'b', 'x'.repeat(70))];
    const result = trimToBudget(fields, { budget: 12, policy: 'positional' });
    expect(result.tables).toBe(1);
    expect(result.tokens).toBe(9);
  });

  it('asks the caller for the header text rather than assuming it', () => {
    const fields = [field(0, 'a', 'x'.repeat(35))];
    const short = trimToBudget(fields, { budget: 100, headerOf: () => '' });
    const shipped = trimToBudget(fields, { budget: 100 });
    expect(short.tokens).toBe(10);
    expect(shipped.tokens).toBe(13);
  });

  it('spends the caller’s counter rather than the built-in one', () => {
    const fields = [field(0, 'a', 'xx'), field(1, 'a', 'xx')];
    const result = trimToBudget(fields, { budget: 3, countTokens: (text) => (text.length > 0 ? 1 : 0) });
    // One token per non-empty string: two fields and one header fit in three.
    expect(result.kept.length).toBe(2);
    expect(result.tokens).toBe(3);
  });

  it('is empty at a budget of zero with nothing required', () => {
    const result = trimToBudget([field(0, 'a', 'x')], { budget: 0 });
    expect(result.kept).toEqual([]);
    expect(result.retention).toBe(0);
    expect(result.tables).toBe(0);
  });

  it('reports a retention of zero over zero fields, rather than dividing by it', () => {
    const result = trimToBudget([], { budget: 100 });
    expect(result.retention).toBe(0);
    expect(result.kept).toEqual([]);
    expect(result.dropped).toEqual([]);
  });

  it('counts the budget it was given, so a reading cannot misquote it', () => {
    expect(trimToBudget([], { budget: 37 }).budget).toBe(37);
  });

  it('defaults to the weighted policy, which is the one that was measured', () => {
    expect(trimToBudget([], { budget: 1 }).policy).toBe('weighted');
  });
});

describe('the two policies on the same fields', () => {
  /** A deterministic fixture family: the shapes a schema produces, not the shapes a branch needs. */
  function fixture(seedIn: number): CardField[] {
    let seed = seedIn;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const fields: CardField[] = [];
    for (let index = 0; index < 20; index += 1) {
      const table = `t${Math.floor(next() * 4)}`;
      const length = 3 + Math.floor(next() * 60);
      fields.push({
        table,
        column: `c${index}`,
        index,
        text: 'x'.repeat(length),
        weight: next() < 0.15 ? 3 : 1,
        ...(next() < 0.05 ? { required: true } : {}),
      });
    }
    return fields;
  }

  it('hands both arms the identical fields, so the denominators match', () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const fields = fixture(seed);
      const arms = comparePolicies(fields, 120);
      expect(arms.positional.retention * fields.length).toBe(arms.positional.kept.length);
      expect(arms.weighted.retention * fields.length).toBe(arms.weighted.kept.length);
    }
  });

  it('keeps at least as many fields as the positional policy when the weights are equal', () => {
    // The property the design claims: with flat weights the weighted walk visits the fields in the
    // same order and accepts everything the positional walk accepted, because its kept set is a
    // prefix of that order. A counter-example here is a bug in the cost accounting, not a weighting
    // effect — the two arms are charging the same headers on the same path.
    for (let seed = 1; seed <= 200; seed += 1) {
      const fields = fixture(seed).map((entry) => ({ ...entry, weight: 1, required: undefined }));
      const arms = comparePolicies(fields, 60 + (seed % 120));
      expect(arms.weighted.kept.length, `seed ${seed}`).toBeGreaterThanOrEqual(arms.positional.kept.length);
    }
  });

  it('never spends more than the budget unless a required field forced it', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const fields = fixture(seed);
      for (const policy of CARD_POLICIES) {
        const result = trimToBudget(fields, { budget: 50, policy });
        if (result.overCommitted === 0) expect(result.tokens, `seed ${seed} ${policy}`).toBeLessThanOrEqual(50);
      }
    }
  });

  it('keeps every field it says it kept, and drops every field it says it dropped', () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const fields = fixture(seed);
      for (const policy of CARD_POLICIES) {
        const result = trimToBudget(fields, { budget: 90, policy });
        const keptIndex = result.kept.map((entry) => entry.index);
        const droppedIndex = result.dropped.map((entry) => entry.index);
        expect(keptIndex.length + droppedIndex.length, `seed ${seed} ${policy}`).toBe(fields.length);
        expect(new Set([...keptIndex, ...droppedIndex]).size).toBe(fields.length);
      }
    }
  });

  it('gives the same answer twice, because a budget that is not deterministic is not a budget', () => {
    const fields = fixture(7);
    expect(trimToBudget(fields, { budget: 75 })).toEqual(trimToBudget(fields, { budget: 75 }));
  });
});

describe('the card under a token budget', () => {
  const SCHEMA: SchemaTable[] = [
    {
      table: 'singer',
      columns: [
        { name: 'Singer_ID', type: 'INTEGER', comment: 'identifier' },
        { name: 'Name', type: 'text', comment: 'the singer' },
        { name: 'Country', type: 'text' },
      ],
    },
    { table: 'concert', columns: [{ name: 'concert_id', type: 'INTEGER' }, { name: 'Year', type: 'INTEGER' }] },
  ];

  it('renders the whole card at a budget nothing can exhaust', () => {
    const unlimited = renderMacSqlCard(SCHEMA, { tokenBudget: 1_000_000 });
    expect(unlimited).toBe(renderMacSqlCard(SCHEMA, { limit: 1_000 }));
  });

  it('renders an empty card at a budget of zero, rather than a card with headers only', () => {
    expect(renderMacSqlCard(SCHEMA, { tokenBudget: 0 })).toBe('');
  });

  it('keeps the format when it drops fields: header, bracket, indented lines', () => {
    const small = renderMacSqlCard(SCHEMA, { tokenBudget: 20 });
    expect(small.split('\n')[0]).toMatch(/^# Table: /u);
    expect(small).toContain('[\n');
    expect(small.endsWith(']')).toBe(true);
    for (const line of small.split('\n').filter((entry) => entry.startsWith('  '))) {
      // A line ends in a comma when another line follows it: the comma belongs to the list.
      expect(line).toMatch(/^ {2}\([^)]*, [^)]*\.[^)]*\),?$/u);
    }
  });

  it('keeps the columns it keeps in schema order', () => {
    const small = renderMacSqlCard(SCHEMA, { tokenBudget: 40 });
    const names = [...small.matchAll(/ {2}\(([^,]*),/gu)].map((match) => match[1]);
    const order = SCHEMA.flatMap((table) => table.columns.map((column) => column.name));
    const positions = names.map((name) => order.indexOf(name as string));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('gives a table that lost every column no header either', () => {
    const cards = [8, 12, 16, 20, 24, 30, 40].map((budget) => renderMacSqlCard(SCHEMA, { tokenBudget: budget }));
    for (const card of cards) {
      const blocks = card.split(/(?=# Table: )/u).filter((entry) => entry.startsWith('# Table: '));
      for (const block of blocks) expect(block.trim().split('\n').length).toBeGreaterThan(2);
    }
  });

  it('leaves the shipped path alone when no budget is given', () => {
    // The absence of `tokenBudget` has to reach the line-budget code, not the budgeted one: every
    // reading of this card was taken under the line budget, and a card that quietly started
    // trimming by tokens would make those readings describe a prompt nobody sends.
    expect(renderMacSqlCard(SCHEMA, {})).toBe(renderMacSqlCard(SCHEMA, { limit: 40 }));
    expect(renderMacSqlCard(SCHEMA, { limit: 2 })).toContain('# Table: singer');
    expect(renderMacSqlCard(SCHEMA, { limit: 2 })).not.toContain('# Table: concert');
  });
});
