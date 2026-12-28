# shipper

Deploy tooling for every ideaSquared product. Each product repo describes what it deploys in a
`ship.yaml`, and calls one shared GitHub Actions workflow to deploy it. The idea comes from Monzo's
Shipper: one way to deploy, with the safety rules built into the tool rather than written down.

It has three parts: the manifest and the shared workflow (gate, Cloudflare Workers deploy, health
check and rollback, Discord message), and the `ship` command-line tool.

## The ship command

```bash
pnpm add -g github:ideaSquared/shipper     # install or update
ship --version                             # which version is installed
```

With pnpm 11 the global bin directory is `PNPM_HOME\bin` (`$PNPM_HOME/bin` outside Windows). If
`ship` is not found, or `ship --version` prints an old or unknown version, run `pnpm setup` (pnpm 11.15.1
or newer) and open a new terminal. An older copy earlier on the PATH can shadow the new one: list every
copy with `Get-Command ship -All` (PowerShell) or `which -a ship`, and remove the stale one.

```bash
ship status all                            # every product: what is live, and how far behind its default branch
ship status creatrgrid                     # one product: what is live in each environment, and how far behind main
ship diff creatrgrid                       # the commits waiting to ship (and any new migrations)
ship log creatrgrid -n 10                  # recent deploys and their state
ship deploy creatrgrid production          # check, confirm, start the deploy and follow it
ship production creatrgrid                 # same as deploy
ship rollback creatrgrid production        # put back the commit that was live before, and follow it
ship freeze creatrgrid production --reason "db incident" # block deploys, with a reason everyone sees
ship unfreeze creatrgrid production        # lift it (no environment: lift everything)
ship break-glass creatrgrid staging --reason "Actions is down" # deploy from here, once Discord approves
ship doctor creatrgrid [production]        # check the deploy setup before anyone deploys
ship logs creatrgrid staging           # stream live logs (wrangler tail) of a deployed environment
ship logs staging --component api          # just one component
```

- It runs from any folder. Name a product from `src/products.ts`, pass `--repo owner/name`, or run
  it inside the repo's checkout and leave the product out.
- `ship logs` runs `wrangler tail --format pretty` for each `cloudflare-worker` component (with
  `--env <wranglerEnv>` when the environment sets one), in the component's `path`. Run it inside a
  checkout of the product's repo: it reads `ship.yaml` and the wrangler config from disk. With several
  components their output is interleaved, each line prefixed `[name]`. Ctrl-C stops them all; `external`
  components are skipped, and it exits 1 if nothing can be tailed. Auth is wrangler's own
  (`CLOUDFLARE_API_TOKEN` or `wrangler login`); shipper never prints it.
- `ship status all` lists every product in `src/products.ts`, from any folder. A bare `ship status`
  does the same outside a product's checkout; inside one (or with `--repo`) it shows only that
  product. A product that can't be read shows as one ⚠️ line.
- Each product in `src/products.ts` has a `repo` and a `description` (shown in `ship help`), and can be
  marked `retired: '<why and when>'`. A retired product drops out of `ship status all` and the
  product list, and `deploy`, `production` and `rollback` refuse it with 🪦. `status`, `diff` and `log`
  still work, so its history stays readable; `--repo owner/name` bypasses the check for an emergency.
- The owner isn't stored in shipper: it's the team on the `*` line of the repo's CODEOWNERS. When
  GitHub refuses you (403/404), `ship` reads that file and names the team to ask. For a private repo
  you can't read, it says to ask an org admin. Naming the owner grants nothing: access comes from
  the team's write access to the repo, and the `production` environment's required reviewers.
