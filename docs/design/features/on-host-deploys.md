---
kind: design
summary: "How deploy --on-host runs the release-layout pipeline in a transient systemd user unit on the host, its exit codes, request gates, recover and run ids"
owner: architect
reviewed: 2026-12-20
---
# On-host deploys (--on-host)

## What it does

`deploy-kit deploy --on-host` runs the release-layout pipeline on the target host as a transient systemd user unit, so the deploy finishes whatever happens to the operator session. `rollback --on-host` and `recover --on-host` use the same mechanism. The full vetted spec is [../on-host-spec.md](../on-host-spec.md).

## How it works

```
deploy-kit deploy --on-host --sha <40-hex> --no-auto-cut [--skip-build] [--skip-deps] [--force-install] [--skip-migrate] [--skip-pin-check]
deploy-kit attach <run-id>
```

### When to use it

An ssh-mode deploy runs every step from your session, so losing the
session (laptop sleeps, agent is killed, network drops) mid-deploy strands the host with
apps stopped and the lock held. `--on-host` runs the same release-layout pipeline on the
host as a transient systemd **user** unit, so the deploy finishes whatever happens to the
operator. It is the same pipeline with the same semantics, relocated — not a new deploy
mode. Use it for any deploy you cannot afford to have interrupted.

### What it does

Validates flags and config, runs one read-only ssh preflight, stages a
self-contained bundle (this deploy-kit, `js-yaml`, the resolved config and a manifest of
digests) in `~/.deploy-kit/runs/<run-id>/` on the host, appends a local receipt, verifies
the manifest remotely, then submits `systemd-run --user` (`KillMode=process`,
`OOMPolicy=continue`, `Type=exec`, no runtime cap) and attaches. Attaching is the same code as
`deploy-kit attach`: it streams the unit's log and classifies the outcome from records written
on the host. The run id is `<YYYYMMDDTHHMMSSZ>-<sha12>-<8 hex>`; the unit is
`deploy-kit-<lockId>-<run-id>`.

### Requirements

Config: `layout.type: 'releases'`, `mode: 'ssh'`, `lock` not `false`, a finite
`stepTimeoutSeconds`. Flags: `--sha` and `--no-auto-cut` are required; `--dry-run`, `--no-lock`,
`--steal-lock`, `--branch` and `--no-stash` are refused by name (`ONHOST_*`), before any ssh.

The host must meet the prerequisites in [../../guides/on-host-host-setup.md](../../guides/on-host-host-setup.md). The preflight refuses by name when one is missing.

### Environment contract

The unit starts under `env -i` with exactly: `PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL` (the login shell), `LANG` and `PM2_HOME` (when set), `XDG_RUNTIME_DIR` — all
captured from the host's own ssh session during preflight, not from the operator — plus
`INVOCATION_ID` and every name listed in `onHost.env` (values captured from the host's ssh
environment; a name absent there is simply absent). Nothing is forwarded from the operator's
environment. Hooks run under the captured login shell and the captured `umask`. `NODE_OPTIONS`
is not forwarded; if it is set in the ssh environment the operator only warns.

### Exit codes

`deploy --on-host` returns `attach`'s exit code:

| Code | Meaning |
| --- | --- |
| `0` | `result.json` reports `success/exited/0` **and** `outcome.json` has `ok: true`. |
| `1` | The deploy failed, the unit died badly, host-run never claimed the run (`result-unstarted.json`), or a refusal before submission (flags, config, preflight, upload, manifest). |
| `70` | Outcome unknown: the records are missing, invalid or contradict each other (e.g. a clean unit exit with no `outcome.json`). Inspect the host; the reasons are printed. |
| `75` | Transport lost (5 retries with backoff exhausted) **or** the submission's acknowledgement was lost. The deploy may still be running. **Do not redeploy**: `deploy-kit attach <run-id>`. Submission is never retried automatically. |

### attach

