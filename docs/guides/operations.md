---
kind: guide
summary: "How deploy-kit is built, released and picked up by consumers; install per host; config and secret names; health, alerts, rollback and runbooks"
owner: architect
reviewed: 2026-12-20
---
# Operations

deploy-kit is an npm package, not a service. It has no server of its own. Its operations are the package release flow, how consumer repos and target hosts pick up a version, and how an operator uses it to deploy, roll back and recover a consumer app. Components and topology: [../architecture/overview.md](../architecture/overview.md).

## Environments

| Where | What runs | Notes |
| --- | --- | --- |
| Developer or agent worktree | build, gates, release cut | Node 20 or newer (`engines`). |
| fleet npm registry (`https://npm.tail615381.ts.net/`) | serves `@andrewpopov/deploy-kit` | Verdaccio on pitelite; reads need the tailnet only. Owner doc: agent_brain `knowledge/package-registry.md`. |
| Operator machine (laptop or agent controller) | `deploy-kit` CLI from the consumer repo | Drives `ssh` to a target, or `--on-host` through a systemd user unit. |
| Target host | the consumer app under PM2, the state directory `$HOME/.deploy-kit/` | A Raspberry Pi, home server or small VPS. |

## Build and gates

- Install: `npm ci`.
- Full gate: `npm run verify` runs `npm run lint` (eslint), `npm run verify:types` (`tsc --noEmit -p tsconfig.types.json`), `npm test` (`vitest run --maxWorkers=2`), `npm run verify:pack` (`scripts/verify-pack.mjs`: pack, install into a throwaway project, require it), `npm run verify:bins` and `npm run release:check` (release-kit).
- Also before a release: `npm audit --audit-level=high`.
- Pre-push gate: `.githooks/pre-push` runs `npm install --prefer-offline`, fails if the lockfile moved, runs `node ./src/cli.js verify-pins`, then `npm run verify`. Enable it once with `npm run hooks`. `git push --no-verify` skips it and is for a WIP or docs-only branch, never for a red check.
- Agents run tests through the lane broker: `lane run --repo deploy-kit --lane default -- npm test`, or one file: `lane run --repo deploy-kit --lane default -- npx vitest run src/__tests__/<file>.test.ts`. The repo declares no `.lane-broker.json`; undeclared lanes map to `default`.
- `.github/workflows/ci.yml` exists, but GitHub Actions is disabled across this fleet: nothing runs server-side.

## Release

A release is a tag. The flow is in [../../RELEASING.md](../../RELEASING.md); the commands:

1. For each user-facing change add a fragment: `npm run release:note -- --kind <breaking|added|changed|fixed|security> --slug <short-slug> --summary "<text>"`. `npm run release:hygiene -- --base origin/master` checks that a change under `src/`, `scripts/` or `package.json` shipped with one.
2. Run the gate: `npm ci`, `npm run verify`, `npm audit --audit-level=high`.
3. `npm run release:cut` writes the new `## <version>` section to `CHANGELOG.md`, bumps `package.json` and archives the consumed fragments under `.changes/archive/<version>/`. The version strategy is stable semver (`release-kit.config.js`).
4. Commit, open the pull request, merge it.
5. Tag the merge commit: `git tag -a vX.Y.Z -m vX.Y.Z`. The tag tree must equal the reviewed, gated merged tree, and `X.Y.Z` must match `package.json` and the `## X.Y.Z` heading. Push the tag.
6. The registry publisher on pitelite (`registry-publish.timer`, every 5 minutes) publishes each `v*` tag whose version is missing from the registry. Versions are immutable and unpublish is refused, so a bad release is fixed by a new version. Row `deploy-kit public` in agent_brain `ops/pitelite-registry/packages.list`.
7. Install the published version in a clean consumer and check its exports before announcing it.

## How consumers pick up a version

- A consumer pins the exact version: `npm install @andrewpopov/deploy-kit@X.Y.Z --save-exact`. The consumer's `.npmrc` points `@andrewpopov` at the fleet registry. Never use a range or a branch.
- After a bump, read `node_modules/@andrewpopov/deploy-kit/package.json`. `npm install` does not always replace what is on disk; `deploy-kit verify-pins` compares each pin with the installed version and a deploy runs the same gate on the target ([verify-pins.md](../design/features/verify-pins.md)).
- Deploy hosts run `npm ci` through the registry. Consumers install nothing from GitHub.

