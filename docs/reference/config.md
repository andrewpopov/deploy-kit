---
kind: reference
summary: "Every .deploy-kit.config.json key: type, default, applicable mode and meaning, plus validation rules and the environment variables deploy-kit reads"
owner: architect
reviewed: 2026-12-20
---
# Config reference

deploy-kit reads `.deploy-kit.config.json` from the working directory (`CONFIG_FILENAME` in `src/config.js`). A missing file means defaults only. `deploy-kit init` writes a starter file and never overwrites one. The defaults below are `DEFAULT_CONFIG` in `src/config.js`; `KEY_TYPES`, `validateConfig` and the `*_TYPES` tables there are the validator. A deploy ships the config of the commit it deploys: [config-from-commit.md](../design/features/config-from-commit.md).

## Example

```json
{
  "host": "youruser@your-tailscale-host",
  "projectDir": "/srv/yourapp",
  "mode": "ssh",
  "appNames": ["yourapp-app", "yourapp-worker"],
  "dbBoundApps": ["yourapp-app", "yourapp-worker"],
  "tunnelName": "yourapp-tunnel",
  "port": 3000,
  "healthPath": "/api/health",
  "hooks": {
    "install": "npm ci --prefer-offline || npm ci || npm install",
    "backup": "npx db-backup backup --prod --allow-missing",
    "migrate": "npm run db:migrate:prod",
    "build": "npm run build"
  }
}
```

More examples: [../guides/config-examples.md](../guides/config-examples.md).

## Validation

The `.deploy-kit.config.json` holding your real host/paths lives in each
**consumer** repo, never in this package. The config is validated on load —
unknown keys, wrong types, a bad `mode`, or a removed key (e.g.
`ensureTunnelOnDeploy`) fail with a clear error instead of a silent no-op.
This includes NESTED keys, not just top-level ones — a typo like
`hooks.migarte` is rejected by name at load, the same as a top-level typo,
instead of silently validating fine and leaving `hooks.migrate` at its
default. Covers `hooks`, `health`, `ssh`, `layout`, `deliveryEvent`, and every
`monitor` sub-block (`disk`/`backup`/`restartStorm`/`alert`, on top of
`monitor` itself). The one deliberate exception: `healthHeaders` and a public
probe's `headers` are raw HTTP-header maps — the "key" there is a header name
the operator chooses, not a fixed config field, so those stay open to any key.

## Keys

Mode column: `ssh` applies only when `mode` is `ssh`, `local` only when `mode` is `local`, `release` only under `layout.type: "releases"`, `both` always. A dotted name is a nested key (`hooks.build` is `hooks: { "build": ... }`). Since is the release that introduced the key.

