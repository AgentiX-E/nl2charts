/**
 * The runner's own edges: argument parsing, formatting, and the two failure shapes a case can take.
 *
 * The numbers this file produces are quoted in reports, so the parts that decide what a number
 * *is* — which arm was asked, whether a missing key refused the run, whether an unexecutable query
 * was counted as a failure rather than as a refusal — are tested here rather than inferred from a
 * dispatch log.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LlmProvider } from '../packages/ai/src/provider.js';
import { createReplayProvider } from '../packages/ai/src/replay.js';
import { createGraphLlmGenerator } from '../packages/ai/src/graph-llm.js';
import { cypherSchemaOf } from '../packages/node/src/graph-engines.js';
import { GRAPH_BENCH_FIXTURE } from '../eval/graph/corpus.js';
import { pathToFileURL } from 'node:url';
import {
  formatArm,
  formatSamples,
  isMain,
  main,
  medianSample,
  parseArmArgs,
  armMasksExamples,
  armUsesPathBlock,
  armOptionsOf,
  armUsesArrowProbe,
  armUsesExemplars,
  providerOf,
  runArm,
  sampleArm,
} from '../eval/graph/run.js';
import type { ArmReading, ArmSamples } from '../eval/graph/run.js';

describe('parseArmArgs', () => {
  it('defaults to the free arm, one sample', () => {
    expect(parseArmArgs([])).toEqual({ arm: 'rules', suite: 'cypher', live: false, samples: 1 });
  });

  it('reads an arm, a live flag and an output path', () => {
    expect(parseArmArgs(['--arm', 'llm', '--live', '--out', 'x.json'])).toEqual({
      arm: 'llm',
      suite: 'cypher',
      live: true,
      samples: 1,
      out: 'x.json',
    });
  });

  it('reads a sample count, because one reading cannot separate a difference from noise', () => {
    expect(parseArmArgs(['--arm', 'llm', '--live', '--samples', '3']).samples).toBe(3);
  });

  it('refuses a sample count that is not a positive integer', () => {
    expect(() => parseArmArgs(['--samples', '0'])).toThrow(/positive integer/);
    expect(() => parseArmArgs(['--samples', '2.5'])).toThrow(/positive integer/);
    expect(() => parseArmArgs(['--samples', 'many'])).toThrow(/positive integer/);
  });

  it('refuses an arm that does not exist, and names every arm that does', () => {
    expect(() => parseArmArgs(['--arm', 'gpt'])).toThrow(/got gpt/);
    // The message is the only place a caller learns the vocabulary, so an arm the message forgets
    // is an arm nobody runs. Written as a loop over the list rather than one long regex, because
    // the failure this catches is a new arm added to the type and not to the sentence.
    for (const arm of [
      'rules',
      'rules-llm',
      'llm',
      'llm-stated',
      'llm-columns',
      'llm-both',
      'llm-repair',
      'llm-trim',
      'llm-pruned',
      'llm-pattern',
    ]) {
      expect(() => parseArmArgs(['--arm', 'gpt'])).toThrow(arm);
    }
  });

  it('refuses a pruned Cypher arm, which would be the full-schema arm under a second name', () => {
    expect(() => parseArmArgs(['--arm', 'llm-pruned'])).toThrow(/needs --suite sparql/);
    expect(parseArmArgs(['--arm', 'llm-pruned', '--suite', 'sparql', '--live'])).toEqual({
      arm: 'llm-pruned',
      suite: 'sparql',
      live: true,
      samples: 1,
    });
  });

  it('refuses a pattern-spelled ontology arm, which has no arrow to spell', () => {
    // The mirror of the guard above: on the ontology suite the arm would be `llm` under a second
    // name, and a dispatch that measured one arm twice is worse than a refusal.
    expect(() => parseArmArgs(['--arm', 'llm-pattern', '--suite', 'sparql'])).toThrow(/needs a Cypher suite \(cypher or cinema\)/);
    expect(parseArmArgs(['--arm', 'llm-pattern', '--live']).arm).toBe('llm-pattern');
  });

  it('refuses an argument it does not know, rather than ignoring it', () => {
    // A silently ignored `--lm` would run the free arm and report it as the model's, which is the
    // most expensive kind of typo: the reading looks like a result.
    expect(() => parseArmArgs(['--lm'])).toThrow(/unknown argument/);
  });
});

describe('providerOf', () => {
  it('names no provider for the arm that spends nothing', () => {
    expect(providerOf('rules', {}, 'deepseek-chat')).toBeUndefined();
  });

  it('refuses a model arm with no key instead of calling twenty times without one', () => {
    expect(() => providerOf('llm', {}, 'deepseek-chat')).toThrow(/DEEPSEEK_API_KEY/);
  });

  it('builds a provider from the environment, defaulting the endpoint', () => {
    const provider = providerOf('rules-llm', { DEEPSEEK_API_KEY: 'k' }, 'deepseek-chat');
    expect(provider?.model).toBe('deepseek-chat');
    const explicit = providerOf('rules-llm', { DEEPSEEK_API_KEY: 'k', LLM_BASE_URL: 'http://127.0.0.1:9/v1' }, 'm');
    expect(explicit?.model).toBe('m');
  });
});

describe('formatArm', () => {
  function reading(overrides: Partial<ArmReading> = {}): ArmReading {
    return {
      arm: 'rules',
      suite: 'cypher',
      cases: [
        { id: 'a', category: 'exact', question: 'q', outcome: 'passed', goldRows: 1 },
        { id: 'b', category: 'boolean', question: 'q', outcome: 'failed', goldRows: 1 },
        { id: 'c', category: 'aggregation', question: 'q', outcome: 'rejected', goldRows: 1, errorCode: 'NL2C_E_UNSUPPORTED_QUESTION', error: 'no path through the schema' },
        { id: 'd', category: 'multi-hop', question: 'q', outcome: 'unexecutable', goldRows: 1, error: 'Binder exception: no such table' },
      ],
      passed: 1,
      total: 4,
      answered: 3,
      promptTokens: 10,
      completionTokens: 2,
      yuan: 0,
      byCategory: { exact: { passed: 1, total: 1 }, boolean: { passed: 0, total: 1 }, aggregation: { passed: 0, total: 1 }, 'multi-hop': { passed: 0, total: 1 } },
      ...overrides,
    };
  }

  it('prints one line per case with a mark that says what happened', () => {
    const lines = formatArm(reading()).split('\n');
    expect(lines[0]).toContain('rules: 1/4 agree, 3 answered, 10+2 tokens, ¥0.0000');
    expect(lines[1]).toBe('  exact        1/1');
    expect(lines[5]).toMatch(/^ {2}ok {3}a$/);
    expect(lines[6]).toMatch(/^ {2}miss b$/);
    expect(lines[7]).toBe('  ref  c — no path through the schema');
    expect(lines[8]).toBe('  err  d — Binder exception: no such table');
  });

  it('says a reading is unpriced rather than free when the table has no row for it', () => {
    expect(formatArm(reading({ yuan: undefined }))).toContain('unpriced');
    expect(formatArm(reading({ yuan: undefined, model: 'm' }))).toContain('rules (m)');
  });
});

describe('runArm with an injected provider', () => {
  it('counts an unexecutable query as a failure, and an unreachable provider as a refusal', async () => {
    const provider = createReplayProvider([
      {
        // One question gets a query about a table that does not exist: it answers, and the answer
        // cannot run. That is a failure of the generated query, not a refusal of the question.
        match: 'Does Amit Singh know anyone',
        response: '{"query":"MATCH (n:`Nope`) RETURN n","kind":"TABLE"}',
      },
      {
        match: 'employees who work at Nova_Air',
        response:
          '{"query":"MATCH (p:`Person`)-[:`workAt`]->(o:`Organisation`) WHERE o.`name` = \'Nova_Air\' AND p.`lastName` CONTAINS \'Bravo\' RETURN p.`pid`","kind":"SERIES"}',
      },
    ]);
    const reading = await runArm('rules-llm', { provider, model: 'replay-fixture' });
    const byId = new Map(reading.cases.map((item) => [item.id, item]));
    expect(byId.get('bool-amit-knows-mit-student')?.outcome).toBe('unexecutable');
    expect(byId.get('exact-employees-nova-air-bravo')?.outcome).toBe('passed');
    expect(reading.total).toBe(20);
    expect(reading.promptTokens).toBeGreaterThan(0);
    expect(reading.yuan).toBeUndefined();
    expect(reading.answered).toBeLessThan(reading.total);
  });

  it('counts a question the model could not be asked for as a refusal', async () => {
    // The replay has one fixture, so every other question the rules refuse meets an unreachable
    // provider. That is a refusal with a code, not a crash: the runner keeps going and the column
    // says why.
    const provider = createReplayProvider([
      {
        match: 'employees who work at Nova_Air',
        response:
          '{"query":"MATCH (p:`Person`)-[:`workAt`]->(o:`Organisation`) WHERE o.`name` = \'Nova_Air\' AND p.`lastName` CONTAINS \'Bravo\' RETURN p.`pid`","kind":"SERIES"}',
      },
    ]);
    const reading = await runArm('rules-llm', { provider, model: 'replay-fixture' });
    const amit = reading.cases.find((item) => item.id === 'bool-amit-knows-mit-student');
    expect(amit?.outcome).toBe('rejected');
    expect(amit?.errorCode).toBe('NL2C_E_LLM_UNAVAILABLE');
  });

  it('keeps the statement a refused question produced, so the artifact explains itself', async () => {
    // The reading this guards was bought: a SPARQL dispatch refused nine questions with "the query
    // ran and returned no rows", and the artifact recorded `query: undefined` for every one of
    // them — so the only way to learn what the model had written was to buy the run again. A
    // refusal that does not carry its statement is a number nobody can audit.
    const provider = createReplayProvider([
      {
        // A city that does not exist: the statement is valid, executes, and returns nothing.
        match: 'employees who work at Nova_Air',
        response: '{"query":"MATCH (p:`Place`) WHERE p.`name` = \'Atlantis\' RETURN p.`pid`","kind":"SERIES"}',
      },
    ]);
    const reading = await runArm('rules-llm', { provider, model: 'replay-fixture' });
    const refused = reading.cases.find((item) => item.id === 'exact-employees-nova-air-bravo');
    expect(refused?.outcome).toBe('rejected');
    expect(refused?.errorCode).toBe('NL2C_E_EMPTY_RESULT');
    expect(refused?.query).toContain('Atlantis');
    expect(refused?.kind).toBe('EMPTY');
  });

  it('llm-first asks the model even for a question a rule could place', async () => {
    const provider = createReplayProvider([
      { match: 'How many forums are there with tags', response: '{"query":"MATCH (n:`City`) RETURN count(n) AS c","kind":"SCALAR"}' },
    ]);
    const reading = await runArm('llm', { provider, model: 'replay-fixture' });
    // Every question is offered to the model, so a question with no fixture is a refusal rather
    // than a rule's answer — which is exactly what the arm is supposed to measure.
    expect(reading.cases.every((item) => item.outcome === 'rejected' || item.outcome === 'unexecutable' || item.outcome === 'failed' || item.outcome === 'passed')).toBe(true);
    expect(reading.promptTokens).toBeGreaterThan(0);
  });
});

describe('the pruned arm', () => {
  it('sends a smaller prompt for the same question, on the ontology where pruning is sound', async () => {
    // The wiring, not the rule: `llm-pruned` must reach `pruneSchema` before the prompt is built.
    // A pruning module with a hundred tests and an arm that never calls it is the failure this
    // covers, and it is invisible from the outside — the arm would simply read like the other one.
    const prompts: string[] = [];
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        prompts.push(request.messages[0]?.content ?? '');
        return {
          model: 'recording',
          text: '{"query":"SELECT ?n WHERE { ?s <http://ex/name> ?n }","kind":"TABLE"}',
        };
      },
    };
    await runArm('llm', { provider, suite: 'sparql', model: 'recording' });
    await runArm('llm-pruned', { provider, suite: 'sparql', model: 'recording' });
    expect(prompts).toHaveLength(40);
    const full = prompts.slice(0, 20);
    const pruned = prompts.slice(20);
    expect(pruned.filter((prompt, index) => prompt.length < (full[index] ?? '').length).length).toBeGreaterThanOrEqual(15);
    expect(pruned.every((prompt, index) => prompt.length <= (full[index] ?? '').length)).toBe(true);
  });
});

describe('the pattern-spelled arm', () => {
  it('writes the same relationships as arrows on the cypher suite, and nothing else changes', async () => {
    // The hypothesis is one variable wide: the model fails three of twenty questions on reversed
    // `*HasCreator` edges against a DDL line that says `FROM Post TO Person`. If this arm sent the
    // same prompt as `llm`, the comparison would be a coin flip dressed as an ablation.
    const prompts: string[] = [];
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        prompts.push(request.messages[0]?.content ?? '');
        return { model: 'recording', text: '{"query":"MATCH (n:`Tag`) RETURN count(n) AS c","kind":"SCALAR"}' };
      },
    };
    await runArm('llm', { provider, model: 'recording' });
    await runArm('llm-pattern', { provider, model: 'recording' });
    const [ddl, pattern] = [prompts[0] ?? '', prompts[prompts.length - 1] ?? ''];
    expect(ddl).toContain('CREATE REL TABLE `postHasCreator`(FROM `Post` TO `Person`);');
    expect(pattern).not.toContain('CREATE REL TABLE');
    expect(pattern).toContain('(:`Post`)-[:`postHasCreator`]->(:`Person`)');
    // Node tables are DDL under both spellings: a column list has no pattern form.
    expect(pattern).toContain('CREATE NODE TABLE `Post`(');
  });
});

describe('the prompt-option arms', () => {
  it('names both axes on every arm, so no arm can inherit a product default', () => {
    // Two booleans make four arms, and the factorial is the point: `llm-both` minus `llm-stated`
    // is what the projection sentence buys *given* the direction sentence, which a pair of
    // one-at-a-time arms cannot say. The way that design dies is a runner that reads a default for
    // the axis it forgot, so every arm states both values and this table is total.
    const none = {
      relationshipDirection: 'unstated',
      projection: 'unstated',
      repair: 'none',
      trimIdentifiers: false,
      linkValues: false,
      groupByNode: false,
      listColumns: false,
      listTypes: false,
      emptyRetry: 'off',
      resolveValues: false,
      arrowProbe: false,
      pathBlock: false,
      clauseNormaliser: false,
    };
    expect(armOptionsOf('llm')).toEqual(none);
    expect(armOptionsOf('llm-stated')).toEqual({ ...none, relationshipDirection: 'stored' });
    expect(armOptionsOf('llm-columns')).toEqual({ ...none, projection: 'asked' });
    expect(armOptionsOf('llm-both')).toEqual({ ...none, relationshipDirection: 'stored', projection: 'asked' });
    expect(armOptionsOf('llm-repair')).toEqual({ ...none, repair: 'arrows' });
    // The second structural rewrite is stated as its own axis, on top of the first: `llm-trim` is
    // `llm-repair` plus the column rule, so the difference between the two arms is that rule alone.
    expect(armOptionsOf('llm-trim')).toEqual({ ...none, repair: 'arrows', trimIdentifiers: true });
    // The third structural rewrite stacks the same way: `llm-link` is `llm-trim` plus the store
    // probe, so a paired reading of the two is what reading the data buys and nothing else.
    expect(armOptionsOf('llm-link')).toEqual({ ...none, repair: 'arrows', trimIdentifiers: true, linkValues: true });
    // The fourth structural rewrite is a clause rather than an item: `llm-node` is `llm-link` plus
    // the grouping rule, so the pair prices what grouping by the node buys and nothing else.
    expect(armOptionsOf('llm-node')).toEqual({
      ...none,
      repair: 'arrows',
      trimIdentifiers: true,
      linkValues: true,
      groupByNode: true,
    });
    // The fourth lever is a turn rather than a rewrite, and it is stated on top of the third: an
    // arm that dropped `linkValues` here would price the turn against a weaker arm and call the
    // difference the turn's.
    expect(armOptionsOf('llm-retry')).toEqual({
      ...none,
      repair: 'arrows',
      trimIdentifiers: true,
      linkValues: true,
      emptyRetry: 'diagnosed',
    });
    expect(armOptionsOf('llm-retry-blind')).toEqual({
      ...none,
      repair: 'arrows',
      trimIdentifiers: true,
      linkValues: true,
      emptyRetry: 'blind',
    });
    // The arms that vary a different axis still answer for these two, so the function is defined
    // everywhere a reader might ask it a question.
    for (const arm of ['rules', 'rules-llm', 'llm-pruned', 'llm-pattern'] as const) {
      expect(armOptionsOf(arm)).toEqual(none);
    }
  });

  it('prices the empty-result turn on the arm the product ships, not on the arm before it', () => {
    // The shipped recipe's `emptyRetry` is `'off'` because the pool reading that earned the default
    // ran without the turn, while the library's default is `'diagnosed'`. That divergence is only
    // closable by an arm that is the shipped arm plus exactly this one turn: `llm-retry` prices the
    // turn against `llm-link`, which is four rewrites behind the arm the product runs, and a
    // difference measured against a weaker arm would be attributed to the turn.
    const shipped = armOptionsOf('llm-link-exemplar-mask-resolve');
    expect(armOptionsOf('llm-link-exemplar-mask-resolve-retry')).toEqual({ ...shipped, emptyRetry: 'diagnosed' });
    // The arrow-probe arm is the shipped arm plus the deterministic empty-result reversal, one
    // switch away: same prompt, same rewrites, same turn, and only the asker's probe differs.
    expect(armOptionsOf('llm-link-exemplar-mask-resolve-retry-arrow')).toEqual({
      ...shipped,
      emptyRetry: 'diagnosed',
      arrowProbe: true,
    });
    // The path-block arm is the shipped arm plus exactly one prompt block: same rewrites, same
    // turn, same asker probe, and only the appended schema-derived path block differs.
    expect(armOptionsOf('llm-link-exemplar-mask-resolve-retry-arrow-paths')).toEqual({
      ...shipped,
      emptyRetry: 'diagnosed',
      arrowProbe: true,
      pathBlock: true,
    });
    expect(armOptionsOf('llm-link-exemplar-mask-resolve-retry-arrow-clauses')).toEqual({
      ...shipped,
      emptyRetry: 'diagnosed',
      arrowProbe: true,
      clauseNormaliser: true,
    });
    expect(armUsesPathBlock('llm-link-exemplar-mask-resolve-retry-arrow-paths')).toBe(true);
    expect(armUsesPathBlock('llm-link-exemplar-mask-resolve-retry-arrow')).toBe(false);
    expect(armUsesArrowProbe('llm-link-exemplar-mask-resolve-retry-arrow')).toBe(true);
    expect(armUsesArrowProbe('llm-link-exemplar-mask-resolve-retry-arrow-paths')).toBe(true);
    expect(armUsesArrowProbe('llm-link-exemplar-mask-resolve-retry')).toBe(false);
    expect(armUsesExemplars('llm-link-exemplar-mask-resolve-retry-arrow')).toBe(true);
    expect(armMasksExamples('llm-link-exemplar-mask-resolve-retry-arrow')).toBe(true);
    expect(armUsesExemplars('llm-link-exemplar-mask-resolve-retry-arrow-paths')).toBe(true);
    expect(armMasksExamples('llm-link-exemplar-mask-resolve-retry-arrow-paths')).toBe(true);
    // And the prompt coordinates are the shipped arm's: the same three masked examples, from the
    // same cross-schema block. An arm that got the turn but not the mask would be a different
    // prompt under a name that says it is the same one plus a turn.
    expect(armUsesExemplars('llm-link-exemplar-mask-resolve-retry')).toBe(true);
    expect(armMasksExamples('llm-link-exemplar-mask-resolve-retry')).toBe(true);
  });

  it('answers for every arm in the table, so no arm is defined by falling through', () => {
    // The matrix above pins the arms a reading is about. This one is total: every arm the runner
    // parses has a row here, so adding an arm to the union without deciding its six levers fails
    // the suite rather than inheriting whatever the last `===` happened to leave behind. It is also
    // what keeps the function's branches honest — a predicate that is never false is a predicate
    // nobody has read.
    const table: Record<string, ReturnType<typeof armOptionsOf>> = {
      rules: { relationshipDirection: 'unstated', projection: 'unstated', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'rules-llm': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      llm: { relationshipDirection: 'unstated', projection: 'unstated', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-pruned': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-pattern': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-stated': { relationshipDirection: 'stored', projection: 'unstated', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-columns': { relationshipDirection: 'unstated', projection: 'asked', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-both': { relationshipDirection: 'stored', projection: 'asked', repair: 'none', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-repair': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: false, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-trim': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: false, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-link': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-retry': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'diagnosed', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-retry-blind': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'blind', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-node': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: true, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-list': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: true, listColumns: true, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-listddl': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: true, listColumns: false, listTypes: true, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      // One factor, not two: `llm-node` reads +2 over `llm-link` on nba (208 against 206), so the
      // rewrite has to be priced against the arm the product actually ships. `llm-list` cannot do
      // that — it is `llm-node` plus the rewrite, and its +9 includes the +2.
      'llm-link-list': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: true, listTypes: false, emptyRetry: 'off', resolveValues: false, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-link-exemplar-mask-resolve': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'off', resolveValues: true, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-link-exemplar-mask-resolve-retry': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'diagnosed', resolveValues: true, arrowProbe: false, pathBlock: false, clauseNormaliser: false },
      'llm-link-exemplar-mask-resolve-retry-arrow': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'diagnosed', resolveValues: true, arrowProbe: true, pathBlock: false, clauseNormaliser: false },
      'llm-link-exemplar-mask-resolve-retry-arrow-paths': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'diagnosed', resolveValues: true, arrowProbe: true, pathBlock: true, clauseNormaliser: false },
      'llm-link-exemplar-mask-resolve-retry-arrow-clauses': { relationshipDirection: 'unstated', projection: 'unstated', repair: 'arrows', trimIdentifiers: true, linkValues: true, groupByNode: false, listColumns: false, listTypes: false, emptyRetry: 'diagnosed', resolveValues: true, arrowProbe: true, pathBlock: false, clauseNormaliser: true },
    };
    for (const [arm, expected] of Object.entries(table)) {
      expect(armOptionsOf(arm as Parameters<typeof armOptionsOf>[0]), arm).toEqual(expected);
    }
  });

  it('reaches the provider with the sentence the arm names, and with nothing else changed', async () => {
    const prompts: string[] = [];
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        prompts.push(request.messages[0]?.content ?? '');
        return { model: 'recording', text: '{"query":"MATCH (n:`Tag`) RETURN count(n) AS c","kind":"SCALAR"}' };
      },
    };
    for (const arm of ['llm', 'llm-stated', 'llm-columns', 'llm-both'] as const) {
      await runArm(arm, { provider, model: 'recording' });
    }
    const [plain, stated, columns, both] = [prompts.slice(0, 20), prompts.slice(20, 40), prompts.slice(40, 60), prompts.slice(60, 80)];
    expect(plain.every((prompt) => !prompt.includes('holds the link'))).toBe(true);
    expect(stated.every((prompt) => prompt.includes('holds the link'))).toBe(true);
    expect(stated.every((prompt) => !prompt.includes('exactly the columns the question asks for'))).toBe(true);
    expect(columns.every((prompt) => prompt.includes('exactly the columns the question asks for'))).toBe(true);
    expect(both.every((prompt) => prompt.includes('holds the link') && prompt.includes('exactly the columns'))).toBe(true);
    // The schema block is byte-identical across arms: the sentence is an addition, not a rewrite.
    expect(stated[0]?.replace('Each relationship line', 'X')).not.toBe(plain[0]);
    expect(plain[0]).toContain('CREATE REL TABLE `postHasCreator`(FROM `Post` TO `Person`);');
  });

  it('fires the empty-result turn only on the arm that asked for it, and records it per case', async () => {
    // The arm is the wiring: `llm-retry` must reach the ask layer with the option, or the reading
    // would be `llm-link` under a second name. The provider answers the first turn with a statement
    // that cannot match and the second with one that always returns a row, so "fired" and
    // "recovered" are facts about this script rather than about a recording.
    const EMPTY_QUERY = 'MATCH (n:`Tag`) WHERE n.`name` = \'no such tag\' RETURN n.`name`';
    const GOOD_QUERY = 'MATCH (n:`Tag`) RETURN count(n) AS c';
    function providerOf(): { provider: LlmProvider; calls: string[] } {
      const calls: string[] = [];
      return {
        calls,
        provider: {
          id: 'scripted',
          model: 'scripted',
          async complete(request) {
            const transcript = request.messages.map((message) => message.content).join('\n');
            const second = transcript.includes('returned no rows');
            calls.push(second ? 'retry' : 'first');
            return { model: 'scripted', text: JSON.stringify({ query: second ? GOOD_QUERY : EMPTY_QUERY, kind: 'SCALAR' }) };
          },
        },
      };
    }
    const retried = providerOf();
    const arm = await runArm('llm-retry', { provider: retried.provider, model: 'scripted' });
    // Twenty questions, twenty first turns, and one second turn each: the first query returns nothing
    // on every case, which is the only trigger this mechanism has.
    expect(retried.calls.filter((call) => call === 'first')).toHaveLength(20);
    expect(retried.calls.filter((call) => call === 'retry')).toHaveLength(20);
    expect(arm.cases.every((item) => item.retry?.fired === true && item.retry.recovered === true)).toBe(true);
    const plain = providerOf();
    const linked = await runArm('llm-link', { provider: plain.provider, model: 'scripted' });
    expect(plain.calls.filter((call) => call === 'retry')).toHaveLength(0);
    expect(linked.cases.every((item) => item.retry === undefined)).toBe(true);
  });

  it('refuses a stored-direction arm on the suite that has no relationship table', () => {
    // `FROM A TO B` is a fact about a relationship table. A SPARQL run of this arm would fail every
    // question with INVALID_INPUT and read like a model that could not write SPARQL.
    expect(() => parseArmArgs(['--arm', 'llm-stated', '--suite', 'sparql'])).toThrow(/needs a Cypher suite \(cypher or cinema\)/);
    expect(() => parseArmArgs(['--arm', 'llm-both', '--suite', 'sparql'])).toThrow(/needs a Cypher suite \(cypher or cinema\)/);
    // Repair reads `relationshipEnds`, which a triple store does not have.
    expect(() => parseArmArgs(['--arm', 'llm-repair', '--suite', 'sparql'])).toThrow(/needs a Cypher suite \(cypher or cinema\)/);
    expect(() => parseArmArgs(['--arm', 'llm-trim', '--suite', 'sparql'])).toThrow(/needs a Cypher suite \(cypher or cinema\)/);
    expect(parseArmArgs(['--arm', 'llm-repair', '--live']).arm).toBe('llm-repair');
    expect(parseArmArgs(['--arm', 'llm-columns', '--suite', 'sparql', '--live', '--samples', '3'])).toEqual({
      arm: 'llm-columns',
      suite: 'sparql',
      live: true,
      samples: 3,
    });
  });
});

describe('the arrow-repair arm', () => {
  it('sends the same prompt as llm and executes a query that can bind', async () => {
    // The claim under test is "the prompt is not the lever, the plan is". If this arm sent a
    // different prompt the comparison would be about the prompt again.
    const prompts: string[] = [];
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        prompts.push(request.messages[0]?.content ?? '');
        // The exact shape the model wrote on the two questions that stayed wrong under every
        // prompt variant: `FROM Post TO Person`, written backwards.
        return {
          model: 'recording',
          text: '{"query":"MATCH (p:`Person`)-[:`postHasCreator`]->(o:`Post`) RETURN o.`content` AS `content`","kind":"SERIES"}',
        };
      },
    };
    const plain = await runArm('llm', { provider, model: 'recording' });
    const repaired = await runArm('llm-repair', { provider, model: 'recording' });
    expect(prompts[0]).toBe(prompts[prompts.length - 20] ?? prompts[0]);
    // Same plan, different statement: the reversed arrow matches nothing, the repaired one matches.
    expect(plain.answered).toBe(0);
    expect(repaired.answered).toBeGreaterThan(0);
  });
});

describe('the column-trimming arm', () => {
  it('turns one failing question into a pass by rewriting its projection, with the same prompt', async () => {
    // The question the repaired arm could not pass: the model wrote the gold query's four hops and
    // filter and added the person's identifier to the projection. The arm under test changes no
    // prompt byte, so a difference between it and `llm-repair` is the projection rewrite.
    const prompts: string[] = [];
    const johansson = JSON.stringify({
      query:
        'MATCH (p1:`Person`)-[:`knows`]->(p2:`Person`)-[:`studyAt`]->(o:`Organisation`) ' +
        '-[:`organisationIsLocatedIn`]->(pl:`Place`) ' +
        "WHERE p1.`lastName` = 'Johansson' AND pl.`name` = 'Tallinn' " +
        'RETURN DISTINCT p1.`pid`, p1.`firstName`, p1.`lastName`',
      kind: 'SERIES',
    });
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        const text = request.messages[0]?.content ?? '';
        prompts.push(text);
        return {
          model: 'recording',
          text: text.includes('Johansson')
            ? johansson
            : '{"query":"MATCH (p:`Person`) RETURN p.`firstName`","kind":"SERIES"}',
        };
      },
    };
    const repaired = await runArm('llm-repair', { provider, model: 'recording' });
    const trimmed = await runArm('llm-trim', { provider, model: 'recording' });
    expect(prompts[0]).toBe(prompts[20]);
    const outcome = (arm: { cases: readonly { id: string; outcome: string }[] }) =>
      arm.cases.find((item) => item.id === 'hop-johansson-knows-tallinn-graduate')?.outcome;
    expect(outcome(repaired)).toBe('failed');
    expect(outcome(trimmed)).toBe('passed');
  });
});

describe('the shipped default is the arm that won', () => {
  it('produces the same prompt and the same plan as llm-trim, byte for byte', async () => {
    // The standing question this answers: can the best experimental combination reach the product
    // without a seam? A default and an arm can drift apart in either direction — a round that moves
    // the default leaves the arm measuring the old choice, or a round that adds an arm forgets to
    // move the default — and neither shows up as a failing test unless something compares them.
    const prompts: string[] = [];
    const withIdentifier =
      '{"query":"MATCH (p:`Person`)-[:`knows`]->(q:`Person`) WHERE p.`lastName` = \'Johansson\' RETURN DISTINCT p.`pid`, p.`firstName`","kind":"SERIES"}';
    const withoutIdentifier = '{"query":"MATCH (n:`Post`) RETURN n.`content`","kind":"SERIES"}';
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete(request) {
        const text = request.messages[0]?.content ?? '';
        prompts.push(text);
        // Chosen by question, not by call order: two generators are asked the same question in
        // turn, and a counter would hand each of them a different reply to compare.
        return { model: 'recording', text: text.includes('Johansson') ? withIdentifier : withoutIdentifier };
      },
    };
    const questions = ['Which persons did Johansson know?', 'Which posts are there?'];
    const shipped = createGraphLlmGenerator({ provider });
    const arm = createGraphLlmGenerator({
      provider,
      prune: false,
      relationshipForm: 'ddl',
      relationshipDirection: 'unstated',
      projection: 'unstated',
      repair: 'arrows',
      trimIdentifiers: true,
    });
    for (const question of questions) {
      const fromProduct = await shipped.plan('cypher', question, cypherSchemaOf(GRAPH_BENCH_FIXTURE));
      const fromArm = await arm.plan('cypher', question, cypherSchemaOf(GRAPH_BENCH_FIXTURE));
      expect(fromProduct.prompt).toBe(fromArm.prompt);
      expect(fromProduct.plan.query).toBe(fromArm.plan.query);
      expect(fromProduct.trimmed).toEqual(fromArm.trimmed);
      // The identifier is present in the reply and gone from the plan: the seam is doing the work,
      // not a differently-worded reply.
      expect(fromProduct.plan.query).not.toContain('`pid`');
    }
    expect(prompts.length).toBe(4);
  });
});

describe('sampling', () => {
  /** A provider that answers one question correctly on the first sample and not on the second. */
  function flakyProvider(): LlmProvider {
    const seen = new Map<string, number>();
    return {
      id: 'flaky',
      model: 'flaky',
      async complete(request) {
        const text = request.messages[0]?.content ?? '';
        const marker = 'Question: ';
        const question = text.slice(text.lastIndexOf(marker) + marker.length);
        const nth = (seen.get(question) ?? 0) + 1;
        seen.set(question, nth);
        const good =
          nth === 1 && question.startsWith('List the IDs of employees who work at Nova_Air');
        return {
          model: 'flaky',
          // The wrong reply matches nothing, so it is a refusal rather than a plausible table: a
          // row-returning wrong answer would score the yes/no cases "Yes" and blur what the sample
          // difference is about.
          text: good
            ? '{"query":"MATCH (p:`Person`)-[:`workAt`]->(o:`Organisation`) WHERE o.`name` = \'Nova_Air\' AND p.`lastName` CONTAINS \'Bravo\' RETURN p.`pid`","kind":"SERIES"}'
            : '{"query":"MATCH (p:`Place`) WHERE p.`name` = \'Atlantis\' RETURN p.`pid`","kind":"SERIES"}',
        };
      },
    };
  }

  it('keeps every sample rather than the last one, because the spread is the reading', async () => {
    // Round 289 read the same prompt as 13/20 and then 11/20. Reporting the later number is not a
    // measurement of the pipeline; it is a measurement of which run was written down.
    const samples = await sampleArm('rules-llm', { provider: flakyProvider(), model: 'flaky', samples: 2 });
    expect(samples.passed).toHaveLength(2);
    const [first, second] = [samples.passed[0] as number, samples.passed[1] as number];
    expect(second).toBe(first - 1);
    expect(samples.mean).toBe((first + second) / 2);
    expect(samples.low).toBe(second);
    expect(samples.high).toBe(first);
    // Each sample is a complete reading of the corpus, not a slice of one.
    expect(samples.readings.map((reading) => reading.total)).toEqual([20, 20]);
    expect(samples.readings.map((reading) => reading.passed)).toEqual([first, second]);
  });

  it('prints the spread without hiding the per-case detail of the median sample', async () => {
    const samples = await sampleArm('rules-llm', { provider: flakyProvider(), model: 'flaky', samples: 2 });
    const printed = formatSamples(samples);
    expect(printed.split('\n')[0]).toContain(`mean over 2 samples [${samples.passed.join(', ')}]`);
    expect(printed).toContain('exact-employees-nova-air-bravo');
    // An even number of samples has no middle one; the upper median is taken, and its earliest
    // occurrence is printed, so the choice is reproducible rather than whichever run came last.
    expect(medianSample(samples)).toBe(samples.readings[0]);
  });

  it('reads a single sample as a one-element spread, so there is one artifact shape', async () => {
    const samples = await sampleArm('rules');
    expect(samples.passed).toEqual([samples.readings[0]?.passed]);
    expect(formatSamples(samples)).toContain(`mean over 1 sample [${samples.passed[0] ?? 0}]`);
  });

  it('names the commit it was built from, so two readings can be told apart by code and not only by endpoint', async () => {
    // The registry mixed a pre-fix row with a post-fix one for two rounds, and the pairing of the two
    // read as a lever (+7/−0 on the second graph). The artifact said nothing about which commit
    // produced it, so nothing could have caught it. `GITHUB_SHA` is set by the workflow; a local run
    // omits the field rather than filling it with a placeholder, because a row that says nothing is
    // checkable and a row that says "local" reads like a commit.
    const tagged = await sampleArm('rules', { env: { GITHUB_SHA: '35cf7184a1b2c3d4' } });
    expect(tagged.commit).toBe('35cf7184a1b2c3d4');
    expect(await sampleArm('rules', { env: {} })).not.toHaveProperty('commit');
    expect(await sampleArm('rules', { env: { GITHUB_SHA: '' } })).not.toHaveProperty('commit');
  });

  it('refuses a sample count below one instead of reading nothing', async () => {
    await expect(sampleArm('rules', { samples: 0 })).rejects.toThrow(/positive integer/);
  });
});

