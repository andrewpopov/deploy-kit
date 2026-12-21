---
kind: design
summary: "How deploy-kit re-reads .deploy-kit.config.json from the commit being shipped, which fields must not differ, and what is refused"
owner: architect
reviewed: 2026-12-20
---
# A deploy ships the config of the commit it deploys

## What it does

A deploy uses the `.deploy-kit.config.json` that sits in the commit it ships, not the one in the checkout deploy-kit runs from. A stale checkout (or the old checkout on a host that runs `deploy --on-host`) therefore cannot supply old hooks, checks, protections or monitor settings for a newer commit.

## How it works

**A deploy ships the config of the commit it deploys.** A config read from
`.deploy-kit.config.json` is re-read from the commit being shipped, once, first thing in `deploy()`,
`deployRelease()` and `deploy --on-host`, before preflight, locks, protections (`transitionAuthority`,
`onHost`), derived defaults (`verifyPins`, `buildBeforeMigrate`) and every check. So the CLI,
programmatic callers and a deploy-kit running on the host inside an old checkout all behave the same.
The final sha is settled up front: `--sha`; else the `requireVerifiedRef` tip; else the branch tip
(`config.branch`, or the remote's default branch), which is pinned as `--sha` so the target deploys
exactly that commit and refuses if the branch moved by the time it checks out. The file is read with
`git show` from the controller checkout (the exact sha is fetched from whichever remote the checkout
has; its remote names need not match `remote`) and goes through the same loader and validation. A
differing config prints
`deploy-kit: using .deploy-kit.config.json from <sha8> (the working tree differs)`. A commit without
the file is refused, as is a sha that could not be fetched (reported as a fetch failure, not a missing
file), and so is a sha whose `mode`, `host`, `projectDir`, `ssh`, `remote`, `branch`,
`requireVerifiedRef`, `autoCut` or `layout` differs from the working tree: those already chose the
target and ref. With auto-cut the sha does not exist yet, so the branch tip's config is used; the deploy is
refused if the cut changed the file, and if the cut had nothing to cut the tip it read ships
(refused if the branch moved). `rollback` and `recover` name no new commit and are
not re-resolved. There is no flag to deploy an uncommitted config; a config built in code
(`mergeConfig`, no file) is used as given. A real deploy whose config file was loaded from a
directory that is not a git checkout is refused (run it from a checkout); only a dry run plans with
such a file as is (warned). `--dry-run` contacts no remote: it resolves no tip, plans from the sha's config
when a `--sha` is already local, and fails closed when it is local without the file.

## Rules

- F1. The config is re-read once, first thing in `deploy()`, `deployRelease()` and `deploy --on-host`, before preflight, locks, protections and checks. Guard: `src/__tests__/ship-config.test.ts`.
- F2. The final sha is settled first: `--sha`, else the `requireVerifiedRef` tip, else the branch tip pinned as `--sha`. Guard: `src/__tests__/ship-config.test.ts`.
- F3. A commit without the file, a sha that cannot be fetched, or a sha whose `mode`, `host`, `projectDir`, `ssh`, `remote`, `branch`, `requireVerifiedRef`, `autoCut` or `layout` differs from the working tree is refused. Guard: `src/__tests__/ship-config.test.ts`.
- F4. `rollback` and `recover` name no new commit and never re-resolve the config. Guard: no guard.
- F5. No flag deploys an uncommitted config. A config built in code (`mergeConfig`, no file) is used as given. Guard: no guard.

## Where it lives

- Resolver: `src/ship-config.js` (`resolveShipConfig`), called from `src/cli.js` and from `src/on-host/operator.js`.
- Loader and validation it reuses: `src/config.js` (`loadConfig` with `configText`, `CONFIG_ORIGIN`).

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The behaviour shipped in 0.39.1 (PKG-318).
