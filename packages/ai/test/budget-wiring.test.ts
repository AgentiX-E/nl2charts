import { describe, expect, it } from 'vitest';
import { renderMacSqlBirdPrompt } from '../src/template.js';
import { buildSqlPrompt } from '../src/pipeline.js';
import { renderSchemaCard } from '../src/linking.js';
import { resolvePrompt, SHIPPED_SQL } from '../src/recipe.js';
import type { SchemaTable } from '../src/linking.js';

const schema: readonly SchemaTable[] = [
  {
    table: 'orders',
    columns: [
      { name: 'id', type: 'BIGINT' },
      { name: 'customer_id', type: 'BIGINT' },
      { name: 'note', type: 'VARCHAR', comment: 'A long free-text note that costs tokens to send.' },
      { name: 'total', type: 'DOUBLE' },
    ],
    foreignKeys: ['orders.customer_id = customers.id'],
  },
  {
    table: 'customers',
    columns: [
      { name: 'id', type: 'BIGINT' },
      { name: 'name', type: 'VARCHAR' },
    ],
  },
];

describe('a token budget reaches every card renderer', () => {
  it('trims the MAC-SQL template card when the budget is given', () => {
    const full = renderMacSqlBirdPrompt({ question: 'total per customer', schema, template: 'macsql-bird', descriptions: true });
    const tight = renderMacSqlBirdPrompt({ question: 'total per customer', schema, template: 'macsql-bird', descriptions: true, tokenBudget: 30 });
    expect(tight.length).toBeLessThan(full.length);
    expect(tight).toContain('【Database schema】');
    expect(full).toContain('note');
  });

  it('forwards PromptOptions.tokenBudget through buildSqlPrompt for the template', () => {
    const full = buildSqlPrompt('total per customer', schema, { template: 'macsql-bird', dialect: 'SQLite', descriptions: true });
    const tight = buildSqlPrompt('total per customer', schema, { template: 'macsql-bird', dialect: 'SQLite', descriptions: true, tokenBudget: 30 });
    expect(tight.length).toBeLessThan(full.length);
  });

  it('trims the assembled card by tokens and drops a table with no surviving column', () => {
    const card = renderSchemaCard(schema, 40, { descriptions: true, tokenBudget: 1, foreignKeys: true });
    expect(card).toBe('');
    const roomy = renderSchemaCard(schema, 40, { descriptions: true, tokenBudget: 12, foreignKeys: true });
    expect(roomy).toContain('orders(id BIGINT');
    expect(roomy).not.toContain('note');
    expect(roomy).toContain('join: orders.customer_id = customers.id');
  });

  it('keeps the assembled card byte-identical when no token budget is set', () => {
    expect(renderSchemaCard(schema, 40, { descriptions: true })).toBe(
      'orders(id BIGINT, customer_id BIGINT, note VARCHAR -- A long free-text note that costs tokens to send., total DOUBLE)\ncustomers(id BIGINT, name VARCHAR)',
    );
  });

  it('carries a token budget through a recipe payload only when present', () => {
    expect('tokenBudget' in resolvePrompt(SHIPPED_SQL, { dialect: 'SQLite' })).toBe(false);
    expect(resolvePrompt(SHIPPED_SQL, { dialect: 'SQLite', tokenBudget: 400 }).tokenBudget).toBe(400);
  });
});
