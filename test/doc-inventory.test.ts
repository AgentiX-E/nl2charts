/**
 * The package inventory every user-facing document promises.
 *
 * Two packages (`cli`, `openui`) were added after the site, `llms.txt` and the release guide were
 * written, so the homepage advertised eight packages, the USAGE package table lacked `cli`, and
 * guide 58 listed eight trusted-publisher entries while the workspace builds ten. The regression
 * is structural, not a typo: a new package only has to be added to `packages/`, and nothing
 * compared the prose to that directory. These tests pin the doc-vs-workspace comparison on real
 * fixtures and on the live tree.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { audit, countIssues, main, packagesOf, pubRules } from '../tools/check-doc-inventory.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const roots: string[] = [];

function fixture(packageNames: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'doc-inventory-test-'));
  roots.push(root);
  for (const name of packageNames) {
    mkdirSync(join(root, 'packages', name), { recursive: true });
    writeFileSync(
      join(root, 'packages', name, 'package.json'),
      JSON.stringify({ name: `@agentix-e/nl2charts-${name}`, version: '1.0.0' }),
    );
  }
  mkdirSync(join(root, 'docs', 'guide'), { recursive: true });
  mkdirSync(join(root, 'docs', 'runbooks'), { recursive: true });
  mkdirSync(join(root, 'packages', 'devkit'), { recursive: true });
  mkdirSync(join(root, 'site'), { recursive: true });
  mkdirSync(join(root, 'tools'), { recursive: true });
  const names = packageNames.map((name) => `@agentix-e/nl2charts-${name}`).join(' ');
  const count =
    ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][packageNames.length] ??
    'many';
  const capitalized = count.charAt(0).toUpperCase() + count.slice(1);
  const other = packageNames.length === 1 ? 'zero other manifests' : 'one other manifests';
  writeFileSync(join(root, 'README.md'), `${names} — ${capitalized} packages.`);
  writeFileSync(join(root, 'docs', 'USAGE.md'), `${names} — ${capitalized} packages.`);
  writeFileSync(join(root, 'docs', 'design-contracts.md'), `${capitalized} packages share one version; ${other}.`);
  writeFileSync(join(root, 'docs', 'guide', '54-npm-publication-readiness.md'), '| PUB1 | rule |');
  writeFileSync(join(root, 'docs', 'guide', '58-oidc-release.md'), names);
  writeFileSync(join(root, 'docs', 'runbooks', '06-version-rollback.md'), `Roll back all ${count} together.`);
  writeFileSync(join(root, 'packages', 'devkit', 'README.md'), `${capitalized} packages.`);
  writeFileSync(join(root, 'site', 'index.html'), `${names} — ${capitalized} packages.`);
  writeFileSync(join(root, 'site', 'llms.txt'), `${names} — ${capitalized} packages.`);
  writeFileSync(join(root, 'tools', 'check-npm-publish.mjs'), '// PUB1\n');
  return root;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('package count phrases', () => {
  it('accepts the count matching the workspace, including "other" one fewer', () => {
    expect(countIssues('A.md', 'Ten packages share one version; nine other manifests.', 10)).toEqual([]);
  });

  it('rejects stale counts and names the phrase', () => {
    expect(countIssues('A.md', 'Eight packages, use only what you need.', 10)).toEqual([
      'A.md: "Eight packages" does not match the 10-package inventory',
    ]);
    expect(countIssues('A.md', 'all nine scoped packages', 10)).toEqual([
      'A.md: "nine scoped packages" does not match the 10-package inventory',
    ]);
    expect(countIssues('A.md', 'Roll back all eight together.', 10)).toEqual([
      'A.md: "all eight together" does not match the 10-package inventory',
    ]);
    expect(countIssues('A.md', 'any of the eight other manifests', 10)).toEqual([
      'A.md: "eight other manifests" does not match the 10-package inventory',
    ]);
  });
});

describe('the inventory audit', () => {
  it('passes a complete synthetic tree and detects each defect', () => {
    const root = fixture(['a', 'b']);
    expect(packagesOf(root)).toEqual(['@agentix-e/nl2charts-a', '@agentix-e/nl2charts-b']);
    expect(audit(root).issues).toEqual([]);

    writeFileSync(join(root, 'README.md'), '@agentix-e/nl2charts-a @agentix-e/nl2charts-b — Eight packages.');
    expect(audit(root).issues).toEqual(['README.md: "Eight packages" does not match the 2-package inventory']);
    writeFileSync(join(root, 'README.md'), '@agentix-e/nl2charts-a @agentix-e/nl2charts-b — Two packages.');

    writeFileSync(join(root, 'site', 'llms.txt'), '@agentix-e/nl2charts-a — Two packages.');
    expect(audit(root).issues).toEqual(['site/llms.txt: does not list @agentix-e/nl2charts-b']);
    writeFileSync(join(root, 'site', 'llms.txt'), '@agentix-e/nl2charts-a @agentix-e/nl2charts-b — Two packages.');

    writeFileSync(join(root, 'docs', 'guide', '54-npm-publication-readiness.md'), 'no table');
    expect(audit(root).issues).toEqual(['docs/guide/54-npm-publication-readiness.md: rule table does not document PUB1']);
  });

  it('finds the PUB rule codes the publication gate actually implements', () => {
    expect(pubRules(ROOT)).toContain('PUB11');
    expect(pubRules(ROOT).length).toBeGreaterThan(8);
  });

  it('the live tree keeps every package and count in sync', () => {
    const result = audit(ROOT);
    expect(result.packages.length).toBeGreaterThanOrEqual(10);
    expect(result.issues).toEqual([]);
  });
});

describe('the command', () => {
  it('self-test passes and exit codes follow the audit', () => {
    expect(main(['--self-test'])).toBe(0);
    const clean = fixture(['a', 'b']);
    expect(main([], clean)).toBe(0);
    writeFileSync(join(clean, 'docs', 'guide', '58-oidc-release.md'), 'missing inventory');
    expect(main([], clean)).toBe(1);
  });
});
