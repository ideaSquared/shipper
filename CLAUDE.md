# CLAUDE.md

shipper is the deploy tooling for every ideaSquared product: the `ship` CLI and a reusable GitHub Actions workflow driven by each repo's `ship.yaml` (see README.md).

## Working rules

- TypeScript strict, no `any`. Run `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and `pnpm test` before you call a change done.
- Run `pnpm build` and commit `dist/`: it is what `pnpm add -g github:ideaSquared/shipper` installs, and CI fails if it differs from `src/`.
- Every PR bumps `version` in `package.json` by Semantic Versioning: major for a breaking change (minor below 1.0.0), minor for a
  feature, patch for everything else, docs and CI included. Bump once per PR, from the version on the latest main,
  and add a `CHANGELOG.md` entry.
  Merging it tags `vX.Y.Z` and publishes a GitHub Release once CI passes. It does not move `v1`: that is `move-v1.yml`, by hand.
- Conventional commits (`feat:`, `fix:`, `chore:` ...), one change per PR, tests with behaviour changes.

## Logging

- shipper's output is CLI output and GitHub Actions output for people, so it uses the terminal (`console`, workflow annotations), not `@ideasquared/log`.
- It must still never print secrets (tokens, webhook URLs, signing secrets) or personal data beyond the GitHub login of whoever ran the deploy.
- Any code that ever runs as a server must log through `@ideasquared/log`.
- Load the `logging` skill (`.claude/skills/logging/SKILL.md`) before adding log or output lines.
