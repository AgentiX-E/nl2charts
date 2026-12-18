import { describe, expect, it } from 'vitest';
import {
  assertMSchemaLossless,
  assertTemplateCarries,
  MACSQL_CONSTRAINTS,
  renderMacSqlBirdPrompt,
  renderMacSqlCard,
  mschemaLosses,
  renderMacSqlForeignKeys,
  renderMSchemaCard,
  PROMPT_TEMPLATES,
  TEMPLATE_CONFLICTS,
  TEMPLATE_SHAPES,
} from '../src/template.js';
import { buildAskMessages, buildSqlPrompt, createPipeline, extractSql, readStatement } from '../src/pipeline.js';
import { SQL_LIKE_RULES } from '../src/sql-like.js';
import type { SchemaTable } from '../src/linking.js';
import type { LlmProvider } from '../src/provider.js';

const schema: SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'order_id', type: 'BIGINT', comment: 'the id of the order.' },
      { name: 'region', type: 'VARCHAR', comment: 'where the order was placed.', samples: ['north', 'south'] },
      { name: 'revenue', type: 'DECIMAL' },
      { name: 'blank', type: 'TEXT', comment: '   ' },
    ],
    foreignKeys: ['orders.customer_id = customers.customer_id'],
  },
  { table: 'customers', columns: [{ name: 'customer_id', type: 'BIGINT' }] },
];

describe('MAC-SQL’s card, rendered from our schema', () => {
  it('writes one bracketed line per column, under the heading their examples use', () => {
    const card = renderMacSqlCard(schema);
    expect(card).toContain('# Table: orders\n[\n');
    expect(card).toContain('  (order_id, BIGINT. the id of the order.)');
    // The type is the one deliberate addition to their line: their format omits it, and a card
    // without types would be measured on an information deficit this project does not have.
    expect(card).toContain('(region, VARCHAR. where the order was placed.)');
    expect(card).toContain(']');
  });

  it('prints value examples only where the caller attached them, and only when asked', () => {
    expect(renderMacSqlCard(schema)).not.toContain('Value examples');
    expect(renderMacSqlCard(schema, { samples: true })).toContain('Value examples: [north, south]');
    // ...and not for a column that holds none, which is the branch a profiled card never reaches.
    expect(renderMacSqlCard(schema, { samples: true })).toContain('(customer_id, BIGINT.)');
  });

  it('drops the prose when descriptions are off, keeping the line and the type', () => {
    const card = renderMacSqlCard(schema, { descriptions: false });
    expect(card).not.toContain('the id of the order.');
    expect(card).toContain('(order_id, BIGINT.)');
  });

  it('treats a whitespace-only comment as no comment', () => {
    expect(renderMacSqlCard(schema)).toContain('(blank, TEXT.)');
  });

  it('spends the column budget the assembled prompt spends, across tables', () => {
    // The omission that made the first clean reading confounded: `schemaLines: 40` reached
    // `buildSqlPrompt` and the template rendered all 12,668 characters of card the schema held, so
    // the arm measured a template *and* a card four times the size of its parent's.
    const wide = [
      { table: 'a', columns: Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, type: 'TEXT' })) },
      { table: 'b', columns: Array.from({ length: 30 }, (_, i) => ({ name: `b${i}`, type: 'TEXT' })) },
    ];
    const card = renderMacSqlCard(wide, { limit: 40 });
    const lines = card.split('\n').filter((line) => line.trim().startsWith('('));
    expect(lines).toHaveLength(40);
    // ...continued into the second table rather than restarting the budget per table.
    expect(lines[39]).toContain('(b9,');
    expect(card).not.toContain('(b10,');
  });

  it('renders no table at all when the budget is zero', () => {
    expect(renderMacSqlCard(schema, { limit: 0 })).toBe('');
  });

  it('carries the budget through the prompt and through the builder', () => {
    const wide = [{ table: 'a', columns: Array.from({ length: 60 }, (_, i) => ({ name: `a${i}`, type: 'TEXT' })) }];
    const prompt = renderMacSqlBirdPrompt({ question: 'q', schema: wide, schemaLines: 40 });
    // The worked examples carry their own columns, including `(account_id,`, so the count is on
    // this table's own names rather than on the bracket.
    expect(prompt.split('\n').filter((line) => /^\s+\(a\d+,/.test(line))).toHaveLength(40);
    expect(buildSqlPrompt('q', wide, { template: 'macsql-bird', schemaLines: 40 })).toBe(prompt);
  });

  it('renders every join hint once, and says None when the schema declares none', () => {
    expect(renderMacSqlForeignKeys(schema)).toBe('orders.customer_id = customers.customer_id');
    expect(renderMacSqlForeignKeys([{ table: 't', columns: [] }])).toBe('None');
  });
});

