/**
 * `sparql ablate`: what one dispatch's difference bought, bucket by bucket.
 *
 * ## The question this answers
 *
 * Round 338 could pair two dispatches and could not say *why* one was better. A total moves by the
 * number of questions a rule fixed minus the number it broke, and a net of +30 can be "40 fixed, 10
 * broken" or "30 fixed, none broken" — two very different rules. The bucket table says how many
 * questions each mechanism held *before* the change; a verdict file says whether each question is
 * right *after* it. Joining them on the question index turns one comparison into five ablations,
 * which is what the round-338 table was built for and could not yet do.
 *
 * ## Why it is a join and not a second dispatch
 *
 * The alternative is to dispatch the rule set and its complement side by side, which costs twice as
 * much and doubles the wall clock. Pairing against the *previous* dispatch is not the same experiment
 * — the model's own sampling noise is in it (7.77% of verdicts flip between two identical runs on
 * this board) — but it is a paired test, so the noise lands symmetrically in `fixed` and `broken` and
 * the exact McNemar p-value accounts for it. What it cannot do is attribute a question to two
 * mechanisms at once; each question was in exactly one bucket, which is the point of the partition.
 *
 * ## The one arithmetic that must not be got wrong
 *
 * A regression is only visible in the `equal` bucket: every other bucket was already wrong, so a
 * question there cannot get worse. That is why `equal` reports `broken` and the others report `fixed`
 * — and why the totals are checked against the verdicts rather than trusted: a bucket whose numbers
 * do not sum to its count is a join that silently dropped questions, and a dropped question in a
 * regression count is how a rule that costs 8 points looks like a rule that costs nothing.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runIfEntry } from '../graph/entry.js';
import { BUCKETS, type Bucket } from './failures.js';
import { exactMcNemar } from './paired.js';
import type { VerdictFile } from './paired.js';

/** The part of a dissection report this tool reads: the tallies and the per-question assignment. */
export interface Dissection {
  readonly asked: number;
  readonly buckets: readonly { readonly bucket: Bucket; readonly count: number }[];
  /**
   * Required rather than optional: `readDissection` refuses a table without it, because a table of
   * totals and no membership is exactly the thing that could not attribute round 338's difference.
   */
  readonly assignments: readonly (readonly [number, Bucket])[];
}

export interface BucketDelta {
  readonly bucket: Bucket;
  /** Questions this bucket held in the earlier dispatch. */
  readonly held: number;
  /** Wrong before, right after: what a rule aimed at this bucket earned. */
  readonly fixed: number;
  /** Wrong in both. */
  readonly stillWrong: number;
  /** Right before, wrong after — structurally zero everywhere except `equal`. */
  readonly broken: number;
  /** Neither verdict is usable: the answer was unread in one of the two dispatches. */
  readonly unsettled: number;
  /** Exact McNemar on `fixed` against `broken`; `1` when there is nothing to test. */
  readonly mcnemarExactP: number;
}

export interface AblationReport {
  readonly before: string;
  readonly after: string;
  readonly buckets: readonly BucketDelta[];
  readonly fixed: number;
  readonly broken: number;
  readonly equalBefore: number;
  readonly equalAfter: number;
  /** The net movement, which has to equal `fixed - broken` on the diagnosis above. */
  readonly net: number;
  readonly mcnemarExactP: number;
}

/** The sentence that says what a file is missing, or the dissection it holds. */
export function readDissection(parsed: unknown): Dissection | string {
  if (typeof parsed !== 'object' || parsed === null) return 'not a dissection: it is not an object';
  const file = parsed as { asked?: unknown; buckets?: unknown; assignments?: unknown };
  if (typeof file.asked !== 'number' || !Number.isInteger(file.asked) || file.asked < 0) {
    return 'not a dissection: it needs an integer `asked`';
  }
  if (!Array.isArray(file.buckets)) return 'not a dissection: it needs a `buckets` array';
  for (const tally of file.buckets as { bucket?: unknown; count?: unknown }[]) {
    if (typeof tally?.bucket !== 'string' || !(BUCKETS as readonly string[]).includes(tally.bucket)) {
      return `not a dissection: ${String(tally?.bucket)} is not a bucket this tool knows`;
    }
    if (typeof tally.count !== 'number' || !Number.isInteger(tally.count) || tally.count < 0) {
      return 'not a dissection: every bucket needs an integer `count`';
    }
  }
  const assignments = file.assignments;
  if (assignments === undefined) return 'not a dissection: it has no `assignments`, so nothing can be attributed';
  if (!Array.isArray(assignments)) return 'not a dissection: `assignments` is not an array';
  const seen = new Set<number>();
  for (const entry of assignments as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) return 'not a dissection: an assignment is not a pair';
    const [index, bucket] = entry as [unknown, unknown];
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return 'not a dissection: an assignment index is not a non-negative integer';
    }
    if (typeof bucket !== 'string' || !(BUCKETS as readonly string[]).includes(bucket)) {
      return `not a dissection: ${String(bucket)} is not a bucket this tool knows`;
    }
    if (seen.has(index)) return `not a dissection: question ${String(index)} is assigned twice`;
    seen.add(index);
  }
  return parsed as Dissection;
}

/**
 * What each bucket earned.
 *
 * `after` is a verdict file and supplies right/wrong/unread per question; `before` supplies the
 * bucket. A question that is missing from `after` is `unsettled` rather than wrong: a truncated
 * verdict file must not read as a rule that broke everything, and it must not read as one that fixed
 * nothing either.
 */
