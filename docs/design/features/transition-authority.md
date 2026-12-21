---
kind: design
summary: "How transitionAuthority makes a release-layout deploy or rollback ask a trusted operator command before each mutating transition"
owner: architect
reviewed: 2026-12-20
---
# Transition authority (opt-in fencing)

## What it does

With `transitionAuthority: { command, scope, timeoutSeconds? }` set, a release-layout deploy or rollback asks a trusted operator command before each mutating transition.

## How it works

Set `transitionAuthority: { command, scope, timeoutSeconds? }` to make a
release-layout deploy or rollback ask a trusted operator command before each
mutating transition. `command` is yours; `scope` is an opaque host-owned string;
`timeoutSeconds` is an integer 1..300 (default 30). deploy-kit writes one JSON
request to the command's stdin and requires a JSON ACK with digest, receipt and
operation IDs; see `TransitionAuthorityConfig`, `TransitionRequest` and
`TransitionAck` in `src/index.d.ts` for the field list. Begin is acknowledged as
AUTHORIZED; run persists MUTATING before effects. Completion requires exact
40-character SHA verification and an acknowledged complete request. Each request
declares its effects conservatively. Recovery operations use fresh IDs and link
to the failed parent operation. A pending RPC
is reconciled by a send that ends the invocation. Interrupted recovery runs only
for a strictly versioned, matching `stopped` state with the actual previous full
SHA, and ends the invocation (it is not a new deploy success). Saved interrupted
migrated, flipped, post-hook and manual states require manual assessment; this
does not disable fenced rollback during a still-running failed deployment.

Your host adapter MUST supply external lifetime exclusion, idempotent exact
request replay and conflict detection, current-head checks, and non-restored
authority, issuer, repository and environment binding wherever you require them.
The package client does NOT implement a production signer, head authority or a
Done authorization; keys, custody and app policy stay outside the package. The
runtime lock TTL alone is not lifetime exclusion. The adapter must remain usable
when the consuming application API is unavailable during rollback.

Supported: release-layout v1 `deploy` and `rollback`, local and SSH. Legacy and
remote-specific mutators reject early when configured; `lock: false` and lock
steal are forbidden. Unconfigured behaviour is unchanged. `--dry-run` plans
without real authority effects and is not proof of authorization.

State lives in `.deploy-kit-transition-journal.json` and the versioned, protected
`.deploy-kit-state.json`, written with file fsync, rename and parent-directory
fsync before ACK. Never delete or edit journals to clear uncertainty. Assess old
or unversioned phase state by hand before first activation; there is no automatic
migration. With a protected `hooks.backup` or probe, the hook-running phase is
retained before execution; an uncertain phase write fails closed without recovery.

## Rules

- F1. Supported: release-layout v1 `deploy` and `rollback`, local and SSH. Legacy and remote-specific mutators reject early when configured. Guard: `src/__tests__/transition-authority-entrypoints.test.ts`.
- F2. `lock: false` and lock steal are forbidden when it is configured. Guard: `src/__tests__/transition-authority-entrypoints.test.ts`.
- F3. Request bytes and digests have one definition (the codec); the journal is written with file fsync, rename and parent-directory fsync before ACK. Guard: `src/__tests__/transition-operation-codec.test.ts`.
- F4. `--dry-run` plans without real authority effects and is not proof of authorization. Guard: no guard.
- F5. Never delete or edit journals to clear uncertainty. Guard: no guard.

## Where it lives

- Transport: `src/transition-authority.js`. Manager: `src/transition-operation.js`. Codec: `src/transition-operation-codec.js`. Storage: `src/transition-operation-storage.js`.
- Types: `TransitionAuthorityConfig`, `TransitionRequest`, `TransitionAck` in `src/index.d.ts`.
- State files on the target: `.deploy-kit-transition-journal.json`, `.deploy-kit-state.json`.

## Known gaps

The package ships no production signer, head authority or Done authorization. The host adapter owns lifetime exclusion, idempotent replay, head checks and issuer binding.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The feature shipped in 0.32.0 (PKG-266).
