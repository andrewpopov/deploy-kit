---
kind: reference
summary: "Every file deploy-kit reads or writes on the target, operator machine and controller checkout, plus the deploy history and last-deploy formats"
owner: architect
reviewed: 2026-12-20
---
# State and records

deploy-kit keeps no database. All state is files. This doc lists them by location. `<id>` is the lock id: `projectDir` with every character outside `A-Za-z0-9_.-` replaced by `-` and leading and trailing `-` removed (`lockId` in `src/lock.js`).

## On the target host

`$HOME` is the home of the ssh (or local) user. The state directory is `$HOME/.deploy-kit/`, created with mode `700`.

| Path | Written by | Holds |
| --- | --- | --- |
| `$HOME/.deploy-kit/deploy-kit-<id>.lock/` and `.lock.guard` | `src/lock.js` | The app deploy lock (a directory made with `mkdir`; `flock` guard and an owner record when the app sets `onHost.required`). |
| `$HOME/.deploy-kit/deploy-kit-<id>.prev-sha` | legacy `deploy` | The sha recorded before the pull, read by legacy `rollback`. |
| `<hostLock.dir>/<hostLock.key>.lock` and `.guard` | `src/lock.js` | The host-wide lock. |
| `$HOME/.deploy-kit/deploy-kit-<id>.hold.json` | `hold set` | `{reason, until, at, epoch}`. |
| `$HOME/.deploy-kit/.last-epoch` | `epoch set` | The epoch fence: one integer. `epoch clear` archives it under `epoch-cleared/<ts>.json`. |
| `$HOME/.deploy-kit/deploy-kit-<id>.inflight.json`, `.unresolved.json`, `resolved/` | `host-run`, `resolve` | The in-flight and unresolved markers and their archive. |
| `$HOME/.deploy-kit/requests/<requestId>.json` | `host-run` | A controller request reservation (`request cancel` tombstones it). |
| `$HOME/.deploy-kit/runs/<run-id>/` | `deploy --on-host` | `meta.json`, `kit/`, `started`, `accepted.json`, `refused.json`, `release.json`, `outcome.json`, `result.json`, `result-unstarted.json`, `terminal.json`, the unit log. |
| `$HOME/.deploy-kit/lock-breaks/<ts>-<nonce>.json` | `lock break` | The evidence behind a broken lock. |
| `<projectDir>/.deploy-kit-layout` | `layout migrate` | The layout marker (`{"layout":"releases","version":1}`). |
| `<projectDir>/.deploy-kit-state.json` | release pipeline | The release journal and metadata (atomic write). |
| `<projectDir>/.deploy-kit-transition-journal.json` | transition authority | The operation journal (fsync-backed). |
| `<projectDir>/layout-migrate.journal.json` | `layout migrate` | The step journal. A leftover file makes every later run refuse. |
| `<projectDir>/.deploy-kit-last-deploy.json` | successful deploy | The last-deploy record (below). |
| `<projectDir>/.deploy-kit-monitor-state.json` | `monitor` | Per-check state and the pending alert event; moved by `monitor.stateFile`. |
| `<projectDir>/node_modules/.deploy-kit-install-fingerprint` | install step | The install fingerprint (`skipUnchangedInstall`). |
| `<projectDir>/releases/`, `repo.git/`, `shared/`, `current`, `previous` | release pipeline | The release layout tree: see [release-layout.md](../design/features/release-layout.md). |

## On the operator machine

| Path | Written by | Holds |
| --- | --- | --- |
| `~/.deploy-kit/on-host-runs.jsonl` | `deploy --on-host` | One receipt per on-host run, written before submission. |
| `~/.cache/deploy-kit/history.jsonl` | `deploy`, `rollback` | The deploy history (below). Directory mode `0700`, file `0600`. |
| `<global npm root>/@andrewpopov/deploy-kit/ARTIFACT.json` and `ARTIFACT.tgz` | `scripts/install-artifact.sh` | The installed kit identity: `{name, version, sha256, installedAt}` and the tarball it was installed from. |

## In the controller checkout