Looks the run up in `~/.deploy-kit/on-host-runs.jsonl` (written before
anything is submitted, so a lost acknowledgement is still attachable), then follows the log by
byte offset and reads `started`, `outcome.json`, `result.json` and `result-unstarted.json`
every 3 s. It stops when a result exists, or when the unit is inactive/failed and 30 s pass
without one. Re-running it after the deploy finished just re-reads the records and returns the
same exit code. It must be run from a directory whose `.deploy-kit.config.json` carries the
same `ssh` options as the deploy; the host and run directory come from the receipt.

### Controller requests

`deploy --on-host` also accepts `--kind deploy|rollback|recover --request <id> --epoch <n> --not-after <unix-seconds> --expect-reservation <json>` (all five or none; an app with `onHost.required: true` must pass all five). They become `meta.json` fields, and `host-run` then follows a fixed order in which nothing before acceptance changes live state: take the host and app locks until `notAfter`, stage the exact sha into the bare repo (`git fetch`, bounded by `min(stepTimeoutSeconds, notAfter - now)`), then the gates (epoch once `.last-epoch` exists, hold, deadline, the request's reservation, `app-unresolved`, and the per-kind journal and forward-only gates), `preDeployChecks` for a deploy, and only then acceptance: an immutable `accepted.json`, then the reservation `requests/<id>.json` renamed into place. A refusal writes `refused.json {runId, code}` before the locks are released and exits 1. The pipeline runs with the owned lock handle and `terminal.json {runId, kind, result, effects, kitArtifact, finishedAt}` is created last (`result` is `{status, error}` until the structured result lands; a thrown pipeline is `{status: "failed", effectsClean: false}`). Codes: `late`, `lock-held`, `lock-error`, `staging-failed`, `epoch-mismatch`, `hold`, `reservation-missing`, `reservation-corrupt`, `request-taken`, `request-executed`, `request-cancelled`, `terminal-corrupt`, `app-unresolved`, `recovery-pending`, `journal-corrupt`, `already-live`, `not-forward`, `live-unreadable`, `ancestry-unreadable`, `nothing-to-recover`, `recover-parent-unknown`, `recover-parent-mismatch`, `pre-check-failed`, `gate-error`. `recover` needs the parent run's `release.json` (`{runId, requestId, releaseId, sha}`, written by the pipeline before it touches the release) and the interrupted journal's `releaseId` must equal it; acceptance also writes `deploy-kit-<lock id>.inflight.json`, which only a terminal result needing no resolution removes: a run killed before its `terminal.json` leaves it, and the next request's admission turns it into the unresolved marker (`app-unresolved`; `deploy-kit resolve` or a recover for that run settles it). A rollback runs the same `layout.disruptiveGate` as a deploy before the flip (a refusal is `aborted-clean`). A target with a `.last-epoch` also refuses a run that carries no request. An app that does not opt in and passes no request flags behaves as before.

### Recover, run ids and the kit artifact

`deploy-kit recover --on-host --parent-run <run-id> --request <id> --epoch <n> --not-after <unix> --expect-reservation <json>` is its own request kind: it stages nothing and runs only the interrupted-journal recovery (`recoverRelease`, ledger step `recover-interrupted`, class `live`), leaving the journal `recovered`. Its result is `failed-recovered` with `recovery.verified: true`; that, and only that, is success (exit 0). The host admits it only when the journal is `interrupted` and its `releaseId` starts with the first 12 characters of the parent run's sha (read from the parent's `accepted.json`, else `meta.json`): a journal that is `done`/`recovered`/absent refuses `nothing-to-recover`, a corrupt one `journal-corrupt`, any other release or an unknown parent `recover-parent-mismatch`. An unresolved marker blocks every request except the recover whose `--parent-run` is the run that left it, since a recover is how that app gets settled. A verified recovery archives the marker under `resolved/` exactly as `resolve` does; any other outcome leaves it untouched, so a retry with the same parent is still admitted. A transition-authority config is refused (its recovery ends the invocation instead). `deploy`, `rollback` and `recover` take `--run-id <id>` (`YYYYMMDDTHHMMSSZ-<12 hex>-<8 hex>`): the operator uses it instead of generating one, and refuses `ONHOST_RUN_EXISTS` when that run dir is already on the host. There is one global deploy-kit, identified by its version plus the sha256 of the npm tarball it was installed from: `scripts/install-artifact.sh <tarball>` installs it (`npm i -g`) and writes `ARTIFACT.json {name, version, sha256, installedAt}` plus a copy of the tarball as `ARTIFACT.tgz` into the package root, and `deploy-kit artifact --json` prints it (a kit without that file reports `source: "unpinned"` and a null sha256, which is recorded as it is). The operator puts it in `meta.kitArtifact`, and `terminal.json` carries it.

