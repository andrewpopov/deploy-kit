---
kind: guide
summary: "Known deploy-kit failure symptoms and their fixes: health probe, first PM2 start, lock held, hung deploys, config errors and rolled-back migrations"
owner: architect
reviewed: 2026-12-20
---
# Troubleshooting

Each item is a symptom, its cause and the fix. Longer recovery procedures are in [operations.md](operations.md#runbooks).

- **Health probe returns 301, deploy fails as unhealthy.** The app force-redirects
  plain http to https behind a TLS-terminating proxy. Set
  `"healthHeaders": {"X-Forwarded-Proto": "https"}` so the localhost curl gets the
  real 200. (Since 0.3.1.)
- **First deploy of a brand-new PM2 process fails at restart.** `pm2 restart`
  requires the process to already exist. Set `ecosystemFile` so the deploy uses
  `pm2 start <file> --only <name> --update-env || pm2 restart <name> --update-env`.
  The environment refresh is required when the ecosystem file derives a release
  ID or other deploy-time configuration. (Since 0.3.0.)
- **"Another deploy holds the lock".** A previous deploy is still running, or one
  died without releasing. A lock older than `stepTimeoutSeconds * 4` (~2h by
  default) is taken over automatically on the next run — this is what recovers a
  cron `monitor` that wedged mid-run and would otherwise leave every later run
  exiting `2` forever. Inside that window, wait or pass `--steal-lock` to force
  past it.
- **Deploy hangs.** A wedged Tailscale/ssh route. The ssh `ConnectTimeout` bounds
  the connect; set `stepTimeoutSeconds` to bound a long-running remote command.
- **"Invalid deploy-kit config: unknown key …".** A typo or a removed key. The
  error lists valid keys / the migration. `ensureTunnelOnDeploy` → `ensureApps`.
- **A migration ran but you rolled the code back.** `deploy-kit rollback` reverts
  code only. Restore data with your db-backup restore command (the rollback prints
  a reminder when a `backup` hook is configured).

## How we got here

- 2026-12-20: replaces the README "Troubleshooting" section (BRAIN-5082, BRAIN-5105).