| Path | Written by | Holds |
| --- | --- | --- |
| `.deploy-kit/pending-release.json` | auto-cut | The crash-recovery pointer to the release auto-cut merged. The consumer gitignores it. |
| `deploy-kit.guards.json` | the app | Policy for `verify-tunnel-config` and `verify-no-secrets`. |

## Deploy history (`~/.cache/deploy-kit/history.jsonl`)

Every real `deploy` and `rollback` (not `--dry-run`) appends one JSON line recording how long it took. The file
is private: the directory is `0700`, the file `0600`, and the writer refuses symlinks, other owners and
group/other-writable directories (it prints one `deploy-kit: deploy history not recorded (<reason>)` line and the
deploy carries on). Fields: `version` (1), `operation` (`deploy`/`rollback`), `service` (project directory name plus
a short hash of `host:projectDir`), `sha` (the `--sha` value, else `null`), `result` (`ok`/`failed`), `startedAt`,
`endedAt`, `durationMs`, and `marks` (up to 200 `{ step, class, atMs }` entries, offsets from the start). Step names
are only kept when they are short plain identifiers. Each record is written as `\n<json>\n` in a single append, so
readers must ignore blank lines and any line that is not valid JSON: a crashed writer can leave a partial line, which
never swallows the next record. Recording is best-effort: a killed process leaves no row, and
`--on-host` runs are not recorded yet.

Both pipelines (legacy and `layout.type: "releases"`) report marks through `ctx.onStep`. A legacy deploy marks, in
order and only when the step runs: `preDeployChecks`, `auto-cut`, `stash`, `fetch`, `merge`, `install`, `generate`, `verify-pins`,
`preMigrationChecks`, `stop-writers`, `backup`, `migrate`, `build` (before `migrate` with `buildBeforeMigrate`),
`preRestartChecks`, `pm2-restart`, `health`, `postDeployChecks`, and `resume-writers` on a failure path that restarts the
paused apps. A mark is emitted before its step starts.

The deploy log carries the same timeline: every `▸` step line ends in `[+12.3s]` (seconds since the deploy began), and a
deploy that ends, successful or not, prints a `deploy timing:` table with seconds per step, the total, and the
downtime window (from `stop-writers`, else `pm2-restart`, to the moment the health poll returns; in the releases layout,
to the end of `pm2-restart`; on a failure that resumed the paused apps, to `resume-writers`, else to the end of the run).
This applies to `deploy()` and CLI deploys without `--on-host`; a `--dry-run` and `--on-host` runs print no suffix or table.

## Last-deploy record (`.deploy-kit-last-deploy.json`)

After a deploy **fully** succeeds — restart, health check, and every
`postDeployChecks` entry passed — deploy-kit writes
`<projectDir>/.deploy-kit-last-deploy.json` on the target (over ssh in
`mode: "ssh"`, locally in `mode: "local"`; for the release layout `projectDir` is
the app root holding `current`/`releases`, next to `.deploy-kit-state.json`).
Host monitoring reads it to draw deploy annotations. It is always on; there is
no option.

```json
{"version":1,"sha":"<40-hex commit now running>","finishedAt":"<ISO-8601 UTC>","layout":"legacy","release":null}
```

`layout` is `"legacy"` or `"release"`; `release` is the release id (release
layout) or `null`. Nothing else is ever written — no config, env, or paths. The
file is replaced atomically (same-dir temp file, `chmod 640`, `mv -f`).

- A failed, aborted, or rolled-back deploy leaves the previous record untouched.
  A release-layout `remain-active`/`manual` post-check outcome is still a failed
  deploy (it throws), so it does not write one either; `deploy-kit rollback`
  never writes one.
- A failure to write the record is **observability, not correctness**: deploy-kit
  logs a warning and the deploy still succeeds.

## How we got here

- 2026-12-20: replaces the README sections "Deploy history" and "Last-deploy record" and adds the path inventory (BRAIN-5082, BRAIN-5105). The history file shipped in 0.37.0 (PKG-274) and the last-deploy record in 0.28.0.
