# deploy-kit project guidelines

`@andrewpopov/deploy-kit`: hook-driven SSH or local deploy pipeline, remote PM2 ops CLI, Cloudflare tunnel launcher. Plain CommonJS JS (Node 20 or newer), tests in TypeScript with vitest. Root `AGENTS.md` and `CLAUDE.md` link here. Read [docs/README.md](../docs/README.md) first: the system manual (overview, operations, reference) is under `docs/`.

## Commands and gates

- Install: `npm ci`.
- Full gate: `npm run verify` (lint, `verify:types`, `test`, `verify:pack`, `verify:bins`, `release:check`).
- Agent test run, always on a lane: `lane run --repo deploy-kit --lane default -- npm test` (`vitest run --maxWorkers=2`). One file: `lane run --repo deploy-kit --lane default -- npx vitest run src/__tests__/<file>.test.ts`. The repo declares no `.lane-broker.json`, so every lane is `default`.
- Before a push: `.githooks/pre-push` (enable with `npm run hooks`) runs `verify-pins` and `npm run verify`. `--no-verify` is for a docs-only or WIP push, never a red check.
- Before a release: `npm audit --audit-level=high`.
- Docs: `python3 ~/proj/agent_brain/scripts/doc-lint.py --root . --docs docs` must print 0 violations.
- Release: fragment with `npm run release:note`, `npm run release:cut`, merge, annotated tag `vX.Y.Z`. The registry publisher picks up the tag. Steps: [docs/guides/operations.md](../docs/guides/operations.md#release).

## Architecture rules

- Two pipelines share one lock, exec and PM2 layer: legacy in-place (`src/deploy.js`) and release layout (`src/release.js`). A rule that applies to both lives in the shared module, not in two copies.
- The kit owns mechanism. A consumer owns policy, hooks, storage and routing, supplied as shell commands in its config. Never add app-specific logic here.
- `src/index.js` and `src/index.d.ts` are the public API. Every export is a compatibility promise; `src/transition-*.js` stay internal.
- Everything runs on the target through `src/exec.js`: quote every interpolated value and keep ssh hardening. State lives under `$HOME/.deploy-kit/` on the target, never `/tmp`.
- A deploy ships the config of the commit it deploys (`src/ship-config.js`). Do not read policy from the stale checkout.
- Rollback is code-only. Never run `hooks.restore` from `rollback`.
- Keep source files at or under 1,000 lines. A larger file may only shrink.

## Conventions

- Edit JS as JS. New modules may be JS to match `src/`; new tests are `src/__tests__/*.test.ts`.
- A new config key needs: `DEFAULT_CONFIG` or its validator in `src/config.js`, a row in `docs/reference/config.md`, and a test. A new command needs: the parser in `src/cli.js`, a row in `docs/reference/cli.md` and its exit codes in `docs/reference/exit-codes.md`.
- A new guard needs a test you have watched fail with the guarded behaviour broken.
- Every user-facing change ships a release-kit fragment in `.changes/unreleased/`.
- Pins are exact versions. After a bump read `node_modules/@andrewpopov/<name>/package.json`.
- Docs follow the agent_brain doc standard: owner doc changes in the same change as the code; no "last updated" lines; ticket ids only in How-we-got-here bullets.
- No git writes from sub-agents. Branch and PR; never commit to `master`.

## Pointers

- Map of all docs and the feature index: [docs/README.md](../docs/README.md).
- Components and flows: [docs/architecture/overview.md](../docs/architecture/overview.md).
- Build, release, install, rollback, runbooks: [docs/guides/operations.md](../docs/guides/operations.md).
- Commands, config keys, exit codes: [docs/reference/cli.md](../docs/reference/cli.md), [config.md](../docs/reference/config.md), [exit-codes.md](../docs/reference/exit-codes.md).
- Release flow detail: [RELEASING.md](../RELEASING.md). Contributing: [CONTRIBUTING.md](../CONTRIBUTING.md).

## Known gaps

- `deploy --sha` behind `current` is accepted under the release layout though help says refused (BRAIN-5137).
- The deploy hold is read only on the on-host controller path (BRAIN-5136).
