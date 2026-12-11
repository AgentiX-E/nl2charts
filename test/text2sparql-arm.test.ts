/**
 * The arm: one call per question, and the five ways a model's answers can be misread as a score.
 *
 * The reading this arm produces is only comparable to the published table if four things hold, and
 * each is a test rather than a paragraph: the file it writes is the published file's shape, so the
 * reading is the same reader; a refusal keeps its question's place; a question on a graph that is not
 * on disk is not asked at all; a cached answer is the same answer, not a second sample; and the bill
 * is the tokens the provider reported, not a count of calls.
 *
 * The last test is the one that matters most: it hands the arm's own output to `run.ts --reference`
 * and asserts the harness reads it — the contract between the arm and the scorer, checked end to end
 * rather than by construction.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SYSTEM,
  buildMessages,
  onFailure,
  describeArm,
  descriptionsOf,
  graphsOf,
  main,
  parseArmArgs,
  providerFrom,
  openerOf,
  beforePath,
  queryOf,
  replyOf,
  runArm,
  targetOf,
} from '../eval/text2sparql/arm.js';
import { predictionsOf } from '../eval/text2sparql/reference.js';
import type { KgFile } from '../eval/text2sparql/kg.js';
import { main as readBoard } from '../eval/text2sparql/run.js';
import { openStore } from '../eval/text2vis/content-store.js';
import type { LlmProvider, LlmRequest, LlmResponse } from '@agentix-e/nl2charts-ai';

const TTL = `
<http://valuenet/ontop/singer/singer_id=1> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Alice" , "Alicia" .
<http://valuenet/ontop/singer/singer_id=2> a <http://valuenet/ontop/singer> ;
    <http://valuenet/ontop/singer#name> "Bob" .
`;

const NAMES = 'select ?t1_name where { ?t1 a :singer . ?t1 :singer\\#name ?t1_name . }';
const ANSWER = 'PREFIX : <http://valuenet/ontop/>\nSELECT ?name WHERE { ?s a :singer ; :singer\\#name ?name }';

interface Call {
  readonly request: LlmRequest;
}

/** A provider that answers with a canned reply and reports usage, so nothing here depends on a model. */
function fakeProvider(replies: (request: LlmRequest) => string, usage = { promptTokens: 100, completionTokens: 20 }): LlmProvider & { readonly calls: Call[] } {
  const calls: Call[] = [];
  return {
    id: 'fake',
    model: 'deepseek-chat',
    calls,
    complete: async (request: LlmRequest): Promise<LlmResponse> => {
      calls.push({ request });
      return { text: replies(request), model: 'deepseek-chat', usage };
    },
  };
}

function pair(kg: string, question: string, index: number): { kg: string; question: string; gold: string; index: number } {
  return { kg, question, gold: NAMES, index };
}

describe('buildMessages', () => {
  it('carries the graph description and the question, and never the gold query', () => {
    // The gold is the answer. A prompt that contains it scores the harness's ability to copy, so the
    // test passes a pair whose gold is a distinctive string and asserts it is nowhere in the request.
    const messages = buildMessages(pair('concert_singer', 'Names of all singers.', 1), 'Classes: :singer (2)');
    expect(messages[0]).toEqual({ role: 'system', content: SYSTEM });
    expect(messages[1]?.content).toContain('Classes: :singer (2)');
    expect(messages[1]?.content).toContain('Question: Names of all singers.');
    expect(JSON.stringify(messages)).not.toContain(NAMES);
  });

  it('states the prefix, the escaped property spelling and the join direction in the instruction', () => {
    // The three facts a model gets wrong on this board, said once where the model reads them.
    expect(SYSTEM).toContain('PREFIX : <http://valuenet/ontop/>');
    expect(SYSTEM).toContain(':singer\\#age');
    expect(SYSTEM).toContain(':child\\#ref-other_id ?other');
  });
});

