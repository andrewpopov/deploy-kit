'use strict';

// `deploy-kit deploy --on-host` (PKG-187), the OPERATOR side: validate, preflight the
// host, stage a self-contained bundle in a run dir, record a local receipt, submit
// `host-run` as a transient systemd user unit, then attach. The pipeline itself runs
// on the host (host-run.js); this process may die at any point after submission and
// the deploy carries on. See docs/design/on-host-spec.md.
//
// Every ssh call goes through runOnTarget, so config `ssh` options apply exactly as
// they do for an ssh-mode deploy.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { runOnTarget, runScriptOnTarget, shQuote } = require('../exec');
const { validateConfig } = require('../config');
const { lockId } = require('../lock');
const { log: defaultLog } = require('../log');
const { FULL_SHA_RE } = require('../sha-options');
const { resolveShipConfig } = require('../ship-config');
const { OnHostError, listFiles, sha256File } = require('./host-run');
const { readArtifact: readInstalledArtifact } = require('../artifact');
const { RUN_ID_RE } = require('./outcome');
const { REQUEST_ID_RE } = require('./status');
const { appendReceipt, SAFE_ABS_PATH_RE } = require('./receipts');
const { attachReceipt, EXIT_TRANSPORT_LOST } = require('./attach');

const MIN_NODE_MAJOR = 20;
const PREFLIGHT_TIMEOUT_SECONDS = 30;
const UPLOAD_TIMEOUT_SECONDS = 300;
const VERIFY_TIMEOUT_SECONDS = 60;
const SUBMIT_TIMEOUT_SECONDS = 30;
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;
// Non-empty and free of control characters (a newline would forge a preflight line).
const isPlainText = (v) => v !== '' && ![...v].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
const UMASK_RE = /^[0-7]{3,4}$/;
const OPTIONAL_CAPTURE_ENV = ['LANG', 'PM2_HOME'];

// ---- 1. flags and config ------------------------------------------------------------

// The checks that need only the operator's own flags, so they run BEFORE the config is re-read from the sha.
function validateOnHostArguments(options) {
  const refuse = (code, why) => { throw new OnHostError(code, why); };
  if (options.dryRun) refuse('ONHOST_DRY_RUN', '--dry-run is not supported with --on-host (a plan would contact no host, so nothing on-host could be rehearsed)');
  if (options.lock === false) refuse('ONHOST_NO_LOCK', '--no-lock is refused: the on-host run always holds the deploy lock');
  if (options.stealLock) refuse('ONHOST_STEAL_LOCK', '--steal-lock is refused with --on-host; run it as an ssh-mode deploy');
  if (options.branch !== undefined) refuse('ONHOST_BRANCH', '--branch is refused with --on-host; pass --sha');
  if (options.stash === false) refuse('ONHOST_NO_STASH', '--no-stash has no meaning under the releases layout and is refused with --on-host');
  if (options.sha === undefined) refuse('ONHOST_NO_SHA', '--on-host requires --sha <40-hex> (the exact commit to deploy)');
  if (!FULL_SHA_RE.test(options.sha)) refuse('ONHOST_NO_SHA', `--sha ${JSON.stringify(options.sha)} is not 40 lowercase hex characters`);
  if (options.autoCut !== false) refuse('ONHOST_AUTO_CUT', '--on-host requires --no-auto-cut (the host cannot cut a release)');
  if (options.runId !== undefined && !RUN_ID_RE.test(options.runId)) {
    refuse('ONHOST_RUN_ID', `--run-id ${JSON.stringify(options.runId)} must match YYYYMMDDTHHMMSSZ-<12 hex>-<8 hex>`);
  }
}

