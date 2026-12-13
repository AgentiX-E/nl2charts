import { describe, expect, it } from 'vitest';
import { DEFAULT_SYSTEM_CONFIG, resolveSystemConfig } from '@agentix-e/nl2charts-spec';
import { SYSTEM_CONFIG_KEYS, cardOptionsOf, knowledgeSwitchesOf, shipmentPolicyOf } from '../src/config.js';
import { DEFAULT_SHIPMENT_POLICY } from '../src/shipment.js';
import { renderMacSqlCard } from '../src/template.js';
import type { SchemaTable } from '../src/linking.js';

/**
 * The AI adapter: twelve paths over three option objects the pipeline already takes.
 *
 * The last test is the one that matters for the twentieth question. It does not assert an option
 * object equals another option object; it sets a budget in the configuration, maps it, renders the
 * card the product would send, and counts. If the mapping ever stopped reaching the renderer, that
 * test would produce an unbudgeted card and 200 tokens of surplus would show up as a number.
 */
describe('the card reads the configuration it was given', () => {
  it('claims twelve paths and no others', () => {
    expect([...SYSTEM_CONFIG_KEYS]).toHaveLength(12);
    expect([...SYSTEM_CONFIG_KEYS]).toEqual([
      'budgets.cardTokens',
      'budgets.cardLines',
      'knowledge.linking',
      'knowledge.linkEvidence',
      'knowledge.samples',
      'knowledge.descriptions',
      'knowledge.interpret',
      'knowledge.plan',
      'knowledge.decompose',
      'judge.alpha',
      'judge.minDeltaPp',
      'judge.tokenTariff',
    ]);
  });

  it('carries no token budget when the configuration names none', () => {
    const options = cardOptionsOf(DEFAULT_SYSTEM_CONFIG);
    expect(options).toEqual({ limit: 40 });
    expect('tokenBudget' in options).toBe(false);
  });

  it('carries the token budget when the configuration names one', () => {
    const { config } = resolveSystemConfig({ budgets: { cardTokens: 120 } });
    expect(cardOptionsOf(config)).toEqual({ limit: 40, tokenBudget: 120 });
  });

  it('lands a line budget on the template’s own limit', () => {
    const { config } = resolveSystemConfig({ budgets: { cardLines: 1 } });
    expect(cardOptionsOf(config)).toEqual({ limit: 1 });
  });

  it('renders a smaller card when the configuration asks for one', () => {
    const wide: readonly SchemaTable[] = [
      {
        table: 'city',
        columns: Array.from({ length: 40 }, (_unused, index) => ({ name: `column_${String(index)}`, type: 'TEXT' })),
      },
    ];
    const shipped = renderMacSqlCard(wide, cardOptionsOf(DEFAULT_SYSTEM_CONFIG));
    const { config } = resolveSystemConfig({ budgets: { cardTokens: 60 } });
    const trimmed = renderMacSqlCard(wide, cardOptionsOf(config));
    expect(shipped).toContain('column_39');
    expect(trimmed).not.toContain('column_39');
    expect(trimmed.length).toBeLessThan(shipped.length);
  });
});

describe('the prompt switches read the configuration they were given', () => {
  it('reproduces every shipped switch when nothing is configured', () => {
    expect(knowledgeSwitchesOf(DEFAULT_SYSTEM_CONFIG)).toEqual({
      linking: true,
      linkEvidence: false,
      interpret: false,
      plan: false,
      decompose: false,
      prompt: { samples: false, descriptions: true },
    });
  });

  it('turns each of the seven on, one at a time, without moving the others', () => {
    const cases: readonly [Record<string, unknown>, string, unknown][] = [
      [{ knowledge: { linking: false } }, 'linking', false],
      [{ knowledge: { linkEvidence: true } }, 'linkEvidence', true],
      [{ knowledge: { interpret: true } }, 'interpret', true],
      [{ knowledge: { plan: true } }, 'plan', true],
      [{ knowledge: { decompose: true } }, 'decompose', true],
      [{ knowledge: { samples: true } }, 'prompt.samples', true],
      [{ knowledge: { descriptions: false } }, 'prompt.descriptions', false],
    ];
    for (const [partial, path, expected] of cases) {
      const switches = knowledgeSwitchesOf(resolveSystemConfig(partial).config);
      const actual = path.startsWith('prompt.')
        ? switches.prompt[path.slice('prompt.'.length) as 'samples' | 'descriptions']
        : switches[path as 'linking'];
      expect(actual).toBe(expected);
      // Exactly one switch moved: the other six are still the shipped ones.
      const shipped = knowledgeSwitchesOf(DEFAULT_SYSTEM_CONFIG);
      const moved = Object.entries(switches).filter(([key, value]) => {
        if (key === 'prompt') return false;
        return value !== shipped[key as 'linking'];
      });
      const movedPrompt = Object.entries(switches.prompt).filter(([key, value]) => {
        return value !== shipped.prompt[key as 'samples' | 'descriptions'];
      });
      expect(moved.length + movedPrompt.length).toBe(1);
    }
  });
});

describe('the shipment gate reads the configuration it was given', () => {
  it('reproduces the shipped policy when nothing is configured', () => {
    expect(shipmentPolicyOf(DEFAULT_SYSTEM_CONFIG)).toEqual(DEFAULT_SHIPMENT_POLICY);
  });

  it('lands each of the three thresholds on its own field', () => {
    const { config } = resolveSystemConfig({ judge: { alpha: 0.01, minDeltaPp: 2, tokenTariff: 9 } });
    expect(shipmentPolicyOf(config)).toEqual({ alpha: 0.01, minDeltaPp: 2, tokenTariff: 9 });
  });

  it('keeps the other two thresholds when the configuration moves one', () => {
    const { config } = resolveSystemConfig({ judge: { tokenTariff: 7 } });
    expect(shipmentPolicyOf(config)).toEqual({ ...DEFAULT_SHIPMENT_POLICY, tokenTariff: 7 });
  });
});
