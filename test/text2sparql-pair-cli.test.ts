/**
 * The pairing tool: two readings in, one table out.
 *
 * Round 334 computed 460/18/23/465 with a probe that was deleted after it printed. This file is the
 * probe with a contract: two verdict files, one command, and the four cells plus the p-value on the
 * run's own lines. It is what the workflow calls when it wants to know whether a dispatch moved the
 * board, and what a reader calls when they do not believe a delta.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseArgs } from '../eval/text2sparql/pair.js';

type Kind = 'correct' | 'wrong' | 'unread';

function fixture(left: readonly Kind[], right: readonly Kind[]): { left: string; right: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sparql-pair-'));
  const write = (name: string, label: string, kinds: readonly Kind[]): string => {
    const path = join(dir, name);
    const verdicts = kinds.map((kind, offset) => ({
      index: offset + 1,
      kg: 'singer',
      kind,
      ...(kind === 'correct' ? {} : { why: 'x' }),
    }));
    writeFileSync(path, JSON.stringify({ label, pairs: kinds.length, verdicts }));
    return path;
  };
  return { left: write('left.json', 'run 1', left), right: write('right.json', 'run 2', right) };
}

describe('parseArgs', () => {
  it('needs both files, because a pair is not a reading', () => {
    expect(parseArgs([])).toBe('--left is required: a pair needs two verdict files');
    expect(parseArgs(['--left', 'a.json'])).toBe('--right is required: a pair needs two verdict files');
    expect(parseArgs(['--right', 'b.json'])).toBe('--left is required: a pair needs two verdict files');
  });

  it('names an argument it does not understand, and refuses a flag with no value', () => {
    expect(parseArgs(['--left', 'a', '--right', 'b', 'stray'])).toBe('unexpected argument stray');
    expect(parseArgs(['--left', 'a', '--right', 'b', '--nope', 'c'])).toBe('unknown flag --nope');
    expect(parseArgs(['--left', 'a', '--right'])).toBe('--right needs a value');
  });
});

describe('main', () => {
  it('prints the four cells, the floor and the p-value', async () => {
    const { left, right } = fixture(
      ['correct', 'correct', 'correct', 'wrong', 'wrong'],
      ['correct', 'wrong', 'correct', 'correct', 'wrong'],
    );
    const lines: string[] = [];
    expect(await main(['--left', left, '--right', right], (line) => lines.push(line))).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('pair: "run 1" against "run 2"');
    expect(text).toContain('paired: 5 questions both readings scored');
    expect(text).toContain('paired: 2 both, 1 only run 1, 1 only run 2, 1 neither');
    // Two discordant of five: sqrt(2)/5 = 28.28pp per standard error, so 56.57pp is the floor — which
    // is the tool being honest about a five-question board rather than a tuning knob: at this size it
    // can resolve nothing, and it says so instead of quoting a tight-looking interval.
    expect(text).toContain('discordant 2 of 5 = 40.00%, net +0 for run 2');
    expect(text).toContain('a delta below 56.57pp is two draws of one arm');
    expect(text).toContain('exact McNemar p = 1.000 over 2 discordant pairs');
  });

  it('prints the labels of the files it was given, not the file names', async () => {
    // The label is the reading's own name for itself — the arm and the model that wrote it — and a
    // table that said `left.json` would make a reader go and open the file to learn what was compared.
    const { left, right } = fixture(['correct'], ['wrong']);
    const lines: string[] = [];
    await main(['--left', left, '--right', right], (line) => lines.push(line));
    expect(lines[0]).toBe('pair: "run 1" against "run 2"');
  });

  it('says a file is missing rather than counting it as an empty reading', async () => {
    // Absence is not zero. A missing file paired as an empty set would report zero discordance and
    // p = 1, which reads as "the two arms agree" — the opposite of "nothing was compared".
    const { right } = fixture(['correct'], ['correct']);
    const lines: string[] = [];
    const code = await main(['--left', join(tmpdir(), 'definitely-not-here.json'), '--right', right], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('cannot read');
  });

  it('says which file is not a verdict file, and why it cannot be used', async () => {
    const { left } = fixture(['correct'], ['correct']);
    const dir = mkdtempSync(join(tmpdir(), 'sparql-pair-bad-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ label: 'x', pairs: 1, verdicts: [{ index: 0, kg: 'k', kind: 'right' }] }));
    const lines: string[] = [];
    const code = await main(['--left', left, '--right', bad], (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('is not a verdict file');
  });

  it('says when the JSON will not parse at all', async () => {
    const { left } = fixture(['correct'], ['correct']);
    const dir = mkdtempSync(join(tmpdir(), 'sparql-pair-json-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{ not json');
    const lines: string[] = [];
    expect(await main(['--left', left, '--right', bad], (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('is not JSON');
  });

  it('refuses a usage error with code 2 and the sentence that explains it', async () => {
    const lines: string[] = [];
    expect(await main(['--left', 'a'], (line) => lines.push(line))).toBe(2);
    expect(lines).toEqual(['--right is required: a pair needs two verdict files']);
  });
});