- The environment is optional when `ship.yaml` has only one.
- `ship doctor [product] [env]` finds setup mistakes with a command instead of a failed deploy. It
  prints one line per check (✅ pass, ⚠️ warning, ❌ failure, with a fix hint on the last two) and
  exits 1 if any check failed. With an environment, only that environment's checks run. It checks:
  `ship.yaml` exists on the default branch and parses; the `dispatch` and rollback workflow files exist;
  each environment exists as a GitHub Environment; `production` and any environment with `requires`
  has required reviewers (⚠️); CODEOWNERS has a `*` line (⚠️); each `checks:` name is a check run on
  the default branch head (a typo there blocks every deploy); and each absolute `https://` health URL
  answers (any HTTP status counts; a DNS failure, TLS error or 10s timeout fails). Reading
  Environments needs admin access: without it that check is one ⚠️ line, not a crash. It does not
  check the values of Cloudflare Worker secrets, which would need a Cloudflare token. When a component is a
  `cloudflare-worker`, it does check that `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exist for each
  environment, as a repo, environment or org secret (❌ if missing; ⚠️ without admin access to read them).
- It signs in with `GH_TOKEN`, `GITHUB_TOKEN` or your `gh` login. `status`, `diff` and `log` also
  work without a token on public repos, within GitHub's rate limit.
- `ship status` and `ship diff` warn before you deploy: if a `checks:` check on the default branch head is
  still running (⏳) or did not pass (⛔), they say so, so you don't find out by starting a deploy.
  They also say when an environment only takes commits that are live on another first (🔗), `ship diff`
  shows a freeze that would block it (❄️), and `ship status` flags a release that went live but failed its
  smoke checks (⚠️) until a later deploy replaces it. When a deploy fails, `ship deploy` names the job and
  step that failed before the link to the run.
- **Queued deploys.** If the only things blocking `deploy` are checks that are still running, or a
  `requires` environment this commit is being deployed to right now, it doesn't refuse: it says the deploy
  will be queued, naming what it waits for, and starts the workflow, whose gate waits for them (see
  [What a deploy does](#what-a-deploy-does)). While it follows the run it says which checks are still
  running and for how long, then prints each job as usual. Anything else blocking it (⛔), even next to a
  running check, still refuses. The repo's workflow must call a shipper version with queued deploys
  (1.1.0 or later); an older one fails the gate at once, as before.
- Ctrl-C while `deploy` or `rollback` follows a run stops following, not the run: it says so and prints the
  run's link.
- `deploy` runs the same gate as the workflow on the head of the default branch, shows the commits
  going out, asks before it starts (`--yes` skips that), starts the repo's deploy workflow and
  prints each job as it finishes. `--no-wait` starts it and exits. `--redeploy` deploys a commit
  that is already live.
- `rollback` puts back the commit that was live before the live one (`--to <sha>` picks another
  earlier live commit; 7 characters are enough). It shows the commits being taken out, asks first
  (`--yes` skips that), starts the repo's rollback workflow and follows it like `deploy`. See
  [Rolling back](#rolling-back).
- 🚨 **Production asks twice.** `deploy` and `rollback` to an environment named `production`
  print a red warning, ask the usual yes/no, then ask you to type the product name. `--yes`
  skips only the yes/no, never the typed name, so production can't be shipped by accident or
  from a script.
- Nothing builds on your machine: the deploy runs in GitHub Actions, so the Discord message names
  you as the person who shipped. An automatic deploy, run because something was merged to the
  default branch, is credited to GitHub Actions instead.
- Output uses colour and emojis. Colour turns off when the output is piped or `NO_COLOR` is set.
  Emojis need a modern terminal (Windows Terminal, VS Code, macOS, Linux); the old built-in
  Windows `cmd` window shows them as boxes.

For `ship deploy`, `ship.yaml` says which workflow to start. It must have a `workflow_dispatch`
trigger and call the shipper workflow:

```yaml
dispatch:
  workflow: ci.yml # file in .github/workflows
  environmentInput: environment # the workflow input that takes the environment (optional)
  rollbackWorkflow: ship-rollback.yml # what ship rollback starts (optional, this is the default)
