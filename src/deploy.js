'use strict';

const {
  runOnTarget, buildHealthCommand, shQuote, normalizeRuntime,
} = require('./exec');
const { buildPinCheckProgram, PIN_CHECK_COMMAND } = require('./pin-gate');
const {
  lockDir, prevShaFile, ensureStateDir, acquireLock, assertOwnedEntry,
} = require('./lock');
const { log: defaultLog, logFailureOutput } = require('./log');
const { backupIdFromOutput, backupReferenceFromId } = require('./backup-reference');
const { resolveBranch } = require('./branch');
const { onlineAppNames } = require('./pm2-state');
const { runAutoCutPreflight } = require('./auto-cut-call');
const { clearAutoCutPending, wouldAutoCutRun } = require('./auto-cut');
const { assertShaOptions } = require('./sha-options');
const { resolveShipConfig, assertConfigAtCut, assertPinnedTipHolds } = require('./ship-config');
const {
  assertVerifiedRefOptions, verifiedRefLabel, resolveVerifiedTip, releaseTagsArgs, assertTestedRelease,
} = require('./verified-ref');
const { writeLastDeployRecord } = require('./last-deploy');
const { assertTransitionAuthorityEntryPoint } = require('./transition-authority');
const { stepClass } = require('./effects');
const { createStepTiming } = require('./step-timing');
const { installInPlace } = require('./install-fingerprint');

function defaultSleep(seconds) {
  const ms = seconds * 1000;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A syntactically plausible git SHA (abbreviated or full) -- what rollback()
// requires of a recorded pointer before it will reset to it (see rollback()
// below). deploy()'s own write-time gate no longer uses this: it compares the
// recorded pointer against a freshly-read HEAD directly (PKG-135 Finding C),
// which is a strictly stronger check that makes a length-based "plausible"
// regex unnecessary there. 7-64 covers both git object-hash formats git
// itself can emit: SHA-1 (40 hex chars, or an abbreviation down to 7) and the
// newer SHA-256 repository format (64 hex chars, PKG-135 Finding D) -- `git
// rev-parse HEAD` always returns the FULL, un-abbreviated form, but this
// regex is intentionally as permissive as "looks like a hex object id" gets,
// not narrowed to exactly 40-or-64.
const PLAUSIBLE_SHA_RE = /^[0-9a-f]{7,64}$/;

// Path to the host layout marker. A legacy deploy/rollback must refuse to run
// against a host that has been migrated to the release layout (SMH-112) — pulling
// and building in a bare/releases root would be destructive. Cheap single probe.
function layoutMarkerFile(config) {
  return `${config.projectDir}/.deploy-kit-layout`;
}

// Abort a legacy (non-release-layout) deploy/rollback if the host is already on
// the release layout but the config forgot its `layout` block. Fails closed.
function assertNotReleaseHost(config, ctx) {
  if (!config.projectDir) return;
  const res = runOnTarget(
    `test -f ${layoutMarkerFile(config)} && echo RELEASE || true`,
    config,
    { capture: true, runtime: ctx.runtime },
  );
  if ((res.output || '').trim() === 'RELEASE') {
    throw new Error(
      `Host ${config.projectDir} is on the release layout (found .deploy-kit-layout) but this config has no `
      + `"layout" block. Refusing to run a legacy in-place deploy against a release-layout host. Add the `
      + `layout config, or run against the correct target.`,
    );
  }
}

// The set of endpoints to health-gate: the scalar port/healthPath is always
// probed; healthChecks adds extra endpoints (app + worker fleets).
function healthEndpoints(config) {
  return [{}, ...(config.healthChecks || [])];
}

// Poll the app's health endpoint(s) on the target until each returns 200 or
// attempts are exhausted. In ssh mode curl runs on the remote (localhost:port).
function waitForHealth(config, ctx) {
  const { attempts, delaySeconds } = config.health;
  for (const check of healthEndpoints(config)) {
    const label = check.path || check.port ? ` (${check.port || config.port}${check.path || config.healthPath})` : '';
    const command = buildHealthCommand(config, check);
    let ok = false;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const res = runOnTarget(command, config, { capture: true, runtime: ctx.runtime });
      const code = (res.output || '').trim();
      if (code === '200') {
        ctx.log.success(`Application is healthy (HTTP 200)${label} after ${attempt} attempt(s)`);
        ok = true;
        break;
      }
      ctx.log.info(`Health not ready${label} (HTTP ${code || '000'}); retry in ${delaySeconds}s (${attempt}/${attempts})`);
      if (attempt < attempts) ctx.sleep(delaySeconds);
    }
    if (!ok) return false;
  }
  return true;
}

// Build the PM2 (re)start command for one or more process names. With an
// `ecosystemFile`, start from the file when a process isn't registered yet (first
// deploy) and fall back to `pm2 restart` when it is — the proven
// `pm2 start <file> --only <name> --update-env || pm2 restart <name> --update-env`
// idiom from the
// hand-rolled deploy.sh (sano). Without a file, plain `pm2 restart <names>`
// (requires the processes to already exist, matching the original default).
function pm2StartOrRestart(names, config) {
  const list = Array.isArray(names) ? names : [names];
  const restart = `pm2 restart ${list.join(' ')} --update-env`;
  if (!config.ecosystemFile) return restart;
  return `pm2 start ${config.ecosystemFile} --only ${list.join(',')} --update-env 2>/dev/null || ${restart}`;
}

// Bounded retry around a `pm2 jlist` read that guards the migration window. A
// single unreadable read (a pm2/ssh hiccup) must not immediately fail closed —
// that would make the deploy flaky against a perfectly healthy host — but
// genuinely unknown state must never be treated as safe either (PTRY-510 Part
// 2). 3 attempts, short delay between via the existing `ctx.sleep` (same
// retry/backoff idiom `waitForHealth` already uses).
const DB_STATE_READ_ATTEMPTS = 3;
const DB_STATE_READ_RETRY_DELAY_SECONDS = 2;
// `pm2 jlist` is a fast local probe, so it gets its OWN short bound instead of
// inheriting `stepTimeoutSeconds` (default 1800s, and `null` means no timeout
// at all). Inheriting it would let three retries hold the deploy lock for ~90
// minutes, or hang forever on a `stepTimeoutSeconds: null` consumer — turning a
// safety check into an availability risk. A jlist that cannot answer in 30s is
// unreadable for our purposes, which is exactly what the retry/fail-closed
// path is for.
const DB_STATE_READ_TIMEOUT_SECONDS = 30;

