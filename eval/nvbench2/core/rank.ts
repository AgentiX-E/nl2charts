/**
 * Candidate scoring and the F1@3 slot selector.
 *
 * The judge reads `predictions.slice(0, k)` with k = 3, so the selector's output is an *ordered
 * triple*, not a wider list. Two things follow, and both are implemented here:
 *
 * 1. **Score each candidate by evidence, not by origin.** The features are grounding (does the
 *    question mention its fields), type compatibility (does each field sit on a channel the corpus
 *    allows its kind), role prior (does the channel carry an aggregate or a field of that kind,
 *    from the corpus census), cue agreement (do the question's aggregate / mark / bin / group /
 *    filter cues match) and model support (was it the model's own first choice).
 * 2. **Select a set, not a list.** A gold set never contains the same chart twice, so the marginal
 *    value of a candidate is its hit probability discounted by how much it overlaps what is already
 *    chosen. The greedy pass is the standard submodular coverage rule and is exact enough for k = 3.
 *
 * `verify.ts` runs first: a candidate with a hard verification error is never selected, whatever its
 * probability, because it cannot equal a gold the judge would accept.
 */
import {
  CHANNELS,
  DEFAULT_WEIGHTS,
  SELECT_K,
  type Channel,
  type ChartCandidate,
  type ChartDraft,
  type Features,
  type GroundingMap,
  type SchemaView,
  type Scored,
  type Selection,
  type Weights,
} from './types.js';
import { columnTokens } from './intent.js';
import { aggregateOfSpec, encodingOf, fieldOfSpec, isRecordLike, similarityOf } from './signature.js';
import { verifyChart } from './verify.js';

/** One encoded channel of a draft, flattened for scoring. */
interface EncodedChannel {
  readonly channel: Channel;
  readonly field: string | undefined;
  readonly aggregate: string | undefined;
  readonly spec: Record<string, unknown> | undefined;
}

/** The encoded channels of a draft, in `CHANNELS` order. */
function encodedOf(chart: ChartDraft): EncodedChannel[] {
  const encoding = encodingOf(chart);
  if (encoding === undefined) return [];
  const out: EncodedChannel[] = [];
  for (const channel of CHANNELS) {
    const spec = encoding[channel];
    if (spec === undefined) continue;
    out.push({
      channel,
      field: fieldOfSpec(spec),
      aggregate: aggregateOfSpec(spec),
      spec: isRecordLike(spec) ? spec : undefined,
    });
  }
  return out;
}

/**
 * The corpus's channel-role prior for one channel.
 *
 * Values are read off the published census rather than guessed: color is categorical in every
 * encoding that names a field, theta and size are quantitative, x never carries an aggregate, and
 * y is where an aggregate goes when there is one. A less typical assignment is not forbidden — the
 * type verifier already speaks for hard errors — it simply earns a lower prior.
 */
export function rolePriorOf(channel: Channel, spec: Record<string, unknown> | undefined, schema: SchemaView): number {
  const aggregate = aggregateOfSpec(spec);
  const field = fieldOfSpec(spec);
  const type = field === undefined ? undefined : schema.types[field];
  if (channel === 'x') return aggregate === undefined ? 1 : 0;
  if (channel === 'color') return aggregate === undefined && (type === 'category' || type === undefined) ? 1 : 0.2;
  if (channel === 'theta') {
    if (aggregate !== undefined) return 1;
    return type === 'quantitative' || type === undefined ? 0.9 : 0.3;
  }
  if (channel === 'size') return type === 'quantitative' || type === undefined ? 1 : 0.3;
  if (aggregate !== undefined) return 1;
  return type === 'category' ? 0.7 : 0.6;
}

/** The edit families that carry an indicator; `model` is the reference category. */
function sourceIndicatorsOf(candidate: ChartCandidate): Pick<Features, 'sourceSwap' | 'sourceReplace' | 'sourceAggregate' | 'sourceTransform' | 'sourceMirror' | 'sourceCoerce' | 'sourceAxis'> {
  return {
    sourceSwap: candidate.source === 'swap' ? 1 : 0,
    sourceReplace: candidate.source === 'replace' ? 1 : 0,
    sourceAggregate: candidate.source === 'aggregate' ? 1 : 0,
    sourceTransform: candidate.source === 'transform' ? 1 : 0,
    sourceMirror: candidate.source === 'mirror' ? 1 : 0,
    sourceCoerce: candidate.source === 'coerce' ? 1 : 0,
    sourceAxis: candidate.source === 'axis' ? 1 : 0,
  };
}

