---
kind: design
summary: "How the bundled alert-discord and announce-discord commands consume the monitor alert and delivery-event JSON and which failures exit 0"
owner: architect
reviewed: 2026-12-20
---
# Discord sinks (alert-discord, announce-discord)

## What it does

Two opt-in commands consume the stdin-JSON contracts of `monitor.alert` and `deliveryEvent` and post to a Discord webhook. The monitor and the deploy pipeline stay policy-free: they only hand JSON to a command.

## How it works

`monitor.alert` is deliberately **policy-free**: `monitor.js`/`checks.js` only know
how to hand the batched alert JSON to whatever `command` you configure — they have
no idea what Discord, Slack, or PagerDuty are, and this stays true after adding
`alert-discord`. What ships is a *consumer* of that same stdin-JSON contract, exactly
like a hand-rolled `curl` one-liner would be, just bundled so a project doesn't have
to hand-roll it:

```json
"monitor": {
  "alert": { "command": "npx deploy-kit alert-discord" }
}
```

It reads the batched alert event on stdin, resolves the webhook URL from
`process.env.DISCORD_ALERT_WEBHOOK` (override the env var name with
`--webhook-env NAME`), and POSTs with a 10s timeout. Use `--service NAME` or
`DISCORD_ALERT_SERVICE` to brand the message. Input is bounded to 256 KiB and
output to Discord's 2,000-character limit. Invalid or empty input is
non-retryable and exits `0`, preventing a poison batch from remaining in the
monitor outbox forever. An unset env var or a failed/timed-out POST remains a
genuine delivery failure and exits non-zero. The webhook URL is never logged.

### `announce-discord` — bundled release sink (opt-in convenience, not a policy change)

The RELEASE counterpart to `alert-discord`, modeled 1:1 on it. `deliveryEvent`
is likewise deliberately **policy-free**: `deploy.js`/`release.js` only know how
to pipe the post-deploy event JSON to whatever `command` you configure, run
`tolerate: true` so a broken sink never fails the deploy. `announce-discord` is
just a bundled *consumer* of that stdin-JSON contract:

```json
"deliveryEvent": { "command": "npx deploy-kit announce-discord" }
```

It reads the delivery event on stdin (`{event:'deployment', status, branch,
revision, deployedAt, failedCheck?, activeRevision?, activeRelease?, recovery?,
backupReference?}` — see `deploy.js`/`release.js`) and renders success, degraded,
and failed recovery outcomes distinctly.
When either deploy layout captured a safe backup id, `backupReference` contains
only its opaque leaf label; host paths and unsafe/noisy output are omitted. It
resolves the webhook URL from `process.env.DISCORD_RELEASE_WEBHOOK` (override with
`--webhook-env NAME`), picks a service name from `--service NAME` /
`DISCORD_RELEASE_SERVICE` / `DISCORD_ALERT_SERVICE` (default `app`), formats
`🚀 \`<service>\` deployed \`<branch>@<shortsha>\` at <time>`, and POSTs it with
a 10s timeout — zero runtime deps, using Node's built-in `fetch`. The webhook
URL is never logged.

**Asymmetric vs `alert-discord` on purpose**: a release announcement is opt-in
decoration on top of an *already-tolerated* `deliveryEvent` step, not the
incident route itself. So an unset `DISCORD_RELEASE_WEBHOOK` prints
`announce-discord: DISCORD_RELEASE_WEBHOOK not set — skipping release
announcement` and **exits 0** — a missing release channel is a skip, never a
reason to turn a healthy deploy red. Malformed stdin and a failed/timed-out
POST are likewise a clear stderr warning and exit `0`. `alert-discord` also
drops malformed input because it cannot become valid on retry, but a missing
webhook or failed POST is retryable and exits non-zero because a broken
incident route is itself a problem.

## Rules

- F1. `alert-discord` reads at most 256 KiB, truncates output to Discord's 2,000 characters and posts with a 10 second timeout. Guard: `src/__tests__/alert-discord.test.ts`.
- F2. `alert-discord` exits 0 on invalid or empty input (a poison batch must not retry forever). An unset webhook variable or a failed POST exits non-zero. Guard: `src/__tests__/alert-discord.test.ts`.
- F3. `announce-discord` always exits 0: an unset webhook, malformed stdin or a failed POST is a stderr warning. Guard: `src/__tests__/announce-discord.test.ts`.
- F4. Neither command logs the webhook URL. Guard: `src/__tests__/alert-discord.test.ts`.

## Where it lives

- `src/alert-discord.js` (defaults: env `DISCORD_ALERT_WEBHOOK`, service `deploy-kit`, `DISCORD_ALERT_SERVICE`). `src/announce-discord.js` (defaults: env `DISCORD_RELEASE_WEBHOOK`, service `app`, `DISCORD_RELEASE_SERVICE`, then `DISCORD_ALERT_SERVICE`).
- Neither command reads `.deploy-kit.config.json`.

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). `alert-discord` shipped in 0.11.0.
