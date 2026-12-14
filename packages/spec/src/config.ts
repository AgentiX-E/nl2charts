import { z } from 'zod';
import { toNl2ChartsError } from './errors.js';

/**
 * The system configuration: every lever the product reads, in one object, with the reason for
 * the value it holds.
 *
 * Two failure modes this exists to prevent, both of which this repository has already paid for.
 *
 * **A switch nobody reads.** `renderMacSqlCard` was once handed the assembled prompt's
 * `schemaLines: 40`, which reached `buildSqlPrompt` and never reached the template, so an arm sent
 * 12,668 characters of card against its parent's 2,604 and the first clean reading of the template
 * was confounded. A field in the table below is a field some function in this repository consumes:
 * each consuming package exports a `SYSTEM_CONFIG_KEYS` naming the paths it maps, and the contract
 * gate compares the union of those claims against the table in **both** directions — a field with no
 * consumer fails, and a consumer reading a path the table does not declare fails too.
 *
 * **A value with no reason.** Every default here is a number some reading priced, and
 * `configTrace` carries that sentence beside the value. "Why is a pie twelve slices" is then a
 * question the object answers, not one a person has to remember.
 *
 * The table is the single source. The zod schema, the defaults and the trace are derived from it,
 * because a schema written twice is a schema that disagrees with itself, and the disagreement is
 * only ever found by the caller who hit it.
 *
 * What is deliberately **not** here: any closed set that another package owns. `StatementKind`,
 * `LintRule`, `CardPolicy` and the banned-word list are declared exactly once, in the package that
 * enforces them; a second copy in a config schema would be a second answer to "which kinds exist",
 * and the copy that goes stale is always the one the validator reads. So the fields below are
 * numbers and flags only, and a field that needs an enum is a field that stays where its enum is.
 */

/** One row of the lever table. */
export interface ConfigLever {
  /** Dotted path, `group.field`. The trace, the gate and the docs all spell it the same way. */
  readonly path: string;
  readonly kind: 'count' | 'nullable-count' | 'fraction' | 'flag';
  /** Inclusive bounds, checked before the value reaches a consumer. */
  readonly min?: number;
  readonly max?: number;
  readonly default: number | boolean | null;
  /** Why the default is this number, in one sentence, with the reading that priced it. */
  readonly why: string;
}

/**
 * The levers. Order is the order the trace prints, grouped by the stage that reads them.
 *
 * `budgets` is what a call may spend, `knowledge` is what a prompt carries, `style` is what a chart
 * may show, `guard` is what a statement may be, `judge` is what a gain has to clear. Five groups,
 * because those are the five places the product makes a decision; a sixth group with no consumer
 * would be the free-switch pile this contract exists to refuse.
 */
