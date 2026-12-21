# Features

One design doc per feature. Every doc in this folder is listed below.

<!-- doc-index:begin -->
| Doc | Kind | Summary |
|---|---|---|
| [auto-cut.md](auto-cut.md) | design | How opt-in auto-cut cuts, merges and deploys a release from the controller checkout, what it records for crash recovery and how failures read |
| [config-from-commit.md](config-from-commit.md) | design | How deploy-kit re-reads .deploy-kit.config.json from the commit being shipped, which fields must not differ, and what is refused |
| [deploy-safety.md](deploy-safety.md) | design | The safety guarantees of a legacy in-place deploy: rollback pointer gate, backup before migrate, db-bound pause, locking, ssh timeouts and the health gate |
| [discord-sinks.md](discord-sinks.md) | design | How the bundled alert-discord and announce-discord commands consume the monitor alert and delivery-event JSON and which failures exit 0 |
| [layout-migrate.md](layout-migrate.md) | design | How deploy-kit layout migrate converts a host between the legacy checkout and the release layout, what it refuses and how a crash is handled |
| [monitoring.md](monitoring.md) | design | How deploy-kit monitor runs fleet checks on a cron, debounces them per check, batches one alert event and picks its exit code |
| [on-host-deploys.md](on-host-deploys.md) | design | How deploy --on-host runs the release-layout pipeline in a transient systemd user unit on the host, its exit codes, request gates, recover and run ids |
| [pending-migrations-skip.md](pending-migrations-skip.md) | design | How hooks.pendingMigrations and hooks.migrationsExclusive let a release deploy skip migrate and keep a later rollback code-only |
| [port-guard.md](port-guard.md) | design | How deploy-kit port-guard decides whether a port is free or held by the expected pm2 process tree, and how to wire it into preRestartChecks |
| [post-deploy-failure-policy.md](post-deploy-failure-policy.md) | design | What rollback, remain-active and manual do when a release-layout postDeployChecks entry fails, and the recovery outcomes and events they produce |
| [release-layout.md](release-layout.md) | design | How the opt-in release layout builds an immutable release, flips the current symlink, recovers from interruptions and differs from the legacy in-place deploy |
| [repository-guards.md](repository-guards.md) | design | How verify-tunnel-config and verify-no-secrets read deploy-kit.guards.json, what each rule kind checks and the matching rules for cloudflared ingress |
| [transition-authority.md](transition-authority.md) | design | How transitionAuthority makes a release-layout deploy or rollback ask a trusted operator command before each mutating transition |
| [verify-pins.md](verify-pins.md) | design | How verify-pins compares each pinned dependency with what node_modules holds, its statuses, workspace handling and the forbidGithubScope option |
<!-- doc-index:end -->
