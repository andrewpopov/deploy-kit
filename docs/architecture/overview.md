---
kind: architecture
summary: "How deploy-kit is built: modules, operator and target runtime, state files, dependencies and the deploy, rollback, on-host and monitor flows"
owner: architect
reviewed: 2026-12-20
---
# deploy-kit overview

`@andrewpopov/deploy-kit` (version in `package.json`) is a CommonJS Node package (`engines.node >=20`) with one bin, `deploy-kit` (`src/cli.js`). It deploys, rolls back and operates self-hosted Node apps that run under PM2 on one box. It is driven by one JSON config per consumer app. It has no daemon and no database of its own: every run is a process started by an operator, an agent or a cron, and every durable fact is a file ([../reference/state-and-records.md](../reference/state-and-records.md)).

## Components

Every path is under `src/`. Tests are in `src/__tests__/` (vitest).

| Component | Modules | Job |
| --- | --- | --- |
| CLI and dispatch | `cli.js`, `sha-options.js`, `log.js` | Parse argv, reject flags a command does not consume, dispatch, print the banner, run `--dry-run` through the planner (`dryRunContext`). |
| Config | `config.js`, `ship-config.js`, `init.js`, `verified-ref.js`, `branch.js` | Defaults, validation, merge, the per-commit config re-read, `requireVerifiedRef`, branch resolution. |
| Target execution | `exec.js`, `ssh-mux.js`, `remote.js`, `pm2-state.js` | Run a command on the target (ssh or local) with ssh hardening, quoting and timeouts; the PM2 ops verbs; the one `pm2 jlist` reader. |
| Legacy pipeline | `deploy.js`, `install-fingerprint.js`, `step-timing.js`, `deploy-history.js`, `last-deploy.js`, `backup-reference.js` | The in-place deploy and rollback: stash, pull, install, backup, migrate, build, restart, health. |
| Release pipeline | `release.js`, `effects.js`, `deploy-result.js`, `layout-migrate.js`, `pin-gate.js`, `verify-pins.js` | The release layout: materialize, validate, flip, recover, rollback; the structured result; the layout migration; the pin gate. |
| Locks and target state | `lock.js`, `lock-break.js`, `target-state.js` | App and host locks, `lock break`, holds, the epoch fence, request tombstones, the read-only state document. |
| On-host | `on-host/operator.js`, `host-run.js`, `accept.js`, `attach.js`, `status.js`, `outcome.js`, `receipts.js`, `record.sh`, `artifact.js` | Stage a bundle, submit a systemd user unit, run the pipeline on the host, follow and classify the run. |
| Transition authority | `transition-authority.js`, `transition-operation.js`, `transition-operation-codec.js`, `transition-operation-storage.js` | Opt-in fencing of release transitions. Internal; not exported. |
| Auto-cut | `auto-cut.js`, `auto-cut-call.js` | Cut, merge and deploy a release from the controller checkout. |
| Monitoring | `monitor.js`, `checks.js`, `alert-discord.js`, `announce-discord.js` | Cron checks, per-check state machine, alert outbox, Discord sinks. |
| Guards | `port-guard.js`, `guard-config.js`, `tunnel-config-guard.js`, `secret-file-guard.js`, `tunnel.js` | Standalone checks and the tunnel launcher. |
| Host operations | `host-operations.js` | Claim one request from an operations API and run the configured deploy. |
| Public API | `index.js`, `index.d.ts` | The exported surface ([../reference/api.md](../reference/api.md)). |

Boundaries. The kit owns mechanism; the consumer owns policy, storage and routing. A consumer supplies hooks and checks as shell commands, and deploy-kit never reads its code. `index.js` is the only supported import path. `src/transition-*.js` stay internal. Both pipelines share the lock, the exec layer, `pm2-state.js`, `backup-reference.js` and the auto-cut call site, so a rule lives in one module.

## Runtime topology

```mermaid
flowchart LR
  subgraph Operator["Operator machine or agent controller"]
    CLI["deploy-kit CLI (src/cli.js)"]
    HIST["~/.cache/deploy-kit/history.jsonl"]
    REC["~/.deploy-kit/on-host-runs.jsonl"]
    CKO["controller checkout: .deploy-kit/pending-release.json"]
  end
  subgraph Target["Target host (Pi, home server, VPS)"]
    SSH["sshd"]
    UNIT["systemd user unit deploy-kit-lockId-run-id"]
    PM2["PM2 daemon and consumer apps"]
    STATE["$HOME/.deploy-kit/ locks, runs, hold, epoch"]
    APP["projectDir: current, previous, releases, shared, repo.git"]
    MON["cron or timer: deploy-kit monitor --local"]
  end
  REG["fleet npm registry (pitelite)"]
  GH["GitHub (gh, git remote)"]
  DISCORD["Discord webhooks"]
  CLI -- "ssh, one command per step" --> SSH
  CLI -- "systemd-run --user (--on-host)" --> UNIT
  UNIT --> PM2
  UNIT --> APP
  SSH --> PM2
  SSH --> APP
  SSH --> STATE
  MON --> PM2
  MON -- "alert JSON on stdin" --> DISCORD
  CLI -- "auto-cut: branch, PR, merge" --> GH
  REG -- "npm ci pins the kit" --> CLI
  CLI --> HIST
  CLI --> REC
  CLI --> CKO
```

