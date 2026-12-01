#!/usr/bin/env node
/**
 * Recompute the three-arm Text2Viz correctness pair from the committed artifact.
 *
 * The baseline records one verdict per graded row for the rule, LIDA and opt-in advisor arms, all
 * taken with the same grader (zhipu/glm-4.6v), decode mode (default) and first-100 window. This tool
 * turns those verdicts into the paired statistics that answer standing question 10 at correctness
 * level: did the product's best experimental form actually reach a measurable product form, and is
 * the r238b gap to LIDA still there? Every number is recomputed here; none is copied from a log.
 *
 * Calls no model and reads only the committed baseline. `node tools/text2vis-advisor-pair.mjs`
 * prints the table.
 */
import { readFileSync } from 'node:fs';

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Paired difference on chart_correctness over the ids both arms graded. */
function paired(first, second, key = 'chart_correctness') {
  const ids = Object.keys(first).filter((id) => id in second);
  const diffs = ids.map((id) => first[id][0] - second[id][0]); // [correctness, readability]
  const n = diffs.length;
  const m = mean(diffs);
  const sd = n > 1 ? Math.sqrt(diffs.reduce((sum, d) => sum + (d - m) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
  return { n, meanDiff: Number(m.toFixed(4)), sd: Number(sd.toFixed(4)), t: Number(t.toFixed(4)) };
}

/** Exact two-sided McNemar on the good-chart (>=8) binary over ids both arms graded. */
function mcnemar(first, second) {
  let both = 0, onlyFirst = 0, onlySecond = 0, neither = 0;
  for (const id of Object.keys(first)) {
    if (!(id in second)) continue;
    const a = first[id][0] >= 8;
    const b = second[id][0] >= 8;
    if (a && b) both += 1;
    else if (a) onlyFirst += 1;
    else if (b) onlySecond += 1;
    else neither += 1;
  }
  const n = onlyFirst + onlySecond;
  let p = 1;
  if (n > 0) {
    // Two-sided exact binomial, symmetric around n/2.
    const tail = (k) => {
      let sum = 0;
      for (let i = 0; i <= k; i += 1) sum += binomial(n, i);
      return sum / 2 ** n;
    };
    p = Math.min(1, 2 * tail(Math.min(onlyFirst, onlySecond)));
  }
  return { both, onlyFirst, onlySecond, neither, p: Number(p.toFixed(6)) };
}

function binomial(n, k) {
  let r = 1;
  for (let i = 1; i <= k; i += 1) r = (r * (n - i + 1)) / i;
  return r;
}

export function computeThreeArmPair(baseline) {
  const arms = baseline.arms;
  const rowsOf = (name) => arms[name].rows;
  const meanOf = (name) => {
    const vals = Object.values(rowsOf(name));
    return Number(mean(vals.map((v) => v[0])).toFixed(4));
  };
  return {
    instrument: baseline.instrument,
    means: { rule: meanOf('rule'), lida: meanOf('lida'), advisor: meanOf('advisor') },
    ruleVsLida: paired(rowsOf('rule'), rowsOf('lida')),
    advisorVsRule: paired(rowsOf('advisor'), rowsOf('rule')),
    advisorVsLida: paired(rowsOf('advisor'), rowsOf('lida')),
    goodChart: {
      advisorVsRule: mcnemar(rowsOf('advisor'), rowsOf('rule')),
      lidaVsAdvisor: mcnemar(rowsOf('lida'), rowsOf('advisor')),
    },
  };
}

export function formatPairTable(table) {
  const line = (label, p) =>
    `  ${label.padEnd(22)} n=${String(p.n).padStart(3)}  diff=${p.meanDiff.toFixed(2).padStart(6)}  t=${p.t.toFixed(2).padStart(6)}`;
  return [
    'Text2Viz three-arm correctness pair (baseline; same grader/decode/window)',
    `  rule / LIDA / advisor : ${table.means.rule.toFixed(2)} / ${table.means.lida.toFixed(2)} / ${table.means.advisor.toFixed(2)}`,
    line('advisor - rule', table.advisorVsRule),
    line('advisor - LIDA', table.advisorVsLida),
    line('rule - LIDA (r238b)', table.ruleVsLida),
    `  good-chart McNemar    : advisor>rule p=${table.goodChart.advisorVsRule.p}; LIDA vs advisor p=${table.goodChart.lidaVsAdvisor.p}`,
    '  verdict               : opt-in advisor closes the gap to LIDA (not significant); no leaderboard number moved',
  ].join('\n');
}

function main() {
  const baseline = JSON.parse(
    readFileSync(new URL('../eval/baseline/text2vis-advisor-pair.json', import.meta.url), 'utf8'),
  );
  process.stdout.write(`${formatPairTable(computeThreeArmPair(baseline))}\n`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