## Install and upgrade per host

| Host | Install | Upgrade |
| --- | --- | --- |
| Operator machine | A dependency of the consumer repo; run as `npx deploy-kit`. | Bump the pin, `npm ci`, check the installed version. |
| Controller with one global kit | `scripts/install-artifact.sh <deploy-kit-X.Y.Z.tgz>` runs `npm i -g` and writes `ARTIFACT.json` and `ARTIFACT.tgz` into the package root. `deploy-kit artifact --json` prints the identity (`verified: true` only when the tarball hash matches). | Run the script with the new tarball. |
| Target host, `--on-host` | Nothing is installed: the operator stages a copy of the kit, `js-yaml` and the config into `$HOME/.deploy-kit/runs/<run-id>/kit/` for each run. The host needs the prerequisites in [on-host-host-setup.md](on-host-host-setup.md). | Automatic with the operator's version. |
| Target host, monitor cron | `deploy-kit monitor --local` from the consumer checkout on the host (a cron entry or a systemd timer `ExecStart=pnpm exec deploy-kit monitor --local`). | Bump the pin in that checkout. |
| Host with a release layout | One-time `deploy-kit layout migrate --to releases` ([layout-migrate.md](../design/features/layout-migrate.md)). | n/a |

## Config and secret names

Values are never in this repo. Config shape: [../reference/config.md](../reference/config.md).

| Name | Where it lives |
| --- | --- |
| `.deploy-kit.config.json` | The consumer repo root. Host, paths and hooks belong there, never in this package. It is re-read from the commit being deployed. |
| `deploy-kit.guards.json` | The consumer repo root (policy for `verify-tunnel-config` and `verify-no-secrets`). |
| `DISCORD_ALERT_WEBHOOK`, `DISCORD_ALERT_SERVICE` | The environment of the process that runs `monitor` (cron or timer unit) and of any deploy-kit process that should post a failed-rollback alert. |
| `DISCORD_RELEASE_WEBHOOK`, `DISCORD_RELEASE_SERVICE` | The environment of the process that runs the `deliveryEvent` command (on the target). |
| `HOST_OPERATIONS_API_URL`, `HOST_OPERATIONS_API_KEY` (or the names given with `--api-url-env`, `--api-key-env`; `CAIRN_OPERATIONS_API_*` for the deprecated alias) | The environment of the host agent that runs `run-host-operations`. |
| names in `onHost.env` | The target's ssh environment; captured and forwarded into the on-host unit. |
| `gh` login and the git push credentials | The controller checkout, for auto-cut. |
| registry publish token | The pitelite publisher only; not in this repo. |

## Health

- `deploy-kit status`, `health`, `resources`, `git`, `dashboard`: read-only views of the target. They exit 1 when the underlying command did not run.
- A deploy gates on `http://localhost:<port><healthPath>` plus each `healthChecks` entry: `health.attempts` (30) polls, `health.delaySeconds` (2) apart.
- `deploy-kit target-state --json [--request <id>]`: live sha, journal class, hold, epoch, unresolved and in-flight markers, lock owners and the on-host preflight, read-only and lock-free. Exit 75 when the host cannot be read.
- `deploy-kit lock inspect --json`: the app lock owner record and guard state.
- `deploy-kit monitor` on a cron (every 5 minutes is the README example): see [monitoring.md](../design/features/monitoring.md).

## Alerts

- `monitor.alert.command` receives one batched alert event on stdin. The bundled sink is `alert-discord` ([discord-sinks.md](../design/features/discord-sinks.md)).
- `deliveryEvent.command` receives each deploy outcome (success, degraded, failed). The bundled sink is `announce-discord`.
- A failed automatic rollback logs an `ALERT:` line, is delivered as a `failed` event and, when `DISCORD_ALERT_WEBHOOK` is set in deploy-kit's own environment, posts to that webhook.
- Alerting needs a person to read the channel. deploy-kit has no pager and no dashboard.