function readOnlineDbBoundApps(names, config, ctx) {
  for (let attempt = 1; attempt <= DB_STATE_READ_ATTEMPTS; attempt += 1) {
    const online = onlineAppNames(names, config, ctx, { timeoutSeconds: DB_STATE_READ_TIMEOUT_SECONDS });
    if (online !== null) return online;
    if (attempt < DB_STATE_READ_ATTEMPTS) {
      ctx.log.warning(
        `\`pm2 jlist\` was unreadable (attempt ${attempt}/${DB_STATE_READ_ATTEMPTS}); `
        + `retrying in ${DB_STATE_READ_RETRY_DELAY_SECONDS}s...`,
      );
      ctx.sleep(DB_STATE_READ_RETRY_DELAY_SECONDS);
    }
  }
  return null;
}

// A step that must succeed or the whole deploy aborts. onFail runs first
// (e.g. restart the apps we paused) so we never leave services stopped.
function gate(step, config, ctx, { onFail, capture = false } = {}) {
  ctx.log.step(step.message);
  const res = runOnTarget(step.command, config, { runtime: ctx.runtime, capture });
  if (!res.ok) {
    if (capture) logFailureOutput(step.message, res, ctx.log);
    if (onFail) onFail();
    throw new Error(`Deploy aborted: ${step.message} failed`);
  }
  return res;
}

// Run the full pipeline on the target. Returns a structured summary. Throws on
// any gated failure (caller/CLI maps that to a non-zero exit).
//
// Sequence (faithful to the hand-rolled bewks/kira/smarthome deploy.sh):
//   lock → checks → stash → record-SHA → fetch → pull --ff-only → drop-stash →
//   install → BACKUP(gate) → stop db-bound apps (release SQLite lock) →
//   migrate(gate, restart on fail) → build → restart apps → health(gate)
function deploy(config, options = {}, ctx = {}) {
  // `--sha`'s format and its exclusivity with `--branch` -- checked here,
  // before ANYTHING else (including the release-layout delegation below),
  // because `deploy()` is itself an exported, programmatic entry point: the
  // CLI's parse-time checks are not the only way in (PKG-164 review finding 6).
  assertShaOptions(options);
  // PKG-318: from here on `config` is the shipped sha's, whoever called us (CLI, API, on-host).
  ({ config, options } = resolveShipConfig({ config, options, log: ctx.log }));
  assertTransitionAuthorityEntryPoint(config, { supported: config.layout?.type === 'releases', options });
  assertOwnedEntry(config, options, ctx, 'deploy');
  // Artifact-first release layout (SMH-112) is a separate pipeline. Lazy-require to
  // avoid a top-level cycle (release.js pulls shared helpers, not this module).
  const timing = createStepTiming({ clock: ctx.clock, onStep: ctx.onStep, log: ctx.log || defaultLog });
  const timedCtx = { ...ctx, onStep: timing.onStep, log: timing.log, timing };
  const dryRun = normalizeRuntime(ctx.runtime).dryRun;
  let ok = false;
  try {
    const result = config.layout && config.layout.type === 'releases'
      ? require('./release').deployRelease(config, options, timedCtx)
      : deployLegacy(config, options, timedCtx);
    ok = true;
    return result;
  } finally {
    if (!dryRun) timing.report(ok);
  }
}

