---
kind: design
summary: "How the opt-in release layout builds an immutable release, flips the current symlink, recovers from interruptions and differs from the legacy in-place deploy"
owner: architect
reviewed: 2026-12-20
---
# Release layout (artifact-first deploys)

## What it does

The release layout is an opt-in block (`layout.type: "releases"`) that replaces the legacy in-place deploy. Each deploy builds an immutable release directory next to the live one. Install and build never touch the tree the running process loads. An atomic symlink flip activates the release.

## How it works

The default (legacy) deploy runs `pull → npm ci → migrate → build → restart` **on
the live worktree** — `npm ci` and build mutate the very `node_modules`/generated
tree the running process is loading, which is how a mid-deploy restart hits
`@prisma/client did not initialize yet` and crash-loops. Adding a `layout` block
switches an app to an immutable-release layout where install and build never touch
the live tree. Note this does NOT by itself protect a generator (e.g. `prisma
generate`) baked into `hooks.build`: a build tool's own cache (Nx/Turbo) is
typically keyed by content, not by directory, so a cache hit inside a freshly
materialized release can still skip the generator entirely. Use `hooks.generate`
(see the config reference) for anything that must run every time regardless of
any build cache, under either layout:

```
/srv/<app>/
  repo.git/                 # bare repo (fetch target; never runnable)
  releases/<sha>-<ts>/      # one detached worktree per deploy, self-contained
  shared/                   # persistent state symlinked into each release
    .env  cache/npm  data/  ecosystem.config.cjs   # (literal cwd: …/current)
  current  -> releases/<active>     # atomic symlink; PM2 cwd points here
  previous -> releases/<known-good>
  .deploy-kit-layout        # versioned marker (host is migrated)
  .deploy-kit-state.json    # explicit release metadata
```

A `deploy` then: fetches into `repo.git`, resolves the exact SHA, `worktree add
--detach`es a new release, symlinks `sharedPaths` in, runs `hooks.install`
(`npm_config_cache` → `shared/cache/npm`) and `hooks.build` **inside the release**
while `current` still serves, validates it (`releaseChecks` + SHA match), and only
then opens the disruptive window — stop `dbBoundApps` → `hooks.backup` → `hooks.migrate`
→ atomic `mv -Tf` flip of `current` → `pm2 startOrRestart` from the stable
`ecosystemFile`. Activation is confirmed against `/proc/<pid>/cwd`, the app-reported
SHA (`layout.runningShaCommand`), PM2 online state, and a restart-count settling
window before the deploy is called healthy. `rollback` is an instant flip back to
`previous` (already built). A failed deploy recovers per phase and, if a migration
had already run, restores the backup (`hooks.restore`) or stops with `MANUAL
RECOVERY REQUIRED` — it never resumes stale code against a migrated schema. If the
symlink flip-BACK during that recovery itself fails, PM2 is deliberately left
untouched (never restarted onto whatever `current` still resolves to — possibly the
failed candidate) and the failure escalates to `MANUAL RECOVERY REQUIRED` naming
the still-active target; a migration's DB restore still runs regardless (writers
were already confirmed stopped, so it's a safe, traffic-independent data operation)
but nothing is resumed.

A hard process, SSH, or power interruption is checked at the start of the next
`deploy`, before any new release work begins — but only a `stopped` journal is
recovered automatically: the journal is written the moment the stop phase
begins, so it only proves no migration or symlink flip had begun — not that
writers were actually confirmed stopped. Either way resuming the untouched
previous release is safe, so deploy-kit validates the journaled release id
and the live `current` pointer, then resumes the previous release and
re-verifies it. An interrupted
`migrated` or `flipped` journal fails closed with `MANUAL RECOVERY REQUIRED`
instead of being auto-restored, for two different reasons. Once the
pre-migration backup has been taken (a `migrated` journal, or `flipped` with
`migrated: true`), deploy-kit has no reliable way to prove no writes have
landed since that backup — a service manager (e.g. PM2 resurrect replaying a
previously saved dump) or an operator may have already brought the old app
back online before the next deploy runs. A code-only `flipped` journal (no
backup, `migrated: false`) has no post-backup writes to worry about, but it
still fails closed because deploy-kit cannot trust the on-disk
`current`/`previous` pointers against whatever process is actually running
without re-deriving that state by hand. Either way, deploy-kit does not stop
apps, restore the backup, rewrite the `current`/`previous` symlinks, or restart
PM2; the operator must reconcile the database/schema and the `current` pointer
by hand, then set `"phase":"done"` in `.deploy-kit-state.json` (or remove it)
before deploying again. Post-deploy policy/rollback interruptions likewise
require manual reconciliation, and so does a rollback that itself **failed**: a
`post-deploy-rollback-failed` journal (for example, the restore hook failed) blocks
the next `deploy` with `MANUAL RECOVERY REQUIRED` before any release work or app
change. deploy-kit never retries that restore on its own.


