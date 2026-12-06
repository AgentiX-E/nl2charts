/**
 * The system prompt, derived from the component table rather than written beside it.
 *
 * A prompt with a hand-written component list drifts from the components the host implements:
 * the prose gains a component nobody registered, or keeps one that was renamed, and the failure
 * appears as a model inventing a component — which reads like a model problem and is a bookkeeping
 * one. So the prompt is rendered from `COMPONENT_SPECS`, and the signatures it quotes are the
 * signatures the library was built from.
 *
 * Two paths, and the difference between them is measurable:
 *
 * - `nativeSystemPrompt(library)` asks the host's own library for its prompt. That is the path
 *   the shipped arms use, because the library knows its own grammar (types, optional markers,
 *   how it spells a nested component) and a prompt that re-spells them is a second grammar.
 * - `SYSTEM_PROMPT` is the offline fallback for a host that has no library object — a server
 *   generating a prompt to hand to a model that will reply elsewhere.
 *
 * The guardrail rules are appended through the library's own `additionalRules` extension point
 * rather than pasted into the text, so they are present on every path and cannot be forgotten by
 * one of them.
 */
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { COMPONENT_SPECS, signatureOf } from './specs.js';
import type { ComponentSpec } from './specs.js';

/** The two rules a model breaks most often, stated once. */
export const GUARDRAIL_RULES = [
  'Pass exactly the arguments each signature lists, in that order, and never invent a component that is not listed.',
  'When you delete a statement, resend `root` in the same patch so no reference is left dangling.',
] as const;

export interface PromptOptions {
  /** The system prompt, complete. */
  readonly system: string;
  /** One line per component, in table order. */
  readonly components: readonly string[];
}

/** What a host library must expose for this module: one method, no framework. */
export interface PromptLibrary {
  prompt(options?: { readonly additionalRules?: readonly string[] }): string;
}

function componentLines(specs: readonly ComponentSpec[]): readonly string[] {
  return specs.map((spec) => `- ${signatureOf(spec)} — ${spec.summary}`);
}

const PREFIX = [
  'You describe a dashboard as named statements, one per line: `name = Component(...)`.',
  'Name the result set a component draws (`queryRef`); never write a value, a literal or an array of numbers.',
  'Exactly one statement is named `root`.',
].join('\n');

/**
 * The offline prompt: everything the table knows, and nothing it does not.
 *
 * It is a fallback, not a second opinion — a host with a library should use `nativeSystemPrompt`,
 * because only the library can state its own grammar.
 */
export const PROMPT_OPTIONS: PromptOptions = {
  system: [PREFIX, 'Components:', ...componentLines(COMPONENT_SPECS), 'Rules:', ...GUARDRAIL_RULES.map((rule) => `- ${rule}`)].join('\n'),
  components: componentLines(COMPONENT_SPECS),
};

/** The static fallback as one string, for a host that stores a prompt rather than options. */
export const SYSTEM_PROMPT = PROMPT_OPTIONS.system;

/**
 * The prompt, as the host's library states it.
 *
 * The result is checked for the literal `undefined` before it is returned. A library that
 * resolves a component name to nothing renders `Nl2Chart(undefined)` and the model faithfully
 * copies it; the resulting failure looks like a model that cannot follow a signature. Refusing
 * here names the layer that was actually wrong.
 */
export function nativeSystemPrompt(library: PromptLibrary): string {
  const prompt = library.prompt({ additionalRules: GUARDRAIL_RULES });
  if (/\bundefined\b/.test(prompt)) {
    throw toNl2ChartsError(
      'NL2C_E_INVALID_IR',
      'the library prompt contains an undefined component or argument; the library and the component table disagree',
      undefined,
      { length: prompt.length },
    );
  }
  return prompt;
}

/** The native prompt with the component list beside it, which is what a prompt card shows. */
export function buildNativePromptOptions(library: PromptLibrary): PromptOptions {
  return { system: nativeSystemPrompt(library), components: componentLines(COMPONENT_SPECS) };
}