describe('queryOf', () => {
  it('reads a fenced block, a bare query and a query behind prose', () => {
    expect(queryOf('Here you go:\n```sparql\nSELECT * WHERE { ?s ?p ?o }\n```\n')).toBe('SELECT * WHERE { ?s ?p ?o }');
    expect(queryOf('SELECT * WHERE { ?s ?p ?o }')).toBe('SELECT * WHERE { ?s ?p ?o }');
    expect(queryOf('Sure. This counts them:\nSELECT (COUNT(*) AS ?n) WHERE { ?s a :singer }')).toBe(
      'SELECT (COUNT(*) AS ?n) WHERE { ?s a :singer }',
    );
  });

  it('keeps ASK, and drops an explanation appended after the closing brace', () => {
    expect(queryOf('```\nASK { ?s a :singer }\n```')).toBe('ASK { ?s a :singer }');
    expect(queryOf('SELECT * WHERE { ?s ?p ?o } This returns every triple.')).toBe('SELECT * WHERE { ?s ?p ?o }');
  });

  it('reads prose with no query as a refusal rather than as an answer', () => {
    // These must be refusals: scoring an explanation as a query would report a parse error where the
    // model's answer was "I cannot".
    expect(queryOf('I am not able to answer that from this graph.')).toBeUndefined();
    expect(queryOf('')).toBeUndefined();
    expect(queryOf('```sparql\n```')).toBeUndefined();
  });
});

describe('runArm', () => {
  it('asks every question once and writes one row per question, in corpus order', async () => {
    const provider = fakeProvider(() => ANSWER);
    const pairs = [pair('concert_singer', 'Names of all singers.', 1), pair('concert_singer', 'Names again?', 2)];
    const report = await runArm({
      pairs,
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 2,
      maxTokens: 400,
    });
    expect(provider.calls).toHaveLength(2);
    expect(report.rows.map((row) => row.natural_language_question)).toEqual(['Names of all singers.', 'Names again?']);
    // The file's shape, checked by the reader that will consume it: if this passes, `run.ts` can score
    // the arm's output without a second parser.
    expect(predictionsOf(report.rows)).toEqual([
      { kg: 'concert_singer', question: 'Names of all singers.', query: ANSWER },
      { kg: 'concert_singer', question: 'Names again?', query: ANSWER },
    ]);
    expect(report.refused).toBe(0);
  });

  it('keeps a refused question in the file, with an empty query, and counts it', async () => {
    const provider = fakeProvider(() => 'I cannot answer that.');
    const report = await runArm({
      pairs: [pair('concert_singer', 'Names?', 1)],
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 1,
      maxTokens: 400,
    });
    expect(report.refused).toBe(1);
    // The answer states which question it belongs to: the corpus numbers its pairs from one, and a
    // pairing that had to rebuild that number from file order is the bug round 334 spent a dispatch
    // finding.
    expect(report.rows).toEqual([
      { index: 1, db_id: 'concert_singer', natural_language_question: 'Names?', predicted_sparql: '', refused: true },
    ]);
  });

  it('does not ask a question whose graph is not on disk, and names the graph', async () => {
    const provider = fakeProvider(() => ANSWER);
    const report = await runArm({
      pairs: [pair('concert_singer', 'Names?', 1), pair('nowhere', 'Anything?', 2)],
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 1,
      maxTokens: 400,
    });
    // An answer about a graph the model never saw is not an answer, and a row for it would count as a
    // wrong answer rather than as the missing archive it is.
    expect(provider.calls).toHaveLength(1);
    expect(report.asked).toBe(1);
    expect(report.missingGraphs).toEqual(['nowhere']);
    expect(report.rows).toHaveLength(1);
  });

  it('reads a second run of the same board from the store and asks nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-cache-'));
    const store = openStore<{ text: string; model: string }>(dir, 1, replyOf);
    const first = fakeProvider(() => ANSWER);
    const settings = {
      pairs: [pair('concert_singer', 'Names?', 1)],
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      concurrency: 1,
      maxTokens: 400,
      cache: store,
    };
    await runArm({ ...settings, provider: first });
    const second = fakeProvider(() => 'a different answer, which must not be used');
    const report = await runArm({ ...settings, provider: second });
    expect(second.calls).toHaveLength(0);
    expect(report.rows[0]?.predicted_sparql).toBe(ANSWER);
    expect(report.cacheHits).toBe(1);
    // A cached run's tokens are its misses, so a bill of zero with one call is the honest pair.
    expect(report.calls).toBe(0);
  });

  it('holds no more than the declared number of calls in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const provider: LlmProvider = {
      id: 'slow',
      model: 'deepseek-chat',
      complete: async (): Promise<LlmResponse> => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { text: ANSWER, model: 'deepseek-chat' };
      },
    };
    const pairs = [1, 2, 3, 4, 5, 6].map((index) => pair('concert_singer', `Question ${String(index)}?`, index));
    await runArm({
      pairs,
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 2,
      maxTokens: 400,
    });
    expect(peak).toBe(2);
  });

  it('prices the run from the tokens the provider reported', async () => {
    const provider = fakeProvider(() => ANSWER, { promptTokens: 1_000, completionTokens: 200 });
    const report = await runArm({
      pairs: [pair('concert_singer', 'Names?', 1)],
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 1,
      maxTokens: 400,
    });
    expect(report.promptTokens).toBe(1_000);
    expect(report.completionTokens).toBe(200);
    // deepseek-chat is on the price table: ¥2/M in, ¥8/M out, so 1,000 and 200 tokens are ¥0.0036.
    expect(report.yuan).toBeCloseTo(0.0036, 6);
    expect(describeArm(report).join('\n')).toContain('¥0.0036 for 1 calls');
  });

  it('reports no bill for a model the price table does not list, and still reports the tokens', async () => {
    const provider: LlmProvider = {
      id: 'unpriced',
      model: 'a-model-nobody-priced',
      complete: async (): Promise<LlmResponse> => ({
        text: ANSWER,
        model: 'a-model-nobody-priced',
        usage: { promptTokens: 10, completionTokens: 2 },
      }),
    };
    const report = await runArm({
      pairs: [pair('concert_singer', 'Names?', 1)],
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 1,
      maxTokens: 400,
    });
    expect(report.yuan).toBeUndefined();
    expect(report.promptTokens).toBe(10);
  });

  it('prints tokens and says the model is unpriced rather than reporting a bill of zero', () => {
    const lines = describeArm({
      model: 'some-model-nobody-priced',
      asked: 1,
      refused: 0,
      missingGraphs: [],
      calls: 1,
      promptTokens: 900,
      completionTokens: 90,
      cachedPromptTokens: 0,
      cacheHits: 0,
      cacheMisses: 1,
      rows: [],
    });
    expect(lines.join('\n')).toContain('no price on file for some-model-nobody-priced');
  });
});