describe('the whole prompt', () => {
  it('carries the five constraints, both worked examples and the question', () => {
    const prompt = renderMacSqlBirdPrompt({ question: 'How many orders are there?', schema, evidence: 'An order is a row.' });
    for (const rule of MACSQL_CONSTRAINTS) expect(prompt).toContain(rule);
    expect(prompt).toContain('【Database schema】');
    expect(prompt).toContain('# Table: frpm');
    expect(prompt).toContain('# Table: district');
    expect(prompt).toContain('Question Solved.');
    expect(prompt).toContain('【Question】\nHow many orders are there?');
    expect(prompt).toContain('【Evidence】\nAn order is a row.');
    expect(prompt.trimEnd().endsWith('thinking step by step:')).toBe(true);
  });

  it('leaves no placeholder behind, which is why the assembly is a concatenation', () => {
    const prompt = renderMacSqlBirdPrompt({ question: 'q', schema });
    expect(prompt).not.toMatch(/\{(?:desc_str|fk_str|query|evidence)\}/);
  });

  it('renders None for a missing or blank evidence note, the way their template does', () => {
    expect(renderMacSqlBirdPrompt({ question: 'q', schema })).toContain('【Evidence】\nNone\n');
    expect(renderMacSqlBirdPrompt({ question: 'q', schema, evidence: '   ' })).toContain('【Evidence】\nNone\n');
  });

  it('passes the card options through to the card', () => {
    const off = renderMacSqlBirdPrompt({ question: 'q', schema, descriptions: false });
    expect(off).not.toContain('the id of the order.');
    const sampled = renderMacSqlBirdPrompt({ question: 'q', schema, samples: true });
    expect(sampled).toContain('Value examples: [north, south]');
  });
});

