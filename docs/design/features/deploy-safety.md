---
kind: design
summary: "The safety guarantees of a legacy in-place deploy: rollback pointer gate, backup before migrate, db-bound pause, locking, ssh timeouts and the health gate"
owner: architect
reviewed: 2026-12-20
---
# Deploy safety behavior

## What it does

The safety guarantees the legacy in-place pipeline gives every consumer, and the locking and timeout rules both pipelines share.

## How it works

- **Rollback pointer gate** — before fetch/pull touch anything, the legacy
  (non-release-layout) deploy reads HEAD independently and compares it to the
  pre-pull SHA it just recorded, aborting if they disagree — not merely
  checking that the recorded value LOOKS like a SHA. An unborn branch / a brand-new
  repo with no commits yet (HEAD undeterminable) is treated as a legitimate
  first deploy, not a recording failure — there is genuinely nothing to roll
  back to yet, so nothing is gated; `deploy-kit rollback` reports that
  honestly if it's ever run before a first successful deploy. Accepts both
  git object-hash formats (40-char SHA-1, 64-char SHA-256). The release layout
  is unaffected (its rollback is a symlink flip, not this pointer).
- **Backup before migrate** — a failed `hooks.backup` aborts before any schema change.
- **SQLite-lock release** — `dbBoundApps` are `pm2 stop`ped before migrate and
  restarted on any post-stop failure, so a crashed migration/build never leaves
  them down.
- **`--ff-only` pull** and **tracked-only stash** (never sweeps untracked
  `.ssh`/`.cloudflared` into a stash); the deploy-kit stash is dropped after a
  successful pull so stashes don't pile up.
- **Concurrent-deploy lock** — an atomic `mkdir` lock under `$HOME/.deploy-kit/`
  on the target (created mode `700`) stops two deploys of the same target from
  interleaving pm2 stop/start + git pulls. A lock older than
  `stepTimeoutSeconds * 4` (~2h with the default `stepTimeoutSeconds`) is
  considered stale and is taken over automatically on the next run, with a
  logged `stale lock … taking it over` line — no manual step required; within
  that window, `--steal-lock` forces past it. Lock and rollback (`prev-sha`)
  state used to live under `/tmp`, which is world-writable and wiped on
  reboot; an existing `/tmp` `prev-sha` is migrated forward automatically the
  first time a lock is acquired after upgrading. If you scripted around the
  old `/tmp/deploy-kit-<id>.lock` / `.prev-sha` paths, update those scripts.
- **ssh timeouts** — `ConnectTimeout`/`ServerAlive*` so a wedged route fails fast
  instead of hanging the pipeline with apps paused.
- **Health-gate** — polls `http://localhost:<port><healthPath>` (plus any
  `healthChecks`) and fails the deploy if it never returns 200.

Pair this with [`@andrewpopov/db-backup`](https://github.com/andrewpopov/db-backup)
for the backup hook.

## Rules

- F1. A failed `hooks.backup` aborts before any schema change. Guard: `src/__tests__/deploy-kit.test.ts`.
- F2. `dbBoundApps` are stopped before migrate and resumed on any later failure. Guard: `src/__tests__/dbbound-pause-verify.test.ts`.
- F3. The legacy deploy aborts when HEAD does not equal the rollback pointer it just recorded. Guard: `src/__tests__/deploy-kit.test.ts`.
- F4. A lock older than `stepTimeoutSeconds * 4` (7200 seconds by default) is taken over; inside that window `--steal-lock` forces past it. Guard: `src/__tests__/lock.test.ts`.
- F5. The deploy is healthy only when `http://localhost:<port><healthPath>` and every `healthChecks` endpoint return 200. Guard: `src/__tests__/deploy-kit.test.ts`.

## Where it lives

- Legacy pipeline: `src/deploy.js`. Lock, state directory and `prev-sha`: `src/lock.js`. ssh hardening: `src/exec.js` (`sshHardeningArgs`). Health polling: `waitForHealth` in `src/deploy.js`.

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The lock and the pointer moved from `/tmp` to `$HOME/.deploy-kit/` in 0.15.0 (PKG-82).