/**
 * Tokens of a phrase for the question-support feature: camelCase and snake_case split, normalised,
 * stemmed, deduplicated and restricted to length >= 2.
 */
function supportTokens(text: string): string[] {
  return columnTokens(text).filter((token) => token.length >= 2);
}

/**
 * The channel preference for a declared field type, from the corpus role schema.
 *
 * `quantitative` prefers `y`/`theta`/`size` and is neutral on `x`; `temporal` prefers `x`;
 * `category` prefers `x`/`color` and is neutral elsewhere; any other pairing scores 0.
 */
export function schemaRoleOf(channel: Channel, type: string | undefined): number {
  if (type === 'quantitative') return channel === 'y' || channel === 'theta' || channel === 'size' ? 1 : channel === 'x' ? 0.5 : 0;
  if (type === 'temporal') return channel === 'x' ? 1 : 0;
  if (type === 'category') return channel === 'x' || channel === 'color' ? 1 : 0.5;
  return 0;
}

/**
 * The features of one candidate, each in [0, 1].
 *
 * `question` feeds `questionSupport`, the mean over encoded fields of the share of a field's
 * tokens that the question names; an empty question leaves it at 0, which is what the pre-round-507
 * callers and unit probes of the five shared features see.
 */
export function featuresOf(candidate: ChartCandidate, schema: SchemaView, grounding: GroundingMap, question = ''): Features {
  const encoded = encodedOf(candidate.chart);
  const indicators = sourceIndicatorsOf(candidate);
  if (encoded.length === 0) {
    return {
      grounding: 0,
      typeCompat: 0,
      rolePrior: 0,
      cueAgreement: 0.5,
      modelSupport: modelSupportOf(candidate),
      ...indicators,
      questionSupport: 0,
      schemaRoleCompat: 0,
    };
  }
  let groundingSum = 0;
  let compatSum = 0;
  let priorSum = 0;
  const fields = new Set<string>();
  for (const entry of encoded) {
    if (entry.field === undefined) {
      compatSum += 1;
    } else {
      fields.add(entry.field);
      groundingSum += grounding.byField.get(entry.field)?.[0]?.score ?? 0;
      compatSum += isCompatible(entry.channel, schema.types[entry.field]) ? 1 : 0;
    }
    priorSum += rolePriorOf(entry.channel, entry.spec, schema);
  }
  const cues = grounding.cues;
  const components: number[] = [];
  if (cues.aggregates.length > 0) {
    const wanted = cues.aggregates as readonly string[];
    components.push(encoded.some((entry) => entry.aggregate !== undefined && wanted.includes(entry.aggregate)) ? 1 : 0);
  }
  if (cues.marks.length > 0) {
    const wanted = cues.marks as readonly string[];
    components.push(typeof candidate.chart['mark'] === 'string' && wanted.includes(candidate.chart['mark']) ? 1 : 0);
  }
  if (cues.bin) {
    components.push(encoded.some((entry) => entry.channel === 'x' && entry.spec !== undefined && entry.spec['bin'] !== undefined) ? 1 : 0);
  }
  if (cues.groupBy) components.push(fields.size >= 2 ? 1 : 0);
  if (cues.filters.length > 0) components.push(hasFilter(candidate.chart) ? 1 : 0);
  const cueAgreement = components.length === 0 ? 0.5 : components.reduce((sum, value) => sum + value, 0) / components.length;
  const questionTokens = new Set(supportTokens(question));
  let supportSum = 0;
  let roleSum = 0;
  let fielded = 0;
  for (const entry of encoded) {
    if (entry.field === undefined) continue;
    fielded += 1;
    const fieldTokens = supportTokens(entry.field);
    if (fieldTokens.length > 0 && questionTokens.size > 0) {
      const shared = fieldTokens.filter((token) => questionTokens.has(token)).length;
      supportSum += shared / fieldTokens.length;
    }
    roleSum += schemaRoleOf(entry.channel, schema.types[entry.field]);
  }
  return {
    grounding: groundingSum / encoded.length,
    typeCompat: compatSum / encoded.length,
    rolePrior: priorSum / encoded.length,
    cueAgreement,
    modelSupport: modelSupportOf(candidate),
    ...indicators,
    questionSupport: fielded === 0 ? 0 : supportSum / fielded,
    schemaRoleCompat: fielded === 0 ? 0 : roleSum / fielded,
  };
}

