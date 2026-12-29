import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const require = createRequire(__filename);
const kit = require('../index.js') as typeof import('../index');
const release = require('../release.js');
const { prevShaFile } = require('../lock.js');
const { assertTestedRelease } = require('../verified-ref.js');
const { mergeConfig, DEFAULT_CONFIG, validateConfig } = kit;
const { deploy } = kit as any;

// BRAIN-567: requireVerifiedRef. The ancestor logic is exercised against REAL git
// (origin with master ahead of green); only non-git target commands are faked.
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

const roots: string[] = [];
const savedHome = process.env.HOME;
afterEach(() => {
  process.env.HOME = savedHome;
  while (roots.length) rmSync(roots.pop() as string, { recursive: true, force: true });
});

// origin: c1 <- c2 (green) <- c3 (master tip, NOT verified)
function makeOrigin(withGreen = true) {
  const root = mkdtempSync(path.join(tmpdir(), 'dk-verified-'));
  roots.push(root);
  const origin = path.join(root, 'origin');
  git(root, 'init', '-q', '-b', 'master', origin);
  const commit = (name: string) => {
    writeFileSync(path.join(origin, 'f'), name);
    git(origin, 'add', 'f');
    git(origin, 'commit', '-q', '-m', name);
    return git(origin, 'rev-parse', 'HEAD');
  };
  const c1 = commit('c1');
  const c2 = commit('c2');
  if (withGreen) git(origin, 'branch', 'green', c2);
  const c3 = commit('c3');
  return { root, origin, c1, c2, c3 };
}

// The pipeline wraps a step failure in its own error, so the fake records that it reached the stop step.
const SENTINEL = 'STOP-AFTER-GIT-PHASE';

const tag = (origin: string, sha: string) => git(origin, 'tag', 'release-1', sha);
const annotatedTag = (origin: string, sha: string) => git(origin, 'tag', '-a', 'release-1', '-m', 'release', sha);
const NEVER_RELEASED = /was never released: it is in origin\/green but has no release-\* tag/;
const TAGS_UNREADABLE = /could not read the release tags on origin/;