**Flag semantics differ by layout** — the same flag can mean something
different, or nothing, depending on which pipeline is running:

- `deploy --skip-build`/`--skip-deps` are honored the same way as legacy:
  they skip the build/install step inside the candidate release.
- `deploy --no-stash` is **rejected** under this layout: each release is
  materialized fresh via `git worktree add`, so there is no working tree to
  stash. Legacy deploys still honor it.
- `rollback --skip-build`/`--skip-deps` are **rejected** under this layout:
  rollback is an instant flip to the already-built `previous` release, so
  there is no install/build step for those flags to skip. Legacy `rollback`
  still honors both (it really does rebuild).

Release deploy **requires a migrated host** (the `.deploy-kit-layout` marker) and a
stable `ecosystemFile` whose `cwd` is the literal `…/current`. deploy-kit never
performs the one-time host restructure — that is a separate, per-app, reversible
migration. A legacy deploy against a migrated host (or vice-versa) fails closed.

`--dry-run` against a release layout is a deterministic, config-only plan. It
prints the complete command stream from preflight through materialize, install,
pin verification, build, validation, backup/migration, activation verification,
post-deploy checks, delivery event, metadata, and pruning without opening SSH or
executing a local target command. Captured values that later phases require —
layout marker, current/previous pointers, commit SHA, release timestamp, backup
reference, PM2 state, health, and running SHA — are internally consistent symbolic
values. Config validation still runs before planning and fails by the exact invalid
field. Use a real deploy or an explicit live diagnostic when host truth is required;
the dry-run is an executable-plan review, not a host health check.

## Rules

- F1. A release deploy requires a host that carries the `.deploy-kit-layout` marker at this kit's layout version (1), and a stable `ecosystemFile` whose `cwd` is the literal `.../current`. A legacy deploy on a migrated host (or the reverse) fails closed. Guard: `src/__tests__/release.test.ts`.
- F2. Install and build run inside the candidate release while `current` still serves. Only the disruptive window (stop `dbBoundApps`, backup, migrate, flip, restart) touches the live app. Guard: `src/__tests__/release.test.ts`.
- F3. Activation is confirmed against `/proc/<pid>/cwd`, the app-reported sha (`layout.runningShaCommand`), PM2 online state and a restart-count settling window (3 samples, 3 seconds apart) before the deploy is healthy. Guard: `src/__tests__/release.test.ts`.
- F4. A failed deploy never resumes stale code against a migrated schema: it restores the backup with `hooks.restore` or stops with `MANUAL RECOVERY REQUIRED`. Guard: `src/__tests__/release.test.ts`.
- F5. Only an interrupted `stopped` journal recovers automatically. An interrupted `migrated`, `flipped`, post-hook or `post-deploy-rollback-failed` journal blocks the next deploy until an operator reconciles it. Guard: `src/__tests__/release.test.ts`.
- F6. A deploy needs at least 512 MiB (`MIN_FREE_KIB`) free on the app root before it installs. Guard: no guard.
- F7. `--dry-run` plans every phase from symbolic values and opens no ssh. Config validation still runs. Guard: `src/__tests__/release.test.ts`.

## Where it lives

- Pipeline: `src/release.js` (`deployRelease`, `rollbackRelease`, `recoverRelease`, `releasePaths`).
- Step classes and the effects ledger: `src/effects.js`. Structured result: `src/deploy-result.js`.
- Dry-run planner: `dryRunContext` in `src/cli.js`.
- Related docs: [pending-migrations-skip.md](pending-migrations-skip.md), [post-deploy-failure-policy.md](post-deploy-failure-policy.md), [layout-migrate.md](layout-migrate.md), [../../guides/operations.md](../../guides/operations.md) (rollback).

## Known gaps

- Under the release layout `deploy --sha <older sha>` is accepted. The release pipeline checks only that the sha is merged onto the deploy branch, not that it is ahead of `current`. `deploy --help` says a sha behind HEAD is refused: that holds for the legacy layout only. Ticket BRAIN-5137.
- `rollback` flips `current` to `previous` and does not move `previous`, so a second `rollback` does not go back one more release. To go further back, run `deploy --sha <older sha>` (see above) or `deploy --on-host --kind rollback`.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The layout shipped in 0.7 (SMH-112).