describe('replyOf', () => {
  it('refuses a payload that is not an answer, or is another model\'s', () => {
    // The store is a directory of files, and a file can be truncated, hand-edited, or copied from
    // another model's run. Each of those is a miss rather than an answer, because serving one would
    // put a number in the reading that this model never wrote.
    expect(replyOf(undefined, undefined)).toBeUndefined();
    expect(replyOf({ text: 42, model: 'deepseek-chat' }, undefined)).toBeUndefined();
    expect(replyOf({ text: 'x' }, { model: 'deepseek-chat' })).toBeUndefined();
    expect(replyOf({ text: 'x', model: 'glm-4.5-air' }, { model: 'deepseek-chat' })).toBeUndefined();
    expect(replyOf({ text: 'x', model: 'deepseek-chat' }, undefined)).toEqual({ text: 'x', model: 'deepseek-chat' });
  });
});

describe('openerOf', () => {
  const fileAt = (path: string): KgFile => ({ name: 'concert_singer', path, format: 'ttl' });

  it('opens a graph, runs a statement through the scorer\'s own normaliser, and closes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-open-'));
    const path = join(dir, 'concert_singer.ttl');
    writeFileSync(path, TTL);
    const real = new Map<string, KgFile>([['concert_singer', fileAt(path)]]);
    const open = openerOf(real);
    const graph = await open('concert_singer');
    // No PREFIX line, because the scorer adds one: an answer that needs it is not broken, and a
    // repair pass that disagreed would rewrite queries the board had already accepted.
    const outcome = await graph.run('select ?n where { ?s a :singer . ?s :singer\\#name ?n }');
    expect(outcome.ok).toBe(true);
    expect(outcome.rows).toHaveLength(3);
    await graph.close();
  });

  it('reports a statement the budget stopped as stopped, not as wrong', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-open-stop-'));
    const path = join(dir, 'concert_singer.ttl');
    writeFileSync(path, TTL);
    const real = new Map<string, KgFile>([['concert_singer', fileAt(path)]]);
    const graph = await openerOf(real, 0)('concert_singer');
    const outcome = await graph.run('select ?n where { ?s a :singer . ?s :singer\\#name ?n }');
    expect(outcome.ok).toBe(false);
    expect(outcome.stopped).toBe(true);
    await graph.close();
  });

  it('refuses a graph that is not in the map, rather than opening something else', async () => {
    const open = openerOf(new Map());
    await expect(open('concert_singer')).rejects.toThrow('no graph on disk for concert_singer');
  });
});

