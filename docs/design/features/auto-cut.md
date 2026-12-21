---
kind: design
summary: "How opt-in auto-cut cuts, merges and deploys a release from the controller checkout, what it records for crash recovery and how failures read"
owner: architect
reviewed: 2026-12-20
---
# Auto-cut (cut a release before deploying)

## What it does

With a `release-kit.config.js` or `.cjs` in the project and `autoCut` not `false`, `deploy` first cuts a release on the local controller checkout: a `release/cut-<timestamp>` branch, `npm run release:cut`, a pushed branch, a PR through `gh`, a merge, then a deploy of the merge commit. `--no-auto-cut` disables it for one run.

## How it works

**Auto-cut output.** When `deploy` cuts a release first (auto-cut), the release
`git commit` and `git push` stream their output live to stderr, so a long pre-commit
or pre-push gate is visible as it runs and has no size limit. Other local commands are
captured with a 64 MB buffer. A failed command's error names the command, then the
error code, signal or exit status (for example `code=ENOBUFS`), its stderr, and the
last 4000 characters of its captured stdout. Streamed commands print their own output
live instead, so their error carries only the code and exit status.

**A failed cut.** If the release-cut push is rejected (usually the repository's
pre-push gate; run through a lane broker, its output is in the lane log rather than
above), or anything else fails between creating the cut branch and the merge, the
error says so first: nothing was released or deployed, and whether the controller
checkout is back on the deploy branch with the local `release/cut-*` branch deleted
(it reports any step that failed instead of claiming it). A dropped SSH connection
is called out as such. Fix the gate failure, or just re-run `deploy-kit deploy` if it
was a flaky or load-dependent test. Failures after the branch was pushed (PR create,
merge poll) say the branch, and possibly a PR, may still exist on the remote. Under
the release layout, a failure in preflight, materialize, install, build or validate
also logs that no change was made to the live release and it is safe to re-run.

## Rules

- F1. Auto-cut runs on the controller checkout and never on the target, after the lock, preflight and pre-deploy checks. Guard: `src/__tests__/auto-cut-wiring.test.ts`.
- F2. The merge outcome is read from `gh pr view`, never from `gh pr merge`'s exit code (10 attempts, 3 seconds apart). Guard: `src/__tests__/auto-cut.test.ts`.
- F3. After the merge, `.deploy-kit/pending-release.json` records the release so a later deploy resumes onto that sha. `clear-pending-release` discards it and never unpublishes or reverts the release. Guard: `src/__tests__/clear-pending-release.test.ts`.
- F4. `--sha` is refused while auto-cut would run, whether or not anything needs cutting. Pass `--no-auto-cut` with `--sha`. Guard: `src/__tests__/auto-cut-wiring.test.ts`.
- F5. A config with `requireVerifiedRef` and `autoCut` together is a config error. Guard: `src/__tests__/verified-ref.test.ts`.

## Where it lives

- `src/auto-cut.js` (`autoCut`, `clearPendingReleasePointer`, `PENDING_RELEASE_PATH`). Shared call site for both pipelines: `src/auto-cut-call.js`.
- Needs `gh` authenticated against the same repository as `remote`, and `@andrewpopov/release-kit` with a `release:cut` script.
- The consumer project gitignores `.deploy-kit/`.

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105). Auto-cut shipped in 0.24.0.
