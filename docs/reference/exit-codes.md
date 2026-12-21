---
kind: reference
summary: "Every deploy-kit exit code per command, copied from src/cli.js and the modules it dispatches to"
owner: architect
reviewed: 2026-12-20
---
# Exit codes

`0` is success in every command. The table lists the other codes a command returns. A flag the command does not consume, an unknown flag and an unknown command all exit `1` before any side effect (`src/cli.js`, `validateCommandFlags`).

| Command | Code | Meaning |
| --- | --- | --- |
| any | `1` | Usage error, unsupported flag, config load failure or a failed step. The message names the cause. |
| `deploy`, `rollback` (no `--on-host`) | `1` | The pipeline threw. `0` only when the pipeline returned. |
| `deploy`, `rollback`, `recover` with `--on-host` | `0` | `result.json` reports `success/exited/0` and `outcome.json` has `ok: true`. |
| | `1` | Deploy failed, the unit died badly, `host-run` never claimed the run, or a refusal before submission (flags, config, preflight, upload, manifest). |
| | `70` | Outcome unknown: the records are missing, invalid or contradict each other. Inspect the host. |
| | `75` | Transport lost (5 retries with backoff) or the submission acknowledgement was lost. The deploy may still run. Do not redeploy: run `deploy-kit attach <run-id>`. |
| `attach` | `0` `1` `70` `75` | Same four codes as `deploy --on-host`. Re-running `attach` after the deploy ended returns the same code. |
| `on-host-status` | `0` | Classification printed as JSON. |
| | `75` | The host could not be read (`transport: lost`). |
| | `1` | Usage error or a failure before the read. |
| `monitor` | `0` | Every check `ok` or `warn`, and no alert delivery failed. |
| | `1` | A check is `crit` and delivery did not fail. |
| | `2` | An alert delivery to `alert.command` failed (outranks `crit`), or a check is `unknown`, or no check is configured, or the config has no `monitor` block. |
| `init` | `1` | The write failed. An existing config is left untouched with a warning and exits `0`. |
| `port-guard` | `1` | Foreign listener (PIDs named), bad port, missing process name, any flag, or neither `lsof` nor `ss` available. |
| `verify-pins`, `verify-tunnel-config`, `verify-no-secrets` | `1` | A mismatch, violation or unreadable input. With `--json`, stdout stays the JSON document. |
| `clear-pending-release` | `1` | The pointer exists and could not be removed. A missing pointer is `0`. |
| `lock inspect` | `1` | Usage error or the target could not be read. |
| `lock break` | `3` | Refused: the owner could not be proven gone. |
| | `1` | Usage error (missing `--nonce` or `--reason`) or failure. |
| `layout migrate` | `3` | Refused by a precondition. |
| | `2` | Failed; the journal is kept and a rerun refuses. |
| | `1` | Usage error. |
| `hold`, `epoch`, `request cancel`, `resolve` | `1` | Usage error, failure, or `refused lock-held` (the lock is held; the command never waits). |
| | `3` | Refused: `epoch-lower`, `epoch-clear inflight` or `unresolved`, `not-cancellable`, `not-unresolved`, `request-mismatch`. |
| `target-state` | `75` | The host could not be read. Usage errors exit `1`. |
| `alert-discord` | `1` | Webhook variable unset, or the POST failed or timed out. Invalid or empty stdin exits `0`. |
| `announce-discord` | `0` | Always. A skip or failure is a stderr warning. |
| `run-host-operations`, `run-cairn-operations` | `1` | Missing `--action`, missing URL or key, a rejected request, or the deploy failed. An empty claim (`idle`) is `0`. |
| `status`, `health`, `dashboard`, `resources`, `git`, `start`, `stop`, `restart`, `logs` | `1` | The underlying command did not run (for example the ssh connection failed). `dashboard` is `1` when any of status, health or git is. |
| `artifact` | `1` | Usage error or an unreadable `ARTIFACT.json`. |
| `host-run` | `1` | Usage error, or the host-side run refused or failed. |
| `scripts/install-artifact.sh` | `2` | Usage error. `1` when the tarball is missing or the install did not produce the expected version. |

## Notes

- The on-host exit codes (`0`, `1`, `70`, `75`) come from `src/on-host/outcome.js` (`EXIT_SUCCEEDED`, `EXIT_FAILED`, `EXIT_UNKNOWN`) and `src/on-host/attach.js`.
- The target-state codes are `EXIT_LOCK_HELD` (1) and `EXIT_REFUSED` (3) in `src/target-state.js`. `lock break` uses `REFUSED_EXIT` (3) in `src/lock-break.js`. `layout migrate` uses `EXIT_REFUSED` (3) in `src/layout-migrate.js`.
- The monitor codes are `EXIT` in `src/monitor.js`.

## How we got here

- 2026-12-20: created from the source when the README was cut (BRAIN-5082, BRAIN-5105). The README listed codes per command in prose only.