/** Type compatibility, duplicated locally so scoring has no import cycle through the verifier. */
function isCompatible(channel: Channel, type: string | undefined): boolean {
  if (type === undefined) return true;
  if (channel === 'theta' || channel === 'size') return type === 'quantitative';
  if (channel === 'color') return type === 'category';
  return true;
}

/** Whether the draft carries at least one filter transform. */
function hasFilter(chart: ChartDraft): boolean {
  const transform = chart['transform'];
  if (!Array.isArray(transform)) return false;
  return transform.some((entry) => isRecordLike(entry) && isRecordLike(entry['filter']));
}

/** How much the model's own reply supports this candidate: 1 for its first chart, lower after. */
function modelSupportOf(candidate: ChartCandidate): number {
  if (candidate.source !== 'model') return 0.25;
  return 1 / (1 + (candidate.originRank ?? 0));
}

/** The logistic hit probability of a feature vector. */
export function scoreOf(features: Features, weights: Weights = DEFAULT_WEIGHTS): number {
  const z = weights.bias
    + weights.grounding * features.grounding
    + weights.typeCompat * features.typeCompat
    + weights.rolePrior * features.rolePrior
    + weights.cueAgreement * features.cueAgreement
    + weights.modelSupport * features.modelSupport
    + weights.sourceSwap * features.sourceSwap
    + weights.sourceReplace * features.sourceReplace
    + weights.sourceAggregate * features.sourceAggregate
    + weights.sourceTransform * features.sourceTransform
    + weights.sourceMirror * features.sourceMirror
    + weights.sourceCoerce * features.sourceCoerce
    + weights.sourceAxis * features.sourceAxis
    + weights.questionSupport * features.questionSupport
    + weights.schemaRoleCompat * features.schemaRoleCompat;
  return 1 / (1 + Math.exp(-z));
}

/** Score every candidate, attaching its features and its verification verdict. */
export function scoreCandidates(
  candidates: readonly ChartCandidate[],
  schema: SchemaView,
  grounding: GroundingMap,
  weights: Weights = DEFAULT_WEIGHTS,
  question = '',
): Scored[] {
  return candidates.map((candidate) => {
    const features = featuresOf(candidate, schema, grounding, question);
    return {
      candidate,
      features,
      p: scoreOf(features, weights),
      verdict: verifyChart({ chart: candidate.chart, schema, grounding }),
    };
  });
}

/** Whether `left` should be chosen before `right`: higher gain, then higher p, then lower id. */
function better(left: { readonly gain: number; readonly p: number; readonly id: string }, right: { readonly gain: number; readonly p: number; readonly id: string }): boolean {
  if (left.gain !== right.gain) return left.gain > right.gain;
  if (left.p !== right.p) return left.p > right.p;
  return left.id < right.id;
}

/**
 * Greedy submodular selection of at most `k` verified candidates, in the order they are emitted.
 *
 * The marginal gain of candidate i given the already chosen set S is `p_i * (1 - max_{j in S}
 * sim(i, j))`: a candidate that says the same thing as one already chosen adds little, because a
 * gold set never repeats a chart. Candidates that fail verification are skipped; a pool with none
 * that passes yields an empty selection and the caller falls back to the model's own reply.
 */
export function selectScored(scored: readonly Scored[], k: number = SELECT_K): Selection {
  const remaining = scored.filter((entry) => entry.verdict.ok);
  const chosen: Scored[] = [];
  const gains: number[] = [];
  const limit = Math.max(0, Math.min(k, remaining.length));
  while (chosen.length < limit) {
    const first = remaining[0] as Scored;
    let bestIndex = 0;
    let bestGain = first.p * (1 - maxOverlap(chosen, first));
    for (let index = 1; index < remaining.length; index += 1) {
      const entry = remaining[index] as Scored;
      const gain = entry.p * (1 - maxOverlap(chosen, entry));
      const incumbent = remaining[bestIndex] as Scored;
      if (better({ gain, p: entry.p, id: entry.candidate.id }, { gain: bestGain, p: incumbent.p, id: incumbent.candidate.id })) {
        bestIndex = index;
        bestGain = gain;
      }
    }
    chosen.push(remaining[bestIndex] as Scored);
    gains.push(bestGain);
    remaining.splice(bestIndex, 1);
  }
  return { chosen, gains };
}

/** The largest similarity between one candidate and everything already chosen. */
function maxOverlap(chosen: readonly Scored[], entry: Scored): number {
  let overlap = 0;
  for (const picked of chosen) {
    overlap = Math.max(overlap, similarityOf(picked.candidate.chart, entry.candidate.chart));
  }
  return overlap;
}
