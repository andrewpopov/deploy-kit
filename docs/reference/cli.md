---
kind: reference
summary: "Every deploy-kit subcommand and flag as the arg parser accepts it, with common invocations and the flag-rejection rule"
owner: architect
reviewed: 2026-12-20
---
# CLI reference

`deploy-kit <command> [options]` (bin `src/cli.js`, `npx deploy-kit` in a consumer). The commands that need a config read `.deploy-kit.config.json` from the working directory. Exit codes: [exit-codes.md](exit-codes.md).

## Common invocations

```
npx deploy-kit init              # scaffold config + print scripts block
npx deploy-kit port-guard 3006 towerpower-app   # fail if 3006 is held by a foreign process
npx deploy-kit alert-discord [--webhook-env NAME] [--service NAME]  # convenience alert.command: post to Discord
npx deploy-kit announce-discord [--webhook-env NAME] [--service NAME]  # convenience deliveryEvent.command: post a release announcement
npx deploy-kit run-host-operations --action DEPLOY_PRODUCTION  # claim one allowlisted operations-API request and run this configured deploy
npx deploy-kit run-cairn-operations  # deprecated alias: same as above with the Cairn defaults
npx deploy-kit deploy            # full pipeline
npx deploy-kit deploy --dry-run  # print a complete deterministic command plan; contacts no target
npx deploy-kit deploy --branch feature/demo  # deploy this validated branch once; config is unchanged
npx deploy-kit deploy --sha a1b2c3...        # deploy EXACTLY this commit (full 40-hex SHA, already merged onto the deploy branch)
npx deploy-kit rollback          # code-only: legacy = git reset to the pre-deploy sha, release layout = flip current to previous
npx deploy-kit dashboard         # status + health + git
npx deploy-kit status|health|resources|git
npx deploy-kit start|stop|restart
npx deploy-kit logs [--lines N] [--follow] [--errors]
npx deploy-kit clear-pending-release  # discard a stuck auto-cut pending-release pointer; the release stays merged
```

## Commands