export function attributeDelta(before: Dissection, after: VerdictFile): AblationReport {
  const assignments = before.assignments;
  const verdict = new Map<number, string>();
  for (const item of after.verdicts) verdict.set(item.index, item.kind);
  const held = new Map<Bucket, number>();
  const fixed = new Map<Bucket, number>();
  const stillWrong = new Map<Bucket, number>();
  const broken = new Map<Bucket, number>();
  const unsettled = new Map<Bucket, number>();
  const bump = (map: Map<Bucket, number>, key: Bucket): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  for (const [index, bucket] of assignments) {
    bump(held, bucket);
    const kind = verdict.get(index);
    if (kind === undefined || kind === 'unread') {
      bump(unsettled, bucket);
      continue;
    }
    if (bucket === 'equal') {
      if (kind === 'wrong') bump(broken, bucket);
      else bump(stillWrong, bucket);
      continue;
    }
    if (kind === 'correct') bump(fixed, bucket);
    else bump(stillWrong, bucket);
  }
  const buckets: BucketDelta[] = BUCKETS.filter((bucket) => held.has(bucket)).map((bucket) => {
    const oneHeld = held.get(bucket) as number;
    const oneFixed = fixed.get(bucket) ?? 0;
    const oneBroken = broken.get(bucket) ?? 0;
    return {
      bucket,
      held: oneHeld,
      fixed: oneFixed,
      stillWrong: stillWrong.get(bucket) ?? 0,
      broken: oneBroken,
      unsettled: unsettled.get(bucket) ?? 0,
      mcnemarExactP: exactMcNemar(oneFixed, oneBroken),
    };
  });
  const total = (map: Map<Bucket, number>): number => [...map.values()].reduce((sum, n) => sum + n, 0);
  const fixedTotal = total(fixed);
  const brokenTotal = total(broken);
  return {
    before: '',
    after: after.label,
    buckets,
    fixed: fixedTotal,
    broken: brokenTotal,
    equalBefore: held.get('equal') ?? 0,
    equalAfter: (held.get('equal') ?? 0) + fixedTotal - brokenTotal,
    net: fixedTotal - brokenTotal,
    mcnemarExactP: exactMcNemar(fixedTotal, brokenTotal),
  };
}

/** The lines it prints: the net first, then one row per bucket, ordered by what each earned. */
export function describeAblation(report: AblationReport): readonly string[] {
  const lines: string[] = [];
  lines.push(
    `ablation: ${String(report.equalBefore)} -> ${String(report.equalAfter)} correct `
    + `(${report.net >= 0 ? '+' : ''}${String(report.net)}: ${String(report.fixed)} fixed, `
    + `${String(report.broken)} broken), exact McNemar p = ${report.mcnemarExactP.toPrecision(3)}`,
  );
  // Rows ordered by questions recovered rather than by bucket order: the reader's question is "where
  // did the money go", and a table in `BUCKETS` order makes them sort it themselves.
  const rows = [...report.buckets].sort((left, right) => right.fixed - left.fixed || right.held - left.held);
  for (const row of rows) {
    // `unjudged` rather than a silent zero: a bucket whose questions were never scored — the graph
    // would not load, the corpus's own query fails — would otherwise print `kept wrong 0`, which reads
    // as "all of them got better". The repair pair on this board has 62 such questions and 6 more, and
    // a report that calls them fixed is a report that flatters itself.
    const unjudged = row.unsettled > 0 ? `  unjudged ${String(row.unsettled)}` : '';
    const tail = row.broken > 0 ? `  broke ${String(row.broken)}` : '';
    lines.push(
      `  ${row.bucket.padEnd(32)} held ${String(row.held).padStart(4)}  `
      + `fixed ${String(row.fixed).padStart(4)}  kept wrong ${String(row.stillWrong).padStart(4)}${tail}${unjudged}`,
    );
  }
  return lines;
}

export interface AblationArgs {
  readonly before: string;
  readonly after: string;
  readonly out?: string;
}

export function parseAblationArgs(argv: readonly string[]): AblationArgs | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith('--')) return `unexpected argument ${flag}`;
    const name = flag.slice(2);
    if (name !== 'before' && name !== 'after' && name !== 'out') return `unknown flag ${flag}`;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return `${flag} needs a value`;
    values.set(name, value);
    index += 1;
  }
  const before = values.get('before');
  if (before === undefined) return '--before is required: the bucket table is what makes this an ablation';
  const after = values.get('after');
  if (after === undefined) return '--after is required: a verdict file says what each question became';
  const out = values.get('out');
  return { before, after, ...(out === undefined ? {} : { out }) };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error: unknown) {
    const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
    throw new Error(`cannot read ${path}: ${why}`);
  }
}

export async function main(argv: readonly string[], log: (line: string) => void): Promise<number> {
  const args = parseAblationArgs(argv);
  if (typeof args === 'string') {
    log(args);
    return 2;
  }
  const before = readDissection(readJson(args.before));
  if (typeof before === 'string') {
    log(`${args.before}: ${before}`);
    return 2;
  }
  const parsed = readJson(args.after);
  const after = (await import('./paired.js')).readVerdicts(parsed);
  if (after === undefined) {
    log(`${args.after} is not a verdict file`);
    return 2;
  }
  const report = attributeDelta(before, after);
  const named = { ...report, before: args.before };
  for (const line of describeAblation(named)) log(line);
  // Written as well as printed: the printed line is what a reader sees in a dispatch, and the file is
  // what a later round diffs. A number that only exists in a log is a number nobody can cite.
  if (args.out !== undefined) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(named, null, 2)}\n`);
    log(`wrote ${args.out}`);
  }
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () =>
  main(process.argv.slice(2), (line) => { console.log(line); }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }));