```

`dist/` holds the compiled CLI and is committed, so installing from GitHub needs no build. Run
`pnpm build` after changing `src/`; CI fails if `dist/` is out of date.

## What a deploy does

1. **Gate.** Blocks the deploy unless:
   - the commit is on the repo's default branch;
   - every check named in `checks` has passed on that commit;
   - the commit already has a successful deployment in every environment named in `requires`;
   - the commit is not older than what is live in the environment (a rollback instead needs a
     commit that was live there before; see [Rolling back](#rolling-back)). This is checked again
     inside the deploy job, which runs one at a time, so re-running an old CI run, or a run that
     waited behind a newer deploy, can't put older code back.

   **Queued.** When the only blockers are checks still running, or a `requires` environment this commit is
   being deployed to right now, the gate waits instead of failing: it looks again every 30 seconds and
   carries on as soon as everything has passed. It fails as soon as a check fails (or that other deploy
   does), and when the time runs out: 30 minutes by default, set by the workflow's `wait-minutes` input
   (`0` fails at once, as before). Anything else (not on the default branch, older than live, a freeze, a
   check that never ran, a `requires` environment with no deploy under way) fails at once. A deploy whose
   GitHub Deployment never finished but whose workflow run is over (cancelled, timed out, lost its runner)
   is not under way. The job log says what it is waiting for and for how long.

2. **Deploy.** For each component, in the order written in `ship.yaml`: run `build`, apply D1
   migrations, then `wrangler deploy` with a message naming the commit and who shipped it. The first
   component that fails stops the rest.
3. **Health check.** If a component sets `health`, poll it for about a minute. If it never answers
   (or, with `expect`, never returns the expected text),
   run `wrangler rollback` to the previous version and fail the deploy. D1 migrations are
   forward-only and are not undone.
4. **Smoke checks.** If `ship.yaml` has a `smoke:` list for the environment, then once every
   component has deployed and passed its health check, shipper requests each smoke URL (see
   [Smoke checks](#smoke-checks)). A failure fails the deploy; it does not roll back.

The deploy job runs in the GitHub Environment named after the target environment, which holds the
secrets and any required reviewers. Shipper records the GitHub Deployment itself, for the commit it
deploys: it creates the Deployment once the in-job stale check passes (a blocked deploy is not a
deployment), marks it `in_progress`, then `success` (with the first deployed URL) or `failure`. The
job sets `deployment: false` so GitHub doesn't record a second one for the run's own commit.

## Freezing deploys

`ship freeze [product] [env] --reason "…"` blocks deploys during an incident or a release window;
`ship unfreeze [product] [env]` lifts it. Leave the environment out to freeze (or unfreeze) all of
them. Both ask first unless `--yes`. Freezing more adds to an existing freeze (the new reason, login
and time replace the old ones, which are printed first); unfreezing one environment of an "all"
freeze keeps the others frozen.

- **Where it lives:** the repo's Actions variable `SHIP_FREEZE`, JSON
  `{ environments: [...] | "all", reason, by, at }`. Setting it needs a token that may write
  variables: repo admin, or a fine-grained token with _Variables: read and write_. A 403/404 prints
  that hint after the usual access one.
- **CLI:** `ship deploy` and `ship production` refuse a frozen environment with ❄️, the reason, who
  and when. `ship rollback` still works (an incident often needs one) but prints the freeze.
  `ship status` shows it, `ship status all` per product. A missing variable is just "not frozen".
  If your token can't read variables the CLI says nothing and carries on; the gate below still stops
  the run.
- **Workflow:** the gate in `deploy.yml` and `gate.yml` refuses a frozen environment (so does the
  deploy job, in case the freeze lands while a run waits for approval), because the CLI is not the
  only way to start a deploy. Rollback runs (`rollback: true`) are never blocked, not even by a
  `SHIP_FREEZE` that can't be parsed; for a deploy, an unparseable value blocks.
  The workflow reads the variable through the `vars` context, which in a reusable workflow is the
  **calling repo's** variables, so **no permission needs granting**: `GITHUB_TOKEN` has no
  variables permission at all, and that is why the gate doesn't read it through the API. It must be
  a repository (or organization) variable: an environment-scoped one isn't visible to the gate job.

## Breaking glass

For when GitHub Actions can't run (an outage, or billing). `ship break-glass [product] [env] --reason "…"`
deploys the commit you have checked out from your own machine, after someone approves it in Discord.

```bash
git switch my-fix                       # any pushed commit, on any branch
ship break-glass staging --reason "Actions is blocked by billing"
```

1. It lists the gate's rules this deploy skips (not on the default branch, checks not passed, not on staging
   first, older than live) and asks you to confirm. Production also asks for the product name, even with `--yes`.
2. It makes a clean copy of the commit in a temporary folder, installs it and checks you are signed in to
   Cloudflare. Uncommitted changes and ignored files such as `.env` are never deployed.
3. The ideaSquared bot posts the request, with the reason and the skipped rules, to the project's
   `-deployments` channel. A **server administrator** has 15 minutes to press **Approve** or **Deny**. That can be
   you: it is a second confirmation, not a second person.
4. Once approved, it deploys as the workflow does: build, D1 migrations, `wrangler deploy`, health check with
   rollback, smoke checks. The bot then posts the result, marked as break glass.

- **A freeze still blocks it.** Lift the freeze first: that needs no Actions.
- It is recorded in its own GitHub Environment (`staging-break-glass`). So it never counts as "live on staging"
  for a production that `requires` it, and never blocks the next normal deploy, which replaces it. `ship status`
  shows 🧨 until then.
- To go back, check out the older commit and break glass again. D1 migrations are not undone.
- It is a safeguard against mistakes, not a lock: anyone with Cloudflare access can run `wrangler deploy` directly.
- `external` components can't be deployed this way.

**Setup**, once: the bot needs its half (see "Break glass" in the
[bot's README](https://github.com/ideaSquared/ideasquared-bot#break-glass-approvals)). On your machine, set
`SHIP_BREAK_GLASS_SECRET` to the same value as on the bot, and sign in with `wrangler login` (or
`CLOUDFLARE_API_TOKEN`). If your login has several Cloudflare accounts, also set `CLOUDFLARE_ACCOUNT_ID`. Windows also needs Git for Windows' `bash` first on the PATH.

## Rolling back

`ship rollback` redeploys an older commit through the normal pipeline: the gate, build, D1
migrations, `wrangler deploy`, health check and Discord message all run as for any deploy. It is a
deploy of old code, not an undo: **D1 migrations are forward-only and are not undone**, so the old
code runs against the newer schema.

The gate treats a rollback differently in one way: the commit may be older than what is live, but
it must already have had a successful deployment to the same environment ("<sha> was never live on
production, so it can't be a rollback target"). Every other rule (default branch, checks,
`requires`) still applies.

Each product repo needs this workflow at `.github/workflows/ship-rollback.yml` (or another name set
in `dispatch.rollbackWorkflow`). `ship rollback` tells you to add it if it is missing:

```yaml
name: Ship rollback
on:
  workflow_dispatch:
    inputs:
      environment: { description: Environment to roll back, required: true, type: string }
      sha: { description: Commit to deploy, required: true, type: string }