## Rules

- F1. The config must have `layout.type: "releases"`, `mode: "ssh"`, `lock` not `false` and a finite `stepTimeoutSeconds`; `--sha` and `--no-auto-cut` are required. Guard: `src/__tests__/on-host-config.test.ts`.
- F2. `--dry-run`, `--no-lock`, `--steal-lock`, `--branch` and `--no-stash` are refused by name before any ssh. Guard: `src/__tests__/on-host-cli.test.ts`.
- F3. The unit starts under `env -i` with only the captured session variables and the `onHost.env` names. Nothing is forwarded from the operator environment. Guard: `src/__tests__/on-host-operator.test.ts`.
- F4. A receipt is written to `~/.deploy-kit/on-host-runs.jsonl` before anything is submitted, so a lost acknowledgement is still attachable. Submission is never retried automatically. Guard: `src/__tests__/on-host-attach.test.ts`.
- F5. Outcome classes: 0 success, 1 failed or refused, 70 unknown, 75 transport lost or acknowledgement lost. Guard: `src/__tests__/on-host-outcome.test.ts`.
- F6. On a controller request, nothing before acceptance changes live state, and a refusal writes `refused.json` before the locks release. Guard: `src/__tests__/on-host-gate.test.ts`.
- F7. A rollback request is refused when `previous` is not the `--to` release or when the current release migrated. Guard: `src/__tests__/on-host-rollback.test.ts`.
- F8. `recover` runs only the interrupted-journal recovery and succeeds only with `recovery.verified: true`. Guard: `src/__tests__/on-host-recover.test.ts`.

## Where it lives

- Operator side: `src/on-host/operator.js`. Host side: `src/on-host/host-run.js`, `src/on-host/accept.js` (gates and acceptance), `src/on-host/record.sh` (ExecStopPost). Follow and classify: `src/on-host/attach.js`, `src/on-host/outcome.js`, `src/on-host/status.js`, `src/on-host/receipts.js`.
- Host run directory: `$HOME/.deploy-kit/runs/<run-id>/`. Local receipts: `~/.deploy-kit/on-host-runs.jsonl`.
- Proof harness: `scripts/on-host-harness/` (`harness.sh`, `proof.sh`).
- Kit identity: `src/artifact.js`, `scripts/install-artifact.sh`.

## Known gaps

- A step's timed-out descendants are not reaped, and a stale lock is taken over on age alone. On-host runs inherit both from the ssh pipeline. An `onHost.required` app takes over no lock.
- Only the release layout is supported.
- A hard host reboot mid-deploy interrupts the run like any other deploy; the next invocation runs the journal recovery.
- The `hold` record is read only when a controller request reaches `host-run` (`src/on-host/accept.js`). A `deploy` run without `--on-host` never reads it. See [../../guides/operations.md](../../guides/operations.md).

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The feature shipped in 0.29.0 (PKG-187); controller requests, recover and the kit artifact in 0.33.0 (BRAIN-636). The two inherited limits are tracked as PKG-191 (descendants) and PKG-192 (age-only lock takeover).
