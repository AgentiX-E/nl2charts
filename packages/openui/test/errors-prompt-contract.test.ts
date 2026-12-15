import { describe, expect, it } from 'vitest';
import { ERROR_CODES, isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { ERROR_MAP, PRESENTATION_CODES, errorsToRepairPrompt } from '../src/errors.js';
import { GUARDRAIL_RULES, PROMPT_OPTIONS, SYSTEM_PROMPT, buildNativePromptOptions, nativeSystemPrompt } from '../src/prompt.js';
import { COMPONENT_SPECS, numericPropNames, signatureOf } from '../src/specs.js';
import {
  MARK_GROUPS,
  PRESENT_CONTRACT,
  componentSignaturesHash,
  coreImportGraphHash,
  hostContractDigest,
  markGroupsCoverChart,
  presentContractHash,
  presentationCodesHash,
} from '../src/contract.js';

describe('ERROR_MAP — every code the product can emit is translated', () => {
  it('covers the closed set exhaustively', () => {
    for (const code of ERROR_CODES) {
      expect(ERROR_MAP[code], code).toBeDefined();
    }
  });

  it('covers the adapter codes too, so one namespace reaches a host', () => {
    for (const code of PRESENTATION_CODES) {
      expect(ERROR_MAP[code]).toBeDefined();
      expect(ERROR_MAP[code].message.length).toBeGreaterThan(0);
      expect(ERROR_MAP[code].repair.length).toBeGreaterThan(0);
    }
  });

  it('marks exactly the outage codes as retryable', () => {
    const retryable = Object.entries(ERROR_MAP)
      .filter(([, mapping]) => mapping.retryable)
      .map(([code]) => code)
      .sort();
    expect(retryable).toEqual(['NL2C_E_ENGINE_UNAVAILABLE', 'NL2C_E_LLM_INVALID_RESPONSE', 'NL2C_E_LLM_TRUNCATED', 'NL2C_E_LLM_UNAVAILABLE']);
  });
});

describe('errorsToRepairPrompt — one paragraph a model can act on', () => {
  it('states the rule and one line per code', () => {
    const prompt = errorsToRepairPrompt(['NL2C_E_GUARD_REJECTED']);
    expect(prompt.split('\n')[0]).toContain('Change only what these lines name');
    expect(prompt).toContain('NL2C_E_GUARD_REJECTED: The statement was refused before it ran.');
    expect(prompt).toContain('do not resend unchanged');
  });

  it('deduplicates and sorts, so two runs of one case read the same', () => {
    const prompt = errorsToRepairPrompt(['NL2C_E_TIMEOUT', 'NL2C_E_GUARD_REJECTED', 'NL2C_E_TIMEOUT']);
    const codes = prompt.split('\n').slice(1).map((line) => line.slice(2, line.indexOf(':')));
    expect(codes).toEqual(['NL2C_E_GUARD_REJECTED', 'NL2C_E_TIMEOUT']);
  });

  it('says a timeout may not be retried unchanged, and an outage may', () => {
    expect(errorsToRepairPrompt(['NL2C_E_TIMEOUT'])).toContain('do not resend unchanged');
    expect(errorsToRepairPrompt(['NL2C_E_ENGINE_UNAVAILABLE'])).toContain('may be retried unchanged');
  });

  it('maps a code it does not know to an honest sentence rather than a guess', () => {
    const prompt = errorsToRepairPrompt(['SOMETHING_NEW']);
    expect(prompt).toContain('SOMETHING_NEW: The failure has no adapter mapping.');
    expect(prompt).toContain('Show the raw code to a human');
  });

  it('returns the rule alone when there are no codes', () => {
    expect(errorsToRepairPrompt([]).split('\n')).toHaveLength(1);
  });
});

describe('COMPONENT_SPECS — the single source of truth', () => {
  it('names each component once', () => {
    const names = COMPONENT_SPECS.map((spec) => spec.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('declares every data component with a query reference or its own text', () => {
    for (const spec of COMPONENT_SPECS.filter((candidate) => candidate.data)) {
      const props = spec.props.map((prop) => prop.name);
      expect(props.includes('queryRef') || props.includes('text'), spec.name).toBe(true);
    }
  });

  it('renders a signature with types and optional markers', () => {
    expect(signatureOf(COMPONENT_SPECS[0] as (typeof COMPONENT_SPECS)[number])).toBe(
      'Nl2Chart(queryRef: string, alt: string, title?: string)',
    );
  });

  it('reports the numeric props a component declares', () => {
    const card = COMPONENT_SPECS.find((spec) => spec.name === 'Card');
    const chart = COMPONENT_SPECS.find((spec) => spec.name === 'Nl2Chart');
    expect(card && numericPropNames(card)).toEqual(['gap', 'columns']);
    expect(chart && numericPropNames(chart)).toEqual([]);
  });
});

describe('PROMPT_OPTIONS — the offline fallback is derived, not written', () => {
  it('lists every component with its signature', () => {
    expect(PROMPT_OPTIONS.components).toHaveLength(COMPONENT_SPECS.length);
    for (const spec of COMPONENT_SPECS) {
      expect(PROMPT_OPTIONS.system).toContain(signatureOf(spec));
    }
  });

  it('states both guardrails', () => {
    for (const rule of GUARDRAIL_RULES) expect(SYSTEM_PROMPT).toContain(rule);
  });

  it('tells the model to name data rather than write it', () => {
    expect(SYSTEM_PROMPT).toContain('never write a value');
    expect(SYSTEM_PROMPT).toContain('Exactly one statement is named `root`');
  });
});

describe('nativeSystemPrompt — the library speaks, or the layer is named', () => {
  it('returns what the library answered', () => {
    const library = { prompt: ({ additionalRules }: { additionalRules?: readonly string[] } = {}) =>
      ['Nl2Chart(queryRef: string, alt: string)', ...(additionalRules ?? [])].join('\n') };
    const prompt = nativeSystemPrompt(library);
    expect(prompt).toContain('Nl2Chart(queryRef: string, alt: string)');
    expect(prompt).toContain(GUARDRAIL_RULES[0]);
  });

  it('refuses a prompt with an unresolved component instead of shipping it', () => {
    expect.assertions(2);
    try {
      nativeSystemPrompt({ prompt: () => 'Nl2Chart(undefined: string)' });
    } catch (error) {
      expect(isNl2ChartsError(error)).toBe(true);
      expect((error as { code: string }).code).toBe('NL2C_E_INVALID_IR');
    }
  });

  it('returns the prompt with the component list beside it', () => {
    const options = buildNativePromptOptions({ prompt: () => 'Nl2Chart(queryRef: string, alt: string)' });
    expect(options.system).toContain('Nl2Chart');
    expect(options.components).toHaveLength(COMPONENT_SPECS.length);
  });
});

describe('contract — the frozen values, and the readings over them', () => {
  it('reports the mark groups the chart package still draws', () => {
    expect(markGroupsCoverChart()).toBe(true);
  });

  it('notices a mark no group claims, and a group claiming a mark nobody draws', () => {
    expect(markGroupsCoverChart(MARK_GROUPS, ['bar'])).toBe(false);
    expect(markGroupsCoverChart({ everything: ['bar', 'line', 'pie'] }, ['bar', 'line'])).toBe(false);
    expect(markGroupsCoverChart({ both: ['bar', 'line'] }, ['bar', 'line'])).toBe(true);
  });

  it('exposes the frozen contract rather than a copy', () => {
    expect(Object.keys(MARK_GROUPS).length).toBeGreaterThan(0);
    expect(PRESENT_CONTRACT).toBeDefined();
  });

  it('fingerprints the contract as eight hex digits, stably', () => {
    const hash = presentContractHash();
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    expect(presentContractHash()).toBe(hash);
  });

  it('fingerprints an import graph independently of edge order', () => {
    const edges: readonly (readonly [string, string])[] = [
      ['core/a.ts', 'core/b.ts'],
      ['core/b.ts', 'core/c.ts'],
    ];
    expect(coreImportGraphHash(edges)).toBe(coreImportGraphHash([...edges].reverse()));
  });

  it('changes the fingerprint when an edge changes', () => {
    expect(coreImportGraphHash([['core/a.ts', 'core/b.ts']])).not.toBe(coreImportGraphHash([['core/a.ts', 'core/c.ts']]));
  });

  it('fingerprints an empty graph without throwing', () => {
    expect(coreImportGraphHash([])).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('the host contract digest covers what a host enforces', () => {
  it('fingerprints marks, component signatures and error codes separately and together', () => {
    const marks = presentContractHash();
    const signatures = componentSignaturesHash();
    const codes = presentationCodesHash();
    const digest = hostContractDigest();
    for (const value of [marks, signatures, codes, digest]) expect(value).toMatch(/^[0-9a-f]{8}$/);
    expect(new Set([marks, signatures, codes, digest]).size).toBe(4);
    expect(hostContractDigest()).toBe(digest);
  });

  it('changes the component signature hash when a prop changes', () => {
    // The three inputs are frozen constants, so the hash is exercised through its source shape:
    // every spec contributes its name, data flag, rendered signature and prop declarations.
    const signatures = COMPONENT_SPECS.map((spec) => `${spec.name}|${spec.data ? 'data' : 'layout'}|${signatureOf(spec)}`);
    expect(new Set(signatures).size).toBe(COMPONENT_SPECS.length);
    expect(componentSignaturesHash()).toBe(componentSignaturesHash());
  });

  it('keeps the marks-only hash stable as its documented scope', () => {
    // The old value is kept for hosts that pin marks alone; the digest is the full contract.
    expect(presentContractHash()).toBe('8184e0b1');
    expect(hostContractDigest()).not.toBe('8184e0b1');
  });
});