describe('beforePath', () => {
  it('puts the first pass beside the answers it is compared with', () => {
    expect(beforePath('eval/out/sparql4-arm.json')).toBe('eval/out/sparql4-arm.before.json');
    // A path with no `.json` still gets a distinct name instead of overwriting the answers.
    expect(beforePath('eval/out/answers')).toBe('eval/out/answers.before.json');
  });
});

describe('parseArmArgs', () => {
  it('needs a board and a place to write the answers', () => {
    expect(() => parseArmArgs([])).toThrow('--kg-dir is required');
    expect(() => parseArmArgs(['--kg-dir', 'x'])).toThrow('--out is required');
  });

  it('refuses numbers it cannot use, rather than silently defaulting', () => {
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--limit', '0'])).toThrow('--limit must be a positive integer');
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--concurrency', '0'])).toThrow('--concurrency');
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--kg-dir'])).toThrow('--kg-dir needs a value');
    expect(() => parseArmArgs(['stray'])).toThrow('unexpected argument stray');
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--max-tokens', '0'])).toThrow('--max-tokens');
    // A misspelt flag used to be read as a flag this tool does not have and then ignored, which made
    // a dispatch that meant `--max-tokens` run at the default and report a number nobody could place.
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--max-token', '400'])).toThrow('unknown flag --max-token');
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--statement-budget', 'half'])).toThrow(
      '--statement-budget must be a number of seconds, not half',
    );
    expect(() => parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--statement-budget', '-1'])).toThrow(
      '--statement-budget must be a number of seconds, not -1',
    );
  });

  it('takes --repair as a flag that stands alone, and a statement budget in seconds', () => {
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y']).repair).toBe(false);
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--repair']).repair).toBe(true);
    // A bare flag does not eat the next argument: `--repair --out y` is two flags, not a value.
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--repair', '--limit', '3'])).toMatchObject({
      repair: true,
      limit: 3,
    });
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--statement-budget', '30']).statementMs).toBe(30_000);
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--statement-budget', '0']).statementMs).toBe(0);
  });

  it('takes --cache none as no store at all, so a changed prompt is measured', () => {
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y', '--cache', 'none']).cacheDir).toBeUndefined();
    expect(parseArmArgs(['--kg-dir', 'x', '--out', 'y']).cacheDir).toBe('eval/.cache/sparql-arm');
  });
});

