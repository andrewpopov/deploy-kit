---
kind: design
summary: "How deploy-kit layout migrate converts a host between the legacy checkout and the release layout, what it refuses and how a crash is handled"
owner: architect
reviewed: 2026-12-20
---
# Migrating a host between layouts (layout migrate)

## What it does

`deploy-kit layout migrate --to releases|legacy [--dry-run]` converts a host's `projectDir` between the legacy in-place checkout and the release layout, and back.

## How it works

`deploy-kit layout migrate --to releases|legacy [--dry-run]` converts a host's `projectDir` between the legacy
in-place checkout and the release layout, and back. It needs `hostLock` (both locks are taken), a `layout`
block, an `ecosystemFile` whose `cwd` is `<projectDir>/current`, and `layout.legacyEcosystemFile`: a second,
checkout-tracked ecosystem file (relative path) whose `cwd` for every app is `<projectDir>` itself, which the
reverse restarts from, since `current` no longer exists then. It only renames: live shared data keeps
its inode, and the original checkout is kept as `<projectDir>/.legacy-checkout`.

Forward refuses unless there is no marker, the checkout is clean at a known sha (apart from `sharedPaths`),
there is no deploy recovery journal or unresolved record, the legacy ecosystem file exists with every app's `cwd` at
the project root (the check evaluates the file with `node`, and the marker records it for the reverse), and every shared path exists, is untracked and is on
the root's filesystem. A layout name (`repo.git`, `releases`, `shared`, `current`, `previous`) or `.legacy-checkout`
already in `projectDir` refuses (`layout-dirs-absent`), unless the checkout tracks that name in `HEAD`: it is then
checkout content, moved first (`reserve` step, which also creates `.legacy-checkout`) so the layout can create its own.
Steps, each journaled in `layout-migrate.journal.json` before it runs: `worktree`
(bare `repo.git` plus `releases/<id>` at the live sha), `shared` (move each shared path into `shared/`, leaving
a symlink behind), `build` (the configured install/generate/build hooks in the new release), `pointers`
(`current`), `legacy` (rename the old content into `.legacy-checkout`, leave a copy of the ecosystem file),
`marker` (records the sha for the reverse), `restart` (stable ecosystem), then verification (marker, `current`
sha, health 200, shared inodes unchanged).

Reverse restores the checkout, moves the shared data back (never an older snapshot), removes `current`,
`previous` and the marker, deletes and restarts the pm2 apps from the restored legacy ecosystem file (`hooks.restart` is not used) and checks
`HEAD`, `deploy-kit git`, health, that pm2's `pm_cwd` for each app is the project root and, when
`layout.runningShaCommand` is set, that the app reports the forward-time sha. The legacy ecosystem file is
validated before anything is stopped; a reverse that cannot restart in the legacy checkout refuses
(`legacy-ecosystem-cwd-root`). It refuses with `layout-reverse-after-deploy` once `current` is not the release
forward created (a deploy ran since: the database may have migrated). `repo.git`, `releases/` and `shared/` are
left in place, except a name the checkout tracks: its layout directory is cleared (empty directories only; the
reverse refuses with `layout-dir-clearable:<name>` if it holds other files) and the tracked entry returns in an
`unreserve` step.

A crash leaves the journal; every later run refuses with `layout-migrate-interrupted` and prints the commands
that undo the journaled steps. Nothing resumes on its own. `--dry-run` runs the read-only precondition commands
and prints every command it would run. The result is JSON `{direction, sha, steps, verified}`; exit 0 verified,
3 refused, 2 failed (journal kept).

## Rules

- F1. The migration only renames. Live shared data keeps its inode. Guard: `src/__tests__/layout-migrate.test.ts`.
- F2. Both locks are taken. The command needs `hostLock`, a `layout` block, an `ecosystemFile` whose `cwd` is `<projectDir>/current` and `layout.legacyEcosystemFile`. Guard: `src/__tests__/layout-migrate.test.ts`.
- F3. Each step is journaled in `layout-migrate.journal.json` before it runs. A crash leaves the journal and every later run refuses with `layout-migrate-interrupted`. Nothing resumes on its own. Guard: `src/__tests__/layout-migrate.test.ts`.
- F4. The reverse refuses with `layout-reverse-after-deploy` once `current` is not the release the forward run created. Guard: `src/__tests__/layout-migrate.test.ts`.

## Where it lives

- Implementation: `src/layout-migrate.js` (`migrateLayout`). CLI dispatch: `src/cli.js` (`layout`).
- Exit codes: [../../reference/exit-codes.md](../../reference/exit-codes.md).

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The command shipped in 0.33.0 (BRAIN-636 D9).
