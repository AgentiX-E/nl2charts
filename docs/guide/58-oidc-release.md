# Guide 58 — How the ten packages are published (OIDC, no stored token)

## The packages

The root workspace is private. Ten packages are published under the `@agentix-e` scope, all at
the same version (`1.0.0`) with `publishConfig.access: public`:

| package | npm name |
|---|---|
| `ai` | `@agentix-e/nl2charts-ai` |
| `chart` | `@agentix-e/nl2charts-chart` |
| `cli` | `@agentix-e/nl2charts-cli` |
| `core` | `@agentix-e/nl2charts-core` |
| `devkit` | `@agentix-e/nl2charts-devkit` |
| `mcp` | `@agentix-e/nl2charts-mcp` |
| `node` | `@agentix-e/nl2charts-node` |
| `openui` | `@agentix-e/nl2charts-openui` |
| `spec` | `@agentix-e/nl2charts-spec` |
| `studio` | `@agentix-e/nl2charts-studio` |

## No token lives in this repository

Publishing uses npm's **OIDC trusted publishing**. The release job requests a short-lived identity
 (`permissions: id-token: write`) that npm verifies against the configured trusted publisher. There
 is no `NPM_TOKEN` in the code, in a GitHub secret, or in an `.npmrc` — a credential in any of those
 places would be a leak the secrets gate is designed to catch.

## One-time setup on npmjs.com

For each of the ten packages, configure a trusted publisher with:

- repository: `AgentiX-E/nl2charts`
- workflow file: `.github/workflows/release.yml`
- environment: leave empty (the job defines none)

A placeholder package must exist before its trusted-publisher settings can be configured. Create it
with `npx setup-npm-trusted-publish @agentix-e/nl2charts-<name>` (this publishes a minimal `0.0.0`
placeholder — a different version from the release `1.0.0`, so it never shadows a real release).

## Triggering a release

Two ways, both running `.github/workflows/release.yml`:

1. **Tag**: push a `v*` tag. The `quality` job runs the full `pnpm gate:all` (the same gate as CI,
   including databases and the Python programs the tests spawn); on success the `publish-npm` job
   publishes any of the ten packages whose version is not already on npm.
2. **Manual dry run**: dispatch the workflow with `dry_run: true`. Quality gates still run, and a
   `verify-tarballs` job packs every package and confirms each tarball carries `README.md` and
   `LICENSE`, with no publish. Use this to validate the release path before tagging.

Publishing is idempotent: a version already present on npm is skipped, so re-running a tag cannot
fail on a duplicate version.

## Why Node 24 in the publish job

npm 11.x (bundled with Node 24) supports OIDC provenance signing natively. npm 10.x on Node 22
falls back to an `.npmrc` authToken and returns E404 after a successful signature. The quality job
stays on Node 22 to match CI; only the publish job uses Node 24.
