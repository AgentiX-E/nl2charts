/**
 * The publish path, not just the package manifest.
 *
 * Round 421 packed every package and found that the Release workflow could not ship what the
 * gates described: its loop published 9 of 10 packages (cli was absent, so `npx
 * @agentix-e/nl2charts-cli` would 404), it ran `npm publish ./packages/<dir>` which keeps
 * `workspace:*` literal in the published manifest (verified with `npm pack`), and no package
 * declared `repository`, which `--provenance` requires. These tests pin the three fixes: every
 * package carries a repository pointing at its own directory, the workflow covers every package
 * directory and packs with pnpm before publishing, and the static PUB1-PUB11 gate passes the real
 * tree and rejects each of those defects in a synthetic workflow.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { check, checkRelease, loadPackages } from '../tools/check-npm-publish.mjs';

const ROOT = process.cwd();
const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

describe('the released packages name their source', () => {
  it('declares a repository pointing at this project and this directory', () => {
    for (const pkg of loadPackages(ROOT)) {
      expect(pkg.json.repository?.url, pkg.dir).toBe('git+https://github.com/AgentiX-E/nl2charts.git');
      expect(pkg.json.repository?.directory, pkg.dir).toBe(`packages/${pkg.dir}`);
    }
  });

  it('rejects a package with no repository or the wrong directory', () => {
    const base = { dir: 'spec', path: 'x', json: { name: '@s/spec', version: '1.0.0', license: 'Apache-2.0', publishConfig: { access: 'public' }, repository: { type: 'git', url: 'git+https://github.com/AgentiX-E/nl2charts.git', directory: 'packages/spec' } } };
    const exists = (p: string) => p.endsWith('.d.ts') || p.endsWith('.js') || p.endsWith('.cjs') || p.endsWith('README.md') || p.endsWith('LICENSE') || p.endsWith('package.json');
    const missing = check('/r', exists, [{ ...base, json: { ...base.json, repository: undefined } }]);
    expect(missing.some((issue: string) => issue.startsWith('PUB11'))).toBe(true);
    const wrongDir = check('/r', exists, [{ ...base, json: { ...base.json, repository: { ...base.json.repository, directory: 'packages/other' } } }]);
    expect(wrongDir.some((issue: string) => issue.startsWith('PUB11'))).toBe(true);
  });
});

describe('the release workflow can ship every package', () => {
  it('covers all publishable packages and packs with pnpm', () => {
    expect(checkRelease(WORKFLOW, loadPackages(ROOT))).toEqual([]);
  });

  it('reports a package the loop omits', () => {
    const workflow = WORKFLOW.replace('for dir in packages/*; do', 'for dir in packages/ai packages/core; do');
    const issues = checkRelease(workflow, loadPackages(ROOT));
    expect(issues.some((issue: string) => issue.startsWith('PUB9'))).toBe(true);
  });

  it('rejects publishing a package directory without packing', () => {
    const workflow = WORKFLOW.replace(/pnpm --dir[^\n]*pack[^\n]*/g, '').replace('npm publish "${TGZ}"', 'npm publish "./packages/${pkg}"');
    const issues = checkRelease(workflow, loadPackages(ROOT));
    expect(issues.some((issue: string) => issue.startsWith('PUB10'))).toBe(true);
  });
});

describe('the real tree', () => {
  it('passes every publication rule', () => {
    expect(check(ROOT, (p: string) => existsSync(p))).toEqual([]);
  });
});
