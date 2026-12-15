/**
 * The presentation contract, pinned to the package that owns it.
 *
 * `spec` freezes the port (`MARK_GROUPS`, `PRESENT_CONTRACT`), and `chart` owns the marks it
 * can draw (`MARKS`, `SERIES_TYPES`). This module does not restate either: it re-exports the
 * frozen values and adds the two readings a host wants — does the chart package still draw
 * exactly the marks the contract groups, and is the contract the same bytes it was when the
 * host was built. A hand-written second copy of the mark groups is the drift this module exists
 * to make impossible.
 *
 * `coreImportGraphHash` closes the other half of the claim: an optional presentation adapter may
 * be added without changing the core's dependency graph. It is a pure function over edges the
 * caller reads, because a package that reads its siblings' source has a build-order dependency
 * that a published package cannot have.
 */
import { MARKS } from '@agentix-e/nl2charts-chart';
import { MARK_GROUPS, PRESENT_CONTRACT } from '@agentix-e/nl2charts-spec/present';
import { ERROR_MAP, PRESENTATION_CODES } from './errors.js';
import { COMPONENT_SPECS, signatureOf } from './specs.js';

export { MARK_GROUPS, PRESENT_CONTRACT };

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * A fingerprint of the frozen mark contract.
 *
 * Over the *values*, in a fixed field order, so moving a key in the source does not change the
 * hash and changing a value does. A host that records this hash can tell a mark-contract change
 * from a rebuild.
 *
 * Scope, stated because this hash was once read as covering more: it hashes `PRESENT_CONTRACT`'s
 * keys, `MARK_GROUPS`' keys and the sorted marks of each group. It does **not** cover the five
 * component signatures in `COMPONENT_SPECS` or the error vocabulary in `ERROR_MAP` — a new prop
 * on `Nl2Chart` or a new presentation code leaves this value unchanged. Pin `hostContractDigest()`
 * when a host enforces all three; pin this one only when it enforces the marks alone.
 */
export function presentContractHash(): string {
  const canonical = [
    Object.keys(PRESENT_CONTRACT).sort().join(','),
    Object.keys(MARK_GROUPS).sort().join(','),
    Object.values(MARK_GROUPS)
      .map((marks) => [...marks].sort().join('+'))
      .join('|'),
  ].join('\u0000');
  return fnv1a(canonical);
}

/**
 * A fingerprint of the component table a host implements: every spec's name, data flag, rendered
 * signature and prop declarations, in declaration order.
 *
 * A host that pins this value notices a new prop, a changed `pageSize` type, a requiredness flip
 * or a component added to or removed from `COMPONENT_SPECS`.
 */
export function componentSignaturesHash(): string {
  const canonical = COMPONENT_SPECS.map((spec) =>
    [
      spec.name,
      spec.data ? 'data' : 'layout',
      signatureOf(spec),
      spec.props
        .map((prop) => `${prop.name}:${prop.type}:${prop.required ? 'required' : 'optional'}:${prop.description}`)
        .join(','),
    ].join('|'),
  ).join('\n');
  return fnv1a(canonical);
}

/**
 * A fingerprint of the error vocabulary a host maps: the presentation codes list and every
 * message, repair sentence and retryable flag in `ERROR_MAP`, sorted by code.
 */
export function presentationCodesHash(): string {
  const canonical = Object.keys(ERROR_MAP)
    .sort()
    .map((code) => {
      const mapping = (ERROR_MAP as Readonly<Record<string, { message: string; repair: string; retryable: boolean }>>)[
        code
      ] as { message: string; repair: string; retryable: boolean };
      return `${code}|${mapping.message}|${mapping.repair}|${mapping.retryable ? 'retryable' : 'final'}`;
    })
    .join('\n');
  return fnv1a([PRESENTATION_CODES.join(','), canonical].join('\u0000'));
}

/**
 * A fingerprint of the whole host contract: marks, component signatures and the error vocabulary.
 *
 * This is the value a host that renders, validates and maps failures should pin at startup, so a
 * drift in any of the three fails closed instead of rendering a different chart on one node.
 */
export function hostContractDigest(): string {
  return fnv1a([presentContractHash(), componentSignaturesHash(), presentationCodesHash()].join('\u0000'));
}

/**
 * Whether the contract's groups cover exactly the marks the chart package can draw.
 *
 * Both directions matter: a mark in `MARKS` that no group claims is unclassifiable, and a mark in
 * a group that `MARKS` does not contain is a group naming something no renderer draws. A set
 * comparison, not a length comparison — two errors of opposite sign would cancel in a count.
 */
export function markGroupsCoverChart(
  groups: Readonly<Record<string, readonly string[]>> = MARK_GROUPS,
  marks: readonly string[] = Object.keys(MARKS),
): boolean {
  const grouped = new Set<string>(Object.values(groups).flat());
  // Both directions, and the count is how the second one is caught: a group naming a mark the
  // renderer does not draw is the same defect as a mark no group claims, and `every` alone would
  // wave it through.
  if (grouped.size !== marks.length) return false;
  return marks.every((mark) => grouped.has(mark));
}

/**
 * A fingerprint of the core's internal import edges.
 *
 * The caller supplies the edges because only the caller can read them; this function owns the
 * definition of the hash, so two harnesses cannot disagree about what "unchanged" means. Sorted,
 * so the same edge set listed in two orders is the same graph.
 */
export function coreImportGraphHash(edges: readonly (readonly [string, string])[]): string {
  const canonical = edges
    .map(([from, to]) => `${from}>${to}`)
    .sort()
    .join('\n');
  return fnv1a(canonical);
}