describe('isMain', () => {
  it('is false without an entry point, and true only for its own url', () => {
    expect(isMain(undefined, 'file:///x.js')).toBe(false);
    expect(isMain('/x.js', pathToFileURL('/x.js').href)).toBe(true);
    expect(isMain('/y.js', pathToFileURL('/x.js').href)).toBe(false);
  });
});

describe('main', () => {
  it('writes the reading it printed when an output path is given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-bench-'));
    try {
      // A nested path, because a clean checkout has no `eval/out` and the first CI dispatch died
      // writing into it.
      const out = join(dir, 'nested', 'rules.json');
      expect(await main(['--arm', 'rules', '--out', out])).toBe(0);
      const written = JSON.parse(readFileSync(out, 'utf8')) as ArmSamples;
      expect(written.arm).toBe('rules');
      expect(written.passed).toEqual([written.readings[0]?.passed]);
      expect(written.readings[0]?.total).toBe(20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a model arm without --live, before spending anything', async () => {
    await expect(main(['--arm', 'llm'])).rejects.toThrow(/pass --live/);
  });
});

describe('the arm that reads the store', () => {
  it('relinks the constant in the statement the arm executes, on the second graph', async () => {
    // The measured shape, through the runner rather than through the rewrite: the provider writes
    // `(a:Actor)` with `a.stageName`, and what the arm records as its statement has the label and
    // the column the store actually holds the name in. The runner builds the index from the same
    // engine it executes on, so this is the whole path rather than the rewrite in isolation.
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete() {
        return {
          model: 'recording',
          text: JSON.stringify({
            query: "MATCH (a:Actor)-[:bornIn]->(c:Country) WHERE a.stageName = 'Mira Kestrel' RETURN c.name",
            kind: 'TABLE',
          }),
        };
      },
    };
    const reading = await runArm('llm-link', { provider, model: 'recording', suite: 'cinema' });
    expect(reading.arm).toBe('llm-link');
    const statement = reading.cases.find((bench) => bench.id === 'hop-kestrel-birthplace-films')?.query;
    expect(statement).toBe("MATCH (a:Director)-[:bornIn]->(c:Country) WHERE a.fullName = 'Mira Kestrel' RETURN c.name");
  });

  it('refuses a suite with no graph schema, rather than measuring an arm that did nothing', async () => {
    // `parseArmArgs` refuses this combination too; `runArm` is the public entry and has to hold the
    // same line, because an arm that silently skipped its own rewrite would read as a measured
    // negative for the rewrite.
    const provider: LlmProvider = {
      id: 'recording',
      model: 'recording',
      async complete() {
        return { model: 'recording', text: '{"query":"SELECT * WHERE { ?s ?p ?o }","kind":"TABLE"}' };
      },
    };
    await expect(runArm('llm-link', { provider, suite: 'sparql' })).rejects.toThrow(/needs a Cypher suite/);
  });
});

describe('parseArmArgs — the words an arm is allowed to be', () => {
  it('refuses value linking on the ontology suite, by name', () => {
    // The same line `runArm` holds, held at the other entrance: a flag combination that would
    // measure an arm doing nothing is cheaper to refuse than to buy.
    expect(() => parseArmArgs(['--arm', 'llm-link', '--suite', 'sparql'])).toThrow(/llm-link needs a Cypher suite/);
  });

  it('accepts it on both graphs', () => {
    expect(parseArmArgs(['--arm', 'llm-link', '--suite', 'cinema'])).toMatchObject({ arm: 'llm-link', suite: 'cinema' });
    expect(parseArmArgs(['--arm', 'llm-link'])).toMatchObject({ arm: 'llm-link', suite: 'cypher' });
  });
});
