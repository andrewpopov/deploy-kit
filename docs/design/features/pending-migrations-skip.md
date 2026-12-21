---
kind: design
summary: "How hooks.pendingMigrations and hooks.migrationsExclusive let a release deploy skip migrate and keep a later rollback code-only"
owner: architect
reviewed: 2026-12-20
---
# Skipping a no-op migration

## What it does

A release deploy can prove that a migration is a no-op and skip `hooks.migrate`. A skipped migration leaves `migrated: false`, so a later failure rolls code back without restoring the database.

## How it works

Without `hooks.pendingMigrations`, a release deploy marks the database `migrated`
before it runs `hooks.migrate`, because a migration that fails partway may have
touched the schema. That is the right default, but it also means a code-only
deploy whose migrate hook did nothing still restores the backup if a later check
fails, and a failing restore leaves the apps stopped.

`hooks.pendingMigrations` lets the app prove the migration is a no-op:

```json
"hooks": {
  "backup": "npm run db:backup",
  "migrate": "npm run db:migrate:prod",
  "restore": "npm run db:restore",
  "pendingMigrations": "node scripts/pending-migrations.mjs"
}
```

**Probe contract.** The command runs in the candidate release after the backup,
with `dbBoundApps` stopped, immediately before `hooks.migrate`. It must exit `0`
and print, as its last non-empty stdout line, the pending count as a bare
base-10 integer (`0`, `3`). The whole line must be digits: ` 0`, `0 `, `-1`,
`1e0` and `0 extra` are all "unknown". Only an exact `0` skips the migrate hook;
`migrated` stays `false`, the journal records `migrationsPending: 0`, and the
step list shows `migrate-skipped`. A recovery then flips `current` back and
resumes the previous release with **no** DB restore. A count above `0` runs
`hooks.migrate` as today. A non-zero exit, a timeout (`stepTimeoutSeconds`), empty
or malformed output all count as unknown: deploy-kit warns, journals
`migrated: true` first, and runs `hooks.migrate` (unless `transitionAuthority` is
configured and the probe exits non-zero; see `hooks.pendingMigrations` in [../../reference/config.md](../../reference/config.md)). `--dry-run` never runs the probe
and plans the migrate step.

**What `0` must mean.** deploy-kit cannot check this, so the probe has to:
report pending migrations by the **same selection rules as your migrator** (same
database, schema, candidate migration files), and exit non-zero on a divergent or
unreadable history. Equal row counts are not enough: candidate `{A,B}` against
applied `{A,C}` has no pending *count* difference but is not "nothing to do". `0`
means the entire migrate hook can safely be omitted, **including any seed or other
work you bundled into it**. If you do bundle such work, do not use this hook.

**Isolation assumption.** Skipping is only safe if nothing else changes the schema
between the backup and a rollback: your app has exclusive ownership of schema
migrations across backup, probe, migrate and rollback. The deploy lock is scoped
to the target and project path, can be disabled, stolen or expire, and an empty
`dbBoundApps` confirms "writers stopped" trivially, so it does not exclude every
schema race. A database shared across deploy roots, or migrated by an external
tool, needs its own coordination covering that interval.

The probe is read at the release layout only; the legacy pipeline has no migrated
marker or restore to protect, ignores the hook; `loadConfig` logs a warning saying so.

### Probe first (`migrationsExclusive`)

With `hooks.migrationsExclusive: true`, `hooks.pendingMigrations` and `hooks.migrate` set, the probe runs
**first**: after the build and release checks, in the candidate, read-only, with `dbBoundApps` still running
(step `pending-migrations-probe`, class `read-only`). It is parsed exactly as above.

- **Exactly `0`:** the writer stop, the backup and `migrate` are skipped. `migrated` stays `false`,
  `migrationsPending` is `0`, and the deploy flips and restarts. Recovery is code-only: `flip-back`, never a restore.
- **Unknown (failed probe, even one that printed `0`, or unparseable output) or a count above `0`:** the usual
  stop, backup, migrate and restore-on-failure path. The probe is not run a second time.

Without `migrationsExclusive` the order is unchanged (stop, backup, probe, migrate).

**Precondition.** Nothing else may migrate this database between the probe and the flip: no migrate-on-boot,
no manual migration. If one does, a code-only rollback can meet a schema the previous release does not understand.

## Rules

- F1. Only an exact base-10 integer `0` as the last non-empty stdout line of a zero-exit `hooks.pendingMigrations` probe skips `hooks.migrate`. Anything else (non-zero exit, timeout, malformed output) is "unknown" and runs `hooks.migrate`. Guard: `src/__tests__/release.test.ts`.
- F2. With `hooks.migrationsExclusive: true`, `hooks.pendingMigrations` and `hooks.migrate` set, the probe runs first, read-only, with writers up. An exact `0` skips the writer stop, the backup and the migrate. Guard: `src/__tests__/probe-first.test.ts`.
- F3. The legacy layout ignores `hooks.pendingMigrations`; `loadConfig` warns. Guard: `src/__tests__/config-validation.test.ts`.
- F4. `--dry-run` never runs the probe and plans the migrate step. Guard: no guard.

## Where it lives

- Probe and journal: `src/release.js` (`migrationsPending`, step `migrate-skipped`, step `pending-migrations-probe`).
- Config keys: `src/config.js` (`HOOKS_TYPES`); table in [../../reference/config.md](../../reference/config.md).

## Known gaps

deploy-kit cannot check what `0` means. The probe must use the same selection rules as the migrator and exit non-zero on a divergent or unreadable history.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The probe shipped in 0.30.0 and probe-first in 0.33.0.
