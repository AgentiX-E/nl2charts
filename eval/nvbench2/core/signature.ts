/**
 * Semantic identity of a draft chart: a canonical signature for deduplication and a Jaccard
 * similarity for set selection.
 *
 * Two drafts that differ only in key order, in a channel's key order, or in the order of a filter's
 * operators are the same chart to the judge — so they must be the same candidate here. Conversely
 * the signature keeps the fields, aggregates, bins and filter literals, because those are exactly
 * the faces the judge compares and the faces the verifiers reason about.
 *
 * Similarity is over *atoms* rather than over the signature string: a candidate that swaps colour
 * for x shares its field atoms with the original and must be recognised as covering nearly the same
 * gold, because a gold set never repeats a chart.
 */
import { CHANNELS, type ChartDraft, type Channel } from './types.js';

/** Whether a value is an object and not an array. */
export function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `encoding` map of a draft, when it has one that is a record. */
export function encodingOf(chart: ChartDraft): Record<string, unknown> | undefined {
  const encoding = chart['encoding'];
  return isRecordLike(encoding) ? encoding : undefined;
}

/** One channel's spec as a record, or `undefined` when the channel is absent or a bare string. */
export function specOf(chart: ChartDraft, channel: Channel): Record<string, unknown> | undefined {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return undefined;
  const spec = encoding[channel];
  return isRecordLike(spec) ? spec : undefined;
}

/**
 * The field a channel names: a plain string, or the first element of a list.
 *
 * The reference judge takes the first element of a list field, and the corpus writes both forms, so
 * a candidate that read only the scalar form would report a gold as ungrounded and "fix" it.
 */
export function fieldOfSpec(spec: unknown): string | undefined {
  if (typeof spec === 'string') return spec;
  if (!isRecordLike(spec)) return undefined;
  const field = spec['field'];
  if (typeof field === 'string') return field;
  if (Array.isArray(field) && typeof field[0] === 'string') return field[0];
  return undefined;
}

/** The aggregate a channel names, when it names one. */
export function aggregateOfSpec(spec: unknown): string | undefined {
  if (!isRecordLike(spec)) return undefined;
  const aggregate = spec['aggregate'];
  return typeof aggregate === 'string' ? aggregate : undefined;
}

/** Deterministic JSON: object keys sorted, arrays in order, `undefined` written as null. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  if (isRecordLike(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The encoding keys the reference judge compares, in the order the signature writes them. */
const SPEC_KEYS = ['field', 'aggregate', 'bin', 'timeUnit', 'sort'] as const;

/** One channel spec reduced to the keys that make two specs the same chart. */
function canonicalSpec(spec: unknown): string {
  if (typeof spec === 'string') return JSON.stringify(spec);
  if (!isRecordLike(spec)) return 'null';
  const kept: Record<string, unknown> = {};
  for (const key of SPEC_KEYS) {
    if (spec[key] !== undefined) kept[key] = spec[key];
  }
  return canonicalJson(kept);
}

/** The `transform` list in canonical form, or `[]` when absent. */
function canonicalTransform(transform: unknown): string {
  if (!Array.isArray(transform) || transform.length === 0) return '[]';
  return canonicalJson(transform);
}

/**
 * The chart reduced to the three keys the judge reads: `mark`, `encoding`, `transform`.
 *
 * `undefined` when there is no valid mark or no encoding with at least one recognised channel. This
 * is the same reduction `chartOf` in `arm.ts` performs on a model reply; keeping a copy here lets
 * the pool normalise edits without importing the arm, which imports the pipeline.
 */
export function draftOf(entry: unknown): ChartDraft | undefined {
  if (!isRecordLike(entry)) return undefined;
  const mark = entry['mark'];
  if (typeof mark !== 'string' || !SPEC_MARKS_SET.has(mark)) return undefined;
  const encoding = entry['encoding'];
  if (!isRecordLike(encoding)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const channel of CHANNELS) {
    const spec = encoding[channel];
    if (spec === undefined) continue;
    if (!validSpec(spec)) return undefined;
    kept[channel] = spec;
  }
  if (Object.keys(kept).length === 0) return undefined;
  const draft: Record<string, unknown> = { mark, encoding: kept };
  const transform = entry['transform'];
  if (Array.isArray(transform) && transform.length > 0) draft['transform'] = transform;
  return draft;
}

