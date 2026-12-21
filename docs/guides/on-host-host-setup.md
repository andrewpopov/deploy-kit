---
kind: guide
summary: "Host prerequisites for deploy --on-host: linger, user manager groups, logind, node, OOM-score parity and the PM2 daemon"
owner: architect
reviewed: 2026-12-20
---
# On-host deploy: host setup

Set up each target host once before its first `deploy --on-host`. The preflight refuses by name if any item is missing. Behaviour of the deploy itself is in [../design/features/on-host-deploys.md](../design/features/on-host-deploys.md).

## Prerequisites

- **Linger**: `sudo loginctl enable-linger <user>` (`ONHOST_NO_LINGER`), so the user manager
  and its units outlive the ssh session. `systemctl --user` must work over ssh (`ONHOST_NO_USER_MANAGER`).
- **Current supplementary groups in the user manager** (`ONHOST_STALE_GROUPS`). The long-lived
  `systemd --user` manager keeps the groups it had when it started, and every unit inherits them, so a
  group added to the user later (for example a backup or docker group) is missing from the hooks.
  The preflight compares `id -G` with the `Groups:` line of the manager's `/proc/<pid>/status` and
  refuses, before anything is stopped, naming the missing group(s). Fix:
  `sudo systemctl restart user@<uid>.service` (apps under system-level pm2 units are unaffected).
  If the manager's pid or status cannot be read, the check warns and is skipped.
- **`KillUserProcesses=no`** in `logind.conf` (the Debian default; with `yes`, logind kills the
  user's processes at logout regardless of linger).
- **node >= 20** on the ssh `PATH` (`ONHOST_NODE`).
- **OOM-score parity.** Units in the user manager default to a *higher* `oom_score_adj` than an
  ssh session, so under memory pressure the kernel would kill the deploy before the apps it
  manages. host-run refuses (`ONHOST_OOM_SCORE`) when the unit's value exceeds the ssh
  session's. Match them with two drop-ins (use your ssh session's value, usually `0`;
  `cat /proc/self/oom_score_adj` over ssh), then `systemctl daemon-reload` and restart
  `user@<uid>.service` (or reboot):

  `/etc/systemd/system/user@.service.d/oom-parity.conf`
  ```ini
  [Service]
  OOMScoreAdjust=0
  ```
  `/etc/systemd/user.conf.d/oom-parity.conf`
  ```ini
  [Manager]
  DefaultOOMScoreAdjust=0
  ```
- For PM2 apps, run the PM2 daemon as a system service (`pm2-<user>.service`, with
  `PM2_HOME` set there) so it is not in the unit's cgroup. host-run logs a loud
  `PM2_DAEMON_NOT_SYSTEM_SERVICE` warning after a successful deploy when it is not; the
  deploy's result is unaffected.

## Check a host

- Run `deploy-kit target-state --json` from the operator machine. Its `linger`, `preflight` and `proofReadable` fields report these prerequisites read-only. Exit 75 means the host could not be read.
- Run `deploy-kit on-host-status <run-id> --json` to classify one run on the host.
