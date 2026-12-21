---
kind: design
summary: "How verify-pins compares each pinned dependency with what node_modules holds, its statuses, workspace handling and the forbidGithubScope option"
owner: architect
reviewed: 2026-12-20
---
# verify-pins (did the pin you bumped actually install?)

## What it does

`deploy-kit verify-pins` fails when an installed dependency version differs from the version its manifest pins. It exists because `npm install` and `npm ci` do not re-resolve a `github:owner/repo#tag` dependency when only the tag changes.

## How it works

`npm install` does **not** re-resolve a `github:owner/repo#tag` dependency when
only the tag changes — the lockfile is keyed on the already-resolved commit. So
this sequence is silent and green, and leaves you running the old code:

```
pinned #v0.2.0  ->  installed 0.2.0
   (bump the manifest to #v0.3.0, npm install, exit 0)
pinned #v0.3.0  ->  installed 0.2.0      <-- manifest and reality disagree
```

For an ordinary dependency that is an annoyance. For a security kit it means a
fix you shipped, tagged, and deployed can silently not be running, with every
gate green. `deploy-kit verify-pins` turns that into a loud failure:

```
$ npx deploy-kit verify-pins
✗ MISMATCH  package.json  @andrewpopov/release-kit: pinned #v0.3.0 (want 0.3.0), installed 0.2.0
✗   fix: npm install "github:andrewpopov/release-kit#v0.3.0" --save
✗ verify-pins: 0 ok, 1 MISMATCH, 0 missing, 0 unverifiable (non-semver refs), 0 absent, 0 corrupt
```