// Arguments plus everything that reads the config; call it with the config that will ship.
function validateOnHostRequest(config, options) {
  const refuse = (code, why) => { throw new OnHostError(code, why); };
  validateOnHostArguments(options);
  if (!config.layout || config.layout.type !== 'releases') refuse('ONHOST_LAYOUT', 'config layout.type must be "releases"');
  if (config.mode !== 'ssh') refuse('ONHOST_MODE', `config mode must be "ssh" (got ${JSON.stringify(config.mode)})`);
  if (typeof config.host !== 'string' || !/^[^\s-]\S*$/.test(config.host)) refuse('ONHOST_HOST', 'config host must be a non-empty user@host');
  if (config.lock === false) refuse('ONHOST_LOCK', 'config lock must not be false');
  if (!Number.isFinite(config.stepTimeoutSeconds) || config.stepTimeoutSeconds <= 0) {
    refuse('ONHOST_STEP_TIMEOUT', 'config stepTimeoutSeconds must be a finite number > 0 (an on-host run has no other bound)');
  }
  if (typeof config.projectDir !== 'string' || !SAFE_ABS_PATH_RE.test(config.projectDir)) {
    refuse('ONHOST_PROJECT_DIR', `config projectDir ${JSON.stringify(config.projectDir)} must be a plain absolute path (the systemd unit does not expand $HOME or ~)`);
  }
  if (!Array.isArray(config.appNames)) refuse('ONHOST_CONFIG', 'config appNames must be an array');
  requestMeta(config, options);
  if (config.onHost != null) {
    // One rule: the same validator config.js runs at load time (a caller can bypass load-time validation).
    const problems = validateConfig({ onHost: config.onHost }, { source: 'config' });
    if (problems.length) refuse('ONHOST_ENV', problems.join('; '));
  }
}

// BRAIN-636 D4a: the request flags (--kind --request --epoch --not-after --expect-reservation) become
// meta.json fields. All five or none; an onHost.required app must pass all five. A recover names the run it
// settles (--parent-run); every other kind has no parent run. -> the meta fields, or null when no request was given.
function requestMeta(config, options) {
  const refuse = (why) => { throw new OnHostError('ONHOST_REQUEST', why); };
  const given = ['kind', 'request', 'epoch', 'notAfter', 'expectReservation'].filter((key) => options[key] !== undefined);
  const required = Boolean(config.onHost && config.onHost.required);
  if (given.length === 0 && !required) return null;
  if (given.length < 5) refuse('--kind, --request, --epoch, --not-after and --expect-reservation must all be given together (and are required for an onHost.required app)');
  if (!['deploy', 'rollback', 'recover'].includes(options.kind)) refuse('--kind must be deploy, rollback or recover');
  if (!REQUEST_ID_RE.test(options.request)) refuse('--request must match [A-Za-z0-9_.-]+');
  const integer = (name, text) => {
    if (!/^(0|[1-9][0-9]{0,14})$/.test(text)) refuse(`${name} must be a non-negative integer`);
    return Number(text);
  };
  let expectReservation;
  try {
    expectReservation = JSON.parse(options.expectReservation);
  } catch {
    refuse('--expect-reservation must be JSON');
  }
  if (options.kind === 'rollback') {
    if (typeof options.rollbackTo !== 'string' || !FULL_SHA_RE.test(options.rollbackTo)) refuse('--to must be the 40 lowercase hex characters of the release to return to');
    if (options.rollbackTo !== options.sha) refuse('a rollback request carries its target as the run sha');
  } else if (options.rollbackTo !== undefined) {
    refuse('--to is only valid for a rollback');
  }
  if (options.kind === 'recover') {
    if (typeof options.parentRun !== 'string' || !RUN_ID_RE.test(options.parentRun)) refuse('--parent-run must be the run id of the deploy being recovered');
  } else if (options.parentRun !== undefined) {
    refuse('--parent-run is only valid for a recover');
  }
  return {
    kind: options.kind,
    requestId: options.request,
    ...(options.kind === 'rollback' ? { rollbackTo: options.rollbackTo } : {}),
    parentRequestId: null,
    parentRunId: options.kind === 'recover' ? options.parentRun : null,
    epoch: integer('--epoch', options.epoch),
    notAfter: integer('--not-after', options.notAfter),
    expectReservation,
  };
}

// ---- 2. preflight -------------------------------------------------------------------

