import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { GRAPH_RECIPE, SHIPPED_SQL } from '@agentix-e/nl2charts-ai';
import { SHIPPED_CHART_CONSTRAINTS } from '@agentix-e/nl2charts-chart';
import {
  COST_SCALE,
  DOMAIN_ORDER,
  MANIFEST_PATH,
  buildManifest,
  costScore,
  digestOf,
  extractBetween,
  extractLine,
  firstDifference,
  internalProblems,
  main,
  manifestProblems,
  round2,
  round6,
  selfTest,
  summaryLine,
} from '../tools/shipment-manifest.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FILES = [
  'packages/ai/src/recipe.ts',
  'packages/ai/src/graph-recipe.ts',
  'packages/ai/src/graph-ask.ts',
  'packages/chart/src/constraints.ts',
  'eval/bird/shipment.json',
  'eval/baseline/bird.json',
  'eval/baseline/bird-ves.json',
  'eval/graph/default-arm.json',
  'eval/graph/real-metrics.json',
  'eval/baseline/spider4sparql-arm.json',
  'eval/text2vis/baseline.json',
];

const temps: string[] = [];

/** A scratch repository root holding exactly the files the manifest reads, plus the manifest. */
function scratchRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shipment-manifest-'));
  temps.push(dir);
  for (const relativePath of [...FILES, MANIFEST_PATH]) {
    const source = resolve(ROOT, relativePath);
    const target = resolve(dir, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target);
  }
  return dir;
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('cost-normalized score arithmetic', () => {
  it('ranks the two SQL arms in accuracy points per 1,000 bill tokens', () => {
    expect(round2(65.93)).toBe(65.93);
    expect(round6(0.0016625)).toBe(0.001663);
    expect(COST_SCALE).toEqual({ tokensPerCase: 1000, yuanPerCase: 1 });
    expect(costScore(65.93, { unit: 'tokensPerCase', value: 317 })).toBe(207.98);
    expect(costScore(63.97, { unit: 'tokensPerCase', value: 736 })).toBe(86.92);
    expect(costScore(85.9, { unit: 'tokensPerCase', value: 962.36 })).toBe(89.26);
    expect(costScore(84.24, { unit: 'tokensPerCase', value: 962.36 })).toBe(87.53);
  });

  it('refuses a finite score for a zero-cost or invalid cost arm', () => {
    expect(costScore(66.63, { unit: 'tokensPerCase', value: 0 })).toBeNull();
    expect(costScore(66.63, { unit: 'tokensPerCase', value: -1 })).toBeNull();
    expect(costScore(66.63, { unit: 'tokensPerCase', value: Number.NaN })).toBeNull();
    expect(costScore(66.63, { unit: 'yuanPerCase', value: 0 })).toBeNull();
  });

  it('normalises a yuan-per-case arm in accuracy points per CNY', () => {
    expect(costScore(66.63, { unit: 'yuanPerCase', value: 0.001663 })).toBe(round2(66.63 / 0.001663));
    expect(costScore(66.63, { unit: 'yuanPerCase', value: 0.001663 })).toBe(40066.15);
  });
});

describe('byte-level literal extraction', () => {
  const source = 'header\nexport const X = {\n  arm: \'one\',\n};\ntrailer\n';

  it('returns the exact bytes from the marker through the end marker', () => {
    const literal = extractBetween(source, 'export const X = {', '\n};');
    expect(literal).toBe("export const X = {\n  arm: 'one',\n};");
    expect(extractLine(source, "arm: 'one'")).toBe("arm: 'one',");
  });

  it('refuses a missing marker, a missing end and a missing line', () => {
    expect(() => extractBetween(source, 'export const Y = {', '\n};')).toThrow(/literal marker not found/);
    expect(() => extractBetween(source, 'export const X = {', '\nEND')).toThrow(/literal end not found/);
    expect(() => extractLine(source, 'nothing here')).toThrow(/source line not found/);
  });

  it('extracts the three shipped declarations from the real source tree', () => {
    const sql = extractBetween(
      readFileSync(resolve(ROOT, 'packages/ai/src/recipe.ts'), 'utf8'),
      'export const SHIPPED_SQL: SqlRecipe = {',
      '\n};',
    );
    expect(sql).toContain(`arm: '${SHIPPED_SQL.arm}'`);
    expect(sql).toContain(`name: '${SHIPPED_SQL.name}'`);
    const graph = extractBetween(
      readFileSync(resolve(ROOT, 'packages/ai/src/graph-recipe.ts'), 'utf8'),
      'export const GRAPH_RECIPE: GraphRecipe = {',
      '\n};',
    );
    const parsed = JSON.parse(graph.slice(graph.indexOf('{'), graph.lastIndexOf('}') + 1)) as unknown;
    expect(parsed).toEqual(GRAPH_RECIPE);
    const constraints = extractLine(
      readFileSync(resolve(ROOT, 'packages/chart/src/constraints.ts'), 'utf8'),
      'export const SHIPPED_CHART_CONSTRAINTS',
    );
    for (const constraint of SHIPPED_CHART_CONSTRAINTS) expect(constraints).toContain(`'${constraint}'`);
  });
});

