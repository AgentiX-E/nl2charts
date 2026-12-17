import { describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import {
  BENCHMARKS,
  NOISE_FLOORS,
  REQUIRED,
  RIVAL_AVAILABILITY,
  noiseLines,
  noiseProblems,
  rivalProblems,
  checkCoverage,
  describeCoverage,
  entryCoverage,
  main,
  resolveReading,
  formatValue,
  type Benchmark,
  type Rival,
  type Reader,
  type Reading,
} from '../eval/benchmarks.js';
import type { NoiseFloor } from '../eval/benchmarks.js';

/** A reader over an in-memory tree, so the gate's rules are tested without touching the disk. */
const reader = (files: Record<string, unknown>): Reader => (file) => {
  if (!(file in files)) throw new Error(`ENOENT ${file}`);
  return files[file];
};

const TREE = {
  'eval/baseline/bird.json': {
    floors: { minidev: { select: 56, 'macsql-prompt': 64.3 }, dev: { 'select-mixed': 62.5 } },
  },
  'eval/baseline/bird-ves.json': { rves: 59.81, ex: 65.93, scored: 1532, of: 1532 },
  'eval/text2vis/baseline.json': { top1: 676, render: { rendered: 1418 } },
  // WikiSQL's row cites a percentage and carries the counts beside it; the fixture holds what the
  // manifest reads, and the file itself is checked against its own counts in
  // `test/wikisql-baseline.test.ts` rather than here.
  'eval/baseline/wikisql.json': { exact: 7183, exactPct: 85.3, scored: 8421 },
  // Spider's row cites the reading a submission would be scored on — the statement as the reference's
  // grammar reads it, after `eval/spider/normalize.ts` — and the as-written reading travels beside it
  // in the same file. The counts behind both are checked against their percentages in
  // `test/spider-baseline.test.ts` rather than here.
  'eval/baseline/spider.json': { exact: 618, exactPct: 59.77, exactAfterNormalize: 61.9, scored: 1034 },
  // Held as the manifest reads it: a percent under `arms.selected.published`, because every row of
  // this table is a percent and the arm's raw fraction stays in `arms.readings`.
  'eval/nvbench2/metrics.json': { arms: { selected: { published: { 'f1@3': 32.23 } } } },
  // The released CypherBench row reads the pool of seven shards, which is the leaderboard's own
  // denominator. The ledger's arithmetic (`ex == correct/total`, a commit and a run per entry) is
  // checked in `test/graph-real-metrics.test.ts`; here the fixture holds what the manifest resolves.
  'eval/graph/real-metrics.json': {
    readings: {
      pooled: { exPercent: 67.97, psjs: { rate: 0.823 }, executable: { rate: 0.9932 } },
      'pooled-resolve': { exPercent: 79.22, psjs: { rate: 0.8642 }, executable: { rate: 0.9945 } },
      // Exact, not rounded: a fixture that quotes 0.8816 for a file holding 0.8815770186002498 is
      // the drift this test exists to catch, and rounding it here would make the pin a display
      // choice rather than a reading.
      'pooled-quoting-330': {
        exPercent: 80.88,
        psjs: { rate: 0.8815770186002498 },
        executable: { rate: 0.9940374787052811 },
      },
      // The round 364 reading stays in the ledger as the incumbent the round-390 normaliser was
      // paired against.
      'pooled-arrow-364': {
        exPercent: 84.24,
        psjs: { rate: 0.900072190651598 },
        executable: { rate: 0.995741056218058 },
      },
      // The round 390 promoted reading: the row now cites this entry, and its rate travels exact.
      'pooled-clauses-390': {
        exPercent: 85.9,
        psjs: { rate: 0.9031882088753495 },
        executable: { rate: 0.9948892674616695 },
      },
    },
  },
  // The SPARQL row cites the configuration that ships — one call a question plus the repair — and
  // the file keeps the arm alone underneath it. Both readings live in one file, and the arithmetic of
  // each half is checked in `test/sparql-baseline.test.ts`; here the only question is whether the
  // table prints the number the file holds.
  'eval/baseline/spider4sparql-arm.json': { accuracyPercent: 66.63, correct: 689, scored: 1034 },
};

const row = (patch: Partial<Benchmark> = {}): Benchmark => ({
  id: 'x',
  domain: 'text2sql',
  name: 'X',
  source: 'https://example.invalid',
  corpus: 'one table',
  metrics: ['EX'],
  status: 'absent',
  gap: 'The corpus is not vendored and no harness reads it, which is what a gap has to say.',
  ...patch,
});

describe('resolving a reading', () => {
  it('descends plain keys and array indices', () => {
    const value = resolveReading({ file: 'f', path: ['a', '0', 'b'], kind: 'run', unit: 'percent', note: '' },
      reader({ f: { a: [{ b: 7 }] } }));
    expect(value).toBe(7);
  });

  it('finds an arm by name rather than by position', () => {
    // An artifact's arms are an array whose order changes with what the dispatch asked for. A
    // position would be a citation that silently points at another arm three rounds later.
    const value = resolveReading({ file: 'f', path: ['arms', '#arm=select-mixed', 'accuracy'], kind: 'run', unit: 'percent', note: '' },
      reader({ f: { arms: [{ arm: 'select', accuracy: 0.6 }, { arm: 'select-mixed', accuracy: 0.6234 }] } }));
    expect(value).toBeCloseTo(0.6234, 6);
  });

  it('answers undefined for every way a citation can fail', () => {
    const missingFile = (): never => { throw new Error('ENOENT'); };
    expect(resolveReading({ file: 'f', path: ['a'], kind: 'run', unit: 'percent', note: '' }, missingFile)).toBeUndefined();
    expect(resolveReading({ file: 'f', path: ['a', 'b'], kind: 'run', note: '' }, reader({ f: { a: 1 } }))).toBeUndefined();
    expect(resolveReading({ file: 'f', path: ['a'], kind: 'run', unit: 'percent', note: '' }, reader({ f: { a: 'x' } }))).toBeUndefined();
    expect(resolveReading({ file: 'f', path: ['a'], kind: 'run', unit: 'percent', note: '' }, reader({ f: { a: Number.NaN } }))).toBeUndefined();
    expect(resolveReading({ file: 'f', path: ['#arm=x', 'acc'], kind: 'run', note: '' }, reader({ f: { a: [] } }))).toBeUndefined();
    expect(resolveReading({ file: 'f', path: ['a'], kind: 'run', unit: 'percent', note: '' }, reader({ f: null }))).toBeUndefined();
    expect(resolveReading({ file: 'f', path: ['x'], kind: 'run', note: '' }, reader({ f: [1, 2] }))).toBeUndefined();
  });

  it('resolves every reading the real manifest cites', () => {
    // The rows are only worth having if the numbers are there. This is the assertion the workflow
    // runs, written as a test so it fails on a pull request rather than on a schedule.
    for (const benchmark of BENCHMARKS) {
      if (benchmark.reading === undefined) continue;
      const value = resolveReading(benchmark.reading, reader(TREE));
      expect(value, `${benchmark.id} cites ${benchmark.reading.file} ${benchmark.reading.path.join('.')}`)
        .toBeTypeOf('number');
    }
  });
});

/** Every number in a fixture, by the path `resolveReading` would take to it. */
function leavesOf(value: unknown, prefix: readonly string[] = []): { path: string[]; value: number }[] {
  if (typeof value === 'number') return [{ path: [...prefix], value }];
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, inner]) => leavesOf(inner, [...prefix, key]));
  }
  return [];
}

