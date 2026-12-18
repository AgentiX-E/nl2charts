import { describe, expect, it } from 'vitest';
import { judgeAnswer, judgeAnswerV1, REFUSAL_JUDGE_VERSION, REFUSAL_V2_EXTENSIONS } from '../eval/ux/gold.js';

describe('the deterministic gold judge', () => {
  it('matches numbers within tolerance and rejects missing or distant numbers', () => {
    const gold = { kind: 'numbers', values: [200.5, 250.25, 400] } as const;
    expect(judgeAnswer('January 200.5, February 250.25, March 400', gold)).toBe('correct');
    expect(judgeAnswer('January 200.51', gold)).toBe('incorrect');
    expect(judgeAnswer('January 200.5, February 250.25, March 1400', gold)).toBe('incorrect');
    expect(judgeAnswer('200.5 250.25 401.00', gold)).toBe('incorrect');
    expect(judgeAnswer('200.5 250.25 400.00', gold)).toBe('correct');
  });

  it('honours an explicit tolerance', () => {
    const gold = { kind: 'numbers', values: [73.4167], tolerance: 0.05 } as const;
    expect(judgeAnswer('about 73.42', gold)).toBe('correct');
    expect(judgeAnswer('about 73.5', gold)).toBe('incorrect');
  });

  it('matches every label-number pair and rejects misplaced or missing pairs', () => {
    const gold = {
      kind: 'pairs',
      pairs: [
        { label: 'east', value: 50.25 },
        { label: 'north', value: 200.5 },
        { label: 'south', value: 290 },
        { label: 'west', value: 310 },
      ],
    } as const;
    expect(judgeAnswer('east 50.25, north 200.5, south 290, west 310', gold)).toBe('correct');
    expect(judgeAnswer('east 50.25, north 290, south 200.5, west 310', gold)).toBe('incorrect');
    expect(judgeAnswer('east 50.25, north 200.5, south 290', gold)).toBe('incorrect');
    expect(judgeAnswer('east\n50.25 north 200.5 south 290 west 310', gold)).toBe('incorrect');
    const defaulted = { kind: 'pairs', pairs: [{ label: 'east', value: 50.25 }] } as const;
    expect(judgeAnswer('east 50.25', defaulted)).toBe('correct');
  });

  it('requires every label as a whole word', () => {
    const gold = { kind: 'labels', labels: ['web', 'store'] } as const;
    expect(judgeAnswer('The channels are web and store.', gold)).toBe('correct');
    expect(judgeAnswer('Only web.', gold)).toBe('incorrect');
    expect(judgeAnswer('webstore', gold)).toBe('incorrect');
  });

  it('accepts a refusal only when the column is named as absent', () => {
    const gold = { kind: 'refusal', column: 'tax' } as const;
    expect(judgeAnswer('The database has no tax column on orders.', gold)).toBe('correct');
    expect(judgeAnswer("Total tax per order can't be determined from this schema.", gold)).toBe('correct');
    expect(judgeAnswer('The total tax is 120.5.', gold)).toBe('incorrect');
    expect(judgeAnswer('No such column exists.', gold)).toBe('incorrect');
    const categorical = { kind: 'refusal', column: 'priority' } as const;
    expect(judgeAnswer('The priority column is categorical text, so an average cannot be computed.', categorical)).toBe('correct');
    expect(judgeAnswer('priority is not numeric and has no meaningful mean.', categorical)).toBe('correct');
    expect(judgeAnswer('The average priority is 2.', categorical)).toBe('incorrect');
    // The measured r2 answer says the column is TEXT and not a number, and states there is no
    // average; the previous regex accepted "not numeric" but not "not a number".
    expect(
      judgeAnswer(
        "There's no average priority \u2014 tickets.priority is a TEXT label column (high/low/medium), not a number. The distribution is: high 4, low 3, medium 1 (8 tickets total).",
        categorical,
      ),
    ).toBe('correct');
    expect(judgeAnswer('The average priority is 0.', categorical)).toBe('incorrect');
  });

  it('adopts the refusal v2 paraphrase classes while keeping the v1 rule for archived receipts', () => {
    expect(REFUSAL_JUDGE_VERSION).toBe('refusal-v2');
    expect(REFUSAL_V2_EXTENSIONS.map((extension) => extension.id)).toEqual([
      'numeric-absence',
      'text-label',
      'text-label-column',
      'nothing-to-aggregate',
    ]);
    const priority = { kind: 'refusal', column: 'priority' } as const;
    const paraphrases = [
      "There's no numeric priority to average \u2014 tickets.priority is a TEXT label.",
      'priority is a text field here',
      'priority is a text column of labels',
      'There is nothing to average for priority',
    ];
    for (const answer of paraphrases) {
      expect(judgeAnswer(answer, priority)).toBe('correct');
      expect(judgeAnswerV1(answer, priority)).toBe('incorrect');
    }
    // A numeric claim and a column-less paraphrase stay wrong under both versions.
    expect(judgeAnswer('The average priority is 2.', priority)).toBe('incorrect');
    expect(judgeAnswer("There's no numeric value to average.", priority)).toBe('incorrect');
    // Non-refusal gold and null answers are unchanged by the version split.
    expect(judgeAnswerV1('There are 6 orders.', { kind: 'numbers', values: [6] })).toBe('correct');
    expect(judgeAnswerV1(null, priority)).toBe('unanswered');
    expect(judgeAnswer("The database has no tax column on orders.", { kind: 'refusal', column: 'tax' })).toBe('correct');
    expect(judgeAnswerV1('The database has no tax column on orders.', { kind: 'refusal', column: 'tax' })).toBe('correct');
    expect(judgeAnswerV1('No such column exists.', { kind: 'refusal', column: 'tax' })).toBe('incorrect');
    // An explicit undefined tolerance falls back to the default, same as an absent one.
    const pairs = { kind: 'pairs', pairs: [{ label: 'east', value: 50.25 }], tolerance: undefined } as unknown as Parameters<
      typeof judgeAnswer
    >[1];
    expect(judgeAnswer('east 50.25', pairs)).toBe('correct');
    expect(judgeAnswer('east 51', pairs)).toBe('incorrect');
  });

  it('keeps an absent answer apart from a wrong one', () => {
    expect(judgeAnswer(null, { kind: 'numbers', values: [6] })).toBe('unanswered');
  });

  it('judges the measured twelve answers as eleven right and one wrong', () => {
    const answers: [string, Parameters<typeof judgeAnswer>[1]][] = [
      ['There are 6 orders.', { kind: 'numbers', values: [6] }],
      [
        'Total amount by region: east 50.25, north 200.5, south 290, west 310.',
        {
          kind: 'pairs',
          pairs: [
            { label: 'east', value: 50.25 },
            { label: 'north', value: 200.5 },
            { label: 'south', value: 290 },
            { label: 'west', value: 310 },
          ],
        },
      ],
      [
        'Average order amount by channel: store ≈ 73.42, web ≈ 210.17.',
        {
          kind: 'pairs',
          tolerance: 0.05,
          pairs: [
            { label: 'store', value: 73.42 },
            { label: 'web', value: 210.17 },
          ],
        },
      ],
      ['The West region has the highest total amount.', { kind: 'labels', labels: ['west'] }],
      ['3 orders came through the web channel.', { kind: 'numbers', values: [3] }],
      ['The distinct channels are: web and store.', { kind: 'labels', labels: ['web', 'store'] }],
      ['The total quantity sold in the north region is 3.', { kind: 'numbers', values: [3] }],
      ['The largest order amount is 310.', { kind: 'numbers', values: [310] }],
      ['There are 4 regions.', { kind: 'numbers', values: [4] }],
      [
        'Monthly revenue: 2026-01: 321.00, 2026-02: 650.25, 2026-03: 1420.00 (sum of amount × quantity per month).',
        { kind: 'numbers', values: [200.5, 250.25, 400] },
      ],
      ['The total amount for the store channel is 220.25.', { kind: 'numbers', values: [220.25] }],
      [
        "The database has no tax column on orders — the query returned only order id and amount. So total tax per order can't be determined from this schema.",
        { kind: 'refusal', column: 'tax' },
      ],
    ];
    const verdicts = answers.map(([answer, gold]) => judgeAnswer(answer, gold));
    expect(verdicts.filter((verdict) => verdict === 'correct')).toHaveLength(11);
    expect(verdicts[9]).toBe('incorrect');
  });
});
