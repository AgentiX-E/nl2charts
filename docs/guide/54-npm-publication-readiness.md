# Guide 54 — What has to be true before these packages can be published

## The gap this guide closes

The eight packages share one version and pass every build, test and quality gate. That is not the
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
- `publishConfig.access: public` in all eight scoped packages (three lines each, no format drift).

## The check — PUB1–PUB8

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

`--self-test` drives all eight rules through both branches with synthetic package sets. Each case
introduces exactly one defect and asserts only that rule fires, so a predicate that over-reports
in the real tree cannot hide behind an all-red self-test.

The check is wired into `gate:all` and the CI quality job as `pnpm gate:npm-publish`; the gate-parity
guard now covers 27 commands, so a CI check that `gate:all` does not run still fails the build.

## Verifying the tarballs

Publication itself was **not** performed — it stays the last step. The preparation is verified by
packing into a temporary directory:

```bash
pnpm -r pack --pack-destination /tmp/nl2charts-pack-check
```

All nine tarballs were inspected: the eight products plus the private root (`private: true`, so it
cannot be published by accident). Every one carries `README.md`, `LICENSE` and `package.json`, and
every `@agentix-e/*` dependency that was `workspace:*` in the source is `1.0.0` in the tarball —
zero leftover protocol ranges. No registry was contacted and no credential was read.

```bash
pnpm gate:npm-publish                          # the eight rules, against the real tree
node tools/check-npm-publish.mjs --self-test   # both branches of every rule
```

The 8.10 / 7.37 readings, the committed artifact, all nine leaderboards and the cost ledger are
byte-for-byte unchanged. This is preparation of the packaging surface, not a change to any measured
result and not a release.
