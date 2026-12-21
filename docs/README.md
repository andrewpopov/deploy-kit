# deploy-kit docs

Durable docs only. This is the system manual: an agent can learn the package from `docs/` alone. Release notes live in `CHANGELOG.md`. The root `README.md` is the short front page. Rules for agents are in `.agents/project-guidelines.md`.

| Folder | What it holds | Default kind |
|---|---|---|
| [architecture/](./architecture/) | Components, runtime topology, data stores, dependencies and main flows | architecture |
| [guides/](./guides/) | Operations (build, release, install, rollback, runbooks), troubleshooting, host setup, config examples | guide |
| [reference/](./reference/) | CLI commands, config keys, exit codes, state files, programmatic API | reference |
| [design/](./design/) | Specs for how deploy-kit features behave, one doc per feature, plus the on-host spec | design |
| [surveys/](./surveys/) | Dated reviews of the code or its design | survey |

## Anchors

Start with these. Each one owns a topic; other docs link to it.

- [architecture/overview.md](./architecture/overview.md): what the parts are and how they fit.
- [guides/operations.md](./guides/operations.md): how to build, release, install, roll back and recover. Rollback is at `#rollback`.
- [reference/cli.md](./reference/cli.md), [reference/config.md](./reference/config.md), [reference/exit-codes.md](./reference/exit-codes.md): every command, key and exit code.
- [reference/state-and-records.md](./reference/state-and-records.md): every file deploy-kit writes.
- [design/on-host-spec.md](./design/on-host-spec.md): the vetted spec for `deploy --on-host`.

## Where does X go

| You have | It goes in |
|---|---|
| A new command or flag | `reference/cli.md`, plus `reference/exit-codes.md` |
| A new config key | `reference/config.md` |
| A new file the kit writes | `reference/state-and-records.md` |
| How a feature behaves and why | a doc in `design/features/`, plus a row in the Feature index below |
| A procedure for an operator | `guides/` (long ones get their own file) |
| A new component or flow | `architecture/overview.md` |
| A release note | `.changes/unreleased/` (a fragment), never `docs/` |

## Feature index

| Feature | What it covers |
|---|---|
| [Auto-cut (cut a release before deploying)](design/features/auto-cut.md) | How opt-in auto-cut cuts, merges and deploys a release from the controller checkout, what it records for crash recovery and how failures read |
| [A deploy ships the config of the commit it deploys](design/features/config-from-commit.md) | How deploy-kit re-reads .deploy-kit.config.json from the commit being shipped, which fields must not differ, and what is refused |
| [Deploy safety behavior](design/features/deploy-safety.md) | The safety guarantees of a legacy in-place deploy: rollback pointer gate, backup before migrate, db-bound pause, locking, ssh timeouts and the health gate |
| [Discord sinks (alert-discord, announce-discord)](design/features/discord-sinks.md) | How the bundled alert-discord and announce-discord commands consume the monitor alert and delivery-event JSON and which failures exit 0 |
| [Migrating a host between layouts (layout migrate)](design/features/layout-migrate.md) | How deploy-kit layout migrate converts a host between the legacy checkout and the release layout, what it refuses and how a crash is handled |
| [Monitoring (deploy-kit monitor)](design/features/monitoring.md) | How deploy-kit monitor runs fleet checks on a cron, debounces them per check, batches one alert event and picks its exit code |
| [On-host deploys (--on-host)](design/features/on-host-deploys.md) | How deploy --on-host runs the release-layout pipeline in a transient systemd user unit on the host, its exit codes, controller request gates, recover and run ids |
| [Skipping a no-op migration](design/features/pending-migrations-skip.md) | How hooks.pendingMigrations and hooks.migrationsExclusive let a release deploy skip migrate and keep a later rollback code-only |
| [port-guard (shared-host port-conflict guard)](design/features/port-guard.md) | How deploy-kit port-guard decides whether a port is free or held by the expected pm2 process tree, and how to wire it into preRestartChecks |
| [Post-deploy failure policy](design/features/post-deploy-failure-policy.md) | What rollback, remain-active and manual do when a release-layout postDeployChecks entry fails, and the recovery outcomes and events they produce |
| [Release layout (artifact-first deploys)](design/features/release-layout.md) | How the opt-in release layout builds an immutable release, flips the current symlink, recovers from interruptions and differs from the legacy in-place deploy |
| [Repository guards (verify-tunnel-config, verify-no-secrets)](design/features/repository-guards.md) | How verify-tunnel-config and verify-no-secrets read deploy-kit.guards.json, what each rule kind checks and the matching rules for cloudflared ingress |
| [Transition authority (opt-in fencing)](design/features/transition-authority.md) | How transitionAuthority makes a release-layout deploy or rollback ask a trusted operator command before each mutating transition |
| [verify-pins (did the pin you bumped actually install?)](design/features/verify-pins.md) | How verify-pins compares each pinned dependency with what node_modules holds, its statuses, workspace handling and the forbidGithubScope option |

Setup guides: [on-host host setup](guides/on-host-host-setup.md), [config examples](guides/config-examples.md), [troubleshooting](guides/troubleshooting.md).
