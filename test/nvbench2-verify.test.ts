import { describe, expect, it } from 'vitest';
import { groundingOf } from '../eval/nvbench2/core/intent.js';
import { verifyChart } from '../eval/nvbench2/core/verify.js';
import type { GroundingMap, SchemaView } from '../eval/nvbench2/core/types.js';

const SCHEMA: SchemaView = {
  columns: ['region', 'product', 'sales', 'year'],
  types: { region: 'category', product: 'category', sales: 'quantitative', year: 'quantitative' },
  examples: { region: ['East'] },
};

const GROUNDING: GroundingMap = groundingOf('Show average sales by region with sales above 10', SCHEMA);
const PLAIN: GroundingMap = groundingOf('Show the count of sales by region', SCHEMA);
const NO_CUES: GroundingMap = groundingOf('Show sales by region', SCHEMA);
const NONE: GroundingMap = groundingOf('nothing at all', SCHEMA);

describe('verify — structural checks', () => {
  it('refuses an unsupported mark and crashes on no encoding', () => {
    expect(verifyChart({ chart: { mark: 'pie', encoding: { x: 'region' } }, schema: SCHEMA, grounding: GROUNDING }))
      .toEqual({ ok: false, codes: ['E_MARK_UNSUPPORTED'], fixes: [], needsModel: true });
    expect(verifyChart({ chart: { mark: 5, encoding: {} }, schema: SCHEMA, grounding: GROUNDING }).codes)
      .toEqual(['E_MARK_UNSUPPORTED']);
    expect(verifyChart({ chart: { mark: 'bar' }, schema: SCHEMA, grounding: GROUNDING }))
      .toEqual({ ok: false, codes: ['E_NO_ENCODING'], fixes: [], needsModel: true });
    expect(verifyChart({ chart: { mark: 'bar', encoding: {} }, schema: SCHEMA, grounding: GROUNDING }))
      .toEqual({ ok: false, codes: ['E_NO_ENCODING'], fixes: [], needsModel: true });
  });

  it('accepts a clean chart with no findings', () => {
    const verdict = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(verdict).toEqual({ ok: true, codes: [], fixes: [], needsModel: false });
  });

  it('ignores a fieldless channel with no aggregate and allows a bare count', () => {
    const verdict = verifyChart({
      chart: { mark: 'bar', encoding: { x: {}, y: { aggregate: 'count' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.codes).toEqual([]);
  });

  it('refuses a bare count on x while accepting the heat-map colour count', () => {
    const onX = verifyChart({
      chart: { mark: 'bar', encoding: { x: { aggregate: 'count' }, y: { field: 'sales' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(onX).toEqual({ ok: false, codes: ['E_AGG_ILLEGAL'], fixes: [], needsModel: true });
    // 459 of 2,321 raw dev golds carry exactly this encoding: a rect heat map counts cells on
    // colour. Refusing it rejected every rect gold before round 519.
    const heat = verifyChart({
      chart: { mark: 'rect', encoding: { x: { field: 'region' }, y: { field: 'sales' }, color: { aggregate: 'count' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(heat).toEqual({ ok: true, codes: [], fixes: [], needsModel: false });
    const meanColor = verifyChart({
      chart: { mark: 'rect', encoding: { x: { field: 'region' }, color: { aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(meanColor.codes).toEqual(['E_AGG_ILLEGAL']);
  });
});

describe('verify — schema, type and aggregate errors', () => {
  it('proposes a grounded replacement for an unknown field and drops it when none exists', () => {
    const fixed = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'nope' }, y: { aggregate: 'count' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(fixed).toEqual({
      ok: false,
      codes: ['E_UNKNOWN_FIELD'],
      fixes: [{ kind: 'replace-field', channel: 'x', field: 'region' }],
      needsModel: false,
    });
    const dropped = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'nope' } } },
      schema: { columns: ['region'], types: { region: 'category' } },
      grounding: groundingOf('nothing', { columns: ['region'], types: { region: 'category' } }),
    });
    expect(dropped.fixes).toEqual([{ kind: 'drop-channel', channel: 'x' }]);
    expect(dropped.needsModel).toBe(false);
  });

  it('fails a type violation and repairs it with a compatible grounded column', () => {
    const fixed = verifyChart({
      chart: { mark: 'arc', encoding: { theta: { field: 'region', aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(fixed.codes).toEqual(['E_TYPE_CHANNEL']);
    expect(fixed.fixes).toEqual([{ kind: 'replace-field', channel: 'theta', field: 'sales' }]);
    expect(fixed.ok).toBe(false);
    expect(fixed.needsModel).toBe(false);
    const dropped = verifyChart({
      chart: { mark: 'arc', encoding: { theta: { field: 'region' } } },
      schema: { columns: ['region'], types: { region: 'category' } },
      grounding: groundingOf('region', { columns: ['region'], types: { region: 'category' } }),
    });
    expect(dropped.fixes).toEqual([{ kind: 'drop-channel', channel: 'theta' }]);
  });

  it('refuses the same field on two channels without asking the model', () => {
    const verdict = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'region' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(verdict).toEqual({ ok: false, codes: ['E_DUPLICATE_FIELD'], fixes: [], needsModel: false });
    const aggregate = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'region', aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(aggregate.codes).toEqual(['E_DUPLICATE_FIELD']);
  });

  it('refuses unknown aggregates, aggregates on x or color, and a fieldless non-count aggregate', () => {
    expect(verifyChart({
      chart: { mark: 'bar', encoding: { y: { field: 'sales', aggregate: 'median' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    })).toMatchObject({ ok: false, codes: ['E_AGG_ILLEGAL'], needsModel: true });
    expect(verifyChart({
      chart: { mark: 'bar', encoding: { y: { aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    })).toEqual({ ok: false, codes: ['E_AGG_ILLEGAL'], fixes: [], needsModel: true });
    const onX = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region', aggregate: 'count' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(onX.ok).toBe(false);
    expect(onX.codes).toContain('E_AGG_ILLEGAL');
    const onColor = verifyChart({
      chart: { mark: 'bar', encoding: { color: { field: 'region', aggregate: 'count' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(onColor.codes).toContain('E_AGG_ILLEGAL');
  });
});

describe('verify — grounding warnings', () => {
  it('warns on an ungrounded field and proposes the next grounded one', () => {
    const verdict = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region' }, color: { field: 'product' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.codes).toEqual(['W_UNGROUNDED']);
    expect(verdict.fixes).toEqual([{ kind: 'replace-field', channel: 'color', field: 'region' }]);
    expect(verdict.needsModel).toBe(false);
  });

  it('warns on an ungrounded field with no replacement and drops the channel', () => {
    const verdict = verifyChart({
      chart: { mark: 'bar', encoding: { color: { field: 'product' } } },
      schema: { columns: ['product'], types: { product: 'category' } },
      grounding: groundingOf('nothing', { columns: ['product'], types: { product: 'category' } }),
    });
    expect(verdict.codes).toEqual(['W_UNGROUNDED']);
    expect(verdict.fixes).toEqual([{ kind: 'drop-channel', channel: 'color' }]);
  });

  it('warns when an aggregate disagrees with a non-empty cue set and stays silent when there are no cues', () => {
    const disagree = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: PLAIN,
    });
    expect(disagree.codes).toEqual(['W_AGG_UNGROUNDED']);
    expect(disagree.ok).toBe(true);
    const silent = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'region' }, y: { field: 'sales', aggregate: 'mean' } } },
      schema: SCHEMA,
      grounding: NO_CUES,
    });
    expect(silent.codes).toEqual([]);
  });

  it('deduplicates a code and a fix raised twice for the same channel', () => {
    const verdict = verifyChart({
      chart: { mark: 'bar', encoding: { color: { field: 'year' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(verdict.codes).toEqual(['E_TYPE_CHANNEL', 'W_UNGROUNDED']);
    expect(verdict.fixes).toEqual([{ kind: 'replace-field', channel: 'color', field: 'region' }]);
    const twoUnknown = verifyChart({
      chart: { mark: 'bar', encoding: { x: { field: 'nope' }, y: { field: 'nope2' } } },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(twoUnknown.codes).toEqual(['E_UNKNOWN_FIELD']);
    expect(twoUnknown.fixes).toHaveLength(2);
  });
});

describe('verify — transforms', () => {
  const base = { mark: 'bar', encoding: { x: { field: 'region' }, y: { aggregate: 'count' } } };

  it('ignores a non-array transform, non-record entries and non-filter entries', () => {
    expect(verifyChart({ chart: { ...base, transform: 'x' }, schema: SCHEMA, grounding: GROUNDING }).codes).toEqual([]);
    const verdict = verifyChart({
      chart: { ...base, transform: [{ filter: 'x' }, { calculate: 'a' }, 'skip'] },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(verdict.codes).toEqual([]);
  });

  it('fails an unknown or missing filter field and never offers a repair', () => {
    expect(verifyChart({
      chart: { ...base, transform: [{ filter: { nope: 1 } }] },
      schema: SCHEMA,
      grounding: GROUNDING,
    })).toEqual({ ok: false, codes: ['E_UNKNOWN_FIELD'], fixes: [], needsModel: true });
    expect(verifyChart({
      chart: { ...base, transform: [{ filter: { field: 'nope', gte: 2 } }] },
      schema: SCHEMA,
      grounding: GROUNDING,
    }).codes).toEqual(['E_UNKNOWN_FIELD']);
  });

  it('warns on an ungrounded filter field once and accepts a grounded one', () => {
    const warned = verifyChart({
      chart: { ...base, transform: [{ filter: { field: 'product', gte: 2 } }, { filter: { field: 'product', gte: 2 } }] },
      schema: SCHEMA,
      grounding: GROUNDING,
    });
    expect(warned.ok).toBe(true);
    expect(warned.codes).toEqual(['W_FILTER_UNGROUNDED']);
    expect(verifyChart({
      chart: { ...base, transform: [{ filter: { field: 'sales', gte: 2 } }] },
      schema: SCHEMA,
      grounding: NONE,
    }).codes).toEqual(['W_UNGROUNDED', 'W_FILTER_UNGROUNDED']);
    expect(verifyChart({
      chart: { ...base, transform: [{ filter: { field: 'region', gte: 2 } }] },
      schema: SCHEMA,
      grounding: GROUNDING,
    }).codes).toEqual([]);
  });
});