## Rollback

Read this before you roll back. All of it is from `src/deploy.js` and `src/release.js`.

**A manual rollback is code-only. It never restores data.** `deploy-kit rollback` prints a reminder when `hooks.backup` is set; restore the database yourself with the backup tool (for example `npx db-backup restore --prod`). `hooks.restore` runs only during automatic recovery of a failed deploy, never during `rollback`.

| Layout | What `deploy-kit rollback` does |
| --- | --- |
| Legacy | Reads `$HOME/.deploy-kit/deploy-kit-<id>.prev-sha`, runs `git reset --hard <sha>`, reinstalls, rebuilds (`--skip-deps` and `--skip-build` skip those), runs `preRestartChecks`, restarts, waits for health. Refuses on a release-layout host and when no sha is recorded. |
| Release | Flips `current` to `previous` (an already-built release), runs `preRestartChecks`, restarts from the stable ecosystem file, verifies activation. If a check or the verification fails it flips `current` back and verifies the original release. It does not move `previous`, so a second `rollback` stays on the same release. |
| Release, controller-driven | `rollback --on-host --to <sha> --request <id> --epoch <n> --not-after <unix> --expect-reservation <json>` refuses unless `previous` is the `--to` release (`rollback-target-mismatch`) and refuses when the current release migrated or has no release record (`rollback-across-migration`). |

**To go further back than `previous`:** under the release layout run `deploy-kit deploy --no-auto-cut --sha <older sha>`. The release layout accepts a sha that is behind `current`. With `requireVerifiedRef` the sha must be a tested release: the tip of that ref, or a commit in it with a `release-*` tag (`git ls-remote --tags origin 'refs/tags/release-*'`). Under the legacy layout `rollback` reaches only the one `prev-sha` that each deploy overwrites (`src/deploy.js`), and `deploy --sha` refuses to go backward. To go further back, commit a revert and deploy it as a new deploy. Restore data separately if a migration ran.

**To pin a consumer back to an older deploy-kit version:** set the exact older version in the consumer (`npm install @andrewpopov/deploy-kit@<old> --save-exact`), run `npm ci`, and check `node_modules/@andrewpopov/deploy-kit/package.json`. Published versions stay in the registry. `latest` only moves forward, so an older line goes out under the `backport` tag. A deploy ships the `.deploy-kit.config.json` of the commit it deploys, so a downgrade commit must hold a config the older kit accepts: an older kit rejects a key it does not know ([config-from-commit.md](../design/features/config-from-commit.md)).

**What survives a downgrade (state on the target):**

| State | Behaviour for an older kit |
| --- | --- |
| `.deploy-kit-layout` marker (version 1) | A different version is refused: `Host layout marker mismatch`. |
| `.deploy-kit-state.json` | Carries `layoutVersion`; the transition journal also carries `phaseJournalVersion`. There is no automatic migration of old or unversioned phase state: assess it by hand. |
| `.deploy-kit-monitor-state.json` | A different `version` (current 1) is replaced by a fresh empty state with a warning. |
| history, receipts, last-deploy record | Append-only or overwritten; older kits ignore fields they do not know. |
| locks, `prev-sha`, hold, epoch | Plain files under `$HOME/.deploy-kit/`; their names are stable across kits. |

## Runbooks

### A deploy was interrupted or `MANUAL RECOVERY REQUIRED`

1. Run `deploy-kit target-state --json`: read `journal` (`none`, `terminal`, `interrupted`, `corrupt`), `unresolved` and `inflight`.
2. A `stopped` journal recovers on the next `deploy` by itself. An interrupted `migrated`, `flipped` or `post-deploy-rollback-failed` journal blocks every new deploy. Reconcile the database and the `current` pointer by hand, then set `"phase":"done"` in `<projectDir>/.deploy-kit-state.json` (or remove the file). deploy-kit never retries the restore.
3. For an on-host app run `deploy-kit recover --on-host --parent-run <run-id> ...` ([on-host-deploys.md](../design/features/on-host-deploys.md)), or `deploy-kit resolve --request <id> --reason <text>` after you assess production.