// Every name whose value is captured from the host's ssh environment, each exactly once.
const captureEnvNames = (config) => [...new Set([...OPTIONAL_CAPTURE_ENV, ...((config.onHost && config.onHost.env) || [])])];

// The remote script speaks a line protocol of KEY=<hex> lines. EVERY value is hex-encoded before
// it is printed, so no captured byte (a newline in an env value, say) can ever be read back as a
// protocol line of its own. Absence is explicit: ENVABSENT_<name>=.
// Shared with target-state's read-only `linger` probe: prints `yes` or `no`, empty when loginctl cannot say.
const LINGER_PROBE = 'loginctl show-user "$u" -p Linger 2>/dev/null | cut -d= -f2';

function preflightScript(config) {
  const unitPattern = `^deploy-kit-${lockId(config).replace(/\./g, '\\.')}-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}-[0-9a-f]{8}\\.service$`;
  return [
    'dk_emit() { printf \'%s=%s\\n\' "$1" "$(printf \'%s\' "$2" | od -An -v -tx1 | tr -d \' \\n\')"; }',
    'u=${USER:-$(id -un)}; uid=$(id -u)',
    'XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$uid}; export XDG_RUNTIME_DIR',
    'dk_emit DK_USER "$u"; dk_emit DK_UID "$uid"',
    `dk_emit DK_LINGER "$(${LINGER_PROBE})"`,
    'if systemctl --user show-environment >/dev/null 2>&1; then dk_emit DK_USER_MANAGER yes; else dk_emit DK_USER_MANAGER no; fi',
    'node_bin=$(command -v node 2>/dev/null) || true',
    'dk_emit DK_NODE "$(readlink -f "$node_bin" 2>/dev/null)"',
    'dk_emit DK_NODE_MAJOR "$(node -p \'process.versions.node.split(".")[0]\' 2>/dev/null)"',
    `dk_emit DK_ACTIVE_UNITS "$(systemctl --user list-units --all --no-legend --plain --state=activating,active,deactivating 'deploy-kit-*' 2>/dev/null | awk '{print $1}' | grep -Ec ${shQuote(unitPattern)})"`,
    'dk_emit DK_SHELL "$(getent passwd "$u" | cut -d: -f7)"',
    'dk_emit DK_GROUPS "$(id -G)"; dk_emit DK_GROUP_NAMES "$(id -G -n)"; dk_emit DK_GID "$(id -g)"',
    // The manager's groups are emitted only when readable, so an absent key means "could not read" (never "none").
    'mgr_pid=$(systemctl show "user@$uid.service" -p MainPID --value 2>/dev/null) || true',
    'case $mgr_pid in \'\'|0|*[!0-9]*) ;; *) mgr_line=$(grep \'^Groups:\' "/proc/$mgr_pid/status" 2>/dev/null) && dk_emit DK_MANAGER_GROUPS "${mgr_line#Groups:}" ;; esac',
    'dk_emit DK_UMASK "$(umask)"',
    'dk_emit DK_OOM "$(cat /proc/self/oom_score_adj)"',
    'dk_emit DK_PATH "$PATH"; dk_emit DK_HOME "$HOME"',
    'dk_emit DK_LOGNAME "${LOGNAME:-$u}"',
    '[ -n "${NODE_OPTIONS+x}" ] && dk_emit DK_NODE_OPTIONS_SET 1',
    ...captureEnvNames(config).map((name) => `if [ -n "\${${name}+x}" ]; then dk_emit ENV_${name} "$${name}"; else dk_emit ENVABSENT_${name} 1; fi`),
    'dk_emit DK_END 1',
  ].join('\n');
}

// Decodes the hex lines into a Map of KEY -> string. Anything that is not exactly KEY=<hex> is
// refused, so a forged line cannot exist: the only bytes a captured value can contribute are hex digits.
function parseKeyValues(output) {
  const values = new Map();
  for (const line of output.split('\n')) {
    if (line === '') continue;
    const match = /^([A-Z0-9_]+)=((?:[0-9a-f]{2})*)$/.exec(line);
    if (!match || values.has(match[1])) {
      throw new OnHostError('ONHOST_PREFLIGHT', `unparseable or repeated preflight line ${JSON.stringify(line.slice(0, 80))}`);
    }
    const bytes = Buffer.from(match[2], 'hex');
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new OnHostError('ONHOST_PREFLIGHT', `${match[1]} is not valid UTF-8`);
    values.set(match[1], text);
  }
  if (!values.has('DK_END')) throw new OnHostError('ONHOST_PREFLIGHT', 'preflight output was cut short (no DK_END)');
  return values;
}