export const CONFIG_LEVERS: readonly ConfigLever[] = [
  {
    path: 'budgets.cardTokens',
    kind: 'nullable-count',
    min: 32,
    default: null,
    why:
      'null is unbudgeted: every reading of this card was taken under the line budget, and the paired '
      + 'dev dispatch of 300/400/800-token cards lost 13.2-15.7pp (p < 1e-32) for 29-41% fewer prompt '
      + 'tokens, so the budget stays opt-in',
  },
  {
    path: 'budgets.cardLines',
    kind: 'count',
    min: 1,
    default: 40,
    why: '40 lines is the assembled prompt\'s own card budget, and the template that ignored it is '
      + 'the reason the first reading of the template was confounded',
  },
  {
    path: 'budgets.maxRows',
    kind: 'count',
    min: 1,
    default: 10_000,
    why: 'the runner\'s ceiling before a chart is drawn from a sample rather than the result',
  },
  {
    path: 'budgets.timeoutMs',
    kind: 'count',
    min: 1,
    default: 30_000,
    why: 'the wall clock every dispatch of this repository has run its statements under',
  },
  {
    path: 'knowledge.linking',
    kind: 'flag',
    default: true,
    why: 'on: the column hint it renders is what every shipped prompt carries',
  },
  {
    path: 'knowledge.linkEvidence',
    kind: 'flag',
    default: false,
    why:
      'off: reading the evidence line covers 55.2% of gold columns at twelve slots against the '
      + 'question\'s 39.3%, but that is an offline reading with no paired board behind it yet',
  },
  {
    path: 'knowledge.samples',
    kind: 'flag',
    default: false,
    why: 'off: enum samples invite invented filters',
  },
  {
    path: 'knowledge.descriptions',
    kind: 'flag',
    default: true,
    why: 'on: names and types alone is the card that lost to the one carrying descriptions',
  },
  {
    path: 'knowledge.interpret',
    kind: 'flag',
    default: false,
    why: 'off: one more call per question, and no paired reading has bought it',
  },
  {
    path: 'knowledge.plan',
    kind: 'flag',
    default: false,
    why: 'off: same cost, and the plan turn is the one a wider base model projects worse',
  },
  {
    path: 'knowledge.decompose',
    kind: 'flag',
    default: false,
    why: 'off: one switch for two halves that must agree, and the board has not priced it',
  },
  {
    path: 'style.maxSlices',
    kind: 'count',
    min: 2,
    default: 12,
    why: '12: the curve the corpus priced for an angle the eye has to compare',
  },
  {
    path: 'style.maxSeries',
    kind: 'count',
    min: 1,
    default: 20,
    why: '20: a legend is a list the eye scans, measured apart from the pie\'s angle',
  },
  {
    path: 'guard.maxLength',
    kind: 'count',
    min: 1,
    default: 100_000,
    why: 'long enough for every gold statement in the corpora, short enough to refuse a document',
  },
  {
    path: 'judge.alpha',
    kind: 'fraction',
    min: 0,
    max: 1,
    default: 0.05,
    why: '0.05: the level the paired design is held to, declared so a 0.06 cannot be read as nearly '
      + 'significant',
  },
  {
    path: 'judge.minDeltaPp',
    kind: 'count',
    min: 1,
    default: 1,
    why: '1.0pp: 1,532 paired cases resolve about a point at 80% power, so a smaller effect is '
      + 'unmeasured rather than small',
  },
  {
    path: 'judge.tokenTariff',
    kind: 'count',
    min: 1,
    default: 5,
    why: 'five points per 1x extra cost: the exchange rate between the accuracy column and the '
      + 'token column',
  },
];

/** `budgets.cardTokens` for every lever, in table order. */
export const SYSTEM_CONFIG_PATHS: readonly string[] = CONFIG_LEVERS.map((lever) => lever.path);

/** The groups the table declares, in the order the trace prints them. */
export const CONFIG_GROUPS: readonly string[] = [...new Set(CONFIG_LEVERS.map((lever) => lever.path.split('.')[0] as string))];

/** A resolved value for one lever, with the sentence that says why it is that value. */
export interface ConfigTraceEntry {
  readonly key: string;
  readonly value: number | boolean | null;
  readonly reason: string;
}

/** What `resolveSystemConfig` returns: the object the pipeline reads, and its account of itself. */
export interface ResolvedSystemConfig<Config> {
  readonly config: Config;
  readonly trace: readonly ConfigTraceEntry[];
}

/**
 * One field's schema, with its bounds read from the table by path.
 *
 * The bounds are not repeated here: a schema that says `min(2)` beside a table that says `min: 2`
 * is two answers to the same question, and the one the validator uses is never the one a reader
 * checks. The schema names the paths — it has to, to give the compiler literal keys — and takes
 * every number from the row that path names.
 */
export function leverAt(path: string): ConfigLever {
  const lever = CONFIG_LEVERS.find((candidate) => candidate.path === path);
  if (lever === undefined) throw new Error(`the lever table does not declare ${path}`);
  return lever;
}

function numberFor(path: string): z.ZodNumber {
  const lever = leverAt(path);
  // The kind that decides `int()` is the table's, not the caller's: the caller states the field's
  // *shape* by naming a literal key, and the table states what the number means. A `nullable-count`
  // declared in the table and not marked `.nullable()` at the call site cannot survive the next line
  // of this module, because `DEFAULT_SYSTEM_CONFIG` is parsed against this very schema.
  let schema = z.number();
  if (lever.kind !== 'fraction') schema = schema.int();
  if (lever.min !== undefined) schema = schema.min(lever.min);
  if (lever.max !== undefined) schema = schema.max(lever.max);
  return schema;
}

