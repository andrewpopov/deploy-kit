---
kind: guide
summary: "Three worked .deploy-kit.config.json examples: ssh app plus worker, build before migrate behind a TLS proxy, and local mode with an ecosystem file"
owner: architect
reviewed: 2026-12-20
---
# Config examples

Keys are defined in [../reference/config.md](../reference/config.md).

## ssh mode — app + worker, both db-bound

```json
{
  "host": "shop@pi",
  "projectDir": "/srv/shop",
  "appNames": ["shop-app", "shop-worker"],
  "dbBoundApps": ["shop-app", "shop-worker"],
  "tunnelName": "shop-tunnel",
  "ensureApps": ["shop-tunnel"],
  "healthChecks": [{ "port": 3001, "path": "/worker/health" }],
  "hooks": {
    "backup": "npx db-backup backup --prod --allow-missing",
    "migrate": "npm run db:migrate:prod",
    "build": "npm run build"
  }
}
```

## build before migrate, proxy health headers

```json
{
  "host": "blog@pi",
  "projectDir": "/srv/blog",
  "appNames": ["blog-app"],
  "dbBoundApps": ["blog-app"],
  "buildBeforeMigrate": true,
  "healthHeaders": { "X-Forwarded-Proto": "https" },
  "hooks": {
    "backup": "npx db-backup backup --prod",
    "migrate": "npm run db:migrate:prod",
    "build": "npm run build"
  }
}
```

## local mode — ecosystem file, pre-deploy disk check

```json
{
  "mode": "local",
  "projectDir": "/srv/kiosk",
  "branch": "main",
  "appNames": ["kiosk-app"],
  "dbBoundApps": ["kiosk-app"],
  "tunnelName": "kiosk-tunnel",
  "ensureApps": ["kiosk-tunnel"],
  "ecosystemFile": "ecosystem.config.cjs",
  "preDeployChecks": [
    { "name": "disk", "command": "test \"$(df -Pk /srv/kiosk | awk 'NR==2{print $4}')\" -ge 512000" }
  ],
  "port": 3003,
  "hooks": {
    "install": "pnpm install --frozen-lockfile",
    "backup": "bash scripts/backup-db.sh",
    "migrate": "pnpm --filter @kiosk/api db:migrate",
    "build": "pnpm build"
  }
}
```

## How we got here

- 2026-12-20: replaces the README "Examples" section (BRAIN-5082, BRAIN-5105).
