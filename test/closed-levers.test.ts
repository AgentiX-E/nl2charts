/**
 * A machine-readable memory of closed experiments.
 *
 * Round 245 proposed a "backbone upgrade" experiment as the next paid step. Round 246 found,
 * on reading the repository's own benchmark ledger, that this experiment had already been run
 * twice (`S1-b` and `45090651019`) and that its verdict at the frontier was negative (-2.09pp,
 * p=0.341, ¥110.08). The proposal was wrong only because the conclusions live in a 600 KB
 * prose document and no gate asks "has this lever already been closed?".
 *
 * These tests pin the contract of the registry that closes that gap: a dispatch naming a
 * closed lever is refused before it spends a call, an open or unknown lever passes, and a
 * malformed entry is an issue rather than a silent fall-through. Nothing here mocks a model;
 * the registry is data and the assertions are arithmetic over that data.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type LeverEntry,
  type LeverRegistry,
  assertNotClosed,
  validateRegistry,
} from '../tools/check-closed-levers.mjs';

const shippedRegistry = (): LeverRegistry =>
  JSON.parse(readFileSync(new URL('../eval/baseline/closed-levers.json', import.meta.url), 'utf8'));

const entry = (over: Partial<LeverEntry> = {}): LeverEntry => ({
  id: 'backbone-wide',
  domain: 'text2sql',
  verdict: 'closed',
  evidence: '45090651019',
  reason: 'wide base scored -2.09pp at the frontier, p=0.341, ¥110.08',
  ...over,
});

const registry = (entries: readonly LeverEntry[]): LeverRegistry => ({
  note: 'test registry',
  levers: [...entries],
});

describe('the closed-lever registry is structurally complete', () => {
  it('accepts a well-formed closed entry', () => {
    expect(validateRegistry(registry([entry()]))).toEqual([]);
  });

  it('accepts an open entry without evidence', () => {
    expect(validateRegistry(registry([entry({ verdict: 'open', evidence: undefined, reason: 'not run' })]))).toEqual([]);
  });

  it('refuses a closed entry that names no evidence', () => {
    const issues = validateRegistry(registry([entry({ evidence: undefined })]));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join(' ')).toMatch(/evidence/i);
  });

  it('refuses a closed entry that names no reason', () => {
    const issues = validateRegistry(registry([entry({ reason: '' })]));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join(' ')).toMatch(/reason/i);
  });

  it('refuses duplicate ids, so an alias cannot hide a closed verdict', () => {
    const issues = validateRegistry(registry([entry(), entry({ domain: 'text2viz' })]));
    expect(issues.join(' ')).toMatch(/duplicate/i);
  });

  it('refuses an unknown verdict instead of reading it as open', () => {
    const issues = validateRegistry(registry([entry({ verdict: 'maybe' as never })]));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join(' ')).toMatch(/verdict/i);
  });

  it('refuses an unknown domain', () => {
    const issues = validateRegistry(registry([entry({ domain: 'sql' as never })]));
    expect(issues.join(' ')).toMatch(/domain/i);
  });
});

describe('a dispatch naming a closed lever is refused before it spends', () => {
  const reg = registry([
    entry(),
    entry({ id: 'synthetic-examples', evidence: '45040430602', reason: 'frontier at 66.58%' }),
    entry({ id: 'next-frontier', verdict: 'open', evidence: undefined, reason: 'candidate' }),
  ]);

  it('names the closed lever, its evidence and its reason in the refusal', () => {
    const verdict = assertNotClosed('backbone-wide', reg);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/backbone-wide/);
    expect(verdict.reason).toMatch(/45090651019/);
    expect(verdict.reason).toMatch(/-2\.09pp/);
  });

  it('lets an open lever through', () => {
    expect(assertNotClosed('next-frontier', reg).allowed).toBe(true);
  });

  it('lets an unregistered lever through but flags it as unregistered', () => {
    const verdict = assertNotClosed('brand-new-mechanism', reg);
    expect(verdict.allowed).toBe(true);
    expect(verdict.unregistered).toBe(true);
  });

  it('resolves a closed lever through its declared alias', () => {
    const aliased = registry([
      entry({ aliases: ['wide-base', 'deepseek-v4-pro'] }),
    ]);
    expect(assertNotClosed('deepseek-v4-pro', aliased).allowed).toBe(false);
    expect(assertNotClosed('wide-base', aliased).allowed).toBe(false);
  });

  it('refuses to resolve an alias that collides with another lever id', () => {
    const colliding = registry([
      entry({ aliases: ['synthetic-examples'] }),
      entry({ id: 'synthetic-examples', evidence: 'x', reason: 'y' }),
    ]);
    expect(validateRegistry(colliding).join(' ')).toMatch(/alias/i);
  });
});

/**
 * Round 247 found a live hole in the shipped registry. Rounds 245 and 246 both re-proposed
 * "switch to another vendor / a stronger second provider" as the next paid step, and the guard
 * let it through: the cross-vendor route was never registered even though run `40817333043`
 * measured it (−1.11pp, selector buried a +2.7pp ceiling) and `42733442619` showed its reasoning
 * endpoint only works under an explicit capability declaration. A guard that misses the exact
 * lever the team keeps re-proposing is a guard that did not close the root cause. These tests
 * pin that every spelling of that route now resolves to a closed verdict.
 */