jobs:
  rollback:
    permissions: { contents: read, checks: read, deployments: write }
    uses: ideaSquared/shipper/.github/workflows/deploy.yml@<full-commit-sha> # v1.x
    with:
      environment: ${{ inputs.environment }}
      sha: ${{ inputs.sha }}
      rollback: true
    secrets: inherit
```

The shipper workflow takes two inputs for this, usable from any caller: `sha` (the full SHA to
check out and deploy; empty means the run's own commit) and `rollback` (`true` to allow an older,
previously live commit).

## Discord message

After every deploy, and whenever the gate blocks one, shipper sends a signed report to the
ideaSquared bot (`POST /ship`). The bot posts it as an embed to the project's `-github` channel:
who shipped, when, the commit that was live before and the one now live, the commits in between,
and each component's result (deployed, rolled back with the reason, failed, or skipped).

The message names the product's version, read from the repo's published GitHub Releases whose tag is a
semantic version: `v1.0.0-beta.3` when the commit is that release, `v1.0.0-beta.3 + 5 commits` when it is
past it, nothing when the repo has none. A repo that publishes the release after the deploy passes the
coming version as `deploy.yml`'s `version` input.

It needs two things:

- `discord:` in `ship.yaml`, naming the bot project (`ads`, `pairflix`, `creatrgrid`, `ideasquared`,
  `muck-in`, `the-black-tower`);
- the `SHIP_NOTIFY_SECRET` org secret, which the bot holds too. The calling job passes it with
  `secrets: inherit`.

Without either, the deploy still runs and the job log says why no message was sent. A message
that fails to send never fails the deploy. Turn off "Deployment statuses" on the repo's bot webhook,
or the bot posts GitHub's plainer deployment message as well.

Each report also updates the live board in `#ship-status`: one message the bot edits, showing what is
live in every product and environment, who shipped it and when, and any failed or blocked attempt.

