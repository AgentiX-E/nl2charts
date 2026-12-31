# Guide 54 — What has to be true before these packages can be published

> **Published.** These checks are now a gate: the `1.0.0` release on 20 December 2026 published
> the then-current ten-package set, and the `1.1.0` release on 31 December 2026 published all
> eleven packages — adding `@agentix-e/nl2charts-otel` — through `.github/workflows/release.yml`
> with OIDC provenance; the `1.1.1` patch release on 31 December 2026 shipped the three
> install-level fixes found in the 1.1.0 install sweep. The guide stays as the record of what every
> release must satisfy.

## The gap this guide closes

The eleven packages share one version and pass every build, test and quality gate. That is not the
same as being publishable. A workspace can be fully green and still fail at `npm publish`, or
publish a package a user cannot evaluate:

- `workspace:*` is a workspace protocol, not a version the npm registry understands — it must be
  rewritten to a concrete version at pack time;
- a scoped package (`@agentix-e/...`) defaults to restricted access, so an explicit
  `publishConfig.access: public` is required or the publish fails;
- npm includes a README and LICENSE in a tarball **only if those files exist** in the package
  directory — the `files: ["dist"]` field does not generate them.

A `pnpm -r pack` into a temporary directory confirmed the gap: every tarball carried only `dist/`
and `package.json`. No README, no license text.

## What was prepared

- A root `LICENSE` — the canonical Apache-2.0 text, matching the `license` field every package
  already declared.
- A focused `README.md` in each package: what it does, an install line, its real subpath exports
  and its dependency notes. Every documented subpath (`core/guard`, `ai/llm`, `node/duckdb`, …)
  and every guide link was checked against the tree, so a README cannot promise an import that
  does not exist.
- `publishConfig.access: public` in all eleven scoped packages (three lines each, no format drift).

## The check — PUB1–PUB11

`tools/check-npm-publish.mjs` turns those conditions into a gate. It runs without contacting the
registry and needs no token:

| Rule | Invariant |
|---|---|
| PUB1 | all publishable packages share one version |
| PUB2 | every package has a README.md |
| PUB3 | the repository has a LICENSE file |
| PUB4 | every package declares a license field |
| PUB5 | every scoped package sets `publishConfig.access: public` |
| PUB6 | every `main`/`module`/`types`/`exports` target exists after build |
| PUB7 | internal `workspace:*` ranges resolve to the shared version |
| PUB8 | no credential-shaped value in any `package.json` |
| PUB9 | the Release workflow covers every publishable package |
| PUB10 | the Release workflow packs tarballs before publishing (npm keeps `workspace:*` literal) |
| PUB11 | every package declares a `repository` pointing at this project and its own directory |

`--self-test` drives all eleven rules through both branches with synthetic package sets. Each case
introduces exactly one defect and asserts only that rule fires, so a predicate that over-reports
in the real tree cannot hide behind an all-red self-test.

The check is wired into `gate:all` and the CI quality job as `pnpm gate:npm-publish`; the gate-parity
guard checks that every CI step is reachable from `gate:all`, so a CI check that `gate:all`
does not run still fails the build.

## Verifying the tarballs

Publication of the new package is **not** performed here — it stays the last step. The preparation
is verified by packing the current eleven-package tree plus the private root (`private: true`,
so it cannot be published by accident) into a temporary directory:

```bash
pnpm -r pack --pack-destination /tmp/nl2charts-pack-check
```

Every workspace tarball carries `README.md`, `LICENSE` and `package.json`, and
every `@agentix-e/*` dependency that was `workspace:*` in the source is `1.1.1` in the tarball —
zero leftover protocol ranges. No registry was contacted and no credential was read.

```bash
pnpm gate:npm-publish                          # the eleven rules, against the real tree
node tools/check-npm-publish.mjs --self-test   # both branches of every rule
```

The 8.10 / 7.37 readings, the committed artifact, all nine leaderboards and the cost ledger are
byte-for-byte unchanged. This is preparation of the packaging surface, not a change to any measured
result and not a release.