describe('requireVerifiedRef: legacy layout (real git)', () => {
  function legacy(withGreen = true, over: any = {}, { tagsFail = false, moveGreen = false } = {}) {
    const o = makeOrigin(withGreen);
    const target = path.join(o.root, 'target');
    git(o.root, 'clone', '-q', '-b', 'master', o.origin, target);
    git(target, 'reset', '-q', '--hard', o.c1);
    process.env.HOME = o.root;
    const config = mergeConfig(DEFAULT_CONFIG, {
      mode: 'local', projectDir: target, branch: 'master', autoCut: false, lock: false, appNames: [],
      dbBoundApps: [], hooks: { install: 'INSTALL-STEP' }, requireVerifiedRef: 'green', ...over,
    });
    const calls: string[] = [];
    const reached = { stop: false };
    const runtime = {
      execFileSync: (file: string, args: string[], options: any) => {
        const cmd = args[args.length - 1];
        calls.push(cmd);
        if (tagsFail && cmd.includes('ls-remote --tags')) throw new Error('remote unreachable');
        if (cmd.includes('INSTALL-STEP')) reached.stop = true;
        if (cmd.includes('INSTALL-STEP')) throw new Error(SENTINEL);
        const out = execFileSync(file, args, options);
        // The local copy of green moves right after the deploy has read its tip.
        if (moveGreen && cmd.includes('rev-parse --verify')) git(target, 'update-ref', 'refs/remotes/origin/green', o.c1);
        return out;
      },
    };
    const run = (options: any = {}) => deploy(config, { stash: false, ...options }, { runtime, log: quietLog });
    return { ...o, target, config, calls, reached, run, head: () => git(target, 'rev-parse', 'HEAD') };
  }
  const quietLog = {
    header() {}, step() {}, info() {}, warning() {}, error() {}, success() {}, dim() {},
  };

  it('a plain deploy ships the green tip, not the newer master tip', () => {
    const t = legacy();
    expect(() => t.run()).toThrow();
    expect(t.reached.stop).toBe(true);
    expect(t.head()).toBe(t.c2);
    expect(t.calls.some((c) => c.includes('git pull'))).toBe(false);
  });

  it('a --sha newer than green is refused and the target is untouched', () => {
    const t = legacy();
    expect(() => t.run({ sha: t.c3 })).toThrow(/has not passed the full suite \(not contained in origin\/green/);
    expect(t.head()).toBe(t.c1);
  });

  const refused = (t: ReturnType<typeof legacy>, options: any, message: RegExp) => {
    expect(() => t.run(options)).toThrow(message);
    expect(t.head()).toBe(t.c1);
    expect(t.reached.stop).toBe(false);
    expect(t.calls.some((c) => c.includes('merge --ff-only'))).toBe(false);
  };
  const ships = (t: ReturnType<typeof legacy>, sha: string) => {
    expect(() => t.run({ sha })).toThrow();
    expect(t.reached.stop).toBe(true);
    expect(t.head()).toBe(sha);
  };

  it('a --sha inside green without a release tag is refused and the target is untouched', () => {
    const t = legacy();
    refused(t, { sha: t.c1 }, NEVER_RELEASED);
  });

  it('a --sha inside green with a release tag ships', () => {
    const t = legacy();
    tag(t.origin, t.c1);
    ships(t, t.c1);
  });

  it('a --sha at the tip of green ships without a tag', () => {
    const t = legacy();
    ships(t, t.c2);
  });

  it('the checked tip ships even when green moves after the check', () => {
    const t = legacy(true, {}, { moveGreen: true });
    ships(t, t.c2);
  });

  it('an annotated release tag counts', () => {
    const t = legacy();
    annotatedTag(t.origin, t.c1);
    ships(t, t.c1);
  });

  it('a caller pin past green, without --sha, is refused', () => {
    const t = legacy();
    refused(t, { branchTipPin: t.c3 }, /has not passed the full suite/);
  });

  it('release tags that cannot be read refuse the deploy', () => {
    const t = legacy(true, {}, { tagsFail: true });
    tag(t.origin, t.c1);
    refused(t, { sha: t.c1 }, TAGS_UNREADABLE);
  });

  it('a refusal leaves prev-sha, local changes and HEAD as they were', () => {
    const t = legacy();
    git(t.target, 'config', 'user.name', 't');
    git(t.target, 'config', 'user.email', 't@example.invalid');
    const prevSha = prevShaFile(t.config).replace('$HOME', t.root);
    mkdirSync(path.dirname(prevSha), { recursive: true });
    writeFileSync(prevSha, 'older-sha\n');
    writeFileSync(path.join(t.target, 'f'), 'local change');
    refused(t, { sha: t.c1, stash: true }, NEVER_RELEASED);
    expect(readFileSync(prevSha, 'utf8')).toBe('older-sha\n');
    expect(readFileSync(path.join(t.target, 'f'), 'utf8')).toBe('local change');
  });

  it('a local tag named like the verified ref does not stand in for its tip', () => {
    const t = legacy();
    git(t.target, 'tag', 'origin/green', t.c1);
    refused(t, { sha: t.c1 }, NEVER_RELEASED);
  });

  it('a missing green ref aborts before touching anything, naming the ref', () => {
    const t = legacy(false);
    expect(() => t.run()).toThrow(/verified ref "green".*has not verified anything yet/);
    expect(t.head()).toBe(t.c1);
    expect(t.calls.some((c) => c.includes('merge --ff-only'))).toBe(false);
  });

  it('--branch is refused', () => {
    const t = legacy();
    expect(() => t.run({ branch: 'master' })).toThrow(/--branch is refused when requireVerifiedRef is set/);
    expect(t.calls).toEqual([]);
  });

  it('a null key leaves the plain deploy pulling the branch tip', () => {
    const t = legacy(true, { requireVerifiedRef: null });
    expect(() => t.run()).toThrow();
    expect(t.reached.stop).toBe(true);
    expect(t.head()).toBe(t.c3);
    expect(t.calls.some((c) => c.includes('git pull --ff-only'))).toBe(true);
  });
});

describe('PKG-299: pre-deploy checks see the sha that ships (legacy layout, real git)', () => {
  const quietLog = {
    header() {}, step() {}, info() {}, warning() {}, error() {}, success() {}, dim() {},
  };
  function legacyWithCheck(over: any = {}, extraCheckCommand = '') {
    const o = makeOrigin();
    const target = path.join(o.root, 'target');
    const seen = path.join(o.root, 'seen-sha');
    git(o.root, 'clone', '-q', '-b', 'master', o.origin, target);
    git(target, 'reset', '-q', '--hard', o.c1);
    process.env.HOME = o.root;
    const command = `printf %s "\${DEPLOY_KIT_SHA:-}" > ${seen}${extraCheckCommand}`;
    const config = mergeConfig(DEFAULT_CONFIG, {
      mode: 'local', projectDir: target, branch: 'master', autoCut: false, lock: false, appNames: [],
      dbBoundApps: [], hooks: { install: 'INSTALL-STEP' }, requireVerifiedRef: 'green',
      preDeployChecks: [{ name: 'record-sha', command }], ...over,
    });
    const reached = { stop: false };
    const runtime = {
      execFileSync: (file: string, args: string[], options: any) => {
        if (args[args.length - 1].includes('INSTALL-STEP')) { reached.stop = true; throw new Error(SENTINEL); }
        return execFileSync(file, args, options);
      },
    };
    const run = (options: any = {}) => expect(() => deploy(config, { stash: false, ...options }, { runtime, log: quietLog })).toThrow();
    const seenSha = () => execFileSync('cat', [seen], { encoding: 'utf8' });
    return { ...o, run, seenSha, reached, head: () => git(target, 'rev-parse', 'HEAD') };
  }

  it('a plain deploy exports the verified tip, which is what the target is brought to', () => {
    const t = legacyWithCheck();
    t.run();
    expect(t.seenSha()).toBe(t.c2);
    expect(t.head()).toBe(t.c2);
  });

  it('a --sha deploy exports that sha', () => {
    const t = legacyWithCheck();
    tag(t.origin, t.c1);
    t.run({ sha: t.c1 });
    expect(t.reached.stop).toBe(true);
    expect(t.seenSha()).toBe(t.c1);
    expect(t.head()).toBe(t.c1);
  });

  it('the checked tip ships even when the verified ref moves after the checks', () => {
    const t = legacyWithCheck({}, ' && git -C ../origin branch -f green master');
    t.run();
    expect(git(t.origin, 'rev-parse', 'green')).toBe(t.c3);
    expect(t.seenSha()).toBe(t.c2);
    expect(t.head()).toBe(t.c2);
  });

  it('a branch-tip deploy, whose sha is only known after the pull, exports nothing', () => {
    const t = legacyWithCheck({ requireVerifiedRef: null });
    t.run();
    expect(t.seenSha()).toBe('');
    expect(t.head()).toBe(t.c3);
  });
});

describe('requireVerifiedRef: release layout (real bare repo)', () => {
  function releaseTarget(withGreen = true, { tagsFail = false, moveGreen = false } = {}) {
    const o = makeOrigin(withGreen);
    const root = path.join(o.root, 'app');
    execFileSync('mkdir', ['-p', root]);
    git(o.root, 'clone', '-q', '--bare', o.origin, path.join(root, 'repo.git'));
    const config = mergeConfig(DEFAULT_CONFIG, {
      mode: 'local', projectDir: root, branch: 'master', autoCut: false, lock: false, appNames: ['app'],
      dbBoundApps: [], ecosystemFile: 'shared/ecosystem.config.cjs', requireVerifiedRef: 'green',
      layout: { type: 'releases', sharedPaths: [] },
    });
    const worktrees: string[] = [];
    const reached = { stop: false };
    const runtime = {
      execFileSync: (file: string, args: string[], options: any) => {
        const cmd = args[args.length - 1];
        if (cmd.includes('worktree add')) { worktrees.push(cmd); reached.stop = true; throw new Error(SENTINEL); }
        if (cmd.includes('.deploy-kit-layout')) return '{"layout":"releases","version":1}';
        if (cmd.includes('mv --version')) return 'mv (GNU coreutils) 9';
        if (cmd.includes('df -kP')) return '99999999';
        if (tagsFail && cmd.includes('ls-remote --tags')) throw new Error('remote unreachable');
        if (cmd.includes('--git-dir') || cmd.includes('date -u')) {
          const out = execFileSync(file, args, options);
          // The bare repo's green moves right after the deploy has read its tip.
          if (moveGreen && cmd.includes('rev-parse --verify')) git(path.join(root, 'repo.git'), 'update-ref', 'refs/heads/green', o.c1);
          return out;
        }
        return '';
      },
    };
    const log = {
      header() {}, step() {}, info() {}, warning() {}, error() {}, success() {}, dim() {}, ...{},
    };
    const run = (options: any = {}) => release.deployRelease(config, options, { runtime, log });
    return { ...o, run, worktrees, reached };
  }

  it('a plain release deploy materializes the green tip', () => {
    const t = releaseTarget();
    expect(() => t.run()).toThrow();
    expect(t.reached.stop).toBe(true);
    expect(t.worktrees[0]).toContain(t.c2);
    expect(t.worktrees[0]).not.toContain(t.c3);
  });

  it('a --sha newer than green is refused', () => {
    const t = releaseTarget();
    expect(() => t.run({ sha: t.c3 })).toThrow(/has not passed the full suite/);
    expect(t.worktrees).toEqual([]);
  });

  const refused = (t: ReturnType<typeof releaseTarget>, options: any, message: RegExp) => {
    expect(() => t.run(options)).toThrow(message);
    expect(t.worktrees).toEqual([]);
  };
  const ships = (t: ReturnType<typeof releaseTarget>, sha: string) => {
    expect(() => t.run({ sha })).toThrow();
    expect(t.reached.stop).toBe(true);
    expect(t.worktrees[0]).toContain(sha);
  };

  it('a --sha inside green without a release tag is refused', () => {
    const t = releaseTarget();
    refused(t, { sha: t.c1 }, NEVER_RELEASED);
  });

  it('a --sha to an older version that was live (it has its release tag) ships', () => {
    const t = releaseTarget();
    tag(t.origin, t.c1);
    ships(t, t.c1);
  });

  it('a --sha at the tip of green ships without a tag', () => {
    const t = releaseTarget();
    ships(t, t.c2);
  });

  it('the checked tip ships even when green moves after the check', () => {
    const t = releaseTarget(true, { moveGreen: true });
    ships(t, t.c2);
  });

  it('an annotated release tag counts', () => {
    const t = releaseTarget();
    annotatedTag(t.origin, t.c1);
    ships(t, t.c1);
  });

  it('a caller pin past green, without --sha, is refused', () => {
    const t = releaseTarget();
    refused(t, { branchTipPin: t.c3 }, /has not passed the full suite/);
  });

  it('release tags that cannot be read refuse the deploy', () => {
    const t = releaseTarget(true, { tagsFail: true });
    tag(t.origin, t.c1);
    refused(t, { sha: t.c1 }, TAGS_UNREADABLE);
  });

  it('a missing green ref is refused', () => {
    const t = releaseTarget(false);
    expect(() => t.run()).toThrow(/has not verified anything yet/);
    expect(t.worktrees).toEqual([]);
  });

  it('--branch is refused', () => {
    const t = releaseTarget();
    expect(() => t.run({ branch: 'master' })).toThrow(/--branch is refused when requireVerifiedRef is set/);
  });
});

describe('requireVerifiedRef: what counts as a release tag', () => {
  it('another tag on the commit is not one', () => {
    const sha = 'a'.repeat(40);
    const config = { remote: 'origin', requireVerifiedRef: 'green' };
    expect(() => assertTestedRelease(config, sha, 'b'.repeat(40), {
      isAncestor: () => true,
      releaseTags: () => ({ ok: true, output: `${sha}\trefs/tags/v1\n` }),
    })).toThrow(NEVER_RELEASED);
  });
});

describe('requireVerifiedRef: config validation', () => {
  it('defaults to null and accepts a plain branch name', () => {
    expect(DEFAULT_CONFIG.requireVerifiedRef).toBeNull();
    expect(validateConfig({ requireVerifiedRef: 'green' })).toEqual([]);
    expect(validateConfig({ requireVerifiedRef: null })).toEqual([]);
  });

  it.each(['', 'has space', '-x', 'a..b', 'a:b'])('rejects a bad ref name %j', (bad) => {
    expect(validateConfig({ requireVerifiedRef: bad }).join()).toMatch(/"requireVerifiedRef".*plain branch name/);
  });

  it('rejects a ref equal to branch', () => {
    expect(validateConfig({ branch: 'master', requireVerifiedRef: 'master' }).join()).toMatch(/must differ from "branch"/);
  });

  it('rejects the key together with an enabled autoCut', () => {
    expect(validateConfig({ requireVerifiedRef: 'green', autoCut: {} }).join()).toMatch(/cannot be combined with "autoCut"/);
    expect(validateConfig({ requireVerifiedRef: 'green', autoCut: false })).toEqual([]);
  });
});

// The CLI's --dry-run planner fakes every target read; the verified-tip read must be one of them,
// or every `deploy --dry-run` on a requireVerifiedRef app aborts with "no green branch".
describe('requireVerifiedRef: --dry-run plans through the CLI planner', () => {
  const cli = require('../cli.js');
  const quiet = { header() {}, step() {}, info() {}, warning() {}, error() {}, success() {}, dim() {} };
  const dryConfig = (over: any = {}) => mergeConfig(DEFAULT_CONFIG, {
    host: 'u@h', projectDir: '/srv/app', branch: 'master', autoCut: false, appNames: ['app'],
    verifyPins: false, requireVerifiedRef: 'green', ...over,
  });
  it('a plain legacy dry run plans the verified tip', () => {
    const config = dryConfig();
    const result = deploy(config, { dryRun: true, stash: false }, { ...cli.dryRunContext(config), log: quiet });
    expect(result.steps).toContain(`merge:${'d'.repeat(40)}`);
  });
  it('a --sha legacy dry run plans that sha', () => {
    const sha = 'a'.repeat(40);
    const config = dryConfig();
    const result = deploy(config, { dryRun: true, stash: false, sha }, { ...cli.dryRunContext(config, { sha }), log: quiet });
    expect(result.steps).toContain(`merge:${sha}`);
  });
});