## ship.yaml

```yaml
product: creatrgrid
discord: creatrgrid # bot project for the deploy message (optional)
dispatch: { workflow: deploy.yml, environmentInput: environment } # for ship deploy (optional)
checks: [verify, e2e] # check runs that must pass on the commit (optional)
migrations: [packages/db/migrations] # where migration files live, shown by ship diff (optional)
environments:
  staging:
    wranglerEnv: staging # passed to wrangler --env (optional)
  production:
    requires: [staging] # only commits already live on staging (optional)
components: # deployed in this order
  api:
    type: cloudflare-worker
    path: services/api # folder with the wrangler config (default: .)
    migrations: { d1: creatorgrid-db }
    health: /api/v1/health # path on the deployed URL, or a full URL (optional)
  web:
    type: cloudflare-worker
    path: apps/web
    build: pnpm --filter @creatorgrid/app.web build # run from the repo root (optional)
```

Unknown keys are rejected, so a typo fails the deploy instead of being ignored. `cloudflare-worker`
is the only component type so far.

### Showing pending migrations

The top-level `migrations` lists repo-relative directories that hold migration files. It is
unrelated to a component's `migrations: { d1: DB }`, which names the D1 binding to apply when
deploying; this one only makes `ship diff` and the `ship deploy` preview show what is coming.

```yaml
migrations: [packages/db/migrations] # one folder
migrations: [services/*/src/migrations] # `*` matches one path segment (no other wildcards)
```

Between the live commit and the one going out, `ship diff` and the deploy preview then print the
files added directly in those folders:

```
🗄️  2 migrations going out:
   packages/db/migrations/0012_add_plans.sql
   packages/db/migrations/0013_backfill.sql
```

- A shipped migration that was modified, removed or renamed out of its folder gets a ⚠️ line, since
  shipped migrations shouldn't change.
- Only files directly in a listed folder count, so a tool's metadata in a subfolder (drizzle's
  `meta/_journal.json`) isn't reported.
- GitHub's compare lists at most 300 files. If it hit that cap, ship adds "…and more, see the
  compare" with the link.
- Nothing is printed when there are no migrations, or when the field isn't set. If the compare
  fails in a deploy, the existing "Could not list the commits going out" warning is the only output.

### Per-environment settings

A product with a staging environment usually needs a different Worker name, health URL and build
for each environment:

```yaml
environments:
  staging:
    wranglerEnv: staging # wrangler deploy --env staging (an [env.staging] block in wrangler config)
  production:
    requires: [staging] # production only takes commits already live on staging
components:
  api:
    type: cloudflare-worker
    path: services/api
    health: # one health check per environment
      staging: https://api-staging.example.com/api/v1/health
      production: /api/v1/health
  web:
    type: cloudflare-worker
    path: apps/web
    build: pnpm --filter @creatorgrid/app.web build:$SHIP_ENVIRONMENT
```

