/**
 * Shared vocabulary for the Generate-Verify-Select (GVS) core.
 *
 * The core is the zero-call half of the nvBench 2.0 pipeline: it reads a reply a model already
 * wrote, the question and the table's schema, and decides which charts deserve the three scored
 * slots. It never reads a gold, never touches the network and never reads a clock, so every
 * function here is a pure function of its arguments and a run can be replayed byte for byte.
 *
 * The types live in one file so that the "no gold" property is a property of one import graph:
 * a module under `core/` that never imports `judge.ts` cannot compare a candidate with the corpus's
 * answers, however the selector is later wired up.
 */

/** Field kind words, identical to `FieldKind` in `judge.ts`. */
export type FieldType = 'category' | 'quantitative' | 'temporal';

/** The marks the corpus uses, in the order the arm offers them. */
export const CHART_MARKS = ['bar', 'line', 'point', 'rect', 'arc', 'boxplot'] as const;

export type ChartMark = (typeof CHART_MARKS)[number];

/** The channels the reference judge compares. */
export const CHANNELS = ['x', 'y', 'theta', 'color', 'size'] as const;

export type Channel = (typeof CHANNELS)[number];

/** Aggregates the corpus actually uses: count, sum and mean; min and max are legal to name. */
export const AGGREGATES = ['count', 'sum', 'mean', 'min', 'max'] as const;

export type Aggregate = (typeof AGGREGATES)[number];

/** Hard ceiling on the candidate pool, so a pathological reply cannot make selection quadratic. */
export const POOL_MAX = 64;

/** Width of the scored set. `judge.ts` reads `predictions.slice(0, k)`, so order is the answer. */
export const SELECT_K = 3;

/** Where a candidate came from. Every candidate carries its provenance into the trace. */
export const CANDIDATE_SOURCES = [
  'model',
  'add-channel',
  'replace',
  'swap',
  'mirror',
  'aggregate',
  'transform',
  'filter',
  'coerce',
  'axis',
  'shape',
] as const;

export type CandidateSource = (typeof CANDIDATE_SOURCES)[number];

/** Verification codes. `E_*` fails a candidate; `W_*` lowers its score without discarding it. */
export const VERIFY_CODES = [
  'E_MARK_UNSUPPORTED',
  'E_NO_ENCODING',
  'E_UNKNOWN_FIELD',
  'E_TYPE_CHANNEL',
  'E_AGG_ILLEGAL',
  'E_DUPLICATE_FIELD',
  'W_UNGROUNDED',
  'W_AGG_UNGROUNDED',
  'W_FILTER_UNGROUNDED',
] as const;

export type VerifyCode = (typeof VERIFY_CODES)[number];

/** A Vega-Lite fragment in the loose shape the judge compares: `mark`, `encoding`, `transform`. */
export type ChartDraft = Readonly<Record<string, unknown>>;

/**
 * The slice of a table the core is allowed to see.
 *
 * `columns` and `types` are the schema proper; `examples` and `counts` are the corpus's own schema
 * fields (`column_examples`, `unique_value_counts`) which the prompt already prints. Nothing here
 * mentions a gold, a prediction or a split.
 */
export interface SchemaView {
  readonly columns: readonly string[];
  readonly types: Readonly<Record<string, FieldType>>;
  readonly examples?: Readonly<Record<string, unknown>>;
  readonly counts?: Readonly<Record<string, unknown>>;
}

/**
 * How a question names a column: exactly, by its tokens, by a partial overlap, by a value, or by
 * embedding similarity when a lexical mention is absent.
 */
export type MentionKind = 'exact-name' | 'token' | 'alias' | 'value' | 'semantic';

export interface Mention {
  readonly field: string;
  readonly kind: MentionKind;
  readonly score: number;
}

/** A numeric comparison cue lifted from the question ("at least 2", "below 3.5"). */
export interface FilterCue {
  readonly op: 'gte' | 'lte' | 'gt' | 'lt';
  readonly value: number;
}

/** Everything the question says that a chart could agree or disagree with. */
export interface Cues {
  readonly aggregates: readonly Aggregate[];
  readonly marks: readonly ChartMark[];
  readonly bin: boolean;
  readonly groupBy: boolean;
  readonly filters: readonly FilterCue[];
}