Run at a workspace root — npm/yarn's `workspaces` field or pnpm's
`pnpm-workspace.yaml` — it checks the root manifest **and every workspace
member manifest**, naming which one each problem is in (the summary line adds
`across N manifests` once there's more than one):

```
$ npx deploy-kit verify-pins
✗ MISMATCH  packages/api/package.json  ghost-pkg: pinned #v1.0.0 (want 1.0.0), installed 0.9.0
✗   fix: npm install "github:andrewpopov/ghost-pkg#v1.0.0" --save
✗ verify-pins: 12 ok, 1 MISMATCH, 0 missing, 0 unverifiable (non-semver refs), 0 absent, 0 corrupt across 3 manifests
```

Each pin is resolved the way node does — walking up from its manifest's
directory through `node_modules/<name>` — but **bounded to the project**: a
workspace member's walk stops at (and includes) the workspace root, so hoisted
and pnpm's symlinked layouts both work, and the root's own pins (or any
standalone, non-workspace project's) never walk past their own directory at
all. A same-named package that only exists further up — an unrelated sibling
project's `node_modules`, say — is reported `missing`, not `ok`; the tool
never resolves past a `.git` directory either way. Pins whose ref is a branch
or a commit SHA — or a `semver:` RANGE (`semver:^1.0.0`, `semver:1.x`) — carry
no single assertable version; those are counted and printed as
**unverifiable** rather than dropped, so the summary never claims more
coverage than it has. An exact npm `semver:<version>` selector
(`semver:1.2.3`) and build metadata on a tag (`#v1.2.3+build.1`) ARE
verifiable — compared like an ordinary tag, with a leading `v` and build
metadata ignored on both the pin and the installed version (only the
prerelease identifier, if any, must match exactly). The INSTALLED version is
validated against the same semver grammar before that comparison — a garbage
installed `version` field (`1.2.3+`, `1.2.3+build..1`) is a `MISMATCH`, never
silently normalized down to something that happens to match.

A pin in `optionalDependencies` or `peerDependencies` that isn't installed at
all is reported **absent**, not `missing` — npm never guarantees either gets
installed (an optional dep can fail to build and is skipped; a peer dep is
often left for the consumer to provide), so an absent one doesn't fail the
run. A present-but-wrong-version optional/peer pin is still a `MISMATCH` and
still fails — `absent` only covers "never installed", not "installed wrong".
If `node_modules/<name>/package.json` EXISTS but can't be read or parsed,
that's reported **corrupt**, never `absent` — something IS on disk and it
isn't the package it claims to be, which fails the run for every dep field,
optional/peer included.

If the same package name is pinned in more than one dependency field of the
same manifest (e.g. both `dependencies` and `optionalDependencies`), only ONE
entry is reported, for the field npm gives effective precedence to —
currently just `optionalDependencies` winning over `dependencies` — so an
absent optional/peer duplicate is never also double-reported as a failing
`missing` for the same install.

**Registry versions are pins too.** An `@andrewpopov/*` dependency whose spec
is an exact semver (`"0.1.7"` — no range operator, no `npm:` alias) is checked
exactly like a tag pin: the installed `node_modules/<name>/package.json`
version must equal it (`ok` / `MISMATCH` / `missing` / `corrupt`, fix line
`npm install <name>@<version> --save-exact`). `npm ci` enforces manifest/lock
agreement but a deploy target's existing `node_modules` can still be stale.
An exact version in `peerDependencies` is enforced too (npm treats a tree that
violates it as an invalid peer), though a peer that is not installed at all is
still only `absent`. Ranges (`^1.2.3`), other scopes, `file:` and `workspace:` are not pins and are
left alone.

**Forbidding new github pins (opt-in).** Once a repo has moved to registry
versions, turn on `--forbid-github-scope @andrewpopov` (CLI) and/or
`"forbidGithubScope": "@andrewpopov"` in `.deploy-kit.config.json` (read by the
deploy gate, which runs `fs`/`path` only on the target). Any
dependency that resolves to a GitHub source owned by that scope then fails as
`FORBIDDEN <manifest> <name>` (matched case-insensitively, whatever the spelling: `github:`, bare
`owner/repo`, `git+ssh:`/`git+https:`/`https:` URLs, scp-like `git@host:owner/repo`, on `github.com` or a
`github-*` ssh alias, and even when the ref is not a parseable pin) with the fix "pin the exact registry version; see
package-registry.md". It is off by default so repos that have not migrated
keep passing.

Run it wherever you want the guarantee — a `verify` script, or as a
`preRestartChecks` command to gate a deploy:

```json
"preRestartChecks": [
  { "name": "pins", "command": "npx deploy-kit verify-pins" }
]
```

## Rules

- F1. Each pin is resolved the way node does, bounded to the project (workspace members stop at the workspace root, and the walk never passes a `.git` directory). Guard: `src/__tests__/verify-pins.test.ts`.
- F2. A ref that carries no single version (branch, commit sha, `semver:` range) is counted as unverifiable, never dropped. Guard: `src/__tests__/verify-pins.test.ts`.
- F3. An optional or peer pin that is not installed is `absent` and does not fail. A present-but-wrong version still fails, and an unreadable `package.json` is `corrupt`. Guard: `src/__tests__/verify-pins.test.ts`.
- F4. An exact `@andrewpopov/*` registry version is a pin; ranges, other scopes, `file:` and `workspace:` are not. Guard: `src/__tests__/verify-pins.test.ts`.
- F5. With `--forbid-github-scope` or `forbidGithubScope`, a GitHub-sourced dependency of that scope fails as `FORBIDDEN`. Off by default. Guard: `src/__tests__/verify-pins.test.ts`.
- F6. The deploy-time gate (`verifyPins` config, on by default) runs on the target right after install. Guard: `src/__tests__/deploy-kit.test.ts`.

## Where it lives

- Checker and report: `src/verify-pins.js`. Deploy-time gate program (`fs` and `path` only): `src/pin-gate.js`. CLI dispatch: `src/cli.js`.
- Flags and exit codes: [../../reference/cli.md](../../reference/cli.md), [../../reference/exit-codes.md](../../reference/exit-codes.md).

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). The command shipped in 0.17.0 (PKG-108); registry pins and `forbidGithubScope` in 0.41.0.