### The state store is unreadable or corrupt

- `target-state` exits 75: the host cannot be read. Check ssh and the user's home directory first ([troubleshooting.md](troubleshooting.md)).
- A corrupt journal refuses with `journal-corrupt`; a corrupt in-flight or hold record counts as blocking. Never edit a journal to clear uncertainty: assess production, then `resolve` or recover.
- A corrupt `.deploy-kit-monitor-state.json` is replaced with a fresh state and a warning. A pending alert in it is lost.
- An unwritable `~/.cache/deploy-kit/history.jsonl` only prints `deploy history not recorded`; the deploy carries on.
- A leftover `layout-migrate.journal.json` makes every `layout migrate` refuse with `layout-migrate-interrupted` and print the commands that undo the journaled steps.

### A host or runner is down

- `deploy`/`rollback` over ssh fail on connect (`ssh.connectTimeout` 10 seconds). Apps that were stopped stay stopped only if the loss came mid-deploy; `dbBoundApps` are resumed on a failure the pipeline can still observe.
- An `--on-host` deploy is safe from a lost operator session. Exit 75 means "do not redeploy": run `deploy-kit attach <run-id>` from the same directory. Exit 70 means the records contradict each other: inspect `$HOME/.deploy-kit/runs/<run-id>/` on the host.
- The database is down mid-deploy: a failed `hooks.backup` aborts the deploy before any schema change ([deploy-safety.md](../design/features/deploy-safety.md)). Release layout: a failed migrate restores the backup with `hooks.restore`, or stops with `MANUAL RECOVERY REQUIRED` and never resumes stale code on a migrated schema ([release-layout.md](../design/features/release-layout.md)). Legacy layout: a failed migrate runs no restore and resumes the paused apps on whatever state the schema is in, so restore the backup by hand. Then follow "A deploy was interrupted" above.
- `monitor` reports `unknown` (exit 2) when ssh fails. It holds the previous state and never counts `unknown` as a recovery.
- The registry host (pitelite) down: new installs of an unpinned version fail; an already installed kit keeps working.

### A stuck lock or a stuck daemon

1. `deploy-kit lock inspect --json` prints the owner record, age and guard state. A lock older than `stepTimeoutSeconds * 4` (7200 seconds by default) is taken over by the next run. Inside that window `deploy --steal-lock` forces past it, except for an `onHost.required` app.
2. For an `onHost.required` app run `deploy-kit lock break --nonce <N> --reason <text> [--host] [--legacy-owner-gone]`. It removes the lock only after proving the owner is gone, and exits 3 when it cannot prove it.
3. A wedged `monitor` cron holds its own lock; the stale takeover frees it. Until then every run exits 2.
4. A stuck on-host unit is named `deploy-kit-<lockId>-<run-id>`; inspect it with `systemctl --user status`, and follow it with `deploy-kit attach <run-id>`.
5. A stuck auto-cut pointer (`.deploy-kit/pending-release.json`) makes the next deploy resume onto that sha. `deploy-kit clear-pending-release` discards it and never un-merges the release.

### A nightly or scheduled deploy during a hold

`deploy-kit hold set` writes a hold that blocks controller requests. The code reads it only in the on-host acceptance gates (`src/on-host/accept.js`). A deploy that runs without `--on-host`, including the one `run-host-operations` starts, never reads it and proceeds during a hold (known gap, BRAIN-5136). Until that is fixed, stop the schedule instead of relying on the hold. This applies only to an app without `onHost.required`. For an `onHost.required` app those deploys are refused outright (`assertOwnedEntry` in `src/lock.js`; `run-host-operations` calls the same deploy), so the hold gap cannot be reached.

More: [troubleshooting.md](troubleshooting.md).

## How we got here

- 2026-12-20: created from the source and the old README, RELEASING.md and package.json when the system manual was written (BRAIN-5082, BRAIN-5105). Rollback was read from `src/deploy.js` and `src/release.js`: the code-only rollback and the layout-dependent `--sha` rule were not in older prose (BRAIN-5113, BRAIN-5137). The hold limit is BRAIN-5136.