/** Marks the corpus uses; a set for O(1) validation inside `draftOf`. */
const SPEC_MARKS_SET: ReadonlySet<string> = new Set(['bar', 'line', 'point', 'rect', 'arc', 'boxplot']);

/** Whether one channel spec is a field name or an object naming a field or an aggregate. */
function validSpec(spec: unknown): boolean {
  if (typeof spec === 'string') return spec.length > 0;
  if (!isRecordLike(spec)) return false;
  const field = spec['field'];
  const aggregate = spec['aggregate'];
  if (field !== undefined && typeof field !== 'string') return false;
  if (aggregate !== undefined && typeof aggregate !== 'string') return false;
  return field !== undefined || aggregate !== undefined;
}

/**
 * The canonical signature of a draft: mark, channels in `CHANNELS` order, canonical transform.
 *
 * Empty string for a value that is not a draft — a selector must not treat two unreadable values as
 * the same candidate.
 */
export function signatureOf(chart: ChartDraft): string {
  const mark = chart['mark'];
  if (typeof mark !== 'string') return '';
  const encoding = encodingOf(chart);
  const parts: string[] = [];
  if (encoding !== undefined) {
    for (const channel of CHANNELS) {
      const spec = encoding[channel];
      if (spec === undefined) continue;
      parts.push(`${channel}:${canonicalSpec(spec)}`);
    }
  }
  return `${mark.toLowerCase()}|${parts.join(';')}|${canonicalTransform(chart['transform'])}`;
}

/** The atoms whose overlap defines similarity: the mark, one per channel encoding, one per filter. */
export function atomsOf(chart: ChartDraft): string[] {
  const atoms: string[] = [];
  const mark = chart['mark'];
  if (typeof mark === 'string') atoms.push(`mark:${mark.toLowerCase()}`);
  const encoding = encodingOf(chart);
  if (encoding !== undefined) {
    for (const channel of CHANNELS) {
      const spec = encoding[channel];
      if (spec === undefined) continue;
      if (typeof spec === 'string') {
        atoms.push(`${channel}:${spec}`);
        continue;
      }
      if (!isRecordLike(spec)) continue;
      const field = fieldOfSpec(spec) ?? '';
      const aggregate = aggregateOfSpec(spec) ?? '';
      const bin = spec['bin'] === undefined ? '' : canonicalJson(spec['bin']);
      atoms.push(`${channel}:${field}:${aggregate}:${bin}`);
    }
  }
  const transform = chart['transform'];
  if (Array.isArray(transform)) {
    for (const entry of transform) {
      if (!isRecordLike(entry)) continue;
      if (isRecordLike(entry['filter'])) {
        const filter = entry['filter'];
        const field = typeof filter['field'] === 'string' ? filter['field'] : '';
        for (const key of Object.keys(filter).sort()) {
          if (key === 'field') continue;
          atoms.push(`filter:${field}:${key}=${canonicalJson(filter[key])}`);
        }
        continue;
      }
      for (const key of Object.keys(entry).sort()) {
        atoms.push(`transform:${key}=${canonicalJson(entry[key])}`);
      }
    }
  }
  return atoms;
}

/**
 * Jaccard similarity over atoms: 1 when two drafts are the same chart, 0 when they share nothing.
 *
 * Two charts with no atoms at all are given 0 rather than 1: an empty draft is not evidence that it
 * covers a slot, and giving it similarity 1 would let it suppress every later candidate.
 */
export function similarityOf(left: ChartDraft, right: ChartDraft): number {
  const a = new Set(atomsOf(left));
  const b = new Set(atomsOf(right));
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const atom of a) if (b.has(atom)) shared += 1;
  const union = a.size + b.size - shared;
  return shared / union;
}