describe('the manifest built from the real repository', () => {
  const manifest = buildManifest(ROOT);
  const domain = (name: (typeof DOMAIN_ORDER)[number]) => {
    const found = manifest.domains.find((entry) => entry.domain === name);
    if (found === undefined) throw new Error(`missing domain ${name}`);
    return found;
  };

  it('pins the four domains and their summary', () => {
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.kind).toBe('product-shipment-manifest');
    expect(manifest.generatedBy).toBe('tools/shipment-manifest.ts');
    expect(manifest.formula.score).toBe('accuracyPercent / (costPerCase / costScale)');
    expect(manifest.domains.map((entry) => entry.domain)).toEqual([...DOMAIN_ORDER]);
    expect(manifest.summary).toEqual({
      domains: 4,
      agreed: 4,
      refused: 0,
      allAgree: true,
      normalizedScoreDomains: ['text2sql', 'text2cypher', 'text2sparql'],
      zeroCostDomains: ['text2viz'],
    });
    expect(internalProblems(manifest)).toEqual([]);
    expect(JSON.stringify(buildManifest(ROOT))).toBe(JSON.stringify(manifest));
    expect(summaryLine(manifest)).toContain('4/4 domains agree');
  });

  it('selects the SQL arm with the highest cost-normalized score and pins its ledger and declarations', () => {
    const sql = domain('text2sql');
    expect(sql.product.declaration).toBe('SHIPPED_SQL');
    expect(sql.product.values).toMatchObject({
      name: 'shipped-sql',
      arm: 'macsql-prompt',
      template: 'macsql-bird',
      schemaLines: 400,
      dialects: ['SQLite'],
    });
    expect(sql.product.values.reading).toBe(SHIPPED_SQL.reading);
    expect(sql.evidence.candidates).toEqual([
      expect.objectContaining({ id: 'assembled', role: 'incumbent', accuracyPercent: 63.97, normalizedScore: 86.92 }),
      expect.objectContaining({ id: 'macsql-prompt', role: 'challenger', accuracyPercent: 65.93, normalizedScore: 207.98 }),
    ]);
    expect(sql.selection).toEqual({
      basis: 'cost-normalized-score',
      winner: 'macsql-prompt',
      score: 207.98,
      scoreUnit: 'accuracy points per 1,000 bill tokens per case',
      gatePassed: true,
      agreesWithProduct: true,
    });
    expect(sql.gate).toMatchObject({ kind: 'paired-shipment', passed: true, recipe: 'shipped-sql', alpha: 0.05, minDeltaPp: 1, tokenTariff: 5 });
    expect(sql.refusals).toEqual([]);
    const literal = extractBetween(
      readFileSync(resolve(ROOT, 'packages/ai/src/recipe.ts'), 'utf8'),
      'export const SHIPPED_SQL: SqlRecipe = {',
      '\n};',
    );
    expect(sql.product.sources[0]?.sha256).toBe(digestOf(literal));
    expect(sql.evidence.ledger.sha256).toBe(digestOf(readFileSync(resolve(ROOT, 'eval/bird/shipment.json'), 'utf8')));
    expect(sql.evidence.declarations.map((entry) => entry.value)).toEqual(['macsql-prompt', 'macsql-prompt']);
  });

  it('selects the promoted Cypher arm by cost-normalized score and matches the graph gate', () => {
    const cypher = domain('text2cypher');
    expect(cypher.product.values).toEqual(JSON.parse(JSON.stringify(GRAPH_RECIPE)));
    expect(cypher.evidence.candidates).toEqual([
      expect.objectContaining({
        id: 'llm-link-exemplar-mask-resolve-retry-arrow',
        role: 'incumbent',
        accuracyPercent: 84.24,
        normalizedScore: 87.53,
      }),
      expect.objectContaining({
        id: 'llm-link-exemplar-mask-resolve-retry-arrow-clauses',
        role: 'challenger',
        accuracyPercent: 85.9,
        normalizedScore: 89.26,
      }),
    ]);
    for (const candidate of cypher.evidence.candidates) {
      expect(candidate.cost.value).toBe(962.36);
      expect(candidate.cost.unit).toBe('tokensPerCase');
    }
    expect(cypher.selection).toMatchObject({
      basis: 'cost-normalized-score',
      winner: GRAPH_RECIPE.arm,
      score: 89.26,
      gatePassed: true,
      agreesWithProduct: true,
    });
    expect(cypher.gate).toMatchObject({
      kind: 'paired-promotion',
      passed: true,
      adopt: true,
      deltaPp: 1.66,
      minDeltaPp: 1,
      guardSigmas: 1.96,
    });
    expect(cypher.refusals).toEqual([]);
  });

  it('pins the SPARQL confirmed reading and the asker defaults it depends on', () => {
    const sparql = domain('text2sparql');
    expect(sparql.product.values).toEqual({
      recipeArm: GRAPH_RECIPE.arm,
      emptyRetryDefault: 'diagnosed',
      vocabularyRepair: true,
    });
    expect(sparql.product.sources).toHaveLength(3);
    expect(sparql.evidence.candidates).toEqual([
      {
        id: 'sparql-arm@3',
        role: 'confirmed',
        correct: 689,
        total: 1034,
        accuracyPercent: 66.63,
        cost: {
          unit: 'yuanPerCase',
          value: 0.001663,
          source: 'eval/baseline/spider4sparql-arm.json#cost.measuredYuan',
          note: '1.72 CNY over 1034 scored cases (1369 calls)',
        },
        normalizedScore: 40066.15,
      },
    ]);
    expect(sparql.selection).toEqual({
      basis: 'single-confirmed-reading',
      winner: 'sparql-arm@3',
      score: 40066.15,
      scoreUnit: 'accuracy points per CNY per case',
      gatePassed: true,
      agreesWithProduct: true,
    });
    expect(sparql.gate).toMatchObject({
      kind: 'single-confirmed-reading',
      passed: true,
      promptVersion: 'sparql-arm@3',
      model: 'deepseek-chat',
      beforeOnly: 10,
      afterOnly: 22,
      measuredYuan: 1.72,
    });
    expect(sparql.refusals).toEqual([]);
  });

  it('records the zero-cost deterministic Text2Viz baseline without inventing a score', () => {
    const viz = domain('text2viz');
    expect(viz.product.values).toEqual({ constraints: [...SHIPPED_CHART_CONSTRAINTS] });
    expect(viz.evidence.candidates).toEqual([
      {
        id: 'rule-recommender',
        role: 'confirmed',
        correct: 676,
        total: 1470,
        accuracyPercent: 45.99,
        cost: {
          unit: 'tokensPerCase',
          value: 0,
          source: 'eval/text2vis/baseline.json',
          note: 'deterministic rule recommender: no model call',
        },
        normalizedScore: null,
        zeroCost: true,
      },
    ]);
    expect(viz.selection).toEqual({
      basis: 'zero-token-deterministic',
      winner: 'rule-recommender',
      score: null,
      scoreUnit: null,
      gatePassed: true,
      agreesWithProduct: true,
    });
    expect(viz.gate).toMatchObject({
      kind: 'baseline-floor',
      passed: true,
      scored: 1470,
      top1: 676,
      shortlist: 757,
      declined: 6,
      censusHit: 676,
      constraints: [...SHIPPED_CHART_CONSTRAINTS],
    });
    expect(viz.refusals).toEqual([]);
  });

  it('checks the stored manifest against the rebuild', () => {
    expect(manifestProblems(ROOT)).toEqual([]);
    expect(existsSync(resolve(ROOT, MANIFEST_PATH))).toBe(true);
    expect(readFileSync(resolve(ROOT, MANIFEST_PATH), 'utf8')).toBe(`${JSON.stringify(manifest, null, 2)}\n`);
  });
});