- **Operator side.** One short-lived process per command. It runs commands on the target through `ssh` (`mode: ssh`) or through `sh -c` (`mode: local`, on the box itself). Every `ssh` call carries `ConnectTimeout=10`, `ServerAliveInterval=15`, `ServerAliveCountMax=3`, `StrictHostKeyChecking=accept-new` and `BatchMode=yes` unless the config sets them to `null` (`DEFAULT_CONFIG.ssh` in `src/config.js`). A `monitor` run shares one ssh connection through `ControlMaster`.
- **`--on-host`.** The operator stages a bundle in `$HOME/.deploy-kit/runs/<run-id>/` and submits `systemd-run --user` with `KillMode=process`, `OOMPolicy=continue` and `Type=exec`. The unit runs `deploy-kit host-run <runDir>` on the host and survives the operator session. `ExecStopPost` runs `src/on-host/record.sh`.
- **Target host.** No deploy-kit service runs there. PM2 is the consumer's. A host that runs `monitor` does so from cron or a timer.
- **Other processes.** Auto-cut shells out to `git`, `npm run release:cut` and `gh` on the controller checkout. `run-host-operations` is one HTTP client loop iteration per invocation; the host agent that schedules it is outside this package.
- **No ports.** deploy-kit listens on nothing. The consumer's `port` and `healthPath` are only probed (`curl` on the target, default `http://localhost:3000/api/health`).

## Data stores

| Store | Owner module | Schema |
| --- | --- | --- |
| Target state directory `$HOME/.deploy-kit/` (locks, `prev-sha`, hold, epoch, requests, runs) | `lock.js`, `target-state.js`, `on-host/accept.js` | Plain files; shapes in [../reference/state-and-records.md](../reference/state-and-records.md). |
| Release metadata `<projectDir>/.deploy-kit-state.json`, `.deploy-kit-layout`, transition journal | `release.js`, `transition-operation-storage.js` | `layoutVersion` 1; `phaseJournalVersion` for protected writes. |
| Monitor state `.deploy-kit-monitor-state.json` | `monitor.js` | `version` 1: per-check streaks and one pending alert event. |
| Operator history `~/.cache/deploy-kit/history.jsonl` and receipts `~/.deploy-kit/on-host-runs.jsonl` | `deploy-history.js`, `on-host/receipts.js` | JSON lines, `version` 1 for history. |
| Install fingerprint `node_modules/.deploy-kit-install-fingerprint` | `install-fingerprint.js` | One hash line. |

## External dependencies

| Dependency | Version | Pinned in |
| --- | --- | --- |
| `js-yaml` (the one runtime dependency; used by the tunnel guard and the on-host bundle) | `^4.3.2`, locked 4.3.2 | `package.json`, `package-lock.json` |
| `@andrewpopov/release-kit` (dev; also required by a consumer that uses auto-cut) | exact `0.7.1` | `package.json` |
| `@andrewpopov/alert-kit` (dev; conformance tests for the monitor state machine) | exact `0.7.1` | `package.json` |
| `vitest` `^4.1.12`, `typescript` `^5.9.3`, `eslint` `^9.39.5`, `typescript-eslint` `^8.65.0`, `@types/node` `^24.0.0`, `globals` `^17.7.0`, `@vitest/coverage-v8` `^4.1.12`, `@eslint/js` `^9.39.5` | dev only | `package.json` |
| Registry | `https://npm.tail615381.ts.net/` for scope `@andrewpopov` | `.npmrc` |
| Tools on the target or controller | `ssh`, `git`, `node` 20 or newer, `pm2`, `curl`, `lsof` or `ss`, `pgrep`, `flock(1)` (for `onHost.required`), `systemd --user` and `loginctl` (for `--on-host`), `cloudflared` (tunnel launcher), `gh` (auto-cut) | the consumer's host |

## Main flows

**Legacy deploy** (`deploy.js`, `deploy`): lock, preDeployChecks, auto-cut, stash tracked files, record `prev-sha`, fetch, `merge --ff-only`, install, generate, pin check, preMigrationChecks, stop `dbBoundApps`, backup, migrate, build, preRestartChecks, PM2 start or restart, health poll, postDeployChecks, last-deploy record. A failure resumes the paused apps.

**Release deploy** (`release.js`, `deployRelease`): lock, preflight, interrupted-journal recovery, auto-cut, fetch into `repo.git`, resolve the sha, `worktree add --detach`, link shared paths, install, build, releaseChecks, disruptive gate, stop writers, backup, migrate, flip `current`, `pm2 startOrRestart`, verify activation, postDeployChecks with their `onFailure` policy, delivery event, prune. See [../design/features/release-layout.md](../design/features/release-layout.md).

**Rollback**: legacy `git reset --hard` to `prev-sha` plus rebuild; release layout flips `current` to `previous`. Code only, never data. See [../guides/operations.md](../guides/operations.md#rollback).

**On-host deploy** (`on-host/operator.js`, `host-run.js`): validate, preflight over ssh, stage and verify the bundle, record a receipt, `systemd-run --user`, attach. On the host: locks, staging, gates (epoch, hold, deadline, reservation, unresolved), acceptance, the release pipeline, `terminal.json`. See [../design/features/on-host-deploys.md](../design/features/on-host-deploys.md) and the spec [../design/on-host-spec.md](../design/on-host-spec.md).

**Monitor** (`monitor.js`): lock, read state, run enabled checks, advance each check's state machine, persist the batched event, deliver it, write state, choose the exit code. See [../design/features/monitoring.md](../design/features/monitoring.md).

**Release of this package**: fragments, `release:cut`, merge, `vX.Y.Z` tag, registry publisher. See [../guides/operations.md](../guides/operations.md#release).

## How we got here

- 2026-12-20: created as part of the system manual (BRAIN-5082, BRAIN-5105). Topology, stores and dependencies were read from `src/`, `package.json` and `package-lock.json`; the old README described them only as prose per feature.