| Key | Type | Default | Mode | Since | Notes |
| --- | --- | --- | --- | --- | --- |
| `host` | `string \| null` | `null` | ssh | 0.1 | `user@host`; required for `mode:'ssh'`. |
| `projectDir` | `string \| null` | `null` | both | 0.1 | Absolute path on the target; `cd`-ed into per step. |
| `mode` | `'ssh' \| 'local'` | `'ssh'` | — | 0.1 | `ssh` = deploy from laptop; `local` = script runs on the box. |
| `remote` | `string` | `'origin'` | both | 0.1 | Git remote to fetch/pull. |
| `branch` | `string \| null` | `null` | both | 0.1 | `null` → resolve `origin/HEAD`, fall back to `master`. `deploy --branch NAME` overrides this value for one invocation. |
| `appNames` | `string[]` | `[]` | both | 0.1 | PM2 apps to (re)start; the first is the health-gated web app. |
| `dbBoundApps` | `string[]` | `[]` | both | 0.1 | Apps stopped before migrate to release a SQLite lock; resumed on any failure. |
| `tunnelName` | `string \| null` | `null` | both | 0.1 | cloudflared PM2 process name — ops-verb display only (use `ensureApps` to keep it up). |
| `ensureApps` | `string[]` | `[]` | both | 0.4 | Auxiliary PM2 procs ensured up (tolerant) AFTER the app restart. A failure never fails the deploy. |
| `preDeployChecks` | `{name,command}[]` | `[]` | both | 0.4 | Gates run BEFORE anything is touched; non-zero aborts with nothing changed. Legacy layout, 0.38: when the sha is known before auto-cut (`--sha` or the `requireVerifiedRef` tip) each check runs with `DEPLOY_KIT_SHA` exported, and that sha is what ships. |
| `preMigrationChecks` | `{name,command}[]` | `[]` | both | 0.21 | Gates run after candidate preparation but before `dbBoundApps` are stopped. Use for a migration rehearsal against a disposable current-data copy; non-zero aborts before the disruptive window. Skipped with `--skip-migrate`. |
| `postDeployChecks` | `{name,command,onFailure?}[]` | `[]` | both | 0.8 | Gates run after restart and health succeeds. Release layouts require `onFailure: 'rollback' \| 'remain-active' \| 'manual'` for every check; see [post-deploy-failure-policy.md](../design/features/post-deploy-failure-policy.md). Legacy layouts retain their historical remain-active behavior. |
| `preRestartChecks` | `{name,command}[]` | `[]` | both | 0.10 | Gates run IMMEDIATELY BEFORE the app restart (after build, with `dbBoundApps` still paused; after the release-layout flip). A failure resumes any paused apps (legacy deploy) or runs phase recovery (release-layout deploy) before aborting. Also gates `rollback`'s restart, for both layouts — under the release layout, `current` is flipped to the rollback target BEFORE this check runs, so a failure here flips `current` back and re-verifies the original release before aborting; it never leaves the symlink pointing somewhere the running process disagrees with. If the flip-BACK itself also fails, PM2 is deliberately left untouched and the error escalates to `MANUAL RECOVERY REQUIRED` — restarting against an unconfirmed `current` could activate the very release the recovery was trying to move away from, which is worse than doing nothing. Use for a check against the freshly-built/flipped candidate right before it takes traffic — e.g. `port-guard` ([port-guard.md](../design/features/port-guard.md)). |
| `ecosystemFile` | `string \| null` | `null` | both | 0.3 | PM2 ecosystem file (rel. to `projectDir`). Enables first-deploy-safe `pm2 start … --only … --update-env \|\| pm2 restart … --update-env`; each deploy refreshes process env from the ecosystem file. |
| `port` | `number` | `3000` | both | 0.1 | Health-probe port (`http://localhost:<port>`). |
| `healthPath` | `string` | `'/api/health'` | both | 0.1 | Health-probe path. |
| `healthHeaders` | `Record<string,string>` | `{}` | both | 0.3.1 | Extra probe headers, e.g. `{"X-Forwarded-Proto":"https"}` behind a TLS proxy. |
| `healthChecks` | `{port?,path?,headers?}[]` | `[]` | both | 0.5 | Extra endpoints to gate (app+worker fleets). Omitted fields fall back to the scalars. |
| `health.attempts` | `number` | `30` | both | 0.1 | Health-poll attempts per endpoint. |
| `health.delaySeconds` | `number` | `2` | both | 0.1 | Delay between health polls. |
| `ssh.connectTimeout` | `number \| null` | `10` | ssh | 0.5 | `-o ConnectTimeout`; `null` omits. |
| `ssh.serverAliveInterval` | `number \| null` | `15` | ssh | 0.5 | `-o ServerAliveInterval`; `null` omits. |
| `ssh.serverAliveCountMax` | `number \| null` | `3` | ssh | 0.5 | `-o ServerAliveCountMax`; `null` omits. |
| `ssh.options` | `string[]` | `[]` | ssh | 0.5 | Extra raw `-o Key=Value` flags. Placed BEFORE `ssh.strictHostKeyChecking`/`ssh.batchMode` on the command line so a `Key=Value` you set here wins: OpenSSH uses the *first* value it sees for a repeated `-o`, so an override must precede deploy-kit's own default of the same key. |
| `ssh.strictHostKeyChecking` | `string \| null` | `'accept-new'` | ssh | 0.15 | `-o StrictHostKeyChecking`; `null` omits. Pins a first-seen host key without an interactive prompt. |
| `ssh.batchMode` | `string \| null` | `'yes'` | ssh | 0.15 | `-o BatchMode`; `null` omits. Turns any remaining ssh prompt into a fast failure instead of hanging an unattended deploy. |
| `stepTimeoutSeconds` | `number \| null` | `1800` | both | 0.5 | Per-command wall-clock timeout; explicit `null` = no limit. |
| `lock` | `boolean` | `true` | both | 0.5 | Take an atomic target lock so concurrent deploys can't interleave. |
| `transitionAuthority` | `{ command, scope, timeoutSeconds? } \| null` | `null` | release | 0.32 | Opt-in trusted operator command that authorizes release-layout v1 transitions; `scope` is an opaque host-owned string, `timeoutSeconds` an integer 1..300 (default 30). `null` = off. See [transition-authority.md](../design/features/transition-authority.md). |
| `localShell` | `string \| null` | `null` | local | 0.29 | Absolute path of the shell `mode:'local'` commands run under (default `sh`). `deploy --on-host` sets it to the ssh login shell captured from the host, so hooks run under the shell they would over ssh. |
| `onHost.env` | `string[]` | `[]` | ssh | 0.29 | `deploy --on-host` only: names of environment variables to capture from the host's ssh environment and forward to the unit. Names must match `^[A-Z_][A-Z0-9_]*$`; `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `PM2_HOME`, `XDG_RUNTIME_DIR`, `NODE_OPTIONS` and `INVOCATION_ID` are refused (deploy-kit sets them itself). |
| `onHost.required` | `boolean` | `false` | ssh | 0.33 | `true` opts the app out of automatic lock takeover: a held lock (stale by age or not) is never taken over and `--steal-lock` is refused; the contender fails with `refused lock-held` plus the owner record. Production `deploy` and `rollback` run only as `--on-host` requests under owned locks: without `--on-host`, with `--no-lock` or `--steal-lock`, or by calling the pipeline without an owned-lock handle, they are refused naming the on-host command. Apps that do not opt in run the unguarded v0.32.0 lock scripts, byte for byte. Requires `flock(1)` (util-linux) on the target. Inspect with `deploy-kit lock inspect --json`. |
| `hostLock` | `{ dir, key }` | `null` | ssh | 0.33 | Opt-in lock shared by every app on one host, at `<dir>/<key>.lock` with its own `.guard` (`dir` an absolute path, `key` one filename token). `acquireOwnedLocks` takes it before the app lock, waits for it until a caller-given `notAfter` and then refuses `late`; it follows the same owner-record and no-takeover rules as the app lock. Not wired into `deploy` yet. |
| `buildBeforeMigrate` | `boolean` | `false` | both | 0.2 | Build while apps are UP (paused window = just migration). |
| `verifyPins` | `boolean` | `true` | both | 0.17 | Abort the deploy when the target's installed packages disagree with what its `package.json` pins. Runs on the target right after install, before backup/migrate/build/restart, so a stale install costs a deploy rather than an outage. Neither `npm install` nor `npm ci` re-resolves a changed `github:owner/repo#ref` (verified against npm 11.9.0), so without this a dependency the manifest says was replaced ships silently. Escape hatch: `--skip-pin-check`. |
| `forbidGithubScope` | `string \| null` | `null` | both | 0.41 | A GitHub owner or scope such as `@andrewpopov`. `verify-pins` then fails any `github:<owner>/...` or `<owner>/...#ref` dependency. `null` is off. The `--forbid-github-scope` flag overrides it. |
| `skipUnchangedInstall` | `boolean` | `true` | both | 0.40.0 | After a successful install, record a fingerprint (lockfiles and `.npmrc` in the root, the tracked ones in subfolders, `installFingerprintFiles`, `node --version`, `uname -sm`, the `npm`/`pnpm`/`yarn`/`bun` versions that exist, the `hooks.install` string) in `node_modules/.deploy-kit-install-fingerprint`. A later deploy whose fingerprint matches and whose `node_modules` exists skips `hooks.install` (the timing table shows `install  0.0s (unchanged)`); `hooks.generate` and `verifyPins` still run. Legacy layout: the in-place `node_modules` is kept. Releases layout: the current release's `node_modules` is copied into the candidate with `cp -a --reflink=auto` (a copy-on-write clone where the filesystem has it, a plain copy otherwise; never hardlinks, because a generate or build step that writes into `node_modules` would corrupt the live release), and so is the `node_modules` beside each tracked `package.json` in a subfolder when the candidate has nothing at that path; if reading that list or a copy fails, the copies are removed and `hooks.install` runs. The marker is cleared before an install starts and written only after it succeeds, so a failed or interrupted install never leaves a marker; an unreadable fingerprint (no `node`, no `sha256sum`/`shasum`, or a failed `git ls-files`) installs. `false` always installs and records nothing. Escape hatch for one run: `deploy --force-install`. |
| `installFingerprintFiles` | `string[]` | `[]` | both | 0.40.0 | Extra repo-relative files or globs hashed into the install fingerprint, for workspace manifests the install reads (`packages/*/package.json`). Letters, digits and `_@./*-` only, no `..`. The root `package.json` is deliberately not hashed by default: a version bump changes it every release and `npm ci` already fails on a lockfile that disagrees. |
| `requireVerifiedRef` | `string \| null` | `null` | both | 0.31 | Only ever deploy a commit the merge train's full suite verified in this ref (normally `green`). A plain deploy ships the ref's tip instead of `branch`; `--sha` ships only that tip or a commit contained in the ref that has a `release-*` tag on the remote (the train's proof of a passed release test), and aborts otherwise, also when the tags cannot be read; `--branch` is refused. A repo whose ref moves without release tags can name only the tip, and there a plain deploy during which the ref moves is refused: run it again. `--dry-run` plans the commands and does not check the tags. Enforced by the legacy and release layouts and by `deploy --on-host`; rollback is unchanged. A missing ref aborts before anything is touched. Config error with `autoCut`, a bad ref name, or a value equal to `branch`. No override flag. |
| `hooks.install` | `string` | `npm ci --prefer-offline \|\| npm ci \|\| npm install` | both | 0.1 | Dependency install; offline-first so a GitHub outage can't break a no-dep-change deploy. |
| `hooks.generate` | `string \| null` | `null` | both | 0.18 | Codegen that writes into `node_modules` (e.g. `npx prisma generate`). Runs unconditionally right after install, before build. Keep this OUT of `hooks.build`: a build tool's own cache (Nx/Turbo) can replay a cache hit and skip the build command entirely, silently skipping a generator baked into it while `npm ci` has already wiped what it was supposed to regenerate. `null` = skip. |
| `hooks.backup` | `string \| null` | `null` | both | 0.1 | Pre-migration backup **gate** — a failure aborts before any schema change, and the tail (last 40 lines) of the hook's stderr and stdout is printed to the deploy log first (Discord webhook URLs redacted); the same applies to the `hooks.pendingMigrations` probe. Preferred output contract: JSON on stdout with a top-level `backupId` (db-backup >= 0.18.0 emits this). Legacy fallbacks remain supported: `id`, `created.fullPath`, `created.fileName`, or a safe final-line id/path. The parsed id is correlated to `deliveryEvent` as a leaf-only `backupReference`; if nothing parses, deploy-kit logs a loud warning (restore correlation unavailable) but never fails the deploy over it. |
| `hooks.migrate` | `string \| null` | `null` | both | 0.1 | Migration command; runs with `dbBoundApps` paused. |
| `hooks.pendingMigrations` | `string \| null` | `null` | release | 0.30 | Read-only probe that lets a no-op migration skip `hooks.migrate`, so a later failure rolls code back without a DB restore. Runs in the candidate release after the backup, with writers stopped, right before `migrate`. Exit `0` and a last non-empty stdout line that is exactly a base-10 integer (the pending count); only a count of exactly `0` skips `migrate`. Anything else runs it as usual (unconfigured: an invalid or failing probe falls back to `migrate`; with `transitionAuthority` configured, a non-zero exit is a protected hook-running failure handled as manual recovery, with no stopped auto-recovery). Ignored under the legacy layout (`loadConfig` warns); skipped with `--skip-migrate`. Must be a non-empty command. See [pending-migrations-skip.md](../design/features/pending-migrations-skip.md). |
| `hooks.migrationsExclusive` | `boolean` | `false` | release | 0.33 | Declares exclusive migration ownership and, together with `hooks.pendingMigrations` and `hooks.migrate`, turns on probe-first. Nothing else may migrate this database between the probe and the flip. See [pending-migrations-skip.md](../design/features/pending-migrations-skip.md). |
| `hooks.build` | `string \| null` | `null` | both | 0.1 | Build command. |
| `hooks.restart` | `string \| null` | `null` | both | 0.3 | Override the app (re)start command. `null` → the `ecosystemFile`-aware start-or-restart idiom. Release-layout deploy, rollback and recovery all use this command. A custom command must exit successfully before activation can be verified; a healthy existing process cannot override a rejected custom command. |
| `hooks.restore` | `string \| null` | `null` | both | 0.7 | Restore the pre-migration DB backup during release-layout recovery, running inside the validated rollback-target release (gets `DEPLOY_KIT_BACKUP_ID`). Relative hook paths resolve there. `null` = no auto-restore. |
| `layout` | `{type:'releases',…} \| null` | `null` | both | 0.7 | Opt-in artifact-first release layout; see [release-layout.md](../design/features/release-layout.md). `null` = legacy in-place deploy. |
| `layout.keepReleases` | `number` | `4` | both | 0.7 | Releases retained when pruning (≥1). |
| `layout.sharedPaths` | `string[]` | `[]` | both | 0.7 | Relative paths symlinked from `shared/` into every release (dirs, `.env`, uploads — never `node_modules` or a bare SQLite file). Validated relative + non-overlapping. |
| `layout.releaseChecks` | `{name,command}[]` | `[]` | both | 0.7 | Commands run INSIDE the candidate release before activation (prisma client loads, entrypoint present). Non-zero quarantines the candidate. |
| `layout.effects` | `{step: 'candidate'\|'read-only'\|'live'}` | `{}` | release | 0.33 | Declares what a user hook may touch: `install`, `generate`, `build`, `releaseChecks`, `preMigrationChecks`. An undeclared hook is `live`. A failed deploy whose executed steps are all `staging`/`candidate`/`read-only` is `aborted-clean` (`effectsClean: true`); any `live` step makes it `effectsClean: false` and leaves the app unresolved. Built-in step classes are fixed in `src/effects.js`. |
| `layout.runningShaCommand` | `string \| null` | `null` | both | 0.7 | Returns the SHA the live app reports; asserted == deployed SHA post-flip. |
| `monitor` | `{…} \| null` | `null` | both | 0.8 | Opt-in fleet monitoring + alerting; see [monitoring.md](../design/features/monitoring.md). `null` = disabled. |
| `monitor.alert` | `{command, run?}` | — | both | 0.8 | Required. Policy-free sink; gets the batched alert JSON on stdin. `run`: `controller` (default) or `target`. |
| `monitor.publicProbes` | `{id,url,…}[]` | `[]` | both | 0.8 | External endpoint probes (unique `id`, https url). Proves DNS+ingress+TLS+routing. |
| `monitor.publicProbes[].expectStatus` | `number \| number[]` | `200` | both | 0.8 | Expected `curl` HTTP status code, or a list of acceptable codes; anything else is `crit`. Shape-validated. |
| `monitor.publicProbes[].expectBodyIncludes` | `string` | — | both | 0.8 | The probe body must contain this substring, checked with JS `String#includes`; else `crit`. Shape-validated. |
| `monitor.publicProbes[].maxTimeSeconds` | `number` | `min(checkTimeoutSeconds - 1, 10)`, floor `2` | both | 0.8 | Per-probe `curl --max-time` override. Shape-validated. |
| `monitor.checks` | `{id,command,level?}[]` | `[]` | both | 0.8 | App-supplied checks; non-zero exit ⇒ alert at `level` (static severity). |
| `monitor.disk` | `object` | off | both | 0.8 | Built-in disk check (omit the key to skip it). Rows below. |
| `monitor.backup` | `object` | off | both | 0.8 | Built-in backup-age check (omit the key to skip it). Rows below. |
| `monitor.restartStorm` | `object` | off | both | 0.8 | Built-in PM2 restart-storm check (omit the key to skip it). Rows below. |
| `monitor.tunnel` | `object` | off | both | 0.8 | Built-in tunnel check (omit the key to skip it). |
| `monitor.failAfterRuns` | `number` | `2` | both | 0.8 | Cross-run debounce: consecutive failing runs before an alert. |
| `monitor.recoverAfterRuns` | `number` | `2` | both | 0.8 | Cross-run debounce: consecutive passing runs before a recovery. |
| `monitor.reAlertAfterMinutes` | `number \| { warn?: number, crit?: number }` | `0` | both | 0.8 | Re-fire a still-failing alert after N minutes (0 = quiet). A number applies to warn and crit alike; an object sets each level separately (e.g. `{ "warn": 360, "crit": 60 }`), and a missing level is quiet. |
| `monitor.stateFile` | `string` | `<dir>/.deploy-kit-monitor-state.json` | both | 0.8 | Abs path to monitor state — a STABLE dir, never under `releases/`. |
| `monitor.checkTimeoutSeconds` | `number` | `20` | both | 0.8 | Per-check wall-clock bound. |
| `deliveryEvent` | `{command} \| null` | `null` | both | 0.9 | Opt-in post-health delivery event; see [discord-sinks.md](../design/features/discord-sinks.md). `null` = skip. `command` is the only valid key — a typo (e.g. `comand`) is now rejected at config load instead of silently no-op'ing the feature. |
| `deliveryEvent.command` | `string` | — | both | 0.9 | Shell command run on the target; receives structured deployment JSON (`event`, `status`, `branch`, `revision`, `deployedAt`, `failedCheck?`, `activeRevision?`, `activeRelease?`, `recovery?`, `backupReference?`) on **stdin**. Events cover success and release-layout post-check recovery. A sink failure is warned and recorded but never changes recovery policy. In the release layout, the command also gets `DEPLOY_KIT_SHARED_DIR`. |
| `autoCut` | `{manifestFiles?, notePaths?} \| false \| null` | `null` | both | 0.24 | Opt-in auto-cut before deploying; needs a `release-kit.config.js` or `.cjs`. `false` always wins over a present release-kit config. See [auto-cut.md](../design/features/auto-cut.md). |
| `autoCut.manifestFiles` | `string[]` | `['package.json', 'package-lock.json']` | both | 0.24 | Files allowed to advance in the post-cut diff. |
| `autoCut.notePaths` | `string[]` | the release-kit `notesDir` | both | 0.24 | Relative paths or directories the cut may write release notes into. The release-kit `notesDir` does not cover a `changelogTarget` file outside it. |
| `layout.type` | `'releases'` | — | both | 0.7 | Required inside `layout`; the only supported layout. |
| `layout.legacyEcosystemFile` | `string` | — | release | 0.33 | Checkout-tracked ecosystem file (relative, plain segments, no `..`) whose `cwd` is `projectDir`. Only `layout migrate` reads it. |
| `layout.disruptiveGate` | `{checks, pollSeconds?, maxWaitSeconds?} \| null` | `null` | release | 0.33 | Read-only checks polled until all pass immediately before the first live step. On timeout the deploy aborts (`aborted-clean` when nothing live ran). `checks` must be a non-empty `{name,command}[]`. |
| `layout.disruptiveGate.checks` | `array` | — | release | 0.33 | Required, non-empty. Each entry is `{name, command}`: a read-only command that must exit 0 before a disruptive step runs. |
| `layout.disruptiveGate.pollSeconds` | `number` | `60` | release | 0.33 | Seconds between polls (positive). |
| `layout.disruptiveGate.maxWaitSeconds` | `number` | `900` | release | 0.33 | Longest wait (positive); also capped by a controller request's `notAfter`. |
| `hostLock.dir` | `string` | — | ssh | 0.33 | Absolute path (letters, digits, `.`, `_`, `-`, `/`; no `..`). Required inside `hostLock`. |
| `hostLock.key` | `string` | — | ssh | 0.33 | One filename token, `^[A-Za-z0-9_][A-Za-z0-9_.-]*$`. Required inside `hostLock`. |
| `onHost` | `{env?, required?} \| null` | `null` | ssh | 0.29 | Opt-in on-host settings; see the two rows above and [on-host-deploys.md](../design/features/on-host-deploys.md). |
| `layout.effects.<step>` | `'candidate' \| 'read-only' \| 'live'` | `live` | release | 0.33 | One entry per declarable step (`install`, `generate`, `build`, `releaseChecks`, `preMigrationChecks`). |
| `transitionAuthority.command` | `string` | — | release | 0.32 | Required inside the block; at most 4096 UTF-16 units, no control characters. |
| `transitionAuthority.scope` | `string` | — | release | 0.32 | Required inside the block; at most 256 UTF-16 units, no control characters. |
| `transitionAuthority.timeoutSeconds` | `integer` | `30` | release | 0.32 | 1 to 300. |
| `monitor.alert.command` | `string` | — | both | 0.8 | Required. Shell command; receives the alert JSON on stdin. |
| `monitor.alert.run` | `'controller' \| 'target'` | `'controller'` | both | 0.8 | Where the sink runs. |
| `monitor.disk.minFreeKiB` | `integer` | `524288` | both | 0.8 | Minimum free KiB on `projectDir`; below it is `crit`. |
| `monitor.disk.minFreeInodes` | `integer` | `10000` | both | 0.8 | Minimum free inodes. |
| `monitor.backup.id` | `string` | — | both | 0.8 | Safe id (`A-Za-z0-9._-`). |
| `monitor.backup.stampFile` | `string` | — | both | 0.8 | Required inside `backup`. Absolute path with no shell metacharacters; its mtime is the last backup time. |
| `monitor.backup.maxAgeHours` | `number` | `30` | both | 0.8 | Older than this is `crit`. |
| `monitor.restartStorm.maxDelta` | `integer` | `3` | both | 0.8 | More pm2 restarts than this since the last run is `crit`. |
| `monitor.tunnel` | `boolean` | off | both | 0.8 | Assert the `tunnelName` pm2 process is online. |
| `monitor.publicProbes[].id` | `string` | — | both | 0.8 | Unique safe id. |
| `monitor.publicProbes[].url` | `string` | — | both | 0.8 | `http(s)` URL with no shell metacharacters. |
| `monitor.publicProbes[].headers` | `Record<string,string>` | `{}` | both | 0.8 | Raw request headers; a single quote in a key or value is refused. |
| `monitor.checks[].id` | `string` | — | both | 0.8 | Unique safe id. |
| `monitor.checks[].command` | `string` | — | both | 0.8 | Non-empty shell command. |
| `monitor.checks[].level` | `'warn' \| 'crit'` | `'crit'` | both | 0.8 | Severity when the command exits non-zero. |
| `deploy-kit.guards.json` (`tunnel`, `secrets`) | object | — | — | — | Not a `.deploy-kit.config.json` key: the app-owned policy file read by `verify-tunnel-config` and `verify-no-secrets`. See [repository-guards.md](../design/features/repository-guards.md). |

## mode: local

Set `"mode": "local"` for a box that runs the deploy on itself (no SSH) — it runs
each step as `sh -c 'cd <projectDir> && …'` and skips the tracked-file stash. See the local-mode example in [../guides/config-examples.md](../guides/config-examples.md).

## Environment variables

| Name | Read by | Meaning |
| --- | --- | --- |
| `DISCORD_ALERT_WEBHOOK` | `alert-discord`; failed-rollback alert in `src/release.js` | Webhook URL. Rename it per run with `--webhook-env`. |
| `DISCORD_ALERT_SERVICE` | `alert-discord`, `announce-discord` | Service label in the message. |
| `DISCORD_RELEASE_WEBHOOK` | `announce-discord` | Webhook URL. Unset skips the announcement (exit 0). |
| `DISCORD_RELEASE_SERVICE` | `announce-discord` | Service label (default `app`). |
| `HOST_OPERATIONS_API_URL`, `HOST_OPERATIONS_API_KEY` | `run-host-operations` | Operations API base URL and scoped key. Rename them with `--api-url-env` and `--api-key-env`. |
| `CAIRN_OPERATIONS_API_URL`, `CAIRN_OPERATIONS_API_KEY` | `run-cairn-operations` (deprecated) | Same, with fixed names. |
| `DEPLOY_KIT_SHA` | `preDeployChecks` (legacy layout) | Exported to each check when the sha is known before auto-cut. |
| `DEPLOY_KIT_BACKUP_ID` | `hooks.restore` | The backup id captured before the migration. |
| `DEPLOY_KIT_SHARED_DIR` | `deliveryEvent.command` (release layout) | The `shared/` directory. |
| `DEPLOY_KIT_INSTALL_CMD`, `DEPLOY_KIT_PACKAGE_ROOT`, `DEPLOY_KIT_NOW` | `scripts/install-artifact.sh` | Test seams: install command, package root and timestamp. |
| `DEPLOY_KIT_TEST_CRASH_AT`, `DEPLOY_KIT_TEST_BREAK_HOLD` | tests only | Fault-injection seams. Never set in production. |

The on-host unit builds its own environment from the host's ssh session; see [on-host-deploys.md](../design/features/on-host-deploys.md).

## How we got here

- 2026-12-20: replaces the README config reference, validation paragraph and local-mode section (BRAIN-5082, BRAIN-5105). Added the rows the README lacked: `autoCut.*`, `layout.type`, `layout.legacyEcosystemFile`, `layout.disruptiveGate.*`, `hostLock.*`, `onHost`, `transitionAuthority.*`, and the `monitor` sub-keys.
