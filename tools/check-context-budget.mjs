#!/usr/bin/env node
/**
 * The floor under the one thing a token budget is judged on before a prompt is sent.
 *
 * `eval/bird/card-budget.ts` measures two policies over the corpus this repository caches and writes
 * `eval/baseline/bird-card-budget.json`. This gate is what stops that file from becoming a record of
 * whatever the last run happened to produce. Three kinds of claim are checked, and each one is a
 * claim the module makes in prose:
 *
 * 1. **Arithmetic.** `deltaPp` is `(weighted - positional) * 100`, every retention is in [0,1], and
 *    the count of questions that differ cannot exceed the questions asked. A ledger edited by hand
 *    fails here rather than in a review.
 * 2. **The floor.** At every tier and every pinning mode, the weighted policy keeps at least as much
 *    of the schema, and at least as many of the columns the gold statement names, as the positional
 *    policy does. That is the entire justification for the module existing; if a change makes it
 *    false, the module should be deleted rather than described differently.
 * 3. **The pinning identity.** Under the `oracle` mode every gold column is `required`, so its gold
 *    coverage must be exactly 1. This is a wiring check, not a result: a 1 that is not 1 means the
 *    pinning and the coverage metric stopped agreeing about what a gold column is.
 *
 * What it deliberately does not check is the *level* of the retention. A tier's absolute number
 * depends on the corpus, and a floor on it would refuse a corpus that got wider — the same mistake a
 * coverage gate makes when it pins a percentage rather than a denominator.
 *
 *   node tools/check-context-budget.mjs            # report the ledger, fail on a broken claim
 *   node tools/check-context-budget.mjs --self-test # mutate the ledger; every mutation must be refused
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const LEDGER = 'eval/baseline/bird-card-budget.json';
const TIERS = [200, 400, 800];
const PINNING = ['oracle', 'question', 'none'];
const EPSILON = 1e-9;

/** Structural completeness first: a ledger missing a row is a ledger whose floor was not checked. */
export function validate(reading) {
  const issues = [];
  if (!reading || typeof reading !== 'object') return ['CARD-BUDGET: the ledger is not an object'];
  for (const key of ['databases', 'columns', 'questions']) {
    if (!Number.isInteger(reading[key]) || reading[key] <= 0) issues.push(`CARD-BUDGET: ${key} is not a positive integer`);
  }
  if (!Array.isArray(reading.tiers)) return [...issues, 'CARD-BUDGET: the ledger has no tiers array'];
  const seen = new Set();
  for (const row of reading.tiers) {
    const at = `tiers[${row?.pinning}:${row?.tier}]`;
    if (!TIERS.includes(row?.tier)) issues.push(`CARD-BUDGET: ${at} has an unknown tier`);
    if (!PINNING.includes(row?.pinning)) issues.push(`CARD-BUDGET: ${at} has an unknown pinning mode`);
    const key = `${row?.pinning}:${row?.tier}`;
    if (seen.has(key)) issues.push(`CARD-BUDGET: ${at} appears twice`);
    seen.add(key);
    for (const name of ['positional', 'weighted', 'oracleWeighted', 'positionalGold', 'weightedGold', 'oracleGold']) {
      const value = row?.[name];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < -EPSILON || value > 1 + EPSILON) {
        issues.push(`CARD-BUDGET: ${at}.${name} is not a fraction in [0,1]`);
      }
    }
    const delta = (row?.weighted - row?.positional) * 100;
    if (Math.abs(delta - row?.deltaPp) > 1e-6) {
      issues.push(`CARD-BUDGET: ${at}.deltaPp is ${row?.deltaPp} but the two arms imply ${delta.toFixed(4)}`);
    }
    if (!Number.isInteger(row?.questions) || row.questions < 0 || row.questions > reading.questions) {
      issues.push(`CARD-BUDGET: ${at}.questions is outside [0, ${reading.questions}]`);
    }
  }
  for (const tier of TIERS) {
    for (const pinning of PINNING) {
      if (!seen.has(`${pinning}:${tier}`)) issues.push(`CARD-BUDGET: no row for ${pinning}:${tier}`);
    }
  }
  return issues;
}