/**
 * The schema, written out rather than assembled by `Object.fromEntries`.
 *
 * Assembling it from the table would be one fewer place to edit, and it is what this file did first
 * — the type it produced was `Record<string, unknown>`, so `config.style` was `unknown` and every
 * consumer had to cast. A schema exists to give the compiler something to check; one that widens
 * every field to `unknown` checks nothing. The keys are therefore literal here, and
 * `assertTableMatchesSchema` below compares them with the table at import time, so the two cannot
 * drift without the library failing to load.
 *
 * `.strict()` on every group: an unknown key is a caller who believed in a lever that does not
 * exist, and silently ignoring it is how a deployment runs for a month with the flag it thought it
 * set. The rejection carries `path`, because the only useful thing about "invalid config" is which
 * line of it was wrong.
 */
export const ChartSystemConfigSchema = z
  .object({
    budgets: z
      .object({
        cardTokens: numberFor('budgets.cardTokens').nullable(),
        cardLines: numberFor('budgets.cardLines'),
        maxRows: numberFor('budgets.maxRows'),
        timeoutMs: numberFor('budgets.timeoutMs'),
      })
      .strict(),
    knowledge: z
      .object({
        linking: z.boolean(),
        linkEvidence: z.boolean(),
        samples: z.boolean(),
        descriptions: z.boolean(),
        interpret: z.boolean(),
        plan: z.boolean(),
        decompose: z.boolean(),
      })
      .strict(),
    style: z.object({ maxSlices: numberFor('style.maxSlices'), maxSeries: numberFor('style.maxSeries') }).strict(),
    guard: z.object({ maxLength: numberFor('guard.maxLength') }).strict(),
    judge: z
      .object({
        alpha: numberFor('judge.alpha'),
        minDeltaPp: numberFor('judge.minDeltaPp'),
        tokenTariff: numberFor('judge.tokenTariff'),
      })
      .strict(),
  })
  .strict();

export type ChartSystemConfig = z.infer<typeof ChartSystemConfigSchema>;

/** Every `group.field` the schema declares, in declaration order. */
function schemaPaths(): readonly string[] {
  return Object.entries(ChartSystemConfigSchema.shape).flatMap(([group, groupSchema]) =>
    Object.keys((groupSchema as z.ZodObject<z.ZodRawShape>).shape).map((field) => `${group}.${field}`),
  );
}

/**
 * Every disagreement between the lever table and the schema, as sentences.
 *
 * A pure function over the two lists, so the refusal below can be exercised by a test instead of by
 * editing the module: a guard that only runs on real corruption is a guard nobody has seen work.
 */
export function configContractIssues(
  levers: readonly ConfigLever[],
  shaped: readonly string[],
): readonly string[] {
  const issues: string[] = [];
  const declared = levers.map((lever) => lever.path);
  for (const path of shaped) {
    if (!declared.includes(path)) issues.push(`the schema names ${path}, which the lever table does not declare`);
  }
  for (const path of declared) {
    if (!shaped.includes(path)) issues.push(`the lever table declares ${path}, which the schema does not accept`);
  }
  return issues;
}

/**
 * The same refusal as a function, so both of its outcomes are exercised by a test: the shipped tree
 * passes, and a tampered one throws with the disagreement named. A guard written inline at module
 * scope has one reachable outcome in practice, and this repository has spent rounds deleting code
 * whose second outcome no input could reach.
 */
export function assertConfigContract(levers: readonly ConfigLever[], shaped: readonly string[]): void {
  const issues = configContractIssues(levers, shaped);
  if (issues.length > 0) throw new Error(`the configuration contract is inconsistent: ${issues.join('; ')}`);
}

assertConfigContract(CONFIG_LEVERS, schemaPaths());
/**
 * Freeze every level, not just the top one.
 *
 * `Object.freeze` is shallow, and a frozen wrapper around a mutable `budgets` is a constant that a
 * caller can still edit — the worst kind, because the edit survives into the next `resolve` and the
 * next test in the same process reads a default nobody wrote. Frozen all the way down is also what
 * makes `structuredClone`-free copying safe: `cloneGroups` spreads each group, and a spread of a
 * frozen object is a new mutable object.
 */
const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
};

/** The configuration a caller who supplies nothing gets: today's behaviour, field by field. */
export const DEFAULT_SYSTEM_CONFIG: ChartSystemConfig = deepFreeze(
  ChartSystemConfigSchema.parse(
    Object.fromEntries(
      CONFIG_GROUPS.map((group) => [
        group,
        Object.fromEntries(
          CONFIG_LEVERS.filter((lever) => lever.path.startsWith(`${group}.`))
            .map((lever) => [lever.path.slice(group.length + 1), lever.default]),
        ),
      ]),
    ),
  ),
) as ChartSystemConfig;