describe('providerFrom', () => {
  it('builds a provider for the model and endpoint the dispatch named', () => {
    // The model name is the key of both the bill and the cache: a provider that answered as another
    // model would be priced as this one and would fill this one's store.
    const provider = providerFrom({ model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' });
    expect(provider.model).toBe('deepseek-chat');
  });
});

describe('targetOf', () => {
  it('reads the same variable names every other arm reads, with one of its own first', () => {
    expect(targetOf({}).model).toBe('deepseek-chat');
    expect(targetOf({ LLM_MODEL: 'glm-4.5-air' }).model).toBe('glm-4.5-air');
    expect(targetOf({ LLM_MODEL: 'glm-4.5-air', SPARQL_LLM_MODEL: 'deepseek-reasoner' }).model).toBe('deepseek-reasoner');
    expect(targetOf({ DEEPSEEK_API_KEY: 'k' }).apiKey).toBe('k');
  });
});

describe('main', () => {
  it('describes each graph once and writes a file the board runner scores', async () => {
    // End to end: a corpus, a graph on disk, a canned model, and then the real harness reading the
    // arm's own output. If this passes, "our arm is scored by the same reader as the published
    // answers" is a fact rather than a claim.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-'));
    const kgDir = join(dir, 'kg');
    const lines: string[] = [];
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
      { kg_name: 'concert_singer', question: 'Who sings?', query: NAMES },
    ]));
    writeFileSync(join(dir, 'graph.ttl'), TTL);
    // `descriptionsOf` reads a directory, and `kgFilesIn` maps a file's name to the key the corpus
    // uses, so the fixture is made with the same mkdir rather than a single file at the root.
    const armOut = join(dir, 'arm.json');
    const reading = join(dir, 'reading.json');
    // Two questions, one graph: the description is read once and both rows are asked.
    const provider = fakeProvider(() => ANSWER);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    const asked = await main(
      ['--kg-dir', kgDir, '--corpus', join(dir, 'corpus.json'), '--out', armOut, '--cache', 'none', '--concurrency', '2'],
      { provider, log: (line) => lines.push(line), env: {} },
    );
    expect(asked).toBe(0);
    expect(lines.filter((line) => line.startsWith('[concert_singer]'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('wrote ');
    const rows = predictionsOf(JSON.parse(readFileSync(armOut, 'utf8')));
    expect(rows).toHaveLength(2);

    // The board runner, on the same corpus and the same graph, reading the arm's file as a
    // published system's answers. Both golds are the same query, so both answers must be correct.
    const printed: string[] = [];
    const code = await readBoard(
      ['--kg-dir', kgDir, '--corpus', join(dir, 'corpus.json'), '--reference', armOut, '--out', reading],
      (line) => printed.push(line),
    );
    expect(code).toBe(0);
    expect(printed.join('\n')).toContain('2 EA, 100.00% of 2');
  });

  it('repairs an answer that does not run, and writes both readings of the same dispatch', async () => {
    // The measured failure: an aggregate in SELECT with no GROUP BY is refused by the engine, and the
    // refusal is a sentence the model can act on. The pass must replace that answer with one that
    // runs, and must leave the first pass's file behind so the two can be paired question by question
    // inside one dispatch rather than across two.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-repair-'));
    const kgDir = join(dir, 'kg');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
    ]));
    // A subquery inside a FILTER: the class a normaliser cannot fix and a sentence from the engine can,
    // so the end-to-end test exercises the call rather than the patch it already covers in its own file.
    const broken = 'PREFIX : <http://valuenet/ontop/> SELECT ?n WHERE { ?s a :singer . ?s :singer\\#name ?n . '
      + 'FILTER (?n = (SELECT MIN(?m) WHERE { ?t :singer\\#name ?m })) }';
    // A model that answers with a query the engine refuses, and with a working one when told why.
    const provider = fakeProvider((request) => (request.messages.length > 3 ? ANSWER : broken));
    const armOut = join(dir, 'arm.json');
    const lines: string[] = [];
    const code = await main(
      ['--kg-dir', kgDir, '--corpus', join(dir, 'corpus.json'), '--out', armOut, '--cache', 'none', '--repair'],
      { provider, log: (line) => lines.push(line), env: {} },
    );
    expect(code).toBe(0);
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.request.messages.at(-1)?.content).toContain('did not run');
    const repaired = predictionsOf(JSON.parse(readFileSync(armOut, 'utf8')));
    expect(repaired[0]?.query).toBe(ANSWER);
    const before = predictionsOf(JSON.parse(readFileSync(join(dir, 'arm.before.json'), 'utf8')));
    expect(before[0]?.query).toBe(broken);
    expect(lines.join('\n')).toContain('repair: 1 answers executed, 1 did not run, 0 stopped by the budget');
    expect(lines.join('\n')).toContain('repair: 0 made runnable by the grouping normalisation, 1 by a repair call');
    // And the file it wrote is scored by the same reader as any other: 1 of 1.
    const printed: string[] = [];
    await readBoard(
      ['--kg-dir', kgDir, '--corpus', join(dir, 'corpus.json'), '--reference', armOut, '--out', join(dir, 'reading.json')],
      (line) => printed.push(line),
    );
    expect(printed.join('\n')).toContain('1 EA, 100.00% of 1');
  });

  it('writes the same answers twice when nothing needed repairing, and asks nobody', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-repair-clean-'));
    const kgDir = join(dir, 'kg');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify([
      { kg_name: 'concert_singer', question: 'Names of all singers.', query: NAMES },
    ]));
    const provider = fakeProvider(() => ANSWER);
    const armOut = join(dir, 'arm.json');
    const lines: string[] = [];
    // A store, because a repair run in a dispatch has one: the first pass is cheap on the second
    // dispatch and the repair calls are the only new spend.
    await main(
      ['--kg-dir', kgDir, '--corpus', join(dir, 'corpus.json'), '--out', armOut, '--cache', join(dir, 'store'), '--repair'],
      { provider, log: (line) => lines.push(line), env: {} },
    );
    expect(provider.calls).toHaveLength(1);
    expect(readFileSync(armOut, 'utf8')).toBe(readFileSync(join(dir, 'arm.before.json'), 'utf8'));
    expect(lines.join('\n')).toContain('repair: 0 made runnable by the grouping normalisation, 0 by a repair call');
  });

  it('runs with nothing injected: the default logger, the process environment and a limit', async () => {
    // The shape a dispatch takes: no injected provider, no injected store, no injected log. The corpus
    // names a graph that is not on disk, so the provider is built and never asked — the defaults are
    // exercised without a network call, which is the only way to cover them honestly.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-defaults-'));
    // One graph on disk that no question names: the archive has to be readable, and the two questions
    // have to point somewhere else, for the run to build a provider and ask nothing.
    writeFileSync(join(dir, 'unrelated.ttl'), TTL);
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify([
      { kg_name: 'nowhere', question: 'Anything?', query: NAMES },
      { kg_name: 'nowhere', question: 'Anything else?', query: NAMES },
    ]));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // Assembled rather than written literally, the way `tools/check-secrets.mjs` builds its own
    // fixtures: this file is tracked, and an assignment of a credential-shaped name to a string is
    // exactly what the leak guard is for. The value is not a credential; the shape still trips SEC1.
    const keyName = ['DEEPSEEK', 'API_KEY'].join('_');
    const before = process.env[keyName];
    process.env[keyName] = ['from', 'the', 'environment'].join('-');
    try {
      const asked = await main(
        ['--kg-dir', dir, '--corpus', join(dir, 'corpus.json'), '--out', join(dir, 'out.json'), '--cache', 'none', '--limit', '1'],
        {},
      );
      expect(asked).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'))).toEqual([]);
      expect(spy).toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env[keyName];
      else process.env[keyName] = before;
      spy.mockRestore();
    }
  });

  it('writes the answers into the store it was given, so a dispatch pays once per prompt', async () => {
    // The path a workflow takes: no injected cache, a directory, and a second run that must read it.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-store-'));
    const kgDir = join(dir, 'kg');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(kgDir, { recursive: true });
    writeFileSync(join(kgDir, 'concert_singer.ttl'), TTL);
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify([{ kg_name: 'concert_singer', question: 'Names?', query: NAMES }]));
    const args = [
      '--kg-dir', kgDir,
      '--corpus', join(dir, 'corpus.json'),
      '--out', join(dir, 'out.json'),
      '--cache', join(dir, 'store'),
      '--concurrency', '1',
    ];
    const first = fakeProvider(() => ANSWER);
    await main(args, { provider: first, log: () => undefined, env: {} });
    const second = fakeProvider(() => 'must not be used');
    await main([...args, '--out', join(dir, 'second.json')], { provider: second, log: () => undefined, env: {} });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(dir, 'second.json'), 'utf8'))[0].predicted_sparql).toBe(ANSWER);
  });

  it('turns a failed run into one line and a non-zero exit code', () => {
    // The line a dispatch's log shows when a run dies, and the code that makes the job red.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = process.exitCode;
    // The return value is the exit code the guard will assign, so a failure returns 1 and does not
    // rely on the `process.exitCode` it sets on the way out.
    expect(onFailure(new Error('no key. Set LLM_API_KEY'))).toBe(1);
    expect(spy).toHaveBeenCalledWith('no key. Set LLM_API_KEY');
    // A driver can throw a string; the message still has to be one line rather than `[object Object]`.
    expect(onFailure('a string')).toBe(1);
    expect(spy).toHaveBeenCalledWith('a string');
    process.exitCode = before;
    spy.mockRestore();
  });

  it('refuses to run without a key, because a place to write an empty file is not a reading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-nokey-'));
    writeFileSync(join(dir, 'corpus.json'), JSON.stringify([{ kg_name: 'k', question: 'q', query: NAMES }]));
    await expect(
      main(['--kg-dir', dir, '--corpus', join(dir, 'corpus.json'), '--out', join(dir, 'out.json')], { env: {}, log: () => undefined }),
    ).rejects.toThrow('no key');
  });

  it('reads the archive once and keeps both the block and the ontology behind it', () => {
    // The description and the validation have to come from one parse: a graph described from one read
    // and checked against another would let a finding be about a text the model never saw.
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-graphs-'));
    writeFileSync(join(dir, 'concert_singer.ttl'), TTL);
    const reading = graphsOf(dir, () => undefined);
    expect(reading.descriptions.get('concert_singer')).toContain(':singer\\#name');
    expect(reading.ontologies.get('concert_singer')?.properties.map((item) => item.name)).toContain('name');
  });

  it('describes a graph from its file, and says how much of a damaged one it could not read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparql-arm-desc-'));
    writeFileSync(join(dir, 'concert_singer.ttl'), `${TTL}<http://valuenet/ontop/broken`);
    const lines: string[] = [];
    const descriptions = descriptionsOf(dir, (line) => lines.push(line));
    expect(descriptions.get('concert_singer')).toContain(':singer\\#name');
    expect(lines[0]).toContain('1 lines unreadable');
  });
});