// A user's long-lived `systemd --user` manager keeps the supplementary groups it started with, and every
// transient unit inherits them. A group added to the user later is therefore missing from the unit, and a
// hook fails deep inside a deploy with the writers already stopped. Refuse before anything is touched.
// An unreadable manager (key absent) warns and skips: that is a gap in the check, not evidence of a problem.
function assertManagerHasUserGroups(kv, { user, uid }, log) {
  const wanted = kv.get('DK_GROUPS');
  const held = kv.get('DK_MANAGER_GROUPS');
  if (wanted === undefined || held === undefined) {
    log.warning(`could not read the supplementary groups of user@${uid}.service; skipping the stale-group check`);
    return;
  }
  const split = (text) => text.split(/\s+/).filter(Boolean);
  const names = split(kv.get('DK_GROUP_NAMES') || '');
  const primary = kv.get('DK_GID');
  const managerGroups = new Set(split(held));
  const missing = split(wanted)
    .map((gid, index) => ({ gid, name: names[index] }))
    .filter(({ gid }) => gid !== primary && !managerGroups.has(gid));
  if (!missing.length) return;
  const list = missing.map(({ gid, name }) => (name ? `${name} (${gid})` : gid)).join(', ');
  throw new OnHostError(
    'ONHOST_STALE_GROUPS',
    `the user manager user@${uid}.service was started before ${user} was added to: ${list}, so every on-host unit would miss it; `
    + `run: sudo systemctl restart user@${uid}.service (apps under system-level pm2 units are unaffected), then redeploy`,
  );
}