const cloneGroups = (config: ChartSystemConfig): Record<string, Record<string, unknown>> =>
  Object.fromEntries(
    CONFIG_GROUPS.map((group) => [group, { ...(config[group as keyof ChartSystemConfig] as Record<string, unknown>) }]),
  );

const valueAt = (config: ChartSystemConfig, path: string): number | boolean | null => {
  const [group, field] = path.split('.') as [string, string];
  const section = config[group as keyof ChartSystemConfig] as Record<string, number | boolean | null>;
  return section[field] as number | boolean | null;
};

/**
 * The trace: one entry per lever, in table order.
 *
 * A value equal to the default is explained by the default's own sentence, and a value that differs
 * says so — because the two facts a reader needs are "what does this run use" and "is that what this
 * repository measured", and only the second one distinguishes a deployment from a fork.
 */
export function configTrace(config: ChartSystemConfig): readonly ConfigTraceEntry[] {
  return CONFIG_LEVERS.map((lever) => ({
    key: lever.path,
    value: valueAt(config, lever.path),
    reason: valueAt(config, lever.path) === lever.default ? lever.why : 'set by the caller',
  }));
}

/**
 * Merge a partial configuration over the defaults and validate the result.
 *
 * Merging is per field inside a group, and a group is one level deep on purpose: a lever is a
 * number or a flag, never an object, so there is no depth at which "merge" could mean two things.
 * Validation happens **after** the merge so that the value the caller actually gets is the value
 * that was checked, and the rejection names the path in the caller's own spelling.
 */
export function resolveSystemConfig(partial: unknown = {}): ResolvedSystemConfig<ChartSystemConfig> {
  if (partial === null || typeof partial !== 'object' || Array.isArray(partial)) {
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', 'the configuration must be an object', undefined, {
      path: '',
    });
  }
  const merged = cloneGroups(DEFAULT_SYSTEM_CONFIG);
  for (const [group, fields] of Object.entries(partial as Record<string, unknown>)) {
    if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
      throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `configuration group "${group}" must be an object`, undefined, {
        path: group,
      });
    }
    // An unknown group is copied through rather than dropped: `.strict()` is what refuses it, and a
    // group that vanished here would be refused nowhere.
    merged[group] = { ...(merged[group] ?? {}), ...(fields as Record<string, unknown>) };
  }
  const parsed = ChartSystemConfigSchema.safeParse(merged);
  if (!parsed.success) {
    // `safeParse` reports at least one issue whenever it fails, so the first element exists here.
    // The assertion says that; a `if (issue === undefined)` beside it would be a branch no input can
    // reach, and this repository has spent several rounds deleting exactly those.
    const issue = parsed.error.issues[0] as (typeof parsed.error.issues)[number];
    // An unknown key is reported by zod as `unrecognized_keys` with the key in `keys` and only the
    // *parent* in `path` — so a naive `path.join('.')` says "budgets" for a typo in
    // `budgets.cardTokenBudget`, which is the one thing the caller already knows. The key is
    // appended below, and a test pins both spellings, because this is a defect that reads correctly
    // until someone tries to fix their configuration with it.
    const stray = (issue as { keys?: readonly string[] }).keys?.[0];
    const segments = [...issue.path, ...(stray === undefined ? [] : [stray])].map(String);
    const path = segments.join('.');
    throw toNl2ChartsError('NL2C_E_INVALID_INPUT', `configuration rejected at ${path}: ${issue.message}`, undefined, {
      path,
      code: issue.code,
    });
  }
  return { config: parsed.data as ChartSystemConfig, trace: configTrace(parsed.data as ChartSystemConfig) };
}

/** The trace as lines a person reads instead of the JSON: two aligned columns, then the sentence. */
export function describeConfigTrace(trace: readonly ConfigTraceEntry[]): readonly string[] {
  const keyWidth = Math.max(...trace.map((entry) => entry.key.length));
  // The value column is padded too, and that is not cosmetic: with `null` beside `10000` the
  // reasons start at different columns, and a trace whose reason column wanders is a table a reader
  // gives up on — the one artefact here whose whole job is to be read.
  const valueWidth = Math.max(...trace.map((entry) => JSON.stringify(entry.value).length));
  return trace.map(
    (entry) =>
      `${entry.key.padEnd(keyWidth)}  ${JSON.stringify(entry.value).padEnd(valueWidth)}  ${entry.reason}`,
  );
}
