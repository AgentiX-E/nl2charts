# Guide 58 — How the eleven packages are published (OIDC, no stored token)

## The packages

Eleven packages share the `@agentix-e` scope at the same version (`1.1.1`) with
`publishConfig.access: public`. The first release was tagged `v1.0.0` on 20 December 2026 and
published the then-current ten-package set through this workflow with OIDC provenance; the `1.1.0`
release on 31 December 2026 published all eleven packages — including the new
`@agentix-e/nl2charts-otel` — at the shared version `1.1.0`; the `1.1.1` patch release on
31 December 2026 shipped the 1.1.0 install-sweep fixes at the same eleven-package inventory.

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
| `otel` | `@agentix-e/nl2charts-otel` |
| `spec` | `@agentix-e/nl2charts-spec` |
| `studio` | `@agentix-e/nl2charts-studio` |

## No token lives in this repository

Publishing uses npm's **OIDC trusted publishing**. The release job requests a short-lived identity
 (`permissions: id-token: write`) that npm verifies against the configured trusted publisher. There
 is no `NPM_TOKEN` in the code, in a GitHub secret, or in an `.npmrc` — a credential in any of those
 places would be a leak the secrets gate is designed to catch.

## One-time setup on npmjs.com

A placeholder package must exist before its trusted-publisher settings can be configured. The
initial placeholders were created on 20 December 2026 with `npx setup-npm-trusted-publish
@agentix-e/nl2charts-<name>`: each package is on npm at `0.0.0` (npm keeps its automatic
`0.0.0-stage` first-publish placeholder as a second version; `latest` pointed at `0.0.0` until
the `1.0.0` release). The release versions `1.0.0`, `1.1.0` and `1.1.1` never collided with the placeholder.
For a future package — `@agentix-e/nl2charts-otel`'s placeholder was created on 31 December 2026
before the `1.1.0` release — the same command creates its placeholder with a token that has publish
rights; the token is used only for that one publish and is never stored in this repository.

For each of the eleven packages, open `https://www.npmjs.com/package/@agentix-e/nl2charts-<name>/access`
and configure a **GitHub Actions trusted publisher** with:

| field | value |
|---|---|
| Organization or user | `AgentiX-E` |
| Repository | `nl2charts` |
| Workflow filename | `release.yml` (filename only, no `.github/workflows/` prefix; case-sensitive) |
| Environment name | leave empty — the workflow declares no `environment:` |
| Allowed actions | **enable `npm publish`** |

Two details decide whether the first tagged release succeeds:

- **Allowed actions:** since 3 September 2026 a new trusted-publisher configuration allows only
  `npm stage publish` by default. This workflow runs `npm publish`, so the `npm publish` action must
  be enabled for every package; with only staged publishing allowed the publish job is rejected.
- **Two-day validation window:** a newly created configuration must complete its first successful
  publish within two days or it expires and cannot be edited — it has to be deleted and recreated.
  Configure the eleven packages immediately before triggering the release.

`npm publish` also checks that `repository.url` in each manifest matches the GitHub repository
exactly (`git+https://github.com/AgentiX-E/nl2charts.git`); `pnpm gate:npm-publish` enforces this as
PUB11. No token, `NPM_TOKEN` secret or `.npmrc` credential is involved: the workflow's
`publish-npm` job holds `id-token: write` and npm exchanges that OIDC identity for a short-lived
publish credential. Provenance is generated automatically for a public package published through a
trusted publisher from a public repository; `--provenance` is passed explicitly as well.

## Triggering a release

Two ways, both running `.github/workflows/release.yml`:

1. **Tag**: push a `v*` tag (for example `v1.1.1`). The `quality` job runs the full `pnpm gate:all`
   with the same database services, Python packages and pinned pre-release microglia sibling clone
   as `ci.yml` — the microglia connector tests load the real package from `../microglia`, so the
   release job must link it exactly as CI does or every tag run would fail on a fresh runner. On
   success the `publish-npm` job publishes each of the eleven packages whose version is not already on
   npm, waits for the registry to resolve every package at that version (up to six minutes of
   propagation), and then writes a summary table derived from `packages/*`.
2. **Manual dry run**: dispatch the workflow with `dry_run: true`. Quality gates still run, and a
   `verify-tarballs` job packs every package and checks each tarball for `README.md`, `LICENSE` and
   `package.json`, the shared version, the repository URL and the absence of any leftover
   `workspace:` range — with no publish. Use this to validate the release path before tagging.

Publishing is idempotent: a version already present on npm is skipped, so re-running a tag cannot
fail on a duplicate version.

## Why Node 24 in the publish job

npm 11.x (bundled with Node 24) supports OIDC provenance signing natively. npm 10.x on Node 22
falls back to an `.npmrc` authToken and returns E404 after a successful signature. The quality job
stays on Node 22 to match CI; only the publish job uses Node 24.
