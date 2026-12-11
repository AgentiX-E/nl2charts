/**
 * `sparql pair`: two readings of one board, compared question by question.
 *
 * The arithmetic is in `paired.ts`; this file is the two lines around it — read two files, print one
 * table — and it exists because a comparison that lives in a probe is a comparison nobody can rerun.
 * The workflow calls it after dispatching two arms, and a reader calls it when a delta looks too good.
 *
 *     node --experimental-strip-types eval/text2sparql/pair.ts --left a.json --right b.json
 *
 * Exit codes: 0 compared, 1 a file could not be read, 2 the arguments were wrong. The distinction
 * matters because a workflow that treated "could not read" as "agreed" would keep a red job green.
 */
import { readFileSync } from 'node:fs';
import { runIfEntry } from '../graph/entry.js';
import { describePaired, pairedOf, readVerdicts } from './paired.js';
import type { VerdictFile } from './paired.js';

export interface PairArgs {
  readonly left: string;
  readonly right: string;
}

/** The arguments, or the sentence that says which one is missing. */
export function parseArgs(argv: readonly string[]): PairArgs | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith('--')) return `unexpected argument ${flag}`;
    const name = flag.slice(2);
    if (name !== 'left' && name !== 'right') return `unknown flag ${flag}`;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return `${flag} needs a value`;
    values.set(name, value);
    index += 1;
  }
  const left = values.get('left');
  if (left === undefined) return '--left is required: a pair needs two verdict files';
  const right = values.get('right');
  if (right === undefined) return '--right is required: a pair needs two verdict files';
  return { left, right };
}

/**
 * Read one verdict file, or the sentence that says what it is instead.
 *
 * A missing path, unparseable JSON and valid JSON of the wrong shape are three different mistakes and
 * are named as three: a reader who is told "cannot read" goes and looks at the path, and one who is
 * told "is not a verdict file" goes and looks at the writer.
 */
function load(path: string): VerdictFile | string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error: unknown) {
    const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
    return `cannot read ${path}: ${why}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `${path} is not JSON`;
  }
  const file = readVerdicts(parsed);
  return file ?? `${path} is not a verdict file (it needs a label, a pair count and verdicts with index, kg and kind)`;
}

export async function main(argv: readonly string[], log: (line: string) => void): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    log(args);
    return 2;
  }
  const left = load(args.left);
  if (typeof left === 'string') {
    log(left);
    return 1;
  }
  const right = load(args.right);
  if (typeof right === 'string') {
    log(right);
    return 1;
  }
  log(`pair: "${left.label}" against "${right.label}"`);
  for (const line of describePaired(pairedOf(left, right), left.label, right.label)) log(line);
  return 0;
}

runIfEntry(process.argv[1], import.meta.url, () => main(process.argv.slice(2), (line) => { console.log(line); }));