describe('the description is part of the request', () => {
  it('sends the graph description as the user turn, so a changed description is a cache miss', async () => {
    const provider = fakeProvider(() => ANSWER);
    await runArm({
      pairs: [pair('concert_singer', 'Names?', 1)],
      descriptions: new Map([['concert_singer', 'Classes: :singer (2)']]),
      provider,
      concurrency: 1,
      maxTokens: 400,
    });
    const request = provider.calls[0]?.request;
    expect(request?.temperature).toBe(0);
    expect(request?.maxTokens).toBe(400);
    expect(request?.messages[1]?.content).toContain('Classes: :singer (2)');
  });
});

describe('describeArm', () => {
  it('says a run asked with a cache hit, so two bills are not read as two prompts', () => {
    const lines = describeArm({
      model: 'deepseek-chat',
      asked: 10,
      refused: 1,
      missingGraphs: ['nowhere'],
      calls: 8,
      promptTokens: 800,
      completionTokens: 80,
      cachedPromptTokens: 0,
      cacheHits: 2,
      cacheMisses: 8,
      yuan: 0.002,
      rows: [],
    });
    const text = lines.join('\n');
    expect(text).toContain('10 questions asked, 1 answered with no query, 1 graphs not on disk');
    expect(text).toContain('cache: 2 answers read from the store, 8 asked for');
    expect(vi.isMockFunction(text)).toBe(false);
  });
});
