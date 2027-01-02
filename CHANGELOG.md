# Changelog

All notable changes are listed here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/). Every PR adds an entry and bumps `version` in
`package.json`; merging it tags `vX.Y.Z` and publishes the GitHub Release. `v1` is moved by hand.

## [2.0.0] - 2027-01-02

### Removed

- **Breaking:** `deploy.yml`, `gate.yml` and `report.yml` no longer take the `shipper-ref` input. GitHub refuses to start
  a workflow that still passes it, so nothing deploys: remove it in the PR that moves `uses:` to this version. A caller
  that does not pass it has nothing to change.

### Changed

- When GitHub does not give the shipper commit, the error says to check the `uses:` line and re-run the failed jobs.

## [1.5.3] - 2027-01-01

### Changed

- Bump the development dependency `typescript` to 7.1.2. `dist/` is rebuilt with it: only the quote style of import
  paths changes.

## [1.5.2] - 2027-01-01

### Changed

- Linting moves from ESLint and typescript-eslint to Oxlint, with the same rules. typescript-eslint does not support
  TypeScript 7.

## [1.5.1] - 2026-12-31

### Changed

- Bump the development dependency `minimatch` to 11.0.31.

## [1.5.0] - 2026-12-28

### Changed

- `deploy.yml`, `gate.yml` and `report.yml` run the scripts of the commit in the caller's `uses:` line, so callers no
  longer pass `shipper-ref`, and a Dependabot bump of `uses:` is the whole change. `shipper-ref` is optional and still
  used when it is passed; the job log warns when it is not the commit in `uses:`. Its default was `v1`.

## [1.4.1] - 2026-12-27

### Fixed

- `report.yml`: the first report after a rollback counts from the commit the rollback put back, not from the commit its
  run started on, so the change list no longer misses commits. A report job given `sha` now ends its name with
  `of <sha>`, and later reports read it from there.

## [1.4.0] - 2026-12-26

### Added

- `report.yml` takes a `sha` input: the commit the caller's deploy put live, for a rollback workflow that deploys an
  older commit than the run's own. Without it the report names the run's own commit, as before.

## [1.3.1] - 2026-12-26

### Fixed

- When several PRs merge close together, each version gets its tag and GitHub Release. GitHub could cancel the CI or
  Release run of one in the middle, which left that version unreleased.

## [1.3.0] - 2026-12-25

### Added

- `report.yml` takes a `components` input: a JSON array of `{ name, status, url?, detail? }` saying what the
  repo's own deploy did per component. The Discord message and the job summary list those instead of one
  `deploy` line (kept when the job failed and no entry says why). Without it, or when it can't be used (the job log warns why), the report is the same as before.

## [1.2.1] - 2026-12-25

### Changed

- CI fails a pull request that does not raise the version.

## [1.2.0] - 2026-12-25

### Added

- The Discord deploy message names the product's version: `v1.0.0-beta.3` when the commit is that release, or
  `v1.0.0-beta.3 + 5 commits` when it is past it. It comes from the repo's published GitHub Releases with a
  semantic version tag; a repo without one gets the same message as before.
- `deploy.yml` takes a `version` input, for a repo that publishes its release only after the deploy.

## [1.1.0] - 2026-12-25

### Added

- `ship break-glass`: deploys the checked-out commit from your machine when GitHub Actions can't run, once a
  server administrator approves it in Discord. It skips the gate (never a freeze) and says which rules it skipped.
  It is recorded apart from normal deploys, and `ship status` shows it until a normal deploy replaces it.
- Queued deploys. When the only things blocking a deploy are `checks:` still running, or a `requires`
  environment the commit is being deployed to right now, the gate in `deploy.yml` and `gate.yml` waits for
  them instead of failing. It goes on as soon as they pass, and fails as soon as a check fails or when the
  time runs out. The new `wait-minutes` input sets the limit (default 30; `0` fails at once, as before).
  A Deployment left unfinished by a run that is over (cancelled, timed out, lost its runner) does not count
  as a deploy under way, so the gate fails at once instead of waiting for it.
- `ship deploy` no longer refuses while checks are only running: it starts the workflow, says the deploy is
  queued and what it waits for, and shows which checks are still running before following the jobs.
- `social-publisher` is a product, so `ship <command> social-publisher` works from any folder.
- Merging a new version releases it once CI passes. Moving `v1` is a separate workflow, Move v1, run by hand.
- Ctrl-C while `ship deploy` or `ship rollback` follows a run says the run keeps going, with its link.

## [1.0.0] - 2026-11-22

First tagged release of the `ship` command and the reusable workflows (`deploy.yml`, `gate.yml`,
`report.yml`) that the `v1` tag has pointed at so far.

### Added

- `ship --version`.
- `ship` and the workflows run on Node 24; the reusable workflows read the version from `.nvmrc`.
- Releases are tagged `vX.Y.Z` with a GitHub Release, and `CHANGELOG.md`.

### Security

- Every action in the workflows is pinned to a full commit SHA, kept current by Dependabot.
- `SECURITY.md` says how to report a vulnerability privately.
