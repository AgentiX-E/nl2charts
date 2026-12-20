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

describe('the release workflow is ready for OIDC publishing', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  // Comments explain the workflow; a claim about `id-token` in prose is not a permission grant.
  const live = WORKFLOW.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  const jobs = live.split('\njobs:\n')[1] ?? '';

  it('links the same pinned pre-release microglia package as CI before running the full gate', () => {
    const ciLink = ci.split('\n').map((line) => line.trim()).find((line) => line.startsWith('run: git clone') && line.includes('microglia.git'));
    expect(ciLink).toBeDefined();
    expect(ciLink).toContain('a5c3e2b63922e3fb14febecfa285829c3b11661d');
    expect(live).toContain(ciLink!);
    const quality = jobs.slice(0, jobs.indexOf('  publish-npm:'));
    expect(quality).toContain('run: pnpm gate:all');
    // gate:all runs eval/nvbench2/metadata.py --self-test, which imports pandas.
    expect(quality).toContain("'pandas==2.2.3'");
  });

  it('grants id-token: write only to the publish job', () => {
    expect(live.split('\njobs:\n')[0]).not.toContain('id-token');
    const publish = jobs.slice(jobs.indexOf('  publish-npm:'), jobs.indexOf('  verify-tarballs:'));
    expect(publish).toContain('id-token: write');
    expect(jobs.slice(jobs.indexOf('  verify-tarballs:'))).not.toContain('id-token');
  });

  it('derives the publish summary and post-publish verification from packages/*', () => {
    expect(live).not.toContain('for pkg in ai chart core devkit mcp node openui spec studio');
    const publish = jobs.slice(jobs.indexOf('  publish-npm:'), jobs.indexOf('  verify-tarballs:'));
    const summary = publish.slice(publish.indexOf('Publish summary'));
    expect(summary).toContain('for dir in packages/*; do');
    expect(summary).toContain('GITHUB_STEP_SUMMARY');
    expect(publish).toContain('Verify every package is published and resolvable');
    expect(publish).toContain('npm view "${PKG_NAME}@${VERSION}" version');
    expect(publish).toContain('Tag matches the shared package version');
  });

  it('the dry run rejects an incomplete or unpublishable tarball', () => {
    const verify = jobs.slice(jobs.indexOf('  verify-tarballs:'));
    for (const token of [
      'package/README.md',
      'package/LICENSE',
      'package/package.json',
      'manifest.version',
      "JSON.stringify(manifest).includes('workspace:')",
      'manifest.repository?.url',
      'expected ${EXPECTED} tarballs',
      'pnpm -r --filter "./packages/*" pack --pack-destination /tmp/nl2charts-packs',
    ]) {
      expect(verify).toContain(token);
    }
  });
});

describe('the real tree', () => {
  it('passes every publication rule', () => {
    expect(check(ROOT, (p: string) => existsSync(p))).toEqual([]);
  });
});
