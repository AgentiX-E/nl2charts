/**
 * Session contracts for the semantic layer: a session is a fold over resolved turns, not a
 * transcript. These are pure values; nothing here reads a clock, touches IO or calls a model.
 */
import type { MetricQuery, Predicate, SemanticModel, TimeGrain } from '../semantic/model.js';
import type { SchemaShape } from './digest.js';

export type TurnLanguage = 'sql' | 'semantic' | 'sparql' | 'cypher';

/** What a turn resolved to: a statement, or a semantic query bound to a model digest. */
export type ResolvedRequest =
  | { readonly language: 'sql'; readonly sql: string }
  | { readonly language: 'semantic'; readonly query: MetricQuery; readonly modelDigest: string }
  | { readonly language: 'sparql' | 'cypher'; readonly statement: string };

/** Shape of a result, or the refusal code. Rows are never stored in a session. */
export type TurnOutcome =
  | { readonly status: 'ok'; readonly columns: readonly string[]; readonly rows: number }
  | { readonly status: 'refused'; readonly code: string };

export interface ConversationTurn {
  /** 0-based position within the session; `(sessionId, index)` is the turn's identity. */
  readonly index: number;
  /** What the user typed. */
  readonly question: string;
  /** The self-contained question that was actually answered. */
  readonly standalone: string;
  readonly request: ResolvedRequest;
  readonly outcome: TurnOutcome;
  /** Scope binding: the schema digest this turn was asked over. */
  readonly schemaDigest: string;
}

/** The state a follow-up needs: what the last resolved turn was about. Derived, never stored. */
export interface DialogueFocus {
  readonly language?: TurnLanguage;
  readonly standalone?: string;
  /** Last SQL, SPARQL or Cypher statement; absent for a semantic turn. */
  readonly statement?: string;
  /** Last semantic `MetricQuery`; absent for a statement turn. */
  readonly query?: MetricQuery;
  readonly columns?: readonly string[];
  readonly rows?: number;
  readonly refusedCode?: string;
}

export interface DialogueState {
  readonly turns: readonly ConversationTurn[];
  readonly focus?: DialogueFocus;
}

export interface ConversationStore {
  load(sessionId: string): Promise<readonly ConversationTurn[]>;
  append(sessionId: string, turn: ConversationTurn): Promise<void>;
  clear(sessionId: string): Promise<void>;
}

export interface MemoryConversationStore extends ConversationStore {
  /** Turns currently held across every session. */
  readonly size: number;
}

/**
 * A deterministic edit over the last semantic query. Applied by a pure function and then
 * compiled by `compileQuery`, so an edit that names an unknown metric or column fails with the
 * compiler's own code instead of being dropped.
 */
export type MetricQueryEdit =
  | { readonly kind: 'setMetric'; readonly metric: string }
  | { readonly kind: 'addMetric'; readonly metric: string }
  | { readonly kind: 'removeMetric'; readonly metric: string }
  | { readonly kind: 'groupBy'; readonly dimensions: readonly string[] }
  | { readonly kind: 'addDimension'; readonly dimension: string }
  | { readonly kind: 'removeDimension'; readonly dimension: string }
  | { readonly kind: 'filter'; readonly predicate: Predicate; readonly replace?: boolean }
  | { readonly kind: 'removeFilter'; readonly column: string }
  | { readonly kind: 'timeGrain'; readonly dimension: string; readonly grain: TimeGrain }
  | { readonly kind: 'orderBy'; readonly field: string; readonly direction?: 'asc' | 'desc' }
  | { readonly kind: 'limit'; readonly limit: number };

export interface FollowUpInput {
  readonly question: string;
  readonly focus?: DialogueFocus;
  /** Structural schema, for a resolver that wants to reason about tables as well as the model. */
  readonly schema?: readonly SchemaShape[];
  readonly model?: SemanticModel;
  /** The bounded dialogue card the prompt may carry; the transcript itself is never passed. */
  readonly dialogue?: string;
}

export interface FollowUpResolution {
  readonly standalone: string;
  readonly edit?: MetricQueryEdit;
}

/** The optional, bounded rewrite port: at most one call per follow-up, validated as input. */
export interface FollowUpResolver {
  resolve(input: FollowUpInput): Promise<FollowUpResolution | undefined>;
}
