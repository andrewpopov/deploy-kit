# @andrewpopov/deploy-kit

Hook-driven deploy pipeline, remote PM2 ops CLI, and Cloudflare tunnel launcher
for self-hosted Node services: apps that run under PM2 on a single box (a
Raspberry Pi, a home server, a small VPS) and deploy by `git pull`. One JSON
config per app replaces a hand-rolled `deploy.sh`: the kit runs
stash, pull, install, backup, migrate, build, restart, health-gate, with
the safety behavior those scripts usually lack (the backup gates the migration,
paused apps are resumed on any failure, deploys are locked and health-verified).

## Install

Pin an exact published version. Versions are immutable. Never use a range or a branch.

```
npm install @andrewpopov/deploy-kit@0.41.0 --save-exact
```

The package comes from the fleet registry. Point the scope at it in `.npmrc`:

```
@andrewpopov:registry=https://npm.tail615381.ts.net/
```

Needs Node 20 or newer. How a version is released and picked up: [docs/guides/operations.md](./docs/guides/operations.md).

## Quick start

```
npx deploy-kit init          # scaffold .deploy-kit.config.json + scripts block
# edit the config for your app...
npx deploy-kit deploy --dry-run   # print the exact command stream, run nothing
npx deploy-kit deploy             # run it for real
npx deploy-kit deploy --branch feature/demo  # one-run branch override
```

## Configure

Drop a `.deploy-kit.config.json` in the repo root (or run `deploy-kit init`):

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

## Documentation

All other documentation is under [docs/](./docs/README.md), which maps every doc.

- [Overview](./docs/architecture/overview.md): components, topology, flows.
- [Operations](./docs/guides/operations.md): release, install, rollback, runbooks.
- Reference: [CLI](./docs/reference/cli.md), [config](./docs/reference/config.md), [exit codes](./docs/reference/exit-codes.md), [state files](./docs/reference/state-and-records.md), [API](./docs/reference/api.md).
- Features (release layout, `--on-host`, monitoring, guards and more): the Feature index in [docs/README.md](./docs/README.md#feature-index).
- Rules for agents: [.agents/project-guidelines.md](./.agents/project-guidelines.md).

## Project policies

See [Contributing](./CONTRIBUTING.md), [Support](./SUPPORT.md), and the
[Security Policy](./SECURITY.md). This package is licensed under [MIT](./LICENSE).
