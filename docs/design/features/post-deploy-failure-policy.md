---
kind: design
summary: "What rollback, remain-active and manual do when a release-layout postDeployChecks entry fails, and the recovery outcomes and events they produce"
owner: architect
reviewed: 2026-12-20
---
# Post-deploy failure policy

## What it does

Every release-layout `postDeployChecks` entry chooses what happens when its command fails: `rollback`, `remain-active` or `manual`. The choice decides whether the previous release returns and what the delivery event reports.

## How it works

Every release-layout `postDeployChecks` entry must choose what happens when its
command fails:

```json
"postDeployChecks": [
  { "name": "public-smoke", "command": "npm run smoke:prod", "onFailure": "rollback" }
]
```

- `rollback` stops and confirms DB writers when a migration ran, flips `current`
  to the prior release, restores the pre-migration backup, restarts, and verifies
  the prior release. If any recovery gate fails, the command escalates to
  `MANUAL RECOVERY REQUIRED` and the journal moves to `post-deploy-rollback-failed`,
  which blocks the next deploy until reconciled. The two ways it can fail are kept
  distinct in `recoveryOutcome` and in the event's `appsState`:
  - `rollback-failed-running` (`appsState: running`): the pointer and DB were
    restored but the prior release did not pass verification. Every app is online
    from the prior release (deploy-kit starts them again if one is offline or still
    running from the failed candidate) and an alert fires.
  - `rollback-failed-not-started` (`appsState: not-running`): the target was
    restored but its apps are still not confirmed running from it, or PM2 could not be
    read. The event names the rollback target as the active release, not the candidate.
  - `rollback-failed` (`appsState: not-restarted`): the DB restore, the pointer
    flip-back, or the writer stop could not be confirmed. The apps stay stopped,
    because old code on an unknown schema may be wrong, and the alert says so.
  Whenever the rollback target restored cleanly, including a rollback that verified
  and ends `rolled-back`, deploy-kit re-runs the failed post-deploy check against it.
  If that fails too, the state's `recoveryNote` and the event's `note` read "check
  failed identically on both releases: likely the check or its environment, not the
  release" (an expired smoke key, for example). The outcome is unchanged.
- `remain-active` keeps the already activation-verified candidate serving but
  records the deployment as degraded.
- `manual` also leaves the verified candidate serving, records a failed deployment,
  and names the unresolved operator decision explicitly.

The on-host journal is written at failure, before rollback, and at the terminal
outcome. A configured `deliveryEvent.command` then receives a `failed` or
`degraded` event with the failed check, attempted revision, active release or
revision, recovery policy/outcome, and only the redacted backup leaf reference.
A failed rollback is also logged as an `ALERT:` error line and delivered as the
same `failed` event (with `appsState` and `note`), which `announce-discord`
renders as a distinct "automatic rollback failed" message; without a
`deliveryEvent.command` only the log line and the journal record it. Because most
apps route that event to their own release channel, any `rollback-failed*` outcome
also posts one message straight to the fleet alert webhook when `DISCORD_ALERT_WEBHOOK`
is set in deploy-kit's own environment, using the `alert-discord` sender. The URL is
passed to it through the environment, never argv or a log line, and a send failure
only warns: it never changes the outcome or the thrown error.
A failed event sink is warned but cannot change the chosen recovery action; the
journal remains the durable local record. A hard interruption during post-deploy
rollback is recognized on the next invocation and blocks a new deploy until
reconciled — same as an interrupted `migrated`/`flipped` journal (see above);
only an interrupted `stopped` journal recovers automatically.

## Rules

- F1. Every `postDeployChecks` entry under the release layout names `onFailure`. A missing value is a config error. Guard: `src/__tests__/config-validation.test.ts`.
- F2. `rollback` that cannot verify the prior release ends in `MANUAL RECOVERY REQUIRED` and the journal moves to `post-deploy-rollback-failed`, which blocks the next deploy. Guard: `src/__tests__/release.test.ts`.
- F3. A failed event sink is warned and never changes the chosen recovery action. Guard: `src/__tests__/release.test.ts`.
- F4. Any `rollback-failed*` outcome posts to the fleet alert webhook when `DISCORD_ALERT_WEBHOOK` is set in deploy-kit's own environment. The URL passes through the environment only, and a send failure only warns. Guard: no guard.

## Where it lives

- Policy and recovery: `src/release.js`. Result fields (`recoveryOutcome`, `appsState`): `src/deploy-result.js`.
- Event sinks: `src/announce-discord.js`, `src/alert-discord.js` (see [discord-sinks.md](discord-sinks.md)).

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). Policies shipped in 0.8 with `postDeployChecks`.