describe('refusal paths on a tampered tree', () => {
  it('names a stored manifest whose selection winner was edited', () => {
    const root = scratchRoot();
    const path = resolve(root, MANIFEST_PATH);
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.replace('"winner": "macsql-prompt"', '"winner": "assembled"'));
    const problems = manifestProblems(root);
    expect(problems.some((problem) => problem.includes('differs from the rebuild at domains[0].selection.winner'))).toBe(true);
  });

  it('names formatting drift even when the parsed JSON is equal', () => {
    const root = scratchRoot();
    const path = resolve(root, MANIFEST_PATH);
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.replace('\n  "schemaVersion": 1,', '\n   "schemaVersion": 1,'));
    expect(manifestProblems(root).some((problem) => problem.includes('formatting differs from the rebuild'))).toBe(true);
  });

  it('refuses a missing, unreadable or unbuildable manifest', () => {
    const missing = scratchRoot();
    rmSync(resolve(missing, MANIFEST_PATH));
    expect(manifestProblems(missing).some((problem) => problem.includes('missing manifest'))).toBe(true);

    const unreadable = scratchRoot();
    writeFileSync(resolve(unreadable, MANIFEST_PATH), '{not json');
    expect(manifestProblems(unreadable)).toEqual([`${MANIFEST_PATH} is not valid JSON`]);

    const broken = scratchRoot();
    rmSync(resolve(broken, 'packages/ai/src/recipe.ts'));
    expect(manifestProblems(broken).some((problem) => problem.includes('cannot rebuild the manifest'))).toBe(true);
  });

  it('refuses a product literal that no longer names the exported arm', () => {
    const root = scratchRoot();
    const recipePath = resolve(root, 'packages/ai/src/recipe.ts');
    const source = readFileSync(recipePath, 'utf8');
    writeFileSync(recipePath, source.replace("arm: 'macsql-prompt'", "arm: 'other-arm'"));
    const fresh = buildManifest(root);
    expect(fresh.domains[0]?.selection.agreesWithProduct).toBe(false);
    expect(fresh.domains[0]?.refusals.some((refusal) => refusal.includes("literal does not name the exported arm 'macsql-prompt'"))).toBe(true);
    expect(internalProblems(fresh).length).toBeGreaterThan(0);
    expect(manifestProblems(root).length).toBeGreaterThan(0);
  });

  it('refuses a ledger edit that selects a combination the product does not ship', () => {
    const root = scratchRoot();
    const ledgerPath = resolve(root, 'eval/bird/shipment.json');
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      decisions: {
        challenger: { correct: number; total: number; tokensPerCase: number };
        paired: { onlyChallenger: number; onlyIncumbent: number };
      }[];
    };
    const decision = ledger.decisions[0];
    if (decision === undefined) throw new Error('missing ledger decision');
    decision.challenger.correct = 900;
    decision.challenger.tokensPerCase = 800;
    decision.paired.onlyChallenger = 9;
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    const fresh = buildManifest(root);
    const sql = fresh.domains[0];
    expect(sql?.selection.winner).toBe('assembled');
    expect(sql?.selection.agreesWithProduct).toBe(false);
    expect(sql?.refusals.some((refusal) => refusal.includes("highest cost-normalized candidate 'assembled' is not the shipped arm 'macsql-prompt'"))).toBe(true);
    expect(sql?.refusals.some((refusal) => refusal.includes('paired shipment gate'))).toBe(true);
    expect(manifestProblems(root).some((problem) => problem.includes('differs from the rebuild at domains[0]'))).toBe(true);
  });

  it('refuses an arm whose cheap price wins the score but whose accuracy loses the paired gate', () => {
    const root = scratchRoot();
    const ledgerPath = resolve(root, 'eval/bird/shipment.json');
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      decisions: {
        challenger: { correct: number; total: number; tokensPerCase: number };
        paired: { onlyChallenger: number; onlyIncumbent: number };
      }[];
    };
    const decision = ledger.decisions[0];
    if (decision === undefined) throw new Error('missing ledger decision');
    // 900 questions is a lower accuracy than the incumbent, yet its cheap price keeps the
    // cost-normalized score high: the score alone would keep a candidate the gate must refuse.
    decision.challenger.correct = 900;
    decision.paired.onlyChallenger = 9;
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    const fresh = buildManifest(root);
    const sql = fresh.domains[0];
    expect(sql?.selection.winner).toBe('macsql-prompt');
    expect(sql?.selection.gatePassed).toBe(false);
    expect(sql?.selection.agreesWithProduct).toBe(false);
    expect(sql?.refusals.some((refusal) => refusal.includes('paired shipment gate'))).toBe(true);
    expect(internalProblems(fresh).some((problem) => problem.includes('did not pass'))).toBe(true);
  });

  it('refuses a bypassed graph gate and a mismatched SPARQL accuracy', () => {
    const root = scratchRoot();
    const graphLedgerPath = resolve(root, 'eval/graph/default-arm.json');
    const graphLedger = JSON.parse(readFileSync(graphLedgerPath, 'utf8')) as { evidence: { ex: number } };
    graphLedger.evidence.ex = 0.8;
    writeFileSync(graphLedgerPath, `${JSON.stringify(graphLedger, null, 2)}\n`);
    const sparqlPath = resolve(root, 'eval/baseline/spider4sparql-arm.json');
    const sparql = JSON.parse(readFileSync(sparqlPath, 'utf8')) as { accuracyPercent: number };
    sparql.accuracyPercent = 60;
    writeFileSync(sparqlPath, `${JSON.stringify(sparql, null, 2)}\n`);
    const fresh = buildManifest(root);
    const cypher = fresh.domains[1];
    expect(cypher?.selection.agreesWithProduct).toBe(false);
    expect(cypher?.refusals.some((refusal) => refusal.includes('ledger evidence is not the promoted arm reading'))).toBe(true);
    const sparqlDomain = fresh.domains[2];
    expect(sparqlDomain?.selection.agreesWithProduct).toBe(false);
    expect(sparqlDomain?.refusals.some((refusal) => refusal.includes('disagrees with the published 60%'))).toBe(true);
  });
});