function deployLegacy(config, options, ctx) {
  const log = ctx.log || defaultLog;
  const sleep = ctx.sleep || defaultSleep;
  const runtime = ctx.runtime;
  const c = { ...ctx, log, sleep, runtime };
  assertVerifiedRefOptions(config, options, c);
  const mark = (step) => {
    if (typeof c.onStep !== 'function') return;
    try { c.onStep({ step, class: stepClass(config, step) }); } catch { /* telemetry never disturbs a deploy */ }
  };

  const {
    skipDeps = false,
    skipBuild = false,
    skipMigrate = false,
    stash = config.mode !== 'local',
    stealLock = false,
    // Build while apps are still UP, before the backup/stop/migrate block, to keep
    // the app-paused window down to just migration (some repos, e.g. stoki, build
    // first then stop only for the DB work). Default false = build after migrate,
    // while apps are paused (bewks' model). Option or config both work.
    buildBeforeMigrate = config.buildBeforeMigrate === true,
    // `--skip-pin-check` (options) overrides `verifyPins: false` (config); with
    // neither, the gate is on.
    verifyPins = config.verifyPins !== false,
  } = options;

  const run = (message, command, opts) => {
    log.step(message);
    const res = runOnTarget(command, config, { runtime, input: opts?.input });
    if (!res.ok && !opts?.tolerate) throw new Error(`Deploy aborted: ${message} failed`);
    return res.ok;
  };

  log.header(`🚀 Deploying (${config.mode}${config.host ? ` → ${config.host}` : ''})`);
  const branch = resolveBranch(config, c);
  const steps = [];
  let backupId = null;

  // Once the DB-bound apps are paused for migration, EVERY subsequent step
  // (backup, migrate, build) must bring them back up on failure — otherwise a
  // failure leaves production stopped. Matches deploy.sh, which `pm2 start`s the
  // paused apps on every post-stop failure before aborting. Declared before the
  // lock/signal handlers below so a SIGINT/SIGTERM mid-deploy can resume them too.
  let dbAppsPaused = false;
  // The exact set of apps OBSERVED RUNNING before the pause (PTRY-510 Part 3) —
  // recovery resumes only these, never every configured dbBoundApp, so an app
  // that was already stopped before this deploy (e.g. under manual maintenance)
  // stays stopped through a failed-and-recovered deploy. This is deliberately
  // set to the FULL observed-online set (never left to "empty means fall back
  // to everything") — an empty set here legitimately means nothing was running,
  // so resumeDbApps below must resume nothing, not the whole configured list.
  // Only the dry-run path (which never reads real pm2 state, so there is no
  // "observed" set to speak of) sets this to every configured dbBoundApp.
  let pausedApps = [];
  const resumeDbApps = () => {
    if (!dbAppsPaused) return;
    if (!pausedApps.length) { dbAppsPaused = false; return; }
    const toResume = pausedApps;
    mark('resume-writers');
    runOnTarget(`pm2 start ${toResume.join(' ')} 2>/dev/null || true`, config, { runtime });
    // A zero-exit `pm2 start` is not proof anything actually came back online
    // (release.js's `resumePrevious` models the same distrust) — verify before
    // clearing the paused-state bookkeeping. Skipped under --dry-run: pm2 state
    // is never real there (the dry-run fake always reads back empty), so a
    // verification read would always spuriously report "could not confirm".
    if (normalizeRuntime(runtime).dryRun) { dbAppsPaused = false; return; }
    const after = onlineAppNames(toResume, config, c, { timeoutSeconds: DB_STATE_READ_TIMEOUT_SECONDS });
    const notConfirmed = after === null ? toResume : toResume.filter((name) => !after.has(name));
    if (notConfirmed.length) {
      // Loud and SEPARATE from the original failure: the caller (gate()/
      // safeStep()) throws its own "Deploy aborted: ..." error right after this
      // returns, and that original cause must not be masked by a recovery
      // problem — so this only logs, never throws. Bookkeeping is deliberately
      // left uncleared (dbAppsPaused stays true) — this resume was NOT confirmed,
      // so it must not be recorded as though it were.
      log.error(
        `RECOVERY INCOMPLETE: DB-bound app(s) (${notConfirmed.join(', ')}) did not come back online after `
        + `resume${after === null ? ' (`pm2 jlist` unreadable, could not verify)' : ''}. The failure above is `
        + 'the ORIGINAL cause of this deploy aborting — this is a SEPARATE, additional problem. Check `pm2 '
        + 'status` on the target by hand.',
      );
      return;
    }
    dbAppsPaused = false;
  };
  // A gated step that, on failure, first resumes any paused apps, then aborts.
  const safeStep = (message, command) => {
    gate({ message, command }, config, c, { onFail: resumeDbApps });
  };

  // Populated inside the try block, AFTER lock acquisition and target
  // preflight (assertNotReleaseHost, pre-deploy checks) -- see the comment at
  // the auto-cut call site below for why it must not run any earlier.
  let autoCutResult = { ran: false };
  let R = null;
  let verifiedTip = null;
  const verifiedRef = config.requireVerifiedRef;
  const verifiedRefspec = `+refs/heads/${verifiedRef}:refs/remotes/${config.remote}/${verifiedRef}`;
  const verifiedTrackingRef = `refs/remotes/${config.remote}/${verifiedRef}`;
  const verifiedProbe = {
    fetch: () => runOnTarget(`git fetch ${shQuote(config.remote)} ${shQuote(verifiedRefspec)}`, config, { runtime }),
    revParse: () => runOnTarget(`git rev-parse --verify --quiet ${shQuote(`${verifiedTrackingRef}^{commit}`)}`, config, { runtime, capture: true }),
  };

  const release = acquireLock(config, c, { steal: stealLock });
  // DO NOT DELETE THIS AS DEAD CODE. `onSignal`'s body is in fact unreachable
  // for a signal that arrives mid-deploy -- but merely REGISTERING it is what
  // makes the `finally` below run at all, and that is the whole point.
  //
  // Why: this function is entirely synchronous (execFileSync everywhere,
  // Atomics.wait in defaultSleep), so it never yields to the event loop and Node
  // can never dispatch a queued signal until after `finally` has already removed
  // these listeners. With NO listener registered, the default disposition kills
  // the process instantly at the signal -- `finally` never runs, paused
  // DB-bound apps stay stopped, and the lock is held forever. That was the bug.
  // With a listener registered, Node suppresses the default death, the
  // synchronous run reaches `finally`, and cleanup happens there. Verified
  // empirically: sync-block + SIGINT exits 130 with no cleanup when unregistered,
  // and completes cleanly when registered (the body never runs either way).
  //
  // The body is kept as a correct safety net for the day any of this becomes
  // async. It re-raises rather than calling process.exit(1) so an embedder
  // calling deploy() programmatically keeps control of its own shutdown.
  const onSignal = (sig) => {
    log.error(`Received ${sig} mid-deploy — resuming any paused apps and releasing the lock`);
    try { resumeDbApps(); } catch (e) { log.error(e.message); }
    try { release(); } catch (e) { log.error(e.message); }
    process.removeListener(sig, sigHandlers[sig]);
    process.kill(process.pid, sig);
  };
  const sigHandlers = { SIGINT: () => onSignal('SIGINT'), SIGTERM: () => onSignal('SIGTERM') };
  process.on('SIGINT', sigHandlers.SIGINT);
  process.on('SIGTERM', sigHandlers.SIGTERM);
  try {
    // Fail closed if the host was migrated to the release layout but this config
    // still asks for a legacy in-place deploy.
    assertNotReleaseHost(config, c);

    // Pre-deploy checks: user-defined gates run BEFORE anything is touched (no stash,
    // fetch, or pull yet). Each is a command on the target; a non-zero exit aborts the
    // deploy with nothing changed. Use for preconditions — free disk, DB reachable,
    // a required env var present. Generic: the kit runs them, the consumer supplies them.
    // PKG-299: R known before auto-cut (--sha, verified tip) reaches every check as $DEPLOY_KIT_SHA, and is what ships.
    if (verifiedRef) {
      // A named commit (`--sha` or a caller's pin) must be a tested release, checked here, before anything is touched.
      const named = options.sha || options.branchTipPin;
      if (named) runOnTarget(`git fetch ${shQuote(config.remote)} ${shQuote(named)}`, config, { runtime });
      const tip = resolveVerifiedTip(config, verifiedProbe);
      if (!named) verifiedTip = tip;
      else assertTestedRelease(config, named, tip, {
        isAncestor: () => runOnTarget(`git merge-base --is-ancestor ${shQuote(named)} ${shQuote(tip)}`, config, { runtime }).ok,
        releaseTags: () => runOnTarget(`git ${releaseTagsArgs(config)}`, config, { runtime, capture: true }),
      });
      R = named || tip;
    } else if (!wouldAutoCutRun(config, options, c) && options.sha) R = options.sha;
    const checkEnv = R ? `export DEPLOY_KIT_SHA=${shQuote(R)} && ` : '';
    if (config.preDeployChecks.length) mark('preDeployChecks');
    for (const check of config.preDeployChecks) {
      gate({ message: `Pre-deploy check: ${check.name}`, command: `${checkEnv}${check.command}` }, config, c);
      steps.push(`check:${check.name}`);
    }
    const checkedSha = R;

    // Auto-cut, on the LOCAL controller checkout, runs here -- AFTER the lock is
    // held and after target preflight (assertNotReleaseHost, pre-deploy checks)
    // have already rejected an un-deployable target, but still BEFORE anything
    // below fetches/builds a candidate. Running it any earlier would mutate
    // GitHub (cut, push, open, and merge a PR) for a deploy that target
    // preflight was always going to reject anyway -- wasting a real release.
    // Disabled/unconfigured (no release-kit.config.*, `autoCut: false`) returns
    // { ran: false } and this whole legacy pipeline proceeds exactly as it
    // always has -- deploying whatever `resolveBranch` resolved above, same as
    // before auto-cut existed. When it DID run, `R` (the immutable merged sha)
    // takes over from the branch tip as what this deploy actually brings the
    // target to.
    if (wouldAutoCutRun(config, options, c)) mark('auto-cut');
    autoCutResult = runAutoCutPreflight(config, options, c);
    if (checkedSha && autoCutResult.ran) {
      throw new Error(`Deploy aborted: auto-cut ran after the pre-deploy checks had already approved ${checkedSha.slice(0, 12)}`);
    }
    R = autoCutResult.ran ? autoCutResult.sha : null;
    if (autoCutResult.ran) assertConfigAtCut(config, R);
    if (R) {
      log.info(`auto-cut: deploying release ${autoCutResult.version} (${R.slice(0, 12)}, PR #${autoCutResult.prNumber})`);
    } else if (options.sha || options.branchTipPin) {
      // `--sha`: an operator-supplied exact commit, taking over from the
      // branch tip exactly the way auto-cut's `R` does below -- runAutoCutPreflight
      // above has already thrown if auto-cut is configured and would actually
      // run (see auto-cut.js's own `options.sha` guard), so reaching here means
      // either auto-cut isn't configured at all, `--no-auto-cut` disabled it, or
      // it had nothing to cut and the branch tip the config came from ships (PKG-318).
      R = options.sha || options.branchTipPin;
      log.info(`--sha: deploying ${R.slice(0, 12)} exactly`);
    } else if (verifiedRef) {
      // requireVerifiedRef: ship the tip of the train-verified ref, never the branch tip.
      R = verifiedTip;
      log.info(`${verifiedRefLabel(config)}: deploying ${R.slice(0, 12)}`);
    }

    // Every message below that names R must say where R actually came from --
    // auto-cut's own guard already refuses to let both apply to the same run
    // (see auto-cut.js), so this is a strict either/or, never a guess.
    // `--no-auto-cut` is only ever a meaningful escape hatch when auto-cut is
    // what produced R; suggesting it on a `--sha` failure would send an
    // operator chasing a flag that was never in play.
    const rFromAutoCut = R != null && autoCutResult.ran;
    const rLabel = rFromAutoCut ? 'auto-cut release' : (verifiedTip ? verifiedRefLabel(config) : 'the --sha commit');
    const autoCutHint = rFromAutoCut ? ' or pass --no-auto-cut' : '';
    // Auto-cut produced an immutable release `R` that this deploy must bring
    // the target to EXACTLY -- never the branch tip, and never silently follow
    // whatever `git pull` would otherwise resolve. Assert the target is in a
    // state where that is even meaningful before anything else runs: on the
    // expected branch, not detached. A detached (or wrong-branch) target has
    // no well-defined "current position" for the ancestor check below to
    // reason about, and `git merge --ff-only` further down would either fail
    // confusingly or (worse, on the wrong branch) fast-forward the wrong ref.
    if (R) {
      const headStateRes = runOnTarget('git symbolic-ref -q --short HEAD', config, { runtime, capture: true });
      const currentBranch = (headStateRes.output || '').trim();
      if (!headStateRes.ok || !currentBranch) {
        throw new Error(
          `Deploy aborted: ${rLabel} is ${R.slice(0, 12)}, but the target checkout at `
          + `${config.projectDir} has a detached HEAD. Deploying to an exact commit requires the target to be `
          + `on branch "${branch}" so it can be fast-forwarded there; check out "${branch}" on the target${autoCutHint}.`,
        );
      }
      if (currentBranch !== branch) {
        throw new Error(
          `Deploy aborted: ${rLabel} is ${R.slice(0, 12)}, but the target checkout at `
          + `${config.projectDir} is on branch "${currentBranch}", expected "${branch}". Check out `
          + `"${branch}" on the target${autoCutHint}.`,
        );
      }
    }

    if (stash) {
      // Tracked-only stash: never sweep untracked .ssh/.cloudflared into a stash —
      // that would break the tunnel and lose the key mid-deploy.
      mark('stash');
      run('Stashing local tracked changes', `git stash push -m "deploy-kit $(date -u +%FT%TZ)" || true`, { tolerate: true });
      steps.push('stash');
    }
    // Clean-tree check runs whenever R is set, REGARDLESS of `stash` (PKG-164
    // review finding 5) -- `stash` defaults to false in local mode and
    // `--no-stash` disables it explicitly either way, so gating this check on
    // `if (stash)` let a tracked local edit ship alongside R silently: every
    // HEAD-equals-R assertion below only proves the COMMIT is right, never
    // that the working tree matches it. When `stash` DID run, this also
    // proves the (tolerated, `|| true`) stash actually left the tree clean --
    // untracked-but-ignored files are fine (same as the stash's own
    // "tracked-only" contract above); a leftover TRACKED or staged change is
    // not.
    if (R) {
      const postStashStatus = runOnTarget('git status --porcelain=v2 --ignore-submodules=none', config, { runtime, capture: true });
      const trackedOrStaged = (postStashStatus.output || '')
        .split('\n')
        .filter((line) => line.startsWith('1') || line.startsWith('2') || line.startsWith('u'));
      if (!postStashStatus.ok || trackedOrStaged.length) {
        throw new Error(
          `Deploy aborted: deploying ${rLabel} ${R.slice(0, 12)} requires a clean target checkout, but `
          + `\`git status\` still reports tracked/staged change(s) at ${config.projectDir}: `
          + `${trackedOrStaged.map((l) => l.trim()).join(', ') || '(status command itself failed)'}. `
          + (stash
            ? 'Resolve by hand on the target, then retry.'
            : 'Resolve by hand on the target (or drop --no-stash to let deploy-kit stash them), then retry.'),
        );
      }
    }

    // Record the current SHA before pulling so `deploy-kit rollback` can reset to
    // the exact code that was live before this deploy. $HOME/.deploy-kit is
    // normally created as a side effect of acquireLock, but with `lock: false`
    // acquireLock never runs any shell at all -- so this step must ensure the
    // state dir (and carry the legacy /tmp migration forward) itself, or the
    // `git rev-parse HEAD >` redirect below fails with no directory to write
    // into, silently (this step is tolerated) breaking `rollback` later.
    run(
      'Recording current revision',
      `${ensureStateDir(config)}\ngit rev-parse HEAD > ${prevShaFile(config)} 2>/dev/null || true`,
      { tolerate: true },
    );

    // The write above is tolerated (its OWN `|| true` makes `res.ok` true even
    // when `git rev-parse HEAD` or the redirect itself failed), so a green
    // `res.ok` is not proof anything usable actually landed -- and merely
    // reading the file back and checking it LOOKS like a SHA (PKG-135 Finding
    // 1) is not enough either (Finding C): a write that fails to overwrite an
    // EXISTING, readable file (read-only fs, permissions, a full disk
    // stopping the `>` redirect from truncating) leaves the OLD sha in place,
    // which still passes a bare "looks plausible" check while being silently
    // STALE. The only check that actually proves the recorded pointer
    // reflects THIS run is comparing it against HEAD, read independently,
    // right now.
    //
    // Skipped under --dry-run: the write above never really happened there
    // either (the dry-run fake always reads back empty), so this would
    // otherwise abort every dry run on its own fakery rather than a real
    // failure -- same rationale as the DB-bound pause verification skip below.
    if (!normalizeRuntime(runtime).dryRun) {
      const headRes = runOnTarget('git rev-parse HEAD', config, { runtime, capture: true });
      const head = (headRes.output || '').trim();
      // Empty HEAD (PKG-135 Finding D2) is NOT a recording failure -- it's an
      // unborn branch / a freshly-initialized repo with no commits yet, a
      // legitimate first deploy (the `git pull` right after this establishes
      // the initial checkout). There is genuinely no prior revision to roll
      // back to, so there is nothing to gate: `deploy-kit rollback` already
      // reports that honestly ("No recorded previous revision") if it's ever
      // run before a first successful deploy. Gate ONLY the case where a
      // prior revision DOES exist but we could not prove it got recorded.
      if (head) {
        const recorded = runOnTarget(`cat ${prevShaFile(config)} 2>/dev/null || true`, config, { runtime, capture: true });
        if ((recorded.output || '').trim() !== head) {
          throw new Error(
            `Deploy aborted: could not establish a rollback pointer at ${prevShaFile(config)} -- the recorded `
            + `revision does not match HEAD (${head.slice(0, 12)}). \`deploy-kit rollback\` would reset to the `
            + 'wrong (or no) revision. Check that the target can write to $HOME/.deploy-kit (not read-only, not '
            + 'full), then retry.',
          );
        }
      }
    }

    mark('fetch');
    if (R) {
      // Deploy-by-SHA: bring the target to the EXACT release auto-cut merged,
      // never the branch tip a plain `git pull` would resolve (a descendant
      // landing on the remote between the merge and this line must never be
      // silently followed).
      run(`Fetching ${rLabel} ${R.slice(0, 12)}`, `git fetch ${shQuote(config.remote)} ${shQuote(R)}`);
      const haveR = runOnTarget(`git cat-file -e ${shQuote(`${R}^{commit}`)}`, config, { runtime });
      if (!haveR.ok) {
        throw new Error(
          `Deploy aborted: fetched ${config.remote} for ${rLabel} ${R.slice(0, 12)}, but \`git cat-file `
          + `-e ${R}^{commit}\` still fails on the target at ${config.projectDir} -- the commit is not actually `
          + 'present there. Refusing to merge to a commit the target does not have.',
        );
      }

      // Merged-only guard: R must be an ancestor of the deploy branch's own
      // tip. Auto-cut's R always satisfies this by construction (it comes
      // from a squash-merged PR onto config.branch) -- this only ever fires
      // for a manually-supplied `--sha` naming a commit that is unmerged, on
      // a different branch, or simply doesn't exist on the remote.
      // An EXPLICIT refspec, not a plain `git fetch <remote> <branch>` -- the
      // plain form only updates `refs/remotes/<remote>/<branch>` if the
      // target's configured `remote.<name>.fetch` happens to map heads there
      // (the ordinary clone default, but not guaranteed). A non-default or
      // narrowed fetch refspec leaves that tracking ref stale or entirely
      // missing, so the rev-parse right below would read a wrong or absent
      // SHA -- and this fires on the auto-cut path too, AFTER the release PR
      // is already merged. The explicit destination makes this one fetch
      // authoritative regardless of what's configured (same idiom release.js
      // uses for its own heads:heads mirror fetch).
      run(
        `Fetching ${branch} to verify release ${R.slice(0, 12)} is merged`,
        `git fetch ${shQuote(config.remote)} ${shQuote(`+refs/heads/${branch}:refs/remotes/${config.remote}/${branch}`)}`,
      );
      const branchTipRes = runOnTarget(`git rev-parse ${shQuote(`refs/remotes/${config.remote}/${branch}`)}`, config, { runtime, capture: true });
      const branchTip = (branchTipRes.output || '').trim();
      assertPinnedTipHolds(options, R, branchTip, `${config.remote}/${branch}`);
      if (!branchTipRes.ok || !branchTip) {
        throw new Error(
          `Deploy aborted: could not resolve ${config.remote}/${branch} to a SHA at ${config.projectDir} after `
          + `fetching "${branch}", to verify release ${R.slice(0, 12)} is merged.`,
        );
      }
      const mergedRes = runOnTarget(`git merge-base --is-ancestor ${shQuote(R)} ${shQuote(branchTip)}`, config, { runtime });
      if (!mergedRes.ok) {
        throw new Error(
          `Deploy aborted: release ${R.slice(0, 12)} is NOT an ancestor of ${config.remote}/${branch} `
          + `(${branchTip.slice(0, 12)}) at ${config.projectDir} -- refusing to deploy a commit that is not `
          + `merged onto "${branch}". Merge it first, or check --sha for a typo.`,
        );
      }

      const preMergeHeadRes = runOnTarget('git rev-parse HEAD', config, { runtime, capture: true });
      const preMergeHead = (preMergeHeadRes.output || '').trim();
      const ancestorRes = runOnTarget(`git merge-base --is-ancestor ${shQuote(preMergeHead)} ${shQuote(R)}`, config, { runtime });
      if (!ancestorRes.ok) {
        throw new Error(
          `Deploy aborted: target HEAD (${preMergeHead.slice(0, 12)}) at ${config.projectDir} is NOT an `
          + `ancestor of ${rLabel} ${R.slice(0, 12)} -- the target may already be ahead of ${R.slice(0, 12)} `
          + 'or have diverged onto unrelated history. Refusing to downgrade or force-merge a target that is '
          + 'already ahead of the release; investigate by hand.',
        );
      }

      mark('merge');
      run(`Merging to ${rLabel} ${R.slice(0, 12)} (--ff-only)`, `git merge --ff-only ${shQuote(R)}`);
      steps.push(`merge:${R}`);

      // HEAD-equals-R assertion #1 of 2: right after the fast-forward, before
      // any candidate work (install/build/migrate) begins.
      const headAfterMergeRes = runOnTarget('git rev-parse HEAD', config, { runtime, capture: true });
      const headAfterMerge = (headAfterMergeRes.output || '').trim();
      if (headAfterMerge !== R) {
        throw new Error(
          `Deploy aborted: expected HEAD to equal ${rLabel} ${R.slice(0, 12)} immediately after the `
          + `fast-forward merge, but HEAD at ${config.projectDir} is ${headAfterMerge.slice(0, 12) || '(empty)'} `
          + '-- something mutated HEAD mid-deploy (a hook, or a concurrent process on the target). Aborting '
          + 'rather than proceeding on the wrong commit.',
        );
      }
    } else {
      run('Fetching latest', `git fetch ${shQuote(config.remote)} --prune`);
      mark('merge');
      run(`Pulling ${config.remote}/${branch} (--ff-only)`, `git pull --ff-only ${shQuote(config.remote)} ${shQuote(branch)}`);
      steps.push(`pull:${branch}`);
    }

    if (stash) {
      // Drop the stash we just created (matched by our marker) so tracked-change
      // stashes don't pile up on the target across deploys. Only ever drops a
      // deploy-kit stash; a hand-made stash is left untouched.
      run('Dropping deploy stash (if any)',
        `ref=$(git stash list --format='%gd %gs' | grep -m1 'deploy-kit' | awk '{print $1}'); if [ -n "$ref" ]; then git stash drop "$ref"; fi`,
        { tolerate: true });
    }

    if (!skipDeps) {
      mark('install');
      const unchanged = installInPlace({
        config, options, runtime, run, log, annotate: (note) => c.timing?.annotate(note),
      });
      steps.push(unchanged ? 'install:unchanged' : 'install');
      // Always run right after install, never folded into `hooks.build` — see
      // config.js's `hooks.generate` comment (PKG-127) for why a build tool's
      // own cache (Nx/Turbo) can silently skip a generator baked into the
      // build script, shipping a tree that installed cleanly but can't run.
      if (config.hooks.generate) {
        mark('generate');
        run('Running post-install generation', config.hooks.generate);
        steps.push('generate');
      }
    }

    // Gate the deploy on the installed tree matching what package.json asserts.
    // Placed IMMEDIATELY after install and before the backup/stop/migrate/build
    // block: a failure here aborts with every service still running and no
    // schema touched, so it costs a deploy rather than an outage.
    //
    // It is NOT a clean rollback point, and the changelog should not claim one.
    // By now the legacy pipeline has already pulled the live worktree and run
    // the install hook in it, so source and node_modules have changed underneath
    // the running processes — a later crash or manual restart would pick up the
    // unverified tree. Aborting here bounds the damage to that, which is the
    // best a legacy in-place deploy can offer; the release layout does better
    // (its gate runs inside a candidate that is never activated).
    //
    // Runs even under --skip-deps: the question it answers is "is the code on
    // this host the code the manifest claims", and skipping the install makes a
    // stale tree MORE likely, not less. See pin-gate.js for why the checker is
    // shipped to the target rather than invoked there.
    if (verifyPins) {
      mark('verify-pins');
      run('Verifying dependency pins', PIN_CHECK_COMMAND, { input: buildPinCheckProgram({ forbidGithubScope: config.forbidGithubScope }) });
      steps.push('verify-pins');
    }

    const doBuild = !skipBuild && config.hooks.build;

    if (buildBeforeMigrate && doBuild) {
      // Build with apps still up — no pause yet, so a build failure aborts without
      // any service having been stopped.
      mark('build');
      run('Building', config.hooks.build);
      steps.push('build');
    }

    if (!skipMigrate) {
      if (config.preMigrationChecks.length) mark('preMigrationChecks');
      for (const check of config.preMigrationChecks) {
        run(`Pre-migration check: ${check.name}`, check.command);
        steps.push(`pre-migration-check:${check.name}`);
      }
      if (config.dbBoundApps.length) {
        // Stop DB-bound processes BEFORE the backup — matches release.js
        // (:488-494): a writer left online during the snapshot can produce an
        // inconsistent backup, defeating the entire reason the backup gate exists.
        //
        // The stop itself is tolerant twice over (`|| true` AND `tolerate: true`
        // below) because `pm2 stop` legitimately errors when an app isn't
        // running or isn't registered yet — that must never fail a deploy. But
        // a tolerant stop is not proof anything actually stopped, so verify it:
        // snapshot which dbBoundApps are online BEFORE the attempt, then assert
        // none of THOSE are still online after. Scoped to apps we observed
        // online — one that was already stopped, or was never registered, is
        // not this deploy's problem and must not turn into a spurious abort.
        //
        // --dry-run never actually pauses anything (the fake runtime always
        // reads back empty), so verifying the pause is meaningless there — a
        // dry run must never abort on it. Skip the whole verification and fall
        // back to resuming every configured dbBoundApp if something downstream
        // still manages to fail during the dry run.
        const dryRun = normalizeRuntime(runtime).dryRun;
        if (dryRun) {
          log.warning('--dry-run: skipping DB-bound pause verification (pm2 state is never real under a dry run).');
          mark('stop-writers');
          run(`Pausing DB-bound apps (${config.dbBoundApps.join(', ')})`,
            `pm2 stop ${config.dbBoundApps.join(' ')} 2>/dev/null || true`, { tolerate: true });
          dbAppsPaused = true;
          pausedApps = config.dbBoundApps;
        } else {
          // Unknown state must never be treated as safe (PTRY-510 Part 2): a
          // bounded retry absorbs a one-off pm2/ssh hiccup, but if `pm2 jlist`
          // is STILL unreadable after retrying, abort — nothing has been
          // stopped yet, so this is a clean abort with nothing to recover.
          const onlineBeforePause = readOnlineDbBoundApps(config.dbBoundApps, config, c);
          if (onlineBeforePause === null) {
            throw new Error(
              `Deploy aborted: could not determine which DB-bound app(s) (${config.dbBoundApps.join(', ')}) were `
              + `running — \`pm2 jlist\` was unreadable after ${DB_STATE_READ_ATTEMPTS} attempts. Nothing has been `
              + 'paused; refusing to proceed into the migration window with unknown state.',
            );
          }

          mark('stop-writers');
          run(`Pausing DB-bound apps (${config.dbBoundApps.join(', ')})`,
            `pm2 stop ${config.dbBoundApps.join(' ')} 2>/dev/null || true`, { tolerate: true });
          dbAppsPaused = true;
          // Resume only the apps we actually observed running before the pause
          // (PTRY-510 Part 3) — an app that was already stopped stays stopped.
          pausedApps = [...onlineBeforePause];

          if (onlineBeforePause.size) {
            const onlineAfterPause = readOnlineDbBoundApps(config.dbBoundApps, config, c);
            if (onlineAfterPause === null) {
              // Still unreadable after retrying, and apps we observed running
              // are now paused with no way to confirm it took — fail closed:
              // resume, then abort. Unlike the pre-pause case, something HAS
              // been stopped by now, so this is not a no-op abort.
              resumeDbApps();
              throw new Error(
                `Deploy aborted: could not confirm DB-bound app(s) (${[...onlineBeforePause].join(', ')}) stopped `
                + `— \`pm2 jlist\` was unreadable after ${DB_STATE_READ_ATTEMPTS} attempts following the pause `
                + 'attempt. Resumed the apps observed running before the pause; unknown state must not be '
                + 'treated as safe.',
              );
            }
            const stillOnline = [...onlineBeforePause].filter((name) => onlineAfterPause.has(name));
            if (stillOnline.length) {
              // Same recovery contract as every other gate in this window: resume
              // whatever we paused before aborting, so a failure here never
              // leaves production stopped.
              resumeDbApps();
              throw new Error(
                `Deploy aborted: DB-bound app(s) still running after the pause step (${stillOnline.join(', ')}) — `
                + 'a writer left online during the pre-migration backup can produce an inconsistent backup. '
                + 'A resume was attempted for the apps observed running before the pause.',
              );
            }
          }
        }
      }
      if (config.hooks.backup) {
        mark('backup');
        // Backup BEFORE migrating, AFTER writers are stopped. A failed backup must
        // still abort before any schema change — apps are already paused by now,
        // so (unlike before this fix) resume them on failure, same as every other
        // gate in this window.
        const backup = gate(
          { message: 'Pre-migration database backup', command: config.hooks.backup },
          config,
          c,
          { capture: true, onFail: resumeDbApps },
        );
        // Capture is required to correlate the backup with the delivery event.
        // Replay stdout so legacy hooks retain their operator-visible output.
        for (const line of (backup.output || '').split('\n').filter(Boolean)) log.info(line);
        backupId = backupIdFromOutput(backup.output, { log });
        steps.push('backup');
      }
      if (config.hooks.migrate) {
        mark('migrate');
        safeStep('Running database migrations', config.hooks.migrate);
        steps.push('migrate');
      }
    }

    if (!buildBeforeMigrate && doBuild) {
      // Default: build while apps are paused (bewks' model); resume-on-failure so a
      // broken build never leaves the fleet stopped.
      mark('build');
      safeStep('Building', config.hooks.build);
      steps.push('build');
    }

    // Pre-restart checks: gated, run IMMEDIATELY BEFORE the restart step — after
    // build, with any dbBoundApps still paused. A failure here resumes paused apps
    // first (safeStep), same contract as a failed build in this window. Generic:
    // the kit runs them, the consumer supplies them (e.g. a port-conflict guard
    // against the freshly-built candidate before it takes over the port). Each
    // check is an ARBITRARY command a consumer supplies -- one could itself run
    // `git pull`/`git checkout` and move HEAD -- so the HEAD-equals-R assertion
    // below MUST run after every one of these, never before, or a check that
    // moves HEAD could let a descendant of R ship silently past every guard.
    if (config.preRestartChecks.length) mark('preRestartChecks');
    for (const check of config.preRestartChecks) {
      safeStep(`Pre-restart check: ${check.name}`, check.command);
      steps.push(`pre-restart-check:${check.name}`);
    }

    // HEAD-equals-R assertion #2 of 2: right before activation/cutover
    // (restart), AFTER every pre-restart check has run. Install/generate/
    // verify-pins/migrate/preRestartChecks have all run since assertion #1 --
    // any one of them (a hook, a generator, or an arbitrary consumer-supplied
    // check command) could in principle have moved HEAD -- so re-confirm the
    // target is about to restart onto the exact release auto-cut produced,
    // not something else.
    if (R) {
      const headBeforeActivateRes = runOnTarget('git rev-parse HEAD', config, { runtime, capture: true });
      const headBeforeActivate = (headBeforeActivateRes.output || '').trim();
      if (headBeforeActivate !== R) {
        // Same recovery contract as every other gate in the paused window
        // (safeStep): resume any dbBoundApps we paused before aborting.
        resumeDbApps();
        throw new Error(
          `Deploy aborted: expected HEAD to still equal ${rLabel} ${R.slice(0, 12)} immediately before `
          + `activation, but HEAD at ${config.projectDir} is ${headBeforeActivate.slice(0, 12) || '(empty)'} `
          + '-- something mutated HEAD mid-deploy (a hook, or a concurrent process on the target, or a '
          + 'pre-restart check). Aborting rather than restarting onto the wrong commit.',
        );
      }
    }

    if (config.appNames.length) {
      mark('pm2-restart');
      const restartCmd = config.hooks.restart || pm2StartOrRestart(config.appNames, config);
      // safeStep, not run: this is still inside the paused window. A failed
      // restart used to abort straight through `run()`, leaving apps we paused
      // for the migration stopped with nothing attempting to bring them back.
      safeStep(`Restarting apps (${config.appNames.join(', ')})`, restartCmd);
      steps.push('restart');

      // Ensure auxiliary PM2 processes are up after the main restart — a cloudflared
      // tunnel, a sidecar worker, anything that isn't the health-gated app. Generic
      // and tolerant: a process that's already running, or briefly flaps, must never
      // fail an otherwise-healthy deploy. Not a tunnel-specific concept.
      for (const name of config.ensureApps) {
        run(`Ensuring ${name}`, pm2StartOrRestart(name, config), { tolerate: true });
      }
      if (config.ensureApps.length) steps.push('ensure');

      run('Persisting PM2 process list', 'pm2 save 2>/dev/null || true', { tolerate: true });
    }

    // A dbBoundApp we paused above is only brought back if something else happens
    // to cover it: appNames restarts, or the ensureApps loop. One covered by
    // neither was left stopped while the deploy reported success (PKG-82 Bug 3).
    // ensureApps only runs when appNames is non-empty, so it counts as coverage
    // only under that same condition — otherwise a stranded app would be missed
    // again whenever appNames is empty.
    if (dbAppsPaused) {
      const ensured = config.appNames.length ? config.ensureApps : [];
      const stranded = config.dbBoundApps.filter(
        (name) => !config.appNames.includes(name) && !ensured.includes(name),
      );
      if (stranded.length) {
        if (!config.appNames.length) mark('pm2-restart');
        run(`Restarting DB-bound apps (${stranded.join(', ')})`, pm2StartOrRestart(stranded, config));
      }
      dbAppsPaused = false;
    }

    mark('health');
    const healthy = waitForHealth(config, c);
    if (c.timing) c.timing.endWindow('health');
    if (!healthy) {
      throw new Error(
        'Deploy completed but the application is unhealthy: the new code is now live and failing health '
        + 'checks. Legacy deploys have no previous release to auto-flip back to — run `deploy-kit rollback` '
        + 'to restore the previous revision.',
      );
    }
    steps.push('health');

    if (config.postDeployChecks.length) mark('postDeployChecks');
    for (const check of config.postDeployChecks) {
      gate({ message: `Post-deploy check: ${check.name}`, command: check.command }, config, c);
      steps.push(`post-check:${check.name}`);
    }

    let deliveryEvent;
    if (config.deliveryEvent?.command) {
      const backupReference = backupReferenceFromId(backupId);
      const payload = JSON.stringify({
        event: 'deployment', status: 'succeeded', branch,
        revision: runOnTarget('git rev-parse HEAD', config, { runtime, capture: true }).output.trim(),
        deployedAt: new Date().toISOString(),
        ...(backupReference ? { backupReference } : {}),
      });
      // Legacy in-place deploys have no shared/ directory that survives across
      // deploys (that only exists under the release layout, which delegates to
      // release.js above before reaching this code) -- so there is nothing
      // truthful to hand a hook here. Leaving DEPLOY_KIT_SHARED_DIR unset beats
      // exporting an empty or wrong value; consumers fall back to their own
      // resolution. `sharedDir` is only ever non-null on that other pipeline.
      const sharedDir = config.layout && config.layout.type === 'releases' ? `${config.projectDir}/shared` : null;
      // `export …; ` (not a bare assignment prefix) so a compound hook command
      // (`cd … && … ; node …`) sees the variable in its last command too.
      const env = sharedDir ? `export DEPLOY_KIT_SHARED_DIR='${sharedDir}'; ` : '';
      // Non-gating by design (tolerate: true) -- a broken announcement must
      // never turn a healthy deploy into a failure. But "reported" has to mean
      // something observable: before this, a failure here was a silent sink --
      // no warning, no trace in the result. Surface it both ways so an operator
      // (or a caller reading DeployResult) can actually tell delivery failed.
      const delivered = run('Emitting delivery event', `${env}${config.deliveryEvent.command}`, { tolerate: true, input: payload });
      steps.push('delivery-event');
      if (!delivered) {
        log.warning(
          'Delivery event command failed (deliveryEvent.command); the event was NOT delivered. This does not '
          + 'fail the deploy, but the receiving system never heard about this deployment.',
        );
      }
      deliveryEvent = { delivered };
    }

    // Restart, health and every post-deploy check have passed: record the commit now
    // running (HEAD after the pull/sha checkout) for host monitoring.
    writeLastDeployRecord(config, {
      sha: runOnTarget('git rev-parse HEAD', config, { runtime, capture: true }).output.trim(),
      layout: 'legacy',
    }, c);

    // The resume window (crash-recovery pointer at .deploy-kit/pending-release.json
    // on the CONTROLLER) only closes once R has actually landed on the target --
    // a full, healthy deployment, right here, not at merge time (auto-cut itself
    // never clears it). Best-effort: a failure clearing the pointer must never
    // turn an otherwise-successful deploy into a failure -- worst case a future
    // auto-cut run logs a redundant "resuming" message for a release that
    // already shipped.
    if (autoCutResult.ran) {
      try {
        clearAutoCutPending({ projectRoot: options.projectRoot || process.cwd() }, c);
      } catch (error) {
        log.warning(`auto-cut: could not clear the pending-release pointer after a successful deploy: ${error.message}`);
      }
    }

    log.success('Deployment completed successfully');
    return {
      branch, mode: config.mode, host: config.host, steps, healthy, ...(deliveryEvent ? { deliveryEvent } : {}),
    };
  } finally {
    // Remove the signal handlers on every exit path (success or thrown) so they
    // never leak across calls — matches release.js's own SIGINT/SIGTERM cleanup.
    process.removeListener('SIGINT', sigHandlers.SIGINT);
    process.removeListener('SIGTERM', sigHandlers.SIGTERM);
    release();
  }
}

