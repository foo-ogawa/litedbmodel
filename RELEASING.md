# Releasing litedbmodel

One repository publishes three packages at one version. The version field of `package.json` is the source;
`npm run sync:versions` writes it into the other languages.

| Registry  | Package                                  |
|-----------|------------------------------------------|
| npm       | `litedbmodel`                            |
| crates.io | `litedbmodel_runtime`                    |
| Go        | `github.com/foo-ogawa/litedbmodel/go/v2` (the tag `go/vX.Y.Z`) |

A published version cannot be replaced.

## How a release is published

1. A pull request into `main` raises the version. Approving it is the release decision.
2. On merge, `release.yml` runs the version, dependency, audit, signature, lint and build checks, and, when the
   tag `vX.Y.Z` does not exist yet, creates the GitHub release and pushes `go/vX.Y.Z`. It then checks that
   `proxy.golang.org` resolves the Go module.
3. `publish.yml` (npm, trusted publishing) and `publish-crates.yml`
   (`CARGO_REGISTRY_TOKEN`) run after it and skip a version their registry already has.

A merge that does not raise the version publishes nothing.

## Before the merge

From the repository root:

- `npm run sync:versions:check`, `npm run deps:check`, `npm run deps:installed`, `npm run tracked:check`
- `npm run build`, `npm run lint`, `npm run docs:check`, `npm run gates:check`, `npm run pkg:check`
- `npm run conformance:dispatch:check`

Run the TypeScript, Go and Rust suites against PostgreSQL and SQLite as in `conformance.yml`. Start PostgreSQL with
`npm run docker:livedb:up`, export the variables of `livedb-gates.env` with `TEST_DB_HOST=localhost`, then run
`npm run ts:test`, `npm run go:test` and `npm run rust:test`. Each of them
fails when a test it declares did not run. Run `npm run conformance:livedb:docker` last: it stops PostgreSQL.

## After the publish

Check that each package installs at the new version in a clean environment.