describe('the fixture the gate is exercised on', () => {
  it('quotes the files it names, so a literal cannot drift into decoration', () => {
    // The defect this closes was real and silent: the fixture said 60.93% for the SPARQL row while the
    // file it named held 65.47%, and every assertion still passed, because the only thing the rows
    // assert is "resolves to a number". A fixture that looks like a pin and is not one is worse than
    // no fixture: it tells a reader the numbers are held when nothing holds them. Every leaf is
    // therefore read back out of the file.
    const disk: Reader = (file) => JSON.parse(readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8'));
    let checked = 0;
    for (const [file, tree] of Object.entries(TREE)) {
      for (const leaf of leavesOf(tree)) {
        const actual = resolveReading({ file, path: leaf.path, kind: 'run', note: '' }, disk);
        expect(actual, `${file} ${leaf.path.join('.')}`).toBe(leaf.value);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});

describe('the rules a row has to keep', () => {
  it('accepts the manifest as it ships', () => {
    expect(checkCoverage(BENCHMARKS, reader(TREE))).toEqual([]);
  });

  it('refuses a duplicate id', () => {
    const issues = checkCoverage([row({ id: 'a' }), row({ id: 'a' })], reader(TREE));
    expect(issues.join('\n')).toContain('duplicate id');
  });

  it('refuses a metric that is both measured and awaited, because then one of the two is wrong', () => {
    const issues = checkCoverage([row({ metrics: ['EX', 'PSJS'], awaiting: ['PSJS'] })], reader(TREE));
    expect(issues.join('\n')).toContain('PSJS is both measured and awaited');
  });

  it('refuses a row that names no metric', () => {
    expect(checkCoverage([row({ metrics: [] })], reader(TREE)).join('\n')).toContain('names no metric');
  });

  it('refuses a measured row with nothing to measure', () => {
    expect(checkCoverage([row({ status: 'measured' })], reader(TREE)).join('\n'))
      .toContain('measured with no reading');
  });

  it('refuses a citation that does not resolve', () => {
    const issues = checkCoverage([
      row({ status: 'measured', reading: { file: 'nope.json', path: ['a'], kind: 'run', unit: 'percent', note: '' } }),
    ], reader(TREE));
    expect(issues.join('\n')).toContain('reads no number');
  });

  it('refuses a percentage that is not one', () => {
    const issues = checkCoverage([
      row({ status: 'measured', reading: { file: 'f', path: ['a'], kind: 'run', unit: 'percent', note: '' } }),
    ], reader({ f: { a: 6234 } }));
    expect(issues.join('\n')).toContain('is not a percentage');
  });

  it('lets a count be larger than a hundred', () => {
    // 1,418 rendered figures and 676 hits are counts. The first draft of this table bounded every
    // measured value by 100 and called the Text2Vis reading "664 percent".
    expect(checkCoverage([
      row({ status: 'measured', reading: { file: 'f', path: ['a'], kind: 'census', unit: 'count', note: '' } }),
    ], reader({ f: { a: 1418 } })).filter((issue) => !issue.includes('required'))).toEqual([]);
  });

  it('refuses an absence with no reason and an instrumented row that cites a number', () => {
    const thin = checkCoverage([row({ gap: 'not built' })], reader(TREE));
    expect(thin.join('\n')).toContain('no reason a reader can act on');
    const cited = checkCoverage([
      row({ status: 'instrumented', reading: { file: 'f', path: ['a'], kind: 'run', unit: 'percent', note: '' } }),
    ], reader({ f: { a: 1 } }));
    expect(cited.join('\n')).toContain('instrumented but cites a reading');
  });

  it('refuses a missing leaderboard the plan names', () => {
    const issues = checkCoverage([row({ id: 'wikisql' })], reader(TREE));
    expect(issues.filter((issue) => issue.includes('required leaderboard is missing')))
      .toHaveLength(REQUIRED.length - 1);
  });
});

describe('a reading over a narrower denominator', () => {
  const narrowed = { scored: 600, of: 1532, why: 'the artifact in this repository covers 600 of the 1,532 questions, which is not the row' };
  const cited = { file: 'eval/baseline/bird-ves.json', path: ['rves'], kind: 'run' as const, unit: 'percent' as const, note: '' };
  const partial = (patch: Partial<Benchmark> = {}): Benchmark => row({ status: 'partial', reading: cited, narrowed, ...patch });
  const only = (issues: readonly string[]): string => issues.filter((issue) => !issue.includes('required')).join('\n');

  it('accepts a subset reading whose size and reason are both stated', () => {
    expect(only(checkCoverage([partial()], reader(TREE)))).toBe('');
  });

  it('refuses a subset reading with no denominator', () => {
    // The shape that put 63.67% on 600 questions beside 62.34% on 1,532 as though the two were
    // ordered. A `partial` row without a size is that sentence with the evidence removed.
    expect(only(checkCoverage([partial({ narrowed: undefined })], reader(TREE))))
      .toContain('partial with no denominator');
  });

  it('refuses a denominator that is not one, and one that is the whole split', () => {
    expect(only(checkCoverage([partial({ narrowed: { ...narrowed, scored: 0 } })], reader(TREE))))
      .toContain('is not a denominator');
    expect(only(checkCoverage([partial({ narrowed: { ...narrowed, scored: 1532 } })], reader(TREE))))
      .toContain('which is what measured means');
  });

  it('refuses a subset with a reason too thin to act on', () => {
    expect(only(checkCoverage([partial({ narrowed: { ...narrowed, why: 'subset' } })], reader(TREE))))
      .toContain('no reason a reader can act on');
  });

  it('refuses a row that claims a full measurement and a narrower one at once', () => {
    expect(only(checkCoverage([row({ status: 'measured', reading: cited, narrowed })], reader(TREE))))
      .toContain('names a narrower denominator');
    expect(only(checkCoverage([row({ status: 'instrumented', narrowed })], reader(TREE))))
      .toContain('names a narrower denominator');
  });

  it('still refuses a subset reading that reads no number', () => {
    const issues = checkCoverage([partial({ reading: { ...cited, path: ['nope'] } })], reader(TREE));
    expect(only(issues)).toContain('reads no number');
  });

  it('prints the denominator on the line a report quotes', () => {
    // "56.56% R-VES" and "56.56% R-VES over 600 of 1,532 questions" are different claims, and the
    // log line is the one that gets copied.
    const lines = describeCoverage([partial({ id: 'r' })], reader(TREE));
    expect(lines[0]).toContain('= 59.81 (600 of 1532)');
  });

  it('keeps the shipped manifest honest about its own denominator', () => {
    // This used to assert that at least one row was `partial`, because the R-VES row was — a
    // 600-question reading published beside a 1,532-question leaderboard. That reading was re-run
    // over the whole split, so the count is now zero and an assertion on the count would have had
    // to be deleted rather than strengthened. The invariant that survives the row is the pairing
    // between the status and the denominator, so it is asserted in both directions: a row that
    // carries a denominator is a subset row, and a subset row carries one.
    for (const benchmark of BENCHMARKS.filter((row) => row.narrowed !== undefined)) {
      expect(benchmark.status, `${benchmark.id} carries a denominator but is not partial`).toBe('partial');
      expect(benchmark.narrowed?.scored).toBeLessThan(benchmark.narrowed?.of ?? 0);
      expect(benchmark.narrowed?.scored).toBeGreaterThan(0);
    }
    for (const benchmark of BENCHMARKS.filter((row) => row.status === 'partial')) {
      expect(benchmark.narrowed, `${benchmark.id} is partial without a denominator`).toBeDefined();
    }
    // And the row whose denominator moved is pinned, because "no partial rows" is also what a
    // manifest looks like when somebody deletes a reading instead of widening it.
    const rves = BENCHMARKS.find((row) => row.id === 'bird-dev-rves');
    expect(rves?.status).toBe('measured');
    expect(rves?.narrowed).toBeUndefined();
  });
});

describe('the gate', () => {
  it('prints the table and exits zero on the shipped manifest', async () => {
    // Read from disk rather than from the fixture. This is the gate's own run — the command the
    // workflow executes — and a fixture that is missing a file, or stale in one, would make the
    // assertion a statement about the fixture. The drift between the two is held by the test above;
    // here the subject is what a reader of the log would see.
    const lines: string[] = [];
    const exit = await main([], undefined, (line) => lines.push(line));
    expect(exit).toBe(0);
    expect(lines.some((line) => line.includes('text2sql bird-dev: measured, EX = 65.93'))).toBe(true);
    expect(lines.some((line) => line.includes('text2viz text2vis: measured, top-1 = 676'))).toBe(true);
    // The two graph fields print a dash and a status, which is the whole point of the rows: before
    // them the table could not say "cypher" at all, and a field the table cannot name is a field
    // whose absence nobody reads as a gap.
    // One number per label. The row used to print `EX/PSJS = 68.06`, which named two measurements and
    // showed one; it now prints all three columns, each resolved from the ledger rather than written
    // into the sentence, because a row that hard-codes its second number is a row that can disagree
    // with the file the first one comes from.
    expect(lines.some((line) => line.includes('text2cypher cypherbench: measured, EX = 85.9, PSJS = 0.9032, executable = 0.9949'))).toBe(true);
    expect(lines.some((line) => line.includes('text2sparql spider4sparql: measured, EA = 66.63'))).toBe(true);
    // Ten: nine leaderboards with a number, plus Spider4SPARQL, which stopped being a board read and
    // now carries an arm of this repository on it.
    expect(lines.at(-1)).toContain('10 of 11 leaderboards carry a number');
  });

  it('names the failing row and exits non-zero', async () => {
    const lines: string[] = [];
    const exit = await main([], () => { throw new Error('ENOENT'); }, (line) => lines.push(line));
    expect(exit).toBe(1);
    expect(lines.some((line) => line.startsWith('COVERAGE: bird-dev: reads no number'))).toBe(true);
  });

  it('can be asked to print nothing but the verdict', async () => {
    const lines: string[] = [];
    await main(['--quiet'], reader(TREE), (line) => lines.push(line));
    expect(lines.every((line) => line.startsWith('COVERAGE:'))).toBe(true);
    expect(lines.some((line) => line.includes('bird-dev: measured'))).toBe(false);
  });
});

describe('the table it prints', () => {
  it('groups by domain, because the two are read by different plans', () => {
    const lines = describeCoverage(BENCHMARKS, reader(TREE));
    const domains = lines.map((line) => line.split(' ')[1]);
    expect(domains.indexOf('text2viz')).toBeGreaterThan(domains.lastIndexOf('text2sql'));
    // Four fields, printed in the order the plan lists them: the graph pair after the chart pair.
    expect(domains.indexOf('text2cypher')).toBeGreaterThan(domains.lastIndexOf('text2viz'));
    expect(domains.indexOf('text2sparql')).toBeGreaterThan(domains.lastIndexOf('text2cypher'));
  });

  it('prints a dash where there is no number, never a zero', () => {
    const lines = describeCoverage([row({ id: 'a' })], reader(TREE));
    expect(lines[0]).toContain('= —');
  });

  it('says a floor is a floor, because a floor and a reading are different claims', () => {
    // The log line is what a reader quotes into a document. A floor is the minimum a rerun may not
    // fall below; a line that printed `62.5` bare would put a number in a report that no run
    // produced, and the reading on that arm is 62.34. `bird-dev` itself stops citing a floor this
    // round — its row is the shipped arm's run — so the property is tested on a row of its own.
    const lines = describeCoverage([row({
      id: 'f',
      status: 'measured',
      gap: '',
      reading: { file: 'eval/baseline/bird.json', path: ['floors', 'dev', 'select-mixed'], kind: 'floor', unit: 'percent', note: '' },
    })], reader(TREE));
    expect(lines[0]).toContain('= 62.5 (floor)');
  });

  it('quotes a measurement to four places rather than a float to seventeen', () => {
    // The rate column is a ratio, and the ledger holds it at full precision. The line is what gets
    // copied into a report, so it shows what the column means: 0.8816 is a different run from
    // 0.8814, and nothing after the fourth place is a difference between runs.
    expect(formatValue(0.8815770186002498)).toBe('0.8816');
    expect(formatValue(0.9940374787052811)).toBe('0.994');
    // A count never grows a decimal point, and a percentage is already at the precision it is read.
    expect(formatValue(676)).toBe('676');
    expect(formatValue(66.63)).toBe('66.63');
    expect(formatValue(0)).toBe('0');
  });

  it('says a count is a count, so a hit count is never read as a percentage', () => {
    const lines = describeCoverage([row({
      id: 'c',
      status: 'measured',
      gap: '',
      reading: { file: 'eval/text2vis/baseline.json', path: ['top1'], kind: 'run', unit: 'count', note: '' },
    })], reader(TREE));
    expect(lines[0]).toContain('= 676 (count)');
  });

  it('leaves an observed percentage unqualified', () => {
    const lines = describeCoverage([row({
      id: 'r',
      status: 'measured',
      gap: '',
      reading: { file: 'eval/baseline/bird.json', path: ['floors', 'dev', 'select-mixed'], kind: 'run', unit: 'percent', note: '' },
    })], reader(TREE));
    expect(lines[0]).toContain('= 62.5');
    expect(lines[0]).not.toContain('(floor)');
    expect(lines[0]).not.toContain('(count)');
  });
});

describe('the defaults the workflow relies on', () => {
  it('reads the repository itself when no reader is injected', async () => {
    // `pnpm bench:coverage` passes nothing; the citations are resolved against the files on disk.
    // A test that only ever injects a reader would never load `eval/baseline/bird.json`, which is
    // the file the workflow actually checks.
    const lines: string[] = [];
    const exit = await main([], undefined, (line) => lines.push(line));
    expect(exit).toBe(0);
    expect(lines.some((line) => line.includes('bird-dev: measured, EX = 65.93'))).toBe(true);
  });

  it('prints to the console when no logger is injected', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await main(['--quiet'], reader(TREE));
      expect(spy.mock.calls.flat().join('\n')).toContain('COVERAGE:');
    } finally {
      spy.mockRestore();
    }
  });

  it('runs only when the module is the entry point', async () => {
    const moduleUrl = new URL('../eval/benchmarks.ts', import.meta.url).href;
    const lines: string[] = [];
    expect(await entryCoverage('elsewhere.ts', moduleUrl, (line) => lines.push(line))).toBeUndefined();
    expect(lines).toEqual([]);
    const code = await entryCoverage(fileURLToPath(moduleUrl), moduleUrl, (line) => lines.push(line), []);
    expect(code).toBe(0);
    // Ten: nine leaderboards with a number, plus Spider4SPARQL, which stopped being a board read and
    // now carries an arm of this repository on it.
    expect(lines.at(-1)).toContain('10 of 11 leaderboards carry a number');
  });
});

describe('the rival column', () => {
  // Frozen at the day the manifest was last extended: a rival read after this date is a rival the
  // test cannot vouch for, which is the assertion the real gate makes with the actual clock.
  const TODAY = '2026-12-08';
  const example = (patch: Partial<Rival> = {}): Rival => ({
    system: 'Example-SQL',
    score: 70,
    metric: 'dev EM',
    split: 'dev',
    conditions: 'no hints, GPT-4, no training',
    model: 'GPT-4',
    availability: 'paper-only',
    evidence: 'https://example.invalid/paper',
    checkedAt: '2026-11-20',
    note: 'A checked reference point.',
    ...patch,
  });
  // One row per required leaderboard so the REQUIRED check is satisfied and only the rival under
  // test can fail. `patch` is applied to a single row, identified by id.
  const manifest = (id: string, patch: Partial<Rival>): Benchmark[] =>
    REQUIRED.map((name) => row({ id: name, rival: example(name === id ? patch : {}) }));
  const only = (issues: readonly string[]): string => issues.join('\n');

  it('accepts a manifest where every required row names a rival', () => {
    expect(rivalProblems(manifest('spider-dev', {}), TODAY)).toEqual([]);
  });

  it('accepts the manifest as it ships, Spider included', () => {
    expect(rivalProblems(BENCHMARKS, TODAY)).toEqual([]);
  });

  it('refuses a required row whose comparison is still prose', () => {
    const rows = REQUIRED.map((name) => row({ id: name, rival: name === 'spider-dev' ? undefined : example() }));
    expect(only(rivalProblems(rows, TODAY))).toContain('spider-dev: no rival');
  });

  it('ignores rows outside REQUIRED and duplicate ids, leaving both to the coverage check', () => {
    // rivalProblems prices only the rows the plan commits to. A non-required row has no promised
    // comparison, and a duplicate id is a coverage error already reported there — double-counting
    // either here would make one defect read as two.
    const rows = [...manifest('spider-dev', {}), row({ id: 'experimental', rival: undefined })];
    expect(rivalProblems(rows, TODAY)).toEqual([]);
    const withDuplicate = [...manifest('spider-dev', {}), row({ id: 'spider-dev', rival: example({ score: 66.5 }) })];
    expect(rivalProblems(withDuplicate, TODAY)).toEqual([]);
  });

  it('refuses an unrecognised availability', () => {
    expect(only(rivalProblems(manifest('spider-dev', { availability: 'vibes' as never }), TODAY)))
      .toContain('availability');
  });

  it('requires a null score when there is no published rival, and a number otherwise', () => {
    expect(only(rivalProblems(manifest('text2vis', { availability: 'none', score: 0 }), TODAY)))
      .toContain('score must be null');
    expect(only(rivalProblems(manifest('spider-dev', { availability: 'released', score: null }), TODAY)))
      .toContain('score must be a number');
  });

  it('accepts a no-rival row with a null score and a reason', () => {
    expect(rivalProblems(manifest('text2vis', {
      availability: 'none', score: null, note: 'No external system publishes an accuracy on these rows.',
    }), TODAY)).toEqual([]);
  });

  it('refuses a score outside a percentage and a non-finite one', () => {
    expect(only(rivalProblems(manifest('spider-dev', { score: 140 }), TODAY))).toContain('not a percentage');
    expect(only(rivalProblems(manifest('spider-dev', { score: Number.NaN }), TODAY))).toContain('not a percentage');
  });

  it('refuses a rival that names no system, split, metric, conditions or model', () => {
    expect(only(rivalProblems(manifest('spider-dev', { system: '' }), TODAY))).toContain('no system');
    expect(only(rivalProblems(manifest('spider-dev', { split: '' }), TODAY))).toContain('no split');
    expect(only(rivalProblems(manifest('spider-dev', { metric: '' }), TODAY))).toContain('no metric');
    expect(only(rivalProblems(manifest('spider-dev', { conditions: '' }), TODAY))).toContain('no conditions');
    expect(only(rivalProblems(manifest('spider-dev', { model: '' }), TODAY))).toContain('no model');
  });

  it('refuses a rival with no note, a non-URL evidence, or an unread date', () => {
    expect(only(rivalProblems(manifest('spider-dev', { note: '' }), TODAY))).toContain('no note');
    expect(only(rivalProblems(manifest('spider-dev', { evidence: 'not a url' }), TODAY))).toContain('evidence');
    expect(only(rivalProblems(manifest('spider-dev', { checkedAt: 'yesterday' }), TODAY))).toContain('checkedAt');
    expect(only(rivalProblems(manifest('spider-dev', { checkedAt: '2026-12-20' }), TODAY))).toContain('after');
  });

  it('refuses a Spider dev entry that quotes the DAIL-SQL test EM', () => {
    // D58: the 66.5 in the paper's table is TEST EM. dev EM is 70.0. Writing 66.5 under a dev
    // heading is the same error the leader's 77.14 once was, so the column refuses it.
    const rows = manifest('spider-dev', { score: 66.5, metric: 'dev EM', split: 'dev' });
    expect(only(rivalProblems(rows, TODAY))).toContain('test-only');
  });

  it('accepts the corrected DAIL-SQL dev EM and the Graphix dev EM on Spider', () => {
    expect(rivalProblems(manifest('spider-dev', { score: 70, system: 'DAIL-SQL + GPT-4', metric: 'dev EM' }), TODAY)).toEqual([]);
    expect(rivalProblems(manifest('spider-dev', { score: 77.1, system: 'Graphix-T5-3B + PICARD', metric: 'dev EM' }), TODAY)).toEqual([]);
  });

  it('exports the availability vocabulary', () => {
    expect(RIVAL_AVAILABILITY).toContain('none');
    expect(RIVAL_AVAILABILITY).toContain('released');
    expect(RIVAL_AVAILABILITY).toContain('paper-only');
  });
});

describe('the noise floor', () => {
  it('passes on the floors this repository ships, so the row cannot be a transcription', () => {
    // The check runs on the table itself: 66 flips and a net of 8 are two numbers that have to
    // satisfy `won + lost = 66` and `won - lost = 8`, and nothing but this test ever re-derives them.
    expect(noiseProblems(NOISE_FLOORS)).toEqual([]);
  });

  it('prints a negative net with its sign, which is the direction a treatment can lose in', () => {
    // A floor is not required to be an improvement, and the sign is the reading: 1 won against 5 lost
    // is 6 flips and a net of -4, and printing "-4" as "4" would turn a loss into a gain.
    const [line] = noiseLines([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 100, flipped: 6, net: -4 }]);
    expect(line).toContain('net -4 (-4.00pp)');
    expect(noiseProblems([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 100, flipped: 6, net: -4 }])).toEqual([]);
  });

  it('refuses a net larger than the flips that produced it', () => {
    const problems = noiseProblems([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 100, flipped: 4, net: 6 }]);
    expect(problems.join(' ')).toContain('a net cannot exceed the flips');
  });

  it('refuses a pair of counts no two-way split can produce', () => {
    // 5 flips and a net of 2 would need won = 3.5.
    const problems = noiseProblems([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 100, flipped: 5, net: 2 }]);
    expect(problems.join(' ')).toContain('no pair of counts can satisfy');
  });

  it('refuses a replicate that compares a dispatch with itself', () => {
    const problems = noiseProblems([{ corpus: 'x', arm: 'a', runs: ['7', '7'], cases: 100, flipped: 4, net: 0 }]);
    expect(problems.join(' ')).toContain('compares a dispatch with itself');
    // Two copies of a *named* arm in one run is the legitimate A/A control; two copies of the same
    // arm id is still one arm, whatever the field says.
    expect(
      noiseProblems([{ corpus: 'x', arm: 'a', runs: ['7', '7'], arms: ['a', 'a'], cases: 100, flipped: 4, net: 0 }]).join(' '),
    ).toContain('compares a dispatch with itself');
  });

  it('accepts the in-run A/A pair, and prints the two copies rather than a run compared with itself', () => {
    // The Mini-Dev floor is two copies of one arm inside one dispatch: `runs` are equal by
    // construction, so the refusal above has to be answered by the arms, not by the run ids.
    // Typed rather than inferred: a literal in an argument position is contextually typed into a
    // tuple, but a `const` is not, and `string[]` is not `readonly [string, string]` — which is how
    // this test passed locally and failed the CI typecheck (run `45975721855`).
    const floor: NoiseFloor = { corpus: 'x', arm: 'a', runs: ['7', '7'], arms: ['a', 'a#2'], cases: 100, flipped: 24, net: 2 };
    expect(noiseProblems([floor])).toEqual([]);
    const [line] = noiseLines([floor]);
    expect(line).toContain('between a and a#2, two copies inside run 7');
    // The bound is derived from the counts, not stored: 24 flips over 100 questions is one sigma of
    // 4.90pp, and the same counts over 496 would be 0.99pp.
    expect(line).toContain('a delta below 9.80pp is two draws of one arm');
  });

  it('refuses a pair that names both two dispatches and two arms', () => {
    // Two runs of two different arms is a treatment comparison, not a replicate, and a row that
    // records it as a floor would price the treatment as noise.
    const problems = noiseProblems([
      { corpus: 'x', arm: 'a', runs: ['1', '2'], arms: ['a', 'b'], cases: 100, flipped: 4, net: 0 },
    ]);
    expect(problems.join(' ')).toContain('a pair is one or the other');
  });

  it('refuses a flip count that is not a count of the corpus', () => {
    expect(noiseProblems([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 10, flipped: 11, net: 1 }]).join(' ')).toContain(
      'which is not a count of them',
    );
    expect(noiseProblems([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 10, flipped: -1, net: 1 }]).join(' ')).toContain(
      'which is not a count of them',
    );
    expect(noiseProblems([{ corpus: 'x', arm: 'a', runs: ['1', '2'], cases: 0, flipped: 0, net: 0 }]).join(' ')).toContain(
      'no share can be read from it',
    );
  });

  it('prints the share, the sigma and the two-sigma bound, from the counts alone', () => {
    const [line] = noiseLines(NOISE_FLOORS);
    expect(line).toContain('66 of 1532 questions');
    expect(line).toContain('(4.31%)');
    expect(line).toContain('one sigma 0.53pp');
    expect(line).toContain('a delta below 1.06pp is two draws of one arm');
  });

  it('prints a floor per corpus, so the smaller split does not inherit the larger one\'s ruler', () => {
    const lines = noiseLines(NOISE_FLOORS);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('BIRD Mini-Dev');
    expect(lines[1]).toContain('24 of 496 questions');
    expect(lines[1]).toContain('a delta below 1.98pp is two draws of one arm');
    // The third is the first one that is not Text2SQL, and its share (4.24%) is inside the dev
    // split's 4.31% — so the floor is a property of the model, while the points it costs are a
    // property of the corpus. 1.33pp here against 1.06pp there, same model.
    expect(lines[2]).toContain('Spider4SPARQL dev');
    expect(lines[2]).toContain('41 of 966 questions');
    expect(lines[2]).toContain('a delta below 1.33pp is two draws of one arm');
  });
});