- `health` is either one path or URL for every environment, or a map from environment name to a
  path or URL. Every key must be an environment in `ship.yaml`. An environment the map leaves out
  has no health check: the component counts as deployed, with "no health check for staging".
- A check can also require text in the response. Write it as `{ url, expect }` in the per-environment
  map: the check then passes only on a success status whose body contains `expect` (a plain,
  case-sensitive substring), which catches a 200 from the wrong app or a maintenance page. A plain
  string still means "success status only", so existing manifests are unchanged.

  ```yaml
  health:
    staging: { url: /api/v1/health, expect: '"status":"ok"' }
    production: /api/v1/health
  ```

  A mismatch fails like any health failure (the Worker is rolled back) with a message such as
  `health check for staging returned 200 but body did not contain "\"status\":\"ok\""; body was
"<html>Down for maintenance…"`, showing the first 120 characters of the body.

- `build` runs with two extra environment variables: `SHIP_ENVIRONMENT` (the environment being
  deployed, e.g. `staging`) and `SHIP_WRANGLER_ENV` (its `wranglerEnv`, or empty when it has none).

### Smoke checks

Health checks prove one component answers. `smoke:` proves the product works end to end: a record of
environment name to a list of checks, each a full https URL or `{ url, expect }` (`expect` is a plain
substring the body must contain, as for `health`). Environment names must exist in `environments`.

```yaml
smoke:
  staging:
    - https://staging.creatrgrid.com/
    - { url: https://api-staging.creatrgrid.com/api/v1/creators/demo, expect: '"slug":"demo"' }
```

After every component has deployed and passed its health check, shipper requests each URL for that
environment (up to 3 attempts, a few seconds apart, 10 second timeout each). A check that still
fails fails the deploy job and shows in the job summary and the Discord message as a failed `smoke`
component naming the URL and why (the HTTP status, or the expected text missing). Smoke failures do
**not** roll back, because they can come from a dependency rather than the release; the message
suggests `ship rollback <product> <environment>`. Response bodies and the `expect` text are never
logged, only the status and whether `expect` matched.

For a Cloudflare product, the GitHub Deployment of a smoke-failed release is marked `error`, not
`success`: an environment that `requires` this one won't take that commit. It still counts as live,
because it is still running: the stale check refuses an older commit over it, `ship status`, `ship diff`,
the deploy preview and the Discord commit list count from it, and `ship rollback` rolls back from it to the
last healthy release, even when a newer deploy failed. An environment with no `smoke:` entry runs nothing.

## Using it in a repo

1. Add `ship.yaml` at the repo root.
2. Create a GitHub Environment for each target: repo → Settings → Environments → New environment,
   named exactly as in `ship.yaml` (`production`, `staging`). It holds the environment's secrets and
   any required reviewers. Create it before the first deploy: when gaminginit and ideasquared-bot first
   deployed, GitHub did not create it from the workflow's `inputs.environment`, and the deploy job
   failed at once with "environment not found" until it was created by hand. On a private repo,
   environments need a paid GitHub plan.
3. Put `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in that Environment or in the repo
   secrets. `SHIP_NOTIFY_SECRET` comes from the org.
4. Add the product to `src/products.ts` (`repo` and `description`) so `ship status` lists it and
   `ship <command> <product>` finds it, then run `pnpm build`. Make sure the repo's CODEOWNERS has a
   `*` line naming its owning team.
5. Call the workflow from a job:

```yaml
jobs:
  test:
    # ...
  deploy:
    needs: test
    if: github.ref == 'refs/heads/main' && github.event_name == 'push'
    permissions:
      contents: read
      checks: read
      deployments: write # shipper creates the GitHub Deployment
    uses: ideaSquared/shipper/.github/workflows/deploy.yml@<full-commit-sha> # v1.x
    with:
      environment: production
      # version: v1.0.0-beta.3 # named in the Discord message (empty: worked out from releases)
      # wait-minutes: 30 # how long the gate waits for running checks (0: fail at once)
    secrets: inherit