describe('first difference and self-test', () => {
  it('walks arrays, missing keys and primitives to the exact path', () => {
    expect(firstDifference({ a: [1, 2] }, { a: [1, 2] })).toBeNull();
    expect(firstDifference({ a: [1, 2] }, { a: [1, 3] })).toBe('a[1]');
    expect(firstDifference({ a: [1] }, { a: [1, 2] })).toBe('a[1]');
    expect(firstDifference({ a: { b: 1 } }, { a: {} })).toBe('a.b');
    expect(firstDifference({ a: 1 }, { a: 2 })).toBe('a');
    expect(firstDifference([1], { 0: 1 })).toBe('<root>');
    expect(firstDifference(1, 2)).toBe('<root>');
  });

  it('runs the self-test clean', () => {
    const lines: string[] = [];
    expect(selfTest((line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('tampered manifests refused');
    expect(lines.join('\n')).toContain('0 problems');
  });
});

describe('command line entry', () => {
  it('checks the repository manifest and regenerates it byte-for-byte', () => {
    const lines: string[] = [];
    expect(main(['--check'], (line) => lines.push(line), ROOT)).toBe(0);
    expect(lines.join('\n')).toContain('4/4 domains agree');
    expect(lines.join('\n')).toContain('3 numeric cost-normalized selections (text2sql, text2cypher, text2sparql), zero-cost: text2viz');

    const scratch = mkdtempSync(join(tmpdir(), 'shipment-manifest-out-'));
    temps.push(scratch);
    const out = join(scratch, 'manifest.json');
    const writeLines: string[] = [];
    expect(main(['--write', '--out', out], (line) => writeLines.push(line), ROOT)).toBe(0);
    expect(writeLines.join('\n')).toContain('wrote');
    expect(readFileSync(out, 'utf8')).toBe(readFileSync(resolve(ROOT, MANIFEST_PATH), 'utf8'));
  });

  it('exits non-zero on a tampered tree and on an internal refusal during --write', () => {
    const root = scratchRoot();
    const path = resolve(root, MANIFEST_PATH);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"winner": "macsql-prompt"', '"winner": "assembled"'));
    const lines: string[] = [];
    expect(main(['--check'], (line) => lines.push(line), root)).toBe(1);
    expect(lines.join('\n')).toContain('FAILED');
    expect(lines.join('\n')).toContain('domains[0].selection.winner');

    const tampered = scratchRoot();
    const recipePath = resolve(tampered, 'packages/ai/src/recipe.ts');
    writeFileSync(recipePath, readFileSync(recipePath, 'utf8').replace("arm: 'macsql-prompt'", "arm: 'other-arm'"));
    const blockedOut = resolve(tampered, 'blocked.json');
    const writeLines: string[] = [];
    expect(main(['--write', '--out', blockedOut], (line) => writeLines.push(line), tampered)).toBe(1);
    expect(writeLines.join('\n')).toContain('does not name the exported arm');
    expect(existsSync(blockedOut)).toBe(false);
  });

  it('runs the real CLI process with exit code 0', () => {
    const tsx = resolve(ROOT, 'node_modules/.bin/tsx');
    const result = spawnSync(tsx, ['tools/shipment-manifest.ts', '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('4/4 domains agree');
  });
});