| Command | Flags | Does |
| --- | --- | --- |
| `init` | — | Write a `.deploy-kit.config.json` skeleton (never overwrites) + print the scripts block. |
| `port-guard <port> <pm2-process-name>` | — | Exit 0 if `<port>` is free or held only by `<pm2-process-name>`'s pm2 process tree; exit 1 (naming the PID) if a foreign process holds it, or if neither `lsof` nor `ss` is available (fails closed). Meant to run ON the target as a `preRestartChecks` command — see [port-guard.md](../design/features/port-guard.md). |
| `verify-pins` | `--dir PATH` `--json` `--forbid-github-scope @SCOPE` | Assert that every `github:owner/repo#vX.Y.Z` (and exact `@andrewpopov/*` registry version) dependency is actually **installed** at the version its pin claims. `npm install` does not re-resolve a `github:` tag, so bumping a pin can exit 0 while leaving the old code in `node_modules`. Exits 1 naming each mismatch and the exact re-install command that fixes it. Reports pins whose ref carries no assertable version (`#main`, a commit SHA) rather than silently skipping them. Standalone — reads no `.deploy-kit.config.json`. See [verify-pins.md](../design/features/verify-pins.md). |
| `verify-tunnel-config` | `--dir PATH` `--guard-config PATH` `--json` | Verify Cloudflare ingress ordering, exact services, anchored path regexes, required host routes, forbidden origins, and final fallback against app-owned `deploy-kit.guards.json`. Standalone. |
| `verify-no-secrets` | `--dir PATH` `--guard-config PATH` `--json` | Fail when an app-configured secret-shaped filename is tracked or is untracked and not ignored. Filename guard only; it does not scan contents. Standalone. |
| `clear-pending-release` | `--dir PATH` `--json` | Discard the crash-recovery pointer at `.deploy-kit/pending-release.json` that auto-cut writes after merging a release PR. Prints the version/sha/PR/timestamp it is discarding, then removes the file. Does **not** unpublish, revert, or un-merge that release — it stays merged and released; the next deploy just stops resuming onto that SHA and deploys current HEAD instead, cutting any pending fragments. Idempotent — no pending pointer is a plain success, exit 0. Standalone, and dispatched before config is loaded — it works even when `.deploy-kit.config.json` or the deploy target is broken, which is exactly the situation an operator reaching for this is in. |
| `lock inspect` | `--json` | Print the app lock's owner record (`kind`, `uid`, `user`, `bootId`, `unit`, `invocationId`, `pid`, `pstart`, `sid`, `runId`, `nonce`, `purpose`), age and guard-file state as JSON. Read-only: never creates, renames or removes anything. Needs the deploy config and target access. |
| `hold set` / `hold clear` | `--reason TEXT` `--until ISO` | Write or remove the target's deploy hold `$HOME/.deploy-kit/deploy-kit-<lockId>.hold.json` (`{reason, until, at, epoch}`). One remote script under `setsid` that takes the app lock as a `kind: session` owner, fails fast with `refused lock-held` (exit 1) rather than waiting for a deploy, writes by temp file + rename and releases the lock nonce-matched. Needs `flock(1)` on the target. The hold is enforced only when a controller request reaches `host-run` (`deploy`, `rollback` or `recover` with `--on-host`, common gates in `src/on-host/accept.js`). `deploy` without `--on-host`, `rollback` without it and `run-host-operations` never read the hold, so a nightly downtime deploy that runs one of those ignores it (BRAIN-5136). This holds only for an app without `onHost.required`: with it, `deploy` and `rollback` without `--on-host` are refused (`assertOwnedEntry`, `src/lock.js`), and so is the deploy `run-host-operations` starts. |
| `epoch set <n>` | — | Raise the target's epoch fence (`$HOME/.deploy-kit/.last-epoch`, one integer) under the same locked session. Equal is a no-op; lowering prints `refused epoch-lower` and exits 3; a non-integer is rejected. |
| `epoch clear` | `--reason TEXT` | Remove the target's epoch fence (`.last-epoch`) under the same locked session, after archiving the old value, the reason and the time to `$HOME/.deploy-kit/epoch-cleared/<ts>.json`. Refuses `refused epoch-clear inflight` / `unresolved` (exit 3) while the app has an in-flight or unresolved marker, and `refused lock-held` (exit 1) while its lock is held; no `.last-epoch` is `epoch already clear`. |
| `request cancel <requestId>` | — | Tombstone an unstarted deploy request's reservation (`requests/<id>.json`, state `cancelled`) under the locked session. Allowed when the file is missing and no run with `accepted.json` names the request, or when its holder run ended `aborted-clean` with `effectsClean: true`; otherwise prints `not-cancellable <reason>` and exits 3. Already cancelled is a confirmed exit 0. |
| `target-state --json` | `--request ID` | Read-only, no lock: the live sha (by the host's `physicalLayout`, not the supplied config: `legacy` reads `HEAD`, `releases` the `current` release, `unknown` is null with `liveProblem`), the journal class (`none`, `terminal`, `interrupted`, `corrupt`), the hold with its expiry evaluated, `lastEpoch`, the `unresolved` and `inflight` markers (`{present, requestId, runId, kind}`, `null` when absent, `corrupt: true` with null ids when unreadable: still blocking), the app and host lock owners, and the reservation for `--request`; plus the capability facts the controller's `train deploy check` needs: `linger` (`true`/`false`, or `null` with `lingerProblem` when unreadable), `hostLockDir` (probes the permanent provisioned `hostLock.dir`, never the transient `<key>.lock`: `{path, group, mode, writable, guard: {exists}}` when `hostLock` is configured, `{path, problem}` when the directory is missing or unreadable, `null` when not configured; `writable` is whether this user can create entries there and `guard.exists` the permanent `<key>.lock.guard`), `physicalLayout` (`releases` when the host's `.deploy-kit-layout` marker parses at this kit's version, `legacy` when `projectDir` is a git checkout without it, else `unknown`; read from the host whatever config was supplied, unlike `layout`, which echoes the config), `preflight` (`{ok, problems}`, the on-host preflight's own checks run read-only) and `proofReadable` (`{cgroup, procSessions}`: whether this user can read its `user@UID.service` cgroup tree and another process's `/proc/<pid>/stat` session, the evidence `lock break` needs). Exit 75 when the host cannot be read. |
| `resolve --request ID --reason TEXT` | — | Clear the app's `deploy-kit-<id>.unresolved.json` (written by `host-run` after a request ended in a failure that may have changed production) under the locked session, moving it to `resolved/` next to a resolution record that carries the reason. Until then every later request for the app is refused `app-unresolved`. Exit 3 `not-unresolved` / `request-mismatch <id>`. |
| `lock break` | `--nonce <N> --reason <text> [--host] [--legacy-owner-gone]` | Operator-only. Removes a held lock after proving its owner is gone; run as the owner's uid, in one shell script under the lock's guard flock (needs `flock(1)`). The nonce is re-read under the guard and a mismatch refuses before anything moves. Same boot: a `unit` owner needs `systemctl --user show` to report the recorded `InvocationID`, `inactive`/`failed` and no job, plus `populated 0` in the unit cgroup (a missing cgroup counts only with a run `result.json` carrying that invocation); a `session` owner needs its pid gone (or a different start time) and no process left in its session; a `legacy` owner needs `--legacy-owner-gone`. A different `bootId` is proof on its own. Unreadable evidence refuses. `--host` breaks the host lock. Only the proven owner is renamed to `<lock>.broken.<nonce>.<ts>` and the evidence goes to `$HOME/.deploy-kit/lock-breaks/<ts>-<nonce>.json`. Prints the proof; exit 0 broken, 3 refused. The attempt stays `unknown` until an explicit assessment. |
| `alert-discord` | `--webhook-env NAME` `--service NAME` | Convenience `alert.command`: read bounded monitor alert JSON on stdin and POST a length-safe message to Discord (env var `NAME`, default `DISCORD_ALERT_WEBHOOK`). Invalid/empty input exits 0 so a poison batch cannot retry forever; an unset webhook or failed POST remains non-zero. Opt-in — the monitor stays policy-free. |
| `announce-discord` | `--webhook-env NAME` `--service NAME` | Convenience `deliveryEvent.command`: read the post-deploy delivery event on stdin, POST a release announcement to a Discord webhook (env var `NAME`, default `DISCORD_RELEASE_WEBHOOK`). Always exits 0 — an unset env var, malformed stdin, or a failed/timed-out POST is a clear stderr warning, never a failure, since a broken announcement must never fail an already-succeeded deploy. Opt-in — deploy/release stay policy-free. |
| `run-host-operations` | `--action NAME` `--api-url-env ENV` `--api-key-env ENV` | Host-agent command. Requires a base URL and a narrowly scoped API key, read from the env vars named by `--api-url-env`/`--api-key-env` (default `HOST_OPERATIONS_API_URL` / `HOST_OPERATIONS_API_KEY`). Claims at most one request matching `--action`, runs this checkout's existing configured deploy pipeline, and completes the short-lived lease with a redacted result. It never executes a command, host, or path supplied by the operations API. Example: a Cairn-hosted operations API polling for `DEPLOY_CAIRN_PRODUCTION` requests would run `deploy-kit run-host-operations --action DEPLOY_CAIRN_PRODUCTION --api-url-env CAIRN_OPERATIONS_API_URL --api-key-env CAIRN_OPERATIONS_API_KEY`. |
| `run-cairn-operations` | — | **Deprecated** alias for `run-host-operations` with the old fixed defaults (action `DEPLOY_CAIRN_PRODUCTION`, env vars `CAIRN_OPERATIONS_API_URL` / `CAIRN_OPERATIONS_API_KEY`). Kept for existing Cairn consumers; new integrations should use `run-host-operations` directly. |
| `deploy` | `--skip-build` `--skip-deps` `--force-install` `--skip-migrate` `--skip-pin-check` `--no-stash` `--dry-run` `--steal-lock` `--no-lock` `--branch NAME` `--sha SHA` `--no-auto-cut` `--on-host` `--kind` `--request` `--epoch` `--not-after` `--expect-reservation` `--run-id` | Run the full pipeline. `--on-host` runs it ON the host in a transient systemd user unit so it survives this session's death; see [on-host-deploys.md](../design/features/on-host-deploys.md). The five request flags (`--kind`, `--request`, `--epoch`, `--not-after`, `--expect-reservation`) and `--run-id` apply only with `--on-host`; `--run-id` without it is refused. `--branch` selects a validated git branch for this invocation without changing config. `--sha` deploys EXACTLY that commit: a full, unabbreviated 40-char lowercase hex SHA-1 that must already be merged onto the deploy branch (fails closed otherwise, naming both SHAs). Under the **legacy layout** a sha behind the target's current HEAD is refused (`target HEAD ... is NOT an ancestor`). Under the **release layout** the pipeline checks only that the sha is merged onto the deploy branch, so a sha behind `current` is accepted and deploys the older commit as a new release. `deploy --on-host` refuses it (`not-forward`). With `requireVerifiedRef` the commit must also be a tested release, in both layouts: the tip of that ref, or a commit in it with a `release-*` tag on the remote. `--sha` is mutually exclusive with `--branch`, and is rejected whenever a release-kit config is present and auto-cut is not disabled, whether or not there is anything to cut; pass `--no-auto-cut` with `--sha`. Under the release layout `--no-stash` is rejected (nothing to stash). `--skip-pin-check` disables the post-install pin check: an escape hatch for a target you cannot fix now, not a way to make a red deploy green. `--force-install` runs the install hook even when the install fingerprint matches. |
| `rollback` | `--skip-build` `--skip-deps` `--dry-run` `--steal-lock` `--no-lock` `--on-host` `--to SHA` `--kind` `--request` `--epoch` `--not-after` `--expect-reservation` `--run-id` | Code-only rollback; data is never restored. **Legacy layout:** `git reset --hard` to the sha recorded before the last deploy (`$HOME/.deploy-kit/deploy-kit-<id>.prev-sha`), reinstall, rebuild, restart, health-gate. **Release layout:** flip `current` to `previous` (already built) and restart; `--skip-build` and `--skip-deps` are rejected there. It does not accept `--skip-migrate` or `--no-stash`. `--to` and the request flags apply only with `--on-host`: the controller-driven rollback refuses unless `previous` is the `--to` release and the current release never migrated. Details: [operations.md](../guides/operations.md#rollback). |
| `recover` | `--on-host` `--parent-run ID` `--kind` `--request` `--epoch` `--not-after` `--expect-reservation` `--run-id` | Settle the interrupted on-host deploy `--parent-run` left: runs only the journal recovery. See [on-host-deploys.md](../design/features/on-host-deploys.md). |
| `layout migrate` | `--to releases\|legacy` `--dry-run` | Convert the host between the legacy checkout and the release layout, under both locks, with a step journal. Moves, never copies. Prints `{direction, sha, steps, verified}` as JSON. See [layout-migrate.md](../design/features/layout-migrate.md). |
| `on-host-status <run-id>` | `--request ID` `--json` (required) | Read-only: classify an `--on-host` run on the host (`absent`, `staged`, `claimed`, `refused`, `accepted-running`, `terminal`, `unknown`). Fails closed on an invalid record. Exit 75 when the host cannot be read. |
| `host-run <runDir>` | — | Internal: the host side of `deploy --on-host`, started by the transient systemd unit. Takes one positional run directory, loads no config and prints no banner. Do not run it by hand. |
| `help` | — | Print the usage text. `deploy-kit`, `--help` and `-h` do the same. |
| `artifact` | `--json` | Print the installed kit's identity: version and tarball sha256 from `ARTIFACT.json`, with `verified: true` only when the sha256 of the kept `ARTIFACT.tgz` equals it (else `verified: false` and a `problem`), or `source: "unpinned"`. |
| `attach <run-id>` | — | Follow an `--on-host` run (log stream, then the host's own records) from the local receipts file `~/.deploy-kit/on-host-runs.jsonl`. Exit `0` succeeded, `1` failed, `70` outcome unknown, `75` transport lost. Reads `.deploy-kit.config.json` only for its `ssh` options. See [on-host-deploys.md](../design/features/on-host-deploys.md). |
| `monitor` | `--steal-lock` `--no-lock` `--local` | Run the `monitor` checks, alert on transitions, exit `0`/`1`/`2`. For a cron. `--local` (Since 0.19) forces `mode:'local'` for this run. |
| `status` / `health` / `resources` / `git` / `dashboard` | — | Read-only target inspection. Exits `1` if the underlying command(s) didn't actually run (e.g. the SSH connection failed) — `dashboard` exits `1` if any of `status`/`health`/`git` does. |
| `start` / `stop` / `restart` | — | PM2 lifecycle over `appNames`. Take **no** flags — including no `--dry-run`; these always run for real, and passing any flag (e.g. a typo'd `--dry-run`) is rejected rather than silently ignored. |
| `logs` | `--lines N` `--follow` `--errors` | Tail PM2 logs for `appNames`. |

The `deploy` and `rollback` dry run (`--dry-run`) prints the complete deterministic command stream and executes nothing, locally or remotely. Release-layout captured values are symbolic and internally consistent, so every phase can be reviewed. Config validation stays real. See [release-layout.md](../design/features/release-layout.md). `--dry-run` is rejected by `start`, `stop`, `restart` and every other command that does not list it.

## Flag rules

Every command rejects a flag it does not consume — the Flags column above is the
enforced set (`src/cli.js` `COMMAND_FLAGS`, matched against every command except
`port-guard`, which does its own positional-arg parsing and rejects any `-`-prefixed
argument directly), not just a suggestion. Passing an unsupported flag (a typo, or a
flag from a different command) exits `1` naming the offending flag(s) and what the
command actually supports, instead of parsing fine and silently doing nothing with it.

Flag set per command (`COMMAND_FLAGS` in `src/cli.js`):

| Command | Flags it consumes |
| --- | --- |
| `init`, `status`, `health`, `dashboard`, `resources`, `git`, `start`, `stop`, `restart`, `run-cairn-operations` | none |
| `alert-discord`, `announce-discord` | `--webhook-env` `--service` |
| `run-host-operations` | `--action` `--api-url-env` `--api-key-env` |
| `verify-pins` | `--dir` `--json` `--forbid-github-scope` |
| `verify-tunnel-config`, `verify-no-secrets` | `--dir` `--guard-config` `--json` |
| `clear-pending-release` | `--dir` `--json` |
| `deploy` | `--skip-build` `--skip-deps` `--force-install` `--skip-migrate` `--skip-pin-check` `--no-stash` `--dry-run` `--steal-lock` `--no-lock` `--branch` `--no-auto-cut` `--sha` `--on-host` `--kind` `--request` `--epoch` `--not-after` `--expect-reservation` `--run-id` |
| `rollback` | `--skip-build` `--skip-deps` `--dry-run` `--steal-lock` `--no-lock` `--on-host` `--to` `--kind` `--request` `--epoch` `--not-after` `--expect-reservation` `--run-id` |
| `recover` | `--on-host` `--parent-run` `--kind` `--request` `--epoch` `--not-after` `--expect-reservation` `--run-id` |
| `monitor` | `--steal-lock` `--no-lock` `--local` |
| `logs` | `--lines` (default 50) `--follow` `--errors` |

`port-guard`, `artifact`, `host-run`, `attach`, `on-host-status`, `lock`, `layout` and the target-state commands (`hold`, `epoch`, `request`, `resolve`, `target-state`) parse their own arguments.

## Auto-cut output and failed cuts

**Auto-cut output.** When `deploy` cuts a release first (auto-cut), the release
`git commit` and `git push` stream their output live to stderr, so a long pre-commit
or pre-push gate is visible as it runs and has no size limit. Other local commands are
captured with a 64 MB buffer. A failed command's error names the command, then the
error code, signal or exit status (for example `code=ENOBUFS`), its stderr, and the
last 4000 characters of its captured stdout. Streamed commands print their own output
live instead, so their error carries only the code and exit status.

**A failed cut.** If the release-cut push is rejected (usually the repository's
pre-push gate; run through a lane broker, its output is in the lane log rather than
above), or anything else fails between creating the cut branch and the merge, the
error says so first: nothing was released or deployed, and whether the controller
checkout is back on the deploy branch with the local `release/cut-*` branch deleted
(it reports any step that failed instead of claiming it). A dropped SSH connection
is called out as such. Fix the gate failure, or just re-run `deploy-kit deploy` if it
was a flaky or load-dependent test. Failures after the branch was pushed (PR create,
merge poll) say the branch, and possibly a PR, may still exist on the remote. Under
the release layout, a failure in preflight, materialize, install, build or validate
also logs that no change was made to the live release and it is safe to re-run.

## Programmatic use

See [api.md](api.md).

## How we got here

- 2026-12-20: replaces the README CLI table, usage block and auto-cut output notes (BRAIN-5082, BRAIN-5105). Added the rows the README lacked (`layout migrate`, `on-host-status`, `host-run`, `help`) and the `--on-host` request flags. The `--sha` forward-only rule is corrected to the legacy layout (BRAIN-5137).
- 2026-12-28: `--sha` under `requireVerifiedRef` needs a tested release (BRAIN-5137).