// Roll the target back to the revision recorded before the last deploy:
// `git reset --hard <prev SHA>` + reinstall + rebuild + restart. Data is NOT
// touched — we print the matching `db-backup restore` command instead of
// auto-restoring, since a schema rollback is the operator's call.
function rollback(config, options = {}, ctx = {}) {
  assertTransitionAuthorityEntryPoint(config, { supported: config.layout?.type === 'releases', options });
  assertOwnedEntry(config, options, ctx, 'rollback');
  // Release-layout rollback is a symlink flip to the previous release, not a git
  // reset — a different pipeline. Legacy rollback must refuse a release-layout host.
  if (config.layout && config.layout.type === 'releases') {
    return require('./release').rollbackRelease(config, options, ctx);
  }
  const log = ctx.log || defaultLog;
  const runtime = ctx.runtime;
  const c = { ...ctx, log, sleep: ctx.sleep || defaultSleep, runtime };

  log.header(`⏪ Rolling back (${config.mode}${config.host ? ` → ${config.host}` : ''})`);

  // Lock first, THEN read the recorded SHA — otherwise a concurrent deploy could
  // rewrite the file between our read and the lock, resetting to the wrong SHA.
  const release = acquireLock(config, c, { steal: options.stealLock === true });
  try {
    // Fail closed if the host is on the release layout (legacy git-reset rollback
    // would be destructive there).
    assertNotReleaseHost(config, c);
    const prev = runOnTarget(`cat ${prevShaFile(config)} 2>/dev/null || true`, config, { capture: true, runtime });
    const sha = (prev.output || '').trim();
    if (!PLAUSIBLE_SHA_RE.test(sha)) {
      throw new Error(`No recorded previous revision (${prevShaFile(config)}); cannot roll back automatically.`);
    }

    const run = (message, command, opts) => {
      log.step(message);
      const res = runOnTarget(command, config, { runtime });
      if (!res.ok && !opts?.tolerate) throw new Error(`Rollback aborted: ${message} failed`);
      return res.ok;
    };

    run(`Resetting to ${sha.slice(0, 12)}`, `git reset --hard ${sha}`);
    if (!options.skipDeps) {
      installInPlace({
        config, options, runtime, run, log, annotate: () => {},
      });
      // Same rationale as the forward deploy (PKG-127): a generator baked into
      // `hooks.build` can be skipped by a build tool's cache, so it must run
      // as its own always-invoked step, never folded into build.
      if (config.hooks.generate) run('Running post-install generation', config.hooks.generate);
    }
    if (!options.skipBuild && config.hooks.build) run('Building', config.hooks.build);
    // Same gate as the forward deploy, immediately before restart — a rollback
    // restart is just as capable of colliding with a squatting process as a
    // forward one, so the guard must cover both.
    for (const check of config.preRestartChecks) {
      run(`Pre-restart check: ${check.name}`, check.command);
    }
    if (config.appNames.length) {
      run(`Restarting apps (${config.appNames.join(', ')})`, config.hooks.restart || pm2StartOrRestart(config.appNames, config));
      for (const name of config.ensureApps) {
        run(`Ensuring ${name}`, pm2StartOrRestart(name, config), { tolerate: true });
      }
      run('Persisting PM2 process list', 'pm2 save 2>/dev/null || true', { tolerate: true });
    }

    const healthy = waitForHealth(config, c);
    if (!healthy) throw new Error('Rollback completed but the application is unhealthy');

    log.success(`Rolled back to ${sha.slice(0, 12)}`);
    if (config.hooks.backup) {
      log.warning('Code rolled back. If the failed deploy ran a migration, restore data with your db-backup restore command (e.g. `npx db-backup restore --prod`).');
    }
    return { sha, mode: config.mode, host: config.host, healthy };
  } finally {
    release();
  }
}

module.exports = { deploy, rollback, resolveBranch, waitForHealth, lockDir, prevShaFile };
