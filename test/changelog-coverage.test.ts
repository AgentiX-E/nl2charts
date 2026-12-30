/**
 * The changelog's coverage of the round record.
 *
 * `## Unreleased` stopped at round 357 while ninety-five more rounds were written into
 * `docs/benchmarks.md` and the design documents; nothing compared the two, so the release note
 * read as the whole history and was not. These tests pin the comparison on synthetic fixtures
 * and on the live tree.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { audit, main, parseEntries, recordedRounds } from '../tools/check-changelog.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const roots: string[] = [];

function tempRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'changelog-coverage-test-'));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

const HEAD = '# Changelog\n\n## Unreleased\n\n';

function entry(round: number, body = 'Something measured.'): string {
  return `### Added (round ${round}) - a phrase\n\n${body}\n\n`;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('parsing the unreleased section', () => {
  it('reads round entries, ignores sub-headers, and stops at the next section', () => {
    const markdown = `${HEAD}### Added (round 247) - a\n\nBody.\n\n### Changed - a sub-heading\n\nMore.\n\n${entry(246)}## 1.0.0\n\n${entry(245)}`;
    const entries = parseEntries(markdown);
    expect(entries.map((item) => item.from)).toEqual([247, 246]);
    expect(entries.every((item) => item.hasBody)).toBe(true);
    expect(entries[0]?.line).toBe(5);
  });

  it('expands a range header into its two rounds and refuses a reversed range', () => {
    const entries = parseEntries(`${HEAD}### Measured (rounds 247-248) - a pair\n\nCovered.\n\n## 1.0.0\n`);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.from).toBe(247);
    expect(entries[0]?.to).toBe(248);
    expect(() => parseEntries(`${HEAD}### Measured (rounds 248-247) - backwards\n\nx\n\n## 1.0.0\n`)).toThrow(
      /reversed round range/,
    );
  });

  it('reports an entry whose body is empty', () => {
    const entries = parseEntries(`${HEAD}### Added (round 245) - a\n\n### Added (round 244) - b\n\nBody.\n\n## 1.0.0\n`);
    expect(entries[0]?.hasBody).toBe(false);
    expect(entries[1]?.hasBody).toBe(true);
  });

  it('returns nothing when the section is absent', () => {
    expect(parseEntries('# Changelog\n\n## 1.0.0\n\n### Added (round 245)\n')).toEqual([]);
  });
});

describe('the coverage audit', () => {
  it('passes a contiguous section in newest-first order', () => {
    const markdown = `${HEAD}${entry(247)}${entry(246)}${entry(245)}## 1.0.0\n`;
    expect(audit(markdown, 247)).toEqual([]);
  });

  it('names every missing round between the floor and the top', () => {
    const issues = audit(`${HEAD}${entry(248)}${entry(246)}## 1.0.0\n`, 248);
    expect(issues).toEqual(['CHG3: 2 round(s) without a changelog entry: 245, 247']);
  });

  it('refuses an entry that follows a newer one', () => {
    const issues = audit(`${HEAD}${entry(246)}${entry(247)}${entry(245)}## 1.0.0\n`, 247);
    expect(issues.some((line) => line.startsWith('CHG2') && line.includes('line 9'))).toBe(true);
  });

  it('refuses a changelog that stops before the record does', () => {
    const issues = audit(`${HEAD}${entry(245)}## 1.0.0\n`, 246);
    expect(issues).toContain('CHG4: changelog stops at round 245 while the record reaches round 246');
  });

  it('refuses a section with no entries and an entry with no body', () => {
    expect(audit('# Changelog\n\n## Unreleased\n\nNothing yet.\n\n## 1.0.0\n', 245)).toEqual([
      'CHG1: no round-headed entries under ## Unreleased',
    ]);
    const issues = audit(`${HEAD}### Added (round 245) - a\n\n### Added (round 244) - b\n\nBody.\n\n## 1.0.0\n`, 245);
    expect(issues.some((line) => line.startsWith('CHG5') && line.includes('round 245'))).toBe(true);
  });
});

describe('the round record', () => {
  it('reads headings from benchmarks and design documents and ignores prose mentions', () => {
    const root = tempRoot({
      'docs/benchmarks.md': 'Round 12 was discussed.\n\n## Round 10 - a\n\n## Round 12 - b\n',
      'docs/design/semantic.md': '## A heading (round 14)\n\n### Inline (round 13)\n\nMentions round 99 in prose.\n',
      'docs/design/notes.txt': '## Ignored (round 400)\n',
    });
    expect(recordedRounds(root)).toEqual([10, 12, 14, 13]);
  });
});

describe('the command', () => {
  it('passes on the live tree', () => {
    expect(main([], ROOT)).toBe(0);
  });

  it('fails on a tree whose changelog stops at round 245', () => {
    const root = tempRoot({
      'CHANGELOG.md': `${HEAD}${entry(245)}## 1.0.0\n`,
      'docs/benchmarks.md': '## Round 245 - a\n\n## Round 246 - b\n',
    });
    expect(main([], root)).toBe(1);
  });

  it('refuses an unknown argument', () => {
    expect(() => main(['--check'], ROOT)).toThrow(/unrecognized argument --check/);
  });
});