/** Lexical evidence for every column of one table, with mentions grouped by field. */
export interface GroundingMap {
  readonly mentions: readonly Mention[];
  readonly byField: ReadonlyMap<string, readonly Mention[]>;
  readonly cues: Cues;
}

/** One candidate chart, with a deterministic id and a semantic signature used for dedupe and overlap. */
export interface ChartCandidate {
  readonly id: string;
  readonly source: CandidateSource;
  readonly chart: ChartDraft;
  readonly signature: string;
  readonly originRank?: number;
}

/** A deterministic repair a verifier proposes; applying it costs no model call. */
export type Fix =
  | { readonly kind: 'replace-field'; readonly channel: string; readonly field: string }
  | { readonly kind: 'drop-channel'; readonly channel: string }
  | { readonly kind: 'add-field'; readonly channel: string; readonly field: string };

/** What verification found. `ok` is false exactly when a hard (`E_*`) code is present. */
export interface Verdict {
  readonly ok: boolean;
  readonly codes: readonly VerifyCode[];
  readonly fixes: readonly Fix[];
  readonly needsModel: boolean;
}

/**
 * The evidence-backed features of a candidate. All are in [0, 1].
 *
 * The first five are the shared evidence of round 505; round 507 (`gvs-candidate-features`)
 * adds seven candidate-side features: one indicator per edit family so the fit can price each
 * family independently instead of through one shared edit constant (`model` stays the reference
 * category carried by `modelSupport`), the lexical support of the encoded fields in the question,
 * and the schema-role compatibility of each channel with its field's declared type. Round 510
 * adds one more indicator, `sourceCoerce`, for the numeric-filter coercion family — thirteen
 * features and fourteen weights with the bias. Round 512 adds `sourceAxis` for the axis family,
 * which enumerates every channel-compatible field of the schema: fourteen features and fifteen
 * weights with the bias.
 */
export interface Features {
  readonly grounding: number;
  readonly typeCompat: number;
  readonly rolePrior: number;
  readonly cueAgreement: number;
  readonly modelSupport: number;
  readonly sourceSwap: number;
  readonly sourceReplace: number;
  readonly sourceAggregate: number;
  readonly sourceTransform: number;
  readonly sourceMirror: number;
  readonly sourceCoerce: number;
  readonly sourceAxis: number;
  readonly questionSupport: number;
  readonly schemaRoleCompat: number;
}

/** Logistic weights over `Features`; fitted inside dev, frozen before test. */
export interface Weights {
  readonly bias: number;
  readonly grounding: number;
  readonly typeCompat: number;
  readonly rolePrior: number;
  readonly cueAgreement: number;
  readonly modelSupport: number;
  readonly sourceSwap: number;
  readonly sourceReplace: number;
  readonly sourceAggregate: number;
  readonly sourceTransform: number;
  readonly sourceMirror: number;
  readonly sourceCoerce: number;
  readonly sourceAxis: number;
  readonly questionSupport: number;
  readonly schemaRoleCompat: number;
}

/**
 * Starting weights, deliberately small and round.
 *
 * They are a prior, not a fitted result: R503 measures how often gold fields are mentioned and how
 * often non-gold ones are, and R506a replaces these numbers with a logistic fit inside dev. Keeping
 * them as one exported constant makes the fit a replacement of one value rather than a search
 * through literals.
 */
export const DEFAULT_WEIGHTS: Weights = {
  bias: -1.5,
  grounding: 2.0,
  typeCompat: 1.0,
  rolePrior: 0.8,
  cueAgreement: 1.0,
  modelSupport: 1.0,
  sourceSwap: 0,
  sourceReplace: 0,
  sourceAggregate: 0,
  sourceTransform: 0,
  sourceMirror: 0,
  sourceCoerce: 0,
  sourceAxis: 0,
  questionSupport: 0,
  schemaRoleCompat: 0,
};

/** A candidate with its hit probability, features and verdict. */
export interface Scored {
  readonly candidate: ChartCandidate;
  readonly p: number;
  readonly features: Features;
  readonly verdict: Verdict;
}

/** The minimal shape a selector reads: the candidate, its calibrated hit probability and its verdict. */
export interface Selectable {
  readonly candidate: ChartCandidate;
  readonly p: number;
  readonly verdict: Verdict;
}

/** The ordered set selection produced, with the marginal gain each chosen candidate added. */
export interface Selection<T extends Selectable = Scored> {
  readonly chosen: readonly T[];
  readonly gains: readonly number[];
}