describe('the shipped registry closes routes the team keeps re-proposing', () => {
  const shipped = shippedRegistry();

  it('is structurally valid as shipped', () => {
    expect(validateRegistry(shipped)).toEqual([]);
  });

  it.each([
    'cross-vendor',
    'vendor-switch',
    'second-provider',
    'zhipu-second',
    'glm-second',
    'cross-model-pool',
  ])('resolves %s to a closed cross-vendor verdict', (name) => {
    const verdict = assertNotClosed(name, shipped);
    expect(verdict.allowed).toBe(false);
    expect(verdict.unregistered).toBe(false);
  });

  it('quotes the cross-vendor evidence run in the refusal', () => {
    const verdict = assertNotClosed('cross-vendor', shipped);
    expect(verdict.reason).toMatch(/40817333043/);
  });

  it('records that the reasoning endpoint needed a capability declaration, not a bigger budget', () => {
    const verdict = assertNotClosed('cross-vendor', shipped);
    expect(verdict.reason).toMatch(/capabilit/i);
  });
});

/**
 * Round 248 found a second live hole in the same guard. `resolveLever` compared names with
 * exact string equality, so a dispatch could re-propose a closed lever merely by respelling it:
 * "Cross-Vendor", "CROSS-VENDOR", " cross-vendor ", "cross_vendor" and "cross vendor" were all
 * reported as unregistered and waved through. A memory that capitalization can evade is not a
 * memory — it reopens exactly the ¥110-class route the registry exists to keep shut. These tests
 * pin one normalization (trim, lowercase, fold every non-alphanumeric run to '-') applied to ids,
 * aliases and lookups alike, and the collision check moved onto the same normalized keys so the
 * fix cannot create a shadowed verdict.
 */
describe('a closed lever cannot be evaded by respelling its name', () => {
  const shipped = shippedRegistry();

  it.each([
    'Cross-Vendor',
    'CROSS-VENDOR',
    ' cross-vendor ',
    'cross_vendor',
    'cross vendor',
  ])('refuses %s as the closed cross-vendor route', (name) => {
    const verdict = assertNotClosed(name, shipped);
    expect(verdict.allowed).toBe(false);
    expect(verdict.unregistered).toBe(false);
  });

  it.each([
    'DeepSeek-V4-Pro',
    'MACSQL_BIRD_OS',
    ' self-taught-CoT ',
  ])('refuses %s as a respelled alias of a closed lever', (name) => {
    expect(assertNotClosed(name, shipped).allowed).toBe(false);
  });

  it('still passes a genuinely new, unrelated mechanism', () => {
    const verdict = assertNotClosed('gradient-free-annealing-optimizer', shipped);
    expect(verdict.allowed).toBe(true);
    expect(verdict.unregistered).toBe(true);
  });

  it('reports a normalized alias/id collision as an issue', () => {
    const colliding = registry([
      entry({ aliases: ['cross_vendor'] }),
      entry({ id: 'cross-vendor', evidence: 'x', reason: 'y' }),
    ]);
    expect(validateRegistry(colliding).join(' ')).toMatch(/alias|collision/i);
  });

  it('refuses the two round-415 retired tail levers and their aliases', () => {
    const shipped = shippedRegistry();
    for (const name of ['tail-user-lead', 'User-Lead-Only', 'tail-closing-first', 'closing_first']) {
      const verdict = assertNotClosed(name, shipped);
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toMatch(/closed/i);
    }
    const ids = shipped.levers.map((lever) => lever.id);
    expect(ids).toContain('tail-user-lead');
    expect(ids).toContain('tail-closing-first');
    expect(shipped.levers.filter((lever) => lever.domain === 'text2sql')).toHaveLength(18);
  });
});