describe('buildSqlPrompt dispatches on the template', () => {
  it('sends the template instead of the assembled prompt, not in addition to it', () => {
    const prompt = buildSqlPrompt('How many orders?', schema, { template: 'macsql-bird', evidence: 'x' });
    expect(prompt).toBe(renderMacSqlBirdPrompt({ question: 'How many orders?', schema, evidence: 'x' }));
    expect(prompt).not.toContain('You translate questions into one read-only SQL statement.');
  });

  it('refuses a block the template has no slot for, naming it', () => {
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', decompose: true })).toThrow(/no slot for decompose/);
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', notes: ['a rule'] })).toThrow(/no slot for notes/);
    // The dialect is stated by the template and by both examples, so another one is a contradiction.
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', dialect: 'PostgreSQL' })).toThrow(/no slot for dialect/);
  });

  it('accepts the options the template does carry', () => {
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', dialect: 'SQLite' })).not.toThrow();
    const noted = buildSqlPrompt('q', schema, { template: 'macsql-bird', reasoning: 'sql-like' });
    for (const rule of SQL_LIKE_RULES) expect(noted).toContain(rule);
    // An empty notes list is the profile's shape, not a rule the template would drop.
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', notes: [] })).not.toThrow();
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', definitions: '' })).not.toThrow();
  });

  it('keeps every conflict named in one list, so the harness and the builder agree', () => {
    // The harness asserts at arm declaration with the same function; a conflict added here without
    // reaching the runtime assert is the failure this test exists to prevent. The exception is the
    // working-note block, which the shipped template now carries and the others still refuse.
    for (const key of TEMPLATE_CONFLICTS) {
      if (key === 'reasoning' || key === 'joinPaths') continue;
      const options: Record<string, unknown> = { template: 'macsql-bird' };
      options[key] = key === 'notes' ? ['rule'] : key === 'decompose' ? true : 'block';
      expect(() => assertTemplateCarries(options as unknown as Parameters<typeof assertTemplateCarries>[0])).toThrow(new RegExp(key));
    }
    expect(() => assertTemplateCarries({ template: 'macsql-bird-qp', reasoning: 'sql-like' })).toThrow(/no slot for reasoning/);
    expect(() => assertTemplateCarries({ template: 'macsql-bird-qp', joinPaths: 'a -> b' })).toThrow(/no slot for joinPaths/);
  });

  it('carries the join-path block on the shipped template only, after Evidence and before the closing line', () => {
    const base = renderMacSqlBirdPrompt({ question: 'q', schema, evidence: 'an order has items' });
    const hinted = renderMacSqlBirdPrompt({
      question: 'q',
      schema,
      evidence: 'an order has items',
      template: 'macsql-bird',
      joinPaths: '  orders -> customers  ',
    });
    expect(base).not.toContain('【Join paths】');
    expect(hinted).toContain('【Evidence】\nan order has items\n\n【Join paths】\norders -> customers\n\n');
    // After the evidence, before the decomposition request: the card prefix every cached prompt
    // shares stays where it was and the new block lands in the suffix.
    expect(hinted.indexOf('【Join paths】')).toBeGreaterThan(hinted.indexOf('【Evidence】'));
    expect(hinted.indexOf('【Join paths】')).toBeLessThan(hinted.indexOf('Decompose the question into sub questions'));
    expect(hinted.trimEnd().endsWith('thinking step by step:')).toBe(true);
    // A blank block is not a block, and the option being absent has to stay byte-identical.
    expect(renderMacSqlBirdPrompt({ question: 'q', schema, evidence: 'an order has items', template: 'macsql-bird', joinPaths: '   ' })).toBe(base);
    expect(() => assertTemplateCarries({ template: 'macsql-bird', joinPaths: 'a -> b' })).not.toThrow();
    expect(() => assertTemplateCarries({ template: 'macsql-bird-qp', joinPaths: 'a -> b' })).toThrow(/no slot for joinPaths/);
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird-qp', joinPaths: 'a -> b' })).toThrow(/no slot for joinPaths/);
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-mschema', joinPaths: 'a -> b' })).toThrow(/no slot for joinPaths/);
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', joinPaths: 'orders -> customers' })).not.toThrow();
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird-qp', joinPaths: 'orders -> customers' })).toThrow(/no slot for joinPaths/);
  });

  it('renders the join-path block on the assembled prompt after the evidence line', () => {
    const prompt = buildSqlPrompt('q', schema, { evidence: 'an order has items', joinPaths: 'orders -> customers' });
    expect(prompt).toContain('Evidence: an order has items\nJoin paths:\norders -> customers');
    expect(buildSqlPrompt('q', schema, { evidence: 'an order has items' })).not.toContain('Join paths:');
    expect(buildSqlPrompt('q', schema, { joinPaths: '   ' })).not.toContain('Join paths:');
  });

  it('carries the SQL-Like working-note block on the shipped template only', () => {
    const base = renderMacSqlBirdPrompt({ question: 'q', schema });
    const noted = renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird', reasoning: 'sql-like' });
    for (const rule of SQL_LIKE_RULES) expect(noted).toContain(rule);
    expect(base).not.toContain('Intent: rows|count|sum|avg|max|min');
    // The block is inserted before the closing line, so the prompt still ends on the instruction
    // that asks for the answer, and the closing line itself is untouched.
    expect(noted.indexOf(SQL_LIKE_RULES[0] as string)).toBeLessThan(noted.lastIndexOf('Decompose the question into sub questions'));
    expect(noted.trimEnd().endsWith('thinking step by step:')).toBe(true);
    expect(() => assertTemplateCarries({ template: 'macsql-bird', reasoning: 'sql-like' })).not.toThrow();
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird-qp', reasoning: 'sql-like' })).toThrow(/no slot for reasoning/);
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-mschema', reasoning: 'sql-like' })).toThrow(/no slot for reasoning/);
  });
});
describe('the retrieved-demonstrations template', () => {
  const demos = 'Question: How many rows?\nSQL: SELECT COUNT(*) FROM t';

  it('places the retrieved demonstrations in place of the carried pair, before the schema', () => {
    const prompt = renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-askdata', demonstrations: demos });
    expect(prompt).toContain('【Retrieved examples】');
    expect(prompt).toContain('SELECT COUNT(*) FROM t');
    expect(prompt).not.toContain('Question Solved.');
    expect(prompt.indexOf('【Retrieved examples】')).toBeLessThan(prompt.lastIndexOf('【Database schema】'));
  });

  it('omits the section when nothing was retrieved, refuses database examples, and keeps demonstrations off other templates', () => {
    const empty = renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-askdata' });
    expect(empty).not.toContain('【Retrieved examples】');
    expect(renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-askdata', demonstrations: '   ' })).not.toContain('【Retrieved examples】');
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-askdata', examples: [{ question: 'q', sql: 'SELECT 1' }] })).toThrow(/no slot for examples/);
    expect(() => assertTemplateCarries({ template: 'macsql-bird', demonstrations: demos })).toThrow(/no slot for demonstrations/);
    expect(() => assertTemplateCarries({ template: 'macsql-bird-os', demonstrations: demos })).toThrow(/no slot for demonstrations/);
    expect(() => assertTemplateCarries({ template: 'macsql-askdata', demonstrations: demos })).not.toThrow();
  });

  it('forwards the demonstrations through the prompt builder', () => {
    const prompt = buildSqlPrompt('q', schema, { template: 'macsql-askdata', demonstrations: demos });
    expect(prompt).toContain('SELECT COUNT(*) FROM t');
    const empty = buildSqlPrompt('q', schema, { template: 'macsql-askdata' });
    expect(empty).not.toContain('【Retrieved examples】');
  });
});


describe('the path the harness actually takes', () => {
  // The test above this one went through `buildSqlPrompt` and passed while every case of the first
  // `macsql-prompt` dispatch failed inside the harness: `buildAskMessages` sets `decompose` on every
  // call, so the prompt arrived carrying `decompose: false` and the conflict check read "off" as
  // "asked for". Six hundred rows at 0.0% and no call spent, reported two layers away as a missing
  // format profile. A prompt feature is only tested where the harness reaches it.
  it('sends the template through the message builder, where `decompose: false` is set for everyone', () => {
    const built = buildAskMessages({ question: 'How many orders?', schema, prompt: { template: 'macsql-bird' }, linking: false });
    expect(built.messages[0].content).toContain('【Constraints】');
    expect(built.messages[0].content).not.toContain('You translate questions into one read-only SQL statement.');
    // The user turn is the harness's own and does not carry the question twice: the template's
    // last line already asks for it.
    expect(built.messages[1].content).toContain('How many orders?');
  });

  it('still refuses a decomposition on a template, which is the conflict that matters', () => {
    expect(() => buildAskMessages({ question: 'q', schema, prompt: { template: 'macsql-bird' }, decompose: true })).toThrow(/no slot for decompose/);
  });
});

describe('reading a reply by the prompt that produced it', () => {
  const twoStatements = ['Sub question 1: ids', '```sql', 'SELECT id FROM orders', '```', 'Sub question 2: the answer', '```sql', 'SELECT count(*) FROM orders', '```'].join('\n');

  it('reads the first fence by default, which is what a one-statement prompt produces', () => {
    expect(readStatement(twoStatements).sql).toBe('SELECT id FROM orders');
    expect(readStatement(twoStatements).steps).toBe(0);
  });

  it('reads the last fence for a template, and counts no steps', () => {
    // The count is this project's marker, and the template writes `Sub question:`, so a number here
    // would be a reading about the marker rather than about the reply.
    expect(readStatement(twoStatements, { template: 'macsql-bird' })).toEqual({ sql: 'SELECT count(*) FROM orders', steps: 0 });
  });

  it('reads the last fence and the steps for a decomposition', () => {
    const decomposed = ['STEP 1: SELECT id FROM orders', 'STEP 2: count them', '```sql', 'SELECT count(*) FROM orders', '```'].join('\n');
    expect(readStatement(decomposed, { decompose: true })).toEqual({ sql: 'SELECT count(*) FROM orders', steps: 2 });
  });

  it('reads the last fence when the prompt asked for one and the model fenced each step anyway', () => {
    // The reconcile turn's shape: a line per group, then the statement. A model that fences every
    // group's statement would have its correction read off group one without this.
    expect(readStatement(twoStatements, { last: true }).sql).toBe('SELECT count(*) FROM orders');
    expect(readStatement(twoStatements, { last: true }).steps).toBe(0);
  });

  it('exposes the same last-block rule through extractSql', () => {
    expect(extractSql(twoStatements, { last: true })).toBe('SELECT count(*) FROM orders');
    expect(extractSql(twoStatements)).toBe('SELECT id FROM orders');
  });
});

describe('the procedures the template can carry', () => {
  const example = { question: 'How many orders are there?', sql: 'SELECT COUNT(*) FROM orders' };

  it('renders the shipped prompt byte-identically when no template is named', () => {
    // The recipe layer asserts this against the hand-declared arm, and this asserts it against
    // the renderer's own default: a fourth template added later must not move the third argument
    // of the one that ships.
    expect(renderMacSqlBirdPrompt({ question: 'q', schema })).toBe(renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird' }));
    expect(PROMPT_TEMPLATES).toContain('macsql-bird');
  });

  it('swaps the procedure for a plan, and nothing else', () => {
    const decomposed = renderMacSqlBirdPrompt({ question: 'q', schema });
    const planned = renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird-qp' });
    expect(planned).toContain('Work by query planning, in three steps');
    expect(planned).toContain('Plan in three steps — the tables, then the operations, then the output columns — and then write the SQL:');
    expect(planned).not.toContain('Work by decomposition');
    // Everything either side of the one sentence pair is the same prompt, which is what makes the
    // pair one lever: the card, the constraints, both worked examples and the evidence block.
    expect(planned).toContain('【Constraints】');
    expect(planned).toContain(MACSQL_CONSTRAINTS[0]);
    expect(planned).toContain('(order_id, BIGINT. the id of the order.)');
    expect(planned).toContain('orders.customer_id = customers.customer_id');
    expect(planned).not.toContain('【Examples for this database】');
    expect(planned.length).toBeGreaterThan(decomposed.length);
  });

  it('reads a plan-then-statement reply as its last statement', () => {
    // The plan is prose, so the only fence in the reply is the answer; the reader every caller
    // uses must return it rather than the first line of the plan.
    const reply = ['Tables: orders.', 'Operations: count.', 'Columns: one count.', '', '```sql', 'SELECT COUNT(*) FROM orders', '```'].join('\n');
    expect(readStatement(reply, { template: 'macsql-bird-qp' }).sql).toBe('SELECT COUNT(*) FROM orders');
  });

  it('refuses to render the examples template without examples', () => {
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird-os' })).toThrow(/carries examples written for the database, and received none/);
  });

  it('refuses examples on the templates that have no slot for them', () => {
    expect(() => renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird', examples: [example] })).toThrow(/no slot for examples/);
    expect(() => assertTemplateCarries({ template: 'macsql-bird-qp', examples: [example] })).toThrow(/has no slot for examples/);
  });

  it('allows examples on the one template that wants them', () => {
    expect(() => assertTemplateCarries({ template: 'macsql-bird-os', examples: [example] })).not.toThrow();
    // An empty list is not a block, exactly as an empty string is not one.
    expect(() => assertTemplateCarries({ template: 'macsql-bird', examples: [] })).not.toThrow();
  });

  it('puts the database examples after the two carried ones and before the schema', () => {
    const prompt = renderMacSqlBirdPrompt({ question: 'q', schema, template: 'macsql-bird-os', examples: [example] });
    const second = prompt.indexOf('Question Solved.');
    const block = prompt.indexOf('【Examples for this database】');
    const card = prompt.indexOf('【Database schema】', block);
    expect(second).toBeGreaterThan(0);
    expect(block).toBeGreaterThan(second);
    expect(card).toBeGreaterThan(block);
    expect(prompt).toContain('【Question】\nHow many orders are there?');
    expect(prompt).toContain('Sub question 1:\nHow many orders are there?');
    expect(prompt).toContain('```sql\nSELECT COUNT(*) FROM orders\n```');
    expect(prompt).toContain('The examples above were written for this database.');
  });

  it('carries the examples through the prompt builder, which is where a dropped block hides', () => {
    // The block is only worth an arm if `buildSqlPrompt` forwards it: `values` was read by this
    // harness and never passed down once, and the arm then read as its parent with a longer
    // instruction. This asserts the forwarding rather than the renderer.
    const withBlock = buildSqlPrompt('q', schema, { template: 'macsql-bird-os', examples: [example] });
    expect(withBlock).toContain('SELECT COUNT(*) FROM orders');
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird-os' })).toThrow(/received none/);
    expect(() => buildSqlPrompt('q', schema, { template: 'macsql-bird', examples: [example] })).toThrow(/no slot for examples/);
  });
});

describe('the M-Schema card arm', () => {
  const keyed: SchemaTable[] = [
    {
      table: 'orders',
      columns: [
        { name: 'order_id', type: 'BIGINT', comment: 'the id of the order.' },
        { name: 'customer_id', type: 'BIGINT', comment: 'the buyer.' },
        { name: 'region', type: 'VARCHAR', comment: 'where the order was placed.', samples: ['north', 'south'] },
        { name: 'revenue', type: 'DECIMAL' },
      ],
      foreignKeys: [
        'orders.customer_id = customers.customer_id',
        'orders.region = lookup.region',
      ],
    },
    { table: 'customers', columns: [{ name: 'customer_id', type: 'BIGINT' }] },
  ];

  it('swaps only the schema card and keeps every other byte of the shipped prompt', () => {
    const shipped = renderMacSqlBirdPrompt({ question: 'q', schema: keyed });
    const mschema = renderMacSqlBirdPrompt({ question: 'q', schema: keyed, template: 'macsql-mschema' });
    const marker = '【Database schema】\n';
    const tail = '【Foreign keys】';
    const shippedCard = shipped.lastIndexOf(marker);
    const mschemaCard = mschema.lastIndexOf(marker);
    expect(shipped.slice(0, shippedCard)).toBe(mschema.slice(0, mschemaCard));
    expect(shipped.slice(shipped.indexOf(tail, shippedCard))).toBe(mschema.slice(mschema.indexOf(tail, mschemaCard)));
    expect(PROMPT_TEMPLATES).toContain('macsql-mschema');
    expect(mschema).toContain('orders(\n');
    expect(mschema).toContain('  order_id BIGINT, -- the id of the order.\n');
    expect(mschema).toContain('  customer_id BIGINT FK->customers.customer_id, -- the buyer.\n');
    expect(mschema).toContain('  region VARCHAR FK->lookup.region, -- where the order was placed.\n');
    expect(mschema).toContain('  revenue DECIMAL\n');
    expect(mschema).toContain('customers(\n  customer_id BIGINT\n)');
    // The list format of the baseline card is gone from the M-Schema block.
    expect(mschema).not.toContain('# Table: orders');
    expect(mschema).not.toContain('(order_id, BIGINT.');
  });

  it('carries samples and honours descriptions off', () => {
    const withSamples = renderMacSqlBirdPrompt({ question: 'q', schema: keyed, template: 'macsql-mschema', samples: true });
    expect(withSamples).toContain('region VARCHAR FK->lookup.region, -- where the order was placed. Value examples: [north, south]');
    const bare = renderMacSqlBirdPrompt({ question: 'q', schema: keyed, template: 'macsql-mschema', descriptions: false });
    expect(bare).not.toContain('the id of the order.');
    expect(bare).toContain('  order_id BIGINT,\n');
  });

  it('spends the same column budget as the baseline card, which keeps the two arms paired', () => {
    const mschema = renderMacSqlBirdPrompt({ question: 'q', schema: keyed, template: 'macsql-mschema', schemaLines: 2 });
    expect(mschema).toContain('order_id BIGINT');
    expect(mschema).toContain('customer_id BIGINT');
    expect(mschema).not.toContain('region VARCHAR');
    expect(mschema).not.toContain('customers(');
    const empty = renderMacSqlBirdPrompt({ question: 'q', schema: [], template: 'macsql-mschema' });
    expect(empty).toContain('【Database schema】\n\n【Foreign keys】');
  });

  it('refuses a lossless claim when a column, comment or foreign key would drop', () => {
    const card = renderMacSqlCard(keyed);
    expect(card).toContain('(order_id, BIGINT. the id of the order.)');
    const prompt = renderMacSqlBirdPrompt({ question: 'q', schema: keyed, template: 'macsql-mschema' });
    // Every table, column, comment, sample option and foreign-key hint of the baseline survives.
    for (const table of keyed) {
      expect(prompt).toContain(`${table.table}(`);
      for (const column of table.columns) {
        expect(prompt).toContain(column.name);
        if (column.comment !== undefined) expect(prompt).toContain(column.comment);
      }
      for (const hint of table.foreignKeys ?? []) expect(prompt).toContain(hint);
    }
    expect(prompt).toContain('FK->customers.customer_id');
  });

  it('refuses examples like the template it is a card lever from', () => {
    expect(() =>
      assertTemplateCarries({
        template: 'macsql-mschema',
        examples: [{ question: 'How many orders?', sql: 'SELECT COUNT(*) FROM orders' }],
      }),
    ).toThrow(/has no slot for examples/);
  });

  it('fires the lossless guard on a damaged card, naming each loss kind', () => {
    const damaged = mschemaLosses(keyed, { samples: true }, 'orders(\n  order_id BIGINT\n)');
    expect(damaged.map((loss) => loss.kind).sort()).toEqual(['column', 'column', 'column', 'column', 'comment', 'comment', 'comment', 'foreign-key', 'foreign-key', 'samples', 'table']);
    expect(damaged.map((loss) => loss.detail)).toContain('orders.customer_id');
    expect(() => assertMSchemaLossless(keyed, {}, '')).toThrow(/the M-Schema card lost table orders/);
    expect(mschemaLosses([], {}, '')).toEqual([]);
    expect(assertMSchemaLossless(keyed, {}, renderMSchemaCard(keyed))).toBe(renderMSchemaCard(keyed));
  });

  it('treats malformed and empty foreign-key hints as no target', () => {
    const odd: SchemaTable[] = [
      {
        table: 't',
        columns: [{ name: 'a', type: 'TEXT' }, { name: 'b', type: 'TEXT' }],
        foreignKeys: ['not-a-hint', 't.a =   ', 't.a = u.id'],
      },
    ];
    const card = renderMSchemaCard(odd);
    expect(card).toContain('a TEXT FK->u.id');
    expect(card).not.toContain('FK-> ');
    expect(card).toContain('b TEXT');
  });

  it('keeps the token-budget policy in step with the baseline card', () => {
    const budgeted = renderMSchemaCard(keyed, { tokenBudget: 1000 });
    expect(budgeted).toContain('orders(');
    expect(renderMSchemaCard(keyed, { tokenBudget: 0 })).toBe('');
    expect(renderMSchemaCard(keyed, { tokenBudget: 40 })).toContain('order_id BIGINT');
  });
});

describe('the billable-tail levers', () => {
  const closing = TEMPLATE_SHAPES['macsql-bird'].closing;

  it('moves the closing instruction before the question and keeps every other byte in order', () => {
    const base = renderMacSqlBirdPrompt({
      question: 'How many orders?',
      schema,
      evidence: 'an order has items',
      template: 'macsql-bird',
    });
    const moved = renderMacSqlBirdPrompt({
      question: 'How many orders?',
      schema,
      evidence: 'an order has items',
      template: 'macsql-bird',
      closingFirst: true,
    });
    const tail = `\n\n${closing}`;
    expect(base.endsWith(tail)).toBe(true);
    const cut = base.lastIndexOf('\n【Question】\n');
    const expected = `${base.slice(0, cut)}\n${closing}\n\n${base.slice(cut + 1, base.length - tail.length)}`;
    expect(moved).toBe(expected);
    expect(moved.endsWith(closing)).toBe(false);
    expect(moved.indexOf(closing)).toBeLessThan(moved.lastIndexOf('\n【Question】\n'));
    // Same characters and same separators, reordered: only the closing line moved.
    expect(moved.length).toBe(base.length);
    expect(moved.split('\n').slice().sort()).toEqual(base.split('\n').slice().sort());
    // The option being absent or false leaves the shipped order byte-identical.
    expect(
      renderMacSqlBirdPrompt({ question: 'How many orders?', schema, evidence: 'an order has items', template: 'macsql-bird', closingFirst: false }),
    ).toBe(base);
  });

  it('keeps the join-path and working-note blocks after the evidence when the closing moves', () => {
    const moved = renderMacSqlBirdPrompt({
      question: 'q',
      schema,
      evidence: 'ev',
      template: 'macsql-bird',
      joinPaths: 'orders -> customers',
      reasoning: 'sql-like',
      closingFirst: true,
    });
    expect(moved.indexOf(closing)).toBeLessThan(moved.lastIndexOf('\n【Question】\n'));
    expect(moved.indexOf('【Evidence】')).toBeLessThan(moved.indexOf('【Join paths】'));
    expect(moved.indexOf('【Join paths】')).toBeLessThan(moved.indexOf(SQL_LIKE_RULES[0] as string));
    expect(moved.endsWith(SQL_LIKE_RULES[SQL_LIKE_RULES.length - 1] as string)).toBe(true);
    // The default order still ends on the closing line, which is the instruction being priced.
    const base = renderMacSqlBirdPrompt({ question: 'q', schema, evidence: 'ev', template: 'macsql-bird', joinPaths: 'orders -> customers' });
    expect(base.trimEnd().endsWith(closing)).toBe(true);
  });

  it('carries the closing-first order through the prompt builder and refuses it without a template', () => {
    const viaBuilder = buildSqlPrompt('q', schema, { template: 'macsql-bird', closingFirst: true });
    expect(viaBuilder.indexOf(closing)).toBeLessThan(viaBuilder.lastIndexOf('\n【Question】\n'));
    expect(() => buildSqlPrompt('q', schema, { closingFirst: true })).toThrow(/template prompt/);
    expect(() => buildSqlPrompt('q', schema, { userLeadOnly: true })).toThrow(/template prompt/);
  });

  it('sends only the fixed lead in the user turn when userLeadOnly is on', () => {
    const base = buildAskMessages({ question: 'How many orders?', schema, prompt: { template: 'macsql-bird' }, linking: false });
    const leadOnly = buildAskMessages({
      question: 'How many orders?',
      schema,
      prompt: { template: 'macsql-bird', userLeadOnly: true },
      linking: false,
    });
    expect(base.messages[1].content).toBe('Use the schema above.\nHow many orders?');
    expect(leadOnly.messages[1].content).toBe('Use the schema above.\n');
    expect(leadOnly.messages[0].content).toBe(base.messages[0].content);
    const off = buildAskMessages({
      question: 'How many orders?',
      schema,
      prompt: { template: 'macsql-bird', userLeadOnly: false },
      linking: false,
    });
    expect(off.messages[1].content).toBe(base.messages[1].content);
  });

  it('refuses userLeadOnly on a linked or template-less prompt and composes both levers independently', () => {
    expect(() =>
      buildAskMessages({ question: 'q', schema, prompt: { template: 'macsql-bird', userLeadOnly: true }, linking: true }),
    ).toThrow(/linking: false/);
    expect(() =>
      buildAskMessages({ question: 'q', schema, prompt: { template: 'macsql-bird', userLeadOnly: true } }),
    ).toThrow(/linking: false/);
    expect(() =>
      buildAskMessages({ question: 'q', schema, prompt: { userLeadOnly: true }, linking: false }),
    ).toThrow(/template prompt/);
    const both = buildAskMessages({
      question: 'How many orders?',
      schema,
      prompt: { template: 'macsql-bird', userLeadOnly: true, closingFirst: true },
      linking: false,
    });
    expect(both.messages[0].content).toBe(
      renderMacSqlBirdPrompt({ question: 'How many orders?', schema, template: 'macsql-bird', closingFirst: true }),
    );
    expect(both.messages[1].content).toBe('Use the schema above.\n');
  });

  it('reaches the provider request through the pipeline options', async () => {
    const sent: string[][] = [];
    const provider: LlmProvider = {
      id: 'capture',
      model: 'capture',
      complete: async (request) => {
        sent.push(request.messages.map((message) => message.content));
        return { text: '```sql\nSELECT 1\n```', model: 'capture' };
      },
    };
    const pipeline = createPipeline({
      provider,
      prompt: { template: 'macsql-bird', userLeadOnly: true, closingFirst: true },
      linking: false,
    });
    const result = await pipeline.ask({ question: 'How many orders?', schema });
    expect(result.sql).toBe('SELECT 1');
    expect(sent[0]?.[1]).toBe('Use the schema above.\n');
    expect(sent[0]?.[0]?.indexOf(closing)).toBeLessThan((sent[0]?.[0] ?? '').lastIndexOf('\n【Question】\n'));
  });
});
