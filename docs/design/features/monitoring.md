---
kind: design
summary: "How deploy-kit monitor runs fleet checks on a cron, debounces them per check, batches one alert event and picks its exit code"
owner: architect
reviewed: 2026-12-20
---
# Monitoring (deploy-kit monitor)

## What it does

Adding a `monitor` block turns on cron-driven ops monitoring. `deploy-kit monitor` runs the generic checks every fleet host needs (disk, backup freshness, restart storms, tunnel, public probes, app checks) and delivers actionable alerts to a sink the app supplies.

## How it works

Add a `monitor` block to turn on cron-driven ops monitoring + alerting. It runs the
generic checks every fleet host needs (so five apps don't each re-implement them) and
routes actionable alerts through a sink you supply:

```json
"monitor": {
  "disk": { "minFreeKiB": 524288, "minFreeInodes": 10000 },
  "backup": { "id": "db", "stampFile": "/var/lib/app/backups/.last-success", "maxAgeHours": 30 },
  "restartStorm": { "maxDelta": 3 },
  "tunnel": true,
  "publicProbes": [{ "id": "api", "url": "https://app.example.com/health", "expectStatus": 200 }],
  "checks": [{ "id": "ready", "command": "curl -fsS localhost:3002/ready", "level": "warn" }],
  "alert": { "command": "curl -fsS -X POST -d @- https://app.example.com/internal/alert", "run": "controller" },
  "failAfterRuns": 2, "recoverAfterRuns": 2, "reAlertAfterMinutes": 60,
  "stateFile": "/var/lib/app/deploy-kit-monitor-state.json"
}
```

Run it on a cron: `*/5 * * * * cd /path/to/app && npx deploy-kit monitor`. Each run
locks, reads state, runs every enabled check, and applies a per-check state machine:
a check must be non-`ok` for `failAfterRuns` consecutive runs before it alerts and `ok`
for `recoverAfterRuns` before it clears, so flapping is ridden out. A status of
`unknown` (ssh/command failure, unparseable output) never counts as ok or a recovery —
it holds. All transitions in a run are **batched into one alert event** (one incident
isn't four correlated pages), delivered to `alert.command` as JSON on **stdin**; the
event is persisted to `stateFile` *before* sending and retained for retry if delivery
fails (at-least-once; the `eventId` lets your sink dedupe). `alert.run: 'controller'`
runs the sink on the machine running deploy-kit (robust when the monitored app is what's
down); `'target'` runs it on the host. Exit codes, in precedence order: **(1)** alert delivery to `alert.command` FAILED this
run → `2` — this outranks even a crit. Counterintuitive, so: once delivery fails, the
exit code is the ONLY channel left that still tells anyone anything — a crit whose
alert WAS delivered already reached the operator through the sink, so `1` is just
confirmation; a crit whose delivery FAILED reached nobody, and `1` alone would
understate that. Rank by how much the operator can actually learn from this run, not
by which signal sounds scariest in isolation. **(2)** else any check `crit` → `1` — a
real critical condition that DID get through (delivered, or nothing needed delivering
yet — e.g. still inside the debounce window). **(3)** else any check `unknown` (ssh
down, a probe timed out, …), or **zero checks configured at all** (a `monitor` block
only requires `alert` — one with no disk/backup/tunnel/probes/checks/appNames
inspects nothing, every run) → `2`, a monitor/config/delivery failure — this is *any*,
not *all*: a run where four of five checks are unknown and one is `ok` still exits
`2`, because blindness about even one configured check must not be silently folded
into "all fine". **(4)** else → `0`. Provider/scheduler-specific signals
belong in `checks[]` (statically-severitied) so they alert without flapping liveness —
keep the app's own `/live` vs `/ready` split app-side.

**`deploy-kit monitor --local`** (Since 0.19): forces `mode:'local'` for this run only,
via the same validated config-override path `loadConfig()` already exposes — it does not
touch the config file. Use it when a consumer repo commits an ssh-mode config for
laptop-driven `deploy`/`rollback`, but the 24/7 `monitor` cron runs on the target box
itself: every check and the alert sink then execute locally (no ssh), while `host` is
left untouched and still identifies the target in the monitor header/alert event.

**Running `monitor` on the target host.** There is no auto-detection of
"I am on the target": `--on-host` is an explicit operator-side flag and
defines no identity check, and `monitor --local` is likewise explicit. A timer or
cron running on the host must therefore pass it, e.g.
`ExecStart=pnpm exec deploy-kit monitor --local`; without it deploy-kit ssh-es to
`host` (even `user@127.0.0.1`), one session per command. Over ssh (a genuinely
remote `monitor`) a run now shares one connection (OpenSSH `ControlMaster=auto`,
`ControlPersist=60`, a private per-run socket directory that is closed and removed at
exit); an `ssh.options` entry for `ControlMaster`/`ControlPath` takes precedence.

## Rules

- F1. A check alerts only after `failAfterRuns` consecutive non-ok runs and clears only after `recoverAfterRuns` ok runs. `unknown` never counts as ok or as a recovery. Guard: `src/__tests__/monitor.test.ts`.
- F2. All transitions of one run go out as one alert event on the sink's stdin. The event is saved to `stateFile` before it is sent and kept for retry, so delivery is at-least-once and `eventId` lets the sink dedupe. Guard: `src/__tests__/monitor.test.ts`.
- F3. Exit codes use one precedence: delivery failed (2), then any `crit` (1), then any `unknown` or zero configured checks (2), then 0. Guard: `src/__tests__/monitor.test.ts`.
- F4. `monitor.alert.command` is required. `monitor.alert.run` is `controller` (default) or `target`. Guard: `src/__tests__/config-validation.test.ts`.
- F5. `monitor --local` forces `mode: local` for one run through the validated override path. Nothing auto-detects "I am on the target". Guard: `src/__tests__/cli-flags.test.ts`.
- F6. A remote `monitor` run shares one ssh connection (`ControlMaster=auto`, `ControlPersist=60`, a private per-run socket directory). An `ssh.options` entry for `ControlMaster` or `ControlPath` takes precedence. Guard: `src/__tests__/ssh-mux.test.ts`.

## Where it lives

- Runner, state machine and outbox: `src/monitor.js`. Checks: `src/checks.js`. Shared pm2 reader: `src/pm2-state.js`. Connection sharing: `src/ssh-mux.js`. Config validation: `validateMonitor` in `src/config.js`.
- State file default: `<projectDir>/.deploy-kit-monitor-state.json` (config `monitor.stateFile`). Keys: [../../reference/config.md](../../reference/config.md). Bundled sink: [discord-sinks.md](discord-sinks.md).

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). `monitor` shipped in 0.8 (SMH-116), `--local` in 0.19, connection sharing in 0.29.1 (PKG-197).