```

The job must grant `deployments: write`: without it the deploy job stops before deploying, with an
error saying so. The GitHub Environment from step 2 must still exist; `deployment: false` only stops
GitHub recording its own Deployment.

The repo must use pnpm: the workflow runs `pnpm install --frozen-lockfile` and `pnpm exec wrangler`.

## A repo with its own deploy workflow

Some products already deploy with a workflow of their own (images, approvals, signing, a server
over SSH) that shipper shouldn't replace. For those, `ship.yaml` lists one `type: external`
component, and the repo calls shipper's gate before its deploy and the report after it:

```yaml
# ship.yaml
components:
  stack:
    type: external
    workflow: .github/workflows/deploy.yml
```

```yaml
jobs:
  gate:
    permissions: { contents: read, checks: read, deployments: read }
    uses: ideaSquared/shipper/.github/workflows/gate.yml@<full-commit-sha> # v1.x
    with: { environment: staging }
    secrets: inherit
  deploy:
    needs: gate
    uses: ./.github/workflows/deploy.yml # the repo's own, with a workflow_call trigger
    with: { environment: staging }
    secrets: inherit
  report:
    needs: [gate, deploy]
    if: always() && needs.gate.result == 'success'
    uses: ideaSquared/shipper/.github/workflows/report.yml@<full-commit-sha> # v1.x
    with:
      environment: staging
      outcome: ${{ needs.deploy.result }}
      components: ${{ needs.deploy.outputs.components }} # optional: what was deployed, one entry each
    secrets: inherit