/**
 * A row's other columns, each resolved from the file rather than written into a sentence.
 *
 * The failure this replaces is in this repository's history: `EX/PSJS = 68.06` named two measurements
 * and showed one number. Declaring the second metric as `awaiting` fixed the immediate lie; the pool
 * having a number again means the row has to print it, and printing it from the ledger is what keeps
 * the table and the artifact from drifting.
 */
describe('a row with more than one measured column', () => {
  /**
   * One tree holding both the files and the row, so a column cannot be read from somewhere the row
   * does not cite — the drift this table exists to catch, and the bug this fixture had on its first
   * draft: the row came from a tree with no `also` and the reader from one that had it, so the test
   * passed a line that printed nothing and failed against the code that printed it correctly.
   */
  function fixture(patch: Partial<Benchmark> = {}): { row: Benchmark; read: Reader } {
    return {
      row: {
        id: 'multi',
        domain: 'text2sql',
        name: 'Multi',
        source: 's',
        corpus: 'c',
        metrics: ['EX'],
        status: 'measured',
        reading: { file: 'readings.json', path: ['main'], kind: 'run', note: 'n' },
        gap: 'g',
        ...patch,
      },
      read: reader({ 'readings.json': { main: 67.5, second: 0.81 } }),
    };
  }

  const column = (metric: string, path: string): { metric: string; reading: Reading } => ({
    metric,
    reading: { file: 'readings.json', path: [path], kind: 'run', note: 'n' },
  });

  it('prints every column, with its own value', () => {
    // `describeCoverage` rather than `main`: the subject here is the line, and the rules a row has to
    // keep (a rival, a denominator, a gap) are tested beside it rather than rehearsed in this fixture.
    const { row, read } = fixture({ also: [column('PSJS', 'second')] });
    expect(describeCoverage([row], read)).toEqual(['COVERAGE text2sql multi: measured, EX = 67.5, PSJS = 0.81']);
  });

  it('prints an em dash for a column whose number is not there, rather than dropping the column', () => {
    // A printed column with a missing value still says the column exists; dropping it would make the
    // table look like a two-column row while the row claims three. The dash is the honest shape, and
    // `checkCoverage` is what refuses it.
    const { row, read } = fixture({ also: [column('PSJS', 'absent')] });
    expect(describeCoverage([row], read)).toEqual(['COVERAGE text2sql multi: measured, EX = 67.5, PSJS = —']);
    expect(checkCoverage([row], read)).toContain('multi: PSJS reads no number at readings.json absent');
  });

  it('prints the columns a row has not measured yet, so a reader can tell them from the ones it has', () => {
    const { row, read } = fixture({ awaiting: ['PSJS'] });
    expect(describeCoverage([row], read)).toEqual(['COVERAGE text2sql multi: measured, EX = 67.5 (PSJS instrumented, no number yet)']);
  });

  it('refuses a column that has a status as well as a value', () => {
    // Both sides of the same rule: a column that repeats the headline metric, and one that is also
    // declared unmeasured. Either way the table says two things about one cell.
    const headline = fixture({ also: [column('EX', 'second')] });
    expect(checkCoverage([headline.row], headline.read)).toContain('multi: EX has a value and a status at once');
    const awaited = fixture({ also: [column('PSJS', 'second')], awaiting: ['PSJS'] });
    expect(checkCoverage([awaited.row], awaited.read)).toContain('multi: PSJS has a value and a status at once');
  });
});
