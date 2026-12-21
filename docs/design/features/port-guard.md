---
kind: design
summary: "How deploy-kit port-guard decides whether a port is free or held by the expected pm2 process tree, and how to wire it into preRestartChecks"
owner: architect
reviewed: 2026-12-20
---
# port-guard (shared-host port-conflict guard)

## What it does

`deploy-kit port-guard <port> <pm2-process-name>` fails when a process outside the named pm2 tree holds the port. It stops a reload from taking the wrong process offline on a shared host.

## How it works

On a multi-tenant host, a stale/unrelated process can end up squatting on the port
your app is about to (re)claim — the reload then either fails or, worse, silently
takes the WRONG process offline. `deploy-kit port-guard <port> <pm2-process-name>`
checks who currently holds `<port>`:

- nothing listening → exit 0 (free)
- every listener is `<pm2-process-name>`'s pm2 process or a descendant PID (BFS via
  `pgrep -P` / `ps --ppid`) → exit 0 (safe to reload)
- any listener is a foreign process → exit 1, naming the squatting PID(s)
- neither `lsof` nor `ss` is present on the host → exit 1 (**fails closed**; an
  unverifiable guard is not a passed guard)

It's a plain check command, so wire it into `preRestartChecks` (it then runs on the
target immediately before the restart, gating it):

```json
"preRestartChecks": [
  { "name": "port-safe", "command": "npx deploy-kit port-guard 3006 towerpower-app" }
]
```

## Rules

- F1. A port with no listener exits 0. Guard: `src/__tests__/port-guard.test.ts`.
- F2. A port held only by the pm2 process or a descendant exits 0. Guard: `src/__tests__/port-guard.test.ts`.
- F3. A foreign listener exits 1 and names the PID(s). Guard: `src/__tests__/port-guard.test.ts`.
- F4. Neither `lsof` nor `ss` present exits 1 (fails closed). Guard: `src/__tests__/port-guard.test.ts`.

## Where it lives

- Implementation: `src/port-guard.js` (`checkPortGuard`). CLI parsing (positional, no flags): `src/cli.js`.

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The command shipped in 0.10.0.