```

- The gate is the same as `deploy.yml`'s; a blocked commit fails the run and posts "blocked".
- The repo's deploy job runs in the GitHub Environment (without `deployment: false`), so GitHub
  records the Deployment for the run's commit, which is what `ship status`, the gate and the
  board read.
- The report posts the usual Discord message with the commit range since the last live commit. When the earlier run
  passed `sha` (a rollback), that is the commit it named, read from its report job's name. Reading it needs a public
  repo: in a private one the job log warns and the run's own commit is used. `ship status`, the gate and
  `ship rollback` still read GitHub's Deployment, so after a rollback they show the run's commit.
- `sha` on the report is the full SHA of the commit the deploy put live, for a workflow that deploys another commit
  than the run's own, such as the repo's rollback workflow. Report a rollback that worked as `outcome: success` with
  the commit that is back: the message and the board then show that commit as live. Empty means the run's own commit.
- `components` is a JSON array such as `[{"name":"api","status":"deployed","detail":"healthy"}]`: `status` is
  `deployed`, `failed`, `rolled-back` or `skipped`; `url` (http or https) and `detail` are optional; at most 50 entries.
  The message and the job summary list them in place of a single `deploy` line. When it is empty, `[]` or
  invalid (the job log warns why), that single line is used. The line is also added when the deploy job failed
  and no entry is `failed` or `rolled-back`. Whether the deploy shipped still comes from `outcome`
  and the smoke checks, not from this list.
- If `ship.yaml` has `smoke:` checks for the environment and the deploy job succeeded, the report job
  runs them first. A failure is reported as a failed deploy and fails the report job (the only
  thing that does), but cannot undo the repo's own deploy or its GitHub Deployment status.
- `ship deploy`, `ship status`, `ship diff` and `ship log` work as for any product;
  `ship rollback` needs the repo's own rollback workflow named in `dispatch.rollbackWorkflow`.

## Versions

Product repos pin shipper to an exact commit SHA, never to a tag or branch: the workflow runs with the
Cloudflare token, so a moving ref would let any change to shipper reach production unreviewed. Pin the
`uses:` line to a full SHA, with a comment naming the version:

```yaml
uses: ideaSquared/shipper/.github/workflows/deploy.yml@<full-commit-sha> # v1.x
```

That is the only pin from v1.5.0 on: the workflow runs the scripts of the commit it came from, which it reads from
GitHub's [`job.workflow_sha`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context).
If GitHub does not give that commit, the job stops with an error before it runs any shipper code. To bump, change the
SHA to the new release's commit. Dependabot for GitHub Actions (`package-ecosystem: github-actions`) does that, with
the version comment, so its PR is the whole change.

`shipper-ref` is the old second pin. It is optional and is there only until every caller has moved:

- A caller that still passes `shipper-ref` gets the scripts of that ref, as before. If it is not the commit in the
  `uses:` line, the job log warns. Dependabot does not know about `shipper-ref`, so change it by hand to match.
- A caller pinned to v1.4.1 or older must keep passing it: those versions run the scripts of `v1` without it.
- To move a caller, pin `uses:` to v1.5.0 or newer and, in the same PR, remove `shipper-ref` from every shipper call and
  the "shipper pins match" check from its `ci.yml`.

Releases are SemVer. Every PR bumps `version` in `package.json` (1.x.y while `v1` is the line) and adds a
`CHANGELOG.md` entry. Once CI passes on main, the Release workflow tags that version as an annotated `vX.Y.Z` and
publishes a GitHub Release with generated notes. A version that is already released is left alone.

Callers that still use `@v1` keep working, but they take whatever `v1` points at. `v1` moves only by hand:
Actions > Move v1 > Run workflow (optionally a full commit SHA; empty means the head of `main`). The job runs in the
`release` GitHub Environment; it waits for approval only if that environment has required reviewers. The run
refuses a commit that is not on `main`, has not been released, or whose CI `test` job has not passed.

A breaking change to `ship.yaml` or the workflow inputs gets a new `v2` tag instead. Mark it in the commit
(`feat!: …` or a `BREAKING CHANGE:` footer): the Move v1 run refuses to move `v1` over it; create `v2` by hand.

### Releasing a new shipper version

1. Merge the change PR with `version` bumped in `package.json` and an entry in `CHANGELOG.md`. A
   breaking change (`feat!:` or a `BREAKING CHANGE:` footer) is a new major: create `v2` by hand, because
   the Move v1 run refuses to move `v1` over it.
2. The Release workflow tags `vX.Y.Z` and publishes the GitHub Release once CI passes. Re-running it after a
   failure reuses the tag. For callers still on `@v1`, run Actions > Move v1 > Run workflow.
3. Product repos: Dependabot's `github-actions` update opens a PR that bumps the `uses:` SHA. In a repo that no longer
   passes `shipper-ref`, that is the whole change. In a repo that still does, the "shipper pins match" check in its
   `ci.yml` fails until `shipper-ref` is the same SHA, and the Dependency sweep (a scheduled task outside this
   repo) pushes that fix. If the CHANGELOG lists a breaking change or a new required `ship.yaml` key or input, the
   sweep comments what to change by hand instead. Merge those PRs. A
   repo that deploys on merge uses the new shipper from its next merge: `ideasquared-website` (staging,
   then production in the same run), `creatrgrid` (staging; production by hand), `ideasquared-bot`,
   `agent-idea` and `social-publisher` (production). Others, such as `pairflix`, deploy only when someone runs `ship deploy`.
4. Developer machines: `eng` updates `ship`, `idea` and `eng` on every run, and `ship --version` shows the
   version. If it is old, run `pnpm setup` (pnpm 11.15.1 or newer) and check `Get-Command ship -All` or
   `which -a ship` for a stale copy.
5. A bad shipper release: revert the change in shipper and release a new patch version. Product repos keep
   their old SHA pin until they merge the bump PR, so nothing moves without a PR.

## Development

```bash
pnpm install
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build    # dist/ is committed
pnpm hooks:install   # once: the commit-msg hook that runs commitlint
```

The scripts are TypeScript run directly by Node 24 (type stripping), so there is no build
step. `src/main.ts` is what the workflow runs.

## Licence

[MIT](LICENSE)