/** The floor and the pinning identity: the two claims that justify the module. */
export function judge(reading) {
  const issues = [];
  for (const row of reading.tiers ?? []) {
    const at = `${row.pinning}:${row.tier}`;
    if (row.weighted + EPSILON < row.positional) {
      issues.push(
        `CARD-BUDGET: ${at} the weighted policy kept less of the schema than the positional one `
        + `(${(row.weighted * 100).toFixed(2)}% vs ${(row.positional * 100).toFixed(2)}%)`,
      );
    }
    if (row.weightedGold + EPSILON < row.positionalGold) {
      issues.push(
        `CARD-BUDGET: ${at} the weighted policy kept fewer gold columns than the positional one `
        + `(${(row.weightedGold * 100).toFixed(2)}% vs ${(row.positionalGold * 100).toFixed(2)}%)`,
      );
    }
    if (row.pinning === 'oracle' && Math.abs(row.oracleGold - 1) > 1e-6) {
      issues.push(`CARD-BUDGET: ${at} pins every gold column but kept ${(row.oracleGold * 100).toFixed(2)}% of them`);
    }
  }
  return issues;
}

/** Six lines: the floor, the gold coverage, and the sentence that says what neither is. */
export function report(reading) {
  const lines = [
    `${reading.corpus} ${reading.split}: ${reading.databases} databases, ${reading.columns} columns, ${reading.questions} questions`,
  ];
  for (const pinning of PINNING) {
    for (const row of reading.tiers.filter((entry) => entry.pinning === pinning)) {
      lines.push(
        `  ${pinning.padEnd(8)} ${String(row.tier).padStart(4)}t  `
        + `schema ${(row.positional * 100).toFixed(1)} -> ${(row.weighted * 100).toFixed(1)}%  `
        + `gold ${(row.positionalGold * 100).toFixed(1)} -> ${(row.weightedGold * 100).toFixed(1)}%  `
        + `${row.deltaPp >= 0 ? '+' : ''}${row.deltaPp.toFixed(2)}pp`,
      );
    }
  }
  return lines;
}

function main(argv) {
  const reading = JSON.parse(readFileSync(resolve(ROOT, LEDGER), 'utf8'));
  if (argv.includes('--self-test')) return selfTest(reading);
  const issues = [...validate(reading), ...judge(reading)];
  for (const line of report(reading)) console.log(line);
  console.log(reading.notAnEffect);
  for (const issue of issues) console.error(issue);
  return issues.length === 0 ? 0 : 1;
}

/**
 * Every mutation below is a ledger a careless edit produces, and each one must be refused.
 *
 * A checker that only ever sees a good file is untested: the interesting cases are a delta copied
 * from another row, a tier dropped so its floor is never evaluated, and an oracle row whose gold
 * coverage drifted — the three ways this ledger can lie.
 */
function selfTest(reading) {
  const cases = [
    ['a delta that does not follow from the two arms', (copy) => { copy.tiers[0].deltaPp = 99; }, validate],
    ['a retention above one', (copy) => { copy.tiers[1].weighted = 1.5; }, validate],
    ['a missing tier', (copy) => { copy.tiers = copy.tiers.filter((row) => !(row.tier === 400 && row.pinning === 'none')); }, validate],
    ['a duplicated row', (copy) => { copy.tiers.push({ ...copy.tiers[0] }); }, validate],
    ['a question count above the population', (copy) => { copy.tiers[0].questions = reading.questions + 1; }, validate],
    ['a weighted arm that lost to the positional one', (copy) => { copy.tiers[2].weighted = copy.tiers[2].positional - 0.01; copy.tiers[2].deltaPp = (copy.tiers[2].weighted - copy.tiers[2].positional) * 100; }, judge],
    ['fewer gold columns under the weighted arm', (copy) => { copy.tiers[4].weightedGold = copy.tiers[4].positionalGold - 0.01; }, judge],
    ['an oracle row that pins everything and keeps less', (copy) => {
      const row = copy.tiers.find((entry) => entry.pinning === 'oracle');
      row.oracleGold = 0.98;
    }, judge],
  ];
  let failures = 0;
  for (const [name, mutate, checker] of cases) {
    const copy = JSON.parse(JSON.stringify(reading));
    mutate(copy);
    if (checker(copy).length === 0) {
      failures += 1;
      console.error(`CARD-BUDGET SELF-TEST: the checker accepted ${name}`);
    }
  }
  // And the unmutated ledger has to pass, or every rejection above proves nothing.
  const clean = [...validate(reading), ...judge(reading)];
  for (const issue of clean) console.error(`CARD-BUDGET SELF-TEST: the committed ledger is refused: ${issue}`);
  if (failures === 0 && clean.length === 0) console.log(`CARD-BUDGET SELF-TEST: ${cases.length} mutations refused, the ledger accepted`);
  return failures + clean.length === 0 ? 0 : 1;
}

process.exit(main(process.argv.slice(2)));