// Turns the preflight's KEY=VALUE reply into the capture the unit is built from, or throws
// a named refusal. Pure: tests feed it text.
function parsePreflight(output, config, log = defaultLog) {
  const kv = parseKeyValues(output);
  const need = (key, valid, what) => {
    const value = kv.get(key);
    if (value === undefined || !valid(value)) {
      throw new OnHostError('ONHOST_PREFLIGHT', `${key} is missing or invalid (${what}): ${JSON.stringify(value)}`);
    }
    return value;
  };
  const user = need('DK_USER', (v) => SAFE_NAME_RE.test(v), 'a login name');
  const uid = need('DK_UID', (v) => /^\d+$/.test(v), 'a numeric uid');
  const home = need('DK_HOME', (v) => SAFE_ABS_PATH_RE.test(v), 'a plain absolute path');
  const shell = need('DK_SHELL', (v) => SAFE_ABS_PATH_RE.test(v), 'an absolute login shell path');
  const umask = need('DK_UMASK', (v) => UMASK_RE.test(v), 'an octal umask');
  const oomScoreAdj = Number(need('DK_OOM', (v) => /^-?\d+$/.test(v), 'an integer'));
  const pathValue = need('DK_PATH', isPlainText, 'a PATH');
  const logname = need('DK_LOGNAME', (v) => SAFE_NAME_RE.test(v), 'a login name');

  if (kv.get('DK_LINGER') !== 'yes') {
    throw new OnHostError('ONHOST_NO_LINGER', `lingering is not enabled for ${user}; run: sudo loginctl enable-linger ${user}`);
  }
  if (kv.get('DK_USER_MANAGER') !== 'yes') {
    throw new OnHostError('ONHOST_NO_USER_MANAGER', `\`systemctl --user\` does not work for ${user} over ssh (is the user manager running and XDG_RUNTIME_DIR /run/user/${uid} present?)`);
  }
  assertManagerHasUserGroups(kv, { user, uid }, log);
  const node = kv.get('DK_NODE');
  const nodeMajor = Number(kv.get('DK_NODE_MAJOR'));
  if (!node || !SAFE_ABS_PATH_RE.test(node) || !Number.isInteger(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
    throw new OnHostError('ONHOST_NODE', `node >= ${MIN_NODE_MAJOR} is required on the ssh PATH (found ${JSON.stringify(node || null)}, major ${JSON.stringify(kv.get('DK_NODE_MAJOR') || null)})`);
  }
  const active = Number(kv.get('DK_ACTIVE_UNITS'));
  if (!Number.isInteger(active)) throw new OnHostError('ONHOST_PREFLIGHT', 'DK_ACTIVE_UNITS is not a number');
  if (active > 0) {
    throw new OnHostError('ONHOST_ALREADY_RUNNING', `an on-host deploy for ${lockId(config)} is already running (${active} active deploy-kit unit)`);
  }
  if (kv.has('DK_NODE_OPTIONS_SET')) {
    log.warning('NODE_OPTIONS is set in the ssh environment; the on-host run does not forward it, so it may differ from an ssh-mode deploy');
  }

  const env = {};
  const absentEnv = [];
  for (const name of captureEnvNames(config)) {
    const value = kv.get(`ENV_${name}`);
    if (value === undefined) {
      if (!kv.has(`ENVABSENT_${name}`)) throw new OnHostError('ONHOST_PREFLIGHT', `the preflight reported neither ENV_${name} nor ENVABSENT_${name}`);
      absentEnv.push(name);
    } else if (value !== '' && !isPlainText(value)) {
      throw new OnHostError('ONHOST_PREFLIGHT', `ENV_${name} holds control characters`);
    } else env[name] = value;
  }
  return {
    user, uid, home, shell, umask, oomScoreAdj, node, logname, path: pathValue, env, absentEnv,
  };
}

const SILENT_LOG = { warning() {} };

// The preflight as a read-only verdict: parsePreflight's refusal, reported instead of thrown.
function preflightVerdict(output, config) {
  try {
    parsePreflight(output, config, SILENT_LOG);
    return { ok: true, problems: [] };
  } catch (error) {
    if (!(error instanceof OnHostError)) throw error;
    return { ok: false, problems: [error.message] };
  }
}

// ---- 3. bundle ----------------------------------------------------------------------

function jsYamlRoot() {
  let dir = path.dirname(require.resolve('js-yaml'));
  while (!fs.existsSync(path.join(dir, 'package.json')) || JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name !== 'js-yaml') {
    const parent = path.dirname(dir);
    if (parent === dir) throw new OnHostError('ONHOST_BUNDLE', 'cannot locate the js-yaml package');
    dir = parent;
  }
  return dir;
}

// Stage bundleDir/{kit/, config.json, meta.json, manifest.sha256}. Everything is a real file
// (symlinks dereferenced); tests and the host-run cannot tell it from a hand-copied tree.
function buildBundle(bundleDir, { kitRoot, jsYamlDir, config, meta }) {
  const kitDir = path.join(bundleDir, 'kit');
  const copy = (from, to, filter) => fs.cpSync(from, to, { recursive: true, dereference: true, filter });
  fs.mkdirSync(kitDir, { recursive: true });
  fs.copyFileSync(path.join(kitRoot, 'package.json'), path.join(kitDir, 'package.json'));
  copy(path.join(kitRoot, 'src'), path.join(kitDir, 'src'), (src) => path.basename(src) !== '__tests__');
  copy(jsYamlDir, path.join(kitDir, 'node_modules', 'js-yaml'));
  fs.writeFileSync(path.join(bundleDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  fs.writeFileSync(path.join(bundleDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  const files = [...listFiles(kitDir, bundleDir), 'config.json', 'meta.json'].sort();
  const manifest = files.map((rel) => `${sha256File(path.join(bundleDir, rel))}  ${rel}\n`).join('');
  fs.writeFileSync(path.join(bundleDir, 'manifest.sha256'), manifest);
  return { files, manifest };
}

function tarBundle(bundleDir) {
  // Named entries, never `.`: extracting `./` would reset the run dir's 0700 mode.
  return execFileSync('tar', ['-c', '--format=ustar', '-C', bundleDir, 'kit', 'config.json', 'meta.json', 'manifest.sha256'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 256 * 1024 * 1024,
  });
}

// ---- 4-6. identity, receipt, submission ----------------------------------------------

function newRunId(now, sha, randomHex) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const runId = `${stamp}-${sha.slice(0, 12)}-${randomHex(4)}`;
  if (!RUN_ID_RE.test(runId)) throw new OnHostError('ONHOST_RUN_ID', `generated run id ${runId} is malformed`);
  return runId;
}

// systemd substitutes $VAR / ${VAR} in ExecStart words at exec time, so a literal `$` is written `$$`.
// `%` is NOT escaped: systemd-run hands ExecStart argv over D-Bus and no specifier expansion happens
// there, so `%%` would reach the process as a literal `%%` (verified on the harness host, proof scenario m).
// Probed there too: `%` in WorkingDirectory=, StandardOutput=append: and ExecStopPost= values of a transient
// unit is literal as well. Those paths (projectDir, home, runDir) are nonetheless restricted to
// [A-Za-z0-9_./-] (SAFE_ABS_PATH_RE), so a `%` or `$` in one is a named refusal, never a surprise.
const systemdEscape = (value) => String(value).replace(/\$/g, '$$$$');

// The full `systemd-run` argv, unquoted. The caller shQuote()s every element.
function buildSubmitArgv({ unit, runDir, projectDir, capture, onHostEnv }) {
  const prop = (text) => `--property=${text}`;
  const runtimeEnv = [
    `PATH=${systemdEscape(capture.path)}`,
    `HOME=${systemdEscape(capture.home)}`,
    `USER=${systemdEscape(capture.user)}`,
    `LOGNAME=${systemdEscape(capture.logname)}`,
    `SHELL=${systemdEscape(capture.shell)}`,
    ...OPTIONAL_CAPTURE_ENV.filter((name) => name in capture.env).map((name) => `${name}=${systemdEscape(capture.env[name])}`),
    `XDG_RUNTIME_DIR=/run/user/${capture.uid}`,
    'INVOCATION_ID=${INVOCATION_ID}', // systemd substitutes this one, deliberately
    ...[...new Set(onHostEnv)].filter((name) => !OPTIONAL_CAPTURE_ENV.includes(name) && name in capture.env).map((name) => `${name}=${systemdEscape(capture.env[name])}`),
  ];
  return [
    'systemd-run', '--user', `--unit=${unit}`,
    prop('Type=exec'), prop('KillMode=process'), prop('OOMPolicy=continue'), prop('TasksMax=infinity'),
    prop(`UMask=${capture.umask}`),
    prop(`WorkingDirectory=${projectDir}`),
    prop(`StandardOutput=append:${runDir}/log`),
    prop(`StandardError=append:${runDir}/log`),
    prop(`ExecStopPost=/bin/sh ${runDir}/kit/src/on-host/record.sh ${runDir}`),
    '--',
    '/usr/bin/env', '-i', ...runtimeEnv,
    capture.node, `${runDir}/kit/src/cli.js`, 'host-run', runDir,
  ];
}

const quoteArgv = (argv) => argv.map(shQuote).join(' ');

// ---- the flow -----------------------------------------------------------------------

function readGitHead(cwd) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

// The identity of the kit being uploaded, as the installed ARTIFACT.json states it (src/artifact.js).
function kitArtifactOf(readArtifact, kitRoot) {
  try {
    const { version, sha256, source } = readArtifact({ root: kitRoot });
    return sha256 === null ? { version, sha256, source } : { version, sha256 };
  } catch (error) {
    throw new OnHostError('ONHOST_ARTIFACT', `cannot read the kit's artifact identity: ${error.message}`);
  }
}

function assertRunDirFree(ssh, runDir) {
  const probe = ssh(`if [ -e ${shQuote(runDir)} ] || [ -L ${shQuote(runDir)} ]; then echo dk-run-exists; else echo dk-run-free; fi`, { timeoutSeconds: PREFLIGHT_TIMEOUT_SECONDS });
  const answer = probe.ok ? String(probe.output).trim() : '';
  if (answer === 'dk-run-exists') throw new OnHostError('ONHOST_RUN_EXISTS', `run dir ${runDir} already exists on the host; a run id is never reused`);
  if (answer !== 'dk-run-free') throw new OnHostError('ONHOST_PREFLIGHT', `could not check whether ${runDir} exists: ${(probe.stderr || probe.error?.message || '').trim()}`);
}

// Returns the process exit code: attach's (0/1/70/75), 1 for a refusal before submission,
// 75 when the submission's outcome is unknown. Never resubmits.
function onHostDeploy(config, options, deps = {}) {
  const {
    runtime,
    log = defaultLog,
    resolveShip = resolveShipConfig,
    now = () => new Date(),
    randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex'),
    receiptsPath,
    kitRoot = path.resolve(__dirname, '..', '..'),
    readArtifact = readInstalledArtifact,
    jsYamlDir = jsYamlRoot(),
    gitHead = () => readGitHead(deps.cwd || process.cwd()),
    attach = attachReceipt,
    attachDeps = {},
  } = deps;
  const sshConfig = { ...config, projectDir: undefined };
  const ssh = (command, callOptions) => runOnTarget(command, sshConfig, { capture: true, runtime, ...callOptions });
  const bundleRoot = fs.mkdtempSync(path.join(deps.tmpRoot || os.tmpdir(), 'deploy-kit-on-host-'));

  try {
    validateOnHostArguments(options);
    if (options.kind !== 'rollback' && options.kind !== 'recover') {
      try {
        ({ config, options } = resolveShip({ config, options, log }));
      } catch (error) {
        throw new OnHostError('ONHOST_CONFIG', error.message);
      }
    }
    validateOnHostRequest(config, options);

    const scripted = runScriptOnTarget(preflightScript(config), sshConfig, {
      capture: true, runtime, timeoutSeconds: PREFLIGHT_TIMEOUT_SECONDS,
    });
    if (!scripted.ok) throw new OnHostError('ONHOST_PREFLIGHT', `preflight ssh failed: ${(scripted.stderr || scripted.error?.message || '').trim()}`);
    const capture = parsePreflight(scripted.output, config, log);

    const startedAt = now();
    const runId = options.runId ?? newRunId(startedAt, options.sha, randomHex);
    const unit = `deploy-kit-${lockId(config)}-${runId}`;
    const runDir = `${capture.home}/.deploy-kit/runs/${runId}`;
    // A controller-supplied id is never reused: the upload's `mkdir` would refuse too, but only after a receipt exists.
    if (options.runId !== undefined) assertRunDirFree(ssh, runDir);

    const resolvedConfig = { ...config, mode: 'local', localShell: capture.shell };
    delete resolvedConfig.host;
    const request = requestMeta(config, options);
    const meta = {
      runId,
      sha: options.sha,
      ...request,
      ...(request ? { kitArtifact: kitArtifactOf(readArtifact, kitRoot) } : {}),
      options: {
        skipBuild: options.skipBuild === true,
        skipDeps: options.skipDeps === true,
        ...(options.forceInstall === true ? { forceInstall: true } : {}),
        skipMigrate: options.skipMigrate === true,
        ...(typeof options.verifyPins === 'boolean' ? { verifyPins: options.verifyPins } : {}),
      },
      operatorVersion: require('../../package.json').version,
      operatorConfigSha256: crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex'),
      operatorGitHead: gitHead(),
      createdAt: startedAt.toISOString(),
      capture: {
        path: capture.path, umask: capture.umask, oomScoreAdj: capture.oomScoreAdj, shell: capture.shell, env: capture.env, absentEnv: capture.absentEnv,
      },
    };
    buildBundle(bundleRoot, {
      kitRoot, jsYamlDir, config: resolvedConfig, meta,
    });
    const tarball = tarBundle(bundleRoot);

    // Receipt BEFORE any byte reaches the host: a lost acknowledgement must still be attachable.
    const receipt = {
      app: config.projectDir, host: config.host, unit, runId, runDir, sha: options.sha, startedAt: startedAt.toISOString(),
    };
    appendReceipt(receipt, receiptsPath);
    log.info(`run: ${runId}  unit: ${unit}  host: ${config.host}`);

    const runsDir = `${capture.home}/.deploy-kit/runs`;
    const upload = ssh(
      `mkdir -m 700 -p ${shQuote(runsDir)} && mkdir -m 700 ${shQuote(runDir)} && tar -x -C ${shQuote(runDir)}`,
      { input: tarball, timeoutSeconds: UPLOAD_TIMEOUT_SECONDS },
    );
    if (!upload.ok) throw new OnHostError('ONHOST_UPLOAD', `uploading the bundle failed; nothing was submitted: ${(upload.stderr || upload.error?.message || '').trim()}`);
    const verify = ssh(`cd ${shQuote(runDir)} && sha256sum -c --quiet manifest.sha256`, { timeoutSeconds: VERIFY_TIMEOUT_SECONDS });
    if (!verify.ok) throw new OnHostError('ONHOST_MANIFEST', `the uploaded bundle does not match its manifest; nothing was submitted: ${(verify.stderr || verify.output || verify.error?.message || '').trim()}`);

    const argv = buildSubmitArgv({
      unit, runDir, projectDir: config.projectDir, capture, onHostEnv: (config.onHost && config.onHost.env) || [],
    });
    const submitted = ssh(quoteArgv(argv), { timeoutSeconds: SUBMIT_TIMEOUT_SECONDS });
    if (!submitted.ok) {
      log.error(`submission outcome unknown — do NOT redeploy; run: deploy-kit attach ${runId}`);
      return EXIT_TRANSPORT_LOST;
    }
    return attach(receipt, config, { runtime, log, ...attachDeps });
  } catch (error) {
    if (!(error instanceof OnHostError)) throw error;
    log.error(error.message);
    return 1;
  } finally {
    fs.rmSync(bundleRoot, { recursive: true, force: true });
  }
}

// `deploy-kit rollback --on-host --to <sha> ...`: the same submission path as a deploy. The run's sha is the
// release it returns to, so the run id, the staged bundle and the host's meta checks need no second shape.
function onHostRollback(config, options, deps = {}) {
  const refuse = (why) => { throw new OnHostError('ONHOST_REQUEST', why); };
  try {
    if (options.kind !== undefined && options.kind !== 'rollback') refuse('rollback --on-host takes no --kind other than rollback');
    if (options.to === undefined || !FULL_SHA_RE.test(options.to)) refuse('--to <40-hex> is required: the sha of the release `previous` must be');
  } catch (error) {
    (deps.log || defaultLog).error(error.message);
    return 1;
  }
  return onHostDeploy(config, {
    ...options, kind: 'rollback', rollbackTo: options.to, sha: options.to, autoCut: false,
  }, deps);
}

// `deploy-kit recover --on-host --parent-run <run-id> ...`: settles the interrupted deploy that run left. It names
// no commit, so the run carries the all-zero sha (meta.sha must be 40 hex); the host's recover gates read the
// journal and the parent run, never this value.
const RECOVER_SHA = '0'.repeat(40);
function onHostRecover(config, options, deps = {}) {
  if (options.kind !== undefined && options.kind !== 'recover') {
    (deps.log || defaultLog).error('recover --on-host takes no --kind other than recover');
    return 1;
  }
  return onHostDeploy(config, {
    ...options, kind: 'recover', sha: RECOVER_SHA, autoCut: false,
  }, deps);
}

module.exports = {
  onHostDeploy, onHostRollback, onHostRecover, validateOnHostRequest, requestMeta, preflightScript, parsePreflight, preflightVerdict, LINGER_PROBE, parseKeyValues, buildBundle, buildSubmitArgv, quoteArgv, newRunId, systemdEscape, jsYamlRoot,
};
