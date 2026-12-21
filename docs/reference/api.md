---
kind: reference
summary: "The programmatic entry points of @andrewpopov/deploy-kit: what src/index.js exports and how to run a multiline target program"
owner: architect
reviewed: 2026-12-20
---
# Programmatic API

`require('@andrewpopov/deploy-kit')` resolves to `src/index.js`; the types are the hand-written `src/index.d.ts`, checked against a consumer snippet by `npm run verify:types` (`scripts/types-consumer.ts`). Every export is a compatibility commitment.

```js
const { loadConfig, deploy } = require('@andrewpopov/deploy-kit');
deploy(loadConfig());
```

## Exports

Config: `CONFIG_FILENAME`, `DEFAULT_CONFIG`, `REMOVED_KEYS`, `mergeConfig`, `validateConfig`, `loadConfig`. Logging: `colors`, `makeLogger`. Target execution: `normalizeRuntime`, `buildTargetCommand`, `sshHardeningArgs`, `runOnTarget`, `runScriptOnTarget`, `buildHealthCommand`. Pipelines: `deploy`, `rollback`, `resolveBranch`, `waitForHealth`. Others: `startTunnel`, `init`, `monitor`, `checkPortGuard`, `verifyPins` and its helpers, the alert and announce formatters and senders, `runHostOperations`, `runCairnOperations`, `autoCut` and the pending-release helpers, `loadGuardConfig`, `verifyTunnelConfig`, `verifyNoSecrets`. The list is the destructuring at the top of `src/index.js`.

`startTunnel({ configPath, tunnelName, cloudflaredBin? })` runs `cloudflared tunnel --config <file> run <name>` in the foreground, unbounded on purpose (`src/tunnel.js`). It has no CLI command.

## Multiline target programs

Use `runScriptOnTarget(script, config)` for a
multiline POSIX shell program. It sends the program over stdin to a fixed
`sh -se` command, including through SSH, so no controller shell reparses its
newlines, variables, or command substitutions. Do not use
`JSON.stringify(script)` as shell quoting: deploy-kit rejects that encoded form
before execution because its literal `\n` tokens can be interpreted as command
text or redirection filenames.

## How we got here

- 2026-12-20: replaces the README "Multiline target programs" section and the programmatic snippet (BRAIN-5082, BRAIN-5105).
